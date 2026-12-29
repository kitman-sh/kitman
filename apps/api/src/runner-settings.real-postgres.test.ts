import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import {
  createId,
  LiveEventTypes,
  RunnerExecutionBackendKinds,
  type RunnerSettingName,
  RunnerSettingNames,
  type RunnerReplicaTelemetry
} from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { agentHosts, agents, liveEvents, members, organizations, runners, users } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { RunnerHeaders, RunnerRpcProtocolVersion } from '@kitman/live/rpc/runner'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { and, eq } from 'drizzle-orm'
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

const runnerHeaders = (runnerId: string) => ({
  authorization: `Bearer agent:${runnerId}-agent`,
  [RunnerHeaders.runnerId]: runnerId,
  [RunnerHeaders.protocolVersion]: String(RunnerRpcProtocolVersion)
})

const asRunner = (runnerId: string) =>
  client({
    ...runnerHeaders(runnerId),
    [RunnerHeaders.sandboxes]: RunnerExecutionBackendKinds.join(','),
    [RunnerHeaders.settings]: RunnerSettingNames.join(',')
  })

/** A Runner from before `missing`, which names the settings it reads without it. */
const asRunnerBefore = (missing: RunnerSettingName, runnerId: string) =>
  client({
    ...runnerHeaders(runnerId),
    [RunnerHeaders.sandboxes]: RunnerExecutionBackendKinds.join(','),
    [RunnerHeaders.settings]: RunnerSettingNames.filter(setting => setting !== missing).join(',')
  })

/** A Runner from before `memoryGib` and `cpuCores`, which names no settings it reads. */
const asRunnerBeforeRoom = (runnerId: string) =>
  client({ ...runnerHeaders(runnerId), [RunnerHeaders.sandboxes]: RunnerExecutionBackendKinds.join(',') })

/** A Runner from before `vm`, which names no sandboxes it reads. */
const asRunnerBeforeVm = (runnerId: string) => client(runnerHeaders(runnerId))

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
          name: runnerId === laptop ? 'build-box' : 'build-farm',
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
  ioConcurrency: 2,
  sandbox: 'srt',
  dockerImage: null,
  checkHosts: [],
  checkDockerImage: null,
  checkRegistryImage: null,
  fullAccessAllowed: false
} as const

contract('Runner settings on real PostgreSQL', () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(started)))

  it.effect(
    'a Runner without settings shows the defaults, and its first report of its environment is adopted once',
    () =>
      Effect.gen(function* () {
        const { ada, laptop } = yield* seedWorkspace

        expect((yield* as(ada).getRunner(laptop)).settings).toEqual({
          ioConcurrency: 'auto',
          computeConcurrency: 'auto',
          priority: 'normal',
          sandbox: 'srt',
          checkSandbox: null,
          dockerImage: null,
          checkHosts: [],
          checkDockerImage: null,
          checkRegistryImage: null,
          failedWorkspaceRetentionHours: 0,
          memoryGib: 'auto',
          cpuCores: 'auto',
          previousHarnesses: [],
          environmentDiskGib: 'auto'
        })

        const first = yield* asRunner(laptop).heartbeatRunner(laptop, {
          environmentSettings: { ioConcurrency: 4, sandbox: 'host', checkHosts: ['registry.npmjs.org'] }
        })

        expect(first.settings).toMatchObject({ ioConcurrency: 4, sandbox: 'host', checkHosts: ['registry.npmjs.org'] })

        const again = yield* asRunner(laptop).heartbeatRunner(laptop, { environmentSettings: { ioConcurrency: 2 } })

        expect(again.settings?.ioConcurrency).toBe(4)

        const history = yield* as(ada).listRunnerSettingsHistory(laptop)

        expect(
          history.items.map(({ setting, from, to, source, actorType }) => ({ setting, from, to, source, actorType }))
        ).toEqual(
          expect.arrayContaining([
            { setting: 'ioConcurrency', from: 'auto', to: 4, source: 'environment', actorType: 'agent' },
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
          ioConcurrency: 3,
          sandbox: 'docker',
          dockerImage: pinned('agents')
        })

        expect(changed.settings).toMatchObject({ ioConcurrency: 3, sandbox: 'docker', dockerImage: pinned('agents') })

        // Each setting nobody has set is still adopted from the environment.
        const read = yield* asRunner(laptop).heartbeatRunner(laptop, {
          environmentSettings: { ioConcurrency: 1, checkHosts: ['registry.npmjs.org'] },
          appliedSettings: applied
        })

        expect(read.settings).toMatchObject({ ioConcurrency: 3, checkHosts: ['registry.npmjs.org'] })
        expect(read.appliedSettings).toEqual(applied)

        yield* as(ada).updateRunnerSettings(laptop, { ioConcurrency: 2, dockerImage: null })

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
              { setting: 'ioConcurrency', from: 3, to: 2 },
              { setting: 'dockerImage', from: pinned('agents'), to: null }
            ])
          )
        )
        expect(recorded.slice(2)).toEqual(
          expect.arrayContaining(
            byAda([
              { setting: 'ioConcurrency', from: 'auto', to: 3 },
              { setting: 'sandbox', from: 'srt', to: 'docker' },
              { setting: 'dockerImage', from: null, to: pinned('agents') }
            ])
          )
        )
        expect(recorded).toHaveLength(5)

        for (const change of history.items) expect(Date.parse(change.changedAt)).not.toBeNaN()
      })
  )

  it.effect('compute concurrency is set, recorded and read like io concurrency, even above it', () =>
    Effect.gen(function* () {
      const { ada, laptop } = yield* seedWorkspace

      const changed = yield* as(ada).updateRunnerSettings(laptop, { ioConcurrency: 8, computeConcurrency: 3 })

      expect(changed.settings).toMatchObject({ ioConcurrency: 8, computeConcurrency: 3 })

      const read = yield* asRunner(laptop).heartbeatRunner(laptop, {
        appliedSettings: { ...applied, ioConcurrency: 8, computeConcurrency: 3 }
      })

      expect(read.settings).toMatchObject({ ioConcurrency: 8, computeConcurrency: 3 })
      expect(read.appliedSettings?.computeConcurrency).toBe(3)

      const above = yield* as(ada).updateRunnerSettings(laptop, { ioConcurrency: 4, computeConcurrency: 32 })

      expect(above.settings).toMatchObject({ ioConcurrency: 4, computeConcurrency: 32 })

      for (const computeConcurrency of [0, -1, 2.5])
        expect((yield* as(ada).updateRunnerSettings(laptop, { computeConcurrency }).pipe(Effect.flip)).status).toBe(400)
      expect((yield* as(ada).getRunner(laptop)).settings).toMatchObject({ ioConcurrency: 4, computeConcurrency: 32 })

      const history = yield* as(ada).listRunnerSettingsHistory(laptop)

      expect(history.items.map(({ setting, from, to }) => ({ setting, from, to }))).toEqual(
        expect.arrayContaining([{ setting: 'computeConcurrency', from: 'auto', to: 3 }])
      )
    })
  )

  it.effect(
    'Priority is set, recorded and read like io concurrency, with the Priority the Runner applies and why not',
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

  it.effect("keeps the Steps whose agents' checks hold a replica's compute slots, until it reports none", () =>
    Effect.gen(function* () {
      const { laptop } = yield* seedWorkspace
      const runner = asRunner(laptop)
      const replica = yield* runner.registerRunnerReplica(laptop, { name: 'replica' })

      const reported = (telemetry: RunnerReplicaTelemetry) =>
        Effect.map(runner.heartbeatRunnerReplica(laptop, replica.id, { telemetry }), read => read.telemetry)

      const holding = { activeWorkUnits: 1, stepChecks: ['step-a', 'step-a'] }

      expect(yield* reported(holding)).toEqual(holding)
      expect(yield* reported({ activeWorkUnits: 1 })).toEqual({ activeWorkUnits: 1 })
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

  it.effect('io and compute concurrency each take auto or any whole number from 1 up', () =>
    Effect.gen(function* () {
      const { ada, laptop } = yield* seedWorkspace

      const raised = yield* as(ada).updateRunnerSettings(laptop, { ioConcurrency: 40, computeConcurrency: 32 })

      expect(raised.settings).toMatchObject({ ioConcurrency: 40, computeConcurrency: 32 })

      for (const ioConcurrency of [0, -1, 1.5]) {
        const refused = yield* as(ada).updateRunnerSettings(laptop, { ioConcurrency }).pipe(Effect.flip)

        expect(refused.status).toBe(400)
      }

      expect((yield* as(ada).getRunner(laptop)).settings).toMatchObject({
        ioConcurrency: 40,
        computeConcurrency: 32
      })

      const automatic = yield* as(ada).updateRunnerSettings(laptop, { computeConcurrency: 'auto' })

      expect(automatic.settings?.computeConcurrency).toBe('auto')

      const history = yield* as(ada).listRunnerSettingsHistory(laptop)

      expect(history.items.map(({ setting, from, to }) => ({ setting, from, to }))).toEqual(
        expect.arrayContaining([
          { setting: 'ioConcurrency', from: 'auto', to: 40 },
          { setting: 'computeConcurrency', from: 'auto', to: 32 },
          { setting: 'computeConcurrency', from: 32, to: 'auto' }
        ])
      )
    })
  )

  it.effect('only the owner or a Workspace admin changes them, and a shared Runner never takes host', () =>
    Effect.gen(function* () {
      const { admin, carol, laptop, shared } = yield* seedWorkspace

      expect((yield* as(carol).updateRunnerSettings(laptop, { ioConcurrency: 2 }).pipe(Effect.flip)).status).toBe(403)
      expect((yield* as(carol).updateRunnerSettings(shared, { ioConcurrency: 2 }).pipe(Effect.flip)).status).toBe(403)
      expect((yield* as(admin).updateRunnerSettings(laptop, { ioConcurrency: 32 })).settings?.ioConcurrency).toBe(32)
      expect((yield* as(admin).updateRunnerSettings(laptop, { ioConcurrency: 2 })).settings?.ioConcurrency).toBe(2)
      expect((yield* as(admin).updateRunnerSettings(shared, { sandbox: 'host' }).pipe(Effect.flip)).status).toBe(400)
      expect((yield* as(admin).updateRunnerSettings(shared, { ioConcurrency: 0 }).pipe(Effect.flip)).status).toBe(400)
      expect(
        (yield* as(admin).updateRunnerSettings(shared, { dockerImage: 'agents:latest' }).pipe(Effect.flip)).status
      ).toBe(400)
      expect((yield* as(admin).getRunner(shared)).settings?.sandbox).toBe('docker')
    })
  )

  it.effect(
    'an owner sets the checks alone to vm, a Workspace admin a shared Runner, and each change is recorded',
    () =>
      Effect.gen(function* () {
        const { ada, admin, laptop, shared } = yield* seedWorkspace

        for (const [person, runner, sandbox] of [
          [ada, laptop, 'srt'],
          [admin, shared, 'docker']
        ] as const) {
          const changed = yield* as(person).updateRunnerSettings(runner, { checkSandbox: 'vm' })

          expect(changed.settings).toMatchObject({ sandbox, checkSandbox: 'vm' })
          expect(changed.explicitSettings).toEqual(['checkSandbox'])
          expect((yield* as(person).getRunner(runner)).settings).toMatchObject({ sandbox, checkSandbox: 'vm' })
          expect((yield* asRunner(runner).heartbeatRunner(runner, {})).settings).toMatchObject({ checkSandbox: 'vm' })

          yield* as(person).updateRunnerSettings(runner, { checkSandbox: null })
          yield* as(person).updateRunnerSettings(runner, { sandbox: 'vm' })

          expect((yield* as(person).getRunner(runner)).settings).toMatchObject({ sandbox: 'vm', checkSandbox: null })

          const history = yield* as(person).listRunnerSettingsHistory(runner)

          expect(history.items.map(({ setting, from, to, actorId }) => ({ setting, from, to, actorId }))).toEqual([
            { setting: 'sandbox', from: sandbox, to: 'vm', actorId: person },
            { setting: 'checkSandbox', from: 'vm', to: null, actorId: person },
            { setting: 'checkSandbox', from: null, to: 'vm', actorId: person }
          ])
        }
      })
  )

  it.effect('a shared Runner never runs its checks on the host either', () =>
    Effect.gen(function* () {
      const { admin, ada, laptop, shared } = yield* seedWorkspace

      expect((yield* as(admin).updateRunnerSettings(shared, { checkSandbox: 'host' }).pipe(Effect.flip)).status).toBe(
        400
      )
      expect((yield* as(ada).updateRunnerSettings(laptop, { checkSandbox: 'host' })).settings?.checkSandbox).toBe(
        'host'
      )
    })
  )

  it.effect('a Runner from before vm is sent the default sandbox instead, and nothing else it cannot read', () =>
    Effect.gen(function* () {
      const { ada, admin, laptop, shared } = yield* seedWorkspace

      for (const [person, runner, sandbox] of [
        [ada, laptop, 'srt'],
        [admin, shared, 'docker']
      ] as const) {
        yield* as(person).updateRunnerSettings(runner, { sandbox: 'vm', checkSandbox: 'vm', ioConcurrency: 3 })

        // What it reported before it went back to an older kitman.
        yield* asRunner(runner).heartbeatRunner(runner, {
          capabilities: {
            harnesses: [],
            configWriters: [],
            executionBackends: ['host', 'vm'],
            sandboxBackends: ['srt', 'vm'],
            sandboxUnavailable: [
              { backend: 'docker', missing: ['no Docker image'] },
              { backend: 'vm', missing: ['no KVM'] }
            ],
            deliveryTools: [],
            bun: { available: true },
            secretProviderTypes: []
          },
          appliedSettings: { ...applied, sandbox: 'vm', checkSandbox: 'vm' }
        })

        const answer = yield* asRunnerBeforeVm(runner).heartbeatRunner(runner, {})

        expect(encodeUnknownJsonStringSync(answer)).not.toMatch(/"vm"|checkSandbox/u)
        expect(answer.settings).toMatchObject({ sandbox, ioConcurrency: 3 })
        expect(answer.capabilities).toMatchObject({
          executionBackends: ['host'],
          sandboxBackends: ['srt'],
          sandboxUnavailable: [{ backend: 'docker', missing: ['no Docker image'] }]
        })

        // Its settings stay as its owner set them, for when it updates.
        expect((yield* as(person).getRunner(runner)).settings).toMatchObject({ sandbox: 'vm', checkSandbox: 'vm' })
      }
    })
  )

  it.effect(
    'keeps where programs run for claims, and shows it to none, as a Runner from before it could not read it',
    () =>
      Effect.gen(function* () {
        const { admin, shared } = yield* seedWorkspace
        const report = { appliedSettings: { ...applied, programsInVm: true } }

        expect((yield* asRunner(shared).heartbeatRunner(shared, report)).appliedSettings).toEqual(applied)
        expect((yield* as(admin).getRunner(shared)).appliedSettings).toEqual(applied)
      })
  )

  it.effect('memory and processor are set, read back with what the Runner may use now, and each change recorded', () =>
    Effect.gen(function* () {
      const { ada, laptop } = yield* seedWorkspace

      const changed = yield* as(ada).updateRunnerSettings(laptop, { memoryGib: 24.5, cpuCores: 6 })

      expect(changed.settings).toMatchObject({ memoryGib: 24.5, cpuCores: 6 })
      expect(changed.explicitSettings).toEqual(['memoryGib', 'cpuCores'])

      const room = { memoryGib: 24.5, cpuCores: 6, othersUse: { memoryGib: 10, cpuCores: 1.5 } }
      const heard = yield* asRunner(laptop).heartbeatRunner(laptop, { appliedSettings: { ...applied, ...room } })

      expect(heard.settings).toMatchObject({ memoryGib: 24.5, cpuCores: 6 })
      expect((yield* as(ada).getRunner(laptop)).appliedSettings).toMatchObject(room)

      yield* as(ada).updateRunnerSettings(laptop, { memoryGib: 'auto' })

      for (const refused of [{ memoryGib: 0 }, { memoryGib: 0.5 }, { cpuCores: 0 }, { cpuCores: -1 }])
        expect((yield* as(ada).updateRunnerSettings(laptop, refused).pipe(Effect.flip)).status).toBe(400)
      expect((yield* as(ada).getRunner(laptop)).settings).toMatchObject({ memoryGib: 'auto', cpuCores: 6 })

      const history = yield* as(ada).listRunnerSettingsHistory(laptop)

      const recorded = history.items.map(({ setting, from, to, actorId, source }) => ({
        setting,
        from,
        to,
        actorId,
        source
      }))

      expect(recorded[0]).toEqual({
        setting: 'memoryGib',
        from: 24.5,
        to: 'auto',
        actorId: ada,
        source: 'person'
      })
      expect(recorded.slice(1)).toHaveLength(2)
      expect(recorded.slice(1)).toEqual(
        expect.arrayContaining([
          { setting: 'memoryGib', from: 'auto', to: 24.5, actorId: ada, source: 'person' },
          { setting: 'cpuCores', from: 'auto', to: 6, actorId: ada, source: 'person' }
        ])
      )
    })
  )

  it.effect('a Runner from before memory and processor is sent neither, and keeps every other setting', () =>
    Effect.gen(function* () {
      const { ada, laptop } = yield* seedWorkspace

      yield* as(ada).updateRunnerSettings(laptop, { memoryGib: 24, cpuCores: 6, checkSandbox: 'vm', ioConcurrency: 3 })

      // What it reported before it went back to an older kitman.
      yield* asRunner(laptop).heartbeatRunner(laptop, {
        appliedSettings: { ...applied, memoryGib: 24, cpuCores: 6, othersUse: { memoryGib: 1 } }
      })

      const answer = yield* asRunnerBeforeRoom(laptop).heartbeatRunner(laptop, {})

      expect(encodeUnknownJsonStringSync(answer)).not.toMatch(/memoryGib|cpuCores|othersUse/u)
      expect(answer.settings).toMatchObject({ checkSandbox: 'vm', ioConcurrency: 3 })
      expect(answer.explicitSettings).toEqual(['ioConcurrency', 'checkSandbox'])
      expect((yield* as(ada).getRunner(laptop)).settings).toMatchObject({ memoryGib: 24, cpuCores: 6 })
    })
  )

  it.effect('a disk budget for Environments reaches the Runner and is read back, but not by one from before it', () =>
    Effect.gen(function* () {
      const { ada, laptop } = yield* seedWorkspace

      yield* as(ada).updateRunnerSettings(laptop, { environmentDiskGib: 120, memoryGib: 24 })

      const heard = yield* asRunner(laptop).heartbeatRunner(laptop, {
        appliedSettings: { ...applied, environmentDiskGib: 100 }
      })

      expect(heard.settings).toMatchObject({ environmentDiskGib: 120 })
      expect((yield* as(ada).getRunner(laptop)).appliedSettings).toMatchObject({ environmentDiskGib: 100 })

      const before = yield* asRunnerBefore('environmentDiskGib', laptop).heartbeatRunner(laptop, {})
      expect(encodeUnknownJsonStringSync(before)).not.toContain('environmentDiskGib')
      expect(before.settings).toMatchObject({ memoryGib: 24 })

      expect((yield* as(ada).updateRunnerSettings(laptop, { environmentDiskGib: 19 }).pipe(Effect.flip)).status).toBe(
        400
      )
    })
  )

  it.effect('a Harness set to its previous version reaches the Runner, but not one from before the setting', () =>
    Effect.gen(function* () {
      const { ada, laptop } = yield* seedWorkspace

      yield* as(ada).updateRunnerSettings(laptop, { previousHarnesses: ['codex'], memoryGib: 24 })

      const heard = yield* asRunner(laptop).heartbeatRunner(laptop, {})
      expect(heard.settings).toMatchObject({ previousHarnesses: ['codex'], memoryGib: 24 })

      const before = yield* asRunnerBefore('previousHarnesses', laptop).heartbeatRunner(laptop, {})
      expect(encodeUnknownJsonStringSync(before)).not.toContain('previousHarnesses')
      expect(before.settings).toMatchObject({ memoryGib: 24 })
      expect(before.explicitSettings).toEqual(['memoryGib'])

      const history = yield* as(ada).listRunnerSettingsHistory(laptop)
      expect(history.items.find(({ setting }) => setting === 'previousHarnesses')).toMatchObject({
        from: [],
        to: ['codex'],
        actorId: ada
      })
    })
  )

  it.effect(
    'what a Runner may use now ends when it stops heartbeating, and its moving tells the live channel nothing',
    () =>
      Effect.gen(function* () {
        const { ada, laptop, workspaceId } = yield* seedWorkspace

        const beat = (memoryGib: number) =>
          asRunner(laptop).heartbeatRunner(laptop, { appliedSettings: { ...applied, memoryGib, cpuCores: 4 } })

        const heardAt = (at: number) =>
          inApp(
            Effect.flatMap(KitmanDb, db =>
              db
                .update(runners)
                .set({ lastHeartbeatAt: toDate(at) })
                .where(eq(runners.id, laptop))
            )
          )

        const recorded = inApp(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ id: liveEvents.id })
              .from(liveEvents)
              .where(
                and(
                  eq(liveEvents.type, LiveEventTypes.RunnerHeartbeatRecorded),
                  eq(liveEvents.workspaceId, workspaceId)
                )
              )
          )
        )

        yield* beat(40)
        const before = (yield* recorded).length

        // A heartbeat in a new minute is told whatever it reports, so each here follows one in its own minute.
        const quiet = Effect.gen(function* () {
          const minute = () => Math.floor(wallClockMillis() / 60_000)
          const started = minute()
          yield* heardAt(wallClockMillis())
          const told = (yield* recorded).length
          yield* beat(30)
          const after = (yield* recorded).length

          return minute() === started ? after - told : undefined
        })

        expect((yield* quiet) ?? (yield* quiet)).toBe(0)
        expect(before).toBeGreaterThan(0)
        expect((yield* as(ada).getRunner(laptop)).appliedSettings).toMatchObject({ memoryGib: 30, cpuCores: 4 })

        yield* heardAt(wallClockMillis() - 3_600_000)

        const offline = yield* as(ada).getRunner(laptop)

        expect(offline.state.kind).toBe('offline')
        expect(offline.appliedSettings).toEqual(applied)
      })
  )

  it.effect('a shared Runner never adopts a sandbox from its environment, which never gave it one', () =>
    Effect.gen(function* () {
      const { admin, shared } = yield* seedWorkspace

      for (const sandbox of ['host', 'srt'] as const)
        yield* asRunner(shared).heartbeatRunner(shared, { environmentSettings: { sandbox, ioConcurrency: 2 } })

      expect((yield* as(admin).getRunner(shared)).settings).toMatchObject({ sandbox: 'docker', ioConcurrency: 2 })
    })
  )

  it.effect('a setting a person chose, even its default, is never adopted from the environment', () =>
    Effect.gen(function* () {
      const { ada, laptop } = yield* seedWorkspace

      yield* as(ada).updateRunnerSettings(laptop, { ioConcurrency: 1 })
      yield* asRunner(laptop).heartbeatRunner(laptop, { environmentSettings: { ioConcurrency: 4 } })

      expect((yield* as(ada).getRunner(laptop)).settings?.ioConcurrency).toBe(1)
    })
  )
})
