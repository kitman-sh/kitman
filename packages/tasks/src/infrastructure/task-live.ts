import { currentDate } from '@kitman/core/time'
import { createId, type LiveEventPayload, LiveEventTypes, type TaskSettingsResources } from '@kitman/core'
import { liveEventFanoutChannel, liveEvents, liveEventsCommitLock } from '@kitman/db'
import { beforeCommit } from '@kitman/db/pg'
import { sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import type { TaskEvent } from '../domain'
import type { TasksDb } from './db'

const changedFields: Record<Exclude<TaskEvent['_tag'], 'TaskCreated' | 'TaskStateChanged'>, string> = {
  TaskEdited: 'content',
  TaskPrioritySet: 'priority',
  TaskAssigned: 'assigneeId',
  TaskUnassigned: 'assigneeId',
  TaskRepositorySet: 'repoBindingId',
  TaskLabelsChanged: 'labels',
  TaskTypeChanged: 'typeId',
  TaskPlanned: 'projectId',
  TaskParentSet: 'parentId',
  TaskReordered: 'sortKey',
  TaskRelated: 'relations',
  TaskUnrelated: 'relations',
  TaskSnoozed: 'snoozedUntil',
  TaskUnsnoozed: 'snoozedUntil',
  TaskMovedTeam: 'teamId',
  TriageRuleApplied: 'triage'
}

const operation = (event: TaskEvent) => {
  switch (event._tag) {
    case 'TaskCreated':
      return { type: LiveEventTypes.TaskCreated, operation: 'created' } as const
    case 'TaskStateChanged':
      return {
        type: LiveEventTypes.TaskStatusChanged,
        operation: 'status_changed',
        from: event.fromStateId,
        to: event.toStateId
      } as const
    case 'TaskAssigned':
    case 'TaskUnassigned':
      return {
        type: LiveEventTypes.TaskUpdated,
        operation: 'assignment_changed',
        changedFields: [changedFields[event._tag]]
      } as const
    default:
      return {
        type: LiveEventTypes.TaskUpdated,
        operation: 'updated',
        changedFields: [changedFields[event._tag]]
      } as const
  }
}

/** The people whose own lists the change touches: the creator, and the assignee before and after. */
const people = (event: TaskEvent) => {
  const { task } = event

  return [
    ...(task.creator.type === 'human' ? [task.creator.id] : []),
    ...(task.assigneeId === undefined ? [] : [task.assigneeId]),
    ...('previousAssigneeId' in event && event.previousAssigneeId !== undefined ? [event.previousAssigneeId] : [])
  ]
}

/** The parents whose sub-task lists the change touches. */
const parents = (event: TaskEvent) => [
  ...(event.task.parentId === undefined ? [] : [event.task.parentId]),
  ...(event._tag === 'TaskParentSet' && event.previousParentId !== undefined ? [event.previousParentId] : [])
]

/** A Task event as the live channel carries it, with the invalidation keys it affects (ADR-0056); no text of the Task. */
export const taskLiveChange = (event: TaskEvent) => {
  const { task } = event
  const { type, ...change } = operation(event)

  return {
    type,
    teamId: task.teamId,
    keys: [
      `task:${task.id}`,
      `team:${task.teamId}:tasks`,
      ...(event._tag === 'TaskMovedTeam' ? [`team:${event.fromTeamId}:tasks`] : []),
      // Read by views that cross Teams and people: Triage, Projects, Saved Views, Subscribed.
      `workspace:${task.workspaceId}:tasks`,
      ...new Set(people(event).map(userId => `user:${userId}:tasks`)),
      ...parents(event).map(parentId => `task:${parentId}:sub-tasks`)
    ],
    data: {
      kind: 'task' as const,
      ...change,
      workspaceId: task.workspaceId,
      taskId: task.id,
      entityVersion: String(task.revision)
    } satisfies LiveEventPayload
  }
}

type LiveWriter = Pick<TasksDb['Service'], 'execute' | 'insert'>

/**
 * Announces, when the transaction commits, that a Workspace-wide record changed; `keys` are read again. Written last in
 * the transaction, as the outbox is.
 */
export const announceChange = (
  db: LiveWriter,
  input: {
    readonly workspaceId: string
    readonly teamId?: string
    readonly type: string
    readonly source: string
    readonly data: LiveEventPayload
    readonly keys: readonly string[]
  }
) =>
  beforeCommit(
    Effect.gen(function* () {
      yield* db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${liveEventsCommitLock}, 0))`)

      const id = createId()
      const { workspaceId } = input

      const inserted = db.insert(liveEvents).values({
        id,
        workspaceId,
        ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
        type: input.type,
        source: `/workspaces/${workspaceId}/${input.source}`,
        subject: `workspace:${workspaceId}:${input.source}`,
        dataJson: input.data,
        invalidationKeys: [...input.keys],
        createdAt: yield* currentDate
      })

      yield* db.execute(
        sql`with inserted as ${inserted} select pg_notify(${liveEventFanoutChannel}, ${JSON.stringify({ eventId: id, workspaceId })})`
      )
    }).pipe(Effect.orDie)
  )

/**
 * Announces that Tasks' deliveries changed: a merge or what one shows, a revert, a link to a merged ChangeRequest, a
 * Release or its contents, or what a Deploy Target runs or where its repository lists it. Each is in every Task read,
 * which all carry the Workspace key.
 */
export const announceTaskDelivery = (db: LiveWriter, workspaceId: string) =>
  announceChange(db, {
    workspaceId,
    type: LiveEventTypes.TaskDeliveryChanged,
    source: 'task-delivery',
    data: { kind: 'task_delivery', operation: 'updated', workspaceId },
    keys: [`workspace:${workspaceId}`]
  })

/** Announces that an open ChangeRequest's delivery state changed, as a Project's page shows of the one delivering it. */
export const announceMissionDelivery = (db: LiveWriter, workspaceId: string) =>
  announceChange(db, {
    workspaceId,
    type: LiveEventTypes.TaskSettingsChanged,
    source: 'projects',
    data: { kind: 'task_settings', operation: 'updated', workspaceId, resource: 'projects' },
    keys: [`workspace:${workspaceId}:projects`]
  })

/** Publishes settings announcements; the QA seed replaces it to write no live Events. */
export const SettingsPublisher = Context.Reference<typeof announceChange>('@kitman/tasks/SettingsPublisher', {
  defaultValue: () => announceChange
})

/** Announces a change to a Team, Label, Triage Rule, Project or Saved View. */
export const announceSettings = (
  db: LiveWriter,
  input: {
    readonly workspaceId: string
    readonly teamId?: string
    readonly resource: (typeof TaskSettingsResources)[number]
    readonly keys: readonly string[]
  }
) =>
  Effect.flatMap(SettingsPublisher, publish =>
    publish(db, {
      workspaceId: input.workspaceId,
      ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
      type: LiveEventTypes.TaskSettingsChanged,
      source: input.resource.replace('_', '-'),
      data: { kind: 'task_settings', operation: 'updated', workspaceId: input.workspaceId, resource: input.resource },
      keys: input.keys
    })
  )

/** The Teams that see the change: any the Task left, then where it is, which a projection keeps. */
const teamsOf = (event: TaskEvent) =>
  event._tag === 'TaskMovedTeam' ? [event.fromTeamId, event.task.teamId] : [event.task.teamId]

/**
 * Writes the events to the live outbox last in the transaction the command runs in, which may be a caller's; they are
 * announced when it commits. The write takes the live commit lock, which other live writers then wait on until commit.
 */
export const appendToLiveOutbox = (db: TasksDb['Service'], events: readonly TaskEvent[]) =>
  events.length === 0 ? Effect.void : beforeCommit(liveOutboxWrite(db, events))

const liveOutboxWrite = (db: TasksDb['Service'], events: readonly TaskEvent[]) =>
  Effect.gen(function* () {
    yield* db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${liveEventsCommitLock}, 0))`)

    const inserted = db
      .insert(liveEvents)
      .values(
        events.flatMap(event => {
          const { type, keys, data } = taskLiveChange(event)

          // ponytail: a Workspace subscriber gets every row; add left-scope columns if the repeats matter.
          return teamsOf(event).map(teamId => ({
            id: createId(),
            workspaceId: event.task.workspaceId,
            teamId,
            taskId: event.task.id,
            type,
            source: `/workspaces/${event.task.workspaceId}/tasks/${event.task.id}`,
            subject: `task:${event.task.id}`,
            dataJson: data,
            invalidationKeys: keys,
            ...(event.actor.type === 'system' ? undefined : { actorType: event.actor.type, actorId: event.actor.id }),
            createdAt: event.at
          }))
        })
      )
      .returning({
        id: liveEvents.id,
        workspaceId: liveEvents.workspaceId,
        commitPosition: liveEvents.commitPosition
      })

    // One statement under the commit lock: the rows' notifications, queued in commit order and sent at commit.
    yield* db.execute(
      sql`with inserted as ${inserted}
          select pg_notify(${liveEventFanoutChannel}, json_build_object('eventId', inserted.id, 'workspaceId', inserted.workspace_id)::text)
          from inserted
          order by inserted.commit_position`
    )
  }).pipe(Effect.orDie)
