import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import type { ResourcePool } from '@kitman/core'
import { agentWorkClaimable, eligibleRunnerOnline, KitmanDb, ProgramRunStore } from '@kitman/application'
import { deployedLoop } from '@kitman/application/deployed-loop'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  auditEvents,
  controlCommands,
  kitBundles,
  kits,
  kitVersions,
  members,
  organizations,
  repoBindings,
  runnerHarnessHolds,
  runnerReplicas,
  runners,
  runnerWorkspaceAttachments,
  runs,
  runVerifications,
  stepAttempts,
  teamMembers,
  teams,
  users,
  workUnits
} from '@kitman/db'
import { scratchDatabaseUrl } from '@kitman/db/migration-test-support'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { type KitmanClientError, KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { and, eq, inArray, sql } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Schedule from 'effect/Schedule'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import type { ActorContext } from './auth/actor-context'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import type { WorkSignalFanoutNotification } from './services/live-event-fanout.service'
import { RunnerService } from './services/runner.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = createId()

const acme = `${id}-acme`

const globex = `${id}-globex`

const elsewhere = `${id}-elsewhere`

const acmeTeam = `${id}-acme-platform`

const globexTeam = `${id}-globex-platform`

/** A private Globex Team its owner is not a member of. */
const secretTeam = `${id}-globex-secret`

const [ada, bob, carol, eve] = [`${id}-ada`, `${id}-bob`, `${id}-carol`, `${id}-eve`]

const laptop = `${id}-laptop`

const replica = `${laptop}-replica`

// Of its own: it sweeps the leases of every Workspace.
const runtime = ManagedRuntime.make(
  Layer.unwrap(
    Effect.map(scratchDatabaseUrl('runner-workspace-attachment'), url =>
      Layer.merge(AppLayer, AppConfigLive).pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              POSTGRES_URL: url,
              BETTER_AUTH_SECRET: testBetterAuthSecret,
              BETTER_AUTH_URL: 'http://localhost:3000',
              KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
              KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
            })
          )
        )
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

const now = () => toDate(wallClockMillis())

const write = <A, E>(change: (db: KitmanDb['Service']) => Effect.Effect<A, E>) =>
  inApp(Effect.flatMap(KitmanDb, change))

const refusal = <A>(request: Effect.Effect<A, KitmanClientError>) =>
  Effect.flip(request).pipe(Effect.map(error => ({ status: error.status, message: error.responseMessage })))

const foregroundIds = (userId: string, teamId: string) =>
  as(userId)
    .listForegroundRunners(teamId)
    .pipe(Effect.map(list => list.items.map(runner => runner.id)))

/** The build-box Runner itself, as its credential authenticates it in Acme. */
const runnerActor: ActorContext = {
  actorType: 'agent',
  actorId: `${laptop}-agent`,
  agentId: `${laptop}-agent`,
  runnerId: laptop,
  workspaceId: acme,
  activeWorkspaceId: acme
}

/** A slot's claim; retried with the same `idempotencyKey`, it hands back the lease it already holds. */
const claim = (capacitySlot: string, idempotencyKey: string = createId(), pool: ResourcePool = 'io') =>
  inApp(
    Effect.flatMap(RunnerService, service =>
      service.claimWorkUnit === undefined
        ? Effect.die('Work Unit claims are unavailable')
        : service.claimWorkUnit(runnerActor, laptop, {
            runnerReplicaId: replica,
            capacitySlot,
            pool,
            idempotencyKey
          })
    )
  ).pipe(Effect.map(claimed => claimed.workUnit))

const leaseOf = (workUnitId: string) =>
  write(db => db.select().from(workUnits).where(eq(workUnits.id, workUnitId))).pipe(Effect.map(([unit]) => unit))

/** The Workspace's Work Units the Runner holds a lease on. */
const leasedIn = (workspaceId: string) =>
  write(db =>
    db
      .select({ id: workUnits.id })
      .from(workUnits)
      .where(
        and(eq(workUnits.workspaceId, workspaceId), eq(workUnits.leaseOwnerId, laptop), eq(workUnits.status, 'active'))
      )
  ).pipe(Effect.map(rows => rows.map(row => row.id)))

const withPrograms = <A, E>(use: (store: ProgramRunStore['Service']) => Effect.Effect<A, E>) =>
  inApp(Effect.flatMap(ProgramRunStore, use))

const sweep = withPrograms(store => store.reofferExpiredLeases())

const leaveGlobex = (userId: string) =>
  write(db => db.delete(members).where(and(eq(members.organizationId, globex), eq(members.userId, userId))))

const joinGlobex = (userId: string) =>
  write(db =>
    db.insert(members).values({
      id: `${userId}-${globex}-member-${createId()}`,
      organizationId: globex,
      userId,
      role: 'member',
      createdAt: now()
    })
  )

/** Settles every Globex Work Unit, so a test's own work is the only work on offer there. */
const settleGlobex = write(db =>
  db
    .update(workUnits)
    .set({ status: 'canceled', leaseOwnerId: null, leaseRunnerReplicaId: null, leaseId: null, leaseExpiresAt: null })
    .where(eq(workUnits.workspaceId, globex))
)

const heartbeat = (workUnit: NonNullable<Effect.Success<ReturnType<typeof claim>>>) =>
  inApp(
    Effect.flatMap(RunnerService, service =>
      service.heartbeatWorkUnit === undefined
        ? Effect.die('Work Unit heartbeats are unavailable')
        : service.heartbeatWorkUnit(runnerActor, laptop, {
            workUnitId: workUnit.id,
            lease: {
              leaseOwnerId: workUnit.lease.leaseOwnerId,
              runnerReplicaId: workUnit.lease.runnerReplicaId,
              leaseId: workUnit.lease.leaseId,
              attempt: workUnit.lease.attempt,
              fencingToken: workUnit.lease.fencingToken,
              capacitySlot: workUnit.lease.capacitySlot
            }
          })
    ).pipe(Effect.exit)
  )

let held: Effect.Success<ReturnType<typeof claim>>

const claimable = (runId: string) =>
  write(db => db.transaction(tx => agentWorkClaimable(tx, { runId, choices: [{}], now: now() })))

const online = (runId: string) =>
  write(db =>
    Effect.gen(function* () {
      const [run] = yield* db.select().from(runs).where(eq(runs.id, runId))

      if (run === undefined) return yield* Effect.die(`Run ${runId} not found`)

      return { runId, served: yield* eligibleRunnerOnline(db, run, now()) }
    })
  )

const shownAs = (state: 'queued' | 'blocked') =>
  as(carol)
    .listRuns(globex, { states: [state], limit: 100 })
    .pipe(Effect.map(list => list.items.map(item => item.run.id)))

const leaseState = (workUnitId: string, leaseId: string) =>
  inApp(
    Effect.flatMap(RunnerService, service =>
      service.workUnitLeaseState === undefined
        ? Effect.die('Lease states are unavailable')
        : service.workUnitLeaseState(runnerActor, laptop, { workUnitId, leaseId })
    )
  )

const globexBundle = digestSha256(`${id}:globex`, 'hex')

/** A running Globex Run of `teamId` whose orchestration waits for a Runner. */
const queuedGlobexRun = (teamId: string, label: string, requestedByUserId = ada) =>
  write(db =>
    Effect.gen(function* () {
      const [version] = yield* db
        .select({ id: kitVersions.id })
        .from(kitVersions)
        .innerJoin(kits, eq(kits.id, kitVersions.kitId))
        .where(eq(kits.workspaceId, globex))
        .limit(1)

      const runId = `${id}-${label}`
      const at = now()

      yield* db.insert(runs).values({
        id: runId,
        workspaceId: globex,
        teamId,
        loopId: 'review-fix',
        resourceVersion: 1,
        claimable: false,
        status: 'running',
        kitVersionId: version?.id ?? null,
        kitBundleDigest: globexBundle,
        triggerJson: {
          event: 'manual.requested',
          eventId: runId,
          occurredAt: at.toISOString(),
          metadata: { requestedByUserId }
        },
        stateJson: { stepStates: [], resultMetadata: {} },
        createdAt: at,
        updatedAt: at
      })
      yield* db.insert(workUnits).values({
        id: `${runId}-orchestration`,
        workspaceId: globex,
        teamId,
        runId,
        kind: 'orchestration',
        createdAt: at,
        updatedAt: at
      })

      return runId
    })
  )

/** A check of `verified` and, younger, a Step of `stepped`, as the only Globex work on offer. */
const queueCheckAndStep = (verified: string, stepped: string, model: string) =>
  write(db =>
    Effect.gen(function* () {
      const at = now()
      yield* db.update(workUnits).set({ status: 'canceled' }).where(eq(workUnits.workspaceId, globex))
      yield* db
        .insert(repoBindings)
        .values({
          id: `${id}-globex-repo`,
          workspaceId: globex,
          teamId: globexTeam,
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: 'globex',
          name: 'platform',
          defaultTargetBranch: 'main',
          createdAt: at,
          updatedAt: at
        })
        .onConflictDoNothing()
      yield* db.insert(workUnits).values({
        id: `${verified}-verification`,
        workspaceId: globex,
        teamId: globexTeam,
        runId: verified,
        kind: 'verification',
        resourceClass: 'compute',
        createdAt: at,
        updatedAt: at
      })
      yield* db.insert(runVerifications).values({
        id: `${verified}-verification`,
        workspaceId: globex,
        teamId: globexTeam,
        runId: verified,
        repoBindingId: `${id}-globex-repo`,
        step: 'verify',
        deferredName: 'verify/verify',
        revision: 'abc123',
        checksJson: [{ name: 'test', command: 'bun test' }]
      })
      yield* db.insert(stepAttempts).values({
        id: `${stepped}-build`,
        workspaceId: globex,
        teamId: globexTeam,
        runId: stepped,
        stepKey: 'build',
        sequence: 0,
        required: true,
        outputRejections: 0,
        reviewEvidenceJson: [],
        attempt: 1,
        status: 'waiting',
        inputManifestJson: { manifestVersion: 1, assembledAt: at.toISOString(), entries: [] },
        executionJson: { agent: { id: 'implementer' }, metadata: {} },
        deferredName: 'agent_work/build',
        checkout: 'none',
        launchJson: {
          role: 'implementer',
          agentId: 'implementer',
          harness: 'claude',
          model,
          prompt: 'Build',
          outputSchema: { type: 'object' }
        },
        createdAt: at,
        updatedAt: at
      })
      yield* db.insert(workUnits).values({
        id: `${stepped}-build`,
        workspaceId: globex,
        teamId: globexTeam,
        runId: stepped,
        kind: 'agent_step',
        createdAt: at,
        updatedAt: at
      })
    })
  )

const seed = write(db =>
  Effect.gen(function* () {
    const at = now()

    for (const workspace of [acme, globex, elsewhere])
      yield* db.insert(organizations).values({ id: workspace, name: workspace, slug: workspace, createdAt: at })

    for (const person of [ada, bob, carol, eve])
      yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.test` })

    for (const [person, workspace] of [
      [ada, acme],
      [ada, globex],
      [bob, acme],
      [bob, globex],
      [carol, acme],
      [carol, globex],
      [eve, globex]
    ] as const)
      yield* db.insert(members).values({
        id: `${person}-${workspace}-member`,
        organizationId: workspace,
        userId: person,
        role: 'member',
        createdAt: at
      })

    yield* db.insert(teams).values([
      { id: acmeTeam, organizationId: acme, name: 'Platform', createdAt: at },
      { id: globexTeam, organizationId: globex, name: 'Globex', createdAt: at },
      { id: secretTeam, organizationId: globex, name: 'Secret', visibility: 'private', createdAt: at }
    ])
    yield* db.insert(teamMembers).values([
      { id: `${id}-ada-globex-team`, teamId: globexTeam, userId: ada, createdAt: at },
      { id: `${id}-carol-globex-team`, teamId: globexTeam, userId: carol, createdAt: at }
    ])
    yield* db.insert(agentHosts).values({ id: `${id}-host`, createdAt: at, updatedAt: at })
    yield* db.insert(agents).values({
      id: `${laptop}-agent`,
      name: 'runner',
      hostId: `${id}-host`,
      mode: 'autonomous',
      publicKey: '{}',
      metadata: encodeJsonStringSync({ workspaceId: acme, runnerId: laptop }),
      createdAt: at,
      updatedAt: at
    })
    yield* db.insert(runners).values({
      id: laptop,
      workspaceId: acme,
      agentIdentityId: `${laptop}-agent`,
      scopeKind: 'personal',
      ownerUserId: ada,
      teamAccessMode: 'all',
      name: 'build-box',
      status: 'active',
      capabilitiesJson: {
        harnesses: ['claude'],
        configWriters: [],
        sandboxBackends: [],
        deliveryTools: [],
        bun: { available: true },
        secretProviderTypes: []
      },
      lastHeartbeatAt: at,
      createdAt: at,
      updatedAt: at
    })
    // One slot across every Workspace the Runner serves.
    yield* db.insert(runnerReplicas).values({
      id: replica,
      workspaceId: acme,
      runnerId: laptop,
      name: 'replica-1',
      status: 'active',
      healthStatus: 'healthy',
      drainState: 'accepting',
      capacityJson: { ioConcurrency: 1, computeConcurrency: 1 },
      lastHeartbeatAt: at,
      createdAt: at,
      updatedAt: at
    })
  })
).pipe(
  Effect.andThen(
    inApp(
      deployedLoop({
        workspaceId: globex,
        digest: globexBundle,
        loopSlug: 'review-fix',
        manifest: { id: 'review-fix', capabilities: [], checkout: 'none' },
        bundle: 'review-fix'
      })
    )
  )
)

contract('Attaching a personal Runner to another Workspace on real PostgreSQL', () => {
  afterAll(() => runtime.dispose())

  beforeAll(() => Effect.runPromise(Effect.asVoid(started)))

  it.effect('only its owner attaches it, to a Workspace they are a member of, and it is then found there', () =>
    Effect.gen(function* () {
      yield* seed

      expect(yield* foregroundIds(ada, acmeTeam)).toEqual([laptop])
      expect(yield* foregroundIds(ada, globexTeam)).toEqual([])

      expect(yield* refusal(as(bob).attachRunnerWorkspace(laptop, { workspaceId: globex }))).toEqual({
        status: 403,
        message: "Only build-box's owner can attach it to another Workspace."
      })
      expect(yield* refusal(as(eve).attachRunnerWorkspace(laptop, { workspaceId: globex }))).toMatchObject({
        status: 403
      })
      expect(yield* refusal(as(ada).attachRunnerWorkspace(laptop, { workspaceId: elsewhere }))).toEqual({
        status: 404,
        message: 'Workspace not found'
      })
      expect(yield* refusal(as(ada).attachRunnerWorkspace(laptop, { workspaceId: acme }))).toEqual({
        status: 409,
        message: 'build-box already works in its own Workspace.'
      })

      const attached = yield* as(ada).attachRunnerWorkspace(laptop, { workspaceId: globex })

      expect(attached).toMatchObject({ runnerId: laptop, workspaceId: globex })
      expect(yield* as(ada).attachRunnerWorkspace(laptop, { workspaceId: globex })).toEqual(attached)
      expect((yield* as(ada).listRunnerWorkspaceAttachments(laptop)).items).toEqual([attached])
      expect(yield* refusal(as(bob).listRunnerWorkspaceAttachments(laptop))).toMatchObject({ status: 403 })

      // The same Runner, still in Acme: its owner finds it from both Workspaces, nobody else from either.
      expect(yield* foregroundIds(ada, globexTeam)).toEqual([laptop])
      expect(yield* foregroundIds(ada, acmeTeam)).toEqual([laptop])
      expect(yield* foregroundIds(bob, globexTeam)).toEqual([])
      expect(yield* foregroundIds(eve, globexTeam)).toEqual([])

      const [row] = yield* write(db => db.select().from(runners).where(eq(runners.id, laptop)))

      expect(row).toMatchObject({ workspaceId: acme, scopeKind: 'personal', ownerUserId: ada })
    })
  )

  it.effect(
    "schedules the owner's Globex work on the one Runner, within its slots, never another's or a private Team's",
    () =>
      Effect.gen(function* () {
        // Older than Ada's, so a claim would take it first if the Runner served it.
        const bobs = yield* queuedGlobexRun(globexTeam, 'bobs-run', bob)
        const secret = yield* queuedGlobexRun(secretTeam, 'secret-run')
        const reviewFix = yield* queuedGlobexRun(globexTeam, 'review-fix-run')
        const next = yield* queuedGlobexRun(globexTeam, 'next-run')

        expect(yield* claimable(reviewFix)).toBe(true)
        expect(yield* claimable(secret)).toBe(false)
        expect(yield* claimable(bobs)).toBe(false)
        expect(yield* online(reviewFix)).toEqual({ runId: reviewFix, served: true })
        expect(yield* online(secret)).toEqual({ runId: secret, served: false })
        // Ada's Runner serves only Ada's work: Bob's Run waits for no Runner, and shows so.
        expect(yield* online(bobs)).toEqual({ runId: bobs, served: false })
        expect(yield* shownAs('blocked')).toContain(bobs)
        expect(yield* shownAs('blocked')).not.toContain(reviewFix)
        expect(yield* shownAs('queued')).toContain(reviewFix)
        expect(yield* shownAs('queued')).not.toContain(bobs)

        const first = yield* claim('slot-1')

        expect(first).toMatchObject({ kind: 'orchestration', runId: reviewFix })
        held = first

        // Its only slot is taken: the next Globex Run waits, whichever Workspace it is in.
        expect(yield* claim('slot-2')).toBeUndefined()
        expect(yield* claimable(next)).toBe(true)
      })
  )

  it.effect('detaching ends the lease it holds there at once, and stops it taking Globex work', () =>
    Effect.gen(function* () {
      if (held === undefined) return yield* Effect.die('The review-fix Run was not claimed')
      const key = (yield* leaseOf(held.id))?.claimIdempotencyKey ?? ''

      expect(Exit.isSuccess(yield* heartbeat(held))).toBe(true)
      expect((yield* claim('slot-1', key))?.id).toBe(held.id)

      // A replica under host pressure reports itself degraded and draining: it takes no new work, but keeps what it holds.
      const pressured = (healthStatus: 'healthy' | 'degraded', drainState: 'accepting' | 'draining') =>
        write(db =>
          db
            .update(runnerReplicas)
            .set({ healthStatus, drainState, lastHeartbeatAt: now() })
            .where(eq(runnerReplicas.id, replica))
        )

      yield* pressured('degraded', 'draining')
      expect(Exit.isSuccess(yield* heartbeat(held))).toBe(true)
      expect(Exit.isFailure(yield* Effect.exit(claim('slot-2')))).toBe(true)
      yield* pressured('healthy', 'accepting')

      expect(yield* refusal(as(bob).detachRunnerWorkspace(laptop, globex))).toMatchObject({ status: 403 })
      expect(yield* as(ada).detachRunnerWorkspace(laptop, globex)).toEqual({ removed: true })

      const reachChanges = yield* write(db =>
        db
          .select({ id: organizations.id, at: organizations.runnerReachChangedAt })
          .from(organizations)
          .where(inArray(organizations.id, [acme, globex]))
      )

      expect(reachChanges.flatMap(workspace => (workspace.at === null ? [] : [workspace.id]))).toEqual([globex])

      // Its lease there is gone: a heartbeat, or the claim retried, gets nothing.
      expect(yield* leasedIn(globex)).toEqual([])
      expect((yield* leaseOf(held.id))?.leaseId).toBeNull()
      expect(Exit.isFailure(yield* heartbeat(held))).toBe(true)
      expect(yield* claim('slot-1', key)).toBeUndefined()

      expect(yield* as(ada).detachRunnerWorkspace(laptop, globex)).toEqual({ removed: false })
      expect(yield* claim('slot-1')).toBeUndefined()
      expect(yield* claimable(`${id}-next-run`)).toBe(false)
      expect(yield* foregroundIds(ada, globexTeam)).toEqual([])
      expect(yield* foregroundIds(ada, acmeTeam)).toEqual([laptop])
    })
  )

  it.effect('its owner leaving the Workspace refuses the lease it holds there from the next call', () =>
    Effect.gen(function* () {
      yield* as(ada).attachRunnerWorkspace(laptop, { workspaceId: globex })
      expect(yield* claimable(`${id}-next-run`)).toBe(true)

      const key = createId()
      const again = yield* claim('slot-1', key)

      if (again === undefined) return yield* Effect.die('No Globex Run was claimed')
      expect(again.runId.startsWith(id)).toBe(true)

      yield* leaveGlobex(ada)

      // The attachment row stays, but nothing it held there answers to it any more.
      expect(Exit.isFailure(yield* heartbeat(again))).toBe(true)
      expect(yield* claim('slot-1', key)).toBeUndefined()
      expect(yield* claim('slot-1')).toBeUndefined()
      expect(yield* claimable(`${id}-next-run`)).toBe(false)

      // The worker's sweep takes the lease back, as it does one that ran out.
      yield* sweep
      expect(yield* leasedIn(globex)).toEqual([])

      yield* joinGlobex(ada)
    })
  )

  it.live('reads the attachment in the claim itself, so a claim waiting on the slot sees a membership end', () =>
    Effect.gen(function* () {
      yield* settleGlobex
      yield* queuedGlobexRun(globexTeam, 'raced-run')

      const replicaHeld = yield* Deferred.make<number>()
      const claimWaits = yield* Deferred.make<void>()

      const holder = yield* Effect.forkChild(
        write(db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              const [backend] = yield* tx
                .select({ pid: sql<number>`pg_backend_pid()` })
                .from(runnerReplicas)
                .where(eq(runnerReplicas.id, replica))
                .for('no key update')

              yield* Deferred.succeed(replicaHeld, backend?.pid ?? 0)
              yield* Deferred.await(claimWaits)
            })
          )
        )
      )

      const pid = yield* Deferred.await(replicaHeld)
      const claiming = yield* Effect.forkChild(claim('slot-1'))

      yield* write(db =>
        db
          .select({
            blocked: sql<boolean>`exists (select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid)))`
          })
          .from(runnerReplicas)
          .where(eq(runnerReplicas.id, replica))
      ).pipe(Effect.repeat({ until: ([row]) => row?.blocked === true, schedule: Schedule.spaced('20 millis') }))

      yield* leaveGlobex(ada)
      yield* Deferred.succeed(claimWaits, undefined)
      yield* Fiber.join(holder)

      expect(yield* Fiber.join(claiming)).toBeUndefined()
      expect(yield* leasedIn(globex)).toEqual([])

      yield* joinGlobex(ada)
    })
  )

  it.effect('with selected Team access and no grants, it still verifies and runs Steps of its owner there', () =>
    Effect.gen(function* () {
      yield* settleGlobex
      yield* write(db =>
        Effect.andThen(
          db.update(runners).set({ teamAccessMode: 'selected' }).where(eq(runners.id, laptop)),
          db
            .update(runnerReplicas)
            .set({ capacityJson: { ioConcurrency: 2, computeConcurrency: 2 } })
            .where(eq(runnerReplicas.id, replica))
        )
      )

      const verified = yield* queuedGlobexRun(globexTeam, 'verified-run')
      const stepped = yield* queuedGlobexRun(globexTeam, 'stepped-run')
      const model = `model-${createId()}`

      yield* queueCheckAndStep(verified, stepped, model)

      expect(yield* claim('slot-1', createId(), 'compute')).toMatchObject({ kind: 'verification', runId: verified })

      const step = yield* withPrograms(store =>
        store.claimAgentStep({
          workspaceId: acme,
          teamIds: [],
          attachedWorkspaceIds: [globex],
          personalOwnerUserId: ada,
          runnerId: laptop,
          runnerReplicaId: replica,
          capacitySlot: 'slot-2',
          pool: 'io',
          idempotencyKey: createId(),
          harnesses: ['claude'],
          defaultHarness: 'claude',
          sandboxBackends: []
        })
      )

      if (step === undefined) return yield* Effect.die('The Globex Step was not claimed')
      expect(step.attempt.id).toBe(`${stepped}-build`)

      // A Harness that failed to start on the Runner is held on the Runner, in its own Workspace.
      yield* withPrograms(store =>
        store.completeAgentStep(
          {
            workUnitId: step.attempt.id,
            leaseOwnerId: laptop,
            runnerReplicaId: replica,
            leaseId: step.unit.leaseId ?? '',
            attempt: step.attempt.attempt,
            fencingToken: step.unit.fencingToken ?? '',
            capacitySlot: step.unit.capacitySlot ?? ''
          },
          { status: 'failed', failureSummary: 'claude failed to start', harnessHold: { reason: 'failed_to_start' } }
        )
      )

      expect(
        yield* write(db =>
          db
            .select({ workspaceId: runnerHarnessHolds.workspaceId, harness: runnerHarnessHolds.harness })
            .from(runnerHarnessHolds)
            .where(and(eq(runnerHarnessHolds.runnerId, laptop), eq(runnerHarnessHolds.model, model)))
        )
      ).toEqual([{ workspaceId: acme, harness: 'claude' }])
      expect(
        yield* write(db =>
          db
            .select({ attempt: stepAttempts.attempt, status: stepAttempts.status })
            .from(stepAttempts)
            .where(eq(stepAttempts.runId, stepped))
            .orderBy(stepAttempts.attempt)
        )
      ).toEqual([
        { attempt: 1, status: 'failed' },
        { attempt: 2, status: 'waiting' }
      ])
    })
  )

  it.effect('a claim for an io slot is offered the Step behind a check, in the same reach', () =>
    Effect.gen(function* () {
      yield* settleGlobex
      yield* write(db =>
        db
          .update(runnerReplicas)
          .set({ capacityJson: { ioConcurrency: 2, computeConcurrency: 2 } })
          .where(eq(runnerReplicas.id, replica))
      )

      const verified = yield* queuedGlobexRun(globexTeam, 'capped-verified-run')
      const stepped = yield* queuedGlobexRun(globexTeam, 'capped-stepped-run')
      yield* queueCheckAndStep(verified, stepped, `model-${createId()}`)

      expect(yield* claim('slot-1')).toMatchObject({ kind: 'agent_step', runId: stepped })
      expect(yield* claim('slot-2', createId(), 'compute')).toMatchObject({ kind: 'verification', runId: verified })
    })
  )

  it.effect('a Acme admin handing it to another owner ends its attachments, so it serves none of hers in Globex', () =>
    Effect.gen(function* () {
      yield* settleGlobex
      yield* write(db =>
        db
          .update(members)
          .set({ role: 'admin' })
          .where(and(eq(members.organizationId, acme), eq(members.userId, bob)))
      )
      yield* as(ada).attachRunnerWorkspace(laptop, { workspaceId: globex })

      const adas = yield* queuedGlobexRun(globexTeam, 'adas-rescoped-run')
      const leased = yield* claim('slot-1')

      expect(leased).toMatchObject({ runId: adas })

      const carols = yield* queuedGlobexRun(globexTeam, 'carols-run', carol)

      const rescoped = yield* as(bob).rescopeRunner(laptop, {
        ownership: { kind: 'personal', ownerUserId: carol, teamAccess: 'all' }
      })

      expect(rescoped.ownership).toEqual({ kind: 'personal', ownerUserId: carol, teamAccess: 'all' })
      expect(
        yield* write(db =>
          db.select().from(runnerWorkspaceAttachments).where(eq(runnerWorkspaceAttachments.runnerId, laptop))
        )
      ).toEqual([])
      expect(yield* leasedIn(globex)).toEqual([])
      expect(yield* foregroundIds(carol, globexTeam)).toEqual([])
      expect(yield* foregroundIds(ada, globexTeam)).toEqual([])
      expect(yield* foregroundIds(carol, acmeTeam)).toEqual([laptop])
      expect(yield* claimable(carols)).toBe(false)
      expect(yield* claim('slot-1')).toBeUndefined()
      expect(yield* claim('slot-2')).toBeUndefined()

      // Handed back, it still serves Globex only once its owner attaches it again.
      yield* as(bob).rescopeRunner(laptop, { ownership: { kind: 'personal', ownerUserId: ada, teamAccess: 'all' } })
      expect(yield* foregroundIds(ada, globexTeam)).toEqual([])
    })
  )

  it.live('an attach racing a change of owner either lands first and ends with it, or is refused', () =>
    Effect.gen(function* () {
      yield* settleGlobex

      const workspaceHeld = yield* Deferred.make<number>()
      const release = yield* Deferred.make<void>()
      const rescoped = yield* Deferred.make<void>()

      // Holds Globex, so the attach waits at its insert, after it has checked who owns the Runner.
      const holder = yield* Effect.forkChild(
        write(db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              const [backend] = yield* tx
                .select({ pid: sql<number>`pg_backend_pid()` })
                .from(organizations)
                .where(eq(organizations.id, globex))
                .for('update')

              yield* Deferred.succeed(workspaceHeld, backend?.pid ?? 0)
              yield* Deferred.await(release)
            })
          )
        )
      )

      const pid = yield* Deferred.await(workspaceHeld)

      const attaching = yield* Effect.forkChild(
        Effect.exit(as(ada).attachRunnerWorkspace(laptop, { workspaceId: globex }))
      )

      const waiting = (blockedOnHolder: boolean) =>
        write(db =>
          db.execute<{ waits: boolean }>(
            blockedOnHolder
              ? sql`select exists (select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))) as waits`
              : sql`select exists (
                  select 1 from pg_stat_activity attach
                  join pg_stat_activity rescope on attach.pid = any(pg_blocking_pids(rescope.pid))
                  where ${pid}::int = any(pg_blocking_pids(attach.pid))
                ) as waits`
          )
        ).pipe(Effect.map(result => result.rows[0]?.waits === true))

      yield* waiting(true).pipe(Effect.repeat({ until: waits => waits, schedule: Schedule.spaced('20 millis') }))

      const rescoping = yield* Effect.forkChild(
        as(bob)
          .rescopeRunner(laptop, { ownership: { kind: 'personal', ownerUserId: carol, teamAccess: 'all' } })
          .pipe(
            Effect.exit,
            Effect.tap(() => Deferred.succeed(rescoped, undefined))
          )
      )

      // The change of owner waits on the attach; without a shared lock it would finish here instead.
      yield* Effect.all([waiting(false), Deferred.isDone(rescoped)]).pipe(
        Effect.repeat({ until: ([waits, done]) => waits || done, schedule: Schedule.spaced('20 millis') })
      )

      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(holder)

      expect(Exit.isSuccess(yield* Fiber.join(attaching))).toBe(true)
      expect(Exit.isSuccess(yield* Fiber.join(rescoping))).toBe(true)
      expect(
        yield* write(db =>
          db.select().from(runnerWorkspaceAttachments).where(eq(runnerWorkspaceAttachments.runnerId, laptop))
        )
      ).toEqual([])
      expect(yield* foregroundIds(carol, globexTeam)).toEqual([])

      yield* as(bob).rescopeRunner(laptop, { ownership: { kind: 'personal', ownerUserId: ada, teamAccess: 'all' } })
    })
  )

  it.effect("reads the control commands and settled Runs of its owner's Globex work, never a private Team's", () =>
    Effect.gen(function* () {
      yield* settleGlobex
      yield* as(ada).attachRunnerWorkspace(laptop, { workspaceId: globex })

      const visible = yield* queuedGlobexRun(globexTeam, 'visible-settled-run')
      const hidden = yield* queuedGlobexRun(secretTeam, 'secret-settled-run')
      const bobs = yield* queuedGlobexRun(globexTeam, 'bobs-settled-run', bob)

      yield* write(db =>
        Effect.gen(function* () {
          for (const runId of [visible, hidden, bobs])
            yield* db.update(runs).set({ status: 'completed' }).where(eq(runs.id, runId))

          for (const [label, teamId, target] of [
            ['visible-run', globexTeam, { kind: 'run', id: visible }],
            ['secret-run', secretTeam, { kind: 'run', id: hidden }],
            ['visible-task', globexTeam, { kind: 'task', id: `${id}-visible-task` }],
            ['secret-task', secretTeam, { kind: 'task', id: `${id}-secret-task` }]
          ] as const)
            yield* db.insert(controlCommands).values({
              id: `${id}-${label}-command`,
              workspaceId: globex,
              teamId,
              targetJson: target,
              kind: 'cancel',
              payloadJson: { kind: 'cancel', data: {} },
              requestedByJson: { actorType: 'human', actorId: ada },
              idempotencyKey: `${id}-${label}-command`,
              status: 'accepted',
              createdAt: now()
            })
        })
      )

      const commandIds = (input: { readonly runId: string } | { readonly taskId: string }) =>
        inApp(Effect.flatMap(RunnerService, service => service.listControlCommands(runnerActor, laptop, input))).pipe(
          Effect.map(list => list.items.map(command => command.id))
        )

      expect(yield* commandIds({ runId: visible })).toEqual([`${id}-visible-run-command`])
      expect(yield* commandIds({ taskId: `${id}-visible-task` })).toEqual([`${id}-visible-task-command`])
      expect(Exit.isFailure(yield* Effect.exit(commandIds({ runId: hidden })))).toBe(true)
      expect(Exit.isFailure(yield* Effect.exit(commandIds({ runId: bobs })))).toBe(true)
      expect(yield* commandIds({ taskId: `${id}-secret-task` })).toEqual([])

      const settled = yield* inApp(
        Effect.flatMap(RunnerService, service =>
          service.settledRuns === undefined
            ? Effect.die('Settled Runs are unavailable')
            : service.settledRuns(runnerActor, laptop, [visible, hidden, bobs])
        )
      )

      expect(settled).toEqual([visible])
    })
  )

  it.effect("says who holds the Work Units of its owner's Globex work, and nothing of a private Team's", () =>
    Effect.gen(function* () {
      yield* settleGlobex
      yield* as(ada).attachRunnerWorkspace(laptop, { workspaceId: globex })

      const minutesFromNow = (minutes: number) => toDate(wallClockMillis() + minutes * 60_000)
      const unheld = { leaseOwnerId: null, leaseId: null, leaseExpiresAt: null, updatedAt: minutesFromNow(-31) }

      const unitWith = (name: string, state: Partial<typeof workUnits.$inferInsert>, teamId = globexTeam) =>
        Effect.gen(function* () {
          const runId = yield* queuedGlobexRun(teamId, `held-${name}-run`)

          const [unit] = yield* write(db =>
            db.update(workUnits).set(state).where(eq(workUnits.runId, runId)).returning({ id: workUnits.id })
          )

          return unit?.id ?? ''
        })

      const lease = (leaseOwnerId: string, minutes: number) => ({
        leaseOwnerId,
        leaseId: createId(),
        leaseExpiresAt: minutesFromNow(minutes)
      })

      const settled = yield* unitWith('settled', { ...unheld, status: 'completed' })
      const held = yield* unitWith('own', lease(laptop, 1))
      const elsewhere = yield* unitWith('other', lease(`${id}-another-runner`, 1))
      const released = yield* unitWith('released', unheld)
      const expired = yield* unitWith('expired', { ...lease(laptop, -5), updatedAt: minutesFromNow(-60) })
      const hidden = yield* unitWith('hidden', unheld, secretTeam)

      const holds = yield* inApp(
        Effect.flatMap(RunnerService, service =>
          service.workUnitHolds === undefined
            ? Effect.die('Holds are unavailable')
            : service.workUnitHolds(runnerActor, laptop, [settled, held, elsewhere, released, expired, hidden, 'gone'])
        )
      )

      const minutesUnclaimed = (workUnitId: string) =>
        holds.flatMap(hold =>
          hold.workUnitId === workUnitId && hold.state === 'unclaimed'
            ? [Math.round(hold.unclaimedMillis / 60_000)]
            : []
        )

      expect(new Map(holds.map(({ workUnitId, state }) => [workUnitId, state]))).toEqual(
        new Map([
          [settled, 'settled'],
          [held, 'held'],
          [elsewhere, 'held_elsewhere'],
          [released, 'unclaimed'],
          [expired, 'unclaimed']
        ])
      )
      expect(minutesUnclaimed(released)).toEqual([31])
      expect(minutesUnclaimed(expired)).toEqual([5])
      yield* settleGlobex
    })
  )

  it.effect("never claims its owner's Globex dev version, which runs only on a Runner of Globex", () =>
    Effect.gen(function* () {
      yield* settleGlobex

      const devRun = yield* queuedGlobexRun(globexTeam, 'dev-version-run')

      yield* write(db =>
        Effect.gen(function* () {
          const [released] = yield* db
            .select()
            .from(kitVersions)
            .innerJoin(kits, eq(kits.id, kitVersions.kitId))
            .where(eq(kits.workspaceId, globex))
            .limit(1)

          if (released === undefined) return yield* Effect.die('Globex has no Kit version')

          const devVersion = `${id}-globex-dev-version`

          yield* db.insert(kitVersions).values({
            ...released.kit_versions,
            id: devVersion,
            kitId: null,
            workspaceId: globex,
            number: 0,
            status: 'dev',
            deployedForUserId: ada
          })
          yield* db.update(runs).set({ kitVersionId: devVersion }).where(eq(runs.id, devRun))
        })
      )

      expect(yield* claimable(devRun)).toBe(false)
      expect(yield* claim('slot-1')).toBeUndefined()
      expect(yield* leasedIn(globex)).toEqual([])
    })
  )

  it.live("a replica subscribed before it changed hands hears the new owner's Workspaces once they attach it", () =>
    Effect.gen(function* () {
      yield* settleGlobex
      yield* write(db =>
        db.insert(members).values({
          id: `${carol}-${elsewhere}-member`,
          organizationId: elsewhere,
          userId: carol,
          role: 'member',
          createdAt: now()
        })
      )

      const heard: string[] = []

      const subscription = yield* inApp(
        Effect.flatMap(RunnerService, service =>
          service.subscribeWorkSignals === undefined
            ? Effect.die('Work signals are unavailable')
            : service.subscribeWorkSignals(runnerActor, laptop, notification =>
                Effect.sync(() => {
                  heard.push(notification.runnerId === undefined ? notification.workspaceId : 'runner')
                })
              )
        )
      )

      const signal = (workspaceId: string) =>
        write(db =>
          db.execute(sql`SELECT pg_notify('kitman_work_signal_fanout', ${encodeJsonStringSync({ workspaceId })})`)
        )

      const hears = (what: string, send: Effect.Effect<unknown>) =>
        Effect.andThen(
          send,
          Effect.sync(() => heard.includes(what))
        ).pipe(
          Effect.repeat({ until: done => done, schedule: Schedule.spaced('50 millis') }),
          Effect.timeoutOrElse({ duration: '5 seconds', orElse: () => Effect.succeed(false) })
        )

      // Listening before the Runner changes hands, as a replica connected earlier is.
      expect(yield* hears(acme, signal(acme))).toBe(true)

      yield* as(bob).rescopeRunner(laptop, { ownership: { kind: 'personal', ownerUserId: carol, teamAccess: 'all' } })
      yield* as(carol).attachRunnerWorkspace(laptop, { workspaceId: elsewhere })
      expect(yield* hears('runner', Effect.void)).toBe(true)
      expect(yield* hears(elsewhere, signal(elsewhere))).toBe(true)

      yield* inApp(subscription.dispose())
      yield* as(bob).rescopeRunner(laptop, { ownership: { kind: 'personal', ownerUserId: ada, teamAccess: 'all' } })
    })
  )

  it.live("hears a Globex Run's signal only while its owner can see the Run, else only a wake", () =>
    Effect.gen(function* () {
      yield* settleGlobex
      yield* as(ada).attachRunnerWorkspace(laptop, { workspaceId: globex })

      const visible = yield* queuedGlobexRun(globexTeam, 'visible-signal-run')
      const hidden = yield* queuedGlobexRun(secretTeam, 'secret-signal-run')
      const bobs = yield* queuedGlobexRun(globexTeam, 'bobs-signal-run', bob)

      const heard: WorkSignalFanoutNotification[] = []
      let lastBarrier: string | undefined

      const subscription = yield* inApp(
        Effect.flatMap(RunnerService, service =>
          service.subscribeWorkSignals === undefined
            ? Effect.die('Work signals are unavailable')
            : service.subscribeWorkSignals(runnerActor, laptop, notification =>
                Effect.sync(() => {
                  if (notification.workspaceId === globex) heard.push(notification)
                  else if (notification.workspaceId === acme) lastBarrier = notification.runId
                })
              )
        )
      )

      // Signals arrive in commit order, so once a later barrier is heard, earlier fixture signals have been too.
      let barriers = 0

      const flushed = Effect.gen(function* () {
        const barrier = `${id}-signal-barrier-${(barriers += 1)}`

        yield* write(db =>
          db.execute(
            sql`SELECT pg_notify('kitman_work_signal_fanout', ${encodeJsonStringSync({ workspaceId: acme, runId: barrier })})`
          )
        )
        yield* Effect.sync(() => lastBarrier === barrier).pipe(
          Effect.repeat({ until: done => done, schedule: Schedule.spaced('50 millis') }),
          Effect.timeout('5 seconds')
        )
      })

      const settles = (runIds: readonly string[]) =>
        Effect.gen(function* () {
          yield* flushed
          heard.length = 0

          for (const runId of runIds)
            yield* write(db =>
              db.execute(
                sql`SELECT pg_notify('kitman_work_signal_fanout', ${encodeJsonStringSync({ workspaceId: globex, teamId: secretTeam, runId, runSettled: true })})`
              )
            )

          yield* Effect.sync(() => heard.length >= runIds.length).pipe(
            Effect.repeat({ until: done => done, schedule: Schedule.spaced('50 millis') }),
            Effect.timeout('5 seconds')
          )

          return heard.flatMap(notification => (notification.runId === undefined ? ['wake'] : [notification.runId]))
        })

      expect((yield* settles([visible, hidden, bobs])).toSorted()).toEqual([visible, 'wake', 'wake'].toSorted())
      expect(heard.filter(notification => notification.runId === undefined)).toEqual([
        { workspaceId: globex },
        { workspaceId: globex }
      ])

      // Leaving Globex is read at the signal, though the subscription listed Globex before.
      yield* leaveGlobex(ada)
      expect(yield* settles([visible])).toEqual(['wake'])
      yield* joinGlobex(ada)

      yield* inApp(subscription.dispose())
    })
  )

  it.live("a replica subscribed before it changed hands hears the new owner's Globex Runs, never the old owner's", () =>
    Effect.gen(function* () {
      yield* settleGlobex
      yield* write(db =>
        db
          .insert(teamMembers)
          .values({ id: `${id}-ada-secret-signal-team`, teamId: secretTeam, userId: ada, createdAt: now() })
      )

      const adas = yield* queuedGlobexRun(secretTeam, 'adas-transferred-signal-run')
      const carols = yield* queuedGlobexRun(globexTeam, 'carols-transferred-signal-run', carol)

      const heard: WorkSignalFanoutNotification[] = []

      const subscription = yield* inApp(
        Effect.flatMap(RunnerService, service =>
          service.subscribeWorkSignals === undefined
            ? Effect.die('Work signals are unavailable')
            : service.subscribeWorkSignals(runnerActor, laptop, notification =>
                Effect.sync(() => {
                  if (notification.workspaceId === globex) heard.push(notification)
                })
              )
        )
      )

      yield* as(bob).rescopeRunner(laptop, { ownership: { kind: 'personal', ownerUserId: carol, teamAccess: 'all' } })
      yield* as(carol).attachRunnerWorkspace(laptop, { workspaceId: globex })

      const settles = (runId: string) =>
        Effect.gen(function* () {
          heard.length = 0

          // Sent again until heard, since Globex reaches the subscription once it reads the attach.
          yield* write(db =>
            db.execute(
              sql`SELECT pg_notify('kitman_work_signal_fanout', ${encodeJsonStringSync({ workspaceId: globex, runId, runSettled: true })})`
            )
          ).pipe(
            Effect.andThen(Effect.sleep('50 millis')),
            Effect.repeat({ until: () => heard.length > 0 }),
            Effect.timeout('5 seconds')
          )

          return [...new Set(heard.map(notification => notification.runId ?? 'wake'))]
        })

      expect(yield* settles(adas)).toEqual(['wake'])
      expect(yield* settles(carols)).toEqual([carols])

      yield* inApp(subscription.dispose())
      yield* write(db => db.delete(teamMembers).where(eq(teamMembers.id, `${id}-ada-secret-signal-team`)))
      yield* as(bob).rescopeRunner(laptop, { ownership: { kind: 'personal', ownerUserId: ada, teamAccess: 'all' } })
    })
  )

  it.effect("fetches the bundle of its owner's private Team Run in Globex only while they can read that Team", () =>
    Effect.gen(function* () {
      yield* settleGlobex
      yield* as(ada).attachRunnerWorkspace(laptop, { workspaceId: globex })
      yield* write(db =>
        db
          .insert(teamMembers)
          .values({ id: `${id}-ada-secret-bundle-team`, teamId: secretTeam, userId: ada, createdAt: now() })
      )

      const secretBundle = digestSha256(`${id}:secret-bundle`, 'hex')
      const secret = yield* queuedGlobexRun(secretTeam, 'secret-bundle-run')

      yield* write(db =>
        Effect.gen(function* () {
          yield* db.insert(kitBundles).values({ digest: secretBundle, bundle: Buffer.from('secret source') })
          yield* db.update(runs).set({ kitBundleDigest: secretBundle }).where(eq(runs.id, secret))
        })
      )

      const fetched = inApp(
        Effect.flatMap(RunnerService, service =>
          service.loopBundle === undefined
            ? Effect.die('Loop bundles are unavailable')
            : service.loopBundle(runnerActor, laptop, secretBundle)
        ).pipe(Effect.exit)
      )

      const served = yield* fetched

      expect(Exit.isSuccess(served) && served.value).toBe('secret source')

      yield* write(db => db.delete(teamMembers).where(eq(teamMembers.id, `${id}-ada-secret-bundle-team`)))
      expect(Exit.isFailure(yield* fetched)).toBe(true)

      // Nor does a Run its owner did not request hand it the bundle that Run pins.
      yield* write(db =>
        db
          .update(runs)
          .set({
            teamId: globexTeam,
            triggerJson: sql`jsonb_set(trigger_json, '{metadata,requestedByUserId}', ${JSON.stringify(bob)}::jsonb)`
          })
          .where(eq(runs.id, secret))
      )
      expect(Exit.isFailure(yield* fetched)).toBe(true)
    })
  )

  it.effect("reads its lease on a private Team's Run as revoked once its owner leaves that Team", () =>
    Effect.gen(function* () {
      yield* settleGlobex
      yield* write(db =>
        db
          .insert(teamMembers)
          .values({ id: `${id}-ada-secret-team`, teamId: secretTeam, userId: ada, createdAt: now() })
      )

      const secret = yield* queuedGlobexRun(secretTeam, 'secret-leased-run')
      const bobs = yield* queuedGlobexRun(globexTeam, 'bobs-unleased-run', bob)
      const leased = yield* claim('slot-1')

      if (leased === undefined) return yield* Effect.die('The private Run was not claimed')
      expect(leased.runId).toBe(secret)
      expect(yield* leaseState(leased.id, leased.lease.leaseId)).toBe('held')

      yield* write(db => db.delete(teamMembers).where(eq(teamMembers.id, `${id}-ada-secret-team`)))

      expect(yield* leaseState(leased.id, leased.lease.leaseId)).toBe('revoked')
      expect(Exit.isFailure(yield* heartbeat(leased))).toBe(true)
      // Work it neither serves nor holds is not found to it.
      expect(Exit.isFailure(yield* Effect.exit(leaseState(`${bobs}-orchestration`, leased.lease.leaseId)))).toBe(true)

      yield* sweep
    })
  )

  it.live(
    'shows the Harnesses held on it, why and until when, and its owner clears one once it is logged in again',
    () =>
      Effect.gen(function* () {
        const at = now().getTime()
        const resets = toDate(at + 7_200_000)
        const backoff = toDate(at + 900_000)

        yield* write(db =>
          db.insert(runnerHarnessHolds).values([
            {
              runnerId: laptop,
              workspaceId: acme,
              harness: 'antigravity',
              model: '',
              reason: 'login_refused',
              until: backoff
            },
            {
              runnerId: laptop,
              workspaceId: acme,
              harness: 'antigravity',
              model: 'gemini-pro',
              reason: 'out_of_quota',
              until: resets,
              quotaResetsAt: resets
            },
            {
              runnerId: laptop,
              workspaceId: acme,
              harness: 'pi',
              model: '',
              reason: 'out_of_quota',
              until: toDate(at - 1_000)
            }
          ])
        )

        const held = (yield* as(ada).listRunnerHarnessHolds(laptop)).items.filter(hold => hold.harness !== 'claude')

        expect(held).toEqual([
          {
            harness: 'antigravity',
            model: '',
            reason: 'login_refused',
            until: backoff.toISOString(),
            since: expect.any(String)
          },
          {
            harness: 'antigravity',
            model: 'gemini-pro',
            reason: 'out_of_quota',
            until: resets.toISOString(),
            quotaResetsAt: resets.toISOString(),
            since: expect.any(String)
          }
        ])
        expect(yield* refusal(as(eve).clearRunnerHarnessHold(laptop, 'antigravity'))).toMatchObject({ status: 403 })

        const heard: { readonly workspaceId: string; readonly runId?: string }[] = []

        const subscription = yield* inApp(
          Effect.flatMap(RunnerService, service =>
            service.subscribeWorkSignals === undefined
              ? Effect.die('Work signals are unavailable')
              : service.subscribeWorkSignals(runnerActor, laptop, notification =>
                  Effect.sync(() => void heard.push(notification))
                )
          )
        )

        const heardAcme = (runId: string | undefined, send: Effect.Effect<unknown>) =>
          Effect.andThen(
            send,
            Effect.sync(() => heard.some(signal => signal.workspaceId === acme && signal.runId === runId))
          ).pipe(
            Effect.repeat({ until: done => done, schedule: Schedule.spaced('50 millis') }),
            Effect.timeoutOrElse({ duration: '5 seconds', orElse: () => Effect.succeed(false) })
          )

        // Listening before the clear, as an idle slot is; the probe names a Run, so it is not taken for the wake.
        expect(
          yield* heardAcme(
            'probe',
            write(db =>
              db.execute(
                sql`SELECT pg_notify('kitman_work_signal_fanout', ${encodeJsonStringSync({ workspaceId: acme, runId: 'probe' })})`
              )
            )
          )
        ).toBe(true)

        expect(yield* as(ada).clearRunnerHarnessHold(laptop, 'antigravity')).toEqual({ cleared: 2 })
        expect(yield* heardAcme(undefined, Effect.void)).toBe(true)
        yield* inApp(subscription.dispose())

        expect(
          (yield* as(ada).listRunnerHarnessHolds(laptop)).items.filter(hold => hold.harness === 'antigravity')
        ).toEqual([])
        expect(
          yield* write(db =>
            db
              .select({ actorId: auditEvents.actorId, metadata: auditEvents.metadataJson })
              .from(auditEvents)
              .where(and(eq(auditEvents.entityId, laptop), eq(auditEvents.action, 'runner_harness_hold_cleared')))
          )
        ).toEqual([{ actorId: ada, metadata: { harness: 'antigravity', models: ['', 'gemini-pro'] } }])
      })
  )

  it.effect("records its owner's Claude login by kind and date alone, until they remove it or it changes hands", () =>
    Effect.gen(function* () {
      const logins = Effect.map(as(ada).listRunnerLogins(laptop), list => list.items)
      const setup = yield* as(ada).setRunnerLogin(laptop, 'claude', { kind: 'setup_token' })

      expect(setup).toEqual({ harness: 'claude', kind: 'setup_token', acceptedAt: expect.any(String) })
      expect(yield* logins).toEqual([setup])

      const normal = yield* as(ada).setRunnerLogin(laptop, 'claude', { kind: 'normal' })
      expect(yield* logins).toEqual([normal])

      // Bob is an admin, but the login is Ada's.
      for (const other of [bob, eve]) {
        expect(yield* refusal(as(other).setRunnerLogin(laptop, 'claude', { kind: 'normal' }))).toMatchObject({
          status: 403
        })
        expect(yield* refusal(as(other).removeRunnerLogin(laptop, 'claude'))).toMatchObject({ status: 403 })
      }

      const codex = yield* as(ada).setRunnerLogin(laptop, 'codex', { kind: 'normal' })
      expect(codex).toEqual({ harness: 'codex', kind: 'normal', acceptedAt: expect.any(String) })
      expect(yield* refusal(as(ada).setRunnerLogin(laptop, 'pi', { kind: 'normal' }))).toMatchObject({ status: 400 })
      expect(yield* as(ada).removeRunnerLogin(laptop, 'codex')).toEqual({ removed: true })

      expect(yield* as(ada).removeRunnerLogin(laptop, 'claude')).toEqual({ removed: true })
      expect(yield* as(ada).removeRunnerLogin(laptop, 'claude')).toEqual({ removed: false })
      expect(yield* logins).toEqual([])

      yield* as(ada).setRunnerLogin(laptop, 'claude', { kind: 'setup_token' })
      yield* as(ada).rescopeRunner(laptop, {
        ownership: { kind: 'personal', ownerUserId: ada, teamAccess: 'all' }
      })
      expect(yield* logins).toHaveLength(1)

      yield* as(bob).rescopeRunner(laptop, { ownership: { kind: 'workspace', teamAccess: 'all' } })
      expect((yield* as(bob).listRunnerLogins(laptop)).items).toEqual([])
      expect(yield* refusal(as(bob).setRunnerLogin(laptop, 'claude', { kind: 'normal' }))).toMatchObject({
        status: 409,
        message: expect.stringContaining('Shared Runners use API keys')
      })

      yield* as(bob).rescopeRunner(laptop, { ownership: { kind: 'personal', ownerUserId: ada, teamAccess: 'all' } })
      expect(yield* logins).toEqual([])
    })
  )

  it.effect('removing the Runner removes its attachments', () =>
    Effect.gen(function* () {
      yield* settleGlobex
      expect(yield* as(ada).removeRunner(laptop)).toEqual({ removed: true })
      expect(
        yield* write(db =>
          db.select().from(runnerWorkspaceAttachments).where(eq(runnerWorkspaceAttachments.runnerId, laptop))
        )
      ).toEqual([])
    })
  )
})
