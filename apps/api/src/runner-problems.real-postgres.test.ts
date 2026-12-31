import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { deployedLoop } from '@kitman/application/deployed-loop'
import { createId, LiveEventTypes, type RunnerProblemReport } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  kits,
  kitVersions,
  liveEvents,
  members,
  notifications,
  organizations,
  repoBindings,
  runnerReplicas,
  runners,
  runs,
  runVerifications,
  teams,
  users,
  workUnits
} from '@kitman/db'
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

const asRunner = (runnerId: string) =>
  client({
    authorization: `Bearer agent:${runnerId}-agent`,
    [RunnerHeaders.runnerId]: runnerId,
    [RunnerHeaders.protocolVersion]: String(RunnerRpcProtocolVersion)
  })

const sandboxMissing: RunnerProblemReport = {
  code: 'sandbox_missing',
  message: 'Docker is not running on this machine.',
  fix: 'Start Docker, then run `kitman runner restart`.'
}

const hostOverloaded: RunnerProblemReport = {
  code: 'host_overloaded',
  message: 'Processes outside the Runner contend for the host CPU.',
  fix: 'Stop or lower the competing workloads on the host.',
  reading: 'other processes use 62% of the host CPU, CPU PSI some=31.0%'
}

const memoryPressure: RunnerProblemReport = {
  code: 'memory_pressure',
  message: 'The host is short of memory.',
  fix: 'Free memory on the host.',
  reading: '9% RAM free'
}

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

const runnerProblemNotifications = (runnerId: string) =>
  inApp(
    Effect.flatMap(KitmanDb, db =>
      db
        .select({ recipient: notifications.recipientUserId, payload: notifications.payloadJson })
        .from(notifications)
        .where(
          and(
            eq(notifications.kind, 'runner_problem'),
            eq(notifications.subjectKind, 'runner'),
            eq(notifications.subjectId, runnerId)
          )
        )
    )
  )

const storedProblems = (runnerId: string) =>
  inApp(
    Effect.flatMap(KitmanDb, db =>
      db.select({ problems: runners.problemsJson }).from(runners).where(eq(runners.id, runnerId))
    )
  ).pipe(Effect.map(rows => rows.flatMap(({ problems }) => problems)))

const heartbeatEvents = (workspaceId: string) =>
  inApp(
    Effect.flatMap(KitmanDb, db =>
      db
        .select({ id: liveEvents.id })
        .from(liveEvents)
        .where(
          and(eq(liveEvents.type, LiveEventTypes.RunnerHeartbeatRecorded), eq(liveEvents.workspaceId, workspaceId))
        )
    )
  ).pipe(Effect.map(events => events.length))

const listed = (userId: string, workspaceId: string, runnerId: string) =>
  as(userId)
    .listRunners(workspaceId)
    .pipe(Effect.map(list => list.items.find(runner => runner.id === runnerId)))

/** Brings the Runner online on kitman `version`, with a replica of one slot. */
const onlineOn = (runnerId: string, workspaceId: string, version: string) =>
  inApp(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const now = toDate(wallClockMillis())

      yield* db.update(runners).set({ reportedVersion: version, lastHeartbeatAt: now }).where(eq(runners.id, runnerId))
      yield* db.insert(runnerReplicas).values({
        id: `${runnerId}-replica`,
        workspaceId,
        runnerId,
        name: `${runnerId}-replica`,
        status: 'active',
        healthStatus: 'healthy',
        drainState: 'accepting',
        capacityJson: { ioConcurrency: 1, computeConcurrency: 1 },
        lastHeartbeatAt: now,
        createdAt: now,
        updatedAt: now
      })
    })
  )

/** A running Release Run requested by `requestedByUserId`, whose deploy of `tag` waits for a Runner. */
const waitingDeploy = (workspaceId: string, requestedByUserId: string, tag: string) =>
  inApp(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const now = toDate(wallClockMillis())
      const runId = createId()
      const digest = digestSha256(workspaceId, 'hex')

      yield* deployedLoop({
        workspaceId,
        digest,
        loopSlug: 'release',
        manifest: { id: 'release', capabilities: ['publish_release'], checkout: 'none' },
        bundle: workspaceId
      })

      const [version] = yield* db
        .select({ id: kitVersions.id })
        .from(kitVersions)
        .innerJoin(kits, eq(kits.id, kitVersions.kitId))
        .where(eq(kits.workspaceId, workspaceId))
        .limit(1)

      const teamId = `${workspaceId}-team`

      yield* db.insert(teams).values({ id: teamId, organizationId: workspaceId, name: 'Platform', createdAt: now })
      yield* db.insert(repoBindings).values({
        id: `${workspaceId}-repo`,
        workspaceId,
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: workspaceId,
        name: 'platform',
        defaultTargetBranch: 'main',
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runs).values({
        id: runId,
        workspaceId,
        teamId,
        loopId: 'release',
        resourceVersion: 1,
        claimable: false,
        status: 'running',
        kitVersionId: version?.id ?? null,
        kitBundleDigest: digest,
        repoBindingId: `${workspaceId}-repo`,
        triggerJson: {
          event: 'manual.requested',
          eventId: runId,
          occurredAt: now.toISOString(),
          metadata: { requestedByUserId }
        },
        stateJson: { stepStates: [], resultMetadata: {} },
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(workUnits).values({
        id: `${runId}-deploy`,
        workspaceId,
        teamId,
        runId,
        kind: 'verification',
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runVerifications).values({
        id: `${runId}-deploy`,
        workspaceId,
        teamId,
        runId,
        repoBindingId: `${workspaceId}-repo`,
        step: 'deploy',
        deferredName: 'deploy/deploy',
        revision: tag,
        checksJson: [],
        deployJson: { tag }
      })

      return runId
    })
  )

contract('Runner Problems on real PostgreSQL', () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(started)))

  it.effect(
    'a heartbeat carrying a Problem needs attention and tells the owner once, until a heartbeat clears it',
    () =>
      Effect.gen(function* () {
        const { workspaceId, ada, laptop } = yield* seedWorkspace

        yield* asRunner(laptop).heartbeatRunner(laptop, { problems: [sandboxMissing] })

        const reported = yield* listed(ada, workspaceId, laptop)

        expect(reported?.state).toMatchObject({
          kind: 'needs_attention',
          problems: [{ code: 'sandbox_missing', fix: 'Start Docker, then run `kitman runner restart`.' }],
          online: true
        })
        expect(reported?.credentialStatus).toBe('active')
        expect(yield* runnerProblemNotifications(laptop)).toEqual([
          {
            recipient: ada,
            payload: {
              runnerName: 'build-box',
              problem: 'Docker is not running on this machine.',
              fix: 'Start Docker, then run `kitman runner restart`.'
            }
          }
        ])

        yield* asRunner(laptop).heartbeatRunner(laptop, { problems: [sandboxMissing] })

        expect(yield* runnerProblemNotifications(laptop)).toHaveLength(1)

        yield* asRunner(laptop).heartbeatRunner(laptop, { problems: [] })

        expect((yield* listed(ada, workspaceId, laptop))?.state).toEqual({ kind: 'online' })
      })
  )

  it.effect("gives a Runner Problem's Inbox row the Runner's current status, for those who may see the Runner", () =>
    Effect.gen(function* () {
      const { workspaceId, ada, carol, laptop } = yield* seedWorkspace

      yield* asRunner(laptop).heartbeatRunner(laptop, { problems: [sandboxMissing] })
      yield* inApp(
        Effect.flatMap(KitmanDb, db =>
          db.insert(notifications).values({
            id: createId(),
            recipientUserId: carol,
            workspaceId,
            kind: 'runner_problem',
            subjectKind: 'runner',
            subjectId: laptop,
            cause: 'sandbox_missing',
            payloadJson: { runnerName: 'build-box' }
          })
        )
      )

      const subjectsOf = (userId: string) =>
        Effect.map(as(userId).listInbox(workspaceId), inbox => inbox.items.map(({ subject }) => subject))

      const projectedStatus = (yield* listed(ada, workspaceId, laptop))?.projectedStatus

      expect(projectedStatus?.kind).toBe('needs-attention')
      expect(yield* subjectsOf(ada)).toEqual([{ kind: 'runner', id: laptop, runner: projectedStatus }])
      expect(yield* subjectsOf(carol)).toEqual([{ kind: 'runner', id: laptop }])
    })
  )

  it.effect(
    'a heartbeat under host pressure stores the measurement that opened the Problem, and keeps it while open',
    () =>
      Effect.gen(function* () {
        const { laptop } = yield* seedWorkspace

        const opening = {
          cpu: { otherProcessesPercent: 62 },
          memory: { availablePercent: 41.5 },
          psi: { cpuSomeAvg10: 31, memorySomeAvg10: 0.4 }
        }

        const later = { cpu: { otherProcessesPercent: 38 } }

        yield* asRunner(laptop).heartbeatRunner(laptop, {
          problems: [{ ...hostOverloaded, measurement: opening }]
        })

        const [opened] = yield* storedProblems(laptop)

        expect(opened).toEqual({ ...hostOverloaded, measurement: opening, startedAt: expect.any(String) })

        yield* asRunner(laptop).heartbeatRunner(laptop, {
          problems: [{ ...hostOverloaded, reading: 'other processes use 38% of the host CPU', measurement: later }]
        })

        expect(yield* storedProblems(laptop)).toEqual([
          { ...opened, reading: 'other processes use 38% of the host CPU' }
        ])

        yield* asRunner(laptop).heartbeatRunner(laptop, { problems: [] })
        yield* asRunner(laptop).heartbeatRunner(laptop, { problems: [{ ...hostOverloaded, measurement: later }] })

        expect(yield* storedProblems(laptop)).toMatchObject([{ measurement: later }])
      })
  )

  it.effect('a heartbeat under host pressure without measurements stores none, also when a later one has them', () =>
    Effect.gen(function* () {
      const { laptop } = yield* seedWorkspace

      yield* asRunner(laptop).heartbeatRunner(laptop, { problems: [hostOverloaded] })

      const unmeasured = [{ ...hostOverloaded, startedAt: expect.any(String) }]

      expect(yield* storedProblems(laptop)).toStrictEqual(unmeasured)

      yield* asRunner(laptop).heartbeatRunner(laptop, {
        problems: [{ ...hostOverloaded, measurement: { cpu: { otherProcessesPercent: 62 } } }]
      })

      expect(yield* storedProblems(laptop)).toStrictEqual(unmeasured)
    })
  )

  it.effect('refuses a heartbeat whose measurement is not a percentage', () =>
    Effect.gen(function* () {
      const { laptop } = yield* seedWorkspace

      const refused = yield* asRunner(laptop)
        .heartbeatRunner(laptop, {
          problems: [{ ...hostOverloaded, measurement: { cpu: { otherProcessesPercent: 162 } } }]
        })
        .pipe(Effect.flip)

      expect(refused.status).toBe(400)
      expect(yield* storedProblems(laptop)).toEqual([])
    })
  )

  it.effect('a heartbeat that says work waits for memory shows it and tells nobody', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, laptop } = yield* seedWorkspace

      const short: RunnerProblemReport = {
        code: 'memory_short',
        message: 'Step "verify" is first in line and does not fit.',
        fix: 'Wait for running work to finish, or free memory on the host.',
        reading: '9 GiB needed, 4 GiB free'
      }

      yield* asRunner(laptop).heartbeatRunner(laptop, { problems: [short] })

      expect((yield* listed(ada, workspaceId, laptop))?.state).toMatchObject({
        kind: 'needs_attention',
        problems: [short]
      })
      expect(yield* runnerProblemNotifications(laptop)).toEqual([])
    })
  )

  it.effect("keeps one replica's Problem open through another replica's heartbeats, and tells the owner once", () =>
    Effect.gen(function* () {
      const { workspaceId, ada, laptop } = yield* seedWorkspace
      yield* onlineOn(laptop, workspaceId, '0.138.0')
      const stalled = `${laptop}-replica`
      const healthy = `${laptop}-replica-2`

      yield* inApp(
        Effect.flatMap(KitmanDb, db =>
          db.insert(runnerReplicas).values({
            id: healthy,
            workspaceId,
            runnerId: laptop,
            name: healthy,
            status: 'active',
            healthStatus: 'healthy',
            drainState: 'accepting',
            capacityJson: { ioConcurrency: 1, computeConcurrency: 1 },
            lastHeartbeatAt: toDate(wallClockMillis()),
            createdAt: toDate(wallClockMillis()),
            updatedAt: toDate(wallClockMillis())
          })
        )
      )

      const claimsStalled: RunnerProblemReport = {
        code: 'claims_stalled',
        message:
          'Work waits for this Runner and it has a free slot, but none of its claims for it has been answered for 3 minutes.',
        fix: 'Restart the Runner. If it happens again, report it with the Runner’s log.',
        runnerReplicaId: stalled
      }

      yield* asRunner(laptop).heartbeatRunner(laptop, { runnerReplicaId: stalled, problems: [claimsStalled] })
      const opened = (yield* listed(ada, workspaceId, laptop))?.state

      yield* asRunner(laptop).heartbeatRunner(laptop, { runnerReplicaId: healthy, problems: [] })
      yield* asRunner(laptop).heartbeatRunner(laptop, { runnerReplicaId: stalled, problems: [claimsStalled] })

      expect((yield* listed(ada, workspaceId, laptop))?.state).toEqual(opened)
      expect(opened).toMatchObject({
        kind: 'needs_attention',
        problems: [{ code: 'claims_stalled', runnerReplicaId: stalled }]
      })
      expect(yield* runnerProblemNotifications(laptop)).toHaveLength(1)

      yield* asRunner(laptop).heartbeatRunner(laptop, { runnerReplicaId: stalled, problems: [] })

      expect((yield* listed(ada, workspaceId, laptop))?.state).toEqual({ kind: 'online' })
    })
  )

  it.effect('removing a personal Runner tells its owner once, with the fix for the machine it ran on', () =>
    Effect.gen(function* () {
      const { ada, laptop } = yield* seedWorkspace

      yield* as(ada).removeRunner(laptop)

      expect(yield* runnerProblemNotifications(laptop)).toEqual([
        {
          recipient: ada,
          payload: {
            runnerName: 'build-box',
            problem: expect.stringContaining('removed'),
            fix: expect.stringContaining('kitman pair')
          }
        }
      ])
    })
  )

  it.effect('a Runner removes itself with its own credential, and not another Runner', () =>
    Effect.gen(function* () {
      const { workspaceId, owner, laptop, shared } = yield* seedWorkspace

      const refused = yield* asRunner(laptop).removeRunner(shared).pipe(Effect.flip)

      expect(refused.status).toBe(403)

      yield* asRunner(shared).removeRunner(shared)

      expect(yield* listed(owner, workspaceId, shared)).toBeUndefined()
      expect(yield* listed(owner, workspaceId, laptop)).toBeDefined()
    })
  )

  it.effect('host pressure tells nobody, while a Problem to fix that opens beside it tells the owner once', () =>
    Effect.gen(function* () {
      const { ada, laptop } = yield* seedWorkspace

      yield* asRunner(laptop).heartbeatRunner(laptop, { problems: [hostOverloaded, memoryPressure] })

      expect((yield* storedProblems(laptop)).map(({ code }) => code)).toEqual(['host_overloaded', 'memory_pressure'])
      expect(yield* runnerProblemNotifications(laptop)).toEqual([])

      yield* asRunner(laptop).heartbeatRunner(laptop, { problems: [hostOverloaded, memoryPressure, sandboxMissing] })

      expect(yield* runnerProblemNotifications(laptop)).toEqual([
        {
          recipient: ada,
          payload: { runnerName: 'build-box', problem: sandboxMissing.message, fix: sandboxMissing.fix }
        }
      ])
    })
  )

  it.effect("a shared Runner's Problem tells each Workspace admin, not the person who set it up", () =>
    Effect.gen(function* () {
      const { workspaceId, owner, admin, shared } = yield* seedWorkspace

      yield* asRunner(shared).heartbeatRunner(shared, { problems: [sandboxMissing] })

      expect((yield* listed(owner, workspaceId, shared))?.state.kind).toBe('needs_attention')
      const recipients = (yield* runnerProblemNotifications(shared)).map(({ recipient }) => recipient)

      expect(recipients).toHaveLength(2)
      expect(new Set(recipients)).toEqual(new Set([admin, owner]))
    })
  )
  it.live(
    'a heartbeat on a new version is published at once, where one on the same version in that minute is not',
    () =>
      Effect.gen(function* () {
        const { workspaceId, ada, laptop } = yield* seedWorkspace
        const minute = (at: string | undefined) => Math.floor(Date.parse(at ?? '') / 60_000)
        const intoMinute = wallClockMillis() % 60_000

        // A heartbeat in a new minute is published anyway, so all three must share one.
        if (intoMinute > 45_000) yield* Effect.sleep(60_500 - intoMinute)

        const first = yield* asRunner(laptop).heartbeatRunner(laptop, {
          version: '0.10.51-101-gbd2b2002',
          container: false
        })

        const before = yield* heartbeatEvents(workspaceId)

        yield* asRunner(laptop).heartbeatRunner(laptop, { version: '0.10.51-101-gbd2b2002', container: false })

        expect(yield* heartbeatEvents(workspaceId)).toBe(before)

        const restarted = yield* asRunner(laptop).heartbeatRunner(laptop, {
          version: '0.10.51-112-g3fbb44e6',
          container: false
        })

        expect(minute(restarted.lastHeartbeatAt)).toBe(minute(first.lastHeartbeatAt))
        expect(yield* heartbeatEvents(workspaceId)).toBe(before + 1)
        expect((yield* as(ada).getRunner(laptop)).version).toBe('0.10.51-112-g3fbb44e6')
      }),
    // Above the longest wait for the next minute.
    30_000
  )

  it.effect(
    "tells a Runner's owner once when a deploy waits on its kitman version, which no online Runner can run",
    () =>
      Effect.gen(function* () {
        const { workspaceId, ada, laptop } = yield* seedWorkspace
        yield* onlineOn(laptop, workspaceId, '0.10.93')
        const release = yield* waitingDeploy(workspaceId, ada, '0.11.1')

        const claim = () =>
          asRunner(laptop).claimRunnerWorkUnit(laptop, {
            runnerReplicaId: `${laptop}-replica`,
            capacitySlot: 'slot-1',
            pool: 'compute',
            idempotencyKey: createId()
          })

        // Its heartbeat tells, whether or not it has a free slot to claim with.
        const heartbeat = () =>
          asRunner(laptop).heartbeatRunnerReplica(laptop, `${laptop}-replica`, { healthStatus: 'healthy' })

        yield* heartbeat()

        expect((yield* claim()).workUnit).toBeUndefined()
        expect(yield* runnerProblemNotifications(laptop)).toEqual([
          {
            recipient: ada,
            payload: {
              runnerName: 'build-box',
              problem: `Step deploy of Run ${release} waits, as no online Runner can run it: Runner "build-box" runs kitman 0.10.93, which does not run deploys.`,
              fix: expect.stringContaining('Update now on the Runners page')
            }
          }
        ])

        yield* heartbeat()

        expect(yield* runnerProblemNotifications(laptop)).toHaveLength(1)
      })
  )

  describe('projects the status of a Runner', () => {
    /** Heartbeats once, then again after the staleness window has passed, so Kitman knows since when it is online. */
    const returned = (runnerId: string, problems: readonly RunnerProblemReport[] = []) =>
      Effect.gen(function* () {
        yield* asRunner(runnerId).heartbeatRunner(runnerId, {})
        yield* lastSeen(runnerId, 3600)

        return yield* asRunner(runnerId).heartbeatRunner(runnerId, { problems })
      })

    /** Moves the Runner's last heartbeat to `seconds` ago. */
    const lastSeen = (runnerId: string, seconds: number) => {
      const at = toDate(wallClockMillis() - seconds * 1000)

      return inApp(
        Effect.flatMap(KitmanDb, db => db.update(runners).set({ lastHeartbeatAt: at }).where(eq(runners.id, runnerId)))
      ).pipe(Effect.as(at))
    }

    const statusOf = (userId: string, runnerId: string) =>
      as(userId)
        .getRunner(runnerId)
        .pipe(Effect.map(runner => runner.projectedStatus))

    it.effect('in every read and change a person makes, and not in what the Runner is answered', () =>
      Effect.gen(function* () {
        const { workspaceId, owner, ada, laptop } = yield* seedWorkspace
        const teamId = `${workspaceId}-team`

        yield* inApp(
          Effect.flatMap(KitmanDb, db =>
            db.insert(teams).values({
              id: teamId,
              organizationId: workspaceId,
              name: 'Platform',
              createdAt: toDate(wallClockMillis())
            })
          )
        )

        const measurement = { cpu: { otherProcessesPercent: 89.2 } }
        const heartbeat = yield* returned(laptop, [{ ...hostOverloaded, measurement }])

        expect(heartbeat).not.toHaveProperty('projectedStatus')

        const slowed = {
          entity: 'runner',
          kind: 'slowed',
          role: 'warning',
          word: 'Slowed',
          reason: 'Other processes use 89% of the CPU',
          since: heartbeat.lastHeartbeatAt,
          action: { kind: 'see-load' },
          facts: { openProblems: 1, otherProcessesCpuPercent: 89 }
        }

        expect((yield* listed(ada, workspaceId, laptop))?.projectedStatus).toEqual(slowed)
        expect(yield* statusOf(ada, laptop)).toEqual(slowed)
        expect((yield* asRunner(laptop).getRunner(laptop)).projectedStatus).toEqual(slowed)
        expect((yield* as(ada).listForegroundRunners(teamId)).items).toMatchObject([
          { id: laptop, projectedStatus: slowed }
        ])

        const flightDeck = yield* as(owner).getRunnerFlightDeck(workspaceId)

        expect(flightDeck.runners.find(runner => runner.runnerId === laptop)?.projectedStatus).toEqual(slowed)
        expect((yield* as(ada).updateRunner(laptop, { name: 'mk-tower' })).projectedStatus).toEqual(slowed)
        expect((yield* as(ada).updateRunnerSettings(laptop, { ioConcurrency: 2 })).projectedStatus).toEqual(slowed)
        expect(
          (yield* as(owner).rescopeRunner(laptop, {
            ownership: { kind: 'personal', ownerUserId: ada, teamAccess: 'all' }
          })).projectedStatus
        ).toEqual(slowed)
      })
    )

    it.effect('since the heartbeat that brings it back after the staleness window, and not since any other', () =>
      Effect.gen(function* () {
        const { ada, laptop } = yield* seedWorkspace

        expect(yield* statusOf(ada, laptop)).toMatchObject({ kind: 'offline', since: null })

        const first = yield* asRunner(laptop).heartbeatRunner(laptop, {})

        expect(yield* statusOf(ada, laptop)).toMatchObject({ kind: 'online', since: first.lastHeartbeatAt })

        yield* asRunner(laptop).heartbeatRunner(laptop, {})

        expect((yield* statusOf(ada, laptop)).since).toBe(first.lastHeartbeatAt)

        const seen = yield* lastSeen(laptop, 3600)

        expect(yield* statusOf(ada, laptop)).toMatchObject({
          kind: 'offline',
          reason: 'Last seen 1h ago',
          since: toDate(seen.getTime() + 120_000).toISOString()
        })

        const back = yield* asRunner(laptop).heartbeatRunner(laptop, {})

        expect(yield* statusOf(ada, laptop)).toMatchObject({ kind: 'online', since: back.lastHeartbeatAt })
        expect(
          yield* inApp(
            Effect.flatMap(KitmanDb, db =>
              db.select({ onlineSince: runners.onlineSince }).from(runners).where(eq(runners.id, laptop))
            )
          )
        ).toEqual([{ onlineSince: toDate(back.lastHeartbeatAt ?? '') }])
      })
    )

    it.effect('since an unknown time for a Runner that was already online when Kitman began to record it', () =>
      Effect.gen(function* () {
        const { ada, laptop } = yield* seedWorkspace

        yield* lastSeen(laptop, 30)
        yield* asRunner(laptop).heartbeatRunner(laptop, {})

        expect(yield* statusOf(ada, laptop)).toMatchObject({ kind: 'online', since: null })
      })
    )

    it.live('since each Problem was resolved, whichever it leaves open', () =>
      Effect.gen(function* () {
        const { ada, laptop } = yield* seedWorkspace

        yield* returned(laptop, [sandboxMissing, hostOverloaded])

        expect(yield* statusOf(ada, laptop)).toMatchObject({ kind: 'needs-attention', reason: sandboxMissing.fix })

        yield* Effect.sleep(5)
        const fixed = yield* asRunner(laptop).heartbeatRunner(laptop, { problems: [hostOverloaded] })

        expect(yield* statusOf(ada, laptop)).toMatchObject({
          kind: 'slowed',
          reason: 'The host is busy',
          since: fixed.lastHeartbeatAt
        })

        yield* Effect.sleep(5)
        const eased = yield* asRunner(laptop).heartbeatRunner(laptop, { problems: [] })

        expect(yield* statusOf(ada, laptop)).toMatchObject({ kind: 'online', since: eased.lastHeartbeatAt })
      })
    )

    it.effect('in one summary of the Runners the person can see', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, carol, laptop, shared } = yield* seedWorkspace

        yield* returned(laptop, [hostOverloaded])
        yield* returned(shared)

        expect(yield* as(ada).getRunnerSummary(workspaceId)).toEqual({
          total: 2,
          counts: { online: 1, slowed: 1, needsAttention: 0, offline: 0 },
          word: '1 Runner slowed'
        })
        expect(yield* as(carol).getRunnerSummary(workspaceId)).toEqual({
          total: 1,
          counts: { online: 1, slowed: 0, needsAttention: 0, offline: 0 },
          word: 'All Runners online'
        })
      })
    )
  })

  it.effect.each([
    { gives: 'more memory than', environmentMemoryMib: 16_384, told: 1 },
    { gives: 'no more memory than', environmentMemoryMib: 8192, told: 0 }
  ])(
    "tells a Runner's owner of a deploy that ran out of memory $told times when it gives $gives that had",
    ({ environmentMemoryMib, told }) =>
      Effect.gen(function* () {
        const { workspaceId, ada, laptop } = yield* seedWorkspace
        yield* onlineOn(laptop, workspaceId, '0.10.93')
        const release = yield* waitingDeploy(workspaceId, ada, '0.11.1')

        yield* inApp(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const [runner] = yield* db.select().from(runners).where(eq(runners.id, laptop))

            if (runner === undefined) return yield* Effect.die('the Runner is gone')
            yield* db
              .update(runners)
              .set({
                settingsJson: { checkSandbox: 'vm' },
                capabilitiesJson: { ...runner.capabilitiesJson, environmentMemoryMib }
              })
              .where(eq(runners.id, laptop))
            yield* db
              .update(runVerifications)
              .set({ outOfMemoryJson: { work: { kind: 'setup' }, memoryMib: 8192, times: 1 } })
              .where(eq(runVerifications.runId, release))
          })
        )

        yield* asRunner(laptop).heartbeatRunnerReplica(laptop, `${laptop}-replica`, { healthStatus: 'healthy' })

        expect(yield* runnerProblemNotifications(laptop)).toHaveLength(told)
      })
  )
})
