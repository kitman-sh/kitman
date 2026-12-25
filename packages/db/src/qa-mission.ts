import { runActorId, runFailedEvent, runPartialEvent, runQuestionAskedEvent, journalSuccess } from '@kitman/core'
import type { Event, PmFact } from '@kitman/core'
import { toDate } from '@kitman/core/time'
import { runEvent, storeEventIn, taskEvent } from '@kitman/application'
import { TasksDb } from '@kitman/tasks/infrastructure'
import { and, asc, eq, inArray, lt, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { activeMission, id, missionId, owner, platform, runId, taskId, visionId, workspaceId } from './qa-fixtures'
import { evidenceTask, failureReason, questionId, unsettledFinding } from './qa-runs'
import {
  eventDispatches,
  pmRuns,
  runJournalActivities,
  runs,
  taskHistory,
  tasks,
  visions,
  workflowStates
} from './schema'

const mission = missionId(activeMission)

const driver = runId('pm-mission')

const subjects = { missionId: mission, visionId }

type ActionFixture = {
  readonly name: string
  readonly kind: string
  readonly subject: { readonly type: 'mission' | 'task' | 'run'; readonly id: string }
  /** None on one from before facts, whose `reason` tells it. */
  readonly fact?: PmFact
  readonly reason?: string
}

const byOwner = { actor: { type: 'human', id: owner }, cause: { kind: 'person', userId: owner } } as const

const byPm = { actor: { type: 'agent', id: runActorId(driver) }, cause: { kind: 'run', runId: driver } } as const

/** Which of the Mission's Tasks move, in turn; each kind of move is a run of the same Event type by one actor. */
const passes = [
  { from: 'Triage', to: 'Backlog', of: (state: string) => state !== 'Triage', ...byOwner },
  { from: 'Backlog', to: 'Todo', of: (state: string) => state === 'Todo', ...byOwner },
  {
    from: 'Backlog',
    to: 'Ready for agents',
    of: (state: string) => ['Ready for agents', 'In Progress', 'In Review', 'Blocked'].includes(state),
    ...byPm
  },
  {
    from: 'Ready for agents',
    to: undefined,
    of: (state: string) => ['In Progress', 'In Review', 'Blocked'].includes(state),
    ...byOwner
  }
] as const

/** Turns the Vision's PM on, with the Events it read and what it did about them over the last days. */
export const seedMissionActivity = Effect.gen(function* () {
  const db = yield* TasksDb

  const [pm] = yield* db
    .select()
    .from(runs)
    .where(eq(runs.id, runId('pm')))

  if (pm === undefined) return yield* Effect.die('Missing the PM Run')

  yield* db.insert(pmRuns).values({
    runId: pm.id,
    workspaceId,
    visionId,
    startedBy: owner,
    idempotencyKey: id('run/pm/start'),
    startedAt: pm.createdAt
  })
  yield* db.update(visions).set({ pmRunId: pm.id }).where(eq(visions.id, visionId))

  let at = pm.createdAt.getTime()

  // Ends hours before now, whatever the number of moves.
  const next = () => toDate((at += 60 * 60_000))

  const journal = ({ name, reason = '', ...action }: ActionFixture, when: Date) =>
    db.insert(runJournalActivities).values({
      runId: driver,
      name: 'action/' + name,
      attempt: 1,
      exitJson: journalSuccess({ v: 1, at: when.toISOString(), reason, ...action }),
      createdAt: when
    })

  /** Records an Event as already taken in, so the worker starts no Loop from it, and that the PM read it. */
  const observe = (event: Event, when: Date, about: { readonly taskId?: string; readonly runId?: string }) =>
    Effect.gen(function* () {
      const stored = yield* storeEventIn(db, event)
      yield* db
        .update(eventDispatches)
        .set({ dispatchedAt: when, createdAt: when })
        .where(eq(eventDispatches.eventId, stored.id))
      yield* journal(
        {
          name: 'event:' + ++sequence,
          kind: event.eventType,
          subject: { type: 'mission', id: mission },
          fact: { kind: 'read', cause: { kind: 'event', eventType: event.eventType }, missionId: mission, ...about }
        },
        when
      )
    })

  let sequence = 0

  const states = yield* db.select().from(workflowStates).where(eq(workflowStates.teamId, platform))
  const stateNamed = (name: string) => states.find(state => state.name === name)

  const work = yield* db
    .select({ id: tasks.id, key: tasks.taskKey, number: tasks.number, stateId: tasks.stateId })
    .from(tasks)
    .where(and(eq(tasks.missionId, mission), lt(tasks.number, evidenceTask)))
    .orderBy(asc(tasks.number))

  const changes = new Map<string, number>()

  for (const pass of passes)
    for (const task of work) {
      const current = states.find(state => state.id === task.stateId)
      const from = stateNamed(pass.from)
      const to = pass.to === undefined ? current : stateNamed(pass.to)

      if (current === undefined || from === undefined || to === undefined)
        return yield* Effect.die('Unknown workflow state')

      if (!pass.of(current.name)) continue

      const when = next()
      const change = (changes.get(task.id) ?? 0) + 1
      const eventId = id('PLAT-' + task.number + '/change/' + change)

      changes.set(task.id, change)
      yield* db.insert(taskHistory).values({
        id: eventId,
        taskId: task.id,
        sequence: change,
        event: 'TaskStateChanged',
        payloadJson: {
          fromStateId: from.id,
          toStateId: to.id,
          fromCategory: from.category,
          toCategory: to.category,
          toPickup: to.name === 'Ready for agents'
        },
        actorType: pass.actor.type,
        actorId: pass.actor.id,
        causeJson: pass.cause,
        occurredAt: when
      })

      if (from.category !== to.category)
        yield* db
          .update(tasks)
          .set({ categorySince: when, updatedAt: sql`${tasks.updatedAt}` })
          .where(eq(tasks.id, task.id))

      if (pass.actor === byPm.actor)
        yield* journal(
          {
            name: 'released:1:' + task.id,
            kind: 'released',
            subject: { type: 'task', id: task.id },
            fact: {
              kind: 'released',
              taskId: task.id,
              fromStateId: from.id,
              toStateId: to.id,
              cause: { kind: 'nothing-blocks' }
            }
          },
          when
        )

      yield* observe(
        taskEvent({
          id: eventId,
          workspaceId,
          teamId: platform,
          taskId: task.id,
          eventType: 'task.state_changed',
          aggregateVersion: change + 1,
          data: {
            taskId: task.id,
            key: task.key,
            teamId: platform,
            stateCategory: to.category,
            fromStateId: from.id,
            toStateId: to.id
          },
          deduplicationScope: 'task_event',
          at: when,
          correlation: subjects
        }),
        when,
        { taskId: task.id }
      )
    }

  // From before facts, so a legacy action is seeded.
  yield* journal(
    {
      name: 'loop_moved:qa',
      kind: 'loop_moved',
      subject: { type: 'run', id: driver },
      reason: 'Moved to pm-mission 1.0.0, released after it started, at its next turn'
    },
    next()
  )

  const known = yield* db
    .select()
    .from(runs)
    .where(inArray(runs.id, [runId('failed'), runId('partial'), runId('needs-you')]))

  for (const [name, eventType, data, asked] of [
    [
      'partial',
      runPartialEvent,
      { reason: unsettledFinding },
      { task: 1048, ended: { kind: 'partial', summary: unsettledFinding }, cause: { kind: 'no-change-request' } }
    ],
    [
      'failed',
      runFailedEvent,
      { stepKind: 'agent', step: 'implemented/implement', errorClass: 'StepFailed', failureSummary: failureReason },
      {
        task: 1014,
        ended: {
          kind: 'failed',
          errorClass: 'StepFailed',
          step: 'implemented/implement',
          summary: failureReason
        },
        cause: { kind: 'again' }
      }
    ],
    ['needs-you', runQuestionAskedEvent, { questionId: questionId('needs-you') }, undefined]
  ] as const) {
    const run = known.find(row => row.id === runId(name))

    if (run === undefined) return yield* Effect.die('Missing the Run ' + name)
    const when = run.completedAt ?? run.updatedAt

    yield* observe(
      runEvent(run, {
        eventType,
        at: when,
        occurrence: String(run.attempt),
        subjects,
        data: { runId: run.id, loop: run.loopId, taskId: run.taskId, attempt: run.attempt, ...data, ...subjects }
      }),
      when,
      { runId: run.id }
    )

    if (asked !== undefined)
      yield* journal(
        {
          name: 'asked_' + (name === 'failed' ? 'failed' : 'partial') + ':' + run.id,
          kind: 'asked',
          subject: { type: 'task', id: taskId(asked.task) },
          fact: {
            kind: 'asked',
            runId: run.id,
            taskId: taskId(asked.task),
            ended: asked.ended,
            questionId: questionId(name),
            cause: asked.cause
          }
        },
        toDate(when.getTime() + 60_000)
      )
  }
})
