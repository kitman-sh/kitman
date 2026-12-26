import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256, randomBase64Url } from '@kitman/core/crypto'
import { oauthClients } from '@kitman/db'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { RunnerHeaders, RunnerRpcProtocolVersion } from '@kitman/live/rpc/runner'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { apiOrigin, jsonOf, signedInApp, type SignedIn } from '../signed-in.test-support'
import { BetterAuthService } from './auth'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const app = signedInApp()

const cliRedirect = 'http://127.0.0.1:43123/auth/callback'

const cliScopes = 'openid profile email offline_access kitman:cli'

const Tokens = Schema.Struct({ access_token: Schema.String })

const Redirect = Schema.Struct({ url: Schema.String })

const Named = Schema.Struct({ id: Schema.String })

type Asking = { readonly clientId: string; readonly redirectUri: string; readonly scope: string }

/** The consent page `asking` sends the person to, and the token it gets once they agree. */
const consentTo = (person: SignedIn, asking: Asking) =>
  Effect.gen(function* () {
    const verifier = randomBase64Url(32)

    const query = new URLSearchParams({
      response_type: 'code',
      client_id: asking.clientId,
      redirect_uri: asking.redirectUri,
      scope: asking.scope,
      state: 'state',
      code_challenge: digestSha256(verifier, 'base64url'),
      code_challenge_method: 'S256'
    })

    const authorized = yield* app.call('GET', `/v1/auth/oauth2/authorize?${query}`, { cookie: person.cookie })
    const consent = new URL(authorized.headers.get('location') ?? '', apiOrigin)
    const page = yield* app.call('GET', `${consent.pathname}${consent.search}`, { cookie: person.cookie })

    const agreed = yield* app.call('POST', '/v1/auth/oauth2/consent', {
      cookie: person.cookie,
      body: { accept: true, oauth_query: consent.search.slice(1) }
    })

    const { url } = yield* jsonOf(Redirect, agreed)

    const token = yield* app.call('POST', '/v1/auth/oauth2/token', {
      form: {
        grant_type: 'authorization_code',
        client_id: asking.clientId,
        redirect_uri: asking.redirectUri,
        code: new URL(url).searchParams.get('code') ?? '',
        code_verifier: verifier
      }
    })

    return { page, bearer: (yield* jsonOf(Tokens, token)).access_token }
  })

const statuses = (person: SignedIn, routes: readonly (readonly [string, string])[]) =>
  Effect.forEach(routes, ([method, path]) =>
    Effect.map(
      app.call(method, `/v1/auth${path}`, { cookie: person.cookie, ...(method === 'GET' ? undefined : { body: {} }) }),
      response => [path, response.status] as const
    )
  )

contract("Better Auth's routes over HTTP", () => {
  afterAll(() => app.dispose())

  it.live('sign a person in to the Kitman CLI, whose token is their login', () =>
    Effect.gen(function* () {
      const ada = yield* app.person('cli')

      const { page, bearer } = yield* consentTo(ada, {
        clientId: 'kitman-cli',
        redirectUri: cliRedirect,
        scope: cliScopes
      })

      expect(page.status).toBe(200)
      expect(yield* Effect.promise(() => page.text())).toContain('Authorize Kitman CLI')

      const me = yield* app.call('GET', '/v1/me', {
        bearer,
        headers: { [RunnerHeaders.protocolVersion]: String(RunnerRpcProtocolVersion) }
      })

      expect(me.status).toBe(200)
      expect(yield* Effect.promise(() => me.json())).toMatchObject({ userId: ada.id })
    })
  )

  it.live("do not make a token the CLI's login without the scope that says so", () =>
    Effect.gen(function* () {
      const ada = yield* app.person('scope')
      const { bearer } = yield* consentTo(ada, { clientId: 'kitman-cli', redirectUri: cliRedirect, scope: 'openid' })

      expect((yield* app.call('GET', '/v1/me', { bearer })).status).toBe(401)
    })
  )

  it.live("name another OAuth client as unknown, and its token is nobody's login", () =>
    Effect.gen(function* () {
      const ada = yield* app.person('other')
      const clientId = `other-${createId()}`
      const redirectUri = 'https://client.example/callback'

      yield* app.db(db =>
        db.insert(oauthClients).values({
          id: clientId,
          clientId,
          name: 'Kitman CLI',
          redirectUris: [redirectUri],
          tokenEndpointAuthMethod: 'none',
          grantTypes: ['authorization_code'],
          responseTypes: ['code'],
          public: true,
          requirePKCE: true,
          scopes: cliScopes.split(' ')
        })
      )

      const { page, bearer } = yield* consentTo(ada, { clientId, redirectUri, scope: cliScopes })
      const html = yield* Effect.promise(() => page.text())

      expect(page.status).toBe(400)
      expect(html).toContain('Unknown application')
      expect(html).not.toContain('<form')
      expect((yield* app.call('GET', '/v1/me', { bearer })).status).toBe(401)
      expect((yield* app.call('GET', '/v1/auth/oauth2/userinfo', { bearer })).status).toBe(403)

      yield* app.db(db => db.delete(oauthClients).where(eq(oauthClients.clientId, clientId)))
    })
  )

  it.live('let nobody register, read or change an OAuth client, also not inside the API', () =>
    Effect.gen(function* () {
      const ada = yield* app.person('clients')

      expect(
        yield* statuses(ada, [
          ['POST', '/oauth2/register'],
          ['POST', '/oauth2/create-client'],
          ['GET', '/oauth2/get-clients'],
          ['POST', '/oauth2/update-client'],
          ['POST', '/oauth2/client/rotate-secret'],
          ['POST', '/oauth2/delete-client'],
          ['POST', '/admin/oauth2/create-client'],
          ['POST', '/admin/oauth2/resources']
        ])
      ).toSatisfy((answers: readonly (readonly [string, number])[]) => answers.every(([, status]) => status === 404))

      const inside = yield* app.inApp(
        Effect.flatMap(BetterAuthService, ({ auth }) =>
          Effect.promise(() =>
            auth.api
              .createOAuthClient({
                body: { redirect_uris: ['https://client.example/callback'], token_endpoint_auth_method: 'none' },
                headers: new Headers({ cookie: ada.cookie })
              })
              .then(() => 'created' as const)
              .catch((error: { readonly statusCode?: number }) => error.statusCode)
          )
        )
      )

      expect(inside).toBe(401)
    })
  )

  it.live('keep a private Team from a Workspace admin its members did not invite', () =>
    Effect.gen(function* () {
      const owner = yield* app.person('team-owner')
      const admin = yield* app.person('team-admin')
      const workspaceId = yield* app.workspace({ owner, admin, member: undefined })

      const created = yield* app.call('POST', `/v1/workspaces/${workspaceId}/teams`, {
        cookie: owner.cookie,
        body: { name: 'Quiet', key: 'QUI' }
      })

      const { id: teamId } = yield* jsonOf(Named, created)
      const team = `/v1/workspaces/${workspaceId}/teams/${teamId}`

      yield* app.call('PATCH', team, { cookie: owner.cookie, body: { visibility: 'private' } })

      const asked: readonly (readonly [string, Record<string, string>])[] = [
        ['add-team-member', { teamId, userId: admin.id, organizationId: workspaceId }],
        ['remove-team-member', { teamId, userId: owner.id, organizationId: workspaceId }],
        ['set-active-team', { teamId }],
        ['remove-team', { teamId, organizationId: workspaceId }],
        ['create-team', { name: 'Another', organizationId: workspaceId }]
      ]

      for (const [route, body] of asked)
        expect([
          route,
          (yield* app.call('POST', `/v1/auth/organization/${route}`, { cookie: admin.cookie, body })).status
        ]).toEqual([route, 404])

      for (const route of ['list-teams', 'get-full-organization', 'list-user-teams', 'list-team-members'])
        expect([
          route,
          (yield* app.call('GET', `/v1/auth/organization/${route}?organizationId=${workspaceId}&teamId=${teamId}`, {
            cookie: admin.cookie
          })).status
        ]).toEqual([route, 404])

      const invite = (body: Record<string, string>) =>
        app.call('POST', '/v1/auth/organization/invite-member', {
          cookie: admin.cookie,
          body: { role: 'member', organizationId: workspaceId, ...body }
        })

      expect((yield* invite({ email: `one-${app.id}@example.test`, teamId })).status).toBe(400)
      expect((yield* invite({ email: `two-${app.id}@example.test` })).status).toBe(200)

      expect((yield* app.call('GET', team, { cookie: admin.cookie })).status).toBe(404)
      expect((yield* app.call('GET', team, { cookie: owner.cookie })).status).toBe(200)
    })
  )

  it.live('list, invite, promote and remove the people of a Workspace', () =>
    Effect.gen(function* () {
      const owner = yield* app.person('people-owner')
      const member = yield* app.person('people-member')
      const workspaceId = yield* app.workspace({ owner, admin: undefined, member })

      const People = Schema.Struct({
        members: Schema.Array(Schema.Struct({ id: Schema.String, userId: Schema.String, role: Schema.String }))
      })

      const people = Effect.flatMap(
        app.call('GET', `/v1/auth/organization/list-members?organizationId=${workspaceId}`, { cookie: owner.cookie }),
        response => Effect.map(jsonOf(People, response), body => body.members)
      )

      const memberId = (yield* people).find(person => person.userId === member.id)?.id ?? ''

      const manage = (by: SignedIn, route: string, body: Record<string, string>) =>
        Effect.map(
          app.call('POST', `/v1/auth/organization/${route}`, {
            cookie: by.cookie,
            body: { organizationId: workspaceId, ...body }
          }),
          response => response.status
        )

      expect(yield* manage(member, 'update-member-role', { memberId, role: 'owner' })).toBe(403)
      expect(yield* manage(owner, 'update-member-role', { memberId, role: 'admin' })).toBe(200)
      expect((yield* people).find(person => person.id === memberId)?.role).toBe('admin')
      expect(yield* manage(owner, 'remove-member', { memberIdOrEmail: memberId })).toBe(200)
      expect((yield* people).map(person => person.userId)).toEqual([owner.id])
    })
  )

  it.live('answer 404 for a route Kitman does not name, under any spelling of it', () =>
    Effect.gen(function* () {
      const ada = yield* app.person('spelling')

      expect(
        yield* statuses(ada, [
          ['POST', '/organization/create'],
          ['POST', '/organization/create/'],
          ['POST', '/organization/update'],
          ['POST', '//organization/create'],
          ['POST', '/organization//create'],
          ['POST', '/organization%2Fcreate'],
          ['POST', '/ORGANIZATION/create'],
          ['POST', '/x/../organization/create'],
          ['POST', '/host/create'],
          ['POST', '/agent/register'],
          ['POST', '/agent/approve-capability'],
          ['POST', '/agent/ciba/authorize'],
          ['GET', '/reference'],
          ['GET', '/open-api/generate-schema']
        ])
      ).toSatisfy((answers: readonly (readonly [string, number])[]) => answers.every(([, status]) => status === 404))
    })
  )
})
