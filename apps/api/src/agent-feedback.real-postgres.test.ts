import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { agentMaySendBug, createId } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { members, organizations, users } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `agent-feedback-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const ada = `${id}-ada`

const bob = `${id}-bob`

const outsider = `${id}-outsider`

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'http://localhost:3000',
          KITMAN_HOSTING: 'cloud',
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`,
          NPM_CONFIG_REGISTRY: 'http://127.0.0.1:9'
        })
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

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
  const context = yield* Effect.context<never>()

  // SAFETY: the stub covers the auth calls the routes under test make.
  return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
})

const started = Effect.runSync(Effect.cached(Effect.promise(() => runtime.runPromise(app))))

const handle = (request: Request) => Effect.runPromise(started).then(api => api.handle(request))

const as = (userId: string) =>
  new KitmanEffectClient({
    baseUrl: 'http://kitman.test',
    headers: { authorization: `Bearer ${userId}` },
    fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handle(new Request(input, init)), {
      preconnect: () => {}
    })
  })

const workspaceOf = (userId: string) =>
  Effect.map(as(userId).listWorkspaces(), ({ items }) => items.find(workspace => workspace.id === workspaceId) ?? {})

const now = toDate(wallClockMillis())

const write = <A, E>(change: (db: KitmanDb['Service']) => Effect.Effect<A, E>) =>
  inApp(Effect.flatMap(KitmanDb, change))

contract("A Workspace's agent Kitman Feedback setting on real PostgreSQL", () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(started)))

  it.effect(
    "an owner's choice survives a replaced organization metadata, and only an owner or admin person sets it",
    () =>
      Effect.gen(function* () {
        yield* write(db =>
          Effect.gen(function* () {
            yield* db.insert(organizations).values({
              id: workspaceId,
              name: 'Feedback',
              slug: workspaceId,
              metadata: encodeJsonStringSync({ plan: 'free' }),
              createdAt: now
            })

            for (const person of [ada, bob, outsider])
              yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.test` })
            yield* db.insert(members).values([
              { id: `${ada}-member`, organizationId: workspaceId, userId: ada, role: 'owner', createdAt: now },
              { id: `${bob}-member`, organizationId: workspaceId, userId: bob, role: 'member', createdAt: now }
            ])
          })
        )

        expect(yield* as(bob).getAgentFeedback(workspaceId)).toEqual({
          hosting: 'cloud',
          stored: null,
          agentFeedbackBugs: 'on'
        })
        expect(agentMaySendBug(yield* workspaceOf(bob))).toBe(true)
        expect(yield* Effect.flip(as(outsider).getAgentFeedback(workspaceId))).toMatchObject({ status: 403 })
        expect(yield* Effect.flip(as(bob).setAgentFeedback(workspaceId, { agentFeedbackBugs: 'off' }))).toMatchObject({
          status: 403
        })

        expect(yield* as(ada).setAgentFeedback(workspaceId, { agentFeedbackBugs: 'off' })).toEqual({
          hosting: 'cloud',
          stored: 'off',
          agentFeedbackBugs: 'off'
        })

        // Better Auth's organization update replaces the metadata whole.
        yield* write(db =>
          db
            .update(organizations)
            .set({ metadata: encodeJsonStringSync({ plan: 'free', agentFeedbackBugs: 'on' }) })
            .where(eq(organizations.id, workspaceId))
        )

        expect(yield* as(bob).getAgentFeedback(workspaceId)).toEqual({
          hosting: 'cloud',
          stored: 'off',
          agentFeedbackBugs: 'off'
        })
        expect(yield* workspaceOf(bob)).toMatchObject({ hosting: 'cloud', agentFeedbackBugs: 'off' })
        expect(agentMaySendBug(yield* workspaceOf(bob))).toBe(false)
      })
  )
})
