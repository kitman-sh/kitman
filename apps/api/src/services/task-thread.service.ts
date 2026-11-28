import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import {
  createId,
  LiveEventTypes,
  type TaskThreadEntry,
  type TaskThreadEntryCreate,
  type TaskThreadEntryList as TaskThreadEntryListSchema,
  type TaskThreadEntryReaction,
  type TaskThreadReactionSet
} from '@kitman/core'
import { taskThreadEntries, taskThreadReactions, workSessions, type tasks } from '@kitman/db'
import { cursorInstantOf, isCursorInstant } from '@kitman/db/cursor-instant'
import { and, asc, desc, eq, getTableColumns, inArray, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { Notifications, TaskCommands } from '@kitman/tasks/application'
import { TaskId } from '@kitman/tasks/domain'
import { taskActor, type ActorContext } from '../auth/actor-context'
import { BadRequestError, InternalError, NotFoundError } from '../http-error'
import { Db, type DbValue } from '../infra/db'
import { createDomainChangeModule } from './domain-change'
import { taskLiveEvent } from './live-event-builder'
import { LiveEventService } from './live-event.service'
import { createDbTaskAccessModule } from './task-access'
import { WorkspaceAccessService } from './workspace-access.service'

type TaskThreadEntryListValue = (typeof TaskThreadEntryListSchema)['Type']

export interface TaskThreadEntryListOptions {
  readonly limit?: number
  readonly cursor?: string
}

interface TaskThreadServiceValue {
  /** `taskRef` is the Task's id or any key it has had. */
  readonly create: (
    actor: ActorContext,
    taskRef: string,
    input: TaskThreadEntryCreate
  ) => Effect.Effect<TaskThreadEntry, Error>
  /** `taskRef` is the Task's id or any key it has had. */
  readonly list: (
    actor: ActorContext,
    taskRef: string,
    options?: TaskThreadEntryListOptions
  ) => Effect.Effect<TaskThreadEntryListValue, Error>
  /** Adds or removes the actor's own reaction; nobody is notified. */
  readonly react: (
    actor: ActorContext,
    taskId: string,
    entryId: string,
    input: TaskThreadReactionSet
  ) => Effect.Effect<TaskThreadEntry, Error>
}

export class TaskThreadService extends Context.Service<TaskThreadService, TaskThreadServiceValue>()(
  'TaskThreadService'
) {}

type TaskThreadEntryRow = typeof taskThreadEntries.$inferSelect

type WorkSessionRow = typeof workSessions.$inferSelect

type SourceSessionSummary = NonNullable<TaskThreadEntry['sourceSession']>

type ThreadCursor = { readonly createdAt: string; readonly id: string }

const ThreadCursorSeparator = '|'

export function threadActorFields(actor: ActorContext) {
  return {
    actorType: actor.actorType,
    actorId: actor.actorId,
    delegatedByUserId: actor.actorType === 'delegated_agent' ? actor.delegatedByUserId : null
  }
}

type TaskThreadMetadata = { readonly [field: string]: JsonValue }

function stringMetadataValue(metadata: TaskThreadMetadata, key: string) {
  const value = metadata[key]

  return RuntimeType.isString(value) && value.length > 0 ? value : undefined
}

function sourceSessionValue(row: WorkSessionRow): SourceSessionSummary {
  const runtimeMetadata = row.runtimeMetadataJson
  const modelMetadata = row.modelMetadataJson
  const runtimeProfile = stringMetadataValue(runtimeMetadata, 'profile')
  const modelProvider = stringMetadataValue(modelMetadata, 'provider')
  const modelName = stringMetadataValue(modelMetadata, 'name')
  const modelId = stringMetadataValue(modelMetadata, 'id')

  return {
    id: row.id,
    // SAFETY: the column only stores values this service writes from the same domain union.
    actorType: row.actorType as SourceSessionSummary['actorType'],
    ...(row.agentIdentityId === null ? undefined : { agentIdentityId: row.agentIdentityId }),
    ...(row.agentName === null ? undefined : { agentName: row.agentName }),
    ...(runtimeProfile === undefined ? undefined : { runtimeProfile }),
    ...(modelProvider === undefined ? undefined : { modelProvider }),
    ...(modelName === undefined ? undefined : { modelName }),
    ...(modelId === undefined ? undefined : { modelId }),
    startedAt: row.startedAt.toISOString()
  }
}

function toThreadEntryValue(
  row: TaskThreadEntryRow,
  sourceSession?: TaskThreadEntry['sourceSession'],
  reactions: readonly TaskThreadEntryReaction[] = []
): TaskThreadEntry {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    taskId: row.taskId,
    ...(row.sessionId === null ? undefined : { sessionId: row.sessionId }),
    ...(sourceSession === undefined ? undefined : { sourceSession }),
    ...(row.replyToEntryId === null ? undefined : { replyToEntryId: row.replyToEntryId }),
    // SAFETY: the column only stores values this service writes from the same domain union.
    kind: row.kind as TaskThreadEntry['kind'],
    content: row.content,
    metadata: row.metadataJson,
    // SAFETY: the column only stores values this service writes from the same domain union.
    actorType: row.actorType as TaskThreadEntry['actorType'],
    actorId: row.actorId,
    ...(row.delegatedByUserId === null ? undefined : { delegatedByUserId: row.delegatedByUserId }),
    createdAt: row.createdAt.toISOString(),
    ...(reactions.length === 0 ? undefined : { reactions })
  }
}

/** Each entry's reactions, in the order each was first given, and their actors in the order they reacted. */
const reactionsOf = (db: DbValue, entryIds: readonly string[]) =>
  Effect.gen(function* () {
    if (entryIds.length === 0) return () => []

    const rows = yield* db
      .select()
      .from(taskThreadReactions)
      .where(inArray(taskThreadReactions.entryId, entryIds))
      .orderBy(asc(taskThreadReactions.createdAt), asc(taskThreadReactions.actorId))

    const byEntry = new Map<string, Map<string, TaskThreadEntryReaction['actors'][number][]>>()

    for (const row of rows) {
      const reactions = byEntry.get(row.entryId) ?? new Map()
      // SAFETY: the column only stores values this service writes from the same domain union.
      const actor = { actorType: row.actorType as TaskThreadEntry['actorType'], actorId: row.actorId }

      reactions.set(row.reaction, [...(reactions.get(row.reaction) ?? []), actor])
      byEntry.set(row.entryId, reactions)
    }

    return (entryId: string): readonly TaskThreadEntryReaction[] =>
      [...(byEntry.get(entryId) ?? [])].map(([reaction, actors]) => ({
        // SAFETY: the column only stores values this service writes from the same domain union.
        reaction: reaction as TaskThreadEntryReaction['reaction'],
        actors
      }))
  })

function encodeThreadCursor(row: { readonly cursorAt: string; readonly id: string }) {
  return `${row.cursorAt}${ThreadCursorSeparator}${row.id}`
}

function decodeThreadCursor(cursor: string): ThreadCursor {
  const separatorIndex = cursor.indexOf(ThreadCursorSeparator)
  const createdAt = cursor.slice(0, separatorIndex)
  const id = cursor.slice(separatorIndex + 1)

  if (separatorIndex <= 0 || id.length === 0 || !isCursorInstant(createdAt)) {
    throw new BadRequestError('Invalid Task thread cursor')
  }

  return { createdAt, id }
}

/** A page of a Task's thread, newest first; the cursor carries created_at to the microsecond. */
export const listThreadEntries = (
  db: DbValue,
  taskId: string,
  options: { readonly limit: number; readonly cursor?: string | undefined }
) =>
  Effect.gen(function* () {
    const cursor = options.cursor === undefined ? undefined : decodeThreadCursor(options.cursor)

    const rows = yield* db
      .select({ ...getTableColumns(taskThreadEntries), cursorAt: cursorInstantOf(taskThreadEntries.createdAt) })
      .from(taskThreadEntries)
      .where(
        cursor === undefined
          ? eq(taskThreadEntries.taskId, taskId)
          : and(
              eq(taskThreadEntries.taskId, taskId),
              sql`(${taskThreadEntries.createdAt}, ${taskThreadEntries.id}) < (${cursor.createdAt}::timestamp, ${cursor.id})`
            )
      )
      .orderBy(desc(taskThreadEntries.createdAt), desc(taskThreadEntries.id))
      .limit(options.limit + 1)

    const visibleRows = rows.slice(0, options.limit)
    const lastVisibleRow = visibleRows.at(-1)

    return {
      rows: visibleRows,
      nextCursor:
        rows.length > options.limit && lastVisibleRow !== undefined ? encodeThreadCursor(lastVisibleRow) : undefined
    }
  })

export const TaskThreadServiceLive = Layer.effect(
  TaskThreadService,
  Effect.gen(function* () {
    const db = yield* Db
    const liveEvents = yield* LiveEventService
    const domainChanges = createDomainChangeModule(liveEvents)
    const workspaceAccess = yield* WorkspaceAccessService
    const notifications = yield* Notifications
    const taskCommands = yield* TaskCommands

    const taskAccess = createDbTaskAccessModule(db, workspaceAccess)

    const sourceSessionsFor = (rows: readonly TaskThreadEntryRow[]) =>
      Effect.gen(function* () {
        const rowBySessionId = new Map<string, TaskThreadEntryRow>()

        for (const row of rows) {
          if (row.sessionId !== null) rowBySessionId.set(row.sessionId, row)
        }

        const sessionIds = [...rowBySessionId.keys()]

        if (sessionIds.length === 0) return new Map<string, SourceSessionSummary>()

        const sessionRows = yield* db.select().from(workSessions).where(inArray(workSessions.id, sessionIds))

        return new Map(
          sessionRows.flatMap(row => {
            const entry = rowBySessionId.get(row.id)

            if (entry === undefined) return []

            if (row.workspaceId !== entry.workspaceId || row.taskId !== entry.taskId) return []

            return [[row.id, sourceSessionValue(row)] as const]
          })
        )
      })

    const requireThreadReferences = (item: typeof tasks.$inferSelect, input: TaskThreadEntryCreate) =>
      Effect.gen(function* () {
        if (input.sessionId !== undefined) {
          const [session] = yield* db.select().from(workSessions).where(eq(workSessions.id, input.sessionId)).limit(1)

          if (!session || session.workspaceId !== item.workspaceId || session.taskId !== item.id) {
            return yield* new NotFoundError('Session not found')
          }
        }

        if (input.replyToEntryId !== undefined) {
          const [parent] = yield* db
            .select()
            .from(taskThreadEntries)
            .where(eq(taskThreadEntries.id, input.replyToEntryId))
            .limit(1)

          if (!parent || parent.workspaceId !== item.workspaceId || parent.taskId !== item.id) {
            return yield* new NotFoundError('Thread entry not found')
          }
        }
      })

    return TaskThreadService.of({
      create: (actor, taskId, input) =>
        Effect.gen(function* () {
          const { task: item } = yield* taskAccess.requireRef(actor, taskId)
          yield* requireThreadReferences(item, input)

          const inserted = yield* domainChanges.commit<TaskThreadEntryRow>({
            actor,
            mutate: ({ db: tx }) =>
              Effect.gen(function* () {
                const [inserted] = yield* tx
                  .insert(taskThreadEntries)
                  .values({
                    id: createId(),
                    workspaceId: item.workspaceId,
                    taskId: item.id,
                    ...(input.sessionId === undefined ? undefined : { sessionId: input.sessionId }),
                    ...(input.replyToEntryId === undefined ? undefined : { replyToEntryId: input.replyToEntryId }),
                    kind: input.kind,
                    content: input.content,
                    metadataJson: RuntimeType.toJsonObject(input.metadata ?? {}),
                    ...threadActorFields(actor)
                  })
                  .returning()

                if (!inserted) return yield* Effect.die(new Error('Task thread entry insert did not return a row'))

                const task = yield* Effect.orDie(
                  taskCommands.unsnooze({
                    workspaceId: inserted.workspaceId,
                    taskId: TaskId.make(inserted.taskId),
                    actor: taskActor(actor)
                  })
                )

                yield* notifications.commented({
                  task,
                  commentId: inserted.id,
                  content: inserted.content,
                  actor: taskActor(actor)
                })

                return {
                  result: inserted,
                  events: [
                    taskLiveEvent({
                      type: LiveEventTypes.TaskThreadEntryCreated,
                      actor,
                      workspaceId: inserted.workspaceId,
                      teamId: item.teamId,
                      taskId: inserted.taskId,
                      ...(inserted.sessionId === null ? undefined : { sessionId: inserted.sessionId }),
                      source: `/workspaces/${inserted.workspaceId}/tasks/${inserted.taskId}/thread-entries/${inserted.id}`,
                      subject: inserted.id,
                      time: inserted.createdAt,
                      data: { threadEntryId: inserted.id, kind: inserted.kind }
                    })
                  ]
                }
              })
          })

          if (inserted === undefined)
            return yield* new InternalError({ message: 'Task thread mutation did not return a row' })

          const sourceSessions = yield* sourceSessionsFor([inserted])

          return toThreadEntryValue(
            inserted,
            inserted.sessionId === null ? undefined : sourceSessions.get(inserted.sessionId)
          )
        }),
      list: (actor, taskId, options) =>
        Effect.gen(function* () {
          const { task: item } = yield* taskAccess.requireRef(actor, taskId)
          const limit = Math.min(Math.max(options?.limit ?? 50, 1), 100)

          const { rows: visibleRows, nextCursor } = yield* listThreadEntries(db, item.id, {
            limit,
            cursor: options?.cursor
          })

          const sourceSessions = yield* sourceSessionsFor(visibleRows)

          const reactions = yield* reactionsOf(
            db,
            visibleRows.map(row => row.id)
          )

          const items = visibleRows.map(row =>
            toThreadEntryValue(
              row,
              row.sessionId === null ? undefined : sourceSessions.get(row.sessionId),
              reactions(row.id)
            )
          )

          return nextCursor === undefined ? { items } : { items, nextCursor }
        }),
      react: (actor, taskId, entryId, input) =>
        Effect.gen(function* () {
          const { task: item } = yield* taskAccess.require(actor, taskId)

          const [entry] = yield* db
            .select()
            .from(taskThreadEntries)
            .where(and(eq(taskThreadEntries.id, entryId), eq(taskThreadEntries.taskId, item.id)))
            .limit(1)

          if (!entry) return yield* new NotFoundError('Thread entry not found')

          const own = {
            entryId: entry.id,
            reaction: input.reaction,
            actorType: actor.actorType,
            actorId: actor.actorId
          }

          yield* domainChanges.commit({
            actor,
            mutate: ({ db: tx }) =>
              Effect.gen(function* () {
                if (input.reacted) yield* tx.insert(taskThreadReactions).values(own).onConflictDoNothing()
                else
                  yield* tx
                    .delete(taskThreadReactions)
                    .where(
                      and(
                        eq(taskThreadReactions.entryId, own.entryId),
                        eq(taskThreadReactions.reaction, own.reaction),
                        eq(taskThreadReactions.actorType, own.actorType),
                        eq(taskThreadReactions.actorId, own.actorId)
                      )
                    )

                return {
                  result: undefined,
                  events: [
                    {
                      ...taskLiveEvent({
                        type: LiveEventTypes.TaskThreadReactionChanged,
                        actor,
                        workspaceId: entry.workspaceId,
                        teamId: item.teamId,
                        taskId: entry.taskId,
                        source: `/workspaces/${entry.workspaceId}/tasks/${entry.taskId}/thread-entries/${entry.id}/reactions`,
                        subject: entry.id,
                        time: yield* currentDate,
                        data: { threadEntryId: entry.id, reaction: input.reaction }
                      }),
                      keys: [`task:${entry.taskId}`, `task:${entry.taskId}:timeline`]
                    }
                  ]
                }
              })
          })

          const sourceSessions = yield* sourceSessionsFor([entry])
          const reactions = yield* reactionsOf(db, [entry.id])

          return toThreadEntryValue(
            entry,
            entry.sessionId === null ? undefined : sourceSessions.get(entry.sessionId),
            reactions(entry.id)
          )
        })
    })
  })
)
