import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { hmacSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import { integrations, members, organizations, users } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import { HostResolver } from './services/forge-http'
import { withFakeFetch } from './test/fake-fetch'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `github-app-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const ada = `${id}-ada`

const personal = `${wallClockMillis() * 10 + 1}`

const labs = `${wallClockMillis() * 10 + 2}`

const privateKey = Effect.promise(() =>
  crypto.subtle
    .generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign']
    )
    .then(pair => crypto.subtle.exportKey('pkcs8', pair.privateKey))
    .then(pkcs8 => `-----BEGIN PRIVATE KEY-----\n${Buffer.from(pkcs8).toString('base64')}\n-----END PRIVATE KEY-----`)
)

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      Layer.unwrap(
        Effect.map(privateKey, key =>
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
              BETTER_AUTH_SECRET: testBetterAuthSecret,
              BETTER_AUTH_URL: 'http://localhost:3000',
              KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
              KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`,
              GITHUB_APP_SLUG: 'kitman-test',
              GITHUB_APP_ID: '12345',
              GITHUB_APP_PRIVATE_KEY: key,
              GITHUB_APP_CLIENT_ID: 'Iv1.client',
              GITHUB_APP_CLIENT_SECRET: 'client-secret',
              GITHUB_APP_WEBHOOK_SECRET: 'webhook-secret'
            })
          )
        )
      )
    )
  )
)

/** GitHub as ada sees it: two installations, each granting write access to contents and pulls. */
const github = withFakeFetch(url => {
  if (url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'user-token' })

  if (url.startsWith('https://api.github.com/user/installations'))
    return Response.json({
      installations: [
        { id: Number(personal), account: { login: 'ada', id: 7 } },
        { id: Number(labs), account: { login: 'ada-labs', id: 8 } }
      ]
    })

  if (/\/app\/installations\/\d+\/access_tokens$/u.test(url))
    return Response.json({
      token: 'installation-token',
      permissions: { contents: 'write', pull_requests: 'write' },
      expires_at: toIso(wallClockMillis() + 60 * 60 * 1000)
    })

  if (url.startsWith('https://api.github.com/installation/repositories')) return Response.json({ repositories: [] })

  return new Response('not faked', { status: 500 })
})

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
  const fetch = yield* FetchHttpClient.Fetch.pipe(github.provide)

  // The forge's host resolves as the fake says, never through a DNS the test may not have.
  const context = Context.add(
    Context.add(yield* Effect.context<never>(), FetchHttpClient.Fetch, fetch),
    HostResolver,
    yield* HostResolver.pipe(github.provide)
  )

  // SAFETY: the stub covers the auth calls the routes under test make.
  return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
})

const started = Effect.runSync(Effect.cached(Effect.promise(() => runtime.runPromise(app))))

const handle = (request: Request) => Effect.runPromise(started).then(api => api.handle(request))

const handled = (request: Request) => Effect.promise(() => handle(request))

const asAda = new KitmanEffectClient({
  baseUrl: 'http://kitman.test',
  headers: { authorization: `Bearer ${ada}` },
  fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handle(new Request(input, init)), {
    preconnect: () => {}
  })
})

const db = <A, E>(query: (db: KitmanDb['Service']) => Effect.Effect<A, E>) =>
  Effect.promise(() => runtime.runPromise(Effect.flatMap(KitmanDb, query)))

const connect = (installationId: string) =>
  Effect.gen(function* () {
    const { url } = yield* asAda.startGithubConnection(workspaceId)
    const state = new URL(url).searchParams.get('state') ?? ''

    return yield* asAda.completeGithubConnection({ state, code: 'good-code', installationId })
  })

const deliver = (event: string, payload: Parameters<typeof encodeJsonStringSync>[0]) => {
  const body = encodeJsonStringSync(payload)

  return handled(
    new Request('http://kitman.test/v1/github-app/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': event,
        'x-github-delivery': `${id}-${event}-${createId()}`,
        'x-hub-signature-256': `sha256=${hmacSha256('webhook-secret', body, 'hex')}`
      },
      body
    })
  )
}

contract('GitHub App connections on real PostgreSQL', () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(started)))

  it.live(
    'connects each installation once, routes its Events to it, and degrades it when uninstalled',
    () =>
      Effect.gen(function* () {
        const now = toDate(wallClockMillis())

        yield* db(client =>
          Effect.gen(function* () {
            yield* client
              .insert(organizations)
              .values({ id: workspaceId, name: 'GitHub', slug: workspaceId, createdAt: now })
            yield* client.insert(users).values({ id: ada, name: 'ada', email: `${ada}@example.test` })
            yield* client
              .insert(members)
              .values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, role: 'owner', createdAt: now })
          })
        )

        expect((yield* asAda.getWorkspaceSetup(workspaceId)).oneClickConnect.github).toBe(true)

        const first = yield* connect(personal)

        expect(first).toMatchObject({ status: 'connected', externalAccountLogin: 'ada', webhookActive: true })
        expect(yield* connect(personal)).toMatchObject({ id: first.id, status: 'connected' })

        const second = yield* connect(labs)

        const rows = yield* db(client =>
          client.select().from(integrations).where(eq(integrations.workspaceId, workspaceId))
        )

        expect(Object.fromEntries(rows.map(row => [row.connectionKey, row.status]))).toEqual({
          [personal]: 'connected',
          [labs]: 'connected'
        })
        expect((yield* asAda.getWorkspaceSetup(workspaceId)).forgeConnected).toBe(true)

        const event = yield* deliver('pull_request', { action: 'opened', installation: { id: Number(labs) } })

        expect(event.status).toBe(200)

        expect(
          (yield* deliver('installation', { action: 'deleted', installation: { id: Number(personal) } })).status
        ).toBe(200)

        const after = yield* db(client =>
          client.select().from(integrations).where(eq(integrations.workspaceId, workspaceId))
        )

        expect(Object.fromEntries(after.map(row => [row.id, row.status]))).toEqual({
          [first.id]: 'degraded',
          [second.id]: 'connected'
        })
      }),
    30_000
  )
})
