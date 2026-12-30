import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { isString } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { integrations, members, organizations, repoBindings, users } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTeam } from '@kitman/db/test-tasks'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import { HostResolver } from './services/forge-http'
import { withFakeFetch } from './test/fake-fetch'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `gitlab-connection-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const ada = `${id}-ada`

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'https://api.kitman.test',
          KITMAN_WEB_URL: 'https://kitman.test',
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`,
          GITLAB_CLIENT_ID: 'gitlab-client',
          GITLAB_CLIENT_SECRET: 'gitlab-client-secret'
        })
      )
    )
  )
)

const HookBody = Schema.fromJsonString(Schema.Struct({ url: Schema.String, token: Schema.String }))

type Call = {
  readonly method: string
  readonly url: string
  readonly authorization: string | null
  readonly body: string
}

/** GitLab.com as Kitman's OAuth application sees it. Each refresh token is good once, as GitLab rotates it. */
const gitlab = (() => {
  const calls: Call[] = []

  const refreshTokens = new Map([
    ['refresh-ada-1', { access: 'access-ada-2', refresh: 'refresh-ada-2' }],
    ['refresh-labs-1', undefined]
  ])

  const accounts = new Map([
    ['code-ada', { access: 'access-ada-1', refresh: 'refresh-ada-1', user: { id: 7, username: 'ada' } }],
    ['code-labs', { access: 'access-labs-1', refresh: 'refresh-labs-1', user: { id: 8, username: 'ada-labs' } }]
  ])

  const users = new Map([...accounts.values()].map(account => [account.access, account.user]))
  const hooks = new Map<string, { readonly url: string; readonly token: string }>()

  const token = (access: string, refresh: string, expiresIn: number) =>
    Response.json({
      access_token: access,
      refresh_token: refresh,
      expires_in: expiresIn,
      scope: 'api',
      token_type: 'Bearer'
    })

  const fake = withFakeFetch((url, init) => {
    const sent = init?.body
    const body = sent instanceof Uint8Array ? new TextDecoder().decode(sent) : isString(sent) ? sent : ''
    const authorization = new Headers(init?.headers).get('authorization')
    const method = init?.method ?? 'GET'
    calls.push({ method, url, authorization, body })

    if (url === 'https://gitlab.com/oauth/token') {
      const form = new URLSearchParams(body)

      if (form.get('client_id') !== 'gitlab-client' || form.get('client_secret') !== 'gitlab-client-secret')
        return Response.json({ error: 'invalid_client' }, { status: 401 })

      if (form.get('grant_type') === 'authorization_code') {
        const account = accounts.get(form.get('code') ?? '')

        if (account === undefined || form.get('redirect_uri') !== 'https://kitman.test/connect/gitlab')
          return Response.json({ error: 'invalid_grant' }, { status: 400 })

        return token(account.access, account.refresh, 7200)
      }

      const presented = form.get('refresh_token') ?? ''
      const rotated = refreshTokens.get(presented)
      refreshTokens.delete(presented)

      if (rotated === undefined) return Response.json({ error: 'invalid_grant' }, { status: 400 })
      users.set(rotated.access, { id: 7, username: 'ada' })

      // Slow enough that a concurrent request reaches the stored tokens before this refresh is saved.
      return Effect.runPromise(Effect.as(Effect.sleep('200 millis'), token(rotated.access, rotated.refresh, 7200)))
    }

    const user = users.get(authorization?.replace('Bearer ', '') ?? '')

    if (user === undefined) return Response.json({ message: '401 Unauthorized' }, { status: 401 })

    if (url === 'https://gitlab.com/api/v4/user') return Response.json(user)

    if (url.startsWith('https://gitlab.com/api/v4/projects?')) return Response.json([])

    const hook = /^https:\/\/gitlab\.com\/api\/v4\/projects\/([^/]+)\/hooks(?:\/(\d+))?$/u.exec(url)

    if (hook?.[1] === 'ada%2Fbroken') return Response.json({ message: '500 Internal Server Error' }, { status: 500 })

    if (hook !== null && method === 'POST') {
      const created = `${hooks.size + 100}`
      const requested = Schema.decodeOption(HookBody)(body)

      if (Option.isNone(requested)) return Response.json({ message: '400 Bad Request' }, { status: 400 })
      hooks.set(created, requested.value)

      return Response.json({ id: Number(created) }, { status: 201 })
    }

    if (hook?.[2] !== undefined && method === 'DELETE') {
      hooks.delete(hook[2])

      return new Response(null, { status: 204 })
    }

    return new Response('not faked', { status: 500 })
  })

  return { calls, hooks, fake }
})()

/** Sign-in stubbed: the bearer token is the person's id. */
const auth = {
  handler: () => new Response('auth'),
  api: {
    oauth2UserInfo: ({ headers }: { readonly headers: Headers }) => {
      const userId = headers.get('authorization')?.replace('Bearer ', '')

      return Promise.resolve(userId === undefined ? null : { sub: userId, name: userId })
    },
    getSession: () => Promise.resolve(null),
    getAgentSession: () => Promise.resolve(null)
  }
}

const app = Effect.gen(function* () {
  const fetch = yield* FetchHttpClient.Fetch.pipe(gitlab.fake.provide)

  // The forge's host resolves as the fake says, never through a DNS the test may not have.
  const context = Context.add(
    Context.add(yield* Effect.context<never>(), FetchHttpClient.Fetch, fetch),
    HostResolver,
    yield* HostResolver.pipe(gitlab.fake.provide)
  )

  // SAFETY: the stub covers the auth calls the routes under test make.
  return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
})

const started = Effect.runSync(Effect.cached(Effect.promise(() => runtime.runPromise(app))))

const handle = (request: Request) => Effect.runPromise(started).then(api => api.handle(request))

const handled = (request: Request) => Effect.promise(() => handle(request))

const asAda = new KitmanEffectClient({
  baseUrl: 'https://api.kitman.test',
  headers: { authorization: `Bearer ${ada}` },
  fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handle(new Request(input, init)), {
    preconnect: () => {}
  })
})

const db = <A, E>(query: (db: KitmanDb['Service']) => Effect.Effect<A, E>) =>
  Effect.promise(() => runtime.runPromise(Effect.flatMap(KitmanDb, query)))

const connect = (code: string) =>
  Effect.gen(function* () {
    const { url } = yield* asAda.startGitlabConnection(workspaceId)
    const state = new URL(url).searchParams.get('state') ?? ''

    return yield* asAda.completeGitlabConnection({ state, code })
  })

/** Moves the connection's token expiry into the past, as two hours would. */
const expire = (connectionId: string) =>
  db(client =>
    Effect.gen(function* () {
      const [row] = yield* client.select().from(integrations).where(eq(integrations.id, connectionId))

      yield* client
        .update(integrations)
        .set({ settingsJson: { ...row?.settingsJson, expiresAt: toDate(wallClockMillis() - 1000).toISOString() } })
        .where(eq(integrations.id, connectionId))
    })
  )

const discover = (connectionId: string) =>
  handled(
    new Request(`https://api.kitman.test/v1/workspaces/${workspaceId}/forge-connections/${connectionId}/repositories`, {
      headers: { authorization: `Bearer ${ada}` }
    })
  )

const deliver = (bindingId: string, token: string) =>
  handled(
    new Request(`https://api.kitman.test/v1/repo-bindings/${bindingId}/gitlab-events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-gitlab-event': 'Push Hook', 'x-gitlab-token': token },
      body: encodeUnknownJsonStringSync({ object_kind: 'push' })
    })
  )

const bind = (name: string) =>
  asAda.createRepoBinding(workspaceId, {
    teamId,
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: 'ada',
    name,
    defaultTargetBranch: 'main'
  })

contract('GitLab connections on real PostgreSQL', () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(started)))

  it.live(
    'connects through OAuth, rotates both tokens once under concurrent use, degrades on a revoked grant, and owns project webhooks',
    () =>
      Effect.gen(function* () {
        const now = toDate(wallClockMillis())

        yield* db(client =>
          Effect.gen(function* () {
            yield* client
              .insert(organizations)
              .values({ id: workspaceId, name: 'GitLab', slug: workspaceId, createdAt: now })
            yield* client.insert(users).values({ id: ada, name: 'ada', email: `${ada}@example.test` })
            yield* client
              .insert(members)
              .values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, role: 'owner', createdAt: now })
            yield* seedTeam(client, { workspaceId, teamId, key: 'APP', name: 'App' })
          })
        )

        expect((yield* asAda.getWorkspaceSetup(workspaceId)).oneClickConnect.gitlab).toBe(true)

        const { url } = yield* asAda.startGitlabConnection(workspaceId)
        const authorize = new URL(url)

        expect(`${authorize.origin}${authorize.pathname}`).toBe('https://gitlab.com/oauth/authorize')
        expect(Object.fromEntries(authorize.searchParams)).toMatchObject({
          client_id: 'gitlab-client',
          redirect_uri: 'https://kitman.test/connect/gitlab',
          response_type: 'code',
          scope: 'api'
        })

        const tampered = yield* Effect.flip(
          asAda.completeGitlabConnection({ state: `${authorize.searchParams.get('state')}x`, code: 'code-ada' })
        )

        expect(tampered).toMatchObject({ status: 403, code: 'gitlab_state_invalid' })

        const connection = yield* connect('code-ada')

        expect(connection).toMatchObject({
          provider: 'gitlab',
          host: 'gitlab.com',
          authKind: 'gitlab_oauth',
          status: 'connected',
          externalAccountLogin: 'ada'
        })
        expect(connection.capabilities).toContain('webhook_manage')

        const [stored] = yield* db(client =>
          client.select().from(integrations).where(eq(integrations.id, connection.id))
        )

        expect(stored?.settingsJson).toMatchObject({ scopes: ['api'] })
        expect(encodeUnknownJsonStringSync(stored?.encryptedCredentialsJson)).not.toContain('refresh-ada')

        yield* expire(connection.id)
        gitlab.calls.length = 0

        const [first, second] = yield* Effect.all([discover(connection.id), discover(connection.id)], {
          concurrency: 'unbounded'
        })

        expect([first.status, second.status]).toEqual([200, 200])
        expect(gitlab.calls.filter(call => call.url === 'https://gitlab.com/oauth/token')).toHaveLength(1)
        expect(gitlab.calls.filter(call => call.url.includes('/projects?')).map(call => call.authorization)).toEqual([
          'Bearer access-ada-2',
          'Bearer access-ada-2'
        ])

        gitlab.calls.length = 0
        expect((yield* discover(connection.id)).status).toBe(200)
        expect(gitlab.calls.map(call => call.url)).not.toContain('https://gitlab.com/oauth/token')

        const labs = yield* connect('code-labs')
        yield* expire(labs.id)
        const revoked = yield* discover(labs.id)

        expect(revoked.status).toBe(400)

        const [degraded] = yield* db(client => client.select().from(integrations).where(eq(integrations.id, labs.id)))

        expect(degraded?.status).toBe('degraded')
        expect(degraded?.settingsJson).toMatchObject({ healthMessage: expect.stringContaining('connect GitLab again') })

        yield* db(client =>
          client.update(integrations).set({ status: 'disconnected' }).where(eq(integrations.id, labs.id))
        )

        const binding = yield* bind('app')

        expect(binding.webhook).toEqual({ status: 'active' })
        const [hookId, hook] = [...gitlab.hooks][0] ?? []

        expect(hook?.url).toBe(`https://api.kitman.test/v1/repo-bindings/${binding.id}/gitlab-events`)
        expect(hook?.token).toMatch(/^[\w-]{43}$/u)

        const [boundRow] = yield* db(client =>
          client.select().from(repoBindings).where(eq(repoBindings.id, binding.id))
        )

        expect(encodeUnknownJsonStringSync(boundRow?.encryptedWebhookSecretJson)).not.toContain(hook?.token ?? '')

        expect((yield* deliver(binding.id, hook?.token ?? '')).status).toBe(200)
        expect((yield* deliver(binding.id, 'not-the-secret')).status).toBe(403)

        const broken = yield* bind('broken')

        expect(broken).toMatchObject({ status: 'active', webhook: { status: 'missing' } })

        const removed = yield* asAda.removeRepoBinding(workspaceId, binding.id)

        expect(removed.status).toBe('disabled')
        expect(gitlab.calls).toContainEqual(
          expect.objectContaining({
            method: 'DELETE',
            url: `https://gitlab.com/api/v4/projects/ada%2Fapp/hooks/${hookId}`
          })
        )
        expect(gitlab.hooks.size).toBe(0)
        expect((yield* deliver(binding.id, hook?.token ?? '')).status).toBe(404)
      }),
    30_000
  )
})
