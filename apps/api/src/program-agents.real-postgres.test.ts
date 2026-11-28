import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb, KitStore, type KitActor } from '@kitman/application'
import { createId, type KitDeployRequest } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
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

const id = `program-agents-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const ada = `${id}-ada`

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'http://localhost:3000',
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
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

const started = Effect.runSync(
  Effect.cached(
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const context = yield* Effect.context<never>()

          // SAFETY: the stub covers the auth calls the routes under test make.
          return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
        })
      )
    )
  )
)

const asAda = new KitmanEffectClient({
  baseUrl: 'http://kitman.test',
  headers: { authorization: `Bearer ${ada}` },
  fetch: Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) =>
      Effect.runPromise(started).then(api => api.handle(new Request(input, init))),
    { preconnect: () => {} }
  )
})

const owner: KitActor = { actorType: 'human', actorId: ada, userId: ada, workspaceRole: 'owner' }

const deployAgents = (name: string, agents: KitDeployRequest['declarations']['agents'], teamId?: string) =>
  inApp(
    KitStore.use(store =>
      Effect.gen(function* () {
        const bundle = crypto.getRandomValues(new Uint8Array(64))
        const digest = digestSha256(bundle, 'hex')

        yield* store.uploadBundle({ bundle, digest })
        yield* store.deploy({
          workspaceId,
          name,
          digest,
          declarations: { loops: [], agents },
          protocolVersion: 1,
          provenance: { repository: 'git@example.com:a/b.git', commit: 'abc', clean: true },
          expectedVersion: null,
          ...(teamId === undefined ? undefined : { teamId }),
          actor: owner
        })
      })
    )
  )

contract("A Team's Agents over the API", () => {
  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const now = toDate(wallClockMillis())

        yield* db.insert(organizations).values({ id: workspaceId, name: 'Agents', slug: workspaceId, createdAt: now })
        yield* db.insert(users).values({ id: ada, name: ada, email: `${ada}@example.test` })
        yield* db
          .insert(members)
          .values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, role: 'owner', createdAt: now })
      })
    )
  )

  afterAll(() =>
    runtime
      .runPromise(KitmanDb.use(db => db.delete(organizations).where(eq(organizations.id, workspaceId))))
      .then(() => runtime.dispose())
  )

  it.live("resolves a Team Kit's harness override for the Team its key names, and refuses a Team it cannot find", () =>
    Effect.gen(function* () {
      const team = yield* asAda.createTeam(workspaceId, { name: 'Kitman', key: 'KIT' })

      yield* deployAgents('workspace-reviewers', { 'code-reviewer': { harness: 'pi', effort: 'high' } })
      yield* deployAgents(
        'reviewers-on-claude',
        { 'code-reviewer': { extends: 'code-reviewer', harness: 'claude' } },
        team.id
      )

      const reviewer = (options: { readonly teamId?: string }) =>
        Effect.map(asAda.listProgramAgents(workspaceId, options), listed =>
          listed.items.find(agent => agent.id === 'code-reviewer')
        )

      const forTeam = { layer: 'team', harness: 'claude', fieldLayers: { harness: 'team', effort: 'workspace' } }

      expect(yield* reviewer({ teamId: 'KIT' })).toMatchObject(forTeam)
      expect(yield* reviewer({ teamId: team.id })).toMatchObject(forTeam)
      expect(yield* reviewer({})).toMatchObject({ layer: 'workspace', harness: 'pi' })
      expect(yield* Effect.flip(asAda.listProgramAgents(workspaceId, { teamId: 'NOPE' }))).toMatchObject({
        status: 404
      })
    })
  )
})
