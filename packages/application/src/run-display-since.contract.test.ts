import { PgClient } from '@effect/sql-pg'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, journalSuccess, type RunDisplayState } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { retriesFollowed } from '@kitman/core/run-journal'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  organizations,
  questions,
  runnerReplicas,
  runners,
  runnerTeamGrants,
  runnerWorkspaceAttachments,
  runs,
  teamDeliverySettings,
  teams,
  users
} from '@kitman/db'
import { databaseBefore, migrationNamed, Migrations, scratchDatabase } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seededStateId, seedTask, seedTeam, type SeedState } from '@kitman/db/test-tasks'
import { TaskCommands, TaskQueries, TeamDirectory } from '@kitman/tasks/application'
import { TaskId, TeamId, UserId, WorkflowStateId } from '@kitman/tasks/domain'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { ProgramRunStore, ProgramRunStoreLive, type ClaimedOrchestration } from './program-run.store'
import { recordRunDisplays } from './run-display-record'
import { runDisplaysWithSlots } from './run-displays'
import { runFromRow } from './run.service'
import { RunOperations, RunOperationsLive } from './run-operations'
import { replicaEnded, replicaHeartbeat } from './runner-presence'
import { recordRunnerReachChange } from './runner-reach'
import { TaskRunsLive } from './task-runs'
import { eraseWorkspace } from './workspace-deletion'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const start = Math.floor(wallClockMillis() / 60_000) * 60_000 - 120 * 60_000

/** An instant so many minutes into a test. */
const minute = (minutes: number) => toIso(start + minutes * 60_000)

const loop = 'worker'

const ada = { actorType: 'human' as const, actorId: 'ada' }

const provided = <A, E>(client: Layer.Layer<A | PgClient.PgClient, E>) => {
  const database = Layer.merge(KitmanDbLive, TasksLive.pipe(Layer.provide(TaskRunsLive))).pipe(
    Layer.provideMerge(KitmanDbLive),
    Layer.provideMerge(client)
  )

  return RunOperationsLive.pipe(Layer.provideMerge(ProgramRunStoreLive), Layer.provideMerge(database))
}

/** Runs an effect with its clock stopped at `minutes`. */
const at = <A, E, R>(minutes: number, effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Clock.Clock, clock => {
    const millis = start + minutes * 60_000

    return Effect.provideService(effect, Clock.Clock, {
      sleep: duration => clock.sleep(duration),
      monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: clock.monotonicTimeNanos,
      currentTimeMillisUnsafe: () => millis,
      currentTimeMillis: Effect.succeed(millis),
      currentTimeNanosUnsafe: () => BigInt(millis) * 1_000_000n,
      currentTimeNanos: Effect.succeed(BigInt(millis) * 1_000_000n)
    })
  })

/** The display state a list read at `minutes` shows the Run in, and since when. */
const shownAt = (minutes: number, runId: string) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const rows = yield* db.select().from(runs).where(eq(runs.id, runId))
    const [run] = rows.map(runFromRow)

    if (run === undefined) return yield* Effect.die('no such Run')

    const shownOf = yield* runDisplaysWithSlots(db, yield* ProgramRunStore, [run], toDate(start + minutes * 60_000))
    const { kind, since } = shownOf(run).projectedStatus

    return { state: kind, since }
  })

const shown = (state: RunDisplayState, since: string | null) => ({ state, since })

contract('When a Run entered its display state, against Postgres', () => {
  const runtime = ManagedRuntime.make(provided(scratchDatabase('run-display-since')))

  const run = <A, E>(
    effect: Effect.Effect<A, E, KitmanDb | ProgramRunStore | RunOperations | TeamDirectory | TaskCommands | TaskQueries>
  ) => Effect.promise(() => runtime.runPromise(effect))

  // Creating the database may replay every migration, which takes longer than a test may.
  beforeAll(() => runtime.runPromise(Effect.asVoid(KitmanDb)), 300_000)
  afterAll(() => runtime.dispose(), 60_000)

  type Space = { readonly id: string; readonly teamId: string; readonly runnerId: string }

  /** A Workspace of its own with a Runner, whose replica first heartbeats at minute 0. */
  const workspace: Effect.Effect<Space> = run(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const id = `since-${createId()}`
      const teamId = `${id}-team`
      const runnerId = `${id}-runner`

      yield* db.insert(organizations).values({ id, name: id, slug: id, createdAt: toDate(start) })
      yield* db.insert(teams).values({ id: teamId, organizationId: id, name: teamId, createdAt: toDate(start) })
      yield* db.insert(agentHosts).values({ id: `${id}-host`, createdAt: toDate(start), updatedAt: toDate(start) })
      yield* db.insert(agents).values({
        id: `${id}-agent`,
        name: 'runner',
        hostId: `${id}-host`,
        mode: 'autonomous',
        publicKey: '{}',
        metadata: encodeJsonStringSync({ workspaceId: id, runnerId }),
        createdAt: toDate(start),
        updatedAt: toDate(start)
      })
      yield* db.insert(runners).values({
        id: runnerId,
        workspaceId: id,
        agentIdentityId: `${id}-agent`,
        scopeKind: 'workspace',
        teamAccessMode: 'all',
        name: runnerId,
        capabilitiesJson: {
          harnesses: ['pi'],
          configWriters: [],
          sandboxBackends: ['host'],
          deliveryTools: [],
          bun: { available: true },
          secretProviderTypes: [],
          resourceLimits: {}
        }
      })
      yield* deployedLoop({
        workspaceId: id,
        digest: digestSha256(id, 'hex'),
        loopSlug: loop,
        manifest: {
          id: loop,
          title: loop,
          input: { type: 'object' },
          capabilities: ['ask', 'call', 'agent_work'],
          checkout: 'none'
        },
        bundle: id
      })

      return { id, teamId, runnerId }
    })
  ).pipe(Effect.tap(space => replica(space, 'first', 0)))

  const replica = (space: Pick<Space, 'id' | 'runnerId'>, name: string, minutes: number) =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const id = `${space.id}-${name}`

        yield* db
          .insert(runnerReplicas)
          .values({ id, workspaceId: space.id, runnerId: space.runnerId, name })
          .onConflictDoNothing()
        yield* heartbeat(space, name, minutes, 'healthy')
      })
    )

  const heartbeat = (
    space: Pick<Space, 'id' | 'runnerId'>,
    name: string,
    minutes: number,
    healthStatus: 'healthy' | 'unhealthy'
  ) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const now = toDate(start + minutes * 60_000)

      yield* db.update(runners).set({ lastHeartbeatAt: now }).where(eq(runners.id, space.runnerId))
      yield* db
        .update(runnerReplicas)
        .set({ healthStatus, ...replicaHeartbeat(healthStatus, now), lastHeartbeatAt: now })
        .where(eq(runnerReplicas.id, `${space.id}-${name}`))
    })

  /** Gives the Runner another Team access at `minutes`, as the API writes it. */
  const rescoped = (space: Space, teamAccessMode: 'all' | 'selected', minutes: number) =>
    KitmanDb.use(db =>
      db.transaction(tx =>
        Effect.gen(function* () {
          const now = toDate(start + minutes * 60_000)

          yield* tx.update(runners).set({ teamAccessMode, reachChangedAt: now }).where(eq(runners.id, space.runnerId))
          yield* recordRunnerReachChange(tx, [space.id], now)
        })
      )
    )

  const granted = (space: Space, minutes: number) =>
    KitmanDb.use(db =>
      db.insert(runnerTeamGrants).values({
        id: createId(),
        runnerId: space.runnerId,
        workspaceId: space.id,
        teamId: space.teamId,
        createdAt: toDate(start + minutes * 60_000)
      })
    )

  const admitted = (space: Space, minutes: number, taskId?: string) =>
    run(
      at(
        minutes,
        ProgramRunStore.use(store =>
          store.admit({
            workspaceId: space.id,
            teamId: space.teamId,
            loop,
            input: {},
            actor: ada,
            requestedByUserId: 'ada',
            ...(taskId === undefined ? undefined : { taskId })
          })
        )
      )
    ).pipe(Effect.map(({ id }) => id))

  const leaseOf = (claimed: ClaimedOrchestration) => ({ workUnitId: claimed.id, ...claimed.lease })

  /** The Runner's replica heartbeats and claims the Run at `minutes`. */
  const claimed = (space: Space, runId: string, minutes: number) =>
    Effect.gen(function* () {
      yield* replica(space, 'first', minutes)

      const claim = yield* run(
        at(
          minutes,
          ProgramRunStore.use(store =>
            store.claimOrchestration({
              workspaceId: space.id,
              teamIds: [space.teamId],
              runnerId: space.runnerId,
              runnerReplicaId: `${space.id}-first`,
              capacitySlot: `slot-${createId()}`,
              idempotencyKey: createId(),
              sandboxBackends: ['host']
            })
          )
        )
      )

      if (claim?.runId !== runId) return yield* Effect.die('the Run was not claimed')

      return leaseOf(claim)
    })

  type Lease = ReturnType<typeof leaseOf>

  const asks = (lease: Lease, step: string, minutes: number, auto?: string) =>
    run(
      at(
        minutes,
        ProgramRunStore.use(store =>
          store.putQuestion(lease, {
            step,
            deferredName: `ask/${step}`,
            prompt: `${step}?`,
            ...(auto === undefined ? undefined : { auto })
          })
        )
      )
    ).pipe(
      Effect.tap(({ id }) =>
        // The database's own clock dates it.
        run(
          KitmanDb.use(db =>
            db
              .update(questions)
              .set({ createdAt: toDate(minute(minutes)) })
              .where(eq(questions.id, id))
          )
        )
      )
    )

  const answers = (questionId: string, minutes: number) =>
    run(
      at(
        minutes,
        ProgramRunStore.use(store =>
          store.answerQuestion({ questionId, value: 'Yes', answeredByUserId: 'ada', idempotencyKey: createId() })
        )
      )
    )

  const calls = (lease: Lease, minutes: number) =>
    run(
      at(
        minutes,
        ProgramRunStore.use(store =>
          store.admitChild(lease, { step: 'work', loop, input: {}, deferredName: 'call/work' })
        )
      )
    ).pipe(Effect.map(({ runId }) => runId))

  const suspends = (lease: Lease, minutes: number) =>
    run(
      at(
        minutes,
        ProgramRunStore.use(store => store.suspend(lease))
      )
    )

  const pauses = (runId: string, minutes: number) =>
    run(
      at(
        minutes,
        RunOperations.use(operations => operations.pause(runId, ada))
      )
    )

  const resumes = (runId: string, minutes: number) =>
    run(
      at(
        minutes,
        RunOperations.use(operations => operations.resume(runId))
      )
    )

  it.live('a new Run is queued since it was created, and running since its claim', () =>
    Effect.gen(function* () {
      const space = yield* workspace
      const runId = yield* admitted(space, 1)

      expect(yield* run(shownAt(1.5, runId))).toEqual(shown('queued', minute(1)))

      yield* claimed(space, runId, 2)
      expect(yield* run(shownAt(2.5, runId))).toEqual(shown('running', minute(2)))
    })
  )

  it.live('a Run whose lease ran out is queued since the requeue, not since its creation or claim', () =>
    Effect.gen(function* () {
      const space = yield* workspace
      const runId = yield* admitted(space, 1)
      yield* claimed(space, runId, 2)
      yield* replica(space, 'first', 4)

      yield* run(ProgramRunStore.use(store => store.reofferExpiredLeases(toDate(start + 4 * 60_000))))
      expect(yield* run(shownAt(5, runId))).toEqual(shown('queued', minute(4)))

      yield* claimed(space, runId, 6)
      expect(yield* run(shownAt(6, runId))).toEqual(shown('running', minute(6)))
    })
  )

  it.live('a Run whose Runner released it is queued since the release, and a second release keeps that', () =>
    Effect.gen(function* () {
      const space = yield* workspace
      const runId = yield* admitted(space, 1)
      const lease = yield* claimed(space, runId, 2)

      yield* run(
        at(
          2.5,
          ProgramRunStore.use(store => store.release(lease, { reason: 'it exited with code 1' }))
        )
      )
      expect(yield* run(shownAt(3, runId))).toEqual(shown('queued', minute(2.5)))

      const again = yield* claimed(space, runId, 4)
      yield* run(
        at(
          4.25,
          ProgramRunStore.use(store => store.releaseUnstarted(again, 'orchestration'))
        )
      )
      expect(yield* run(shownAt(5, runId))).toEqual(shown('queued', minute(4.25)))
    })
  )

  it.live('a second Question opened while one is open keeps since, and only the last answer ends it', () =>
    Effect.gen(function* () {
      const space = yield* workspace
      const runId = yield* admitted(space, 1)
      const lease = yield* claimed(space, runId, 2)
      const first = yield* asks(lease, 'first', 2.25)
      const second = yield* asks(lease, 'second', 2.5)

      expect(yield* run(shownAt(3, runId))).toEqual(shown('needs_you', minute(2.25)))

      yield* answers(first.id, 3)
      expect(yield* run(shownAt(3.25, runId))).toEqual(shown('needs_you', minute(2.25)))

      yield* answers(second.id, 3.5)
      expect(yield* run(shownAt(3.75, runId))).toEqual(shown('running', minute(3.5)))
    })
  )

  it.live('a parent needs you since its Child Run asked, with no write to the parent', () =>
    Effect.gen(function* () {
      const space = yield* workspace
      const parent = yield* admitted(space, 1)
      const lease = yield* claimed(space, parent, 2)
      const child = yield* calls(lease, 2.25)
      yield* suspends(lease, 2.5)

      const row = run(KitmanDb.use(db => db.select().from(runs).where(eq(runs.id, parent))))
      const before = yield* row
      const first = yield* asks(yield* claimed(space, child, 3), 'first', 3.25)

      expect(yield* row).toEqual(before)
      expect(yield* run(shownAt(3.5, parent))).toEqual(shown('needs_you', minute(3.25)))

      // Answered while no Runner is live, it leaves the parent blocked from the later of the two.
      yield* answers(first.id, 90)
      expect(yield* run(shownAt(91, parent))).toEqual(shown('blocked', minute(90)))
    })
  )

  it.live('a Run whose program let go of its lease to wait for a Step stays running since its claim', () =>
    Effect.gen(function* () {
      const space = yield* workspace
      const runId = yield* admitted(space, 1)
      const lease = yield* claimed(space, runId, 2)
      yield* run(
        at(
          2.25,
          ProgramRunStore.use(store =>
            store.startAgentStep(lease, {
              step: 'write',
              deferredName: 'agent_work/write',
              role: 'writer',
              agentId: 'writer',
              prompt: 'Write',
              outputSchema: { type: 'object' }
            })
          )
        )
      )
      yield* suspends(lease, 2.5)
      expect(yield* run(shownAt(3, runId))).toEqual(shown('running', minute(2)))

      const step = yield* run(
        at(
          3,
          ProgramRunStore.use(store =>
            store.claimAgentStep({
              workspaceId: space.id,
              teamIds: [space.teamId],
              runnerId: space.runnerId,
              runnerReplicaId: `${space.id}-first`,
              pool: 'io',
              capacitySlot: `slot-${createId()}`,
              idempotencyKey: createId(),
              harnesses: ['pi'],
              defaultHarness: 'pi',
              sandboxBackends: ['host']
            })
          )
        )
      )

      expect(step?.run.id).toBe(runId)
      expect(yield* run(shownAt(3.5, runId))).toEqual(shown('running', minute(2)))
    })
  )

  it.live('a Run that waited for a timer stays running since its claim, also once woken and claimed again', () =>
    Effect.gen(function* () {
      const space = yield* workspace
      const runId = yield* admitted(space, 1)
      const lease = yield* claimed(space, runId, 2)
      yield* run(
        at(
          2.25,
          ProgramRunStore.use(store =>
            store.scheduleClock(lease, {
              name: 'nap',
              deferredName: 'DurableClock/nap',
              firesAt: toDate(start + 3 * 60_000)
            })
          )
        )
      )
      yield* suspends(lease, 2.5)
      expect(yield* run(shownAt(2.75, runId))).toEqual(shown('running', minute(2)))

      yield* run(
        at(
          3,
          ProgramRunStore.use(store => store.fireDueClocks())
        )
      )
      expect(yield* run(shownAt(3.25, runId))).toEqual(shown('running', minute(2)))

      const woken = yield* claimed(space, runId, 3.5)
      expect(yield* run(shownAt(3.75, runId))).toEqual(shown('running', minute(2)))

      yield* run(
        at(
          4,
          ProgramRunStore.use(store => store.release(woken))
        )
      )
      expect(yield* run(shownAt(4.25, runId))).toEqual(shown('queued', minute(4)))
    })
  )

  it.live(
    'a Run waiting for a Child Run reads null, as nothing records when the Child Run held it up in the queue',
    () =>
      Effect.gen(function* () {
        const space = yield* workspace
        const parent = yield* admitted(space, 1)
        const lease = yield* claimed(space, parent, 2)
        const child = yield* calls(lease, 2.25)
        expect(yield* run(shownAt(2.5, parent))).toEqual(shown('running', minute(2)))

        yield* suspends(lease, 2.5)
        expect(yield* run(shownAt(2.75, parent))).toEqual(shown('queued', null))

        yield* claimed(space, child, 3)
        expect(yield* run(shownAt(3.5, parent))).toEqual(shown('running', null))
      })
  )

  /** A parent waiting, with no lease, for a retry of its Child Run, which failed at minute 2.6. */
  const awaitingRetry = Effect.gen(function* () {
    const space = yield* workspace
    const parent = yield* admitted(space, 1)
    const lease = yield* claimed(space, parent, 2)
    const child = yield* calls(lease, 2.25)
    const held = yield* claimed(space, child, 2.5)
    yield* run(
      at(
        2.55,
        ProgramRunStore.use(store =>
          store.recordActivity(lease, { name: retriesFollowed('work'), attempt: 1, exit: journalSuccess(null) })
        )
      )
    )
    yield* run(
      at(
        2.6,
        ProgramRunStore.use(store => store.finish(held, { status: 'failed', failureSummary: 'It failed' }))
      )
    )
    // The failure wakes the parent, which then waits for the retry.
    yield* suspends(lease, 2.65)
    yield* suspends(yield* claimed(space, parent, 2.7), 2.75)

    return { space, parent, child }
  })

  it.live('a parent waiting for a retry of its Child Run reads null once the retry is admitted', () =>
    Effect.gen(function* () {
      const { space, parent, child } = yield* awaitingRetry
      expect(yield* run(shownAt(2.9, parent))).toEqual(shown('running', minute(2)))

      const retried = yield* run(
        at(
          3,
          ProgramRunStore.use(store =>
            store.admit({
              workspaceId: space.id,
              teamId: space.teamId,
              loop,
              input: {},
              actor: ada,
              requestedByUserId: 'ada',
              retries: child
            })
          )
        )
      )

      expect(yield* run(shownAt(3.25, parent))).toEqual(shown('queued', null))

      yield* claimed(space, retried.id, 3.5)
      expect(yield* run(shownAt(3.75, parent))).toEqual(shown('running', null))
    })
  )

  it.live('a parent reads null once its failed Child Run is resumed, which is queued until it is claimed', () =>
    Effect.gen(function* () {
      const { space, parent, child } = yield* awaitingRetry
      expect(yield* run(shownAt(2.9, parent))).toEqual(shown('running', minute(2)))

      yield* resumes(child, 3)
      expect(yield* run(shownAt(3.25, parent))).toEqual(shown('queued', null))
      expect(yield* run(shownAt(3.25, child))).toEqual(shown('queued', minute(3)))

      yield* claimed(space, child, 3.5)
      expect(yield* run(shownAt(3.75, parent))).toEqual(shown('running', null))
      expect(yield* run(shownAt(3.75, child))).toEqual(shown('running', minute(3.5)))
    })
  )

  it.live('a Child Run that finishes without having asked anything leaves its parent running since its claim', () =>
    Effect.gen(function* () {
      const space = yield* workspace
      const parent = yield* admitted(space, 1)
      const child = yield* calls(yield* claimed(space, parent, 2), 2.25)
      const lease = yield* claimed(space, child, 2.5)

      yield* run(
        at(
          2.75,
          ProgramRunStore.use(store => store.finish(lease, { status: 'completed', output: { summary: 'Done' } }))
        )
      )
      expect(yield* run(shownAt(3, parent))).toEqual(shown('running', minute(2)))
    })
  )

  it.live(
    'a parent answered or resumed while its Child Run still runs reads null, as the Child Run may be queued',
    () =>
      Effect.gen(function* () {
        const space = yield* workspace
        const parent = yield* admitted(space, 1)
        const lease = yield* claimed(space, parent, 2)
        const child = yield* calls(lease, 2.25)
        const asked = yield* asks(lease, 'first', 2.25)
        yield* suspends(lease, 2.5)
        yield* claimed(space, child, 3)
        expect(yield* run(shownAt(3, parent))).toEqual(shown('needs_you', minute(2.25)))

        yield* answers(asked.id, 3.5)
        expect(yield* run(shownAt(3.75, parent))).toEqual(shown('running', null))
      })
  )

  it.live(
    "a queued Run is blocked since its last Runner's replica went stale, and queued since one heartbeats again",
    () =>
      Effect.gen(function* () {
        const space = yield* workspace
        const runId = yield* admitted(space, 1)
        yield* replica(space, 'second', 3)
        yield* replica(space, 'first', 1.5)

        expect(yield* run(shownAt(4.5, runId))).toEqual(shown('queued', minute(1)))
        expect(yield* run(shownAt(6, runId))).toEqual(shown('blocked', minute(5)))

        yield* replica(space, 'first', 8)
        yield* replica(space, 'first', 9)
        expect(yield* run(shownAt(9.5, runId))).toEqual(shown('queued', minute(8)))
      })
  )

  it.live('a Run is blocked since its Runner stopped or turned unhealthy, before its heartbeat was stale', () =>
    Effect.gen(function* () {
      const space = yield* workspace
      const runId = yield* admitted(space, 1)
      yield* run(heartbeat(space, 'first', 1.5, 'unhealthy'))
      yield* run(heartbeat(space, 'first', 1.75, 'unhealthy'))
      expect(yield* run(shownAt(2, runId))).toEqual(shown('blocked', minute(1.5)))

      yield* replica(space, 'first', 3)
      expect(yield* run(shownAt(3, runId))).toEqual(shown('queued', minute(3)))

      yield* run(
        KitmanDb.use(db =>
          db
            .update(runnerReplicas)
            .set({ status: 'stopped', healthStatus: 'unknown', ...replicaEnded(toDate(start + 4 * 60_000)) })
            .where(eq(runnerReplicas.runnerId, space.runnerId))
        )
      )
      expect(yield* run(shownAt(4.5, runId))).toEqual(shown('blocked', minute(4)))
    })
  )

  it.live('reads null once a replica that returned may have been live before another one was', () =>
    Effect.gen(function* () {
      const space = yield* workspace
      const before = yield* admitted(space, 1)
      yield* replica(space, 'second', 1.5)
      const after = yield* admitted(space, 1.75)
      yield* run(heartbeat(space, 'first', 2, 'unhealthy'))
      expect(yield* run(shownAt(2, before))).toEqual(shown('queued', minute(1)))

      yield* replica(space, 'first', 2.25)
      expect(yield* run(shownAt(2.5, before))).toEqual(shown('queued', null))
      expect(yield* run(shownAt(2.5, after))).toEqual(shown('queued', minute(1.75)))
    })
  )

  it.live('a Run a live Runner came to reach is queued since the grant, and not since the Runner was live', () =>
    Effect.gen(function* () {
      const space = yield* workspace
      yield* run(rescoped(space, 'selected', 0.5))
      const runId = yield* admitted(space, 1)
      expect(yield* run(shownAt(1.5, runId))).toEqual(shown('blocked', null))

      yield* run(granted(space, 1.75))
      expect(yield* run(shownAt(1.9, runId))).toEqual(shown('queued', minute(1.75)))

      // Stale since before the grant, it was never live for the Run.
      yield* run(KitmanDb.use(db => db.update(runnerTeamGrants).set({ createdAt: toDate(start + 3 * 60_000) })))
      expect(yield* run(shownAt(4, runId))).toEqual(shown('blocked', null))
    })
  )

  it.live("reads null once a Runner's Team access changed after the Run entered its own state", () =>
    Effect.gen(function* () {
      const space = yield* workspace
      yield* run(rescoped(space, 'selected', 0.5))
      const before = yield* admitted(space, 1)
      yield* run(rescoped(space, 'all', 1.5))
      const after = yield* admitted(space, 1.75)

      expect(yield* run(shownAt(1.9, before))).toEqual(shown('queued', null))
      expect(yield* run(shownAt(1.9, after))).toEqual(shown('queued', minute(1.75)))
      expect(yield* run(shownAt(3, before))).toEqual(shown('blocked', minute(2)))
    })
  )

  it.live('a Run whose live Runner lost it does not read when another Runner went stale before that', () =>
    Effect.gen(function* () {
      const space = yield* workspace
      const other = { ...space, runnerId: `${space.id}-other` }
      yield* run(
        KitmanDb.use(db =>
          Effect.gen(function* () {
            const [runner] = yield* db.select().from(runners).where(eq(runners.id, space.runnerId))

            if (runner === undefined) return yield* Effect.die('no Runner')
            yield* db.insert(runners).values({ ...runner, id: other.runnerId, name: 'other' })
          })
        )
      )
      const runId = yield* admitted(space, 1)
      yield* replica(other, 'other', 1.25)
      yield* replica(space, 'first', 4)
      expect(yield* run(shownAt(4, runId))).toEqual(shown('queued', minute(4)))

      yield* run(rescoped(space, 'selected', 5.2))
      expect(yield* run(shownAt(5.5, runId))).toEqual(shown('blocked', null))

      // A Runner that went stale after the loss is what blocked the Run.
      yield* replica(other, 'other', 6)
      expect(yield* run(shownAt(9, runId))).toEqual(shown('blocked', minute(8)))
    })
  )

  /** Makes the Runner of `home` Ada's own, attached to `space` at `minutes`. */
  const attachedForAda = (home: Space, space: Space, minutes: number) =>
    run(
      KitmanDb.use(db =>
        Effect.gen(function* () {
          yield* db.insert(users).values({ id: 'ada', name: 'Ada', email: 'ada@example.com' }).onConflictDoNothing()

          for (const organizationId of [home.id, space.id])
            yield* db
              .insert(members)
              .values({ id: createId(), organizationId, userId: 'ada', role: 'owner', createdAt: toDate(start) })
          yield* db
            .update(runners)
            .set({ scopeKind: 'personal', ownerUserId: 'ada' })
            .where(eq(runners.id, home.runnerId))
          yield* db.insert(runnerWorkspaceAttachments).values({
            runnerId: home.runnerId,
            workspaceId: space.id,
            createdAt: toDate(start + minutes * 60_000)
          })
        })
      )
    )

  it.live('a personal Runner attached from another Workspace is live for its owner’s Runs since it was attached', () =>
    Effect.gen(function* () {
      const home = yield* workspace
      const space = yield* workspace
      yield* run(KitmanDb.use(db => db.delete(runners).where(eq(runners.id, space.runnerId))))
      const runId = yield* admitted(space, 1)
      expect(yield* run(shownAt(1.25, runId))).toEqual(shown('blocked', null))

      yield* attachedForAda(home, space, 1.5)
      expect(yield* run(shownAt(1.75, runId))).toEqual(shown('queued', minute(1.5)))

      // Its owner may read another Team, so what the Runner reached before is unknown.
      yield* run(
        at(
          1.6,
          TeamDirectory.use(directory => directory.addMember(TeamId.make(space.teamId), UserId.make('ada')))
        )
      )
      expect(yield* run(shownAt(1.75, runId))).toEqual(shown('queued', null))
    })
  )

  it.live('a Run whose live Runner went with its Workspace does not read when another Runner went stale before', () =>
    Effect.gen(function* () {
      const home = yield* workspace
      const space = yield* workspace
      yield* attachedForAda(home, space, 0.5)
      const runId = yield* admitted(space, 1)
      yield* replica(space, 'first', 1.25)
      yield* replica(home, 'first', 2.5)
      yield* replica(home, 'first', 4)
      expect(yield* run(shownAt(5, runId))).toEqual(shown('queued', minute(1)))

      yield* run(
        KitmanDb.use(db => eraseWorkspace(db, { workspaceId: home.id, actor: ada, now: toDate(start + 5.2 * 60_000) }))
      )
      expect(yield* run(shownAt(5.5, runId))).toEqual(shown('blocked', null))
    })
  )

  it.live('reads null while no recorded heartbeat says since when the live Runner has been', () =>
    Effect.gen(function* () {
      const space = yield* workspace
      const runId = yield* admitted(space, 1)
      yield* run(
        KitmanDb.use(db =>
          db.update(runnerReplicas).set({ liveSince: null }).where(eq(runnerReplicas.runnerId, space.runnerId))
        )
      )

      expect(yield* run(shownAt(1.5, runId))).toEqual(shown('queued', null))
      expect(yield* run(shownAt(6, runId))).toEqual(shown('blocked', minute(2)))
    })
  )

  it.live('a paused Run with an open child Question stays paused since the pause, and needs you once resumed', () =>
    Effect.gen(function* () {
      const space = yield* workspace
      const parent = yield* admitted(space, 1)
      const lease = yield* claimed(space, parent, 2)
      const child = yield* calls(lease, 2.25)
      yield* suspends(lease, 2.5)
      yield* asks(yield* claimed(space, child, 3), 'first', 3.25)

      yield* pauses(parent, 3.5)
      yield* replica(space, 'first', 3.75)
      expect(yield* run(shownAt(4, parent))).toEqual(shown('paused', minute(3.5)))
      expect(yield* run(shownAt(30, parent))).toEqual(shown('paused', minute(3.5)))

      yield* resumes(parent, 5)
      expect(yield* run(shownAt(5, parent))).toEqual(shown('needs_you', minute(5)))
    })
  )

  it.live('a finished Run reads its finish time, and a stopped one resumed is queued since it was resumed', () =>
    Effect.gen(function* () {
      const space = yield* workspace
      const done = yield* admitted(space, 1)
      const lease = yield* claimed(space, done, 2)
      yield* run(
        at(
          2.5,
          ProgramRunStore.use(store => store.finish(lease, { status: 'completed', output: { summary: 'Done' } }))
        )
      )
      expect(yield* run(shownAt(9, done))).toEqual(shown('succeeded', minute(2.5)))

      const stopped = yield* admitted(space, 3)
      const held = yield* claimed(space, stopped, 3.25)
      const asked = yield* asks(held, 'first', 3.5)
      yield* run(
        at(
          4,
          ProgramRunStore.use(store => store.stop(stopped))
        )
      )
      expect(yield* run(shownAt(9, stopped))).toEqual(shown('stopped', minute(4)))

      yield* resumes(stopped, 5)
      expect(yield* run(shownAt(5, stopped))).toEqual(shown('needs_you', minute(5)))
      yield* answers(asked.id, 5.5)
      yield* replica(space, 'first', 5.5)
      expect(yield* run(shownAt(6, stopped))).toEqual(shown('queued', minute(5.5)))
    })
  )

  describe('of a Task', () => {
    /** A Workspace with a Task that was started at minute 1. */
    const startedTask = Effect.gen(function* () {
      const made = yield* workspace
      const space = { ...made, teamId: `${made.id}-tasks` }
      const taskId = `${space.id}-task`

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* seedTeam(db, { workspaceId: space.id, teamId: space.teamId, key: 'TSK' })
          yield* seedTask(db, { id: taskId, workspaceId: space.id, teamId: space.teamId, key: 'TSK', number: 1 })
        })
      )
      yield* moved(space, taskId, 'In Progress', 1)

      return { space, taskId }
    })

    const moved = (space: Space, taskId: string, state: SeedState, minutes: number) =>
      run(
        at(
          minutes,
          TaskCommands.use(commands =>
            commands.changeState({
              workspaceId: space.id,
              taskId: TaskId.make(taskId),
              stateId: WorkflowStateId.make(seededStateId(space.teamId, state)),
              actor: { type: 'human', id: UserId.make('ada') }
            })
          )
        )
      )

    const taskAt = (space: Space, taskId: string, minutes: number) =>
      run(
        at(
          minutes,
          TaskQueries.use(queries => queries.get({ workspaceId: space.id, ref: taskId }))
        )
      )

    const statusAt = (space: Space, taskId: string, minutes: number) =>
      Effect.map(taskAt(space, taskId, minutes), ({ projectedStatus: { kind, since } }) => ({ kind, since }))

    it.live('needs you since its Run asked, and is back in its category since the answer, with no state change', () =>
      Effect.gen(function* () {
        const { space, taskId } = yield* startedTask
        const lease = yield* claimed(space, yield* admitted(space, 1.5, taskId), 2)
        const before = yield* taskAt(space, taskId, 2.25)

        expect(before.projectedStatus).toEqual({
          entity: 'task',
          kind: 'started',
          role: 'live',
          word: 'In Progress',
          since: minute(1),
          facts: { openQuestions: 0 }
        })

        const { id } = yield* asks(lease, 'ship', 2.5)

        expect((yield* taskAt(space, taskId, 2.75)).projectedStatus).toEqual({
          entity: 'task',
          kind: 'needs-you',
          role: 'attention',
          word: 'Needs you',
          reason: 'ship?',
          since: minute(2.5),
          action: { kind: 'answer' },
          facts: { openQuestions: 1 }
        })

        yield* answers(id, 3)
        const after = yield* taskAt(space, taskId, 3.25)

        expect(after.projectedStatus).toEqual({ ...before.projectedStatus, since: minute(3) })
        expect([after.state, after.revision]).toEqual([before.state, before.revision])

        const history = yield* run(
          TaskQueries.use(queries => queries.history({ workspaceId: space.id, taskId: TaskId.make(taskId) }))
        )

        expect(history.items.filter(({ change }) => change.event === 'TaskStateChanged')).toHaveLength(1)

        yield* moved(space, taskId, 'In Review', 3.5)
        expect(yield* statusAt(space, taskId, 3.75)).toEqual({ kind: 'started', since: minute(3) })

        yield* moved(space, taskId, 'Done', 4)
        expect(yield* statusAt(space, taskId, 4.25)).toEqual({ kind: 'completed', since: minute(4) })
      })
    )

    it.live('keeps the answer as since while its Run goes on, and until a Child Run asks', () =>
      Effect.gen(function* () {
        const { space, taskId } = yield* startedTask
        const parent = yield* admitted(space, 1.5, taskId)
        const lease = yield* claimed(space, parent, 2)
        const child = yield* calls(lease, 2.25)
        yield* suspends(lease, 2.5)

        const { id } = yield* asks(yield* claimed(space, child, 3), 'child', 3.25)

        expect(yield* statusAt(space, taskId, 3.5)).toEqual({ kind: 'needs-you', since: minute(3.25) })

        yield* answers(id, 3.75)
        yield* pauses(parent, 4)
        expect(yield* statusAt(space, taskId, 4.25)).toEqual({ kind: 'started', since: minute(3.75) })
      })
    )

    it.live('stops needing you when its Run is paused or a later Run takes its place', () =>
      Effect.gen(function* () {
        const { space, taskId } = yield* startedTask
        const first = yield* admitted(space, 1.5, taskId)

        yield* asks(yield* claimed(space, first, 2), 'first', 2.5)
        yield* pauses(first, 3)
        expect(yield* statusAt(space, taskId, 3.25)).toEqual({ kind: 'started', since: minute(3) })

        yield* resumes(first, 3.5)
        expect((yield* statusAt(space, taskId, 3.75)).kind).toBe('needs-you')

        const later = yield* admitted(space, 4, taskId)

        yield* run(
          KitmanDb.use(db =>
            db
              .update(runs)
              .set({ createdAt: toDate(minute(4)) })
              .where(eq(runs.id, later))
          )
        )
        expect(yield* statusAt(space, taskId, 4.25)).toEqual({ kind: 'started', since: minute(4) })
      })
    )

    it.live('keeps its since through a Run that asked nothing, or whose Question full auto answered', () =>
      Effect.gen(function* () {
        const { space, taskId } = yield* startedTask
        const lease = yield* claimed(space, yield* admitted(space, 1.5, taskId), 2)

        expect(yield* statusAt(space, taskId, 2.25)).toEqual({ kind: 'started', since: minute(1) })

        yield* run(
          KitmanDb.use(db =>
            db
              .insert(teamDeliverySettings)
              .values({ teamId: space.teamId, workspaceId: space.id, delivery: 'auto' })
              .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { delivery: 'auto' } })
          )
        )
        yield* asks(lease, 'auto', 2.5, 'Yes')
        expect(yield* statusAt(space, taskId, 3)).toEqual({ kind: 'started', since: minute(1) })
      })
    )
  })
})

const migration = await Effect.runPromise(migrationNamed('mission_status_since'))

/** Runs, one of them claimed, from before Kitman recorded when a Run entered its display state. */
const earlier = [
  `INSERT INTO organizations (id, name, slug, created_at) VALUES ('workspace', 'Workspace', 'workspace', now())`,
  `INSERT INTO teams (id, name, organization_id, created_at) VALUES ('team', 'Team', 'workspace', now())`,
  `INSERT INTO runs (id, workspace_id, team_id, loop_id, status, trigger_json, state_json, resource_version, claimable, created_at, completed_at, paused_at) VALUES
    ('queued-run', 'workspace', 'team', 'build', 'running', '{}', '{}', 1, false, '${minute(1)}', NULL, NULL),
    ('claimed-run', 'workspace', 'team', 'build', 'running', '{}', '{}', 1, false, '${minute(1)}', NULL, NULL),
    ('asking-run', 'workspace', 'team', 'build', 'running', '{}', '{}', 1, false, '${minute(1)}', NULL, NULL),
    ('paused-run', 'workspace', 'team', 'build', 'running', '{}', '{}', 1, false, '${minute(1)}', NULL, '${minute(2)}'),
    ('finished-run', 'workspace', 'team', 'build', 'completed', '{}', '{}', 1, false, '${minute(1)}', '${minute(3)}', NULL)`,
  `INSERT INTO work_units (id, workspace_id, team_id, run_id, kind, status, lease_attempt) VALUES ('unit', 'workspace', 'team', 'claimed-run', 'orchestration', 'suspended', 1)`,
  `INSERT INTO questions (id, workspace_id, team_id, run_id, step_key, wait_id, prompt, responder_policy_json) VALUES ('question', 'workspace', 'team', 'asking-run', 'scope', 'wait', 'Which?', '{}')`
]

contract('Runs from before Kitman recorded when they entered their display state', () => {
  const runtime = ManagedRuntime.make(provided(databaseBefore(migration)))

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | ProgramRunStore | PgClient.PgClient | Migrations>) =>
    Effect.promise(() => runtime.runPromise(effect))

  beforeAll(
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          for (const statement of earlier) yield* run(PgClient.PgClient.use(sql => sql.unsafe(statement)))

          yield* run(Migrations.use(migrations => migrations.applyFrom(migration)))
        })
      ),
    300_000
  )

  afterAll(() => runtime.dispose(), 60_000)

  it.live('an unfinished one reads null, a paused one its pause and a finished one its finish time', () =>
    Effect.gen(function* () {
      expect(yield* run(shownAt(4, 'queued-run'))).toEqual(shown('blocked', null))
      expect(yield* run(shownAt(4, 'asking-run'))).toEqual(shown('needs_you', null))
      expect(yield* run(shownAt(4, 'paused-run'))).toEqual(shown('paused', minute(2)))
      expect(yield* run(shownAt(4, 'finished-run'))).toEqual(shown('succeeded', minute(3)))
    })
  )

  it.live('one that keeps its kind in its next write still reads null, and one that changes it reads that write', () =>
    Effect.gen(function* () {
      const recorded = (runId: string) =>
        run(
          KitmanDb.use(db =>
            db.select({ since: runs.displaySince, kind: runs.displaySinceKind }).from(runs).where(eq(runs.id, runId))
          )
        ).pipe(Effect.map(([row]) => row))

      const written = (runId: string, minutes: number) =>
        run(KitmanDb.use(db => db.transaction(tx => recordRunDisplays(tx, [runId], toDate(start + minutes * 60_000)))))

      yield* written('claimed-run', 5)
      expect(yield* recorded('claimed-run')).toEqual({ since: null, kind: 'running' })

      yield* run(
        KitmanDb.use(db => db.update(questions).set({ status: 'no_longer_needed', closedBecause: 'run_ended' }))
      )
      yield* written('asking-run', 6)
      expect(yield* recorded('asking-run')).toEqual({ since: toDate(minute(6)), kind: 'queued' })
    })
  )
})
