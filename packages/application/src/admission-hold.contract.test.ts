import { PgClient } from '@effect/sql-pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@effect/vitest'
import { canonicalSha256, createId, type Event } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  admissionHolds,
  agentHosts,
  agents,
  eventLoopStarts,
  events,
  eventDispatches,
  members,
  organizations,
  runnerReplicas,
  runners,
  runs,
  scheduleVersions,
  taskTypes,
  teams,
  users
} from '@kitman/db'
import { databaseBefore } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { admissionsCommand } from '@kitman/db/admissions'
import { TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { TaskTypeId, UserId } from '@kitman/tasks/domain'
import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import * as Deferred from 'effect/Deferred'
import * as Fiber from 'effect/Fiber'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { admissionGateIn, AdmissionsHeld } from './admission-hold'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { storeEventIn, EventServiceLive } from './event.service'
import { HeldEvents, HeldEventsLive } from './held-events'
import { ProgramEvents, ProgramEventsLive } from './program-events'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { RunLauncherLive } from './run-launcher'
import { RunOperations, RunOperationsLive } from './run-operations'
import { ScheduleDispatcherLive } from './schedule-dispatcher'
import { ScheduleHost, ScheduleHostLive } from './schedule-host'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

// The hold is the whole control plane's, so these tests hold their own scratch database, never the shared one.
const client = databaseBefore('99999999999999')

const database = KitmanDbLive.pipe(Layer.provide(client))

const noticed = NotificationsPgLive.pipe(Layer.provide(client))

const orchestration = Layer.merge(TaskEventAdmissionLive, RunLauncherLive).pipe(
  Layer.provide(Layer.merge(database, noticed))
)

const base = Layer.mergeAll(database, noticed, TasksLive.pipe(Layer.provide(orchestration)))

const programEvents = ProgramEventsLive.pipe(Layer.provide(base))

const schedules = ScheduleHostLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      base,
      ScheduleDispatcherLive.pipe(Layer.provide(base)),
      EventServiceLive.pipe(Layer.provide(Layer.merge(base, programEvents)))
    )
  )
)

const runtime = ManagedRuntime.make(
  Layer.provideMerge(
    Layer.mergeAll(RunOperationsLive, schedules, HeldEventsLive.pipe(Layer.provide(base))),
    Layer.provideMerge(ProgramRunStoreLive, Layer.mergeAll(base, programEvents))
  ).pipe(Layer.provideMerge(client))
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

const refusal = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(
  effect: Effect.Effect<A, E, R>
) =>
  Effect.map(
    Effect.promise(() => runtime.runPromiseExit(Effect.flip(effect))),
    exit => (Exit.isSuccess(exit) ? exit.value : undefined)
  )

const id = `admission-hold-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const ownerId = `${id}-owner`

const runnerId = `${id}-runner`

const actor = { actorType: 'human', actorId: ownerId } as const

const drainManifest = { id: 'drain', capabilities: ['call'], checkout: 'none', input: { type: 'object' }, when: [] }

const childManifest = {
  id: 'child',
  capabilities: [],
  checkout: 'none',
  input: { type: 'object' },
  when: [],
  offers: [{ id: 'retry', title: 'Retry', loop: 'child' }]
}

const releaseManifest = {
  id: 'release',
  capabilities: [],
  checkout: 'none',
  input: { type: 'object' },
  when: [{ event: 'release.due', input: {} }]
}

const scheduledManifest = { id: 'nightly', capabilities: [], checkout: 'none', input: { type: 'object' }, when: [] }

const seed = run(
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const now = toDate(wallClockMillis())

    yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
    yield* db
      .insert(teams)
      .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })
    yield* db.insert(users).values({ id: ownerId, name: 'Owner', email: `${ownerId}@example.com` })
    yield* db
      .insert(members)
      .values({ id: `${ownerId}-member`, organizationId: workspaceId, userId: ownerId, createdAt: now })
    yield* db.insert(agentHosts).values({ id: `${id}-host`, createdAt: now, updatedAt: now })
    yield* db.insert(agents).values({
      id: `${id}-agent`,
      name: 'runner',
      hostId: `${id}-host`,
      mode: 'autonomous',
      publicKey: '{}',
      metadata: encodeJsonStringSync({ workspaceId, runnerId }),
      createdAt: now,
      updatedAt: now
    })
    yield* db.insert(runners).values({
      id: runnerId,
      workspaceId,
      agentIdentityId: `${id}-agent`,
      scopeKind: 'workspace',
      teamAccessMode: 'all',
      name: runnerId,
      status: 'active',
      capabilitiesJson: {
        harnesses: [],
        configWriters: [],
        sandboxBackends: [],
        deliveryTools: [],
        bun: { available: true },
        secretProviderTypes: [],
        resourceLimits: {}
      },
      lastHeartbeatAt: now,
      createdAt: now,
      updatedAt: now
    })
    yield* db.insert(runnerReplicas).values({
      id: `${runnerId}-replica`,
      workspaceId,
      runnerId,
      name: runnerId,
      status: 'active',
      healthStatus: 'healthy',
      drainState: 'accepting',
      capacityJson: {},
      lastHeartbeatAt: now,
      createdAt: now,
      updatedAt: now
    })

    for (const manifest of [drainManifest, childManifest, releaseManifest, scheduledManifest])
      yield* deployedLoop({
        workspaceId,
        digest: digestSha256(`${id}:${manifest.id}`, 'hex'),
        loopSlug: manifest.id,
        manifest,
        bundle: manifest.id,
        deployedForUserId: ownerId
      })
  })
)

const hold = (reason: string) =>
  run(Effect.flatMap(KitmanDb, db => db.insert(admissionHolds).values({ reason, heldBy: 'operator' })))

const release = run(Effect.flatMap(KitmanDb, db => db.delete(admissionHolds)))

const dispatchHeld = run(Effect.flatMap(HeldEvents, held => held.dispatch(100)))

const startDrain = Effect.flatMap(RunOperations, operations =>
  operations.start({
    workspaceId,
    teamId,
    loop: 'drain',
    actor,
    requestedByUserId: ownerId,
    authorize: () => Effect.void
  })
)

/** Records the Event and takes it in, as `EventService.ingest` does in two transactions. */
const ingest = (event: Event) =>
  run(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const stored = yield* db.transaction(tx => storeEventIn(tx, event))

      return yield* (yield* ProgramEvents).intake(stored)
    })
  )

/** The Event types the admission gate has queued, in the order the worker dispatches them. */
const queued = run(
  Effect.flatMap(KitmanDb, db =>
    db
      .select({ eventType: events.eventType })
      .from(eventDispatches)
      .innerJoin(events, eq(events.id, eventDispatches.eventId))
      .where(and(isNotNull(eventDispatches.queuedAt), isNull(eventDispatches.dispatchedAt)))
      .orderBy(asc(eventDispatches.position))
  )
)

const runsOf = (loop: string) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      db
        .select({ id: runs.id, status: runs.status, paused: sql<boolean>`${runs.pausedAt} IS NOT NULL` })
        .from(runs)
        .where(eq(runs.kitBundleDigest, digestSha256(`${id}:${loop}`, 'hex')))
    )
  )

const releaseDue = (
  scope: { readonly workspaceId: string; readonly teamId?: string; readonly deduplication?: string } = {
    workspaceId,
    teamId
  },
  data: { readonly [key: string]: string | boolean } = { repoBindingId: `${id}-repo`, closesProject: true }
): Event => {
  const at = toDate(wallClockMillis()).toISOString()
  const eventId = createId()

  return {
    contractVersion: 'run.v1',
    id: eventId,
    workspaceId: scope.workspaceId,
    ...(scope.teamId === undefined ? undefined : { teamId: scope.teamId }),
    sourceKind: 'domain',
    eventType: 'release.due',
    source: {
      kind: 'domain',
      producer: { kind: 'project', id: `${id}-project` },
      transactionId: eventId,
      eventId,
      aggregate: { kind: 'project', id: `${id}-project` }
    },
    auth: { mode: 'transactional_outbox', producer: { kind: 'project', id: `${id}-project` }, transactionId: eventId },
    correlation: {},
    occurredAt: at,
    receivedAt: at,
    ordering: { key: eventId, guarantee: 'transaction', gapPolicy: 'process_arrival' },
    payload: {
      schema: { kind: 'typebox_ref', name: 'ReleaseDue', version: '1', sha256: 'c'.repeat(64) },
      data,
      digest: canonicalSha256(data)
    },
    deduplication: {
      scope: scope.deduplication ?? 'release.due',
      keyDigest: canonicalSha256({ eventId }),
      basis: 'transaction_event'
    },
    createdAt: at
  }
}

contract('holding Run admissions on a control plane', () => {
  beforeAll(() => Effect.runPromise(seed), 120_000)
  afterEach(() => Effect.runPromise(release))
  afterAll(() => runtime.dispose())

  it.live(
    'refuses runs.start while held, and lets a Run admitted before the hold pause, resume and complete',
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(
          Effect.flatMap(ProgramRunStore, programs =>
            programs.admit({ workspaceId, teamId, loop: 'drain', input: {}, actor, requestedByUserId: ownerId })
          )
        )

        yield* hold('cutover to 0.60.0')

        const refused = yield* refusal(startDrain)

        expect(refused).toBeInstanceOf(AdmissionsHeld)
        expect(refused).toMatchObject({
          reason: 'cutover to 0.60.0',
          heldBy: 'operator',
          message: 'New Runs are held on this control plane: cutover to 0.60.0'
        })
        expect(yield* runsOf('drain')).toHaveLength(1)

        yield* run(Effect.flatMap(RunOperations, operations => operations.pause(admitted.id, actor)))
        expect(yield* runsOf('drain')).toEqual([{ id: admitted.id, status: 'running', paused: true }])
        yield* run(Effect.flatMap(RunOperations, operations => operations.resume(admitted.id)))
        expect(yield* runsOf('drain')).toEqual([{ id: admitted.id, status: 'running', paused: false }])

        yield* run(
          Effect.gen(function* () {
            const programs = yield* ProgramRunStore

            const claimed = yield* programs.claimOrchestration({
              workspaceId,
              teamIds: [teamId],
              runnerId,
              runnerReplicaId: `${runnerId}-replica`,
              capacitySlot: 'slot-1',
              idempotencyKey: createId(),
              leaseDurationSeconds: 60
            })

            if (claimed?.runId !== admitted.id) return yield* Effect.die(`no orchestration for ${admitted.id}`)

            const lease = {
              workUnitId: claimed.id,
              leaseOwnerId: claimed.lease.leaseOwnerId,
              runnerReplicaId: claimed.lease.runnerReplicaId,
              leaseId: claimed.lease.leaseId,
              attempt: claimed.lease.attempt,
              fencingToken: claimed.lease.fencingToken,
              capacitySlot: claimed.lease.capacitySlot
            }

            // An admitted Run still calls its Child Runs, so it can settle during the hold.
            yield* programs.admitChild(lease, { step: 'child', loop: 'child', input: {}, deferredName: 'call/child' })
            yield* programs.finish(lease, { status: 'completed', output: {} })
          })
        )

        expect(yield* runsOf('drain')).toEqual([{ id: admitted.id, status: 'completed', paused: false }])
        expect(yield* runsOf('child')).toHaveLength(1)
        // Its settling is an Event recorded during the hold, dispatched once the hold is released.
        expect(yield* queued).toEqual([{ eventType: 'run.settled' }])
        yield* release
        expect(yield* dispatchHeld).toBe(1)
      }),
    120_000
  )

  it.live(
    'refuses to resume a failed Run while held, and resumes it once released',
    () =>
      Effect.gen(function* () {
        const failed = yield* run(
          Effect.flatMap(ProgramRunStore, programs =>
            programs.admit({ workspaceId, teamId, loop: 'child', input: {}, actor, requestedByUserId: ownerId })
          )
        )

        yield* run(
          Effect.flatMap(KitmanDb, db => db.update(runs).set({ status: 'failed' }).where(eq(runs.id, failed.id)))
        )
        yield* hold('cutover to 0.61.0')

        const refused = yield* refusal(Effect.flatMap(RunOperations, operations => operations.resume(failed.id)))

        expect(refused).toBeInstanceOf(AdmissionsHeld)
        expect(refused).toMatchObject({ reason: 'cutover to 0.61.0' })
        expect((yield* runsOf('child')).find(child => child.id === failed.id)?.status).toBe('failed')

        yield* release
        yield* run(Effect.flatMap(RunOperations, operations => operations.resume(failed.id)))
        expect((yield* runsOf('child')).find(child => child.id === failed.id)?.status).toBe('running')
      }),
    120_000
  )

  it.live(
    'refuses to retry a failed Run while held, and retries it once released',
    () =>
      Effect.gen(function* () {
        const failed = yield* run(
          Effect.flatMap(ProgramRunStore, programs =>
            programs.admit({ workspaceId, teamId, loop: 'child', input: {}, actor, requestedByUserId: ownerId })
          )
        )

        yield* run(
          Effect.flatMap(KitmanDb, db => db.update(runs).set({ status: 'failed' }).where(eq(runs.id, failed.id)))
        )
        yield* hold('cutover to 0.61.0')

        const retry = Effect.flatMap(RunOperations, operations =>
          operations.action({ runId: failed.id, actionId: 'retry', actor, requestedByUserId: ownerId })
        )

        const before = (yield* runsOf('child')).length
        const refused = yield* refusal(retry)

        expect(refused).toBeInstanceOf(AdmissionsHeld)
        expect(refused).toMatchObject({ reason: 'cutover to 0.61.0' })
        expect(yield* runsOf('child')).toHaveLength(before)

        yield* release

        const retried = yield* run(retry)

        expect(retried.run.id).not.toBe(failed.id)
        expect(yield* runsOf('child')).toHaveLength(before + 1)
      }),
    120_000
  )

  it.live(
    'refuses to resume a Run the mission-version migration drained, as started before the planned version',
    () =>
      Effect.gen(function* () {
        const drained = yield* run(
          Effect.flatMap(ProgramRunStore, programs =>
            programs.admit({ workspaceId, teamId, loop: 'child', input: {}, actor, requestedByUserId: ownerId })
          )
        )

        const drain = (notResumableReason: string | null) =>
          run(
            Effect.flatMap(KitmanDb, db =>
              db.update(runs).set({ status: 'canceled', notResumableReason }).where(eq(runs.id, drained.id))
            )
          )

        const offered = Effect.map(
          run(Effect.flatMap(RunOperations, operations => operations.actions(drained.id))),
          actions => actions.map(action => action.kind)
        )

        yield* drain(null)
        expect(yield* offered).toContain('resume')

        yield* drain('Started before the planned version; start it again')
        expect(yield* offered).not.toContain('resume')

        const refused = yield* refusal(Effect.flatMap(RunOperations, operations => operations.resume(drained.id)))

        expect(refused).toMatchObject({
          code: 'run_not_resumable',
          message: 'Started before the planned version; start it again'
        })
        expect((yield* runsOf('child')).find(child => child.id === drained.id)?.status).toBe('canceled')
      }),
    120_000
  )

  it.live(
    'records a release.due and a Schedule fire while held, starts no Run, and starts one for each after release in recording order',
    () =>
      Effect.gen(function* () {
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.insert(scheduleVersions).values({
              id: `${id}-schedule-1`,
              scheduleId: `${id}-schedule`,
              workspaceId,
              teamId,
              loopId: 'nightly',
              version: 1,
              status: 'published',
              timezone: 'UTC',
              ruleJson: { frequency: 'daily', hour: 10, minute: 0 },
              misfirePolicy: 'fire_once',
              overlapPolicy: 'skip',
              maxCatchUp: 5,
              misfireGraceSeconds: 300,
              inputJson: {},
              definitionDigest: canonicalSha256({ id, kind: 'nightly' }),
              createdByActorType: 'human',
              createdByActorId: ownerId,
              createdAt: toDate('2026-07-12T09:00:00.000Z'),
              publishedAt: toDate('2026-07-12T09:00:00.000Z')
            })
          )
        )

        yield* hold('cutover to 0.60.0')

        const due = releaseDue()

        expect(yield* ingest(due)).toEqual([])

        const now = '2026-07-12T10:01:00.000Z'

        expect(
          yield* run(Effect.flatMap(ScheduleHost, host => host.tick({ now, receivedAt: now, workspaceId })))
        ).toEqual({ checked: 1, admitted: 0 })

        expect(yield* queued).toEqual([{ eventType: 'release.due' }, { eventType: 'schedule.fired' }])
        expect(yield* runsOf('release')).toEqual([])
        expect(yield* runsOf('nightly')).toEqual([])

        expect(yield* dispatchHeld).toBe(0)

        yield* release

        expect(yield* dispatchHeld).toBe(2)
        expect(yield* dispatchHeld).toBe(0)

        const started = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ loop: eventLoopStarts.loopSlug, runId: eventLoopStarts.runId })
              .from(eventLoopStarts)
              .innerJoin(runs, eq(runs.id, eventLoopStarts.runId))
              .where(eq(eventLoopStarts.workspaceId, workspaceId))
              .orderBy(asc(runs.createdAt))
          )
        )

        expect(started.map(start => start.loop)).toEqual(['release', 'nightly'])
        expect(yield* runsOf('release')).toHaveLength(1)
        expect(yield* runsOf('nightly')).toHaveLength(1)
      }),
    120_000
  )
  it.live(
    'waits to hold until a transaction that found admissions open commits',
    () =>
      Effect.gen(function* () {
        const gateTaken = yield* Deferred.make<void>()
        const commit = yield* Deferred.make<void>()

        const admitting = yield* Effect.forkChild(
          run(
            Effect.flatMap(KitmanDb, db =>
              db.transaction(tx =>
                Effect.gen(function* () {
                  expect(yield* admissionGateIn(tx)).toBeUndefined()
                  yield* Deferred.succeed(gateTaken, undefined)
                  yield* Deferred.await(commit)
                })
              )
            )
          )
        )

        yield* Deferred.await(gateTaken)

        const holding = yield* Effect.forkChild(run(admissionsCommand(['hold', 'race'], 'operator')))

        const waitingOnGate = run(
          Effect.flatMap(PgClient.PgClient, pg =>
            pg.unsafe<{ readonly waiting: number }>(
              "select count(*)::int as waiting from pg_locks where locktype = 'advisory' and not granted"
            )
          )
        ).pipe(Effect.map(([row]) => row?.waiting ?? 0))

        while ((yield* waitingOnGate) === 0) yield* Effect.sleep(20)

        expect(yield* run(admissionsCommand(['status'], 'operator'))).toEqual(['open', 'undispatched Events: 0'])

        yield* Deferred.succeed(commit, undefined)
        yield* Fiber.join(admitting)
        yield* Fiber.join(holding)

        expect((yield* run(admissionsCommand(['status'], 'operator')))[0]).toMatch(/^held: race /)
        expect(yield* refusal(startDrain)).toBeInstanceOf(AdmissionsHeld)
        yield* run(admissionsCommand(['release'], 'operator'))
      }),
    120_000
  )

  it.live(
    'keeps admissions closed until the backlog drains, and queues what arrives meanwhile behind it in order',
    () =>
      Effect.gen(function* () {
        const before = (yield* runsOf('release')).length

        yield* hold('cutover to 0.60.0')

        const first = releaseDue()

        expect(yield* ingest(first)).toEqual([])
        yield* release

        const draining = yield* refusal(startDrain)

        expect(draining).toBeInstanceOf(AdmissionsHeld)
        expect(draining).toMatchObject({
          reason: 'the Events recorded during the last hold are still being dispatched'
        })

        const second = releaseDue()

        expect(yield* ingest(second)).toEqual([])
        // Delivered again before the worker's pass, the queued Event still waits its turn.
        expect(yield* ingest(first)).toEqual([])
        expect(yield* runsOf('release')).toHaveLength(before)

        expect(yield* dispatchHeld).toBe(2)

        const started = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ eventId: eventLoopStarts.eventId })
              .from(eventLoopStarts)
              .innerJoin(runs, eq(runs.id, eventLoopStarts.runId))
              .where(inArray(eventLoopStarts.eventId, [first.id, second.id]))
              .orderBy(asc(runs.createdAt))
          )
        )

        expect(started).toEqual([{ eventId: first.id }, { eventId: second.id }])
        expect(yield* runsOf('release')).toHaveLength(before + 2)
        const drains = (yield* runsOf('drain')).length

        yield* run(startDrain)
        expect(yield* runsOf('drain')).toHaveLength(drains + 1)
      }),
    120_000
  )

  it.live(
    'dispatches each Event once in recording order, though taken in after the hold, and never queues it again',
    () =>
      Effect.gen(function* () {
        const before = (yield* runsOf('release')).length
        const early = releaseDue()

        // Recorded before the hold and taken in during it, as EventService.ingest does in two transactions.
        const stored = yield* run(Effect.flatMap(KitmanDb, db => db.transaction(tx => storeEventIn(tx, early))))

        yield* hold('cutover to 0.60.0')

        const late = releaseDue()

        expect(yield* ingest(late)).toEqual([])
        expect(yield* run(ProgramEvents.use(programs => programs.intake(stored)))).toEqual([])
        expect(yield* queued).toEqual([{ eventType: 'release.due' }, { eventType: 'release.due' }])

        yield* release
        expect(yield* dispatchHeld).toBe(2)

        const started = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ eventId: eventLoopStarts.eventId, runId: eventLoopStarts.runId })
              .from(eventLoopStarts)
              .innerJoin(runs, eq(runs.id, eventLoopStarts.runId))
              .where(inArray(eventLoopStarts.eventId, [early.id, late.id]))
              .orderBy(asc(runs.createdAt))
          )
        )

        expect(started.map(start => start.eventId)).toEqual([early.id, late.id])

        yield* hold('cutover to 0.61.0')

        // Delivered again during another hold, a dispatched Event gives back what it started and is not queued.
        expect(yield* ingest(early)).toEqual([{ loop: 'release', runId: started[0]?.runId }])
        expect(yield* queued).toEqual([])
        expect(yield* run(admissionsCommand(['status'], 'operator'))).toContain('undispatched Events: 0')

        yield* release
        expect(yield* runsOf('release')).toHaveLength(before + 2)
      }),
    120_000
  )

  it.live(
    'defers a Task pickup while held, and starts its Run once after release',
    () =>
      Effect.gen(function* () {
        const pickupWorkspace = `${id}-pickup`
        const ada = UserId.make(`${pickupWorkspace}-ada`)

        const { team, bug } = yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const now = toDate(wallClockMillis())

            yield* db
              .insert(organizations)
              .values({ id: pickupWorkspace, name: pickupWorkspace, slug: pickupWorkspace, createdAt: now })
            yield* db.insert(users).values({ id: ada, name: 'Ada', email: `${ada}@example.com` })
            yield* db
              .insert(members)
              .values({ id: `${ada}-member`, organizationId: pickupWorkspace, userId: ada, createdAt: now })
            yield* deployedLoop({
              workspaceId: pickupWorkspace,
              digest: digestSha256(`${pickupWorkspace}:build`, 'hex'),
              loopSlug: 'build',
              manifest: {
                id: 'build',
                capabilities: [],
                checkout: 'none',
                input: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] }
              },
              bundle: 'build'
            })

            const created = yield* (yield* TeamCommands).createFirstTeam({
              workspaceId: pickupWorkspace,
              name: 'Pickup',
              member: ada,
              actor: { type: 'human', id: ada }
            })

            const [bugType] = yield* db
              .select({ id: taskTypes.id })
              .from(taskTypes)
              .where(and(eq(taskTypes.workspaceId, pickupWorkspace), eq(taskTypes.name, 'Bug')))

            return { team: created, bug: TaskTypeId.make(bugType?.id ?? '') }
          })
        )

        const ready = team.states.find(state => state.name === 'Ready for agents')?.id

        if (ready === undefined) return yield* Effect.die('no Ready for agents state')

        yield* hold('cutover to 0.60.0')

        const task = yield* run(
          Effect.flatMap(TaskCommands, commands =>
            commands.create({
              workspaceId: pickupWorkspace,
              teamId: team.id,
              stateId: ready,
              title: 'A Bug',
              typeId: bug,
              origin: { kind: 'manual' },
              actor: { type: 'human', id: ada }
            })
          )
        )

        const taskRuns = run(
          Effect.flatMap(KitmanDb, db =>
            db.select({ id: runs.id, trigger: runs.triggerJson }).from(runs).where(eq(runs.taskId, task.id))
          )
        )

        const pickups = run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ eventType: events.eventType, runId: eventLoopStarts.runId })
              .from(events)
              .leftJoin(eventLoopStarts, eq(eventLoopStarts.eventId, events.id))
              .where(and(eq(events.workspaceId, pickupWorkspace), eq(events.dedupeScope, 'task_pickup')))
          )
        )

        expect(yield* taskRuns).toEqual([])
        expect(yield* pickups).toEqual([{ eventType: 'task.picked_up', runId: null }])
        expect(yield* queued).toEqual([{ eventType: 'task.created' }, { eventType: 'task.picked_up' }])

        yield* release

        expect(yield* dispatchHeld).toBe(2)

        const [started] = yield* taskRuns

        expect(started?.trigger.metadata.requestedByUserId).toBe(ada)
        expect(yield* pickups).toEqual([{ eventType: 'task.picked_up', runId: started?.id }])
        expect(yield* dispatchHeld).toBe(0)
        expect(yield* taskRuns).toHaveLength(1)
      }),
    120_000
  )
})
