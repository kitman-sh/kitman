import type { Task, TaskList, TaskProjectedStatus } from '@kitman/core'
import { decodeJsonStringOption, encodeJsonStringSync } from '@kitman/core/json'
import { parseDate } from '@kitman/core/time'
import * as RuntimeType from '@kitman/core/runtime-type'
import { labels, teams, taskKeys, taskLabelNames, taskLabels, tasks, workflowStates } from '@kitman/db'
import { TaskRelationRepository, TaskStatuses } from '@kitman/tasks/application'
import { priorityFromValue, TaskId, TaskOrigin } from '@kitman/tasks/domain'
import { and, desc, eq, ilike, or, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { BadRequestError, NotFoundError } from '../http-error'
import { Db } from '../infra/db'
import { rememberTaskRow } from './request-access-memo'

export type TaskRow = typeof tasks.$inferSelect

export const DefaultTaskListPageLimit = 50

/** A Task in its Team's workflow `state`. */
const toTask = (
  row: TaskRow,
  state: { readonly name: string },
  labels: readonly string[],
  projectedStatus: TaskProjectedStatus
) =>
  Schema.decodeUnknownEffect(TaskOrigin)(row.originJson).pipe(
    Effect.orDie,
    Effect.map((origin): Task => ({
      id: row.id,
      taskKey: row.taskKey,
      workspaceId: row.workspaceId,
      teamId: row.teamId,
      number: row.number,
      ...(row.repoBindingId === null ? undefined : { repoBindingId: row.repoBindingId }),
      title: row.title,
      ...(row.description === null ? undefined : { description: row.description }),
      acceptanceCriteria: row.acceptanceCriteriaJson,
      ...(row.promise === null ? undefined : { promise: row.promise }),
      ...(row.outOfScopeJson.length === 0 ? undefined : { outOfScope: row.outOfScopeJson }),
      ...(row.plannedPathsJson.length === 0 ? undefined : { plannedPaths: row.plannedPathsJson }),
      ...(row.domain === null ? undefined : { domain: row.domain }),
      state: { id: row.stateId, name: state.name, category: row.stateCategory },
      projectedStatus,
      priority: priorityFromValue(row.priority),
      ...(row.assigneeId === null ? undefined : { assigneeId: row.assigneeId }),
      creator: { type: row.creatorActorType, id: row.creatorActorId },
      origin: origin.kind === 'migrated' ? { ...origin, previousKeys: [...origin.previousKeys] } : origin,
      ...(row.parentId === null ? undefined : { parentId: row.parentId }),
      labels: [...labels],
      ...(row.startedAt === null ? undefined : { startedAt: row.startedAt.toISOString() }),
      ...(row.completedAt === null ? undefined : { completedAt: row.completedAt.toISOString() }),
      ...(row.canceledAt === null ? undefined : { canceledAt: row.canceledAt.toISOString() }),
      revision: row.revision,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString()
    }))
  )

type ShownRow = {
  readonly task: TaskRow
  readonly state: Pick<typeof workflowStates.$inferSelect, 'name' | 'agentPickup'>
  readonly labels: readonly string[]
}

type ListCursor = { readonly updatedAt: string; readonly id: string }

// Paged at the cursor's millisecond precision so rows inside one millisecond are neither skipped nor repeated.
const updatedAtMillis = sql<Date>`date_trunc('milliseconds', ${tasks.updatedAt})`

const escapeLike = (text: string) => text.replaceAll(/[\\%_]/g, character => `\\${character}`)

const encodeCursor = (cursor: ListCursor) => Buffer.from(encodeJsonStringSync(cursor)).toString('base64url')

const decodeCursor = (cursor: string) => {
  const decoded = Option.getOrUndefined(decodeJsonStringOption(Buffer.from(cursor, 'base64url').toString('utf8')))
  const updatedAt = RuntimeType.isJsonObject(decoded) ? decoded.updatedAt : undefined
  const id = RuntimeType.isJsonObject(decoded) ? decoded.id : undefined

  const updatedAtDate = RuntimeType.isString(updatedAt) ? parseDate(updatedAt) : undefined

  return updatedAtDate !== undefined && RuntimeType.isString(id) ? { updatedAt: updatedAtDate, id } : undefined
}

export interface TaskServiceValue {
  /**
   * The Team's Tasks, most recently changed first. Ignoring case, `named` keeps those whose title contains it or
   * whose key is it; `containing` those whose title, description, a key or a Label contains it.
   */
  readonly list: (
    teamId: string,
    options?: {
      readonly limit?: number
      readonly cursor?: string
      readonly named?: string
      readonly containing?: string
    }
  ) => Effect.Effect<TaskList, Error>
  readonly get: (taskId: string) => Effect.Effect<Task, Error>
}

export class TaskService extends Context.Service<TaskService, TaskServiceValue>()('TaskService') {}

export const TaskServiceLive = Layer.effect(
  TaskService,
  Effect.gen(function* () {
    const db = yield* Db
    const relations = yield* TaskRelationRepository
    const statuses = yield* TaskStatuses

    /** Reads what says how these rows' Tasks stand, to give each of them as a Task. */
    const presentingOf = (rows: readonly ShownRow[]) =>
      Effect.gen(function* () {
        const held = rows.flatMap(row => (row.state.agentPickup ? [TaskId.make(row.task.id)] : []))

        const { waiting, statusOf } = yield* Effect.all(
          { waiting: relations.waitingOn(held), statusOf: statuses.of(rows.map(row => row.task.id)) },
          { concurrency: 'unbounded' }
        )

        return ({ task, state, labels }: ShownRow) =>
          toTask(
            task,
            state,
            labels,
            statusOf({
              id: task.id,
              state: { name: state.name, category: task.stateCategory },
              categorySince: task.categorySince ?? undefined,
              waitingOn: waiting.get(TaskId.make(task.id))
            })
          )
      })

    return TaskService.of({
      list: (teamId, options = {}) =>
        Effect.gen(function* () {
          const limit = options.limit ?? DefaultTaskListPageLimit
          const after = options.cursor === undefined ? undefined : decodeCursor(options.cursor)

          if (options.cursor !== undefined && after === undefined)
            return yield* new BadRequestError('The Task-list cursor is invalid')

          const workspaceId = sql`(select ${teams.organizationId} from ${teams} where ${teams.id} = ${teamId})`
          const containing = options.containing === undefined ? undefined : `%${escapeLike(options.containing)}%`

          const rows = yield* db
            .select({
              task: tasks,
              state: { name: workflowStates.name, agentPickup: workflowStates.agentPickup },
              labels: taskLabelNames
            })
            .from(tasks)
            .innerJoin(workflowStates, eq(workflowStates.id, tasks.stateId))
            .where(
              and(
                eq(tasks.teamId, teamId),
                options.named === undefined
                  ? undefined
                  : or(
                      ilike(tasks.title, `%${escapeLike(options.named)}%`),
                      // Keys are upper case; with the Workspace, tasks_workspace_task_key_uidx finds the one, and the arms OR into one bitmap.
                      and(eq(tasks.workspaceId, workspaceId), eq(tasks.taskKey, options.named.toUpperCase()))
                    ),
                // Title and description by their trigram indexes, keys and Labels as id lists read once: the arms OR into one bitmap.
                containing === undefined
                  ? undefined
                  : or(
                      ilike(tasks.title, containing),
                      ilike(tasks.description, containing),
                      sql`${tasks.id} = any(array(
                        select ${taskKeys.taskId} from ${taskKeys}
                        where ${taskKeys.workspaceId} = ${workspaceId} and ${ilike(taskKeys.key, containing)}
                      ))`,
                      sql`${tasks.id} = any(array(
                        select ${taskLabels.taskId} from ${labels}
                        join ${taskLabels} on ${taskLabels.labelId} = ${labels.id}
                        where ${labels.workspaceId} = ${workspaceId} and ${ilike(labels.name, containing)}
                      ))`
                    ),
                // A row comparison, so the page seeks tasks_team_updated_idx instead of filtering from the top.
                after === undefined
                  ? undefined
                  : sql`(${updatedAtMillis}, ${tasks.id}) < (${after.updatedAt}, ${after.id})`
              )
            )
            .orderBy(desc(updatedAtMillis), desc(tasks.id))
            .limit(limit + 1)

          const page = rows.slice(0, limit)
          const last = page.at(-1)

          return {
            items: yield* Effect.forEach(page, yield* presentingOf(page)),
            ...(rows.length > limit && last !== undefined
              ? { nextCursor: encodeCursor({ updatedAt: last.task.updatedAt.toISOString(), id: last.task.id }) }
              : undefined)
          }
        }),
      get: taskId =>
        Effect.gen(function* () {
          const [row] = yield* db
            .select({
              task: tasks,
              state: { name: workflowStates.name, agentPickup: workflowStates.agentPickup },
              labels: taskLabelNames
            })
            .from(tasks)
            .innerJoin(workflowStates, eq(workflowStates.id, tasks.stateId))
            .where(eq(tasks.id, taskId))
            .limit(1)

          if (row === undefined) return yield* new NotFoundError('Task not found')

          yield* rememberTaskRow(row.task)

          return yield* (yield* presentingOf([row]))(row)
        })
    })
  })
)
