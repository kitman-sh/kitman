import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, afterEach, beforeAll, beforeEach, describe } from '@effect/vitest'
import { journalFailure, runFailedEvent, runQuestionAskedEvent, UnsupportedEventType, createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  missions,
  notifications,
  organizations,
  pmRuns,
  repoBindings,
  runnerReplicas,
  runners,
  runs,
  teams,
  users,
  visions,
  workUnits
} from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { type InboxQueries, type Notifications, type TaskCommands, type TaskProgress } from '@kitman/tasks/application'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, asc, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import { KitmanDb, KitmanDbLive, type KitmanDbValue } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { ApplicationError } from './errors'
import { storeEventIn } from './event.service'
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- test harness moved from program-run.store.contract.test.ts
import { makeLocalObjectStorage, ObjectStorage } from './object-storage'
import { intakeIn } from './program-events'
import {
  ProgramRunStore,
  ProgramRunStoreLive,
  type ClaimedAgentStep,
  type ClaimedOrchestration,
  type EventRead,
  type ProgramLease,
  type ProgramRunStoreValue
} from './program-run.store'
import type { EnvironmentClaim } from './program-run/environment-room'
import { type RunFileStore, runFileStoreLayer } from './run-file.store'
import { RunOperations, RunOperationsLive, type RunOperationsValue } from './run-operations'
import { type RunService, RunServiceLive } from './run.service'
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- test harness moved from program-run.store.contract.test.ts
import { makeWorkspaceStorage, WorkspaceStorage } from './workspace-storage'

export const withStore = <A, E>(use: (store: ProgramRunStoreValue) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* use(yield* ProgramRunStore)
  })

export const withOperations = <A, E>(use: (operations: RunOperationsValue) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* use(yield* RunOperations)
  })

export const withDb = <A, E>(use: (db: KitmanDbValue) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* use(yield* KitmanDb)
  })

export const contract = testPostgresUrl === undefined ? describe.skip : describe

export const quotaBytes = 1024 ** 3

export type ProgramRunServices =
  | ProgramRunStore
  | RunOperations
  | RunService
  | RunFileStore
  | ObjectStorage
  | KitmanDb
  | Notifications
  | InboxQueries
  | TaskCommands
  | TaskProgress

export const humanActor = { actorType: 'human' as const, actorId: 'user-1' }

export const activeWorkUnits = (runId: string) =>
  withDb(db =>
    db
      .select({ id: workUnits.id })
      .from(workUnits)
      .where(and(eq(workUnits.runId, runId), eq(workUnits.kind, 'orchestration'), eq(workUnits.status, 'active')))
  ).pipe(Effect.map(rows => rows.length))

/**
 * Creates an isolated scratch Postgres database, ID namespace, object-storage temp dir, and ManagedRuntime so split
 * `program-run.store.*.contract.test.ts` files run safely in parallel with zero cross-file collisions or deadlocks.
 */
export const createProgramRunHarness = (tag: string) => {
  const id = `program-run-${tag}-${process.pid}-${wallClockMillis()}-${createId()}`

  const workspaceId = `${id}-workspace`

  const teamId = `${id}-team`

  const runnerId = `${id}-runner`

  const replicaA = `${id}-replica-a`

  const replicaB = `${id}-replica-b`

  const loopSlug = `${id}-hello`

  const digest = digestSha256(`${id}:new`, 'hex')

  const otherDigest = digestSha256(`${id}:old`, 'hex')

  const writerSlug = `${id}-writer`

  const writerDigest = digestSha256(`${id}:writer`, 'hex')

  const repositoryOwner = `acme-${process.pid}-${wallClockMillis()}`

  const seed = Effect.gen(function* () {
    const db = yield* KitmanDb
    const now = toDate(wallClockMillis())
    const teamId = `${id}-team`
    const hostId = `${id}-host`
    const agentId = `${id}-agent`

    yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
    yield* db
      .insert(teams)
      .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })
    yield* seedTeam(db, { workspaceId, teamId, key: 'GRT', name: 'Greeters' })
    yield* seedTeam(db, { workspaceId, teamId: `${id}-second-team`, key: 'SEC', name: 'Second' })
    yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now })
    yield* db.insert(agents).values({
      id: agentId,
      name: 'runner',
      hostId,
      mode: 'autonomous',
      publicKey: '{}',
      metadata: encodeJsonStringSync({ workspaceId, runnerId }),
      createdAt: now,
      updatedAt: now
    })
    yield* db.insert(runners).values({
      id: runnerId,
      workspaceId,
      agentIdentityId: agentId,
      scopeKind: 'workspace',
      teamAccessMode: 'all',
      name: 'Program runner',
      status: 'active',
      capabilitiesJson: {
        harnesses: [],
        configWriters: [],
        sandboxBackends: [],
        deliveryTools: [],
        bun: { available: true },
        secretProviderTypes: [],
        resourceLimits: {},
        profile: true
      },
      lastHeartbeatAt: now,
      createdAt: now,
      updatedAt: now
    })
    yield* db.insert(users).values({ id: 'user-1', name: 'User', email: 'user-1@example.com' }).onConflictDoNothing()
    yield* db
      .insert(members)
      .values({ id: `${id}-user-1`, organizationId: workspaceId, userId: 'user-1', createdAt: now })
    yield* db.insert(agents).values({
      id: `${agentId}-personal`,
      name: 'personal runner',
      hostId,
      mode: 'autonomous',
      publicKey: '{}',
      metadata: encodeJsonStringSync({ workspaceId, runnerId: `${runnerId}-personal` }),
      createdAt: now,
      updatedAt: now
    })
    // Provider-write Loops run by hand need their requester's personal Runner.
    yield* db.insert(runners).values({
      id: `${runnerId}-personal`,
      workspaceId,
      agentIdentityId: `${agentId}-personal`,
      scopeKind: 'personal',
      ownerUserId: 'user-1',
      teamAccessMode: 'all',
      name: 'Personal runner',
      status: 'active',
      capabilitiesJson: {
        harnesses: [],
        configWriters: [],
        sandboxBackends: [],
        deliveryTools: [],
        bun: { available: true },
        secretProviderTypes: [],
        resourceLimits: {},
        profile: true
      },
      createdAt: now,
      updatedAt: now
    })
    yield* db.insert(runnerReplicas).values(
      [replicaA, replicaB].map(replica => ({
        id: replica,
        workspaceId,
        runnerId,
        name: replica,
        status: 'active' as const,
        healthStatus: 'healthy' as const,
        drainState: 'accepting' as const,
        capacityJson: {},
        lastHeartbeatAt: now,
        createdAt: now,
        updatedAt: now
      }))
    )

    const manifest = { id: loopSlug, capabilities: ['ask', 'agent_work', 'call'], checkout: 'write' }
    yield* deployedLoop({
      workspaceId,
      digest: otherDigest,
      loopSlug,
      manifest,
      bundle: 'old'
    })
    yield* deployedLoop({
      workspaceId,
      digest,
      loopSlug,
      manifest,
      bundle: 'new'
    })
    yield* deployedLoop({
      workspaceId,
      digest: writerDigest,
      loopSlug: writerSlug,
      manifest: { id: writerSlug, capabilities: ['agent_work', 'change_request'], checkout: 'none' },
      bundle: 'writer'
    })

    for (const [loop, outcome] of [
      ['build', undefined],
      ['research', 'investigation']
    ] as const)
      yield* deployedLoop({
        workspaceId,
        digest: digestSha256(`${id}:${loop}`, 'hex'),
        loopSlug: loop,
        manifest: {
          id: loop,
          title: loop,
          ...(outcome === undefined ? undefined : { outcome }),
          capabilities: loop === 'build' ? ['agent_work', 'call'] : ['agent_work'],
          checkout: loop === 'build' ? 'write' : 'none',
          offers: loop === 'build' ? [{ id: 'build-again', title: 'Build again', loop }] : [],
          input: {
            type: 'object',
            properties: { taskId: { type: 'string' }, outcome: { type: 'string' } },
            required: ['taskId']
          }
        },
        bundle: loop
      })
    yield* db.insert(repoBindings).values({
      id: `${id}-repo`,
      workspaceId,
      teamId,
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: repositoryOwner,
      name: 'platform',
      defaultTargetBranch: 'master',
      createdAt: now,
      updatedAt: now
    })
  })

  const client = scratchDatabase(`program-run-${tag}`)
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))

  const objects = Layer.effect(ObjectStorage)(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: `kitman-checkpoints-${tag}-` })

      return makeLocalObjectStorage(fs, yield* Path.Path, { baseUrl: 'http://localhost:3000', rootDir, maxBytes: 1024 })
    })
  ).pipe(Layer.provide(BunServices.layer))

  const files = runFileStoreLayer({ maxFileBytes: 1024, maxFilesPerRun: 200 }).pipe(
    Layer.provide(Layer.merge(objects, Layer.succeed(WorkspaceStorage)(makeWorkspaceStorage(quotaBytes))))
  )

  const runtime = ManagedRuntime.make(
    Layer.provideMerge(
      Layer.mergeAll(RunOperationsLive, RunServiceLive, files),
      Layer.provideMerge(ProgramRunStoreLive, Layer.merge(database, objects))
    )
  )

  const run = <A, E>(effect: Effect.Effect<A, E, ProgramRunServices>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const reofferEveryExpiredLease = run(withStore(store => store.reofferExpiredLeases())).pipe(
    Effect.repeat({ until: reoffered => reoffered === 0 })
  )

  const failure = <A>(effect: Effect.Effect<A, Error, ProgramRunServices>) =>
    run(Effect.flip(effect)).pipe(Effect.map(error => (error instanceof ApplicationError ? error.code : error.message)))

  const setupAll = () => runtime.runPromise(seed)

  // The file runs past the replicas' stale window under load: without this, later Runs find no Runner online.
  const refreshReplicas = () =>
    runtime.runPromise(
      withDb(db =>
        db
          .update(runnerReplicas)
          .set({ lastHeartbeatAt: toDate(wallClockMillis()) })
          .where(inArray(runnerReplicas.id, [replicaA, replicaB]))
      )
    )

  // Leases expire while the file runs under load, so a Step left active would come up in every later test's claims.
  const cancelActiveSteps = () =>
    runtime.runPromise(
      withDb(db =>
        db
          .update(workUnits)
          .set({ status: 'canceled', settledAt: toDate(wallClockMillis()) })
          .where(and(eq(workUnits.kind, 'agent_step'), eq(workUnits.status, 'active')))
      )
    )

  const teardownAll = () => runtime.dispose()

  const admit = (loop = loopSlug, constraints?: readonly string[]) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore

      return yield* store.admit({
        workspaceId,
        teamId,
        loop,
        input: { name: 'Ada' },
        actor: { actorType: 'human', actorId: 'user-1' },
        requestedByUserId: 'user-1',
        ...(constraints === undefined ? undefined : { constraints })
      })
    })

  const claim = (replica: string, now?: Date) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore

      return yield* store.claimOrchestration({
        workspaceId,
        teamIds: [teamId],
        runnerId,
        runnerReplicaId: replica,
        capacitySlot: 'slot-1',
        idempotencyKey: createId(),
        leaseDurationSeconds: 60,
        ...(now === undefined ? undefined : { now })
      })
    })

  const leaseOf = (claimed: ClaimedOrchestration): ProgramLease => ({
    workUnitId: claimed.id,
    leaseOwnerId: claimed.lease.leaseOwnerId,
    runnerReplicaId: claimed.lease.runnerReplicaId,
    leaseId: claimed.lease.leaseId,
    attempt: claimed.lease.attempt,
    fencingToken: claimed.lease.fencingToken,
    capacitySlot: claimed.lease.capacitySlot
  })

  /**
   * How often a claim is tried again: after finding nothing, 50 ms apart, and after claiming another's Work Unit or
   * Step, which other files' lease sweeps re-offer. Enough for a loaded machine.
   */
  const lockedClaimWaits = 200
  const othersSkipped = 200

  const claimRun = (runId: string, replica = replicaA) =>
    Effect.gen(function* () {
      // Earlier tests leave Runs on offer; claim until this Run's Work Unit comes up.
      for (let skipped = 0, waited = 0; skipped < othersSkipped && waited < lockedClaimWaits;) {
        const claimed = yield* claim(replica)

        // Another test file's lease sweep may hold the Work Unit for a moment, and a claim skips locked rows.
        if (claimed === undefined) {
          waited++
          yield* Effect.sleep('50 millis')
          continue
        }

        if (claimed.runId === runId) return claimed
        skipped++
        const store = yield* ProgramRunStore
        yield* store.suspend(leaseOf(claimed))
      }

      return yield* Effect.die(`no Work Unit for ${runId}`)
    })

  const launchStep = (
    lease: ProgramLease,
    step: string,
    deferredName = `agent_work/${step}`,
    options: { readonly steers?: 'leave' } = {}
  ) =>
    withStore(store =>
      store.startAgentStep(lease, {
        step,
        deferredName,
        role: 'implementer',
        agentId: 'agent-implementer',
        prompt: `Do ${step}`,
        outputSchema: { type: 'object' },
        ...options
      })
    )

  const claimStep = (
    input: {
      readonly replica?: string
      readonly owner?: string
      readonly now?: Date
      readonly sandboxBackends?: readonly string[]
      readonly harnesses?: readonly string[]
      readonly noDefaultHarness?: boolean
      readonly runner?: string
      readonly idempotencyKey?: string
      readonly appliesChanges?: boolean
      readonly pushesFinishedWork?: boolean
      readonly environment?: EnvironmentClaim
      readonly carriesOn?: readonly string[]
    } = {}
  ) =>
    withStore(store =>
      store.claimAgentStep({
        ...input.environment,
        workspaceId,
        pool: 'io',
        teamIds: [teamId],
        runnerId: input.runner ?? runnerId,
        runnerReplicaId: input.replica ?? replicaA,
        capacitySlot: 'slot-1',
        idempotencyKey: input.idempotencyKey ?? createId(),
        harnesses: input.harnesses ?? ['pi'],
        ...((input.harnesses ?? ['pi'])[0] === undefined || input.noDefaultHarness === true
          ? undefined
          : { defaultHarness: (input.harnesses ?? ['pi'])[0] }),
        sandboxBackends: input.sandboxBackends ?? ['srt'],
        appliesChanges: input.appliesChanges ?? true,
        pushesFinishedWork: input.pushesFinishedWork ?? true,
        readsProfiles: true,
        leaseDurationSeconds: 60,
        ...(input.owner === undefined ? undefined : { personalOwnerUserId: input.owner }),
        ...(input.carriesOn === undefined ? undefined : { carriesOn: input.carriesOn }),
        ...(input.now === undefined ? undefined : { now: input.now })
      })
    )

  /**
   * Claims agent Steps until this one comes up, passing over the test's other Steps. Another suite's worker may hold a
   * re-offer of it uncommitted, which the test's own re-offer skips, so nothing on offer is asked again shortly.
   */
  const claimStepOf = (stepAttemptRun: string, input: Parameters<typeof claimStep>[0] = {}) =>
    Effect.gen(function* () {
      for (let skipped = 0, waited = 0; skipped < othersSkipped && waited < lockedClaimWaits;) {
        const claimed = yield* claimStep(input)

        if (claimed === undefined) {
          waited++
          yield* Effect.sleep('50 millis')
        } else if (claimed.run.id === stepAttemptRun) return claimed
        else skipped++
      }

      return yield* Effect.die(`no agent Step for ${stepAttemptRun}`)
    })

  const stepLease = (claimed: ClaimedAgentStep): ProgramLease => ({
    workUnitId: claimed.attempt.id,
    leaseOwnerId: claimed.unit.leaseOwnerId ?? '',
    runnerReplicaId: claimed.unit.leaseRunnerReplicaId ?? '',
    leaseId: claimed.unit.leaseId ?? '',
    attempt: claimed.attempt.attempt,
    fencingToken: claimed.unit.fencingToken ?? '',
    capacitySlot: claimed.unit.capacitySlot ?? ''
  })

  /** Claims the Step's next attempt on `runner` with a lease that has already run out, and lets the worker lose it. */
  const loseStepOn = (runId: string, runner: string) =>
    Effect.gen(function* () {
      yield* run(claimStepOf(runId, { runner, now: toDate(wallClockMillis() - 10 * 60_000) }))
      yield* reofferEveryExpiredLease
    })

  /** The Run's Notifications as recipient, kind and whether resolved, oldest first. */
  const noticesOf = (runId: string) =>
    run(
      withDb(db =>
        db
          .select({
            recipient: notifications.recipientUserId,
            kind: notifications.kind,
            resolvedAt: notifications.resolvedAt
          })
          .from(notifications)
          .where(and(eq(notifications.subjectKind, 'run'), eq(notifications.subjectId, runId)))
          .orderBy(asc(notifications.createdAt), asc(notifications.id))
      )
    ).pipe(Effect.map(rows => rows.map(row => [row.recipient, row.kind, row.resolvedAt !== null])))

  beforeAll(setupAll)
  beforeEach(refreshReplicas)
  afterEach(cancelActiveSteps)
  afterAll(teardownAll)

  return {
    id,
    workspaceId,
    teamId,
    runnerId,
    replicaA,
    replicaB,
    loopSlug,
    digest,
    writerSlug,
    repositoryOwner,
    runtime,
    run,
    reofferEveryExpiredLease,
    failure,
    admit,
    claim,
    leaseOf,
    claimRun,
    launchStep,
    claimStep,
    claimStepOf,
    stepLease,
    othersSkipped,
    loseStepOn,
    noticesOf
  }
}

type ProgramRunHarness = ReturnType<typeof createProgramRunHarness>

export const createEventsHelpers = (h: ProgramRunHarness) => {
  const { id, workspaceId } = h

  const record = (event: Parameters<typeof storeEventIn>[1]) =>
    Effect.flatMap(KitmanDb, db =>
      db.transaction(tx => Effect.flatMap(storeEventIn(tx, event), stored => intakeIn(tx, stored)))
    )

  const readAfter = (lease: ProgramLease, after: number, more?: Partial<EventRead>) =>
    withStore(store => store.readEvents(lease, { step: 'events', types: ['task.state_changed'], after, ...more }))

  /** The cursor past every Event recorded so far, so a test reads only its own. */
  const latest = (lease: ProgramLease) =>
    Effect.gen(function* () {
      let batch = yield* readAfter(lease, 0)

      while (batch.more === true) batch = yield* readAfter(lease, batch.cursor)

      return batch.cursor
    })

  const seededTask = (taskTeamId: string, key: string, number: number) =>
    Effect.gen(function* () {
      const taskId = `${id}-events-${createId()}`

      yield* withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: taskTeamId, key, number }))

      return taskId
    })

  return { record, readAfter, latest, seededTask }
}

export const createMissionEventsHelpers = (h: ProgramRunHarness, events: ReturnType<typeof createEventsHelpers>) => {
  const { id, workspaceId, teamId, loopSlug, claimRun, leaseOf } = h
  const { readAfter } = events

  const visionId = `${id}-run-events-vision`
  const missionId = `${id}-run-events-mission`
  const otherMissionId = `${id}-run-events-other-mission`

  const seedSubjects = withDb(db =>
    Effect.gen(function* () {
      yield* db
        .insert(visions)
        .values({ id: visionId, workspaceId, name: 'Calm delivery', status: 'active' })
        .onConflictDoNothing()
      yield* db
        .insert(missions)
        .values([
          { id: missionId, workspaceId, name: 'Run events', status: 'active', visionId },
          { id: otherMissionId, workspaceId, name: 'Elsewhere', status: 'active' }
        ])
        .onConflictDoNothing()
    })
  )

  const admitWith = (more: {
    readonly taskId?: string
    readonly missionId?: string
    readonly visionId?: string
    readonly purpose?: string
  }) =>
    withStore(store =>
      store.admit({
        workspaceId,
        teamId,
        loop: loopSlug,
        input: { name: 'Ada' },
        actor: { actorType: 'human', actorId: 'user-1' },
        requestedByUserId: 'user-1',
        ...more
      })
    )

  /** Fails the Run at its agent Step `implement` with an UnsupportedEventType. */
  const failAtImplement = (runId: string) =>
    Effect.gen(function* () {
      const lease = leaseOf(yield* claimRun(runId))

      const refused = yield* Schema.encodeEffect(UnsupportedEventType)(
        UnsupportedEventType.make({ eventType: 'task.unknown' })
      )

      yield* withStore(store =>
        store.deferredDone(lease, { name: 'agent_work/implement', exit: journalFailure(refused) })
      )
      yield* withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'The agent gave up' }))
    })

  const readerAt = Effect.gen(function* () {
    const admitted = yield* admitWith({})
    const lease = leaseOf(yield* claimRun(admitted.id))
    let batch = yield* readAfter(lease, 0, { types: [runFailedEvent, runQuestionAskedEvent] })

    while (batch.more === true)
      batch = yield* readAfter(lease, batch.cursor, { types: [runFailedEvent, runQuestionAskedEvent] })

    return { lease, cursor: batch.cursor }
  })

  /** A Run of an earlier PM of the Vision, as `pm_runs` keeps it after the PM restarted, and a Child Run of it. */
  const earlierPm = Effect.gen(function* () {
    const pm = yield* admitWith({ visionId })
    const child = yield* admitWith({ missionId })

    yield* withDb(db =>
      Effect.gen(function* () {
        yield* db
          .insert(pmRuns)
          .values({ runId: pm.id, workspaceId, visionId, startedBy: 'user-1', idempotencyKey: `${pm.id}-key` })
        yield* db.update(runs).set({ parentRunId: pm.id }).where(eq(runs.id, child.id))
      })
    )

    return { pm, child }
  })

  return { visionId, missionId, otherMissionId, seedSubjects, admitWith, failAtImplement, readerAt, earlierPm }
}
