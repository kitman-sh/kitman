import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import {
  fakeNpmRegistry,
  forgetHeld,
  type FakeNpmRegistry,
  type FixtureKit
} from '@kitman/application/fake-npm-registry'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { NpmRegistry } from '@kitman/core/npm-registry'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { members, organizations, teamMembers, teams, users } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Scope from 'effect/Scope'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `kit-chain-${process.pid}-${wallClockMillis()}-${createId()}`.toLowerCase()

const workspaceId = `${id}-workspace`

const platform = `${id}-platform`

const operations = `${id}-operations`

const ada = `${id}-ada`

const grace = `${id}-grace`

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

const registryScope = Scope.makeUnsafe()

let npm: FakeNpmRegistry

const started = Effect.runSync(
  Effect.cached(
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const context = Context.add(yield* Effect.context<never>(), NpmRegistry, npm.registry)

          // SAFETY: the stub covers the auth calls the routes under test make.
          return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
        })
      )
    )
  )
)

const fetchApp = Object.assign(
  (input: RequestInfo | URL, init?: RequestInit) =>
    Effect.runPromise(started).then(api => api.handle(new Request(input, init))),
  { preconnect: () => {} }
)

const as = (person: string) =>
  new KitmanEffectClient({
    baseUrl: 'http://kitman.test',
    headers: { authorization: `Bearer ${person}` },
    fetch: fetchApp
  })

const skillKit = (name: string): FixtureKit => ({
  name,
  version: '1.0.0',
  config: `import { defineKit } from '@kitman-sh/sdk/loop'

export default defineKit({
  setup: { skills: [{ name: 'guide', policy: 'recommended', source: { kind: 'local_path', path: 'skills/guide' } }] }
})
`,
  files: { 'skills/guide/SKILL.md': `The ${name} guide.` }
})

const workspaceKit = skillKit(`@${id}/workspace-kit`)

const platformKit = skillKit(`@${id}/platform-kit`)

const operationsKit = skillKit(`@${id}/operations-kit`)

const personalKit = skillKit(`@${id}/personal-kit`)

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: 'Acme', slug: workspaceId, createdAt: now })
  yield* db.insert(teams).values([
    { id: platform, organizationId: workspaceId, name: 'Platform', createdAt: now, updatedAt: now },
    { id: operations, organizationId: workspaceId, name: 'Operations', createdAt: now, updatedAt: now }
  ])
  yield* db.insert(users).values([
    { id: ada, name: 'Ada', email: `${ada}@example.com` },
    { id: grace, name: 'Grace', email: `${grace}@example.com` }
  ])
  yield* db.insert(members).values([
    { id: `${ada}-member`, organizationId: workspaceId, userId: ada, role: 'owner', createdAt: now },
    { id: `${grace}-member`, organizationId: workspaceId, userId: grace, createdAt: now }
  ])
  yield* db.insert(teamMembers).values([
    { id: `${ada}-platform`, teamId: platform, userId: ada, createdAt: now },
    { id: `${grace}-operations`, teamId: operations, userId: grace, createdAt: now }
  ])
})

contract("A person's Kit chain, for kitman sync", () => {
  beforeAll(
    () =>
      runtime.runPromise(
        Effect.gen(function* () {
          npm = yield* fakeNpmRegistry.pipe(Scope.provide(registryScope), Effect.provide(BunServices.layer))
          yield* seed

          for (const kit of [workspaceKit, platformKit, operationsKit, personalKit]) {
            yield* forgetHeld(kit)
            yield* npm.publish(kit).pipe(Effect.provide(BunServices.layer))
          }

          yield* Effect.all([
            as(ada).addKitInstall(workspaceId, { name: workspaceKit.name }),
            as(ada).addKitInstall(workspaceId, { name: platformKit.name, teamId: platform }),
            as(grace).addKitInstall(workspaceId, { name: operationsKit.name, teamId: operations }),
            as(ada).addKitInstall(workspaceId, { name: personalKit.name, me: true })
          ])
        })
      ),
    120_000
  )

  afterAll(() => runtime.dispose().then(() => Effect.runPromise(Scope.close(registryScope, Exit.void))))

  it.live(
    "lists a Team member's own Kits, then their Team's, then the Workspace's",
    () =>
      Effect.gen(function* () {
        const chain = yield* as(ada).getKitChain(workspaceId)
        const ours = new Set([workspaceKit, platformKit, operationsKit, personalKit].map(kit => kit.name))

        expect(chain.kits.filter(kit => ours.has(kit.name)).map(kit => [kit.name, kit.version])).toEqual([
          [personalKit.name, '1.0.0'],
          [platformKit.name, '1.0.0'],
          [workspaceKit.name, '1.0.0']
        ])
        expect(chain.skipped).toEqual([])
      }),
    60_000
  )

  it.live(
    "serves the setup archive of a Kit in the person's chain, and refuses one outside it",
    () =>
      Effect.gen(function* () {
        const mine = (yield* as(ada).getKitChain(workspaceId)).kits.find(kit => kit.name === platformKit.name)

        const theirs = (yield* as(grace).getKitChain(workspaceId)).kits.find(kit => kit.name === operationsKit.name)

        const served = yield* as(ada).getKitSetup(workspaceId, mine?.setupDigest ?? '')

        expect(digestSha256(served.archive, 'hex')).toBe(mine?.setupDigest)
        expect(served.archive).toContain(`The ${platformKit.name} guide.`)
        expect(yield* Effect.flip(as(ada).getKitSetup(workspaceId, theirs?.setupDigest ?? ''))).toMatchObject({
          status: 404
        })
      }),
    60_000
  )
})
