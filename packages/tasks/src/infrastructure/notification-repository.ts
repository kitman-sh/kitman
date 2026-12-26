import { createId, pushEventOf, readableNotificationPayload } from '@kitman/core'
import {
  memories,
  notifications,
  missionUpdates,
  pushOutbox,
  pushSubscriptions,
  runs,
  tasks,
  taskThreadEntries,
  workflowStates,
  workFollows
} from '@kitman/db'
import { memorySubjectReviewer } from '@kitman/db/memory-reviewer'
import { readableMission, readableRun, readableTeam } from '@kitman/db/team-reader'
import { and, desc, eq, inArray, isNull, not, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { NotificationRepository, type Hidden, type NotificationDraft, type StoredNotification } from '../application'
import { mentionsIn, TaskId, UserId, type InboxFilter, type NotificationSubject, type TaskCannotStart } from '../domain'
import { TasksDb } from './db'

type NotificationRow = typeof notifications.$inferSelect

const notificationFromRow = (row: NotificationRow): StoredNotification => ({
  id: row.id,
  workspaceId: row.workspaceId,
  recipientUserId: UserId.make(row.recipientUserId),
  // SAFETY: the column only stores kinds the Notifications port writes.
  kind: row.kind as StoredNotification['kind'],
  subject: { kind: row.subjectKind, id: row.subjectId },
  ...(row.actorId === null ? undefined : { actorId: UserId.make(row.actorId) }),
  payload: readableNotificationPayload(row.payloadJson),
  createdAt: row.createdAt,
  ...(row.readAt === null ? undefined : { readAt: row.readAt }),
  ...(row.doneAt === null ? undefined : { doneAt: row.doneAt }),
  ...(row.snoozedUntil === null ? undefined : { snoozedUntil: row.snoozedUntil }),
  ...(row.resolvedAt === null ? undefined : { resolvedAt: row.resolvedAt })
})

// ponytail: the newest 500 items a filter shows; page the Inbox if someone ever keeps more open.
const itemLimit = 500

const open = sql`${notifications.doneAt} is null`

/** Open and not snoozed past `now`. */
const awake = (now: Date) =>
  sql`${open} and (${notifications.snoozedUntil} is null or ${notifications.snoozedUntil} <= ${now.toISOString()}::timestamp)`

/** Which items, grouped by subject, each filter shows; as `inboxItems` decides it. */
const shows = (filter: InboxFilter, now: Date) => {
  switch (filter) {
    case 'inbox':
      return sql`count(*) filter (where ${awake(now)}) > 0`
    case 'unread':
      return sql`count(*) filter (where ${awake(now)}) > 0 and count(*) filter (where ${notifications.readAt} is null) > 0`
    case 'snoozed':
      return sql`count(*) filter (where ${open}) > 0 and count(*) filter (where ${awake(now)}) = 0`
    case 'done':
      return sql`count(*) filter (where ${open}) = 0`
  }
}

const aboutSubjects = (subjects: readonly NotificationSubject[]) =>
  or(
    ...subjects.map(subject =>
      and(eq(notifications.subjectKind, subject.kind), eq(notifications.subjectId, subject.id))
    )
  )

const unresolvedOf = (recipient: { readonly workspaceId: string; readonly userId: string }) =>
  and(
    eq(notifications.recipientUserId, recipient.userId),
    eq(notifications.workspaceId, recipient.workspaceId),
    isNull(notifications.resolvedAt)
  )

/** Proposed Memory about a Vision or Mission shows to its current reviewers alone. */
const reviewsMemory = sql`(${notifications.kind} <> 'memory_proposed' OR EXISTS (SELECT 1 FROM ${memories} WHERE ${memories.id} = ${notifications.subjectId} AND ${memories.workspaceId} = ${notifications.workspaceId} AND ${memorySubjectReviewer(memories.scopeType, memories.scopeId, memories.workspaceId, notifications.recipientUserId)}))`

/** Leaves out Tasks and Runs of private Teams the recipient is not in, and private Projects they are not a member of. */
const readableSubject = (userId: string) => {
  const reader = { person: userId }

  return sql`NOT EXISTS (SELECT 1 FROM ${tasks} WHERE ${tasks.id} = ${notifications.subjectId} AND NOT ${readableTeam(tasks.teamId, reader)}) AND NOT EXISTS (SELECT 1 FROM ${runs} WHERE ${runs.id} = ${notifications.subjectId} AND NOT ${readableRun(reader)}) AND NOT EXISTS (SELECT 1 FROM ${missionUpdates} WHERE ${missionUpdates.id} = ${notifications.subjectId} AND NOT ${readableMission(missionUpdates.missionId, reader)}) AND (${notifications.subjectKind} <> 'mission' OR ${readableMission(notifications.subjectId, reader)})`
}

const shownTo = (recipient: { readonly workspaceId: string; readonly userId: string; readonly hidden?: Hidden }) => {
  const hidden = aboutSubjects(recipient.hidden ?? [])

  return and(
    unresolvedOf(recipient),
    readableSubject(recipient.userId),
    reviewsMemory,
    hidden === undefined ? undefined : not(hidden)
  )
}

const taskFollow = (taskId: string) => `task:${encodeURIComponent(taskId)}`

export const NotificationRepositoryLive = Layer.effect(
  NotificationRepository,
  Effect.gen(function* () {
    const db = yield* TasksDb

    /** Queues new Notifications for push, for recipients with a device on that takes their event. */
    const queuePushes = (
      draft: NotificationDraft,
      inserted: readonly { readonly id: string; readonly recipientUserId: string }[]
    ) =>
      Effect.gen(function* () {
        const event = pushEventOf(draft.kind, { fromPm: draft.fromPm === true })

        if (event === undefined || inserted.length === 0) return

        const devices = yield* db
          .selectDistinct({ userId: pushSubscriptions.userId })
          .from(pushSubscriptions)
          .where(
            and(
              inArray(
                pushSubscriptions.userId,
                inserted.map(row => row.recipientUserId)
              ),
              eq(pushSubscriptions.enabled, true),
              sql`${event} = ANY(${pushSubscriptions.events})`
            )
          )

        const pushed = new Set(devices.map(device => device.userId))
        const rows = inserted.filter(row => pushed.has(row.recipientUserId))

        if (rows.length === 0) return

        yield* db.insert(pushOutbox).values(
          rows.map(row => ({
            notificationId: row.id,
            recipientUserId: row.recipientUserId,
            kind: draft.kind,
            subjectKind: draft.subject.kind,
            subjectId: draft.subject.id,
            dueAt: draft.at,
            createdAt: draft.at
          }))
        )
      })

    return NotificationRepository.of({
      insert: draft =>
        db
          .insert(notifications)
          .values(
            draft.recipients.map(recipient => ({
              id: createId(),
              recipientUserId: recipient,
              workspaceId: draft.workspaceId,
              kind: draft.kind,
              subjectKind: draft.subject.kind,
              subjectId: draft.subject.id,
              actorId: draft.actorId ?? null,
              cause: draft.cause,
              payloadJson: draft.payload,
              createdAt: draft.at
            }))
          )
          .onConflictDoNothing()
          .returning({ id: notifications.id, recipientUserId: notifications.recipientUserId })
          .pipe(
            Effect.flatMap(inserted => queuePushes(draft, inserted)),
            Effect.orDie
          ),
      resolve: input =>
        db
          .update(notifications)
          .set({ resolvedAt: input.at })
          .where(
            and(
              eq(notifications.subjectKind, input.subject.kind),
              input.subject.id === undefined ? undefined : eq(notifications.subjectId, input.subject.id),
              inArray(notifications.kind, [...input.kinds]),
              input.cause === undefined ? undefined : eq(notifications.cause, input.cause),
              isNull(notifications.resolvedAt)
            )
          )
          .pipe(Effect.asVoid, Effect.orDie),
      inbox: input =>
        Effect.gen(function* () {
          const subjects = yield* db
            .select({ kind: notifications.subjectKind, id: notifications.subjectId })
            .from(notifications)
            .where(shownTo(input))
            .groupBy(notifications.subjectKind, notifications.subjectId)
            .having(shows(input.filter, input.now))
            .orderBy(desc(sql`max(${notifications.createdAt})`))
            .limit(itemLimit)

          if (subjects.length === 0) return []

          const rows = yield* db
            .select()
            .from(notifications)
            .where(and(unresolvedOf(input), aboutSubjects(subjects)))

          return rows.map(notificationFromRow)
        }).pipe(Effect.orDie),
      counts: input => {
        const items = db
          .select({
            awake: sql<number>`count(*) filter (where ${awake(input.now)})`.as('awake'),
            unread: sql<number>`count(*) filter (where ${notifications.readAt} is null)`.as('unread')
          })
          .from(notifications)
          .where(shownTo(input))
          .groupBy(notifications.subjectKind, notifications.subjectId)
          .as('items')

        return db
          .select({
            items: sql<number>`count(*) filter (where ${items.awake} > 0)::int`,
            unread: sql<number>`count(*) filter (where ${items.awake} > 0 and ${items.unread} > 0)::int`
          })
          .from(items)
          .pipe(
            Effect.map(([found]) => ({ items: found?.items ?? 0, unread: found?.unread ?? 0 })),
            Effect.orDie
          )
      },
      mark: input =>
        input.subjects.length === 0
          ? Effect.void
          : db
              .update(notifications)
              .set(input.set)
              .where(
                and(
                  eq(notifications.recipientUserId, input.userId),
                  eq(notifications.workspaceId, input.workspaceId),
                  isNull(notifications.resolvedAt),
                  aboutSubjects(input.subjects)
                )
              )
              .pipe(Effect.asVoid, Effect.orDie),
      audience: (taskId, stateId) =>
        Effect.gen(function* () {
          // One statement; only entries that mention someone carry their content.
          const [audience] = yield* db
            .select({
              description: tasks.description,
              commenters: sql<readonly string[]>`coalesce((
                SELECT jsonb_agg(${taskThreadEntries.actorId})
                FROM ${taskThreadEntries}
                WHERE ${taskThreadEntries.taskId} = ${tasks.id} AND ${taskThreadEntries.actorType} = 'human'
              ), '[]'::jsonb)`,
              mentioning: sql<readonly string[]>`coalesce((
                SELECT jsonb_agg(${taskThreadEntries.content})
                FROM ${taskThreadEntries}
                WHERE ${taskThreadEntries.taskId} = ${tasks.id} AND ${taskThreadEntries.content} LIKE '%[@%'
              ), '[]'::jsonb)`,
              follows: sql<ReadonlyArray<{ readonly actorId: string; readonly preset: string }>>`coalesce((
                SELECT jsonb_agg(jsonb_build_object('actorId', ${workFollows.actorId}, 'preset', ${workFollows.preset}))
                FROM ${workFollows}
                WHERE ${workFollows.targetKey} = ${taskFollow(taskId)} AND ${workFollows.actorType} = 'human'
              ), '[]'::jsonb)`,
              stateName:
                stateId === undefined
                  ? sql<null>`null`
                  : sql<string | null>`(
                      SELECT ${workflowStates.name} FROM ${workflowStates}
                      WHERE ${workflowStates.id} = ${stateId} AND ${workflowStates.teamId} = ${tasks.teamId}
                    )`,
              stateCategory:
                stateId === undefined
                  ? sql<null>`null`
                  : sql<(typeof workflowStates.$inferSelect)['category'] | null>`(
                      SELECT ${workflowStates.category} FROM ${workflowStates}
                      WHERE ${workflowStates.id} = ${stateId} AND ${workflowStates.teamId} = ${tasks.teamId}
                    )`
            })
            .from(tasks)
            .where(eq(tasks.id, taskId))

          const follows = audience?.follows ?? []

          return {
            commenters: (audience?.commenters ?? []).map(actorId => UserId.make(actorId)),
            mentioned: [
              ...new Set([audience?.description ?? undefined, ...(audience?.mentioning ?? [])].flatMap(mentionsIn))
            ],
            followers: follows.flatMap(follow =>
              follow.preset === 'unsubscribed' ? [] : [UserId.make(follow.actorId)]
            ),
            unsubscribed: follows.flatMap(follow =>
              follow.preset === 'unsubscribed' ? [UserId.make(follow.actorId)] : []
            ),
            ...(audience?.stateName == null ? undefined : { stateName: audience.stateName }),
            ...(audience?.stateCategory == null ? undefined : { stateCategory: audience.stateCategory })
          }
        }).pipe(Effect.orDie),
      unsubscribe: input =>
        db
          .insert(workFollows)
          .values({
            id: createId(),
            workspaceId: input.workspaceId,
            actorType: 'human',
            actorId: input.userId,
            targetKind: 'task',
            targetKey: taskFollow(input.taskId),
            targetJson: { kind: 'task', taskId: input.taskId },
            preset: 'unsubscribed',
            createdAt: input.at,
            updatedAt: input.at
          })
          .onConflictDoUpdate({
            target: [workFollows.workspaceId, workFollows.actorType, workFollows.actorId, workFollows.targetKey],
            set: { preset: 'unsubscribed', updatedAt: sql`excluded.updated_at` }
          })
          .pipe(Effect.asVoid, Effect.orDie),
      taskInWorkspace: (workspaceId, taskId) =>
        db
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId)))
          .pipe(
            Effect.map(rows => rows.length > 0),
            Effect.orDie
          ),
      refusedStarts: db
        .selectDistinct({ taskId: notifications.subjectId })
        .from(notifications)
        .where(
          and(
            eq(notifications.subjectKind, 'task'),
            eq(notifications.kind, 'start_blocked'),
            isNull(notifications.resolvedAt)
          )
        )
        .pipe(
          Effect.map(rows => rows.map(row => TaskId.make(row.taskId))),
          Effect.orDie
        ),
      cannotStart: taskIds =>
        taskIds.length === 0
          ? Effect.succeed(new Map())
          : db
              .select({ taskId: notifications.subjectId, payload: notifications.payloadJson })
              .from(notifications)
              .where(
                and(
                  eq(notifications.subjectKind, 'task'),
                  inArray(notifications.subjectId, [...taskIds]),
                  eq(notifications.kind, 'start_blocked'),
                  isNull(notifications.resolvedAt)
                )
              )
              .orderBy(desc(notifications.createdAt))
              .pipe(
                Effect.map(rows => {
                  const newest = new Map<TaskId, TaskCannotStart>()

                  for (const row of rows)
                    if (!newest.has(TaskId.make(row.taskId)))
                      newest.set(TaskId.make(row.taskId), {
                        missing: row.payload.missing ?? [],
                        ...(row.payload.cause === undefined ? undefined : { reason: row.payload.cause })
                      })

                  return newest
                }),
                Effect.orDie
              )
    })
  })
)
