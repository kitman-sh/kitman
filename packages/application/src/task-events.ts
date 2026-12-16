import type { Event } from '@kitman/core'
import { labels, missions } from '@kitman/db'
import { afterCommit, gatherBeforeCommit, type Gathering } from '@kitman/db/pg'
import { Notifications, TaskEventAdmission, type RecordedTaskEvent } from '@kitman/tasks/application'
import type { Task } from '@kitman/tasks/domain'
import { inArray } from 'drizzle-orm'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Predicate from 'effect/Predicate'
import { KitmanDb } from './db'
import { taskEvent } from './task-event-envelope'
import { storeEventIn } from './event.service'
import { intakeIn, type ListingsRead } from './program-events'
import { type Closing, releaseDueIn } from './release-trigger'
import { epicReadyIn } from './delivery-target'
import { milestoneClosedIn, type MilestoneClosing } from './milestone-events'
import type { Transaction } from './program-journal'
import { Intents } from '@kitman/oversight'
import { intentsOn } from './oversight'
import { stopClosedTaskBuildsIn, type TaskClosing } from './task-closes-builds'

type Occurrence = {
  readonly id: string
  readonly eventType: string
  readonly changed: Readonly<Record<string, string | string[]>>
}

const enteredTriage = (id: string, task: Task): readonly Occurrence[] =>
  task.stateCategory === 'triage'
    ? [
        {
          id: `${id}:triage`,
          eventType: 'task.entered_triage',
          changed: task.triageReason === undefined ? {} : { triageReason: task.triageReason }
        }
      ]
    : []

/**
 * The Kitman Events a Task's event becomes: `task.labeled` once per added Label, a move to another Team as a state
 * change, and entering or leaving Triage beside the creation, state change or move that did it.
 */
const occurrencesOf = (
  { id, event }: RecordedTaskEvent,
  labelNames: ReadonlyMap<string, string>
): readonly Occurrence[] =>
  Match.value(event).pipe(
    Match.tag('TaskCreated', ({ task }): readonly Occurrence[] => [
      {
        id,
        eventType: 'task.created',
        changed: {
          title: task.title,
          stateId: task.stateId,
          typeId: task.typeId,
          labelIds: [...task.labelIds],
          ...(task.assigneeId === undefined ? undefined : { assigneeId: task.assigneeId })
        }
      },
      ...enteredTriage(id, task)
    ]),
    Match.tag(
      'TaskStateChanged',
      'TaskMovedTeam',
      ({ task, fromStateId, fromCategory, toStateId }): readonly Occurrence[] => [
        { id, eventType: 'task.state_changed', changed: { fromStateId, toStateId } },
        ...(fromCategory === 'triage' && task.stateCategory !== 'triage'
          ? [{ id: `${id}:triage`, eventType: 'task.left_triage', changed: { fromStateId, toStateId } }]
          : enteredTriage(id, task))
      ]
    ),
    Match.tag('TaskLabelsChanged', ({ added }): readonly Occurrence[] =>
      added.map(labelId => ({
        id: `${id}:${labelId}`,
        eventType: 'task.labeled',
        changed: { labelId, labelName: labelNames.get(labelId) ?? '' }
      }))
    ),
    Match.tag('TaskAssigned', ({ assigneeId, previousAssigneeId }): readonly Occurrence[] => [
      {
        id,
        eventType: 'task.assigned',
        changed: { assigneeId, ...(previousAssigneeId === undefined ? undefined : { previousAssigneeId }) }
      }
    ]),
    Match.orElse((): readonly Occurrence[] => [])
  )

/** The Mission and Vision a Task's state change correlates with, as the Task stands. */
type Placed = { readonly missionId?: string; readonly visionId?: string }

const kitmanEvent = (task: Task, at: Date, occurrence: Occurrence, placed: Placed = {}): Event =>
  taskEvent({
    id: occurrence.id,
    workspaceId: task.workspaceId,
    ...(task.teamId === undefined ? undefined : { teamId: task.teamId }),
    taskId: task.id,
    eventType: occurrence.eventType,
    aggregateVersion: task.revision,
    data: {
      taskId: task.id,
      key: task.key,
      teamId: task.teamId,
      stateCategory: task.stateCategory,
      ...occurrence.changed
    },
    deduplicationScope: 'task_event',
    at,
    ...(occurrence.eventType === 'task.state_changed' ? { correlation: placed } : undefined)
  })

/** Each Mission's Vision, for the Missions these Tasks are in. */
const visionsOf = (tx: Transaction, recorded: readonly RecordedTaskEvent[]) => {
  const missionIds = [
    ...new Set(recorded.flatMap(({ event }) => (event.task.projectId === undefined ? [] : [event.task.projectId])))
  ]

  return missionIds.length === 0
    ? Effect.succeed(new Map<string, string>())
    : Effect.map(
        tx
          .select({ id: missions.id, visionId: missions.visionId })
          .from(missions)
          .where(inArray(missions.id, missionIds)),
        rows => new Map(rows.flatMap(row => (row.visionId === null ? [] : [[row.id, row.visionId] as const])))
      )
}

const placedIn = (task: Task, visions: ReadonlyMap<string, string>): Placed => {
  const missionId = task.projectId
  const visionId = missionId === undefined ? undefined : visions.get(missionId)

  return {
    ...(missionId === undefined ? undefined : { missionId }),
    ...(visionId === undefined ? undefined : { visionId })
  }
}

const labelNamesOf = (tx: Transaction, recorded: readonly RecordedTaskEvent[]) => {
  const added = recorded.flatMap(({ event }) => (Predicate.isTagged(event, 'TaskLabelsChanged') ? event.added : []))

  return added.length === 0
    ? Effect.succeed(new Map<string, string>())
    : Effect.map(
        tx.select({ id: labels.id, name: labels.name }).from(labels).where(inArray(labels.id, added)),
        rows => new Map(rows.map(row => [row.id, row.name]))
      )
}

/** Task Events as Kitman Events, admitted and taken in by program Loops in the transaction of the change. */
export const TaskEventAdmissionLive = Layer.effect(
  TaskEventAdmission,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const notifications = yield* Notifications

    // Every Task a transaction closes, so Milestones closed together each see the others.
    const closings: Gathering<Closing & MilestoneClosing & { readonly byRelease: boolean }> = {
      run: closed =>
        Effect.gen(function* () {
          for (const closedMilestone of yield* milestoneClosedIn(db, closed))
            yield* intakeIn(db, yield* storeEventIn(db, closedMilestone))

          // What a Release moved has shipped, so it is due no other.
          const unshipped = closed.filter(({ byRelease }) => !byRelease)

          for (const due of yield* releaseDueIn(db, unshipped)) yield* intakeIn(db, yield* storeEventIn(db, due))

          for (const ready of yield* epicReadyIn(db, closed)) yield* intakeIn(db, yield* storeEventIn(db, ready))
        }).pipe(Effect.provideService(Notifications, notifications), Effect.orDie)
    }

    // After commit, in a transaction of its own: stopping locks Run rows, which come before the Task row this one holds.
    const stopBuildsOnceClosed = (closing: TaskClosing) =>
      afterCommit(
        db
          .transaction(tx => stopClosedTaskBuildsIn(tx, closing))
          .pipe(
            Effect.provideService(Notifications, notifications),
            Effect.catchCause(cause =>
              Effect.logWarning('closed_task_builds_not_stopped', { taskId: closing.taskId }, Cause.pretty(cause))
            )
          )
      )

    // A Run that takes its Intent from the Task follows its criteria, in the transaction that edits them.
    const followCriteria = (recorded: readonly RecordedTaskEvent[]) =>
      Effect.forEach(
        recorded,
        ({ event }) =>
          Predicate.isTagged(event, 'TaskEdited') && event.acceptanceCriteria !== undefined
            ? Effect.flatMap(Intents, intents =>
                intents.followCriteria({
                  taskId: event.task.id,
                  acceptanceCriteria: event.acceptanceCriteria ?? [],
                  author: { actorType: event.actor.type, actorId: event.actor.id }
                })
              ).pipe(Effect.provide(intentsOn(db)), Effect.orDie)
            : Effect.void,
        { discard: true }
      )

    const intake = (recorded: readonly RecordedTaskEvent[]) =>
      // Label names only fill an occurrence in, so a change with none, such as a title edit, needs no transaction.
      recorded.every(entry => occurrencesOf(entry, new Map()).length === 0)
        ? Effect.void
        : Effect.gen(function* () {
            const labelNames = yield* labelNamesOf(db, recorded)
            const visions = yield* visionsOf(db, recorded)
            const read: ListingsRead = new Map()

            for (const entry of recorded) {
              const placed = placedIn(entry.event.task, visions)

              for (const occurrence of occurrencesOf(entry, labelNames))
                yield* intakeIn(
                  db,
                  yield* storeEventIn(db, kitmanEvent(entry.event.task, entry.event.at, occurrence, placed)),
                  read
                )

              if (Predicate.isTagged(entry.event, 'TaskStateChanged')) {
                const { task, fromCategory, cause, actor } = entry.event

                if (
                  (task.stateCategory === 'completed' || task.stateCategory === 'canceled') &&
                  fromCategory !== 'completed' &&
                  fromCategory !== 'canceled'
                )
                  yield* stopBuildsOnceClosed({
                    taskId: task.id,
                    category: task.stateCategory,
                    cause,
                    byUserId: actor.type === 'human' ? actor.id : undefined
                  })

                const byRelease = entry.event.cause.kind === 'release'

                if (byRelease && entry.event.fromCategory === 'completed') continue

                // After every Task write in the transaction, and before its live events commit lock.
                yield* gatherBeforeCommit(closings, {
                  task: entry.event.task,
                  at: entry.event.at,
                  byRelease,
                  fromCategory: entry.event.fromCategory,
                  revision: entry.event.task.revision
                })
              }
            }
          }).pipe(Effect.provideService(Notifications, notifications), Effect.orDie)

    // Last: it takes Intent locks, after every Run and Task row the intake locks.
    return { admit: recorded => Effect.andThen(intake(recorded), followCriteria(recorded)) }
  })
)
