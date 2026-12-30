import { describe, expect, it } from '@effect/vitest'
import { ChildFailed, GateLeft, GateStarted } from '@kitman-sh/sdk/loop'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import {
  canonicalSha256,
  createId,
  journalEntryBytes,
  journalEntryMaxBytes,
  journalFailure,
  journalSuccess,
  JournalWaitTimedOut,
  runFailedEvent,
  runPartialEvent,
  runSettledEvent,
  nextEventsWait
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import {
  auditEvents,
  changeRequests,
  changeRequestTasks,
  decisions,
  events,
  labels,
  milestones,
  missionMembers,
  missions,
  missionUpdates,
  memories,
  runJournalActivities,
  members,
  notifications,
  pmRuns,
  proposalRevisions,
  proposals,
  kitBundles,
  teamMembers,
  teams,
  questions,
  releaseCommits,
  releases,
  runEventWaits,
  repoBindings,
  runs,
  runVerifications,
  taskHistory,
  taskLabels,
  taskRelations,
  taskThreadEntries,
  tasks,
  teamDeliverySettings,
  users,
  visionMeasures,
  visionMembers,
  visions,
  workUnits
} from '@kitman/db'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { readableRun } from '@kitman/db/team-reader'
import { seededStateId, seedTask, seedTeam } from '@kitman/db/test-tasks'
import { TestFailure } from '@kitman/core/test-failure'
import * as Effect from 'effect/Effect'
import { KitmanDb } from './db'
import { PmNotAllowed, TaskId, UserId, WorkflowStateId } from '@kitman/tasks/domain'
import { TaskCommands } from '@kitman/tasks/application'
import { ApplicationError } from './errors'
import { type ProgramLease } from './program-run.store'
import type { EventRead, MissionScope, NarrowTaskRequest, PmLesson, ProgramOutcome } from './program-run.store'
import { activatePlannedMissionIn } from './mission-events'
import { pmPlanPurpose } from './program-run/missions'
import { runSettledEventIn } from './run-events'
import { storeEventIn } from './event.service'
import { expireEventWaits } from './event-waits'
import { deployFinishedIn, releaseFinishedIn } from './release-events'
import { eventSeenIn } from './event-audience'
import { pmEvent } from './pm-event-envelope'
import { pmEventKeys } from './mission-event-names'
import { offerResume } from './program-journal'
import { pauseIn } from './run-pause'
import { taskEvent } from './task-event-envelope'
import { failedRunner, lossesLimit } from './program-run/lost-runners'
import { RunService } from './run.service'
import { proposalPrompt } from '../../../kits/software-engineering/src/pm-proposals'
import {
  contract,
  createProgramRunHarness,
  createEventsHelpers,
  createMissionEventsHelpers,
  humanActor as actor,
  humanActor as operator,
  withStore,
  withOperations,
  withDb
} from './program-run.store.test-support'

contract('ProgramRunStore journal against Postgres', () => {
  const h = createProgramRunHarness('events')

  const {
    id,
    workspaceId,
    teamId,
    runnerId,
    replicaA,
    loopSlug,
    writerSlug,
    repositoryOwner,
    run,
    failure,
    admit,
    claim,
    leaseOf,
    claimRun,
    launchStep,
    claimStepOf,
    stepLease,
    loseStepOn
  } = h

  const eventHelpers = createEventsHelpers(h)
  const { record, readAfter, latest, seededTask } = eventHelpers
  const missionEvents = createMissionEventsHelpers(h, eventHelpers)
  const { visionId, missionId, otherMissionId, seedSubjects, admitWith, failAtImplement, readerAt } = missionEvents

  const stateChanged = (taskId: string, taskTeamId: string, version: number) =>
    taskEvent({
      id: `${taskId}:moved:${version}:${createId()}`,
      workspaceId,
      teamId: taskTeamId,
      taskId,
      eventType: 'task.state_changed',
      aggregateVersion: version,
      data: { taskId, teamId: taskTeamId, fromStateId: `state-${version - 1}`, toStateId: `state-${version}` },
      deduplicationScope: 'task_event',
      at: toDate(wallClockMillis())
    })

  /** Has the wait of `runId` that lasts to `until` be past it now, however long the steps before took. */
  const reachUntil = (runId: string, until: Date) =>
    Effect.gen(function* () {
      const reached = yield* run(
        withDb(db =>
          db
            .update(runEventWaits)
            .set({ timeoutAt: toDate(wallClockMillis() - 1) })
            .where(and(eq(runEventWaits.runId, runId), eq(runEventWaits.timeoutAt, until)))
            .returning({ deferredName: runEventWaits.deferredName })
        )
      )

      expect(reached).toHaveLength(1)
    })

  const expireWaits = Effect.suspend(() =>
    run(Effect.flatMap(KitmanDb, db => db.transaction(tx => expireEventWaits(tx, toDate(wallClockMillis())))))
  )

  describe('reading recorded Events after a cursor', () => {
    it.live('returns, in order, every Event recorded while no read waited to the next read after the old cursor', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86631))
        const cursor = yield* run(latest(lease))

        for (const version of [1, 2, 3, 4, 5]) yield* run(record(stateChanged(taskId, `${id}-team`, version)))

        const batch = yield* run(readAfter(lease, cursor))

        expect(batch.events.map(event => event.data.toStateId)).toEqual([
          'state-1',
          'state-2',
          'state-3',
          'state-4',
          'state-5'
        ])
        expect(batch.events.map(event => event.sequence)).toEqual(
          batch.events.map(event => event.sequence).toSorted((a, b) => a - b)
        )
        expect(batch.cursor).toBe(batch.events.at(-1)?.sequence)
        expect((yield* run(readAfter(lease, batch.cursor))).events).toEqual([])
        expect((yield* run(readAfter(lease, cursor, { max: 2 }))).events.map(event => event.data.toStateId)).toEqual([
          'state-1',
          'state-2'
        ])
      })
    )

    it.live('returns to the next read the Events recorded while its Run was paused', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86632))
        const cursor = yield* run(latest(lease))

        // The orchestration keeps its lease while paused.
        yield* run(withOperations(operations => operations.pause(admitted.id, operator)))
        yield* run(record(stateChanged(taskId, `${id}-team`, 1)))
        yield* run(record(stateChanged(taskId, `${id}-team`, 2)))
        yield* run(withOperations(operations => operations.resume(admitted.id, undefined, operator)))

        expect((yield* run(readAfter(lease, cursor))).events.map(event => event.data.toStateId)).toEqual([
          'state-1',
          'state-2'
        ])
      })
    )

    it.live('wakes an open read when a matching Event is recorded, and not on one of another correlation', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86633))
        const cursor = yield* run(latest(lease))
        const until = toDate(wallClockMillis() + 600_000)

        expect(
          yield* run(
            readAfter(lease, cursor, {
              step: 'other',
              correlate: { missionId: 'elsewhere' },
              wait: { deferredName: 'next_events/other', until }
            })
          )
        ).toEqual({ events: [], cursor, waiting: true })
        expect(yield* run(readAfter(lease, cursor, { wait: { deferredName: 'next_events/events', until } }))).toEqual({
          events: [],
          cursor,
          waiting: true
        })

        const recorded = stateChanged(taskId, `${id}-team`, 1)

        yield* run(record(recorded))

        const { deferreds } = yield* run(withStore(store => store.journal(admitted.id)))

        expect(deferreds).toEqual({
          'next_events/events': journalSuccess({ type: nextEventsWait, payload: {} })
        })
      })
    )

    it.live('wakes an open read only on an Event its Delivery Owner may see, and waits on past hidden ones', () =>
      Effect.gen(function* () {
        const privateTeamId = `${id}-events-unseen`

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'EVU' })
              yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
            })
          )
        )

        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const hidden = yield* run(seededTask(privateTeamId, 'EVU', 1))
        const shown = yield* run(seededTask(`${id}-team`, 'GRT', 86635))
        const cursor = yield* run(latest(lease))
        const until = toDate(wallClockMillis() + 600_000)

        yield* run(record(stateChanged(hidden, privateTeamId, 1)))
        yield* run(record(stateChanged(hidden, privateTeamId, 2)))

        const waiting = yield* run(
          readAfter(lease, cursor, { max: 1, wait: { deferredName: 'next_events/events', until } })
        )

        expect(waiting).toMatchObject({ events: [], waiting: true })
        expect(waiting.cursor).toBeGreaterThan(cursor)

        yield* run(record(stateChanged(hidden, privateTeamId, 3)))

        expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({})

        yield* run(record(stateChanged(hidden, privateTeamId, 4)))
        yield* run(record(stateChanged(shown, `${id}-team`, 1)))

        expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({
          'next_events/events': journalSuccess({ type: nextEventsWait, payload: {} })
        })
        expect(
          (yield* run(readAfter(lease, waiting.cursor, { max: 1 }))).events.map(event => event.data.taskId)
        ).toEqual([shown])
      })
    )

    it.live('returns an empty batch without waiting once until has passed, and times an open read out at until', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const cursor = yield* run(latest(lease))
        const now = wallClockMillis()
        const until = toDate(now + 600_000)

        expect(
          yield* run(readAfter(lease, cursor, { wait: { deferredName: 'next_events/late', until: toDate(now - 1) } }))
        ).toEqual({ events: [], cursor })
        expect(
          yield* run(readAfter(lease, cursor, { wait: { deferredName: 'next_events/events', until } }))
        ).toMatchObject({ waiting: true })

        yield* reachUntil(admitted.id, until)
        yield* expireWaits

        expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({
          'next_events/events': journalFailure(JournalWaitTimedOut.make({ step: 'events', event: nextEventsWait }))
        })
      })
    )

    it.live(
      'skips, as a whole, an Event of a Task in a private Team its Delivery Owner cannot read, and moves the cursor past it',
      () =>
        Effect.gen(function* () {
          const privateTeamId = `${id}-events-private`

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'EVP' })
                yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
              })
            )
          )

          const admitted = yield* run(admit())
          const lease = leaseOf(yield* run(claimRun(admitted.id)))
          const hidden = yield* run(seededTask(privateTeamId, 'EVP', 1))
          const shown = yield* run(seededTask(`${id}-team`, 'GRT', 86634))
          const cursor = yield* run(latest(lease))

          yield* run(record(stateChanged(hidden, privateTeamId, 1)))

          const skipped = yield* run(readAfter(lease, cursor))

          expect(skipped.events).toEqual([])
          expect(skipped.cursor).toBeGreaterThan(cursor)

          yield* run(record(stateChanged(shown, `${id}-team`, 1)))

          expect((yield* run(readAfter(lease, cursor))).events.map(event => event.data.taskId)).toEqual([shown])
        })
    )

    it.live('refuses a type no reader is registered for, before reading anything', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))

        expect(
          yield* failure(
            withStore(store => store.readEvents(lease, { step: 'events', types: ['change_request.closed'], after: 0 }))
          )
        ).toBe('unsupported_event_type')
      })
    )

    const deferredsOf = (runId: string) =>
      Effect.map(
        withStore(store => store.journal(runId)),
        journal => journal.deferreds
      )

    const openFor = (lease: ProgramLease, cursor: number, more?: Partial<EventRead>) =>
      readAfter(lease, cursor, {
        wait: { deferredName: 'next_events/events', until: toDate(wallClockMillis() + 600_000) },
        ...more
      })

    it.live('neither reads nor wakes on any Event for a Delivery Owner no longer in the Workspace', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86636))
        const cursor = yield* run(latest(lease))

        yield* run(
          withDb(db =>
            db
              .update(runs)
              .set({
                triggerJson: sql`jsonb_set(${runs.triggerJson}, '{metadata,requestedByUserId}', to_jsonb(${`${id}-former-member`}::text))`
              })
              .where(eq(runs.id, admitted.id))
          )
        )

        expect(yield* run(openFor(lease, cursor))).toMatchObject({ events: [], waiting: true })

        yield* run(record(stateChanged(taskId, `${id}-team`, 1)))

        expect(yield* run(deferredsOf(admitted.id))).toEqual({})
        expect((yield* run(readAfter(lease, cursor))).events).toEqual([])
      })
    )

    it.live("keeps a nextEvents read and a waitFor on a type named like the read's wait apart", () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86637))
        const cursor = yield* run(latest(lease))

        expect(yield* run(openFor(lease, cursor))).toMatchObject({ waiting: true })
        yield* run(
          withDb(db =>
            db.insert(runEventWaits).values({
              runId: admitted.id,
              deferredName: 'wait_for/custom',
              step: 'custom',
              eventType: nextEventsWait,
              filterJson: { taskId },
              startedAt: toDate(wallClockMillis() - 1_000),
              timeoutAt: toDate(wallClockMillis() + 600_000)
            })
          )
        )

        const custom = { ...stateChanged(taskId, `${id}-team`, 1), eventType: nextEventsWait }

        yield* run(record(custom))

        expect(yield* run(deferredsOf(admitted.id))).toEqual({
          'wait_for/custom': journalSuccess({ type: nextEventsWait, payload: custom.payload.data })
        })
      })
    )

    it.live('does not wake an open read on an Event at or before the cursor it saved', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86638))
        const ahead = (yield* run(latest(lease))) + 1_000

        expect(yield* run(openFor(lease, ahead))).toEqual({ events: [], cursor: ahead, waiting: true })

        const [saved] = yield* run(
          withDb(db =>
            db
              .select({ filter: runEventWaits.filterJson, kind: runEventWaits.kind })
              .from(runEventWaits)
              .where(eq(runEventWaits.runId, admitted.id))
          )
        )

        expect(saved).toMatchObject({ kind: 'next_events', filter: { after: ahead } })

        yield* run(record(stateChanged(taskId, `${id}-team`, 1)))

        expect(yield* run(deferredsOf(admitted.id))).toEqual({})
      })
    )

    it.live('reads and wakes on a correlation only when its value is the same JSON value', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86639))
        const cursor = yield* run(latest(lease))
        // Not a Mission or Vision, which a reader would have to see.
        const correlate = { parentRunId: '42' }

        expect(yield* run(openFor(lease, cursor, { correlate }))).toMatchObject({ waiting: true })

        const numbered = stateChanged(taskId, `${id}-team`, 1)

        yield* run(record({ ...numbered, correlation: { ...numbered.correlation, parentRunId: 42 } }))

        expect(yield* run(deferredsOf(admitted.id))).toEqual({})
        expect((yield* run(readAfter(lease, cursor, { correlate }))).events).toEqual([])

        const named = stateChanged(taskId, `${id}-team`, 2)

        yield* run(record({ ...named, correlation: { ...named.correlation, parentRunId: '42' } }))

        expect(yield* run(deferredsOf(admitted.id))).toEqual({
          'next_events/events': journalSuccess({ type: nextEventsWait, payload: {} })
        })
        expect((yield* run(readAfter(lease, cursor, { correlate }))).events.map(event => event.data.toStateId)).toEqual(
          ['state-2']
        )
      })
    )

    it.live('leaves an open read to time out when its matching Event is recorded after until', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86640))
        const cursor = yield* run(latest(lease))
        const until = toDate(wallClockMillis() + 600_000)

        expect(
          yield* run(readAfter(lease, cursor, { wait: { deferredName: 'next_events/events', until } }))
        ).toMatchObject({ waiting: true })

        yield* reachUntil(admitted.id, until)
        yield* run(record(stateChanged(taskId, `${id}-team`, 1)))

        expect(yield* run(deferredsOf(admitted.id))).toEqual({})

        yield* expireWaits

        expect(yield* run(deferredsOf(admitted.id))).toEqual({
          'next_events/events': journalFailure(JournalWaitTimedOut.make({ step: 'events', event: nextEventsWait }))
        })
      })
    )

    it.live('ends a batch before it outgrows one journal entry, with the cursor where the next read goes on', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86641))
        const cursor = yield* run(latest(lease))
        const note = 'n'.repeat(60_000)

        for (const version of [1, 2, 3, 4, 5]) {
          const moved = stateChanged(taskId, `${id}-team`, version)
          const data = RuntimeType.isJsonObject(moved.payload.data) ? { ...moved.payload.data, note } : { note }

          yield* run(record({ ...moved, payload: { ...moved.payload, data } }))
        }

        const first = yield* run(readAfter(lease, cursor))
        const states = first.events.map(event => event.data.toStateId)

        expect(first.more).toBe(true)
        expect(first.cursor).toBe(first.events.at(-1)?.sequence)
        expect(journalEntryBytes(journalSuccess(first))).toBeLessThanOrEqual(journalEntryMaxBytes)

        const rest = yield* run(readAfter(lease, first.cursor))

        expect(rest.more).toBeUndefined()
        expect([...states, ...rest.events.map(event => event.data.toStateId)]).toEqual([
          'state-1',
          'state-2',
          'state-3',
          'state-4',
          'state-5'
        ])
      })
    )

    it.live('reads on with a batch cut short only up to the Events recorded when it began', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86642))
        const cursor = yield* run(latest(lease))
        const note = 'n'.repeat(60_000)

        const recordLarge = (version: number) => {
          const moved = stateChanged(taskId, `${id}-team`, version)
          const data = RuntimeType.isJsonObject(moved.payload.data) ? { ...moved.payload.data, note } : { note }

          return run(record({ ...moved, payload: { ...moved.payload, data } }))
        }

        for (const version of [1, 2, 3, 4, 5]) yield* recordLarge(version)

        const first = yield* run(readAfter(lease, cursor))

        expect(first.more).toBe(true)
        expect(first.through).toBeGreaterThan(first.cursor)
        const through = first.through ?? 0

        yield* recordLarge(6)

        const states = first.events.map(event => event.data.toStateId)
        let last = first

        while (last.more === true) {
          last = yield* run(readAfter(lease, last.cursor, { through }))
          states.push(...last.events.map(event => event.data.toStateId))
        }

        expect(states).toEqual(['state-1', 'state-2', 'state-3', 'state-4', 'state-5'])
        expect(last.cursor).toBe(through)
        expect((yield* run(readAfter(lease, last.cursor))).events.map(event => event.data.toStateId)).toEqual([
          'state-6'
        ])
      })
    )

    describe('top-level Runs a Run starts with startRun', () => {
      const settledAfter = (lease: ProgramLease, after: number, correlate: EventRead['correlate']) =>
        readAfter(lease, after, { types: [runSettledEvent], ...(correlate === undefined ? undefined : { correlate }) })

      /** The cursor past every `run.settled` recorded so far. */
      const settledCursor = (lease: ProgramLease) =>
        Effect.gen(function* () {
          let batch = yield* readAfter(lease, 0, { types: [runSettledEvent] })

          while (batch.more === true) batch = yield* readAfter(lease, batch.cursor, { types: [runSettledEvent] })

          return batch.cursor
        })

      const startRun = (lease: ProgramLease, step: string, idempotencyKey?: string) =>
        withStore(store =>
          store.startRun(lease, {
            step,
            loop: loopSlug,
            input: { name: step },
            ...(idempotencyKey === undefined ? undefined : { idempotencyKey })
          })
        )

      const startedChildOf = (lease: ProgramLease, input: JsonObject) =>
        Effect.map(
          withStore(store =>
            store.admitChild(lease, { step: 'child', loop: loopSlug, input, deferredName: 'call/child' })
          ),
          child => child.runId
        )

      it.live(
        'a later Run starting with the same idempotency key follows the first Run by its id and reads its result',
        () =>
          Effect.gen(function* () {
            const first = yield* run(admit())
            const firstLease = leaseOf(yield* run(claimRun(first.id)))
            const key = `plan:${createId()}`
            const started = yield* run(startRun(firstLease, 'plan', key))

            expect(started).toEqual({ runId: expect.any(String), status: 'running', startedByRunId: first.id })

            const startedLease = leaseOf(yield* run(claimRun(started.runId)))
            const second = yield* run(admit())
            const secondLease = leaseOf(yield* run(claimRun(second.id)))
            const cursor = yield* run(settledCursor(secondLease))

            expect(yield* run(startRun(secondLease, 'replan', key))).toEqual(started)
            expect(yield* run(withStore(store => store.runResult(secondLease, { runId: started.runId })))).toEqual({
              runId: started.runId,
              loop: loopSlug,
              status: 'running',
              startedByRunId: first.id,
              teamId: `${id}-team`,
              input: { name: 'plan' },
              repoBindingId: `${id}-repo`
            })

            yield* run(
              withStore(store => store.finish(startedLease, { status: 'completed', output: { planned: true } }))
            )

            const batch = yield* run(settledAfter(secondLease, cursor, { runId: started.runId }))

            expect(batch.events.map(event => ({ correlation: event.correlation, data: event.data }))).toEqual([
              {
                correlation: { runId: started.runId, startedByRunId: first.id },
                data: {
                  runId: started.runId,
                  startedByRunId: first.id,
                  loop: loopSlug,
                  status: 'completed',
                  output: { planned: true }
                }
              }
            ])
            expect(
              (yield* run(settledAfter(secondLease, cursor, { startedByRunId: first.id }))).events.map(
                event => event.data.runId
              )
            ).toEqual([started.runId])
            expect(yield* run(withStore(store => store.runResult(secondLease, { runId: started.runId })))).toEqual({
              runId: started.runId,
              loop: loopSlug,
              status: 'completed',
              startedByRunId: first.id,
              teamId: `${id}-team`,
              input: { name: 'plan' },
              repoBindingId: `${id}-repo`,
              output: { planned: true }
            })
          })
      )

      it.live(
        'a Run with no Team starts one in the Team of the repository it names, whose child reads its ChangeRequest',
        () =>
          Effect.gen(function* () {
            const starter = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(starter.id)))
            const repoBindingId = `${id}-repo`
            const changeRequestId = `${id}-team-of-input-${createId()}`
            const now = toDate(wallClockMillis())

            yield* run(
              withDb(db =>
                Effect.all([
                  db.update(runs).set({ teamId: null }).where(eq(runs.id, starter.id)),
                  db.insert(changeRequests).values({
                    id: changeRequestId,
                    workspaceId,
                    teamId,
                    repoBindingId,
                    provider: 'gitlab',
                    host: 'gitlab.com',
                    owner: repositoryOwner,
                    repositoryName: 'platform',
                    providerRepositoryId: '42',
                    url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/9961`,
                    externalId: '9961',
                    title: 'Land the Mission branch',
                    sourceBranch: `integration/${changeRequestId}`,
                    targetBranch: 'master',
                    status: 'open',
                    lastObservedAt: now,
                    createdByActorType: 'human',
                    createdByActorId: 'user-1',
                    createdAt: now,
                    updatedAt: now
                  })
                ])
              )
            )

            const start = (step: string, input: JsonObject) =>
              run(withStore(store => store.startRun(lease, { step, loop: loopSlug, input })))

            const teamOf = (runId: string) =>
              Effect.map(
                run(withDb(db => db.select({ teamId: runs.teamId }).from(runs).where(eq(runs.id, runId)))),
                rows => rows[0]?.teamId
              )

            const land = yield* start('land', { name: 'land', repoBindingId })
            const shepherd = yield* start('shepherd', { name: 'shepherd', changeRequestId })
            const plain = yield* start('plain', { name: 'plain' })
            const set = yield* start('set', { name: 'set', repositories: [{ repoBindingId }] })

            expect(yield* teamOf(land.runId)).toBe(teamId)
            expect(yield* teamOf(set.runId)).toBe(teamId)
            expect(yield* teamOf(shepherd.runId)).toBe(teamId)
            expect(yield* teamOf(plain.runId)).toBeNull()

            yield* run(withDb(db => db.update(runs).set({ status: 'canceled' }).where(eq(runs.id, shepherd.runId))))

            const child = yield* run(
              startedChildOf(leaseOf(yield* run(claimRun(land.runId))), { name: 'child', changeRequestId })
            )

            const childLease = leaseOf(yield* run(claimRun(child)))

            yield* run(
              withDb(db =>
                db
                  .update(runs)
                  .set({ grantedCapabilities: ['read_change_request'] })
                  .where(eq(runs.id, child))
              )
            )

            expect(
              yield* run(
                withStore(store =>
                  store.hostEffectTarget(childLease, { capability: 'read_change_request', changeRequestId })
                )
              )
            ).toMatchObject({ workspaceId, teamId })
          })
      )

      it.live(
        "refuses a ChangeRequest or repository its Delivery Owner may not see, and another Team's, binding no Run",
        () =>
          Effect.gen(function* () {
            const key = createId()
            const hiddenTeam = `${id}-start-hidden-${key}`
            const otherTeam = `${id}-start-other-${key}`
            const hiddenRepository = `${hiddenTeam}-repo`
            const sharedRepository = `${id}-repo`
            const now = toDate(wallClockMillis())
            const starter = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(starter.id)))

            const changeOf = (name: string, change: { teamId: string | null; repoBindingId: string }) => {
              const changeRequestId = `${name}-${key}`

              return {
                id: changeRequestId,
                workspaceId,
                ...change,
                provider: 'gitlab' as const,
                host: 'gitlab.com',
                owner: repositoryOwner,
                repositoryName: 'platform',
                providerRepositoryId: '42',
                url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/${changeRequestId}`,
                externalId: changeRequestId,
                title: name,
                sourceBranch: `integration/${changeRequestId}`,
                targetBranch: 'master',
                status: 'open' as const,
                lastObservedAt: now,
                createdByActorType: 'human' as const,
                createdByActorId: 'user-1',
                createdAt: now,
                updatedAt: now
              }
            }

            const hidden = changeOf('hidden', { teamId: hiddenTeam, repoBindingId: hiddenRepository })
            const unowned = changeOf('unowned', { teamId: null, repoBindingId: sharedRepository })
            const unownedInHidden = changeOf('unowned-hidden', { teamId: null, repoBindingId: hiddenRepository })
            const own = changeOf('own', { teamId, repoBindingId: sharedRepository })
            const others = changeOf('others', { teamId: otherTeam, repoBindingId: sharedRepository })
            // Recorded in the public Team before its repository moved to the private one.
            const beforeMove = changeOf('before-move', { teamId, repoBindingId: hiddenRepository })

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* seedTeam(db, { workspaceId, teamId: hiddenTeam, key: 'SRH' })
                  yield* seedTeam(db, { workspaceId, teamId: otherTeam, key: 'SRO' })
                  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, hiddenTeam))
                  yield* db.insert(repoBindings).values({
                    id: hiddenRepository,
                    workspaceId,
                    teamId: hiddenTeam,
                    provider: 'gitlab',
                    host: 'gitlab.com',
                    owner: repositoryOwner,
                    name: hiddenRepository,
                    defaultTargetBranch: 'master',
                    createdAt: now,
                    updatedAt: now
                  })
                  yield* db.insert(changeRequests).values([hidden, unowned, unownedInHidden, own, others, beforeMove])
                })
              )
            )

            const startIn = (starterTeam: string | null, step: string, input: JsonObject) =>
              Effect.andThen(
                run(withDb(db => db.update(runs).set({ teamId: starterTeam }).where(eq(runs.id, starter.id)))),
                run(
                  withStore(store =>
                    store.startRun(lease, { step, loop: loopSlug, input: { name: step, ...input } })
                  ).pipe(
                    Effect.as('started'),
                    Effect.catch(refused =>
                      Effect.succeed(refused instanceof ApplicationError ? refused.code : String(refused))
                    )
                  )
                )
              )

            for (const starterTeam of [null, teamId]) {
              const refusal = (step: string, input: JsonObject) =>
                startIn(starterTeam, `${step}:${starterTeam ?? 'none'}`, input)

              expect(yield* refusal('repository', { repoBindingId: hiddenRepository })).toBe('repo_binding_not_found')
              expect(
                yield* refusal('listed-repository', {
                  repositories: [{ repoBindingId: sharedRepository }, { repoBindingId: hiddenRepository }]
                })
              ).toBe('repo_binding_not_found')
              expect(yield* refusal('no-repository', { repoBindingId: `no-${key}` })).toBe('repo_binding_not_found')
              expect(yield* refusal('change', { changeRequestId: hidden.id })).toBe('change_request_not_found')
              expect(yield* refusal('no-change', { changeRequestId: `no-${key}` })).toBe('change_request_not_found')
              expect(yield* refusal('merged', { mergedChangeRequestId: hidden.id })).toBe('change_request_not_found')
              expect(yield* refusal('unowned-hidden', { changeRequestId: unownedInHidden.id })).toBe(
                'change_request_not_found'
              )
              expect(yield* refusal('both', { changeRequestId: unowned.id, repoBindingId: hiddenRepository })).toBe(
                'repo_binding_not_found'
              )
            }

            yield* run(
              withDb(db =>
                db.insert(teamMembers).values({ id: createId(), teamId: hiddenTeam, userId: 'user-1', createdAt: now })
              )
            )

            expect(yield* startIn(teamId, 'cross-repository', { repoBindingId: hiddenRepository })).toBe('step_refused')
            expect(yield* startIn(teamId, 'cross-change', { changeRequestId: others.id })).toBe('step_refused')

            for (const starterTeam of [null, teamId]) {
              const refusal = (step: string, input: JsonObject) =>
                startIn(starterTeam, `${step}:${starterTeam ?? 'none'}`, input)

              expect(yield* refusal('moved', { changeRequestId: beforeMove.id })).toBe('step_refused')
              expect(yield* refusal('moved-merged', { mergedChangeRequestId: beforeMove.id })).toBe('step_refused')
              expect(
                yield* refusal('moved-behind', {
                  changeRequestId: own.id,
                  mergedChangeRequestId: beforeMove.id,
                  repoBindingId: sharedRepository
                })
              ).toBe('step_refused')
              expect(
                yield* refusal('mixed-set', {
                  repositories: [{ repoBindingId: sharedRepository }, { repoBindingId: hiddenRepository }]
                })
              ).toBe('step_refused')
            }

            expect(yield* startIn(null, 'teamless', { changeRequestId: unownedInHidden.id })).toBe('step_refused')
            expect(
              yield* startIn(null, 'merged-elsewhere', {
                mergedChangeRequestId: own.id,
                repoBindingId: hiddenRepository
              })
            ).toBe('step_refused')

            expect(
              yield* run(withDb(db => db.select({ id: runs.id }).from(runs).where(eq(runs.startedByRunId, starter.id))))
            ).toEqual([])

            expect(yield* startIn(null, 'member', { repoBindingId: hiddenRepository })).toBe('started')
            expect(
              yield* run(
                withDb(db =>
                  db
                    .select({ teamId: runs.teamId, repoBindingId: runs.repoBindingId })
                    .from(runs)
                    .where(eq(runs.startedByRunId, starter.id))
                )
              )
            ).toEqual([{ teamId: hiddenTeam, repoBindingId: hiddenRepository }])
          })
      )

      it.live('puts the Run in the Team it names, which its Delivery Owner must see', () =>
        Effect.gen(function* () {
          const privateTeam = `${id}-start-private-${createId()}`

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                yield* seedTeam(db, { workspaceId, teamId: privateTeam, key: 'SPT' })
                yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeam))
              })
            )
          )

          const starter = yield* run(admit())
          const lease = leaseOf(yield* run(claimRun(starter.id)))

          const start = withStore(store =>
            store.startRun(lease, { step: 'private', loop: loopSlug, input: { name: 'private' }, teamId: privateTeam })
          )

          expect((yield* run(Effect.flip(start))).message).toBe('Team not found')

          yield* run(
            withDb(db => db.insert(teamMembers).values({ id: createId(), teamId: privateTeam, userId: 'user-1' }))
          )

          const { runId } = yield* run(start)

          expect(yield* run(withStore(store => store.runResult(lease, { runId })))).toMatchObject({
            teamId: privateTeam
          })

          const seenByOther = yield* run(
            withDb(db =>
              Effect.map(
                db
                  .select({ seen: sql<boolean>`${readableRun({ person: 'user-2' })}` })
                  .from(runs)
                  .where(eq(runs.id, runId)),
                ([row]) => row?.seen
              )
            )
          )

          expect(seenByOther).toBe(false)
        })
      )

      describe('one that failed, as a PM reads it', () => {
        const failedWith = (failureSummary: string) =>
          Effect.gen(function* () {
            const starter = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(starter.id)))
            const { runId } = yield* run(startRun(lease, `fails-${createId()}`))
            const startedLease = leaseOf(yield* run(claimRun(runId)))

            yield* run(withStore(store => store.finish(startedLease, { status: 'failed', failureSummary })))

            return (yield* run(withStore(store => store.runResult(lease, { runId })))).failure
          })

        it.live('names the error its Loop failed with as its code, and none outside the catalog', () =>
          Effect.gen(function* () {
            const summary = 'ReviewNotConverging: Plan review did not converge after 1 revision'

            expect(yield* failedWith(summary)).toEqual({ summary, code: 'ReviewNotConverging' })
            expect(yield* failedWith('PaymentLeaked: 4242')).toMatchObject({ code: 'unknown' })
          })
        )

        it.live('names a stopped Runner when the Step that failed it kept losing its own', () =>
          Effect.gen(function* () {
            const starter = yield* run(admit())
            const starterLease = leaseOf(yield* run(claimRun(starter.id)))
            const { runId } = yield* run(startRun(starterLease, 'loses-its-runner'))
            const lease = leaseOf(yield* run(claimRun(runId)))

            yield* run(launchStep(lease, 'build'))
            yield* run(withStore(store => store.suspend(lease)))

            for (let lost = 0; lost < lossesLimit; lost++) yield* loseStepOn(runId, runnerId)

            const resumed = leaseOf(yield* run(claimRun(runId)))

            yield* run(
              withStore(store =>
                store.finish(resumed, {
                  status: 'failed',
                  failureSummary: `StepFailed: Step "build" failed: ${failedRunner}`
                })
              )
            )

            expect((yield* run(withStore(store => store.runResult(starterLease, { runId })))).failure).toMatchObject({
              code: 'RunnerStopped'
            })
          })
        )

        it.live('names no stopped Runner when the Step failed of its own after it lost an Environment', () =>
          Effect.gen(function* () {
            const starter = yield* run(admit())
            const starterLease = leaseOf(yield* run(claimRun(starter.id)))
            const { runId } = yield* run(startRun(starterLease, 'loses-its-environment'))
            const lease = leaseOf(yield* run(claimRun(runId)))

            yield* run(launchStep(lease, 'build'))
            yield* run(withStore(store => store.suspend(lease)))

            const first = yield* run(claimStepOf(runId))

            yield* run(
              withStore(store =>
                store.releaseAgentStep(stepLease(first), undefined, undefined, { reason: 'its VM ended' })
              )
            )

            const second = yield* run(claimStepOf(runId))

            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(second), { status: 'failed', failureSummary: 'It gave up' })
              )
            )

            const resumed = leaseOf(yield* run(claimRun(runId)))

            yield* run(
              withStore(store =>
                store.finish(resumed, {
                  status: 'failed',
                  failureSummary: 'StepFailed: Step "build" failed: It gave up'
                })
              )
            )

            const { failure } = yield* run(withStore(store => store.runResult(starterLease, { runId })))

            expect(failure?.code).not.toBe('RunnerStopped')
          })
        )

        it.live("leaves its summary and its plan's concerns out for a lead who cannot see the Plan's Team", () =>
          Effect.gen(function* () {
            const privateTeam = `${id}-unsettled-private-${createId()}`
            const concern = 'api bundles two domains'
            const failureSummary = `ReviewNotConverging: Still raised: ${concern}`

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* seedTeam(db, { workspaceId, teamId: privateTeam, key: 'UPT' })
                  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeam))
                  yield* db.insert(teamMembers).values({ id: createId(), teamId: privateTeam, userId: 'user-1' })
                })
              )
            )

            const pm = yield* run(admit())
            const pmLease = leaseOf(yield* run(claimRun(pm.id)))

            const startPlan = (step: string) =>
              run(
                withStore(store =>
                  store.startRun(pmLease, { step, loop: loopSlug, input: { name: step }, teamId: privateTeam })
                )
              )

            const { runId } = yield* startPlan('plan')

            const claimPlan = Effect.gen(function* () {
              const claimed = yield* run(
                withStore(store =>
                  store.claimOrchestration({
                    workspaceId,
                    teamIds: [privateTeam],
                    runnerId,
                    runnerReplicaId: replicaA,
                    capacitySlot: 'slot-1',
                    idempotencyKey: createId(),
                    leaseDurationSeconds: 60
                  })
                )
              )

              return claimed === undefined
                ? yield* new TestFailure({ message: 'the private Team has no Plan Run to claim' })
                : leaseOf(claimed)
            })

            const planLease = yield* claimPlan

            yield* run(
              withStore(store =>
                Effect.gen(function* () {
                  yield* store.storeArtifact(planLease, {
                    step: 'unsettled-plan',
                    kind: 'plan_unsettled',
                    title: 'Not settled: SSO',
                    text: concern,
                    data: { concerns: [{ id: 'c1', concern }] }
                  })
                  yield* store.finish(planLease, { status: 'failed', failureSummary })
                })
              )
            )

            yield* startPlan('plan-again')

            const againLease = yield* claimPlan

            const readAs = (lease: ProgramLease, kind: string) =>
              withStore(store => store.runArtifact(lease, { runId, kind }))

            // The next Plan Run is in the same Team, so it reads what the last one kept.
            expect(yield* run(readAs(againLease, 'plan_unsettled'))).toEqual({
              artifact: {
                artifactId: expect.any(String),
                title: 'Not settled: SSO',
                text: concern,
                data: { concerns: [{ id: 'c1', concern }] }
              }
            })
            expect(yield* run(readAs(againLease, 'plan_spec'))).toEqual({})
            expect(yield* run(Effect.flip(readAs(againLease, 'transcripts')))).toMatchObject({ code: 'step_refused' })

            // Everyone in the Workspace reads the PM's Run, so it is given the code and none of the concerns.
            expect((yield* run(Effect.flip(readAs(pmLease, 'plan_unsettled')))).message).toBe(`Run ${runId} not found`)

            const { failure } = yield* run(withStore(store => store.runResult(pmLease, { runId })))

            expect(failure?.code).toBe('ReviewNotConverging')

            const shownTo = (person: string) =>
              run(
                Effect.gen(function* () {
                  const plans = yield* withDb(db =>
                    db
                      .select({ summary: runs.failureSummary })
                      .from(runs)
                      .where(and(eq(runs.id, runId), readableRun({ person })))
                  )

                  const artifacts = yield* withStore(store => store.lineageArtifacts(runId, { person }))

                  return { plans, artifacts: artifacts.map(({ text }) => text) }
                })
              )

            expect(yield* shownTo('user-2')).toEqual({ plans: [], artifacts: [] })
            expect(yield* shownTo('user-1')).toEqual({
              plans: [{ summary: failureSummary }],
              artifacts: [concern]
            })
          })
        )

        it.live.each(['Mission', 'Vision'] as const)(
          'hands what it kept for a private %s only to a Run that no one outside it reads',
          kind =>
            Effect.gen(function* () {
              const scopeId = `${id}-kept-${createId()}`

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    const secret = {
                      id: scopeId,
                      workspaceId,
                      name: 'Secret',
                      status: 'active' as const,
                      visibility: 'private' as const
                    }

                    if (kind === 'Mission') {
                      yield* db.insert(missions).values(secret)
                      yield* db.insert(missionMembers).values({ missionId: scopeId, userId: 'user-1' })
                    } else {
                      yield* db.insert(visions).values(secret)
                      yield* db.insert(visionMembers).values({ visionId: scopeId, userId: 'user-1' })
                    }
                  })
                )
              )

              const starter = yield* run(admit())
              const starterLease = leaseOf(yield* run(claimRun(starter.id)))

              const startInside = (step: string) =>
                Effect.gen(function* () {
                  const { runId } = yield* run(
                    withStore(store =>
                      store.startRun(starterLease, {
                        step,
                        loop: loopSlug,
                        input: { name: step },
                        ...(kind === 'Mission' ? { missionId: scopeId } : { visionId: scopeId })
                      })
                    )
                  )

                  return { runId, lease: leaseOf(yield* run(claimRun(runId))) }
                })

              const source = yield* startInside('plan')

              yield* run(
                withStore(store =>
                  store.storeArtifact(source.lease, { step: 'kept', kind: 'plan', title: 'Plan', text: 'secret plan' })
                )
              )

              const readAs = (lease: ProgramLease) =>
                withStore(store => store.runArtifact(lease, { runId: source.runId, kind: 'plan' }))

              const inside = yield* startInside('plan-again')
              const kept = { artifact: { text: 'secret plan' } }

              expect((yield* run(Effect.flip(readAs(starterLease)))).message).toBe(`Run ${source.runId} not found`)
              expect(yield* run(readAs(inside.lease))).toMatchObject(kept)

              // Everyone who may read its parent is handed what a Child Run reads.
              yield* run(
                withDb(db => db.update(runs).set({ parentRunId: starter.id }).where(eq(runs.id, inside.runId)))
              )
              expect((yield* run(Effect.flip(readAs(inside.lease)))).message).toBe(`Run ${source.runId} not found`)

              yield* run(
                withDb(db =>
                  kind === 'Mission'
                    ? db.update(missions).set({ visibility: 'workspace' }).where(eq(missions.id, scopeId))
                    : db.update(visions).set({ visibility: 'workspace' }).where(eq(visions.id, scopeId))
                )
              )
              expect(yield* run(readAs(starterLease))).toMatchObject(kept)
            })
        )
      })

      it.live('refuses a Loop that needs a capability the starting Run was not granted', () =>
        Effect.gen(function* () {
          const starter = yield* run(admit())
          const lease = leaseOf(yield* run(claimRun(starter.id)))

          const refusal = yield* run(
            Effect.flip(withStore(store => store.startRun(lease, { step: 'writes', loop: writerSlug, input: {} })))
          )

          expect(refusal instanceof ApplicationError ? refusal.code : refusal).toBe('loop_capability_missing')
          expect(
            yield* run(withDb(db => db.select({ id: runs.id }).from(runs).where(eq(runs.startedByRunId, starter.id))))
          ).toEqual([])
        })
      )

      it.live("a Run an unattended Run starts is unattended, and takes a Question's default at once", () =>
        Effect.gen(function* () {
          const starter = yield* run(admit())

          yield* run(
            withDb(db =>
              db
                .update(runs)
                .set({
                  triggerJson: {
                    event: 'schedule.fired',
                    eventId: createId(),
                    occurredAt: toIso(wallClockMillis()),
                    metadata: { requestedByUserId: 'user-1' }
                  }
                })
                .where(eq(runs.id, starter.id))
            )
          )

          const started = yield* run(startRun(leaseOf(yield* run(claimRun(starter.id))), 'unattended'))
          const startedLease = leaseOf(yield* run(claimRun(started.runId)))

          const question = yield* run(
            withStore(store =>
              store.putQuestion(startedLease, {
                step: 'fix',
                prompt: 'Start a fix?',
                options: ['Start a fix', 'Not now'],
                default: 'Not now',
                deferredName: 'ask/fix'
              })
            )
          )

          expect(question).toMatchObject({ status: 'answered', answer: { value: 'Not now', byDefault: true } })
        })
      )

      it.live('two Runs starting at once with the same idempotency key get the one Run', () =>
        Effect.gen(function* () {
          const [first, second] = yield* Effect.all([run(admit()), run(admit())])
          const firstLease = leaseOf(yield* run(claimRun(first.id)))
          const secondLease = leaseOf(yield* run(claimRun(second.id)))
          const key = `plan:${createId()}`

          const [a, b] = yield* Effect.all(
            [run(startRun(firstLease, 'plan', key)), run(startRun(secondLease, 'plan', key))],
            {
              concurrency: 2
            }
          )

          expect(b.runId).toBe(a.runId)
        })
      )

      it.live.each(['a key', 'its Step alone'])(
        "returns a Task's unsettled Run to a start found by %s that a later claim sends again, and refuses another start",
        foundBy =>
          Effect.gen(function* () {
            const taskId = yield* run(seededTask(`${id}-team`, 'RSN', foundBy === 'a key' ? 14711 : 14712))
            const pm = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(pm.id)))
            const key = foundBy === 'a key' ? { idempotencyKey: `pm-answer:${createId()}` } : undefined

            const start = (from: ProgramLease, step: string, keyed = key) =>
              withStore(store =>
                store.startRun(from, { step, loop: loopSlug, input: { name: 'Ada' }, taskId, ...keyed })
              )

            const started = yield* run(start(lease, 'conductor_answer'))

            // The program ends before it journals the start, and its Work Unit is claimed again.
            yield* run(
              withDb(db =>
                db
                  .update(workUnits)
                  .set({ leaseExpiresAt: toDate(wallClockMillis() - 1_000) })
                  .where(and(eq(workUnits.runId, pm.id), eq(workUnits.kind, 'orchestration')))
              )
            )

            const again = leaseOf(yield* run(claimRun(pm.id)))

            expect(again.leaseId).not.toBe(lease.leaseId)
            expect(yield* run(start(again, 'conductor_answer'))).toEqual(started)

            const refused = yield* run(
              Effect.flip(start(again, 'conductor_other', { idempotencyKey: `pm-failed:${createId()}` }))
            )

            expect(refused).toMatchObject({ code: 'task_run_unsettled' })
            expect(refused.message).toContain(started.runId)
          })
      )

      it.live(
        'records run.settled with no Output for a started Run that expires, and a replayed start starts nothing',
        () =>
          Effect.gen(function* () {
            const starter = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(starter.id)))
            const cursor = yield* run(settledCursor(lease))
            const started = yield* run(startRun(lease, 'expires'))

            expect(yield* run(startRun(lease, 'expires'))).toEqual(started)

            const expire = Effect.flatMap(KitmanDb, db =>
              db.transaction(tx =>
                Effect.gen(function* () {
                  const [expired] = yield* tx
                    .update(runs)
                    .set({ status: 'expired', completedAt: toDate(wallClockMillis()) })
                    .where(eq(runs.id, started.runId))
                    .returning()

                  if (expired === undefined) return yield* Effect.die('no expired Run')
                  yield* runSettledEventIn(tx, expired)
                })
              )
            )

            yield* run(expire)

            expect(
              (yield* run(settledAfter(lease, cursor, { startedByRunId: starter.id }))).events.map(event => event.data)
            ).toEqual([{ runId: started.runId, startedByRunId: starter.id, loop: loopSlug, status: 'expired' }])
            expect(yield* run(startRun(lease, 'expires'))).toEqual({ ...started, status: 'expired' })

            const startedRows = yield* run(
              withDb(db =>
                db
                  .select({ id: runs.id, parentRunId: runs.parentRunId })
                  .from(runs)
                  .where(eq(runs.startedByRunId, starter.id))
              )
            )

            expect(startedRows).toEqual([{ id: started.runId, parentRunId: null }])
          })
      )
    })

    describe('Child Runs a Run starts without awaiting them', () => {
      const settledAfter = (lease: ProgramLease, after: number, parentRunId: string) =>
        readAfter(lease, after, { types: [runSettledEvent], correlate: { parentRunId } })

      /** A reader Run's lease, and the cursor past every `run.settled` recorded so far. */
      const readerAt = Effect.gen(function* () {
        const reader = yield* admit()
        const lease = leaseOf(yield* claimRun(reader.id))
        let batch = yield* readAfter(lease, 0, { types: [runSettledEvent] })

        while (batch.more === true) batch = yield* readAfter(lease, batch.cursor, { types: [runSettledEvent] })

        return { lease, cursor: batch.cursor }
      })

      const startChild = (lease: ProgramLease, step: string) =>
        withStore(store =>
          store.admitChild(lease, { step, loop: loopSlug, input: { name: step }, deferredName: `start_child/${step}` })
        )

      const finishChild = (runId: string, outcome: ProgramOutcome) =>
        Effect.gen(function* () {
          const child = leaseOf(yield* claimRun(runId))

          yield* withStore(store => store.finish(child, outcome))
        })

      it.live('records run.settled with parentRunId as a started child completes, which nextEvents reads by it', () =>
        Effect.gen(function* () {
          const reader = yield* run(readerAt)
          const parent = yield* run(admit())
          const lease = leaseOf(yield* run(claimRun(parent.id)))
          const started = yield* run(startChild(lease, 'build-a'))

          expect(yield* run(startChild(lease, 'build-a'))).toEqual(started)
          expect(started.parentRunId).toBe(parent.id)

          yield* run(withStore(store => store.suspend(lease)))
          yield* run(finishChild(started.runId, { status: 'completed', output: { merged: true } }))

          const batch = yield* run(settledAfter(reader.lease, reader.cursor, parent.id))

          expect(
            batch.events.map(event => ({ type: event.type, correlation: event.correlation, data: event.data }))
          ).toEqual([
            {
              type: 'run.settled',
              correlation: { runId: started.runId, parentRunId: parent.id },
              data: {
                runId: started.runId,
                parentRunId: parent.id,
                loop: loopSlug,
                status: 'completed',
                step: 'build-a',
                output: { merged: true }
              }
            }
          ])
          expect((yield* run(withStore(store => store.journal(parent.id)))).deferreds).toEqual({})
          expect((yield* run(settledAfter(reader.lease, reader.cursor, createId()))).events).toEqual([])
        })
      )

      it.live('records one run.settled with no Output for a child that expires and one for a child that fails', () =>
        Effect.gen(function* () {
          const reader = yield* run(readerAt)
          const parent = yield* run(admit())
          const lease = leaseOf(yield* run(claimRun(parent.id)))
          const failing = yield* run(startChild(lease, 'fails'))
          const expiring = yield* run(startChild(lease, 'expires'))

          yield* run(withStore(store => store.suspend(lease)))
          yield* run(finishChild(failing.runId, { status: 'failed', failureSummary: 'The agent gave up' }))

          const expire = Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const [expired] = yield* tx
                  .update(runs)
                  .set({ status: 'expired', completedAt: toDate(wallClockMillis()) })
                  .where(eq(runs.id, expiring.runId))
                  .returning()

                if (expired === undefined) return yield* Effect.die('no expired child')
                yield* runSettledEventIn(tx, expired)
                // The same transition recorded again is the one Event.
                yield* runSettledEventIn(tx, expired)
              })
            )
          )

          yield* run(expire)

          const batch = yield* run(settledAfter(reader.lease, reader.cursor, parent.id))

          expect(batch.events.map(event => event.data)).toEqual([
            {
              runId: failing.runId,
              parentRunId: parent.id,
              loop: loopSlug,
              status: 'failed',
              step: 'fails',
              failure: { summary: 'The agent gave up', code: expect.any(String) }
            },
            { runId: expiring.runId, parentRunId: parent.id, loop: loopSlug, status: 'expired', step: 'expires' }
          ])
        })
      )

      it.live("stops one started child with its reason and leaves the other running; refuses another Run's child", () =>
        Effect.gen(function* () {
          const reader = yield* run(readerAt)
          const parent = yield* run(admit())
          const lease = leaseOf(yield* run(claimRun(parent.id)))
          const first = yield* run(startChild(lease, 'first'))
          const second = yield* run(startChild(lease, 'second'))
          const other = yield* run(admit())
          const otherLease = leaseOf(yield* run(claimRun(other.id)))
          const theirs = yield* run(startChild(otherLease, 'theirs'))

          const stopped = yield* run(
            withStore(store => store.stopChild(lease, { runId: first.runId, reason: 'Superseded by a narrower Task' }))
          )

          expect(stopped).toMatchObject({ runId: first.runId, status: 'canceled', step: 'first' })
          expect(
            yield* run(withStore(store => store.stopChild(lease, { runId: first.runId, reason: 'Again' })))
          ).toEqual(stopped)

          const refused = yield* run(
            Effect.flip(withStore(store => store.stopChild(lease, { runId: theirs.runId, reason: 'Mine now' })))
          )

          expect(refused).toMatchObject({ code: 'run_not_child' })

          const rows = yield* run(
            withDb(db =>
              db
                .select({ id: runs.id, status: runs.status, failureSummary: runs.failureSummary })
                .from(runs)
                .where(inArray(runs.id, [first.runId, second.runId, theirs.runId]))
            )
          )

          expect(Object.fromEntries(rows.map(row => [row.id, [row.status, row.failureSummary]]))).toEqual({
            [first.runId]: ['canceled', 'Superseded by a narrower Task'],
            [second.runId]: [expect.not.stringMatching(/canceled|completed|failed|expired/), null],
            [theirs.runId]: [expect.not.stringMatching(/canceled|completed|failed|expired/), null]
          })
          expect((yield* run(withStore(store => store.childRuns(lease)))).map(child => child.runId)).toEqual([
            first.runId,
            second.runId
          ])
          expect(
            (yield* run(settledAfter(reader.lease, reader.cursor, parent.id))).events.map(event => event.data.status)
          ).toEqual(['canceled'])
        })
      )

      it.live('pauses one started child, keeping its open wait, and resumes it while the other runs on', () =>
        Effect.gen(function* () {
          const parent = yield* run(admit())
          const starting = leaseOf(yield* run(claimRun(parent.id)))
          const held = yield* run(startChild(starting, 'held'))
          const free = yield* run(startChild(starting, 'free'))

          yield* run(withStore(store => store.suspend(starting)))

          // A claim suspends what it takes besides the Run it waits for, so both children are taken together.
          const leases = new Map<string, ProgramLease>()

          while (leases.size < 2) {
            const claimed = yield* run(claim(replicaA))

            if (claimed === undefined) continue

            if (claimed.runId === held.runId || claimed.runId === free.runId)
              leases.set(claimed.runId, leaseOf(claimed))
            else yield* run(withStore(store => store.suspend(leaseOf(claimed))))
          }

          const heldLease = leases.get(held.runId)
          const freeLease = leases.get(free.runId)

          if (heldLease === undefined || freeLease === undefined) return yield* Effect.die('a child was not claimed')
          const now = toDate(wallClockMillis())

          yield* run(
            withStore(store =>
              store.recordActivity(heldLease, { name: 'checkpoint', attempt: 1, exit: journalSuccess('built') })
            )
          )
          yield* run(
            withStore(store =>
              store.awaitEvent(heldLease, {
                step: 'approved',
                deferredName: 'wait_for/approved',
                event: 'change_request.closed',
                startedAt: now,
                timeoutAt: toDate(now.getTime() + 600_000)
              })
            )
          )
          yield* run(withStore(store => store.suspend(heldLease)))

          const waitsOf = withDb(db =>
            db
              .select({ deferredName: runEventWaits.deferredName, settledAt: runEventWaits.settledAt })
              .from(runEventWaits)
              .where(eq(runEventWaits.runId, held.runId))
          )

          const before = yield* run(waitsOf)

          yield* run(withDb(db => db.transaction(tx => offerResume(tx, parent.id, toDate(wallClockMillis())))))

          const lease = leaseOf(yield* run(claimRun(parent.id)))
          const paused = yield* run(withStore(store => store.pauseChild(lease, { runId: held.runId, reason: 'Hold' })))

          expect(paused).toMatchObject({ runId: held.runId, paused: true })

          // A wake offers the held child's work again, which no claim takes while it is paused.
          yield* run(withDb(db => db.transaction(tx => offerResume(tx, held.runId, toDate(wallClockMillis())))))
          const claimedWhilePaused: string[] = []

          for (let tries = 0; tries < 10; tries++) {
            const claimed = yield* run(claim(replicaA))

            if (claimed === undefined) break
            claimedWhilePaused.push(claimed.runId)
            yield* run(withStore(store => store.suspend(leaseOf(claimed))))
          }

          expect(claimedWhilePaused).not.toContain(held.runId)

          const otherParent = yield* run(admit())
          const otherLease = leaseOf(yield* run(claimRun(otherParent.id)))

          expect(
            yield* run(
              Effect.flip(withStore(store => store.pauseChild(otherLease, { runId: held.runId, reason: 'Mine' })))
            )
          ).toMatchObject({ code: 'run_not_child' })

          yield* run(withStore(store => store.finish(freeLease, { status: 'completed', output: {} })))

          const resumed = yield* run(
            withStore(store => store.resumeChild(lease, { runId: held.runId, reason: 'Decided' }))
          )

          expect(resumed).toMatchObject({ runId: held.runId, paused: false })

          const continued = leaseOf(yield* run(claimRun(held.runId)))

          yield* run(
            withStore(store =>
              store.recordActivity(continued, { name: 'after-resume', attempt: 1, exit: journalSuccess('went on') })
            )
          )

          expect((yield* run(withStore(store => store.journal(held.runId)))).activities).toEqual({
            'checkpoint/1': journalSuccess('built'),
            'after-resume/1': journalSuccess('went on')
          })
          expect(before).toEqual([{ deferredName: 'wait_for/approved', settledAt: null }])
          expect(yield* run(waitsOf)).toEqual(before)
          expect(
            Object.fromEntries(
              (yield* run(withStore(store => store.childRuns(lease)))).map(child => [child.runId, child.status])
            )
          ).toMatchObject({ [free.runId]: 'completed' })
        })
      )

      it.live("lists a Run's Child Runs with their status through runs.children", () =>
        Effect.gen(function* () {
          const parent = yield* run(admit())
          const lease = leaseOf(yield* run(claimRun(parent.id)))
          const first = yield* run(startChild(lease, 'listed-a'))
          const second = yield* run(startChild(lease, 'listed-b'))

          yield* run(withStore(store => store.stopChild(lease, { runId: first.runId, reason: 'Superseded' })))

          expect(yield* run(withOperations(operations => operations.children(parent.id)))).toEqual([
            { runId: first.runId, loop: loopSlug, step: 'listed-a', status: 'canceled', paused: false },
            { runId: second.runId, loop: loopSlug, step: 'listed-b', status: 'running', paused: false }
          ])
        })
      )

      it.live('refuses to resume a started child a person paused', () =>
        Effect.gen(function* () {
          const parent = yield* run(admit())
          const lease = leaseOf(yield* run(claimRun(parent.id)))
          const child = yield* run(startChild(lease, 'held-by-person'))

          yield* run(
            Effect.flatMap(KitmanDb, db =>
              db.transaction(tx => pauseIn(tx, child.runId, { actorType: 'human', actorId: 'user-1' }))
            )
          )

          expect(
            yield* run(
              Effect.flip(
                withStore(store => store.resumeChild(lease, { runId: child.runId, reason: 'Mine to decide' }))
              )
            )
          ).toMatchObject({ code: 'run_paused_by_another' })
          expect(yield* run(withStore(store => store.childRuns(lease)))).toEqual([
            expect.objectContaining({ runId: child.runId, paused: true })
          ])
        })
      )
    })

    describe('Events a PM drives on', () => {
      const missionOf = (name: string, more?: { readonly visibility?: 'private'; readonly visionId?: string }) =>
        Effect.gen(function* () {
          const missionId = `${id}-mission-${name}-${createId()}`

          yield* withDb(db =>
            db.insert(missions).values({ id: missionId, workspaceId, name, status: 'active', ...more })
          )

          return missionId
        })

      let pmTaskNumber = 87_000

      const taskOf = (missionId: string | undefined, taskTeamId = `${id}-team`, key = 'GRT') =>
        Effect.gen(function* () {
          const taskId = yield* seededTask(taskTeamId, key, (pmTaskNumber += 1))

          if (missionId !== undefined)
            yield* withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId)))

          return taskId
        })

      const privateTeam = (key: string) =>
        Effect.gen(function* () {
          const privateId = `${id}-pm-${key}-${createId()}`

          yield* withDb(db =>
            Effect.gen(function* () {
              yield* seedTeam(db, { workspaceId, teamId: privateId, key })
              yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateId))
            })
          )

          return privateId
        })

      type EndedRun = {
        readonly loopId?: string
        readonly status?: 'completed' | 'failed' | 'canceled' | 'running'
        readonly input?: JsonObject
        readonly output?: JsonObject
        readonly trigger?: { readonly event: string; readonly eventId: string }
        readonly parentRunId?: string
      }

      /** A Release Run, or another Loop's, as it stands when it ends. */
      const releaseRun = (ended: EndedRun = {}) =>
        Effect.gen(function* () {
          const runId = `${id}-release-${createId()}`
          const now = toDate(wallClockMillis())
          const loopId = ended.loopId ?? 'release'
          const status = ended.status ?? 'completed'

          const [row] = yield* withDb(db =>
            db
              .insert(runs)
              .values({
                id: runId,
                workspaceId,
                teamId,
                loopId,
                resourceVersion: 1,
                claimable: false,
                resumeRequested: false,
                createdAt: now,
                updatedAt: now,
                role: loopId === 'release' ? 'release' : null,
                status,
                triggerJson: {
                  event: ended.trigger?.event ?? 'manual',
                  eventId: ended.trigger?.eventId ?? `${runId}-start`,
                  occurredAt: now.toISOString(),
                  metadata: {}
                },
                stateJson: { stepStates: [], resultMetadata: {} },
                inputJson: ended.input ?? {},
                outputJson: ended.output ?? null,
                parentRunId: ended.parentRunId ?? null,
                completedAt: status === 'running' ? null : now
              })
              .returning()
          )

          if (row === undefined) return yield* Effect.die('no Run')

          return row
        })

      const finished = (row: typeof runs.$inferSelect) =>
        Effect.flatMap(KitmanDb, db => db.transaction(tx => releaseFinishedIn(tx, row)))

      const recordedOf = (eventType: string, runId: string) =>
        withDb(db =>
          db
            .select({ data: events.payloadJson, correlation: events.correlationJson })
            .from(events)
            .where(
              and(
                eq(events.workspaceId, workspaceId),
                eq(events.eventType, eventType),
                sql`${events.correlationJson} ->> 'runId' = ${runId}`
              )
            )
        ).pipe(
          Effect.map(rows =>
            rows
              .map(row => ({ data: asJsonObject(row.data), correlation: asJsonObject(row.correlation) }))
              .toSorted((a, b) => JSON.stringify(a.data.missionId).localeCompare(JSON.stringify(b.data.missionId)))
          )
        )

      const asJsonObject = (value: JsonValue | null): JsonObject => (RuntimeType.isJsonObject(value) ? value : {})

      const readTypes = (lease: ProgramLease, after: number, types: readonly string[], more?: Partial<EventRead>) =>
        readAfter(lease, after, { types, ...more })

      const visionOf = (name: string, visibility: 'workspace' | 'private' = 'workspace') =>
        Effect.gen(function* () {
          const visionId = `${id}-vision-${name}-${createId()}`

          yield* withDb(db =>
            db.insert(visions).values({ id: visionId, workspaceId, name, status: 'active', visibility })
          )

          return visionId
        })

      /** A Mission change as Kitman records it. */
      const missionChange = (eventType: string, missionId: string, correlation: JsonObject, data: JsonObject) =>
        pmEvent({
          eventType,
          workspaceId,
          producer: 'task_management',
          subject: { kind: 'mission', id: missionId },
          version: 1,
          at: toDate(wallClockMillis()),
          id: `${missionId}-${eventType}-${createId()}`,
          scope: `${missionId}-${eventType}`,
          occurrence: createId(),
          correlation,
          data
        })

      it.live(
        'leaves out the private Mission and Visions a reader may not see, and answers no read narrowed by one',
        () =>
          Effect.gen(function* () {
            const admitted = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(admitted.id)))
            const open = yield* run(visionOf('Open'))
            const hidden = yield* run(visionOf('Hidden', 'private'))
            const secret = yield* run(missionOf('Secret', { visibility: 'private', visionId: open }))
            const shown = yield* run(missionOf('Shown', { visionId: hidden }))
            const taskId = yield* run(taskOf(secret))
            const cursor = yield* run(latest(lease))
            const moved = stateChanged(taskId, `${id}-team`, 1)

            yield* run(record({ ...moved, correlation: { ...moved.correlation, missionId: secret, visionId: open } }))
            yield* run(
              record(
                missionChange(
                  'mission.status_changed',
                  shown,
                  { missionId: shown, visionId: hidden },
                  { missionId: shown, visionId: hidden, from: 'planned', to: 'active' }
                )
              )
            )
            yield* run(
              record(
                missionChange(
                  'mission.vision_changed',
                  shown,
                  { missionId: shown, visionId: [hidden, open] },
                  { missionId: shown, from: hidden, to: open }
                )
              )
            )

            const byVision = yield* run(
              readTypes(lease, cursor, ['task.state_changed'], { correlate: { visionId: open } })
            )

            expect(byVision.events.map(event => [event.data.taskId, event.correlation])).toEqual([
              [taskId, { taskId, visionId: open }]
            ])
            expect(
              (yield* run(readTypes(lease, cursor, ['task.state_changed'], { correlate: { missionId: secret } })))
                .events
            ).toEqual([])

            const changes = yield* run(
              readTypes(lease, cursor, ['mission.status_changed', 'mission.vision_changed'], {
                correlate: { missionId: shown }
              })
            )

            expect(changes.events.map(event => [event.type, event.data, event.correlation])).toEqual([
              ['mission.status_changed', { missionId: shown, from: 'planned', to: 'active' }, { missionId: shown }],
              ['mission.vision_changed', { missionId: shown, to: open }, { missionId: shown, visionId: [open] }]
            ])
            expect(
              (yield* run(
                readTypes(lease, cursor, ['mission.status_changed', 'mission.vision_changed'], {
                  correlate: { visionId: hidden }
                })
              )).events
            ).toEqual([])
          })
      )

      it.live(
        "keeps from a public Team's When Clauses and waits a private Mission's Events and a release.finished naming a private Team's Task",
        () =>
          Effect.gen(function* () {
            const hiddenTeam = yield* run(privateTeam('PMS'))
            const secret = yield* run(missionOf('Kept', { visibility: 'private' }))
            const open = yield* run(missionOf('Seen'))
            const readable = yield* run(taskOf(open))
            const hidden = yield* run(taskOf(open, hiddenTeam, 'PMS'))

            const seenIn = (eventType: string, data: JsonObject, subject: { kind: string; id: string }) =>
              run(
                Effect.flatMap(KitmanDb, db =>
                  db.transaction(tx =>
                    eventSeenIn(tx, { workspaceId, eventType, subject, payload: { data }, correlation: data }, teamId)
                  )
                )
              )

            for (const eventType of [
              'mission.status_changed',
              'mission.lead_changed',
              'mission.target_date_changed',
              'mission.vision_changed',
              'milestone.closed',
              'release.finished',
              'mission.deploy_finished'
            ]) {
              expect([
                eventType,
                yield* seenIn(eventType, { missionId: secret }, { kind: 'mission', id: secret })
              ]).toEqual([eventType, false])
              expect([eventType, yield* seenIn(eventType, { missionId: open }, { kind: 'mission', id: open })]).toEqual(
                [eventType, true]
              )
            }

            const mission = { kind: 'mission', id: open }

            expect(yield* seenIn('release.finished', { missionId: open, taskIds: [readable, hidden] }, mission)).toBe(
              false
            )
            expect(yield* seenIn('release.finished', { missionId: open, taskIds: [readable] }, mission)).toBe(true)
            expect(
              yield* seenIn(
                'deploy.finished',
                { deployId: 'deploy-1', tag: 'v1.0.0' },
                { kind: 'deploy', id: 'deploy-1' }
              )
            ).toBe(true)
          })
      )

      it.live('reads a Task closing correlated by its Mission, and not one closing in another Mission', () =>
        Effect.gen(function* () {
          const admitted = yield* run(admit())
          const lease = leaseOf(yield* run(claimRun(admitted.id)))
          const mine = yield* run(missionOf('Mine'))
          const theirs = yield* run(missionOf('Theirs'))
          const inMine = yield* run(taskOf(mine))
          const inTheirs = yield* run(taskOf(theirs))
          const cursor = yield* run(latest(lease))

          for (const [taskId, missionId] of [
            [inTheirs, theirs],
            [inMine, mine]
          ] as const) {
            const moved = stateChanged(taskId, `${id}-team`, 1)

            yield* run(record({ ...moved, correlation: { ...moved.correlation, missionId } }))
          }

          const batch = yield* run(readAfter(lease, cursor, { correlate: { missionId: mine } }))

          expect(batch.events.map(event => [event.data.taskId, event.correlation.missionId])).toEqual([[inMine, mine]])
        })
      )

      it.live(
        'records one release.finished per Mission a Release shipped, each with its own Tasks, and a reader outside the private Mission reads only the public one',
        () =>
          Effect.gen(function* () {
            const admitted = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(admitted.id)))
            const hidden = yield* run(missionOf('Hidden', { visibility: 'private' }))
            const open = yield* run(missionOf('Open'))
            const hiddenTask = yield* run(taskOf(hidden))
            const openTask = yield* run(taskOf(open))
            const cursor = yield* run(latest(lease))

            const release = yield* run(
              releaseRun({
                output: {
                  status: 'deployed',
                  reason: 'Shipped',
                  tag: 'v1.2.0',
                  changeRequests: [
                    {
                      id: 'cr-1',
                      number: '1',
                      title: 'One',
                      url: 'u',
                      mergedAt: 'm',
                      tasks: [{ id: hiddenTask, key: 'GRT-1', title: 'h' }]
                    },
                    {
                      id: 'cr-2',
                      number: '2',
                      title: 'Two',
                      url: 'u',
                      mergedAt: 'm',
                      tasks: [{ id: openTask, key: 'GRT-2', title: 'o' }]
                    }
                  ]
                }
              })
            )

            yield* run(finished(release))

            const recorded = yield* run(recordedOf('release.finished', release.id))

            expect(recorded.map(event => [event.data.missionId, event.data.taskIds, event.data.outcome])).toEqual(
              [
                [hidden, [hiddenTask], 'published'],
                [open, [openTask], 'published']
              ].toSorted((a, b) => String(a[0]).localeCompare(String(b[0])))
            )

            const read = yield* run(readTypes(lease, cursor, ['release.finished']))

            expect(read.events.map(event => [event.data.missionId, event.data.taskIds, event.data.tag])).toEqual([
              [open, [openTask], 'v1.2.0']
            ])
            expect(
              (yield* run(readTypes(lease, cursor, ['release.finished'], { correlate: { missionId: hidden } }))).events
            ).toEqual([])
          })
      )

      it.live(
        "shows a public Mission's release.finished with only the Tasks the reader's Team may see, and no Task Event of the private Team",
        () =>
          Effect.gen(function* () {
            const admitted = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(admitted.id)))
            const hiddenTeam = yield* run(privateTeam('PMH'))
            const mission = yield* run(missionOf('Mixed'))
            const readable = yield* run(taskOf(mission))
            const hidden = yield* run(taskOf(mission, hiddenTeam, 'PMH'))
            const cursor = yield* run(latest(lease))

            const release = yield* run(
              releaseRun({
                input: {
                  releaseScope: {
                    kind: 'mission',
                    missionId: mission,
                    tasks: [
                      { id: readable, key: 'GRT-1', title: 'r' },
                      { id: hidden, key: 'PMH-1', title: 'h' }
                    ]
                  }
                },
                output: { status: 'published', reason: 'Published', tag: 'v2.0.0' }
              })
            )

            yield* run(finished(release))

            const moved = stateChanged(hidden, hiddenTeam, 1)

            yield* run(record({ ...moved, correlation: { ...moved.correlation, missionId: mission } }))

            const read = yield* run(
              readTypes(lease, cursor, ['release.finished', 'task.state_changed'], {
                correlate: { missionId: mission }
              })
            )

            expect(read.events.map(event => event.type)).toEqual(['release.finished'])
            expect(read.events[0]?.data).toEqual({
              missionId: mission,
              runId: release.id,
              outcome: 'published',
              status: 'published',
              tag: 'v2.0.0',
              taskIds: [readable],
              deploys: []
            })
          })
      )

      it.live('attributes a failed Release whose scope was never known to the Mission its release.due named', () =>
        Effect.gen(function* () {
          const mission = yield* run(missionOf('Due'))
          const dueId = `${id}-due-${createId()}`
          const due = stateChanged(`${id}-none`, `${id}-team`, 1)

          yield* run(
            record({
              ...due,
              id: dueId,
              eventType: 'release.due',
              correlation: {},
              payload: {
                ...due.payload,
                data: { missionId: mission },
                digest: canonicalSha256({ missionId: mission })
              },
              deduplication: { ...due.deduplication, scope: dueId }
            })
          )

          const release = yield* run(
            releaseRun({ status: 'failed', trigger: { event: 'release.due', eventId: dueId } })
          )

          yield* run(finished(release))

          expect(
            (yield* run(recordedOf('release.finished', release.id))).map(event => [
              event.data.missionId,
              event.data.outcome
            ])
          ).toEqual([[mission, 'failed']])
        })
      )

      it.live("attributes a merge-triggered Release that failed to its triggering ChangeRequest's Task's Mission", () =>
        Effect.gen(function* () {
          const mission = yield* run(missionOf('Merged'))
          const taskId = yield* run(taskOf(mission))
          const changeRequestId = `${id}-cr-${createId()}`
          const now = toDate(wallClockMillis())

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                yield* db.insert(changeRequests).values({
                  id: changeRequestId,
                  workspaceId,
                  teamId,
                  repoBindingId: `${id}-repo`,
                  provider: 'gitlab',
                  host: 'gitlab.com',
                  owner: repositoryOwner,
                  repositoryName: 'platform',
                  providerRepositoryId: `${repositoryOwner}/platform`,
                  url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/1`,
                  externalId: changeRequestId,
                  title: 'Merged',
                  sourceBranch: 'merged',
                  targetBranch: 'master',
                  status: 'merged',
                  lastObservedAt: now,
                  createdByActorType: 'agent',
                  createdByActorId: 'run:build',
                  createdAt: now,
                  updatedAt: now
                })
                yield* db.insert(changeRequestTasks).values({
                  changeRequestId,
                  taskId,
                  workspaceId,
                  linkedByActorType: 'agent',
                  linkedByActorId: 'run:build'
                })
              })
            )
          )

          const mergedId = `${id}-merged-${createId()}`
          const merged = stateChanged(taskId, `${id}-team`, 1)

          yield* run(
            record({
              ...merged,
              id: mergedId,
              eventType: 'change_request.merged',
              correlation: { changeRequestId },
              deduplication: { ...merged.deduplication, scope: mergedId }
            })
          )

          const release = yield* run(
            releaseRun({ status: 'failed', trigger: { event: 'change_request.merged', eventId: mergedId } })
          )

          yield* run(finished(release))

          expect(
            (yield* run(recordedOf('release.finished', release.id))).map(event => [
              event.data.missionId,
              event.data.taskIds
            ])
          ).toEqual([[mission, [taskId]]])
        })
      )

      it.live(
        'attributes a manual Mission Release, each nested scope of a Release Set, and records gate_failed as failed',
        () =>
          Effect.gen(function* () {
            const manual = yield* run(missionOf('Manual'))
            const first = yield* run(missionOf('First'))
            const second = yield* run(missionOf('Second'))

            const byHand = yield* run(
              releaseRun({
                input: { releaseScope: { kind: 'mission', missionId: manual, tasks: [] } },
                output: { status: 'gate_failed', reason: 'The checks failed', revision: 'abc' }
              })
            )

            yield* run(finished(byHand))

            expect(
              (yield* run(recordedOf('release.finished', byHand.id))).map(event => [
                event.data.missionId,
                event.data.outcome,
                event.data.failure,
                event.data.tag
              ])
            ).toEqual([[manual, 'failed', 'gate_failed', undefined]])

            const empty = yield* run(
              releaseRun({
                input: { releaseScope: { kind: 'mission', missionId: manual, tasks: [] } },
                output: { status: 'nothing_to_release', reason: 'Nothing merged since v1.0.0' }
              })
            )

            yield* run(finished(empty))

            expect(
              (yield* run(recordedOf('release.finished', empty.id))).map(event => [
                event.data.outcome,
                event.data.failure
              ])
            ).toEqual([['not_released', undefined]])

            const set = yield* run(
              releaseRun({
                loopId: 'release-set',
                input: {
                  repositories: [
                    { repoBindingId: 'repo-a', releaseScope: { kind: 'mission', missionId: first, tasks: [] } },
                    { repoBindingId: 'repo-b', releaseScope: { kind: 'milestone', missionId: second, tasks: [] } }
                  ]
                },
                output: { status: 'not_released', reason: 'Nothing tagged', repositories: [] }
              })
            )

            yield* run(finished(set))

            expect(
              (yield* run(recordedOf('release.finished', set.id))).map(event => [
                event.data.missionId,
                event.data.outcome
              ])
            ).toEqual(
              [
                [first, 'failed'],
                [second, 'failed']
              ].toSorted((a, b) => String(a[0]).localeCompare(String(b[0])))
            )
          })
      )

      it.live(
        'records mission.deploy_finished for the Mission of the Release that started a pending Deploy as it settles',
        () =>
          Effect.gen(function* () {
            const mission = yield* run(missionOf('Deployed'))

            const release = yield* run(
              releaseRun({
                status: 'running',
                input: { releaseScope: { kind: 'mission', missionId: mission, tasks: [] } }
              })
            )

            const pending = yield* run(
              releaseRun({ loopId: 'deploy', status: 'running', input: { target: 'staging' }, parentRunId: release.id })
            )

            const [failed] = yield* run(
              withDb(db =>
                db
                  .update(runs)
                  .set({ status: 'failed', completedAt: toDate(wallClockMillis()) })
                  .where(eq(runs.id, release.id))
                  .returning()
              )
            )

            if (failed === undefined) return yield* Effect.die('no Release Run')

            const ended = yield* run(finished(failed).pipe(Effect.andThen(recordedOf('release.finished', release.id))))

            expect(ended.map(event => event.data.deploys)).toEqual([
              [{ runId: pending.id, deployIds: [], status: 'pending' }]
            ])

            const [settled] = yield* run(
              withDb(db =>
                db
                  .update(runs)
                  .set({
                    status: 'completed',
                    outputJson: { status: 'deployed' },
                    completedAt: toDate(wallClockMillis())
                  })
                  .where(eq(runs.id, pending.id))
                  .returning()
              )
            )

            if (settled === undefined) return yield* Effect.die('no Deploy Run')

            yield* run(Effect.flatMap(KitmanDb, db => db.transaction(tx => deployFinishedIn(tx, settled))))

            expect((yield* run(recordedOf('mission.deploy_finished', release.id))).map(event => event.data)).toEqual([
              {
                missionId: mission,
                runId: release.id,
                deployRunId: pending.id,
                deployIds: [],
                environment: 'staging',
                status: 'succeeded'
              }
            ])
          })
      )

      describe("A Vision's PM shaping it", () => {
        const pmOfVision = (visionId: string) =>
          Effect.gen(function* () {
            const pm = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(pm.id)))

            yield* run(withDb(db => db.update(visions).set({ pmRunId: pm.id }).where(eq(visions.id, visionId))))

            return { runId: pm.id, lease }
          })

        const memberOf = (role: 'member' | 'admin') =>
          Effect.gen(function* () {
            const userId = `${id}-shaper-${role}-${createId()}`

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* db.insert(users).values({ id: userId, name: role, email: `${userId}@example.com` })
                  yield* db.insert(members).values({
                    id: `${userId}-member`,
                    organizationId: workspaceId,
                    userId,
                    role,
                    createdAt: toDate(wallClockMillis())
                  })
                })
              )
            )

            return userId
          })

        const askForProposals = (visionId: string, personId: string) =>
          withStore(store => store.requestProposals({ workspaceId, visionId, personId }))

        it.live(
          'wakes a Vision PM waiting in nextEvents on the ask to shape and no other Event, and refuses a member who is neither owner nor admin',
          () =>
            Effect.gen(function* () {
              const visionId = yield* run(visionOf('Ask to shape'))
              const stranger = yield* memberOf('member')
              const admin = yield* memberOf('admin')

              yield* run(withDb(db => db.update(visions).set({ ownerId: 'user-1' }).where(eq(visions.id, visionId))))

              const { runId, lease } = yield* pmOfVision(visionId)
              const cursor = yield* run(latest(lease))
              const until = toDate(wallClockMillis() + 600_000)

              expect(
                yield* run(
                  readTypes(lease, cursor, ['vision.shape_requested', 'vision.status_changed'], {
                    correlate: { visionId },
                    wait: { deferredName: 'next_events/events', until }
                  })
                )
              ).toEqual({ events: [], cursor, waiting: true })

              const refused = yield* run(Effect.flip(askForProposals(visionId, stranger)))

              expect(refused).toBeInstanceOf(PmNotAllowed)
              expect((yield* run(withStore(store => store.journal(runId)))).deferreds).toEqual({})

              yield* run(askForProposals(visionId, 'user-1'))

              expect((yield* run(withStore(store => store.journal(runId)))).deferreds).toEqual({
                'next_events/events': journalSuccess({ type: nextEventsWait, payload: {} })
              })

              yield* run(askForProposals(visionId, admin))

              const read = yield* run(
                readTypes(lease, cursor, ['vision.shape_requested', 'vision.status_changed'], {
                  correlate: { visionId }
                })
              )

              expect(read.events.map(event => [event.type, event.data])).toEqual([
                ['vision.shape_requested', { visionId, requestedBy: 'user-1' }],
                ['vision.shape_requested', { visionId, requestedBy: admin }]
              ])
            })
        )

        const mission = (name: string, measureId: string, rank = 1) => ({
          name,
          promise: `${name} holds.`,
          scope: { in: [name], out: [] },
          rationale: `Serves Build finish rate (${name}).`,
          measureIds: [measureId],
          rank,
          teamId
        })

        const measureOf = (visionId: string) =>
          Effect.gen(function* () {
            const measureId = `${visionId}-measure`

            yield* run(
              withDb(db =>
                db.insert(visionMeasures).values({
                  id: measureId,
                  visionId,
                  name: 'Build finish rate',
                  unit: '%',
                  direction: 'up',
                  target: 95,
                  source: 'recorded'
                })
              )
            )

            return measureId
          })

        /** A mission Proposal a person filed for the Vision. */
        const personsProposal = (visionId: string, measureId: string) =>
          Effect.gen(function* () {
            const proposalId = `${visionId}-persons-${createId()}`

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* db.insert(proposals).values({
                    id: proposalId,
                    workspaceId,
                    teamId,
                    targetType: 'mission',
                    targetId: visionId,
                    title: 'Theirs',
                    summary: 'Theirs holds.',
                    riskLevel: 'low',
                    approvalPolicyJson: {
                      mode: 'require_workspace_owner_or_admin',
                      autonomousAgentApprovalAllowed: false,
                      deniedViolationCodes: []
                    },
                    proposedByActorType: 'human',
                    proposedByActorId: 'user-1'
                  })
                  yield* db.insert(proposalRevisions).values({
                    id: `${proposalId}-1`,
                    proposalId,
                    revisionNumber: 1,
                    payloadJson: { mission: mission('Theirs', measureId) },
                    renderedDiffJson: { format: 'summary', title: 'Theirs', summary: 'Theirs', sections: [], refs: [] },
                    riskSummaryJson: { level: 'low', summary: 'Low', reasons: [] },
                    createdByActorType: 'human',
                    createdByActorId: 'user-1'
                  })
                })
              )
            )

            return proposalId
          })

        const proposalRow = (proposalId: string) =>
          withDb(db =>
            Effect.map(
              db
                .select({
                  status: proposals.status,
                  pmVisionId: proposals.pmVisionId,
                  actor: proposals.proposedByActorId
                })
                .from(proposals)
                .where(eq(proposals.id, proposalId)),
              ([row]) => row
            )
          )

        it.live(
          'grounds a shape in the description, when the Vision became active and why a measure has no value, counting its record rather than holding it',
          () =>
            Effect.gen(function* () {
              const visionId = yield* run(visionOf('Grounded'))
              const measureId = yield* measureOf(visionId)
              const activeSince = toDate(Date.UTC(2026, 11, 1))
              const missionId = `${visionId}-mission`
              const taskId = `${visionId}-task`
              const secretTeamId = `${visionId}-secret`
              const many = 2_000
              const pm = yield* pmOfVision(visionId)

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* db
                      .update(visions)
                      .set({ description: `${'d'.repeat(7_999)}😀 and more`, lastActivatedAt: activeSince })
                      .where(eq(visions.id, visionId))
                    yield* db
                      .insert(missions)
                      .values({ id: missionId, workspaceId, name: 'Held', status: 'active', visionId })
                    yield* db.insert(teams).values({
                      id: secretTeamId,
                      organizationId: workspaceId,
                      name: 'Secret',
                      visibility: 'private',
                      createdAt: activeSince
                    })
                    yield* seedTask(db, { id: taskId, workspaceId, teamId, key: 'GRT', number: 9_741 })
                    yield* db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))

                    const [copied] = yield* db.select().from(runs).where(eq(runs.id, pm.runId))

                    if (copied === undefined) return yield* Effect.die('no Run to copy')

                    const buildRow = (index: number) => ({
                      id: `${visionId}-build-${index}`,
                      workspaceId,
                      teamId: index === 0 ? secretTeamId : teamId,
                      taskId,
                      loopId: 'build',
                      claimable: false,
                      resourceVersion: 1,
                      status: 'failed' as const,
                      triggerJson: copied.triggerJson,
                      stateJson: copied.stateJson,
                      failureSummary: 'The checks failed',
                      completedAt: activeSince
                    })

                    for (const part of [0, 1, 2, 3])
                      yield* db
                        .insert(runs)
                        .values(Array.from({ length: many / 4 }, (_, index) => buildRow((part * many) / 4 + index)))
                  })
                )
              )

              const grounds = yield* run(withStore(store => store.proposalGrounds(pm.lease, { visionId })))

              expect(grounds.vision).toMatchObject({
                description: 'd'.repeat(7_999),
                descriptionCut: true,
                activeSince: activeSince.toISOString()
              })
              expect(grounds.measures).toEqual([expect.objectContaining({ id: measureId, noValue: 'unrecorded' })])
              expect(grounds.teams.map(team => team.id)).not.toContain(secretTeamId)
              // The Build in a Team its Delivery Owner is not in is not counted.
              expect(grounds.record.runs.outcomes.failed).toBe(many - 1)
              expect(proposalPrompt(grounds, 'asked').length).toBeLessThan(60_000)
            })
        )

        it.live('refuses grounds to a PM Run whose Delivery Owner cannot see the Vision or left the Workspace', () =>
          Effect.gen(function* () {
            const visionId = yield* run(visionOf('Withheld'))
            const pm = yield* pmOfVision(visionId)
            const owner = yield* memberOf('member')
            const read = withStore(store => store.proposalGrounds(pm.lease, { visionId }))

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  const [held] = yield* db.select().from(runs).where(eq(runs.id, pm.runId))

                  if (held === undefined) return yield* Effect.die('no PM Run')

                  yield* db
                    .update(runs)
                    .set({
                      triggerJson: {
                        ...held.triggerJson,
                        metadata: { ...held.triggerJson.metadata, requestedByUserId: owner }
                      }
                    })
                    .where(eq(runs.id, pm.runId))
                })
              )
            )

            expect((yield* run(read)).vision.id).toBe(visionId)

            yield* run(withDb(db => db.update(visions).set({ visibility: 'private' }).where(eq(visions.id, visionId))))
            expect(yield* failure(read)).toBe('not_the_pm')

            yield* run(withDb(db => db.insert(visionMembers).values({ visionId, userId: owner })))
            expect((yield* run(read)).vision.id).toBe(visionId)

            yield* run(
              withDb(db => db.update(visions).set({ visibility: 'workspace' }).where(eq(visions.id, visionId)))
            )
            yield* run(withDb(db => db.delete(members).where(eq(members.userId, owner))))
            expect(yield* failure(read)).toBe('not_the_pm')
          })
        )

        it.live(
          'lets a new PM Run of the Vision revise and withdraw a Proposal its predecessor filed, and refuses one a person filed with NotYourProposal',
          () =>
            Effect.gen(function* () {
              const visionId = yield* run(visionOf('Shaped'))
              const measureId = yield* measureOf(visionId)
              const owner = yield* memberOf('member')
              const bystander = yield* memberOf('member')

              yield* run(withDb(db => db.update(visions).set({ ownerId: owner }).where(eq(visions.id, visionId))))

              const first = yield* pmOfVision(visionId)

              const filed = yield* run(
                withStore(store =>
                  store.proposeMission(first.lease, { visionId, mission: mission('Faster builds', measureId) })
                )
              )

              expect(filed).toEqual({ proposalId: expect.any(String), revision: 1, revised: false })
              expect(yield* run(proposalRow(filed.proposalId))).toEqual({
                status: 'proposed',
                pmVisionId: visionId,
                actor: `run:${first.runId}`
              })

              const second = yield* run(
                withStore(store =>
                  store.proposeMission(first.lease, { visionId, mission: mission('Faster builds', measureId, 2) })
                )
              )

              expect(second).toEqual({ proposalId: filed.proposalId, revision: 2, revised: true })

              const waiting = withDb(db =>
                db
                  .select({ recipient: notifications.recipientUserId, resolvedAt: notifications.resolvedAt })
                  .from(notifications)
                  .where(
                    and(
                      eq(notifications.subjectKind, 'proposal'),
                      eq(notifications.subjectId, filed.proposalId),
                      eq(notifications.kind, 'proposal_waiting')
                    )
                  )
              )

              const told = yield* run(waiting)

              expect(told.map(row => row.recipient)).toContain(owner)
              expect(told.map(row => row.recipient)).not.toContain(bystander)
              expect(told.every(row => row.resolvedAt === null)).toBe(true)

              // A new PM Run of the same Vision, with a new Run id.
              const next = yield* pmOfVision(visionId)

              expect(next.runId).not.toBe(first.runId)
              expect(
                yield* failure(
                  withStore(store =>
                    store.proposeMission(first.lease, { visionId, mission: mission('Stale', measureId) })
                  )
                )
              ).toBe('not_the_pm')

              expect(
                yield* run(
                  withStore(store =>
                    store.reviseMissionProposal(next.lease, {
                      visionId,
                      proposalId: filed.proposalId,
                      mission: mission('Faster builds', measureId, 3)
                    })
                  )
                )
              ).toEqual({ proposalId: filed.proposalId, revision: 3, revised: true })
              expect((yield* run(proposalRow(filed.proposalId)))?.status).toBe('in_review')

              const grounds = yield* run(withStore(store => store.proposalGrounds(next.lease, { visionId })))

              // A read alone records no shape; only recordProposalRound, once a shape finished, moves the next one's since.
              expect(grounds.since).toBeUndefined()
              expect(
                (yield* run(withStore(store => store.proposalGrounds(next.lease, { visionId })))).since
              ).toBeUndefined()
              expect(
                yield* failure(
                  withStore(store =>
                    store.recordProposalRound(next.lease, {
                      visionId,
                      at: '2999-01-01T00:00:00.000Z'
                    })
                  )
                )
              ).toBe('invalid_round')
              expect(
                yield* run(withStore(store => store.recordProposalRound(next.lease, { visionId, at: grounds.at })))
              ).toEqual({ recorded: true })
              expect((yield* run(withStore(store => store.proposalGrounds(next.lease, { visionId })))).since).toBe(
                grounds.at
              )

              const theirs = yield* personsProposal(visionId, measureId)

              expect(
                grounds.proposals.map(proposal => [proposal.proposalId, proposal.ours, proposal.mission.rank])
              ).toEqual([[filed.proposalId, true, 3]])
              expect(grounds.measures.map(measure => measure.name)).toEqual(['Build finish rate'])
              expect(grounds.teams.map(team => team.id)).toContain(teamId)

              expect(
                yield* failure(
                  withStore(store =>
                    store.reviseMissionProposal(next.lease, {
                      visionId,
                      proposalId: theirs,
                      mission: mission('Theirs', measureId)
                    })
                  )
                )
              ).toBe('NotYourProposal')
              expect(
                yield* failure(
                  withStore(store =>
                    store.withdrawMissionProposal(next.lease, { visionId, proposalId: theirs, reason: 'Not ranked' })
                  )
                )
              ).toBe('NotYourProposal')
              expect((yield* run(proposalRow(theirs)))?.status).toBe('proposed')

              // Another Vision's current PM is refused this Vision's PM Proposal with NotYourProposal.
              const elsewhere = yield* pmOfVision(yield* run(visionOf('Elsewhere')))

              expect(
                yield* failure(
                  withStore(store =>
                    store.reviseMissionProposal(elsewhere.lease, {
                      visionId,
                      proposalId: filed.proposalId,
                      mission: mission('Faster builds', measureId)
                    })
                  )
                )
              ).toBe('NotYourProposal')
              expect(
                yield* failure(
                  withStore(store =>
                    store.withdrawMissionProposal(elsewhere.lease, {
                      visionId,
                      proposalId: filed.proposalId,
                      reason: 'Not mine'
                    })
                  )
                )
              ).toBe('NotYourProposal')

              // AC 4: replyToProposal, proposalComments, and recordRunAskerWriting on a Proposal are restricted to the authoring Run.
              const ownReply = yield* run(
                withStore(store =>
                  store.replyToProposal(first.lease, {
                    proposalId: filed.proposalId,
                    words: 'It serves Build finish rate.'
                  })
                )
              )

              expect(ownReply).toEqual({ commentId: expect.any(String), proposalId: filed.proposalId })
              expect(
                yield* run(withStore(store => store.proposalComments(first.lease, { proposalId: filed.proposalId })))
              ).toEqual({
                proposalId: filed.proposalId,
                comments: [
                  {
                    id: ownReply.commentId,
                    author: 'asker',
                    words: 'It serves Build finish rate.',
                    createdAt: expect.any(String)
                  }
                ]
              })
              expect(
                yield* failure(
                  withStore(store =>
                    store.replyToProposal(next.lease, {
                      proposalId: filed.proposalId,
                      words: 'Another PM Run of the same Vision'
                    })
                  )
                )
              ).toBe('NotYourProposal')
              expect(
                yield* failure(
                  withStore(store =>
                    store.replyToProposal(elsewhere.lease, {
                      proposalId: filed.proposalId,
                      words: 'Another Vision PM Run'
                    })
                  )
                )
              ).toBe('NotYourProposal')
              expect(
                yield* failure(
                  withStore(store =>
                    store.replyToProposal(first.lease, {
                      proposalId: theirs,
                      words: 'A person authored this Proposal'
                    })
                  )
                )
              ).toBe('NotYourProposal')
              expect(
                yield* failure(withStore(store => store.proposalComments(next.lease, { proposalId: filed.proposalId })))
              ).toBe('NotYourProposal')

              const proposalWriting = (proposalId: string) =>
                withDb(db =>
                  Effect.map(
                    db
                      .select({ askerWriting: proposals.askerWriting })
                      .from(proposals)
                      .where(eq(proposals.id, proposalId)),
                    ([row]) => row?.askerWriting
                  )
                )

              // recordRunAskerWriting allows the authoring Run on its Proposal ref and refuses another Run.
              yield* run(
                withStore(store =>
                  store.recordRunAskerWriting(first.lease, { ref: 'proposal', id: filed.proposalId }, 'started')
                )
              )
              expect(yield* run(proposalWriting(filed.proposalId))).toBe(true)
              expect(
                yield* failure(
                  withStore(store =>
                    store.recordRunAskerWriting(next.lease, { ref: 'proposal', id: filed.proposalId }, 'ended')
                  )
                )
              ).toBe('not_found')
              yield* run(
                withStore(store =>
                  store.recordRunAskerWriting(first.lease, { ref: 'proposal', id: filed.proposalId }, 'ended')
                )
              )
              expect(yield* run(proposalWriting(filed.proposalId))).toBe(false)

              expect(
                yield* run(
                  withStore(store =>
                    store.withdrawMissionProposal(next.lease, {
                      visionId,
                      proposalId: filed.proposalId,
                      reason: 'No longer ranked'
                    })
                  )
                )
              ).toEqual({ proposalId: filed.proposalId, withdrawn: true })
              expect(
                yield* failure(
                  withStore(store =>
                    store.replyToProposal(first.lease, {
                      proposalId: filed.proposalId,
                      words: 'Already withdrawn'
                    })
                  )
                )
              ).toBe('proposal_not_open')
              expect((yield* run(proposalRow(filed.proposalId)))?.status).toBe('canceled')
              expect((yield* run(waiting)).every(row => row.resolvedAt !== null)).toBe(true)

              const audit = yield* run(
                withDb(db =>
                  db
                    .select({ action: auditEvents.action, metadata: auditEvents.metadataJson })
                    .from(auditEvents)
                    .where(and(eq(auditEvents.entityType, 'proposal'), eq(auditEvents.entityId, filed.proposalId)))
                    .orderBy(auditEvents.createdAt, auditEvents.id)
                )
              )

              expect(audit.map(row => row.action)).toEqual([
                'proposal_proposed',
                'proposal_amended',
                'proposal_amended',
                'proposal_commented',
                'proposal_withdrawn'
              ])
              expect(
                audit.filter(row => row.action === 'proposal_amended').map(row => row.metadata.revisionId)
              ).toEqual([expect.any(String), expect.any(String)])
            })
        )
      })

      describe('What a conversation with a PM starts from', () => {
        const grounds = (
          lease: ProgramLease,
          subject: { readonly visionId: string } | { readonly missionId: string }
        ) => withStore(store => store.pmConversationGrounds(lease, subject))

        const remember = (
          scopeType: 'vision' | 'mission',
          scopeId: string,
          content: string,
          status: string,
          kind: 'rule' | 'taste' = 'rule'
        ) =>
          withDb(db =>
            db.insert(memories).values({
              id: `${id}-memory-${createId()}`,
              workspaceId,
              scopeType,
              scopeId,
              kind,
              content,
              status,
              createdByActorType: 'human',
              createdByActorId: 'user-1'
            })
          )

        it.live(
          "reads a Vision's measures, accepted rule Memory, PM and open Proposals, and a Mission's Promise, Tasks, rule Memory and Vision, hiding a Vision its starter cannot see",
          () =>
            Effect.gen(function* () {
              const visionId = yield* run(visionOf('Conversation'))
              const measureId = `${id}-measure-${createId()}`
              const pm = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(pm.id)))
              const missionId = `${id}-talk-mission-${createId()}`
              const standaloneId = `${id}-talk-standalone-${createId()}`
              const taskId = `${id}-talk-task-${createId()}`

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* db.update(visions).set({ pmRunId: pm.id }).where(eq(visions.id, visionId))
                    yield* db.insert(visionMeasures).values({
                      id: measureId,
                      visionId,
                      name: 'Build finish rate',
                      unit: '%',
                      direction: 'up',
                      target: 95,
                      source: 'recorded'
                    })
                    yield* db.insert(missions).values([
                      {
                        id: missionId,
                        workspaceId,
                        name: 'Stable API',
                        status: 'active',
                        visionId,
                        promise: 'The API stays stable.'
                      },
                      { id: standaloneId, workspaceId, name: 'Alone', status: 'active' }
                    ])
                    yield* seedTask(db, {
                      id: taskId,
                      workspaceId,
                      teamId: `${id}-team`,
                      key: 'TLK',
                      number: 7101,
                      title: 'Pin the schema'
                    })
                    yield* db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))
                  })
                )
              )
              yield* run(remember('vision', visionId, 'Ship the PM first.', 'accepted'))
              yield* run(remember('vision', visionId, 'Not yet reviewed.', 'proposed'))
              yield* run(remember('mission', missionId, 'Keep the schema.', 'accepted'))
              yield* run(remember('vision', visionId, 'Tables over charts.', 'accepted', 'taste'))
              yield* run(remember('mission', missionId, 'Plain words over icons.', 'accepted', 'taste'))

              const vision = yield* run(grounds(lease, { visionId }))

              expect(vision._tag).toBe('Vision')
              expect(vision).toMatchObject({
                vision: { id: visionId, name: 'Conversation', status: 'active' },
                measures: [{ id: measureId, name: 'Build finish rate', target: 95, values: [] }],
                memories: [{ content: 'Ship the PM first.' }],
                pm: { state: 'running', runId: pm.id, actions: [] },
                proposals: []
              })

              const underVision = yield* run(grounds(lease, { missionId }))

              expect(underVision._tag).toBe('Mission')
              expect(underVision).toMatchObject({
                mission: { id: missionId, name: 'Stable API', promise: 'The API stays stable.' },
                vision: { id: visionId, name: 'Conversation' },
                tasks: [{ key: 'TLK-7101', title: 'Pin the schema', state: 'backlog' }],
                memories: [{ content: 'Keep the schema.' }],
                pm: { state: 'running', runId: pm.id }
              })

              const standalone = yield* run(grounds(lease, { missionId: standaloneId }))

              expect(standalone._tag).toBe('Mission')
              expect(standalone).toMatchObject({
                tasks: [],
                memories: [],
                pm: { state: 'off', actions: [] }
              })
              expect('vision' in standalone).toBe(false)

              const hiddenVisionId = yield* run(visionOf('Hidden', 'private'))
              const underHiddenId = `${id}-talk-hidden-${createId()}`

              yield* run(
                withDb(db =>
                  db.insert(missions).values({
                    id: underHiddenId,
                    workspaceId,
                    name: 'Under hidden',
                    status: 'active',
                    visionId: hiddenVisionId
                  })
                )
              )

              const underHidden = yield* run(grounds(lease, { missionId: underHiddenId }))

              expect(underHidden._tag).toBe('Mission')
              expect(underHidden).toMatchObject({ vision: { hidden: true } })
              expect(yield* failure(grounds(lease, { missionId: `${id}-no-such-mission` }))).toBe('not_found')
            })
        )
      })

      describe('Missions a PM Loop reads and drives', () => {
        const pmOf = (lease: ProgramLease) => ({
          list: (scope: MissionScope) => withStore(store => store.listMissions(lease, scope)),
          get: (missionId: string) => withStore(store => store.getMission(lease, missionId)),
          claim: (missionId: string, childRunId: string) =>
            withStore(store => store.claimMissionPm(lease, { missionId, childRunId })),
          release: (missionId: string, childRunId: string) =>
            withStore(store => store.releaseMissionPm(lease, { missionId, childRunId }))
        })

        const statusChanged = (missionId: string, visionId: string, to: string) =>
          record(
            missionChange(
              'mission.status_changed',
              missionId,
              { missionId, visionId },
              { missionId, visionId, from: 'planned', to }
            )
          )

        it.live(
          "lists a Vision's Missions its Delivery Owner may see, with a cursor nextEvents reads every later change after",
          () =>
            Effect.gen(function* () {
              const admitted = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(admitted.id)))
              const visionId = yield* run(visionOf('Listed'))
              const shown = yield* run(missionOf('Shown', { visionId }))
              const secret = yield* run(missionOf('Secret', { visibility: 'private', visionId }))
              yield* run(missionOf('Elsewhere'))

              yield* run(statusChanged(shown, visionId, 'active'))

              const snapshot = yield* run(pmOf(lease).list({ visionId }))

              yield* run(statusChanged(shown, visionId, 'paused'))

              expect(snapshot.missions).toEqual([
                { id: shown, name: 'Shown', status: 'active', visionId, gateReady: false }
              ])
              expect(snapshot.missions.map(mission => mission.id)).not.toContain(secret)
              expect(
                (yield* run(
                  readTypes(lease, snapshot.cursor, ['mission.status_changed'], { correlate: { missionId: shown } })
                )).events.map(event => event.data.to)
              ).toEqual(['paused'])
              expect((yield* run(pmOf(lease).list({ missionId: shown }))).missions.map(mission => mission.id)).toEqual([
                shown
              ])
              expect((yield* run(pmOf(lease).list({ missionId: secret }))).missions).toEqual([])
            })
        )

        it.live(
          "names a Mission's latest top-level Plan Run any PM started, also before it changed Vision, that its Delivery Owner may read",
          () =>
            Effect.gen(function* () {
              const pm = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(pm.id)))
              const visionId = yield* run(visionOf('Planned'))
              const earlierVisionId = yield* run(visionOf('Earlier'))
              const missionId = yield* run(missionOf('Planned', { visionId: earlierVisionId }))
              const hiddenTeam = yield* run(privateTeam('TPH'))
              let minute = 0

              const pmRunOf = (subject: { readonly visionId: string } | { readonly missionId: string }) =>
                Effect.gen(function* () {
                  const { id: runId } = yield* releaseRun({ loopId: 'pm', status: 'completed' })

                  yield* withDb(db =>
                    db
                      .insert(pmRuns)
                      .values({ runId, workspaceId, ...subject, startedBy: 'user-2', idempotencyKey: `${runId}-key` })
                  )

                  return runId
                })

              const visionPm = yield* run(pmRunOf({ visionId }))
              const missionPm = yield* run(pmRunOf({ missionId }))
              const earlierVisionPm = yield* run(pmRunOf({ visionId: earlierVisionId }))
              const { id: noPm } = yield* run(releaseRun({ loopId: 'dev', status: 'running' }))

              const planRun = (more: {
                readonly loopId?: string
                readonly purpose?: string
                readonly parentRunId?: string
                readonly startedByRunId?: string | null
                readonly teamId?: string
                readonly missionId?: string
              }) =>
                Effect.gen(function* () {
                  const row = yield* releaseRun({
                    loopId: more.loopId ?? 'plan',
                    status: 'running',
                    ...(more.parentRunId === undefined ? undefined : { parentRunId: more.parentRunId })
                  })

                  minute += 1

                  yield* withDb(db =>
                    db
                      .update(runs)
                      .set({
                        purpose: more.purpose ?? pmPlanPurpose,
                        startedByRunId: more.startedByRunId === undefined ? visionPm : more.startedByRunId,
                        contextJson: sql`${JSON.stringify({ mission: { id: more.missionId ?? missionId, name: 'Planned' } })}::jsonb`,
                        createdAt: toDate(Date.parse('2026-01-01T00:00:00Z') + minute * 60_000),
                        triggerJson: { ...row.triggerJson, metadata: { requestedByUserId: 'user-2' } },
                        ...(more.teamId === undefined ? undefined : { teamId: more.teamId })
                      })
                      .where(eq(runs.id, row.id))
                  )

                  return row.id
                })

              const planRunIdOf = () =>
                pmOf(lease)
                  .list({ visionId })
                  .pipe(Effect.map(({ missions }) => missions.find(mission => mission.id === missionId)?.planRunId))

              yield* run(withDb(db => db.update(missions).set({ visionId }).where(eq(missions.id, missionId))))

              expect(yield* run(planRunIdOf())).toBeUndefined()

              const beforeTheMove = yield* run(planRun({ startedByRunId: earlierVisionPm }))

              expect(yield* run(planRunIdOf())).toBe(beforeTheMove)

              const byMissionPm = yield* run(planRun({ startedByRunId: missionPm }))

              expect(yield* run(planRunIdOf())).toBe(byMissionPm)

              const latest = yield* run(planRun({}))

              yield* run(planRun({ loopId: 'dev' }))
              yield* run(planRun({ startedByRunId: noPm }))
              yield* run(planRun({ startedByRunId: null }))

              yield* run(planRun({ purpose: 'pm:other' }))
              yield* run(planRun({ parentRunId: pm.id }))
              yield* run(planRun({ teamId: hiddenTeam }))
              yield* run(planRun({ missionId: yield* run(missionOf('Other', { visionId })) }))

              expect(yield* run(planRunIdOf())).toBe(latest)
              expect((yield* run(pmOf(lease).get(missionId))).planRunId).toBe(latest)
            })
        )

        it.live("lets only the Vision's current PM Run claim a Mission, until the Child Run holding it settles", () =>
          Effect.gen(function* () {
            const pm = yield* run(admit())
            const pmLease = leaseOf(yield* run(claimRun(pm.id)))
            const visionId = yield* run(visionOf('Driven'))
            const missionId = yield* run(missionOf('Driven', { visionId }))

            yield* run(withDb(db => db.update(visions).set({ pmRunId: pm.id }).where(eq(visions.id, visionId))))

            const first = yield* run(releaseRun({ loopId: 'build', status: 'running', parentRunId: pm.id }))
            const second = yield* run(releaseRun({ loopId: 'build', status: 'running', parentRunId: pm.id }))

            expect((yield* run(pmOf(pmLease).claim(missionId, first.id)))._tag).toBe('Claimed')

            const held = yield* run(pmOf(pmLease).claim(missionId, second.id))

            expect([held._tag, 'runId' in held ? held.runId : undefined]).toEqual(['HeldBy', first.id])
            expect((yield* run(pmOf(pmLease).get(missionId))).pmChildRunId).toBe(first.id)

            yield* run(withDb(db => db.update(runs).set({ status: 'failed' }).where(eq(runs.id, first.id))))

            expect((yield* run(pmOf(pmLease).claim(missionId, second.id)))._tag).toBe('Claimed')
            expect(yield* run(pmOf(pmLease).release(missionId, first.id))).toEqual({ released: false })

            const other = yield* run(admit())
            const otherLease = leaseOf(yield* run(claimRun(other.id)))

            expect(yield* failure(pmOf(otherLease).claim(missionId, other.id))).toBe('not_the_pm')
            expect(yield* failure(pmOf(otherLease).release(missionId, second.id))).toBe('not_the_pm')
            expect(yield* run(pmOf(pmLease).release(missionId, second.id))).toEqual({ released: true })
            expect((yield* run(pmOf(pmLease).get(missionId))).pmChildRunId).toBeUndefined()

            const third = yield* run(releaseRun({ loopId: 'build', status: 'running', parentRunId: pm.id }))
            const fourth = yield* run(releaseRun({ loopId: 'build', status: 'running', parentRunId: pm.id }))

            expect((yield* run(pmOf(pmLease).claim(missionId, third.id)))._tag).toBe('Claimed')

            yield* run(withDb(db => db.update(runs).set({ status: 'expired' }).where(eq(runs.id, third.id))))

            expect((yield* run(pmOf(pmLease).claim(missionId, fourth.id)))._tag).toBe('Claimed')
          })
        )

        it.live('lets a PM Run claim a Mission only for a live Child Run of its own', () =>
          Effect.gen(function* () {
            const pm = yield* run(admit())
            const pmLease = leaseOf(yield* run(claimRun(pm.id)))
            const missionId = yield* run(missionOf('Standalone'))

            yield* run(withDb(db => db.update(missions).set({ pmRunId: pm.id }).where(eq(missions.id, missionId))))

            const stranger = yield* run(releaseRun({ loopId: 'build', status: 'running' }))
            const settled = yield* run(releaseRun({ loopId: 'build', status: 'completed', parentRunId: pm.id }))
            const child = yield* run(releaseRun({ loopId: 'build', status: 'running', parentRunId: pm.id }))

            expect(yield* failure(pmOf(pmLease).claim(missionId, stranger.id))).toBe('not_found')
            expect(yield* failure(pmOf(pmLease).claim(missionId, settled.id))).toBe('child_run_settled')
            expect((yield* run(pmOf(pmLease).claim(missionId, child.id)))._tag).toBe('Claimed')
          })
        )

        it.live("says what a Mission's lead may do to it, and that its Vision's owner may only start its gate", () =>
          Effect.gen(function* () {
            const admitted = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(admitted.id)))
            const visionId = yield* run(visionOf('Owned'))

            yield* run(withDb(db => db.update(visions).set({ ownerId: 'user-1' }).where(eq(visions.id, visionId))))

            const led = yield* run(missionOf('Led', { visionId }))
            const unled = yield* run(missionOf('Unled', { visionId }))

            yield* run(withDb(db => db.update(missions).set({ leadId: 'user-1' }).where(eq(missions.id, led))))

            expect((yield* run(pmOf(lease).get(led))).may.updateTargetDate).toBe(true)
            expect((yield* run(pmOf(lease).get(unled))).may).toEqual({
              updateTargetDate: false,
              moveGateToPickup: false
            })

            const gateTaskId = yield* run(taskOf(unled))

            yield* run(withDb(db => db.update(missions).set({ gateTaskId }).where(eq(missions.id, unled))))

            expect((yield* run(pmOf(lease).get(unled))).may).toEqual({
              updateTargetDate: false,
              moveGateToPickup: true
            })
          })
        )

        it.live(
          "reads a Mission's own branch, its done Tasks over all but canceled ones, and its release trigger",
          () =>
            Effect.gen(function* () {
              const admitted = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(admitted.id)))
              const missionId = yield* run(missionOf('Branched'))

              expect(yield* run(pmOf(lease).get(missionId))).toMatchObject({ progress: { completed: 0, total: 0 } })
              expect((yield* run(pmOf(lease).get(missionId))).targetBranch).toBeUndefined()

              const done = yield* run(taskOf(missionId))
              const canceled = yield* run(taskOf(missionId))
              yield* run(taskOf(missionId))

              yield* run(
                withDb(db =>
                  Effect.all([
                    db.update(tasks).set({ stateCategory: 'completed' }).where(eq(tasks.id, done)),
                    db.update(tasks).set({ stateCategory: 'canceled' }).where(eq(tasks.id, canceled)),
                    db
                      .update(missions)
                      .set({ targetBranch: 'integration/branched', releaseTrigger: 'manual' })
                      .where(eq(missions.id, missionId))
                  ])
                )
              )

              expect(yield* run(pmOf(lease).get(missionId))).toMatchObject({
                targetBranch: 'integration/branched',
                progress: { completed: 1, total: 2 },
                releaseTrigger: 'manual'
              })
            })
        )

        it.live(
          "reads, once a Mission's Tasks are done, the repositories they merged into its branch and what already delivers it there",
          () =>
            Effect.gen(function* () {
              const admitted = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(admitted.id)))
              const missionId = yield* run(missionOf('Landing'))
              const branch = `integration/landing-${createId()}`
              const done = yield* run(taskOf(missionId))
              const repoBindingId = `${id}-repo`

              const changeOf = (
                number: string,
                change: {
                  readonly sourceBranch: string
                  readonly targetBranch: string
                  readonly status: 'open' | 'merged'
                }
              ) =>
                withDb(db =>
                  Effect.gen(function* () {
                    const now = toDate(wallClockMillis())
                    const changeRequestId = `${id}-landing-${number}-${createId()}`

                    yield* db.insert(changeRequests).values({
                      id: changeRequestId,
                      workspaceId,
                      teamId,
                      repoBindingId,
                      provider: 'gitlab',
                      host: 'gitlab.com',
                      owner: repositoryOwner,
                      repositoryName: 'platform',
                      providerRepositoryId: '42',
                      url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/${number}`,
                      externalId: number,
                      title: `Change ${number}`,
                      ...change,
                      lastObservedAt: now,
                      createdByActorType: 'human',
                      createdByActorId: 'user-1',
                      createdAt: now,
                      updatedAt: now
                    })

                    return changeRequestId
                  })
                )

              const merged = yield* run(
                changeOf('9951', { sourceBranch: 'glo-67', targetBranch: branch, status: 'merged' })
              )

              yield* run(
                withDb(db =>
                  Effect.all([
                    db.update(missions).set({ targetBranch: branch }).where(eq(missions.id, missionId)),
                    db.insert(changeRequestTasks).values({
                      changeRequestId: merged,
                      taskId: done,
                      workspaceId,
                      linkedByActorType: 'human',
                      linkedByActorId: 'user-1',
                      createdAt: toDate(wallClockMillis()),
                      updatedAt: toDate(wallClockMillis())
                    })
                  ])
                )
              )

              expect((yield* run(pmOf(lease).get(missionId))).branchRepositories).toBeUndefined()

              yield* run(withDb(db => db.update(tasks).set({ stateCategory: 'completed' }).where(eq(tasks.id, done))))

              const repositoriesNow = Effect.map(run(pmOf(lease).get(missionId)), read => read.branchRepositories)
              const [repository] = (yield* repositoriesNow) ?? []

              expect(repository).toMatchObject({ repoBindingId })
              expect(repository).not.toHaveProperty('openDelivery')

              const land = yield* run(admit())

              yield* run(
                withDb(db =>
                  db
                    .update(runs)
                    .set({ loopId: 'land', repoBindingId, inputJson: { source: branch } })
                    .where(eq(runs.id, land.id))
                )
              )

              expect(yield* repositoriesNow).toMatchObject([{ repoBindingId, openDelivery: `Land Run ${land.id}` }])

              yield* run(
                withDb(db =>
                  db
                    .update(runs)
                    .set({ inputJson: { source: branch, hold: true } })
                    .where(eq(runs.id, land.id))
                )
              )

              const [besideHeld] = (yield* repositoriesNow) ?? []

              expect(besideHeld).not.toHaveProperty('openDelivery')

              yield* run(
                withDb(db =>
                  db
                    .update(runs)
                    .set({ inputJson: { source: branch } })
                    .where(eq(runs.id, land.id))
                )
              )

              const delivered = yield* run(
                changeOf('9953', { sourceBranch: branch, targetBranch: 'master', status: 'merged' })
              )

              yield* run(
                withDb(db =>
                  db
                    .update(changeRequests)
                    .set({ mergedAt: toDate(wallClockMillis() + 1000) })
                    .where(eq(changeRequests.id, delivered))
                )
              )

              const [afterMerge] = (yield* repositoriesNow) ?? []

              expect(afterMerge).not.toHaveProperty('openDelivery')

              // A held ChangeRequest that Land opened and no Land is working delivers nothing.
              yield* run(withDb(db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, land.id))))

              const held = yield* run(
                changeOf('9952', { sourceBranch: branch, targetBranch: 'master', status: 'open' })
              )

              const [heldOnly] = (yield* repositoriesNow) ?? []

              expect(heldOnly).not.toHaveProperty('openDelivery')
              expect(heldOnly).toMatchObject({ changeRequestId: held })

              const teamManual = (releaseTrigger: 'manual' | null) =>
                run(
                  withDb(db =>
                    db
                      .insert(teamDeliverySettings)
                      .values({ teamId, workspaceId, releaseTrigger })
                      .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { releaseTrigger } })
                  )
                )

              yield* teamManual('manual')

              const underTeam = yield* repositoriesNow.pipe(Effect.ensuring(Effect.orDie(teamManual(null))))

              expect(underTeam).toMatchObject([{ repoBindingId, releaseTrigger: 'manual' }])
            })
        )

        it.live(
          "reads the Workspace's repositories a Milestone's branch delivered the work into, under its Tasks' Team, but where the branch is the default",
          () =>
            Effect.gen(function* () {
              const admitted = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(admitted.id)))
              const missionId = yield* run(missionOf('Landing by Milestone'))
              const key = createId()
              const branch = `integration/by-milestone-${key}`
              const milestoneBranch = `${branch}-m1`
              const viaMilestone = `${id}-via-milestone-${key}`
              const undelivered = `${id}-undelivered-${key}`
              const alreadyThere = `${id}-already-there-${key}`
              const now = toDate(wallClockMillis())

              const changeOf = (
                name: string,
                change: {
                  readonly repoBindingId: string
                  readonly sourceBranch: string
                  readonly targetBranch: string
                },
                minutesLater = 0
              ) => ({
                id: `${name}-${key}`,
                workspaceId,
                teamId,
                ...change,
                provider: 'gitlab' as const,
                host: 'gitlab.com',
                owner: repositoryOwner,
                repositoryName: change.repoBindingId,
                providerRepositoryId: change.repoBindingId,
                url: `https://gitlab.com/${repositoryOwner}/${change.repoBindingId}/-/merge_requests/${name}`,
                externalId: name,
                title: name,
                status: 'merged' as const,
                mergedAt: toDate(now.getTime() + minutesLater * 60_000),
                lastObservedAt: now,
                createdByActorType: 'human' as const,
                createdByActorId: 'user-1',
                createdAt: now,
                updatedAt: now
              })

              const works = [viaMilestone, undelivered].map(repoBindingId =>
                changeOf(`work-${repoBindingId}`, {
                  repoBindingId,
                  sourceBranch: 'work',
                  targetBranch: milestoneBranch
                })
              )

              const direct = changeOf('work-direct', {
                repoBindingId: alreadyThere,
                sourceBranch: 'work',
                targetBranch: branch
              })

              const delivery = changeOf(
                'milestone',
                { repoBindingId: viaMilestone, sourceBranch: milestoneBranch, targetBranch: branch },
                1
              )

              const taskId = yield* run(taskOf(missionId))

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* db.insert(repoBindings).values(
                      [viaMilestone, undelivered, alreadyThere].map(repoBindingId => ({
                        id: repoBindingId,
                        workspaceId,
                        teamId: null,
                        provider: 'gitlab' as const,
                        host: 'gitlab.com',
                        owner: repositoryOwner,
                        name: repoBindingId,
                        defaultTargetBranch: repoBindingId === alreadyThere ? branch : 'master',
                        createdAt: now,
                        updatedAt: now
                      }))
                    )
                    yield* db.insert(changeRequests).values([...works, direct, delivery])
                    yield* db.insert(changeRequestTasks).values(
                      [...works, direct].map(work => ({
                        changeRequestId: work.id,
                        taskId,
                        workspaceId,
                        linkedByActorType: 'human' as const,
                        linkedByActorId: 'user-1',
                        createdAt: now,
                        updatedAt: now
                      }))
                    )
                    yield* db.update(missions).set({ targetBranch: branch }).where(eq(missions.id, missionId))
                    yield* db.update(tasks).set({ stateCategory: 'completed' }).where(eq(tasks.id, taskId))
                  })
                )
              )

              const teamTrigger = (releaseTrigger: 'manual' | null) =>
                run(
                  withDb(db =>
                    db
                      .insert(teamDeliverySettings)
                      .values({ teamId, workspaceId, releaseTrigger })
                      .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { releaseTrigger } })
                  )
                )

              yield* teamTrigger('manual')

              const read = yield* run(pmOf(lease).get(missionId)).pipe(Effect.ensuring(Effect.orDie(teamTrigger(null))))

              expect(read.branchRepositories).toEqual([{ repoBindingId: viaMilestone, releaseTrigger: 'manual' }])
            })
        )

        it.live(
          "reads no private Team's repository or ChangeRequest a finished Mission merged through, but for its members",
          () =>
            Effect.gen(function* () {
              const admitted = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(admitted.id)))
              const missionId = yield* run(missionOf('Landing privately'))
              const branch = `integration/private-${createId()}`
              const sharedRepository = `${id}-repo`
              const hiddenTeam = yield* run(privateTeam('LPH'))
              const hiddenRepository = `${hiddenTeam}-repo`
              const openTask = yield* run(taskOf(missionId))
              const hiddenTask = yield* run(taskOf(missionId, hiddenTeam, 'LPH'))
              const now = toDate(wallClockMillis())

              const changeOf = (
                name: string,
                change: {
                  readonly teamId: string
                  readonly repoBindingId: string
                  readonly sourceBranch: string
                  readonly targetBranch: string
                }
              ) => {
                const changeRequestId = `${name}-${createId()}`

                return {
                  id: changeRequestId,
                  workspaceId,
                  ...change,
                  provider: 'gitlab' as const,
                  host: 'gitlab.com',
                  owner: repositoryOwner,
                  repositoryName: 'platform',
                  providerRepositoryId: '42',
                  url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/${changeRequestId}`,
                  externalId: changeRequestId,
                  title: name,
                  status: 'merged' as const,
                  lastObservedAt: now,
                  createdByActorType: 'human' as const,
                  createdByActorId: 'user-1',
                  createdAt: now,
                  updatedAt: now
                }
              }

              const intoBranch = (name: string, changeTeam: string, repoBindingId: string) =>
                changeOf(name, { teamId: changeTeam, repoBindingId, sourceBranch: name, targetBranch: branch })

              const open = intoBranch('open', teamId, sharedRepository)
              const hidden = intoBranch('hidden', hiddenTeam, hiddenRepository)

              const linkOf = (changeRequestId: string, taskId: string) => ({
                changeRequestId,
                taskId,
                workspaceId,
                linkedByActorType: 'human' as const,
                linkedByActorId: 'user-1',
                createdAt: now,
                updatedAt: now
              })

              const land = yield* run(admit())

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* db.insert(repoBindings).values({
                      id: hiddenRepository,
                      workspaceId,
                      teamId: hiddenTeam,
                      provider: 'gitlab',
                      host: 'gitlab.com',
                      owner: repositoryOwner,
                      name: hiddenRepository,
                      defaultTargetBranch: 'master',
                      createdAt: now,
                      updatedAt: now
                    })
                    yield* db.insert(changeRequests).values([
                      open,
                      hidden,
                      changeOf('landed-hidden', {
                        teamId: hiddenTeam,
                        repoBindingId: sharedRepository,
                        sourceBranch: branch,
                        targetBranch: 'master'
                      })
                    ])
                    yield* db
                      .insert(changeRequestTasks)
                      .values([linkOf(open.id, openTask), linkOf(hidden.id, hiddenTask)])
                    yield* db.update(missions).set({ targetBranch: branch }).where(eq(missions.id, missionId))
                    yield* db.update(tasks).set({ stateCategory: 'completed' }).where(eq(tasks.missionId, missionId))
                    yield* db
                      .update(runs)
                      .set({
                        loopId: 'land',
                        repoBindingId: sharedRepository,
                        inputJson: { source: branch },
                        createdAt: toDate(now.getTime() - 60_000)
                      })
                      .where(eq(runs.id, land.id))
                  })
                )
              )

              const repositoriesNow = Effect.map(run(pmOf(lease).get(missionId)), read =>
                (read.branchRepositories ?? []).map(({ repoBindingId, openDelivery }) => ({
                  repoBindingId,
                  openDelivery
                }))
              )

              expect(yield* repositoriesNow).toEqual([
                { repoBindingId: sharedRepository, openDelivery: `Land Run ${land.id}` }
              ])

              yield* run(
                withDb(db =>
                  db
                    .insert(teamMembers)
                    .values({ id: createId(), teamId: hiddenTeam, userId: 'user-1', createdAt: now })
                )
              )

              const asMember = yield* repositoriesNow

              expect(asMember).toHaveLength(2)
              expect(asMember).toContainEqual({ repoBindingId: hiddenRepository, openDelivery: undefined })
              expect(asMember).toContainEqual({ repoBindingId: sharedRepository, openDelivery: undefined })
            })
        )

        it.live(
          "starts a ready gate through the gate's own check for the Missions its PM Run's Delivery Owner leads, and refuses the others",
          () =>
            Effect.gen(function* () {
              const pm = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(pm.id)))
              const visionId = yield* run(visionOf('Gated'))
              const startGate = (missionId: string) => withStore(store => store.startGate(lease, { missionId }))

              yield* run(withDb(db => db.update(visions).set({ pmRunId: pm.id }).where(eq(visions.id, visionId))))

              const readyGate = (name: string, more: { readonly leadId?: string; readonly visibility?: 'private' }) =>
                Effect.gen(function* () {
                  const missionId = yield* missionOf(name, {
                    visionId,
                    ...(more.visibility === undefined ? undefined : { visibility: more.visibility })
                  })

                  const gateTaskId = yield* taskOf(missionId)

                  yield* withDb(db =>
                    db
                      .update(missions)
                      .set({
                        gateTaskId,
                        gateReadyTaskId: gateTaskId,
                        ...(more.leadId === undefined ? undefined : { leadId: more.leadId })
                      })
                      .where(eq(missions.id, missionId))
                  )

                  return { missionId, gateTaskId }
                })

              const stateOf = (taskId: string) =>
                withDb(db => db.select({ stateId: tasks.stateId }).from(tasks).where(eq(tasks.id, taskId))).pipe(
                  Effect.map(([task]) => task?.stateId)
                )

              const led = yield* run(readyGate('GateLed', { leadId: 'user-1' }))
              const unled = yield* run(readyGate('GateUnled', {}))
              const hidden = yield* run(readyGate('GateHidden', { leadId: 'user-1', visibility: 'private' }))
              const unledState = yield* run(stateOf(unled.gateTaskId))
              const hiddenState = yield* run(stateOf(hidden.gateTaskId))

              expect(yield* run(startGate(led.missionId))).toEqual(
                GateStarted.make({
                  taskId: led.gateTaskId,
                  fromStateId: `${id}-team:Backlog`,
                  stateId: `${id}-team:Ready for agents`
                })
              )
              expect(yield* run(stateOf(led.gateTaskId))).toBe(`${id}-team:Ready for agents`)
              expect(yield* run(startGate(led.missionId))).toEqual(
                GateLeft.make({ taskId: led.gateTaskId, stateCategory: 'unstarted' })
              )

              expect(yield* failure(startGate(unled.missionId))).toBe('gate_start_not_allowed')
              expect(yield* run(stateOf(unled.gateTaskId))).toBe(unledState)

              expect(yield* failure(startGate(hidden.missionId))).toBe('not_found')
              expect(yield* run(stateOf(hidden.gateTaskId))).toBe(hiddenState)
            })
        )

        it.live(
          'sets a planned Mission with a gate active for its PM Run, completing one already done, and refuses the rest',
          () =>
            Effect.gen(function* () {
              const pm = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(pm.id)))
              const visionId = yield* run(visionOf('Activated'))
              const activate = (missionId: string) => withStore(store => store.activateMission(lease, { missionId }))

              yield* run(withDb(db => db.update(visions).set({ pmRunId: pm.id }).where(eq(visions.id, visionId))))

              const planned = (
                name: string,
                more: { readonly gated?: false; readonly visibility?: 'private'; readonly status?: 'paused' } = {}
              ) =>
                Effect.gen(function* () {
                  const missionId = yield* missionOf(name, {
                    visionId,
                    ...(more.visibility === undefined ? undefined : { visibility: more.visibility })
                  })

                  const gateTaskId = more.gated === false ? null : yield* taskOf(missionId)

                  yield* withDb(db =>
                    db
                      .update(missions)
                      .set({ status: more.status ?? 'planned', gateTaskId })
                      .where(eq(missions.id, missionId))
                  )

                  return { missionId, gateTaskId }
                })

              const statusOf = (missionId: string) =>
                withDb(db =>
                  db.select({ status: missions.status }).from(missions).where(eq(missions.id, missionId))
                ).pipe(Effect.map(([row]) => row?.status))

              const gated = yield* run(planned('Gated'))
              const { cursor } = yield* run(pmOf(lease).list({ missionId: gated.missionId }))

              expect(yield* run(activate(gated.missionId))).toEqual({ missionId: gated.missionId, activated: true })
              expect(yield* run(statusOf(gated.missionId))).toBe('active')
              expect(
                (yield* run(
                  readTypes(lease, cursor, ['mission.status_changed'], { correlate: { missionId: gated.missionId } })
                )).events.map(event => [event.data.from, event.data.to])
              ).toEqual([['planned', 'active']])
              expect(yield* run(activate(gated.missionId))).toEqual({ missionId: gated.missionId, activated: false })

              const done = yield* run(planned('Done'))

              yield* run(
                withDb(db =>
                  db
                    .update(tasks)
                    .set({ stateCategory: 'completed' })
                    .where(eq(tasks.id, done.gateTaskId ?? ''))
                )
              )

              expect(yield* run(activate(done.missionId))).toEqual({ missionId: done.missionId, activated: true })
              expect(yield* run(statusOf(done.missionId))).toBe('completed')

              const ungated = yield* run(planned('Ungated', { gated: false }))
              const paused = yield* run(planned('Paused', { status: 'paused' }))
              const hidden = yield* run(planned('Hidden', { visibility: 'private' }))

              expect(yield* failure(activate(ungated.missionId))).toBe('mission_has_no_gate')
              expect(yield* failure(activate(paused.missionId))).toBe('mission_not_planned')
              expect(yield* failure(activate(hidden.missionId))).toBe('not_found')
              expect(yield* run(statusOf(hidden.missionId))).toBe('planned')

              const other = yield* run(admit())
              const otherLease = leaseOf(yield* run(claimRun(other.id)))
              const notTheirs = yield* run(planned('NotTheirs'))

              expect(
                yield* failure(
                  withStore(store => store.activateMission(otherLease, { missionId: notTheirs.missionId }))
                )
              ).toBe('not_the_pm')
              expect(yield* run(statusOf(notTheirs.missionId))).toBe('planned')
            })
        )

        it.live(
          'answers activateMission alike for a missing Mission and one its Delivery Owner cannot see, whoever is its PM',
          () =>
            Effect.gen(function* () {
              const pm = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(pm.id)))
              const drivenVisionId = yield* run(visionOf('Driven'))
              const otherVisionId = yield* run(visionOf('Undriven'))
              const privateVisionId = yield* run(visionOf('UndrivenUnseen', 'private'))

              yield* run(withDb(db => db.update(visions).set({ pmRunId: pm.id }).where(eq(visions.id, drivenVisionId))))

              const missing = `${id}-mission-missing-${createId()}`
              const driven = yield* run(missionOf('DrivenHidden', { visionId: drivenVisionId, visibility: 'private' }))
              const undriven = yield* run(missionOf('OtherHidden', { visionId: otherVisionId, visibility: 'private' }))
              const underHidden = yield* run(missionOf('OtherUnderHidden', { visionId: privateVisionId }))
              const drivenOpen = yield* run(missionOf('DrivenOpen', { visionId: drivenVisionId }))
              const undrivenOpen = yield* run(missionOf('OtherOpen', { visionId: otherVisionId }))

              const refusals = (missionIds: readonly string[]) =>
                Effect.forEach(missionIds, missionId =>
                  failure(withStore(store => store.activateMission(lease, { missionId })))
                )

              expect(yield* refusals([missing, driven, undriven, underHidden])).toEqual(
                Array.from({ length: 4 }, () => 'not_found')
              )
              expect(yield* refusals([undrivenOpen])).toEqual(['not_the_pm'])

              yield* run(
                withDb(db =>
                  db
                    .update(runs)
                    .set({
                      triggerJson: sql`jsonb_set(${runs.triggerJson}, '{metadata,requestedByUserId}', to_jsonb(${`${id}-former-member`}::text))`
                    })
                    .where(eq(runs.id, pm.id))
                )
              )

              expect(yield* refusals([missing, drivenOpen, undrivenOpen])).toEqual(
                Array.from({ length: 3 }, () => 'not_found')
              )
            })
        )

        it.live(
          'tells a person outside a private Mission or Vision, or the Workspace, nothing of a Mission it cannot set active',
          () =>
            Effect.gen(function* () {
              const visionId = yield* run(visionOf('Seen'))
              const privateVisionId = yield* run(visionOf('Unseen', 'private'))

              const activate = (missionId: string, person: string) =>
                run(
                  Effect.flatMap(KitmanDb, db =>
                    db.transaction(tx => activatePlannedMissionIn(tx, workspaceId, missionId, person))
                  )
                ).pipe(Effect.map(activation => activation._tag))

              const inStatus = (missionId: string, status: 'active' | 'paused' | 'planned') =>
                run(withDb(db => db.update(missions).set({ status }).where(eq(missions.id, missionId))))

              const hidden = yield* run(missionOf('Hidden', { visionId, visibility: 'private' }))
              const underHidden = yield* run(missionOf('UnderHidden', { visionId: privateVisionId }))
              const open = yield* run(missionOf('Open', { visionId }))

              for (const status of ['active', 'paused', 'planned'] as const) {
                yield* Effect.forEach([hidden, underHidden, open], missionId => inStatus(missionId, status))

                expect(yield* activate(hidden, 'user-1')).toBe('NotVisible')
                expect(yield* activate(underHidden, 'user-1')).toBe('NotVisible')
                expect(yield* activate(open, `${id}-former-member`)).toBe('NotVisible')
              }

              expect(yield* activate(open, 'user-1')).toBe('NoGate')
            })
        )

        it.live(
          'starts a Run in the Team startRun names, in its default repository, and refuses a hidden Team or one with none',
          () =>
            Effect.gen(function* () {
              const starter = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(starter.id)))

              const start = (step: string, startTeamId: string) =>
                withStore(store =>
                  store.startRun(lease, {
                    step,
                    loop: loopSlug,
                    input: { name: step },
                    teamId: startTeamId,
                    defaultRepository: true
                  })
                )

              const defaulted = `${id}-pm-defaulted-${createId()}`
              const bare = `${id}-pm-bare-${createId()}`

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* seedTeam(db, { workspaceId, teamId: defaulted, key: 'TDF' })
                    yield* seedTeam(db, { workspaceId, teamId: bare, key: 'TBR' })
                    yield* db
                      .insert(teamDeliverySettings)
                      .values({ teamId: defaulted, workspaceId, defaultRepoBindingId: `${id}-repo` })
                  })
                )
              )

              const started = yield* run(start('in-team', defaulted))

              expect(
                yield* run(
                  withDb(db =>
                    db
                      .select({ teamId: runs.teamId, repoBindingId: runs.repoBindingId })
                      .from(runs)
                      .where(eq(runs.id, started.runId))
                  )
                )
              ).toEqual([{ teamId: defaulted, repoBindingId: `${id}-repo` }])
              expect(yield* failure(start('no-default', bare))).toBe('repo_binding_not_found')
              expect(yield* failure(start('hidden', yield* run(privateTeam('THD'))))).toBe('team_not_found')
            })
        )

        it.live("looks for the default repository in a Task's own Team, whatever Team startRun names", () =>
          Effect.gen(function* () {
            const starter = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(starter.id)))
            const defaulted = `${id}-pm-task-defaulted-${createId()}`
            const bare = `${id}-pm-task-bare-${createId()}`
            const inDefaulted = `${id}-pm-task-${createId()}`
            const inBare = `${id}-pm-task-${createId()}`

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* seedTeam(db, { workspaceId, teamId: defaulted, key: 'TTD' })
                  yield* seedTeam(db, { workspaceId, teamId: bare, key: 'TTB' })
                  yield* seedTask(db, { id: inDefaulted, workspaceId, teamId: defaulted, key: 'TTD', number: 1 })
                  yield* seedTask(db, { id: inBare, workspaceId, teamId: bare, key: 'TTB', number: 1 })
                  yield* db
                    .insert(teamDeliverySettings)
                    .values({ teamId: defaulted, workspaceId, defaultRepoBindingId: `${id}-repo` })
                })
              )
            )

            const start = (taskId: string, startTeamId: string) =>
              withStore(store =>
                store.startRun(lease, {
                  step: `start-${taskId}`,
                  loop: loopSlug,
                  input: { name: 'Ada' },
                  taskId,
                  teamId: startTeamId,
                  defaultRepository: true
                })
              )

            const started = yield* run(start(inDefaulted, bare))

            expect(
              yield* run(
                withDb(db =>
                  db
                    .select({ teamId: runs.teamId, repoBindingId: runs.repoBindingId })
                    .from(runs)
                    .where(eq(runs.id, started.runId))
                )
              )
            ).toEqual([{ teamId: defaulted, repoBindingId: `${id}-repo` }])
            expect(yield* failure(start(inBare, defaulted))).toBe('repo_binding_not_found')
          })
        )

        it.live("refuses to start a Run in a Team whose default repository is a private Team's", () =>
          Effect.gen(function* () {
            const starter = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(starter.id)))
            const owningTeam = yield* run(privateTeam('TPO'))
            const visibleTeam = `${id}-pm-borrowing-${createId()}`
            const repoBindingId = `${id}-private-repo-${createId()}`
            const now = toDate(wallClockMillis())

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* seedTeam(db, { workspaceId, teamId: visibleTeam, key: 'TBO' })
                  yield* db.insert(repoBindings).values({
                    id: repoBindingId,
                    workspaceId,
                    teamId: owningTeam,
                    provider: 'gitlab',
                    host: 'gitlab.com',
                    owner: repositoryOwner,
                    name: repoBindingId,
                    defaultTargetBranch: 'master',
                    createdAt: now,
                    updatedAt: now
                  })
                  yield* db
                    .insert(teamDeliverySettings)
                    .values({ teamId: visibleTeam, workspaceId, defaultRepoBindingId: repoBindingId })
                })
              )
            )

            expect(
              yield* failure(
                withStore(store =>
                  store.startRun(lease, {
                    step: 'borrowed',
                    loop: loopSlug,
                    input: { name: 'Ada' },
                    teamId: visibleTeam,
                    defaultRepository: true
                  })
                )
              )
            ).toBe('repo_binding_not_found')
          })
        )

        it.live('starts nothing, and finds no Run it started, for a Delivery Owner no longer in the Workspace', () =>
          Effect.gen(function* () {
            const starter = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(starter.id)))

            const start = (step: string) =>
              withStore(store => store.startRun(lease, { step, loop: loopSlug, input: { name: step }, teamId }))

            yield* run(
              withDb(db =>
                db
                  .update(runs)
                  .set({
                    triggerJson: sql`jsonb_set(${runs.triggerJson}, '{metadata,requestedByUserId}', to_jsonb(${`${id}-former-member`}::text))`,
                    startKey: `run:${starter.id}:before`
                  })
                  .where(eq(runs.id, starter.id))
              )
            )

            expect(yield* failure(start('before'))).toBe('not_found')
            expect(yield* failure(start('after'))).toBe('not_found')
            expect(
              yield* run(withDb(db => db.select({ id: runs.id }).from(runs).where(eq(runs.startedByRunId, starter.id))))
            ).toEqual([])
          })
        )

        it.live('finds no Run a repeated start already started once its Delivery Owner may not read it', () =>
          Effect.gen(function* () {
            const starter = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(starter.id)))

            const start = withStore(store =>
              store.startRun(lease, { step: 'again', loop: loopSlug, input: { name: 'Ada' } })
            )

            const started = yield* run(start)
            const hiddenTeam = yield* run(privateTeam('TPR'))

            expect(yield* run(start)).toEqual(started)

            yield* run(withDb(db => db.update(runs).set({ teamId: hiddenTeam }).where(eq(runs.id, started.runId))))

            expect(yield* failure(start)).toBe('not_found')
          })
        )

        it.live(
          "parks a Task of the Mission in its Team's Backlog for the Mission's own PM Run or Child, and refuses another PM, a closed Task and one outside the Mission",
          () =>
            Effect.gen(function* () {
              const pm = yield* run(admit())
              const child = yield* run(admit())
              const otherPm = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(pm.id)))
              const childLease = leaseOf(yield* run(claimRun(child.id)))
              const otherLease = leaseOf(yield* run(claimRun(otherPm.id)))
              const visionId = yield* run(visionOf('Parked'))
              const otherVisionId = yield* run(visionOf('Parked elsewhere'))
              const missionId = yield* run(missionOf('Parked', { visionId }))
              const taskId = yield* run(taskOf(missionId))
              const done = yield* run(taskOf(missionId))
              const outside = yield* run(taskOf(undefined))
              const inReview = seededStateId(`${id}-team`, 'In Review')
              const backlog = seededStateId(`${id}-team`, 'Backlog')

              const parkTask = (of: string, by = lease) =>
                withStore(store =>
                  store.parkTask(by, { step: 'park', taskId: of, missionId, note: 'It needs a design first' })
                )

              const stateOf = (of: string) =>
                withDb(db => db.select({ stateId: tasks.stateId }).from(tasks).where(eq(tasks.id, of))).pipe(
                  Effect.map(([task]) => task?.stateId)
                )

              const pmOf = (runId: string, ofVision: string) =>
                withDb(db =>
                  Effect.gen(function* () {
                    yield* db.insert(pmRuns).values({
                      runId,
                      workspaceId,
                      visionId: ofVision,
                      startedBy: 'user-1',
                      idempotencyKey: `${runId}-key`
                    })
                    yield* db.update(visions).set({ pmRunId: runId }).where(eq(visions.id, ofVision))
                  })
                )

              yield* run(
                withDb(db =>
                  db.update(tasks).set({ stateId: inReview, stateCategory: 'started' }).where(eq(tasks.id, taskId))
                )
              )

              expect(yield* failure(parkTask(taskId))).toBe('not_the_pm')
              expect(yield* run(stateOf(taskId))).toBe(inReview)

              yield* run(pmOf(pm.id, visionId))
              yield* run(pmOf(otherPm.id, otherVisionId))

              // Another Vision's PM, its Delivery Owner able to read the Mission, is not this Mission's PM.
              expect(yield* failure(parkTask(taskId, otherLease))).toBe('not_the_pm')
              expect(yield* run(stateOf(taskId))).toBe(inReview)

              expect(yield* run(parkTask(taskId))).toEqual({ taskId, fromStateId: inReview, stateId: backlog })
              expect(yield* run(stateOf(taskId))).toBe(backlog)
              expect(yield* failure(parkTask(outside))).toBe('not_found')

              yield* run(
                withDb(db => db.update(missions).set({ pmChildRunId: child.id }).where(eq(missions.id, missionId)))
              )
              yield* run(
                withDb(db =>
                  db.update(tasks).set({ stateId: inReview, stateCategory: 'started' }).where(eq(tasks.id, taskId))
                )
              )

              expect(yield* run(parkTask(taskId, childLease))).toEqual({
                taskId,
                fromStateId: inReview,
                stateId: backlog
              })

              const doneState = seededStateId(`${id}-team`, 'Done')

              yield* run(
                withDb(db =>
                  db.update(tasks).set({ stateId: doneState, stateCategory: 'completed' }).where(eq(tasks.id, done))
                )
              )

              expect(yield* failure(parkTask(done))).toBe('task_closed')
              expect(yield* run(stateOf(done))).toBe(doneState)
            })
        )

        it.live(
          "releases the Mission's unblocked Backlog Tasks to pickup for its PM, leaving a blocked Task, the gate, one a person parked with a Decision and one the PM parked",
          () =>
            Effect.gen(function* () {
              const pm = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(pm.id)))
              const visionId = yield* run(visionOf('Released'))
              const missionId = yield* run(missionOf('Released', { visionId }))
              const free = yield* run(taskOf(missionId))
              const blocked = yield* run(taskOf(missionId))
              const blocker = yield* run(taskOf(missionId))
              const parked = yield* run(taskOf(missionId))
              const gate = yield* run(taskOf(missionId))
              const outside = yield* run(taskOf(undefined))
              const backlog = seededStateId(`${id}-team`, 'Backlog')
              const pickup = seededStateId(`${id}-team`, 'Ready for agents')
              const done = seededStateId(`${id}-team`, 'Done')

              const releaseBacklog = () => withStore(store => store.releaseBacklog(lease, { missionId }))

              const stateOf = (of: string) =>
                withDb(db => db.select({ stateId: tasks.stateId }).from(tasks).where(eq(tasks.id, of))).pipe(
                  Effect.map(([task]) => task?.stateId)
                )

              expect(yield* failure(releaseBacklog())).toBe('not_the_pm')

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* db.insert(pmRuns).values({
                      runId: pm.id,
                      workspaceId,
                      visionId,
                      startedBy: 'user-1',
                      idempotencyKey: `${pm.id}-key`
                    })
                    yield* db.update(visions).set({ pmRunId: pm.id }).where(eq(visions.id, visionId))
                    yield* db.update(missions).set({ gateTaskId: gate }).where(eq(missions.id, missionId))
                    yield* db
                      .update(tasks)
                      .set({ stateId: seededStateId(`${id}-team`, 'In Progress'), stateCategory: 'started' })
                      .where(eq(tasks.id, blocker))
                    yield* db.insert(taskRelations).values({
                      id: `${blocker}-blocks-${blocked}`,
                      workspaceId,
                      kind: 'blocks',
                      taskId: blocker,
                      relatedTaskId: blocked,
                      createdByActorType: 'human',
                      createdByActorId: 'user-1',
                      createdAt: toDate(wallClockMillis())
                    })
                    yield* db.insert(decisions).values({
                      id: `${parked}-parked`,
                      workspaceId,
                      scopeType: 'task',
                      scopeId: parked,
                      title: 'Parked',
                      decision: 'Wait for the launch',
                      rationale: 'A person parked it',
                      approvedByActorType: 'human',
                      approvedByActorId: 'user-1'
                    })
                  })
                )
              )

              expect(yield* run(releaseBacklog())).toEqual({
                released: [{ taskId: free, fromStateId: backlog, stateId: pickup }]
              })
              expect(yield* run(stateOf(free))).toBe(pickup)
              expect(yield* run(stateOf(blocked))).toBe(backlog)
              expect(yield* run(stateOf(parked))).toBe(backlog)
              expect(yield* run(stateOf(gate))).toBe(backlog)
              expect(yield* run(stateOf(outside))).toBe(backlog)

              expect(
                yield* run(withStore(store => store.parkTask(lease, { step: 'park', taskId: free, missionId })))
              ).toEqual({
                taskId: free,
                fromStateId: pickup,
                stateId: backlog
              })

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* db
                      .update(tasks)
                      .set({ stateId: done, stateCategory: 'completed' })
                      .where(eq(tasks.id, blocker))
                    yield* db.insert(decisions).values({
                      id: `${blocked}-designed`,
                      workspaceId,
                      scopeType: 'task',
                      scopeId: blocked,
                      title: 'Designed',
                      decision: 'Use the existing screen',
                      rationale: 'An agent chose it',
                      approvedByActorType: 'agent',
                      approvedByActorId: 'run:designer'
                    })
                  })
                )
              )

              expect(yield* run(releaseBacklog())).toEqual({
                released: [{ taskId: blocked, fromStateId: backlog, stateId: pickup }]
              })
              expect(yield* run(releaseBacklog())).toEqual({ released: [] })
              expect(yield* run(stateOf(free))).toBe(backlog)
            })
        )

        describe('a Task that will not converge', () => {
          const backlog = seededStateId(`${id}-team`, 'Backlog')
          const started = seededStateId(`${id}-team`, 'In Progress')

          /** A Mission, and the leased Run that is its Vision's PM. */
          const drivenMission = Effect.gen(function* () {
            const pm = yield* admit()
            const lease = leaseOf(yield* claimRun(pm.id))
            const visionId = yield* visionOf('Stuck')
            const missionId = yield* missionOf('Stuck', { visionId })

            yield* withDb(db =>
              Effect.gen(function* () {
                yield* db.insert(pmRuns).values({
                  runId: pm.id,
                  workspaceId,
                  visionId,
                  startedBy: 'user-1',
                  idempotencyKey: `${pm.id}-key`
                })
                yield* db.update(visions).set({ pmRunId: pm.id }).where(eq(visions.id, visionId))
              })
            )

            return { pm, lease, missionId }
          })

          const stuckTask = (missionId: string, change: Partial<typeof tasks.$inferInsert> = {}) =>
            Effect.gen(function* () {
              const taskId = yield* taskOf(missionId)

              yield* withDb(db =>
                db
                  .update(tasks)
                  .set({
                    acceptanceCriteriaJson: ['It saves', 'It syncs', 'It prints'],
                    stateId: started,
                    stateCategory: 'started',
                    ...change
                  })
                  .where(eq(tasks.id, taskId))
              )

              return taskId
            })

          const taskRow = (taskId: string) =>
            Effect.flatMap(
              withDb(db => db.select().from(tasks).where(eq(tasks.id, taskId))),
              ([row]) => (row === undefined ? Effect.die(`no Task ${taskId}`) : Effect.succeed(row))
            )

          const labelsOf = (taskId: string) =>
            withDb(db =>
              db
                .select({ name: labels.name })
                .from(taskLabels)
                .innerJoin(labels, eq(labels.id, taskLabels.labelId))
                .where(eq(taskLabels.taskId, taskId))
            ).pipe(Effect.map(rows => rows.map(row => row.name)))

          it.live('is parked with a Label and one note, stays in Backlog, and loses the Label when moved out', () =>
            Effect.gen(function* () {
              const { lease, missionId } = yield* run(drivenMission)
              const taskId = yield* run(stuckTask(missionId, { stateId: backlog, stateCategory: 'backlog' }))

              const park = withStore(store =>
                store.parkTask(lease, { step: 'park:1', taskId, missionId, note: 'It needs a design first' })
              )

              yield* run(park)
              yield* run(park)

              expect(yield* run(labelsOf(taskId))).toEqual(['Parked by PM'])
              expect(
                yield* run(
                  withDb(db =>
                    db
                      .select({ content: taskThreadEntries.content })
                      .from(taskThreadEntries)
                      .where(eq(taskThreadEntries.taskId, taskId))
                  )
                )
              ).toEqual([{ content: 'It needs a design first' }])
              expect(yield* run(withStore(store => store.releaseBacklog(lease, { missionId })))).toEqual({
                released: []
              })

              const move = (stateId: string) =>
                Effect.flatMap(TaskCommands, commands =>
                  commands.changeState({
                    workspaceId,
                    taskId: TaskId.make(taskId),
                    actor: { type: 'human', id: UserId.make('user-1') },
                    stateId: WorkflowStateId.make(stateId)
                  })
                ).pipe(Effect.orDie)

              yield* run(move(started))

              expect(yield* run(labelsOf(taskId))).toEqual([])

              yield* run(move(backlog))

              expect(yield* run(labelsOf(taskId))).toEqual([])
            })
          )

          it.live('is narrowed once, its other criteria moved to one related Backlog Task of the Mission', () =>
            Effect.gen(function* () {
              const { lease, missionId } = yield* run(drivenMission)
              const taskId = yield* run(stuckTask(missionId, { domain: 'backend', priority: 2 }))

              const splitOff = {
                title: 'Sync and print',
                promise: 'Drafts sync and print',
                body: 'Moved off the Task that would not converge.',
                criteria: ['It syncs', 'It prints']
              }

              const narrow = (request: Partial<NarrowTaskRequest>) =>
                withStore(store => store.narrowTask(lease, { taskId, missionId, keep: ['It saves'], ...request }))

              expect(yield* failure(narrow({}))).toBe('narrow_criteria_mismatch')
              expect(yield* failure(narrow({ keep: ['It saves', 'It syncs'], splitOff }))).toBe(
                'narrow_criteria_mismatch'
              )
              expect(
                yield* failure(
                  narrow({ keep: [], splitOff: { ...splitOff, criteria: ['It saves', 'It syncs', 'It prints'] } })
                )
              ).toBe('narrow_takes_all')
              expect(yield* failure(narrow({ dropped: ['It syncs', 'It prints'] }))).toBe('narrow_not_approved')
              expect((yield* run(taskRow(taskId))).acceptanceCriteriaJson).toHaveLength(3)

              const narrowed = yield* run(narrow({ splitOff }))

              // The split-off Task took the Team's next number, which the seeded Tasks count on their own.
              pmTaskNumber += 1

              expect(yield* run(narrow({ splitOff }))).toEqual(narrowed)
              expect((yield* run(taskRow(taskId))).acceptanceCriteriaJson).toEqual(['It saves'])

              const inMission = yield* run(
                withDb(db => db.select().from(tasks).where(eq(tasks.missionId, missionId)).orderBy(tasks.createdAt))
              )

              expect(inMission).toHaveLength(2)
              expect(inMission.find(task => task.id !== taskId)).toMatchObject({
                id: narrowed.splitOff?.taskId,
                taskKey: narrowed.splitOff?.taskKey,
                title: 'Sync and print',
                promise: 'Drafts sync and print',
                acceptanceCriteriaJson: ['It syncs', 'It prints'],
                stateId: backlog,
                domain: 'backend',
                priority: 2
              })
              expect(
                yield* run(
                  withDb(db =>
                    db
                      .select({ kind: taskRelations.kind, relatedTaskId: taskRelations.relatedTaskId })
                      .from(taskRelations)
                      .where(eq(taskRelations.taskId, taskId))
                  )
                )
              ).toEqual([{ kind: 'related', relatedTaskId: narrowed.splitOff?.taskId }])
            })
          )

          it.live(
            "gives its PM's lesson to propose about the Mission or its Vision, and any other Run's to nobody",
            () =>
              Effect.gen(function* () {
                const { pm, lease, missionId } = yield* run(drivenMission)
                const stranger = yield* run(admit())
                const strangerLease = leaseOf(yield* run(claimRun(stranger.id)))
                const [mission] = yield* run(withDb(db => db.select().from(missions).where(eq(missions.id, missionId))))
                const given: PmLesson[] = []
                const text = 'Build one export at a time.'

                const propose = (about: 'mission' | 'vision', by = lease) =>
                  withStore(store =>
                    store.proposeLesson(by, { step: `lesson:${about}`, missionId, about, text }, lesson =>
                      Effect.sync(() => (given.push(lesson), { status: 'already_proposed' as const }))
                    )
                  )

                yield* run(propose('mission'))
                yield* run(propose('vision'))

                const lesson = {
                  runId: pm.id,
                  workspaceId,
                  actsFor: 'user-1',
                  text
                }

                expect(given).toEqual([
                  { ...lesson, subject: { missionId } },
                  { ...lesson, subject: { visionId: mission?.visionId } }
                ])
                expect(yield* failure(propose('mission', strangerLease))).toBe('not_the_pm')

                yield* run(
                  withDb(db =>
                    db.update(missions).set({ visionId: null, pmRunId: pm.id }).where(eq(missions.id, missionId))
                  )
                )

                expect(yield* failure(propose('vision'))).toBe('mission_without_vision')
                expect(given).toHaveLength(2)
              })
          )

          it.live(
            'proposes a lesson about the Vision only when all who see it may read the Mission and the PM Run',
            () =>
              Effect.gen(function* () {
                const { pm, lease, missionId } = yield* run(drivenMission)
                const [mission] = yield* run(withDb(db => db.select().from(missions).where(eq(missions.id, missionId))))
                const visionId = mission?.visionId ?? ''
                const other = `${pm.id}-other`

                const propose = (about: 'mission' | 'vision') =>
                  withStore(store =>
                    store.proposeLesson(lease, { step: 'lesson', missionId, about, text: 'Keep it apart.' }, () =>
                      Effect.succeed({ status: 'already_proposed' as const })
                    )
                  )

                const answered = { status: 'already_proposed' }

                yield* run(
                  withDb(db =>
                    Effect.gen(function* () {
                      yield* db.insert(users).values({ id: other, name: 'Other', email: `${other}@example.com` })
                      yield* db.update(missions).set({ visibility: 'private' }).where(eq(missions.id, missionId))
                      yield* db.insert(missionMembers).values({ missionId, userId: 'user-1' })
                    })
                  )
                )

                expect(yield* failure(propose('vision'))).toBe('vision_seen_more_widely')
                expect(yield* run(propose('mission'))).toEqual(answered)

                yield* run(
                  withDb(db =>
                    Effect.gen(function* () {
                      yield* db.update(visions).set({ visibility: 'private' }).where(eq(visions.id, visionId))
                      yield* db.insert(visionMembers).values({ visionId, userId: 'user-1' })
                    })
                  )
                )

                expect(yield* run(propose('vision'))).toEqual(answered)

                yield* run(withDb(db => db.insert(visionMembers).values({ visionId, userId: other })))

                expect(yield* failure(propose('vision'))).toBe('vision_seen_more_widely')

                yield* run(withDb(db => db.insert(missionMembers).values({ missionId, userId: other })))

                expect(yield* run(propose('vision'))).toEqual(answered)

                const hiddenTeam = yield* run(privateTeam('LSN'))

                yield* run(
                  withDb(db =>
                    Effect.gen(function* () {
                      yield* db.update(runs).set({ teamId: hiddenTeam }).where(eq(runs.id, pm.id))
                      yield* db.insert(teamMembers).values({ id: createId(), teamId: hiddenTeam, userId: 'user-1' })
                    })
                  )
                )

                expect(yield* failure(propose('vision'))).toBe('vision_seen_more_widely')

                yield* run(
                  withDb(db => db.insert(teamMembers).values({ id: createId(), teamId: hiddenTeam, userId: other }))
                )

                expect(yield* run(propose('vision'))).toEqual(answered)
              })
          )

          it.live('proposes a lesson once for its Step, answering the same Memory when the Step runs again', () =>
            Effect.gen(function* () {
              const { lease, missionId } = yield* run(drivenMission)
              const db = yield* run(withDb(Effect.succeed))
              const memoryId = createId()
              let made = 0

              const propose = (step: string) =>
                withStore(store =>
                  store.proposeLesson(
                    lease,
                    { step, missionId, about: 'mission', text: 'Build one export at a time.' },
                    (_lesson, record) =>
                      Effect.gen(function* () {
                        made += 1

                        if (made > 1) return { status: 'already_proposed' as const }

                        yield* db.transaction(tx => record(tx, { kind: 'memory', id: memoryId }))

                        return { status: 'proposed' as const, memoryId }
                      })
                  )
                )

              expect(yield* run(propose('lesson:1'))).toEqual({ status: 'proposed', memoryId })
              expect(yield* run(propose('lesson:1'))).toEqual({ status: 'proposed', memoryId })
              expect(made).toBe(1)
              expect(yield* run(propose('lesson:2'))).toEqual({ status: 'already_proposed' })
            })
          )

          it.live("drops a criterion only on a person's answer to a human-only Question of the PM", () =>
            Effect.gen(function* () {
              const { lease, missionId } = yield* run(drivenMission)
              const taskId = yield* run(stuckTask(missionId))

              const ask = (step: string, humanOnly: boolean) =>
                Effect.gen(function* () {
                  const { questionId } = yield* withStore(store =>
                    store.openQuestion(lease, step, {
                      prompt: 'Drop them?',
                      options: ['Narrow and rebuild', 'Park'],
                      humanOnly
                    })
                  )

                  yield* withStore(store =>
                    store.answerQuestion({
                      questionId,
                      value: 'Narrow and rebuild',
                      answeredByUserId: 'user-1',
                      idempotencyKey: questionId
                    })
                  )

                  return questionId
                })

              const drop = (approvedByQuestionId: string) =>
                withStore(store =>
                  store.narrowTask(lease, {
                    taskId,
                    missionId,
                    keep: ['It saves'],
                    dropped: ['It syncs', 'It prints'],
                    approvedByQuestionId
                  })
                )

              expect(yield* failure(drop(yield* run(ask('open', false))))).toBe('narrow_not_approved')

              const approved = yield* run(ask('human', true))

              expect(yield* run(drop(approved))).toEqual({ taskId })
              expect(yield* run(drop(approved))).toEqual({ taskId })
              expect((yield* run(taskRow(taskId))).acceptanceCriteriaJson).toEqual(['It saves'])

              const splitTaskId = yield* run(stuckTask(missionId))

              const narrow = (request: Pick<NarrowTaskRequest, 'keep' | 'splitOff' | 'dropped'>) =>
                withStore(store =>
                  store.narrowTask(lease, {
                    taskId: splitTaskId,
                    missionId,
                    approvedByQuestionId: approved,
                    ...request
                  })
                )

              const splitOff = {
                title: 'Print',
                promise: 'Drafts print',
                body: 'Moved off the Task that would not converge.',
                criteria: ['It prints']
              }

              const keptBoth = ['It saves', 'It syncs']

              yield* run(narrow({ keep: keptBoth, splitOff }))
              // The split-off Task took the Team's next number, which the seeded Tasks count on their own.
              pmTaskNumber += 1

              expect(yield* failure(narrow({ keep: ['It saves'], splitOff, dropped: ['It syncs'] }))).toBe(
                'narrowed_before'
              )
              expect((yield* run(taskRow(splitTaskId))).acceptanceCriteriaJson).toEqual(keptBoth)

              yield* run(narrow({ keep: ['It saves'], dropped: ['It syncs'] }))

              expect((yield* run(taskRow(splitTaskId))).acceptanceCriteriaJson).toEqual(['It saves'])
            })
          )

          it.live("tells the branches of a landing only of its Task's Team, and only to readers who may see them", () =>
            Effect.gen(function* () {
              const { pm, lease, missionId } = yield* run(drivenMission)
              const hiddenTeam = yield* run(privateTeam('PML'))
              const taskId = yield* run(stuckTask(missionId))
              const changeRequestId = createId()
              const now = toDate(wallClockMillis())

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* db.insert(teamMembers).values({ id: createId(), teamId: hiddenTeam, userId: 'user-1' })
                    yield* db.insert(changeRequests).values({
                      id: changeRequestId,
                      workspaceId,
                      teamId: hiddenTeam,
                      repoBindingId: `${id}-repo`,
                      provider: 'gitlab',
                      host: 'gitlab.com',
                      owner: repositoryOwner,
                      repositoryName: 'platform',
                      providerRepositoryId: '42',
                      url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/${changeRequestId}`,
                      externalId: changeRequestId,
                      title: 'Secret terms',
                      sourceBranch: 'fix/terms',
                      targetBranch: 'master',
                      status: 'open',
                      lastObservedAt: now,
                      createdByActorType: 'human',
                      createdByActorId: 'user-1',
                      createdAt: now,
                      updatedAt: now
                    })
                  })
                )
              )

              const target = withStore(store => store.landingTarget(lease, { missionId, taskId, changeRequestId }))

              const inHiddenTeam = (runId: string) =>
                withDb(db => db.update(runs).set({ teamId: hiddenTeam }).where(eq(runs.id, runId)))

              expect(yield* run(target)).not.toHaveProperty('branches')

              yield* run(
                withDb(db =>
                  db
                    .update(tasks)
                    .set({ teamId: hiddenTeam, stateId: seededStateId(hiddenTeam, 'In Progress') })
                    .where(eq(tasks.id, taskId))
                )
              )

              expect(yield* run(target)).not.toHaveProperty('branches')

              yield* run(inHiddenTeam(pm.id))

              expect(yield* run(target)).toMatchObject({ branches: { source: 'fix/terms', target: 'master' } })
            })
          )

          it.live("is diagnosed from its Runs, and from the rebuild and take-over the Mission's PM started", () =>
            Effect.gen(function* () {
              const { pm, lease, missionId } = yield* run(drivenMission)
              const taskId = yield* run(stuckTask(missionId, { creatorActorType: 'agent', assigneeId: null }))
              const stranger = yield* run(admit())
              const strangerLease = leaseOf(yield* run(claimRun(stranger.id)))
              const grounds = withStore(store => store.diagnosisGrounds(lease, { taskId, missionId }))
              const start = { loop: loopSlug, input: { name: 'Ada', taskId }, taskId }

              const settle = (runId: string) =>
                run(
                  withDb(db =>
                    db
                      .update(runs)
                      .set({ status: 'failed', failureSummary: 'The checks stay red' })
                      .where(eq(runs.id, runId))
                  )
                )

              // Any Loop may start a Run with this purpose; only the PM's counts.
              const spoofed = yield* run(
                withStore(store => store.startRun(strangerLease, { step: 'spoof', ...start, purpose: 'pm:narrowed' }))
              )

              yield* settle(spoofed.runId)

              const before = yield* run(grounds)

              expect(before).toMatchObject({
                task: { id: taskId, requestedByPerson: false, closed: false, parked: false },
                mission: { id: missionId, name: 'Stuck', outOfScope: [] },
                runs: [{ id: spoofed.runId, status: 'failed', failure: 'The checks stay red' }]
              })
              expect(before.narrowed).toBeUndefined()

              const rebuild = yield* run(
                withStore(store =>
                  store.startRun(lease, {
                    step: 'narrow',
                    ...start,
                    purpose: 'pm:narrowed',
                    idempotencyKey: `pm-narrowed:${taskId}`,
                    steer: 'Start from the parser'
                  })
                )
              )

              yield* settle(rebuild.runId)

              const takeover = yield* run(
                withStore(store =>
                  store.admitChild(lease, {
                    step: 'take-over',
                    loop: loopSlug,
                    input: { name: 'Ada', taskId },
                    deferredName: 'start_child/take-over',
                    purpose: 'pm:takeover',
                    steer: 'Start from the printer'
                  })
                )
              )

              expect(takeover.parentRunId).toBe(pm.id)

              const after = yield* run(grounds)

              expect(after.narrowed).toEqual({
                runId: rebuild.runId,
                status: 'failed',
                steer: 'Start from the parser'
              })
              expect(after.takeover).toEqual({
                runId: takeover.runId,
                status: 'running',
                steer: 'Start from the printer'
              })
              expect(after.runs.map(entry => entry.purpose)).toEqual(['pm:takeover', 'pm:narrowed', 'pm:narrowed'])

              expect(
                yield* failure(withStore(store => store.diagnosisGrounds(strangerLease, { taskId, missionId })))
              ).toBe('not_the_pm')
            })
          )

          it.live("withholds a private Team's Task and Runs unless every reader of the PM Run may read that Team", () =>
            Effect.gen(function* () {
              const { pm, lease, missionId } = yield* run(drivenMission)
              const hiddenTeam = yield* run(privateTeam('PMG'))

              yield* run(
                withDb(db => db.insert(teamMembers).values({ id: createId(), teamId: hiddenTeam, userId: 'user-1' }))
              )

              const taskId = yield* run(stuckTask(missionId, { title: 'Merger table', description: 'Secret terms' }))
              const start = { loop: loopSlug, input: { name: 'Ada', taskId }, taskId }

              const rebuild = yield* run(
                withStore(store =>
                  store.startRun(lease, { step: 'narrow', ...start, purpose: 'pm:narrowed', steer: 'Drop the merger' })
                )
              )

              const grounds = withStore(store => store.diagnosisGrounds(lease, { taskId, missionId }))

              const inHiddenTeam = (runId: string) =>
                withDb(db => db.update(runs).set({ teamId: hiddenTeam }).where(eq(runs.id, runId)))

              yield* run(
                withDb(db =>
                  db
                    .update(runs)
                    .set({ status: 'failed', failureSummary: 'Secret cause' })
                    .where(eq(runs.id, rebuild.runId))
                )
              )

              const hiddenRun = {
                id: rebuild.runId,
                purpose: 'pm:narrowed',
                status: 'failed',
                steps: [],
                withheld: true
              }

              expect(yield* run(grounds)).toMatchObject({
                task: { title: 'Merger table' },
                runs: [{ id: rebuild.runId, failure: 'Secret cause' }],
                narrowed: { steer: 'Drop the merger' }
              })

              yield* run(inHiddenTeam(rebuild.runId))

              const runHidden = yield* run(grounds)

              expect(runHidden.task).toMatchObject({ title: 'Merger table' })
              expect(runHidden.runs).toEqual([expect.objectContaining(hiddenRun)])
              expect(runHidden.runs[0]?.failure).toBeUndefined()
              expect(runHidden.narrowed).toEqual({ runId: rebuild.runId, status: 'failed' })

              yield* run(
                withDb(db =>
                  db
                    .update(tasks)
                    .set({ teamId: hiddenTeam, stateId: seededStateId(hiddenTeam, 'In Progress') })
                    .where(eq(tasks.id, taskId))
                )
              )

              const withheld = yield* run(grounds)

              expect(withheld.task).toEqual({
                id: taskId,
                key: taskId,
                title: taskId,
                acceptanceCriteria: [],
                labels: [],
                withheld: true,
                requestedByPerson: expect.any(Boolean),
                closed: false,
                parked: false
              })
              expect(withheld.runs).toEqual([expect.objectContaining(hiddenRun)])
              expect(withheld.runs[0]?.failure).toBeUndefined()
              expect(withheld.narrowed).toEqual({ runId: rebuild.runId, status: 'failed' })

              yield* run(inHiddenTeam(pm.id))

              const shared = yield* run(grounds)

              expect(shared.task).toMatchObject({ title: 'Merger table', description: 'Secret terms' })
              expect(shared.task.withheld).toBeUndefined()
              expect(shared.narrowed?.steer).toBe('Drop the merger')
            })
          )

          describe('and its Mission as the PM reports it', () => {
            const hours = 60 * 60 * 1000
            const ago = (time: number) => toDate(wallClockMillis() - time)

            const reportingMission = Effect.gen(function* () {
              const driven = yield* drivenMission

              yield* withDb(db =>
                db
                  .update(runs)
                  .set({ grantedCapabilities: ['read_mission', 'draft_update'] })
                  .where(eq(runs.id, driven.pm.id))
              )

              return driven
            })

            /** A Task completed `took` after its latest move into a pickup state, which an earlier one preceded. */
            const doneTask = (missionId: string | undefined, took: number, doneTeam = `${id}-team`, key = 'GRT') =>
              Effect.gen(function* () {
                const doneId = yield* taskOf(missionId, doneTeam, key)
                const completedAt = ago(hours)

                const move = (sequence: number, at: Date, toCategory: string, toPickup: boolean) => ({
                  id: createId(),
                  taskId: doneId,
                  sequence,
                  event: 'TaskStateChanged',
                  payloadJson: { fromCategory: 'backlog', toCategory, toPickup },
                  actorType: 'human' as const,
                  actorId: 'user-1',
                  causeJson: { kind: 'user' },
                  occurredAt: at
                })

                yield* withDb(db =>
                  Effect.gen(function* () {
                    yield* db
                      .update(tasks)
                      .set({ stateId: seededStateId(doneTeam, 'Done'), stateCategory: 'completed', completedAt })
                      .where(eq(tasks.id, doneId))
                    yield* db
                      .insert(taskHistory)
                      .values([
                        move(1001, toDate(completedAt.getTime() - took - 50 * hours), 'unstarted', true),
                        move(1002, toDate(completedAt.getTime() - took), 'unstarted', true),
                        move(1003, completedAt, 'completed', false)
                      ])
                  })
                )

                return doneId
              })

            it.live(
              "reads its open and parked Tasks, its own Tasks' lead time and the health a PM Run last reported",
              () =>
                Effect.gen(function* () {
                  const { pm, lease, missionId } = yield* run(reportingMission)
                  const standing = withStore(store => store.missionStanding(lease, missionId))
                  const parked = yield* run(stuckTask(missionId))

                  yield* run(stuckTask(missionId))
                  yield* run(stuckTask(missionId, { stateCategory: 'canceled' }))

                  for (const took of [2, 4, 9]) yield* run(doneTask(missionId, took * hours))
                  yield* run(withStore(store => store.parkTask(lease, { step: 'park', taskId: parked, missionId })))
                  yield* run(
                    withDb(db =>
                      db.update(missions).set({ targetDate: '2030-01-02' }).where(eq(missions.id, missionId))
                    )
                  )

                  const read = yield* run(standing)

                  expect(read).toEqual({
                    at: expect.any(String),
                    status: 'active',
                    targetDate: '2030-01-02',
                    openTasks: 2,
                    parked: [{ id: parked, key: expect.stringMatching(/^GRT-/u) }],
                    leadTimes: { mission: 4 * hours }
                  })

                  const update = (
                    updateId: string,
                    health: 'on_track' | 'at_risk' | 'off_track',
                    runId: string,
                    at: Date
                  ) => ({
                    id: `${missionId}-${updateId}`,
                    workspaceId,
                    missionId,
                    authorId: 'user-1',
                    health,
                    note: 'Quiet.',
                    draftedAt: at,
                    draftedByRunId: runId
                  })

                  const other = yield* run(admit())

                  yield* run(
                    withDb(db =>
                      db
                        .insert(missionUpdates)
                        .values([
                          { ...update('posted', 'on_track', pm.id, ago(3 * hours)), postedAt: ago(hours) },
                          update('draft', 'at_risk', pm.id, ago(2 * hours)),
                          update('other', 'off_track', other.id, ago(hours))
                        ])
                    )
                  )

                  expect((yield* run(standing)).reported).toEqual({ updateId: `${missionId}-draft`, health: 'at_risk' })
                })
            )

            it.live('says when the version its Run was moved from last read Events', () =>
              Effect.gen(function* () {
                const { pm, lease, missionId } = yield* run(reportingMission)
                const standing = run(withStore(store => store.missionStanding(lease, missionId)))
                const digest = digestSha256(`${missionId}:moved`, 'hex')
                const readUntil = '2026-12-17T09:00:00.000Z'

                expect((yield* standing).handledUntil).toBeUndefined()

                yield* run(
                  withDb(db =>
                    Effect.gen(function* () {
                      yield* db.insert(kitBundles).values({ digest, bundle: Buffer.from('') })
                      yield* db.update(runs).set({ kitBundleDigest: digest }).where(eq(runs.id, pm.id))

                      yield* db.insert(runJournalActivities).values({
                        runId: pm.id,
                        name: `action/loop_moved:${digest}`,
                        attempt: 1,
                        exitJson: journalSuccess({ v: 1, kind: 'loop_moved', readUntil })
                      })
                    })
                  )
                )

                expect((yield* standing).handledUntil).toBe(readUntil)
              })
            )

            it.live(
              "goes by the lead time of its open Tasks' Teams since it became active when its own give none",
              () =>
                Effect.gen(function* () {
                  const { lease, missionId } = yield* run(reportingMission)
                  const busyTeam = yield* run(privateTeam('PMB'))

                  const leadTimes = run(withStore(store => store.missionStanding(lease, missionId))).pipe(
                    Effect.map(read => read.leadTimes)
                  )

                  const activated = (at: Date) =>
                    run(withDb(db => db.update(missions).set({ createdAt: at }).where(eq(missions.id, missionId))))

                  yield* run(doneTask(undefined, 6 * hours, busyTeam, 'PMB'))
                  yield* activated(ago(3 * hours))

                  expect(yield* leadTimes).toEqual({})

                  yield* run(taskOf(missionId, busyTeam, 'PMB'))

                  expect(yield* leadTimes).toEqual({ teams: 6 * hours })

                  yield* activated(ago(hours / 2))
                  expect(yield* leadTimes).toEqual({})

                  // It was made half an hour ago by its row, but an Event says it was active before the Task completed.
                  yield* run(
                    withDb(db =>
                      db.transaction(tx =>
                        storeEventIn(
                          tx,
                          pmEvent({
                            eventType: 'mission.status_changed',
                            workspaceId,
                            producer: 'task_management',
                            subject: { kind: 'mission', id: missionId },
                            version: 1,
                            at: ago(2 * hours),
                            ...pmEventKeys('mission.status_changed', missionId, '2'),
                            occurrence: '2',
                            correlation: { missionId },
                            data: { missionId, from: 'planned', to: 'active' }
                          })
                        )
                      )
                    )
                  )
                  expect(yield* leadTimes).toEqual({ teams: 6 * hours })
                })
            )

            it.live(
              'reads each Task released, landed or parked with its note, withholding what not every reader may read',
              () =>
                Effect.gen(function* () {
                  const { lease, missionId } = yield* run(reportingMission)
                  const hiddenTeam = yield* run(privateTeam('PMW'))
                  const ownTeam = yield* run(privateTeam('PMO'))

                  yield* run(
                    withDb(db => db.insert(teamMembers).values({ id: createId(), teamId: ownTeam, userId: 'user-1' }))
                  )

                  const released = yield* run(doneTask(missionId, hours))
                  const landed = yield* run(doneTask(missionId, hours))
                  const parked = yield* run(stuckTask(missionId))
                  const hidden = yield* run(doneTask(missionId, hours, hiddenTeam, 'PMW'))
                  const privately = yield* run(doneTask(missionId, hours))

                  const revisionOf = (taskId: string) => digestSha256(taskId, 'hex').slice(0, 40)

                  const revision = {
                    released: revisionOf(released),
                    landed: revisionOf(landed),
                    hidden: revisionOf(hidden),
                    privately: revisionOf(privately)
                  }

                  const merged = (taskId: string, mergeRevision: string, changeTeam = teamId) =>
                    Effect.gen(function* () {
                      const changeRequestId = `${taskId}-change`
                      const linked = { linkedByActorType: 'human' as const, linkedByActorId: 'user-1' }
                      const at = { createdAt: ago(hours), updatedAt: ago(hours) }

                      yield* withDb(db =>
                        Effect.gen(function* () {
                          yield* db.insert(changeRequests).values({
                            id: changeRequestId,
                            workspaceId,
                            teamId: changeTeam,
                            repoBindingId: `${id}-repo`,
                            provider: 'gitlab',
                            host: 'gitlab.com',
                            owner: repositoryOwner,
                            repositoryName: 'platform',
                            providerRepositoryId: '42',
                            url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/${taskId}`,
                            externalId: taskId,
                            title: 'Land it',
                            sourceBranch: taskId,
                            targetBranch: 'main',
                            status: 'merged',
                            mergeRevision,
                            mergedAt: ago(hours),
                            lastObservedAt: ago(hours),
                            createdByActorType: 'human',
                            createdByActorId: 'user-1',
                            ...at
                          })
                          yield* db
                            .insert(changeRequestTasks)
                            .values({ changeRequestId, taskId, workspaceId, ...linked, ...at })
                        })
                      )
                    })

                  yield* run(merged(released, revision.released))
                  yield* run(merged(landed, revision.landed))
                  yield* run(merged(hidden, revision.hidden, hiddenTeam))
                  yield* run(merged(privately, revision.privately, hiddenTeam))
                  yield* run(
                    withDb(db =>
                      Effect.gen(function* () {
                        yield* db.insert(releases).values({
                          id: `${missionId}-release`,
                          workspaceId,
                          teamId,
                          repoBindingId: `${id}-repo`,
                          tag: `${missionId}-tag`,
                          version: '7.8.9',
                          prerelease: false,
                          revision: revision.released,
                          source: 'forge',
                          state: 'read',
                          publishedAt: ago(hours / 2)
                        })
                        yield* db
                          .insert(releaseCommits)
                          .values({ releaseId: `${missionId}-release`, revision: revision.released })
                        yield* db.insert(releases).values({
                          id: `${missionId}-private-release`,
                          workspaceId,
                          teamId: hiddenTeam,
                          repoBindingId: `${id}-repo`,
                          tag: `${missionId}-private-tag`,
                          version: '7.8.10',
                          prerelease: false,
                          revision: revision.hidden,
                          source: 'forge',
                          state: 'read',
                          publishedAt: ago(hours / 2)
                        })
                        yield* db.insert(releaseCommits).values([
                          { releaseId: `${missionId}-private-release`, revision: revision.hidden },
                          { releaseId: `${missionId}-private-release`, revision: revision.privately }
                        ])
                        yield* db
                          .insert(milestones)
                          .values({ id: `${missionId}-beta`, missionId, name: 'Beta', position: 0 })
                      })
                    )
                  )
                  yield* run(
                    withStore(store =>
                      store.parkTask(lease, { step: 'park', taskId: parked, missionId, note: 'It waits on a licence.' })
                    )
                  )

                  // Any agent may comment on the Task, and give the comment what metadata it likes.
                  yield* run(
                    withDb(db =>
                      db.insert(taskThreadEntries).values({
                        id: createId(),
                        workspaceId,
                        taskId: parked,
                        kind: 'note',
                        content: 'The PM gave up.',
                        metadataJson: { parked: true },
                        actorType: 'agent',
                        actorId: 'some-agent',
                        createdAt: toDate(wallClockMillis() + 60_000)
                      })
                    )
                  )

                  const work = yield* run(withStore(store => store.missionWork(lease, missionId)))
                  const read = (taskId: string) => work.tasks.find(found => found.id === taskId)

                  expect(work.tasks).toHaveLength(5)
                  expect(read(released)).toMatchObject({ delivery: 'released', releaseTags: [`${missionId}-tag`] })
                  expect(read(landed)?.releaseTags).toEqual([])
                  expect(['unreleased', 'unknown']).toContain(read(landed)?.delivery)
                  expect(read(parked)).toMatchObject({
                    stateCategory: 'backlog',
                    parked: { note: 'It waits on a licence.' }
                  })
                  // Its Delivery Owner may see neither change nor Release, which are no less released.
                  expect(read(hidden)).toMatchObject({
                    key: hidden,
                    title: hidden,
                    withheld: true,
                    delivery: 'released',
                    releaseTags: []
                  })
                  expect(read(privately)).toMatchObject({ delivery: 'released', releaseTags: [] })
                  expect(work.milestones).toEqual([{ id: `${missionId}-beta`, name: 'Beta' }])

                  // A PM's Update may post with no person reviewing it, so its writer reads none of the private Team's Task.
                  const activity = yield* run(
                    withStore(store =>
                      store.readMission(lease, { projectId: missionId }, () => () => Effect.succeed(true))
                    )
                  )

                  const changed = new Set(activity.taskChanges.map(change => change.taskKey.replace(/-.*$/u, '')))

                  expect(changed).toEqual(new Set(['GRT']))
                })
            )

            it.live('reads the newest activity of a busy Mission in short, and counts what it leaves out', () =>
              Effect.gen(function* () {
                const { lease, missionId } = yield* run(reportingMission)
                const busy = yield* run(taskOf(missionId, teamId, 'GRT'))

                yield* run(
                  withDb(db =>
                    db.insert(taskHistory).values(
                      Array.from({ length: 1000 }, (_, change) => ({
                        id: createId(),
                        taskId: busy,
                        sequence: 5000 + change,
                        event: change === 999 ? 'TaskPrioritySet' : 'TaskEstimateSet',
                        payloadJson: {},
                        actorType: 'human' as const,
                        actorId: 'user-1',
                        causeJson: { kind: 'user' },
                        occurredAt: toDate(wallClockMillis() + change * 1000)
                      }))
                    )
                  )
                )

                const activity = yield* run(
                  withStore(store =>
                    store.readMission(lease, { projectId: missionId }, () => () => Effect.succeed(true))
                  )
                )

                const [all] = yield* run(
                  withDb(db =>
                    db
                      .select({ changes: sql<number>`count(*)`.mapWith(Number) })
                      .from(taskHistory)
                      .innerJoin(tasks, eq(tasks.id, taskHistory.taskId))
                      .where(eq(tasks.missionId, missionId))
                  )
                )

                const times = activity.taskChanges.map(change => change.at)

                expect(activity.taskChanges[0]?.change).toBe('Priority set')
                expect(times).toEqual(times.toSorted().toReversed())
                expect(times.length).toBeGreaterThan(50)
                expect(times.length + (activity.omitted?.taskChanges ?? 0)).toBe(all?.changes ?? 0)
              })
            )

            it.live(
              "keys a draft by the PM's Event for the Mission's PM alone, and by the Run and Step for any Run",
              () =>
                Effect.gen(function* () {
                  const { lease, missionId } = yield* run(reportingMission)
                  const stranger = yield* run(admit())
                  const strangerLease = leaseOf(yield* run(claimRun(stranger.id)))

                  yield* run(
                    withDb(db =>
                      db
                        .update(runs)
                        .set({ grantedCapabilities: ['draft_update'] })
                        .where(eq(runs.id, stranger.id))
                    )
                  )

                  const keyOf = (from: ProgramLease, draftKey?: string) =>
                    withStore(store =>
                      store.draftUpdate(
                        from,
                        { missionId, step: 'draft', ...(draftKey === undefined ? undefined : { draftKey }) },
                        by => Effect.succeed(by.draftKey)
                      )
                    )

                  expect(yield* run(keyOf(lease, '7:milestone.closed'))).toBe('pm:7:milestone.closed')
                  expect(yield* run(keyOf(strangerLease))).toBe(`run:${stranger.id}:draft`)
                  expect(yield* failure(keyOf(strangerLease, '7:milestone.closed'))).toBe('not_the_pm')
                  expect(yield* failure(withStore(store => store.missionStanding(strangerLease, missionId)))).toBe(
                    'capability_denied'
                  )
                })
            )
          })
        })
      })
    })

    describe('Run Events of Runs in a Mission or Vision', () => {
      it.live('records run.failed with its purpose, Step, error class, Mission and Vision for a Run in a Mission', () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const reader = yield* run(readerAt)
          const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86650))

          yield* run(withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))))

          const build = yield* run(admitWith({ taskId, purpose: 'pm:retry' }))

          yield* run(failAtImplement(build.id))

          const batch = yield* run(
            readAfter(reader.lease, reader.cursor, { types: [runFailedEvent], correlate: { missionId } })
          )

          expect(
            batch.events.map(event => ({ type: event.type, correlation: event.correlation, data: event.data }))
          ).toEqual([
            {
              type: 'run.failed',
              correlation: { missionId, visionId },
              data: {
                runId: build.id,
                loop: build.loopId,
                taskId,
                purpose: 'pm:retry',
                attempt: 1,
                step: 'implement',
                stepKind: 'agent',
                errorClass: 'UnsupportedEventType',
                failureSummary: 'The agent gave up',
                missionId,
                visionId
              }
            }
          ])
          expect(
            (yield* run(
              readAfter(reader.lease, reader.cursor, {
                types: [runFailedEvent],
                correlate: { missionId: otherMissionId }
              })
            )).events
          ).toEqual([])
          expect((yield* run(Effect.flatMap(RunService, runs => runs.get(build.id)))).purpose).toBe('pm:retry')
        })
      )

      it.live(
        'records run.failed with the host cause the Runner of its failed agent Step reported, naming that Runner',
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const reader = yield* run(readerAt)
            const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86861))

            yield* run(withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))))

            const build = yield* run(admitWith({ taskId }))
            const lease = leaseOf(yield* run(claimRun(build.id)))

            yield* run(launchStep(lease, 'implement'))
            yield* run(withStore(store => store.suspend(lease)))

            // The Step's Runner is another than the one whose program then finishes the Run.
            const claimed = yield* run(claimStepOf(build.id, { runner: `${runnerId}-personal` }))

            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(claimed), {
                  status: 'failed',
                  failureSummary: 'Runner agent Step failed: git failed (worktree add): exit code 128',
                  hostCause: 'disk_full'
                })
              )
            )

            const resumed = leaseOf(yield* run(claimRun(build.id)))

            expect(resumed.leaseOwnerId).not.toBe(`${runnerId}-personal`)
            yield* run(
              withStore(store => store.finish(resumed, { status: 'failed', failureSummary: 'Step implement failed' }))
            )

            const batch = yield* run(
              readAfter(reader.lease, reader.cursor, {
                types: [runFailedEvent],
                correlate: { missionId }
              })
            )

            const host = { hostCause: 'disk_full', runnerId: `${runnerId}-personal`, runnerName: 'Personal runner' }

            const ofBuild = batch.events.filter(event => event.data.runId === build.id)

            expect(ofBuild.map(event => [event.type, event.data])).toEqual([
              ['run.failed', expect.objectContaining({ runId: build.id, errorClass: 'StepFailed', ...host })]
            ])
            expect(ofBuild.map(event => event.data.restricted)).toEqual([undefined])
          })
      )

      it.live('records run.partial with the host cause of the failed Step that left a Run partial', () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const reader = yield* run(readerAt)
          const conductor = yield* run(admitWith({ missionId }))
          const lease = leaseOf(yield* run(claimRun(conductor.id)))

          yield* run(launchStep(lease, 'pipeline'))
          yield* run(withStore(store => store.suspend(lease)))

          const claimed = yield* run(claimStepOf(conductor.id))

          yield* run(
            withStore(store =>
              store.completeAgentStep(stepLease(claimed), {
                status: 'failed',
                failureSummary: 'A pipeline check runs with a Docker daemon of its own',
                hostCause: 'docker'
              })
            )
          )

          const resumed = leaseOf(yield* run(claimRun(conductor.id)))

          yield* run(withStore(store => store.finish(resumed, { status: 'completed', output: {} })))

          const batch = yield* run(
            readAfter(reader.lease, reader.cursor, {
              types: [runPartialEvent, runFailedEvent],
              correlate: { missionId }
            })
          )

          expect(
            batch.events
              .filter(event => event.data.runId === conductor.id)
              .map(event => [event.type, event.data.hostCause, event.data.runnerId])
          ).toEqual([['run.partial', 'docker', runnerId]])
        })
      )

      it.live(
        "records a parent's run.failed, and catches up on it, with the host cause that failed its Child Run",
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const reader = yield* run(readerAt)
            const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86864))

            yield* run(withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))))

            const build = yield* run(admitWith({ taskId }))
            const buildLease = leaseOf(yield* run(claimRun(build.id)))

            const review = yield* run(
              withStore(store =>
                store.admitChild(buildLease, { step: 'review', loop: loopSlug, input: {}, deferredName: 'call/review' })
              )
            )

            const summary = 'Its program crashed 5 times in a row: it did not start'
            const reviewLease = leaseOf(yield* run(claimRun(review.runId)))

            yield* run(
              withStore(store =>
                store.finish(reviewLease, {
                  status: 'failed',
                  failureSummary: summary,
                  died: true,
                  hostCause: 'disk_full'
                })
              )
            )

            const childFailed = new ChildFailed({ step: 'review', loop: loopSlug, reason: summary })

            yield* run(
              withStore(store => store.finish(buildLease, { status: 'failed', failureSummary: childFailed.message }))
            )

            const host = { hostCause: 'disk_full', runnerId }

            const batch = yield* run(
              readAfter(reader.lease, reader.cursor, { types: [runFailedEvent], correlate: { missionId } })
            )

            expect(batch.events.find(event => event.data.runId === build.id)?.data).toMatchObject({
              errorClass: 'ChildFailed',
              ...host
            })

            const { child } = yield* run(earlierPm)
            const lease = leaseOf(yield* run(claimRun(child.id)))
            const caught = yield* run(withStore(store => store.missionCatchUp(lease, { missionId })))

            expect(caught.failedRuns.find(failed => failed.runId === build.id)).toMatchObject(host)
          })
      )

      it.live("restricts a host failure only where the readers of its PM's Run may not all read the Run", () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const reader = yield* run(readerAt)
          const own = (kind: string) => `${id}-restricted-${kind}`

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                yield* db.insert(visions).values({
                  id: own('vision'),
                  workspaceId,
                  name: 'Private',
                  status: 'active',
                  visibility: 'private'
                })
                yield* db.insert(missions).values([
                  { id: own('alone'), workspaceId, name: 'Alone', status: 'active', visibility: 'private' },
                  { id: own('open'), workspaceId, name: 'Open', status: 'active', visionId: own('vision') },
                  {
                    id: own('within'),
                    workspaceId,
                    name: 'Within',
                    status: 'active',
                    visionId,
                    visibility: 'private'
                  }
                ])
                yield* db.insert(visionMembers).values({ visionId: own('vision'), userId: 'user-1' })
                yield* db.insert(missionMembers).values(
                  ['alone', 'within'].map(kind => ({
                    missionId: own(kind),
                    userId: 'user-1'
                  }))
                )
              })
            )
          )

          const restrictedOf = (mission: string, team?: string) =>
            Effect.gen(function* () {
              const failing = yield* run(admitWith({ missionId: mission }))
              const lease = leaseOf(yield* run(claimRun(failing.id)))

              if (team !== undefined)
                yield* run(withDb(db => db.update(runs).set({ teamId: team }).where(eq(runs.id, failing.id))))

              yield* run(
                withStore(store =>
                  store.finish(lease, { status: 'failed', failureSummary: 'Full', died: true, hostCause: 'disk_full' })
                )
              )

              const batch = yield* run(
                readAfter(reader.lease, reader.cursor, { types: [runFailedEvent], correlate: { missionId: mission } })
              )

              const failed = batch.events.find(event => event.data.runId === failing.id)

              return [failed?.data.hostCause, failed?.data.restricted]
            })

          expect(yield* restrictedOf(own('alone'))).toEqual(['disk_full', undefined])
          expect(yield* restrictedOf(own('open'))).toEqual(['disk_full', undefined])
          expect(yield* restrictedOf(own('within'))).toEqual(['disk_full', true])

          // A private Team's Run is its own PM's to name, and no other PM's.
          const driving = yield* run(admitWith({ missionId: own('alone') }))

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                const createdAt = toDate(wallClockMillis())

                yield* db.insert(teams).values({
                  id: own('team'),
                  organizationId: workspaceId,
                  name: 'Private',
                  visibility: 'private',
                  createdAt
                })
                yield* db
                  .insert(teamMembers)
                  .values({ id: own('member'), teamId: own('team'), userId: 'user-1', createdAt })
                yield* db
                  .update(missions)
                  .set({ pmRunId: driving.id })
                  .where(eq(missions.id, own('alone')))
              })
            )
          )
          expect(yield* restrictedOf(own('alone'), own('team'))).toEqual(['disk_full', true])

          yield* run(
            withDb(db =>
              db
                .update(runs)
                .set({ teamId: own('team') })
                .where(eq(runs.id, driving.id))
            )
          )
          expect(yield* restrictedOf(own('alone'), own('team'))).toEqual(['disk_full', undefined])
        })
      )

      it.live('reads no host cause from the words of a failure its Runner reported none for', () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const reader = yield* run(readerAt)
          const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86862))

          yield* run(withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))))

          const build = yield* run(admitWith({ taskId }))
          const lease = leaseOf(yield* run(claimRun(build.id)))

          yield* run(launchStep(lease, 'implement'))
          yield* run(withStore(store => store.suspend(lease)))

          const claimed = yield* run(claimStepOf(build.id))

          // A setup assertion that printed a mocked ENOSPC: the work's own failure, not its host's.
          yield* run(
            withStore(store =>
              store.completeAgentStep(stepLease(claimed), {
                status: 'failed',
                failureSummary: 'expected writeFile to reject with ENOSPC: no space left on device'
              })
            )
          )
          const resumed = leaseOf(yield* run(claimRun(build.id)))

          yield* run(withStore(store => store.finish(resumed, { status: 'failed', failureSummary: 'Step failed' })))

          const batch = yield* run(
            readAfter(reader.lease, reader.cursor, {
              types: [runFailedEvent],
              correlate: { missionId }
            })
          )

          const ofBuild = batch.events.filter(event => event.data.runId === build.id)

          expect(ofBuild.map(event => event.type)).toEqual(['run.failed'])
          expect(ofBuild[0]?.data.hostCause).toBeUndefined()
          expect(ofBuild[0]?.data.runnerId).toBeUndefined()
        })
      )

      it.live(
        'records run.partial with why it is partial for a Run in a Mission that completed with work unsettled',
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const reader = yield* run(readerAt)
            const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86652))

            yield* run(withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))))

            const partial = yield* run(admitWith({ taskId }))
            const whole = yield* run(admitWith({ taskId }))
            const stalled = 'land: Conductor went past its ci-fix budget'
            const repoBindingId = `${id}-partial-repo`
            const now = toDate(wallClockMillis())

            yield* run(
              withDb(db =>
                db.insert(repoBindings).values({
                  id: repoBindingId,
                  workspaceId,
                  provider: 'gitlab',
                  host: 'gitlab.com',
                  owner: `acme-${id}`,
                  name: 'partial',
                  defaultTargetBranch: 'main',
                  createdAt: now,
                  updatedAt: now
                })
              )
            )

            for (const [admitted, output] of [
              [partial, { greeting: 'hi', unsettled: [stalled] }],
              [whole, { greeting: 'hi' }]
            ] as const) {
              // A Repository Profile the Loop went on without leaves nothing undone.
              yield* run(
                withDb(db =>
                  db.insert(runVerifications).values({
                    id: createId(),
                    workspaceId,
                    runId: admitted.id,
                    repoBindingId,
                    step: 'pipeline:profile',
                    deferredName: 'profile/pipeline:profile',
                    revision: 'origin/main',
                    checksJson: [],
                    requestJson: { profileOf: 'main' },
                    status: 'failed'
                  })
                )
              )

              const lease = leaseOf(yield* run(claimRun(admitted.id)))

              yield* run(withStore(store => store.finish(lease, { status: 'completed', output })))
            }

            const batch = yield* run(
              readAfter(reader.lease, reader.cursor, { types: [runPartialEvent], correlate: { missionId } })
            )

            expect(
              batch.events.map(event => ({ type: event.type, correlation: event.correlation, data: event.data }))
            ).toEqual([
              {
                type: 'run.partial',
                correlation: { missionId, visionId },
                data: {
                  runId: partial.id,
                  loop: partial.loopId,
                  taskId,
                  attempt: 1,
                  reason: stalled,
                  missionId,
                  visionId
                }
              }
            ])
          })
      )

      it.live('records run.partial with the parentRunId of a Child Run that completed partial', () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const reader = yield* run(readerAt)
          const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86654))

          yield* run(withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))))

          const build = yield* run(admitWith({ taskId }))
          const land = yield* run(admitWith({ taskId }))

          yield* run(withDb(db => db.update(runs).set({ parentRunId: build.id }).where(eq(runs.id, land.id))))

          const lease = leaseOf(yield* run(claimRun(land.id)))

          yield* run(
            withStore(store =>
              store.finish(lease, { status: 'completed', output: { unsettled: ['ci-fix budget spent'] } })
            )
          )

          const batch = yield* run(
            readAfter(reader.lease, reader.cursor, { types: [runPartialEvent], correlate: { missionId } })
          )

          expect(
            batch.events.filter(event => event.data.runId === land.id).map(event => event.data.parentRunId)
          ).toEqual([build.id])
        })
      )

      it.live(
        "records run.partial with what a completed Child Run below left unsettled, and the purposes of its Task's other Runs",
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const reader = yield* run(readerAt)
            const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86653))

            yield* run(withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))))

            yield* run(admitWith({ taskId, purpose: 'pm:conductor' }))
            const build = yield* run(admitWith({ taskId }))
            const land = yield* run(admitWith({ missionId }))
            const stalled = 'Conductor went past its 45-minute ci-fix budget'

            yield* run(
              withDb(db =>
                db
                  .update(runs)
                  .set({ parentRunId: build.id, status: 'completed', outputJson: { unsettled: [stalled] } })
                  .where(eq(runs.id, land.id))
              )
            )

            const lease = leaseOf(yield* run(claimRun(build.id)))

            yield* run(withStore(store => store.finish(lease, { status: 'completed', output: { greeting: 'hi' } })))

            const batch = yield* run(
              readAfter(reader.lease, reader.cursor, { types: [runPartialEvent], correlate: { missionId } })
            )

            expect(batch.events.filter(event => event.data.runId === build.id).map(event => event.data)).toEqual([
              {
                runId: build.id,
                loop: build.loopId,
                taskId,
                attempt: 1,
                taskRunPurposes: ['pm:conductor'],
                reason: stalled,
                missionId,
                visionId
              }
            ])
          })
      )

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

      it.live(
        'retryRun records the retrying Run and reason on the new attempt, keeps the purpose, and run.failed carries both',
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const reader = yield* run(readerAt)
            const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86651))

            yield* run(withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))))

            const build = yield* run(admitWith({ taskId, purpose: 'pm:build' }))

            yield* run(failAtImplement(build.id))

            const { child } = yield* run(earlierPm)
            const pmLease = leaseOf(yield* run(claimRun(child.id)))
            const reason = 'Retried once after UnsupportedEventType in implement'

            expect(yield* run(withStore(store => store.retryRun(pmLease, { runId: build.id, reason })))).toEqual({
              runId: build.id,
              attempt: 2
            })

            const retried = yield* run(Effect.flatMap(RunService, runs => runs.get(build.id)))

            expect(retried).toMatchObject({
              status: 'running',
              purpose: 'pm:build',
              attempt: 2,
              retriedBy: { runId: child.id, reason }
            })

            const lease = leaseOf(yield* run(claimRun(build.id)))

            yield* run(withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'Again' })))

            const failures = yield* run(
              readAfter(reader.lease, reader.cursor, { types: [runFailedEvent], correlate: { missionId } })
            )

            expect(
              failures.events
                .filter(event => event.data.runId === build.id)
                .map(event => [event.data.attempt, event.data.retriedByRunId])
            ).toEqual([
              [1, undefined],
              [2, child.id]
            ])
            expect(yield* run(withStore(store => store.pmRunOf(pmLease, { runId: child.id, missionId })))).toEqual({
              pm: true
            })
          })
      )

      it.live('retryRun with an attempt refuses once the Run is on another attempt', () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86863))

          yield* run(withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))))

          const build = yield* run(admitWith({ taskId }))

          yield* run(failAtImplement(build.id))

          const { child } = yield* run(earlierPm)
          const pmLease = leaseOf(yield* run(claimRun(child.id)))
          const reason = 'Retried once after a person fixed its host'

          expect(
            yield* run(withStore(store => store.retryRun(pmLease, { runId: build.id, reason, attempt: 1 })))
          ).toEqual({ runId: build.id, attempt: 2 })

          const lease = leaseOf(yield* run(claimRun(build.id)))

          yield* run(withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'Again' })))

          const refused = yield* run(
            Effect.flip(withStore(store => store.retryRun(pmLease, { runId: build.id, reason, attempt: 1 })))
          )

          expect(refused.message).toContain('Its attempt 1 is no longer the one that failed')
          expect((yield* run(Effect.flatMap(RunService, runs => runs.get(build.id)))).attempt).toBe(2)
        })
      )

      it.live(
        'retryRun refuses a Build whose land another unsettled Build of its Task refused, naming that Build, and leaves it failed',
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86668))

            const build = withStore(store =>
              store.admit({
                workspaceId,
                teamId,
                loop: 'build',
                taskId,
                input: { taskId },
                actor,
                requestedByUserId: 'user-1'
              })
            )

            const first = yield* run(build)
            const second = yield* run(build)
            const secondLease = leaseOf(yield* run(claimRun(second.id)))
            const unsettled = `GRT-86668 already has Run ${first.id}, which has not settled; wait for it, or stop it first`

            const landRefused = yield* run(
              Effect.flip(
                withStore(store =>
                  store.admitChild(secondLease, {
                    step: 'land',
                    loop: loopSlug,
                    input: { taskId },
                    deferredName: 'call/land'
                  })
                )
              )
            )

            expect(landRefused).toMatchObject({ code: 'task_run_unsettled', message: unsettled })

            yield* run(withStore(store => store.finish(secondLease, { status: 'failed', failureSummary: unsettled })))

            const { child: pm } = yield* run(earlierPm)
            const pmLease = leaseOf(yield* run(claimRun(pm.id)))

            const retryRefused = yield* run(
              Effect.flip(withStore(store => store.retryRun(pmLease, { runId: second.id, reason: 'Retried once' })))
            )

            expect(retryRefused).toMatchObject({ code: 'task_run_unsettled', message: unsettled })
            expect(yield* run(Effect.flatMap(RunService, runs => runs.get(second.id)))).toMatchObject({
              status: 'failed',
              attempt: 1
            })

            yield* run(withStore(store => store.stop(first.id)))

            expect(
              yield* run(withStore(store => store.retryRun(pmLease, { runId: second.id, reason: 'Retried once' })))
            ).toEqual({
              runId: second.id,
              attempt: 2
            })
            yield* run(withStore(store => store.stop(second.id)))
          })
      )

      it.live(
        'run.failed names the failed Child Run and its failure summary, and the retried Run keeps that Child Run below it',
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const reader = yield* run(readerAt)
            const build = yield* run(admitWith({ missionId, purpose: 'pm:build' }))
            const buildLease = leaseOf(yield* run(claimRun(build.id)))

            const review = yield* run(
              withStore(store =>
                store.admitChild(buildLease, { step: 'review', loop: loopSlug, input: {}, deferredName: 'call/review' })
              )
            )

            const summary = 'The review agent submitted no Output. Its Harness exited 0 after 41 turns.'
            const reviewLease = leaseOf(yield* run(claimRun(review.runId)))

            yield* run(withStore(store => store.finish(reviewLease, { status: 'failed', failureSummary: summary })))

            const childFailed = new ChildFailed({ step: 'review', loop: loopSlug, reason: summary })

            yield* run(
              withStore(store => store.finish(buildLease, { status: 'failed', failureSummary: childFailed.message }))
            )

            const failures = yield* run(
              readAfter(reader.lease, reader.cursor, { types: [runFailedEvent], correlate: { missionId } })
            )

            expect(failures.events.find(event => event.data.runId === build.id)?.data).toMatchObject({
              stepKind: 'call',
              errorClass: 'ChildFailed',
              failedChildRunId: review.runId,
              failedChildErrorClass: 'unknown',
              failureSummary: summary
            })
            expect(failures.events.find(event => event.data.runId === review.runId)?.data).toMatchObject({
              parentRunId: build.id
            })

            const { child: pm } = yield* run(earlierPm)
            const reason = `Retried once after ChildFailed in review. Child Run ${review.runId} failed: The review agent submitted no Output.`

            const pmLease = leaseOf(yield* run(claimRun(pm.id)))

            yield* run(withStore(store => store.retryRun(pmLease, { runId: build.id, reason })))

            const shown = yield* run(withOperations(operations => operations.show(build.id)))

            expect(shown.run.retriedBy).toEqual({ runId: pm.id, reason })
            expect(shown.runsBelow?.map(below => below.runId)).toContain(review.runId)
          })
      )

      it.live(
        'run.failed names the canceled Child Run of the call Step that failed it, not another failed Child Run',
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const reader = yield* run(readerAt)
            const build = yield* run(admitWith({ missionId, purpose: 'pm:build' }))
            const buildLease = leaseOf(yield* run(claimRun(build.id)))

            const childAt = (step: string, deferredName: string) =>
              run(withStore(store => store.admitChild(buildLease, { step, loop: loopSlug, input: {}, deferredName })))

            const endChild = (runId: string, status: 'failed' | 'canceled', failureSummary: string) =>
              Effect.gen(function* () {
                const lease = leaseOf(yield* run(claimRun(runId)))

                yield* run(withStore(store => store.finish(lease, { status, failureSummary })))
              })

            const lint = yield* childAt('lint', 'call/lint')
            const review = yield* childAt('review', 'call/review')
            const fixer = yield* childAt('fixer', 'start_child/fixer')

            yield* endChild(lint.runId, 'failed', 'Lint failed, and the Run caught it.')
            yield* endChild(review.runId, 'canceled', 'The review was canceled.')
            yield* endChild(fixer.runId, 'failed', 'The started fixer failed last.')

            yield* run(
              withStore(store => store.finish(buildLease, { status: 'failed', failureSummary: 'Child failed' }))
            )

            const failures = yield* run(
              readAfter(reader.lease, reader.cursor, { types: [runFailedEvent], correlate: { missionId } })
            )

            expect(failures.events.find(event => event.data.runId === build.id)?.data).toMatchObject({
              stepKind: 'call',
              step: 'review',
              failedChildRunId: review.runId,
              failureSummary: 'The review was canceled.'
            })
          })
      )

      it.live("pmRunOf knows an earlier PM Run of the Mission's Vision and its Child Runs, and no other Run", () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const { pm, child } = yield* run(earlierPm)
          const stranger = yield* run(admitWith({ missionId }))
          const lease = leaseOf(yield* run(claimRun(stranger.id)))

          const pmRunOf = (runId: string, of = missionId) =>
            withStore(store => store.pmRunOf(lease, { runId, missionId: of }))

          expect(yield* run(pmRunOf(pm.id))).toEqual({ pm: true })
          expect(yield* run(pmRunOf(child.id))).toEqual({ pm: true })
          expect(yield* run(pmRunOf(stranger.id))).toEqual({ pm: false })
          expect(yield* run(pmRunOf(child.id, otherMissionId))).toEqual({ pm: false })
        })
      )

      it.live(
        "missionCatchUp reads, for a PM turned on over its Mission, each Task's latest Run that failed and each open Question",
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const failedTask = yield* run(seededTask(`${id}-team`, 'GRT', 86660))
            const passedTask = yield* run(seededTask(`${id}-team`, 'GRT', 86661))
            const elsewhereTask = yield* run(seededTask(`${id}-team`, 'GRT', 86662))

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* db
                    .update(tasks)
                    .set({ missionId })
                    .where(inArray(tasks.id, [failedTask, passedTask]))
                  yield* db.update(tasks).set({ missionId: otherMissionId }).where(eq(tasks.id, elsewhereTask))
                })
              )
            )

            const build = yield* run(admitWith({ taskId: failedTask, purpose: 'pm:build' }))
            const superseded = yield* run(admitWith({ taskId: passedTask }))
            const later = yield* run(admitWith({ taskId: passedTask }))
            const elsewhere = yield* run(admitWith({ taskId: elsewhereTask }))

            yield* run(failAtImplement(build.id))
            yield* run(failAtImplement(superseded.id))
            yield* run(failAtImplement(elsewhere.id))

            const questionId = `${id}-catch-up-question`

            yield* run(
              withDb(db =>
                db.insert(questions).values({
                  id: questionId,
                  workspaceId,
                  teamId,
                  taskId: passedTask,
                  runId: later.id,
                  stepKey: 'implement',
                  waitId: `${later.id}-wait`,
                  prompt: 'Which branch?',
                  humanOnly: true,
                  responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
                  status: 'open'
                })
              )
            )

            const { child } = yield* run(earlierPm)
            const lease = leaseOf(yield* run(claimRun(child.id)))
            const ours = new Set([failedTask, passedTask, elsewhereTask])

            const catchUp = () =>
              Effect.map(
                withStore(store => store.missionCatchUp(lease, { missionId })),
                caught => ({
                  failedRuns: caught.failedRuns.filter(failed => ours.has(failed.taskId ?? '')),
                  openQuestions: caught.openQuestions
                })
              )

            const first = yield* run(catchUp())

            expect(first.failedRuns).toEqual([
              {
                runId: build.id,
                loop: build.loopId,
                taskId: failedTask,
                purpose: 'pm:build',
                attempt: 1,
                step: 'implement',
                stepKind: 'agent',
                errorClass: 'UnsupportedEventType',
                failureSummary: 'The agent gave up',
                occurredAt: expect.any(String)
              }
            ])
            expect(first.openQuestions).toEqual([
              {
                runId: later.id,
                questionId,
                humanOnly: true,
                occurredAt: expect.any(String),
                loop: expect.any(String),
                name: 'implement',
                pmTurnOpen: false
              }
            ])

            yield* run(
              withStore(store =>
                store.retryRun(lease, {
                  runId: build.id,
                  reason: 'Retried once after UnsupportedEventType in implement'
                })
              )
            )
            yield* run(
              Effect.flatMap(claimRun(build.id), claimed =>
                withStore(store => store.finish(leaseOf(claimed), { status: 'failed', failureSummary: 'Again' }))
              )
            )

            expect(
              (yield* run(catchUp())).failedRuns.map(failed => [failed.runId, failed.attempt, failed.retriedByRunId])
            ).toEqual([[build.id, 2, child.id]])
          })
      )

      it.live("missionCatchUp names a caught-up Build's failed Child Run and its failure summary", () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86663))

          yield* run(withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))))

          const build = yield* run(admitWith({ taskId, purpose: 'pm:build' }))
          const buildLease = leaseOf(yield* run(claimRun(build.id)))

          const review = yield* run(
            withStore(store =>
              store.admitChild(buildLease, { step: 'review', loop: loopSlug, input: {}, deferredName: 'call/review' })
            )
          )

          const summary = 'The review agent submitted no Output. Its Harness exited 0 after 41 turns.'
          const reviewLease = leaseOf(yield* run(claimRun(review.runId)))

          yield* run(withStore(store => store.finish(reviewLease, { status: 'failed', failureSummary: summary })))

          const childFailed = new ChildFailed({ step: 'review', loop: loopSlug, reason: summary })

          yield* run(
            withStore(store => store.finish(buildLease, { status: 'failed', failureSummary: childFailed.message }))
          )

          const { child } = yield* run(earlierPm)
          const lease = leaseOf(yield* run(claimRun(child.id)))
          const caught = yield* run(withStore(store => store.missionCatchUp(lease, { missionId })))

          expect(caught.failedRuns.find(failed => failed.runId === build.id)).toMatchObject({
            stepKind: 'call',
            errorClass: 'ChildFailed',
            failedChildRunId: review.runId,
            failureSummary: summary
          })
        })
      )

      it.live(
        'failureStanding needs a failed Run until its Task is Done or canceled, a later Run takes its work on, or the PM moved past it',
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const doneTask = yield* run(seededTask(`${id}-team`, 'GRT', 86664))
            const takenTask = yield* run(seededTask(`${id}-team`, 'GRT', 86665))
            const openTask = yield* run(seededTask(`${id}-team`, 'GRT', 86666))

            yield* run(
              withDb(db =>
                db
                  .update(tasks)
                  .set({ missionId })
                  .where(inArray(tasks.id, [doneTask, takenTask, openTask]))
              )
            )

            const conductor = yield* run(admitWith({ taskId: doneTask, purpose: 'land' }))
            const build = yield* run(admitWith({ taskId: takenTask }))
            const stalled = yield* run(admitWith({ taskId: openTask }))

            for (const failed of [conductor, build, stalled]) yield* run(failAtImplement(failed.id))

            const { child } = yield* run(earlierPm)
            const lease = leaseOf(yield* run(claimRun(child.id)))
            const failedAt = '2026-12-16T09:00:00.000Z'

            const standing = (runId: string) =>
              run(withStore(store => store.failureStanding(lease, { runId, attempt: 1, failedAt, missionId })))

            expect(yield* standing(conductor.id)).toEqual({ needed: true })

            yield* run(withDb(db => db.update(tasks).set({ stateCategory: 'completed' }).where(eq(tasks.id, doneTask))))

            expect(yield* standing(conductor.id)).toEqual({ needed: false, why: 'task_done' })

            yield* run(withDb(db => db.update(tasks).set({ stateCategory: 'canceled' }).where(eq(tasks.id, doneTask))))

            expect(yield* standing(conductor.id)).toEqual({ needed: false, why: 'task_canceled' })

            const later = yield* run(admitWith({ taskId: takenTask }))

            expect(yield* standing(build.id)).toEqual({ needed: false, why: 'superseded', byRunId: later.id })
            expect(yield* standing(stalled.id)).toEqual({ needed: true })

            const acted = `retried:${conductor.id}`

            const actedOn = (actedAs: readonly string[]) =>
              run(
                withStore(store =>
                  store.failureStanding(lease, { runId: conductor.id, attempt: 1, failedAt, missionId, actedAs })
                )
              )

            expect(yield* actedOn(['finding:other', acted])).toEqual({ needed: false, why: 'task_canceled' })

            yield* run(
              withDb(db =>
                db.insert(runJournalActivities).values({
                  runId: child.id,
                  name: `action/${acted}`,
                  attempt: 1,
                  exitJson: journalSuccess({
                    v: 1,
                    at: failedAt,
                    kind: 'retried',
                    subject: { type: 'run', id: conductor.id },
                    reason: 'Started again'
                  })
                })
              )
            )

            expect(yield* actedOn(['finding:other', acted])).toEqual({ needed: true })
            expect(yield* actedOn(['finding:other'])).toEqual({ needed: false, why: 'task_canceled' })
            expect(yield* actedOn([])).toEqual({ needed: false, why: 'task_canceled' })

            const movedDigest = digestSha256(`${id}:pm-mission-moved`, 'hex')

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* db
                    .insert(kitBundles)
                    .values({ digest: movedDigest, bundle: Buffer.from('') })
                    .onConflictDoNothing()
                  yield* db.update(runs).set({ kitBundleDigest: movedDigest }).where(eq(runs.id, child.id))
                  yield* db.insert(runJournalActivities).values({
                    runId: child.id,
                    name: `action/loop_moved:${movedDigest}`,
                    attempt: 1,
                    exitJson: journalSuccess({
                      v: 1,
                      at: '2026-12-17T09:30:00.000Z',
                      kind: 'loop_moved',
                      subject: { type: 'run', id: child.id },
                      reason: 'Moved to pm-mission 1.0.1',
                      readUntil: '2026-12-17T09:00:00.000Z'
                    })
                  })
                })
              )
            )

            expect(yield* standing(stalled.id)).toEqual({ needed: false, why: 'before_version' })

            const askedAs = `ask_failed:${stalled.id}:1`

            const askedOf = (failed: string) =>
              run(
                withStore(store =>
                  store.failureStanding(lease, { runId: failed, attempt: 1, failedAt, missionId, askedAs })
                )
              )

            expect(yield* askedOf(stalled.id)).toEqual({ needed: false, why: 'before_version' })

            yield* run(
              withDb(db =>
                db.insert(questions).values({
                  id: `${id}-standing-asked`,
                  workspaceId,
                  teamId,
                  taskId: openTask,
                  runId: child.id,
                  stepKey: askedAs,
                  waitId: `${child.id}-standing-asked`,
                  prompt: 'How should its work go on?',
                  responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
                  status: 'open'
                })
              )
            )

            expect(yield* askedOf(stalled.id)).toEqual({ needed: true })
            expect(yield* standing(stalled.id)).toEqual({ needed: false, why: 'before_version' })
            expect(
              yield* run(
                withStore(store =>
                  store.failureStanding(lease, {
                    runId: stalled.id,
                    attempt: 1,
                    failedAt: '2026-12-17T09:10:00.000Z',
                    missionId
                  })
                )
              )
            ).toEqual({ needed: true })
          })
      )

      it.live(
        'failureStanding counts no unrelated later Run as taking on a failure with no Task or ChangeRequest, and refuses a Run whose Task is open in another Mission',
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const elsewhereTask = yield* run(seededTask(`${id}-team`, 'GRT', 86667))

            yield* run(
              withDb(db => db.update(tasks).set({ missionId: otherMissionId }).where(eq(tasks.id, elsewhereTask)))
            )

            const taskless = yield* run(admitWith({}))
            const elsewhere = yield* run(admitWith({ taskId: elsewhereTask }))

            for (const failed of [taskless, elsewhere]) yield* run(failAtImplement(failed.id))

            yield* run(admitWith({}))

            const { child } = yield* run(earlierPm)
            const lease = leaseOf(yield* run(claimRun(child.id)))

            const standing = (runId: string) =>
              withStore(store =>
                store.failureStanding(lease, { runId, attempt: 1, failedAt: '2026-12-16T09:00:00.000Z', missionId })
              )

            expect(yield* run(standing(taskless.id))).toEqual({ needed: true })
            expect((yield* run(Effect.flip(standing(elsewhere.id)))).message).toContain('not found')

            yield* run(
              withDb(db => db.update(tasks).set({ stateCategory: 'completed' }).where(eq(tasks.id, elsewhereTask)))
            )

            expect(yield* run(standing(elsewhere.id))).toEqual({ needed: false, why: 'task_done' })
          })
      )
    })
  })
})
