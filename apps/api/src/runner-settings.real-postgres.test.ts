import { describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { agentHosts, agents, members, organizations, runners, users } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { RunnerHeaders, RunnerRpcProtocolVersion } from '@kitman/live/rpc/runner'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = createId()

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

/** Sign-in stubbed: `Bearer <user id>` is that person, and `Bearer agent:<id>` that agent. */
const auth = {
  handler: () => new Response('auth'),
  api: {
    oauth2UserInfo: ({ headers }: { readonly headers: Headers }) => {
      const userId = headers.get('authorization')?.replace('Bearer ', '')

      return Promise.resolve(userId === undefined ? null : { sub: userId, name: userId })
    },
    getSession: () => Promise.resolve(null),
    getAgentSession: ({ headers }: { readonly headers: Headers }) => {
      const agentId = headers.get('authorization')?.match(/^Bearer agent:(.+)$/)?.[1]

      return Promise.resolve(agentId === undefined ? null : { agent: { id: agentId, mode: 'autonomous' } })
    }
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

const client = (headers: Record<string, string>) =>
  new KitmanEffectClient({
    baseUrl: 'http://kitman.test',
    headers,
    fetch: Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) =>
        Effect.runPromise(started).then(api => api.handle(new Request(input, init))),
      { preconnect: () => {} }
    )
  })

const as = (userId: string) => client({ authorization: `Bearer ${userId}` })

const asRunner = (runnerId: string) =>
  client({
    authorization: `Bearer agent:${runnerId}-agent`,
    [RunnerHeaders.runnerId]: runnerId,
    [RunnerHeaders.protocolVersion]: String(RunnerRpcProtocolVersion)
  })

/** A Workspace whose owner and admin run it, a member who owns a personal Runner, and another who set up a shared one. */
const seedWorkspace = Effect.gen(function* () {
  const workspaceId = `${id}-workspace-${createId()}`
  const owner = `${workspaceId}-owner`
  const admin = `${workspaceId}-admin`
  const ada = `${workspaceId}-ada`
  const carol = `${workspaceId}-carol`
  const laptop = `${workspaceId}-laptop`
  const shared = `${workspaceId}-shared`
  const now = toDate(wallClockMillis())

  yield* inApp(
    Effect.gen(function* () {
      const db = yield* KitmanDb

      yield* db.insert(organizations).values({ id: workspaceId, name: 'Problems', slug: workspaceId, createdAt: now })

      for (const [userId, role] of [
        [owner, 'owner'],
        [admin, 'admin'],
        [ada, 'member'],
        [carol, 'member']
      ] as const) {
        yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.test` })
        yield* db
          .insert(members)
          .values({ id: `${userId}-member`, organizationId: workspaceId, userId, role, createdAt: now })
      }

      for (const [runnerId, scope] of [
        [laptop, { scopeKind: 'personal', ownerUserId: ada, createdByUserId: ada }],
        [shared, { scopeKind: 'workspace', createdByUserId: carol }]
      ] as const) {
        yield* db
          .insert(agentHosts)
          .values({ id: `${runnerId}-host`, status: 'active', createdAt: now, updatedAt: now })
        yield* db.insert(agents).values({
          id: `${runnerId}-agent`,
          name: 'runner',
          hostId: `${runnerId}-host`,
          status: 'active',
          mode: 'autonomous',
          publicKey: '{}',
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(runners).values({
          id: runnerId,
          workspaceId,
          agentIdentityId: `${runnerId}-agent`,
          credentialHostId: `${runnerId}-host`,
          credentialProvisionedAt: now,
          ...scope,
          teamAccessMode: 'all',
          name: runnerId === laptop ? 'mk-desktop' : 'build-farm',
          status: 'active',
          capabilitiesJson: {
            harnesses: ['claude'],
            configWriters: [],
            sandboxBackends: [],
            deliveryTools: [],
            bun: { available: true },
            secretProviderTypes: []
          },
          createdAt: now,
          updatedAt: now
        })
      }
    })
  )

  return { workspaceId, owner, admin, ada, carol, laptop, shared }
})

const pinned = (name: string) => `${name}@sha256:${'b'.repeat(64)}`

const applied = {
  concurrency: 2,
  sandbox: 'srt',
  dockerImage: null,
  checkHosts: [],
  checkDockerImage: null,
  checkRegistryImage: null,
  fullAccessAllowed: false
} as const

contract('Runner settings on real PostgreSQL', () => {
  it.effect(
    'a Runner without settings shows the defaults, and its first report of its environment is adopted once',
    () =>
      Effect.gen(function* () {
        const { ada, laptop } = yield* seedWorkspace

        expect((yield* as(ada).getRunner(laptop)).settings).toEqual({
          concurrency: 1,
          verificationConcurrency: 'auto',
          priority: 'normal',
          sandbox: 'srt',
          dockerImage: null,
          checkHosts: [],
          checkDockerImage: null,
          checkRegistryImage: null,
          failedWorkspaceRetentionHours: 0
        })

        const first = yield* asRunner(laptop).heartbeatRunner(laptop, {
          environmentSettings: { concurrency: 4, sandbox: 'host', checkHosts: ['registry.npmjs.org'] }
        })

        expect(first.settings).toMatchObject({ concurrency: 4, sandbox: 'host', checkHosts: ['registry.npmjs.org'] })

        const again = yield* asRunner(laptop).heartbeatRunner(laptop, { environmentSettings: { concurrency: 2 } })

        expect(again.settings?.concurrency).toBe(4)

        const history = yield* as(ada).listRunnerSettingsHistory(laptop)

        expect(
          history.items.map(({ setting, from, to, source, actorType }) => ({ setting, from, to, source, actorType }))
        ).toEqual(
          expect.arrayContaining([
            { setting: 'concurrency', from: 1, to: 4, source: 'environment', actorType: 'agent' },
            { setting: 'sandbox', from: 'srt', to: 'host', source: 'environment', actorType: 'agent' },
            { setting: 'checkHosts', from: [], to: ['registry.npmjs.org'], source: 'environment', actorType: 'agent' }
          ])
        )
        expect(history.items).toHaveLength(3)
      })
  )

  it.effect(
    "the owner changes a personal Runner's settings, its heartbeat reads them, and each change is recorded",
    () =>
      Effect.gen(function* () {
        const { ada, laptop } = yield* seedWorkspace

        const changed = yield* as(ada).updateRunnerSettings(laptop, {
          concurrency: 3,
          sandbox: 'docker',
          dockerImage: pinned('agents')
        })

        expect(changed.settings).toMatchObject({ concurrency: 3, sandbox: 'docker', dockerImage: pinned('agents') })

        // Each setting nobody has set is still adopted from the environment.
        const read = yield* asRunner(laptop).heartbeatRunner(laptop, {
          environmentSettings: { concurrency: 1, checkHosts: ['registry.npmjs.org'] },
          appliedSettings: applied
        })

        expect(read.settings).toMatchObject({ concurrency: 3, checkHosts: ['registry.npmjs.org'] })
        expect(read.appliedSettings).toEqual(applied)

        yield* as(ada).updateRunnerSettings(laptop, { concurrency: 2, dockerImage: null })

        const history = yield* as(ada).listRunnerSettingsHistory(laptop)

        const recorded = history.items.flatMap(({ setting, from, to, actorId, source }) =>
          source === 'environment'
            ? []
            : [
                {
                  setting,
                  from,
                  to,
                  actorId,
                  source
                }
              ]
        )

        expect(history.items.filter(change => change.source === 'environment')).toEqual([
          expect.objectContaining({ setting: 'checkHosts', from: [], to: ['registry.npmjs.org'] })
        ])

        const byAda = (changes: readonly object[]) =>
          changes.map(change => ({ ...change, actorId: ada, source: 'person' }))

        // Newest first: the second change, then the first.
        expect(recorded.slice(0, 2)).toEqual(
          expect.arrayContaining(
            byAda([
              { setting: 'concurrency', from: 3, to: 2 },
              { setting: 'dockerImage', from: pinned('agents'), to: null }
            ])
          )
        )
        expect(recorded.slice(2)).toEqual(
          expect.arrayContaining(
            byAda([
              { setting: 'concurrency', from: 1, to: 3 },
              { setting: 'sandbox', from: 'srt', to: 'docker' },
              { setting: 'dockerImage', from: null, to: pinned('agents') }
            ])
          )
        )
        expect(recorded).toHaveLength(5)

        for (const change of history.items) expect(Date.parse(change.changedAt)).not.toBeNaN()
      })
  )

  it.effect('verification concurrency is set, recorded and read like concurrency, even above it', () =>
    Effect.gen(function* () {
      const { ada, laptop } = yield* seedWorkspace

      const changed = yield* as(ada).updateRunnerSettings(laptop, { concurrency: 8, verificationConcurrency: 3 })

      expect(changed.settings).toMatchObject({ concurrency: 8, verificationConcurrency: 3 })

      const read = yield* asRunner(laptop).heartbeatRunner(laptop, {
        appliedSettings: { ...applied, concurrency: 8, verificationConcurrency: 3 }
      })

      expect(read.settings).toMatchObject({ concurrency: 8, verificationConcurrency: 3 })
      expect(read.appliedSettings?.verificationConcurrency).toBe(3)

      const above = yield* as(ada).updateRunnerSettings(laptop, { concurrency: 4, verificationConcurrency: 32 })

      expect(above.settings).toMatchObject({ concurrency: 4, verificationConcurrency: 32 })

      for (const verificationConcurrency of [0, -1, 2.5])
        expect(
          (yield* as(ada).updateRunnerSettings(laptop, { verificationConcurrency }).pipe(Effect.flip)).status
        ).toBe(400)
      expect((yield* as(ada).getRunner(laptop)).settings).toMatchObject({ concurrency: 4, verificationConcurrency: 32 })

      const history = yield* as(ada).listRunnerSettingsHistory(laptop)

      expect(history.items.map(({ setting, from, to }) => ({ setting, from, to }))).toEqual(
        expect.arrayContaining([{ setting: 'verificationConcurrency', from: 'auto', to: 3 }])
      )
    })
  )

  it.effect(
    'Priority is set, recorded and read like concurrency, with the Priority the Runner applies and why not',
    () =>
      Effect.gen(function* () {
        const { ada, laptop } = yield* seedWorkspace

        const changed = yield* as(ada).updateRunnerSettings(laptop, { priority: 'background' })

        expect(changed.settings?.priority).toBe('background')

        const reason = 'its machine has no systemd user manager it can reach'

        const read = yield* asRunner(laptop).heartbeatRunner(laptop, {
          appliedSettings: {
            ...applied,
            priority: 'normal',
            priorityNotApplied: reason,
            outsideSlice: true
          }
        })

        expect(read.settings?.priority).toBe('background')
        expect(read.appliedSettings).toMatchObject({
          priority: 'normal',
          priorityNotApplied: reason,
          outsideSlice: true
        })

        // A Runner from before Priority reports none.
        yield* asRunner(laptop).heartbeatRunner(laptop, { appliedSettings: applied })

        expect((yield* as(ada).getRunner(laptop)).appliedSettings).not.toHaveProperty('priority')

        // SAFETY: the API must refuse a Priority the SDK's types would never send.
        const idle = 'idle' as 'normal'
        const refused = yield* as(ada).updateRunnerSettings(laptop, { priority: idle }).pipe(Effect.flip)

        expect(refused.status).toBe(400)

        const history = yield* as(ada).listRunnerSettingsHistory(laptop)

        expect(history.items.map(({ setting, from, to, actorId }) => ({ setting, from, to, actorId }))).toEqual([
          { setting: 'priority', from: 'normal', to: 'background', actorId: ada }
        ])
      })
  )

  it.effect(
    "keeps each live replica's report of the containers its slice does not limit, and drops a stopped replica's",
    () =>
      Effect.gen(function* () {
        const { ada, laptop } = yield* seedWorkspace
        const runner = asRunner(laptop)
        const rootful = yield* runner.registerRunnerReplica(laptop, { name: 'rootful' })
        const rootless = yield* runner.registerRunnerReplica(laptop, { name: 'rootless' })

        const outside = [
          { containers: 'The Docker containers its Steps and checks start', reason: 'its daemon runs as root' }
        ]

        const rootfulReport = { replicaId: rootful.id, replicaName: rootful.name, outside }

        const report = (replica: typeof rootful, reported: typeof outside) =>
          runner.heartbeatRunner(laptop, {
            appliedSettings: {
              ...applied,
              containersOutsideSlice: [{ replicaId: replica.id, replicaName: replica.name, outside: reported }]
            }
          })

        expect((yield* report(rootful, outside)).appliedSettings?.containersOutsideSlice).toEqual([rootfulReport])
        yield* runner.heartbeatRunnerReplica(laptop, rootful.id, { healthStatus: 'healthy' })

        // The rootless replica, with nothing outside, leaves the rootful one's report while it is live.
        expect((yield* report(rootless, [])).appliedSettings?.containersOutsideSlice).toEqual([rootfulReport])

        // A Runner's heartbeat without reports keeps them too.
        expect((yield* runner.heartbeatRunner(laptop, { appliedSettings: applied })).appliedSettings).toMatchObject({
          containersOutsideSlice: [rootfulReport]
        })

        // A report under another replica's name is kept under its own name.
        expect(
          (yield* runner.heartbeatRunner(laptop, {
            appliedSettings: {
              ...applied,
              containersOutsideSlice: [{ ...rootfulReport, replicaName: rootless.name }]
            }
          })).appliedSettings?.containersOutsideSlice
        ).toEqual([rootfulReport])

        // A heartbeat carries its own replica's report only.
        const twice = yield* runner
          .heartbeatRunner(laptop, {
            appliedSettings: { ...applied, containersOutsideSlice: [rootfulReport, rootfulReport] }
          })
          .pipe(Effect.flip)

        expect(twice.status).toBe(400)

        // An id PostgreSQL text cannot hold matches no replica, rather than failing the heartbeat.
        expect(
          (yield* report({ ...rootless, id: 'replica\u0000' }, outside)).appliedSettings?.containersOutsideSlice
        ).toEqual([rootfulReport])

        // Stopping the replica drops its report, with no heartbeat after.
        yield* runner.stopRunnerReplica(laptop, rootful.id)

        expect((yield* as(ada).getRunner(laptop)).appliedSettings).not.toHaveProperty('containersOutsideSlice')
        expect((yield* report(rootless, [])).appliedSettings).not.toHaveProperty('containersOutsideSlice')

        // A replica id that is none of its replicas' is not kept.
        expect(
          (yield* report({ ...rootless, id: `${laptop}-not-a-replica` }, outside)).appliedSettings
        ).not.toHaveProperty('containersOutsideSlice')
      })
  )

  it.effect('concurrency takes any whole number from 1 up, and verification concurrency auto or one', () =>
    Effect.gen(function* () {
      const { ada, laptop } = yield* seedWorkspace

      const raised = yield* as(ada).updateRunnerSettings(laptop, { concurrency: 40, verificationConcurrency: 32 })

      expect(raised.settings).toMatchObject({ concurrency: 40, verificationConcurrency: 32 })

      for (const concurrency of [0, -1, 1.5]) {
        const refused = yield* as(ada).updateRunnerSettings(laptop, { concurrency }).pipe(Effect.flip)

        expect(refused.status).toBe(400)
      }

      expect((yield* as(ada).getRunner(laptop)).settings).toMatchObject({
        concurrency: 40,
        verificationConcurrency: 32
      })

      const automatic = yield* as(ada).updateRunnerSettings(laptop, { verificationConcurrency: 'auto' })

      expect(automatic.settings?.verificationConcurrency).toBe('auto')

      const history = yield* as(ada).listRunnerSettingsHistory(laptop)

      expect(history.items.map(({ setting, from, to }) => ({ setting, from, to }))).toEqual(
        expect.arrayContaining([
          { setting: 'concurrency', from: 1, to: 40 },
          { setting: 'verificationConcurrency', from: 'auto', to: 32 },
          { setting: 'verificationConcurrency', from: 32, to: 'auto' }
        ])
      )
    })
  )

  it.effect('a Runner that does not say it reads auto gets 32 in its place, and concurrency no higher than 32', () =>
    Effect.gen(function* () {
      const { ada, laptop } = yield* seedWorkspace

      yield* as(ada).updateRunnerSettings(laptop, { concurrency: 40 })

      const older = yield* asRunner(laptop).heartbeatRunner(laptop, { version: '0.43.0' })
      const unversioned = yield* asRunner(laptop).heartbeatRunner(laptop, {})

      expect(older.settings).toMatchObject({ concurrency: 32, verificationConcurrency: 32 })
      expect(unversioned.settings).toMatchObject({ concurrency: 32, verificationConcurrency: 32 })
      expect((yield* as(ada).getRunner(laptop)).settings).toMatchObject({
        concurrency: 40,
        verificationConcurrency: 'auto'
      })

      const current = yield* asRunner(laptop).heartbeatRunner(laptop, {
        version: '0.43.0-1-gdf97a0fdc',
        readsAutoSettings: true
      })

      expect(current.settings).toMatchObject({ concurrency: 40, verificationConcurrency: 'auto' })
    })
  )

  it.effect('only the owner or a Workspace admin changes them, and a shared Runner never takes host', () =>
    Effect.gen(function* () {
      const { admin, carol, laptop, shared } = yield* seedWorkspace

      expect((yield* as(carol).updateRunnerSettings(laptop, { concurrency: 2 }).pipe(Effect.flip)).status).toBe(403)
      expect((yield* as(carol).updateRunnerSettings(shared, { concurrency: 2 }).pipe(Effect.flip)).status).toBe(403)
      expect((yield* as(admin).updateRunnerSettings(laptop, { concurrency: 32 })).settings?.concurrency).toBe(32)
      expect((yield* as(admin).updateRunnerSettings(laptop, { concurrency: 2 })).settings?.concurrency).toBe(2)
      expect((yield* as(admin).updateRunnerSettings(shared, { sandbox: 'host' }).pipe(Effect.flip)).status).toBe(400)
      expect((yield* as(admin).updateRunnerSettings(shared, { concurrency: 0 }).pipe(Effect.flip)).status).toBe(400)
      expect(
        (yield* as(admin).updateRunnerSettings(shared, { dockerImage: 'agents:latest' }).pipe(Effect.flip)).status
      ).toBe(400)
      expect((yield* as(admin).getRunner(shared)).settings?.sandbox).toBe('docker')
    })
  )

  it.effect('a shared Runner never adopts a sandbox from its environment, which never gave it one', () =>
    Effect.gen(function* () {
      const { admin, shared } = yield* seedWorkspace

      for (const sandbox of ['host', 'srt'] as const)
        yield* asRunner(shared).heartbeatRunner(shared, { environmentSettings: { sandbox, concurrency: 2 } })

      expect((yield* as(admin).getRunner(shared)).settings).toMatchObject({ sandbox: 'docker', concurrency: 2 })
    })
  )

  it.effect('a setting a person chose, even its default, is never adopted from the environment', () =>
    Effect.gen(function* () {
      const { ada, laptop } = yield* seedWorkspace

      yield* as(ada).updateRunnerSettings(laptop, { concurrency: 1 })
      yield* asRunner(laptop).heartbeatRunner(laptop, { environmentSettings: { concurrency: 4 } })

      expect((yield* as(ada).getRunner(laptop)).settings?.concurrency).toBe(1)
    })
  )
})
