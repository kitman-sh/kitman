import { createId } from '@kitman/core'
import { tasks } from '@kitman/db'
import { readableTeam, TeamReader } from '@kitman/db/team-reader'
import type { TaskRepository } from '@kitman/tasks/application'
import { TaskId, type Task } from '@kitman/tasks/domain'
import { and, eq, inArray, ne, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import type { KitmanDbValue } from './db'
import { nearestIn, type EmbeddingStoreValue } from './embedding-store'
import { ApplicationError } from './errors'
import type { Transaction } from './program-run/agent-step-unit'
import type { SimilarServiceValue } from './similar'
import {
  findSimilarIn,
  type SimilarFindOptions,
  type SimilarKindHandler,
  type SimilarLexicalHit,
  type SimilarLexicalQuery,
  type SimilarSourceRecord
} from './similar-find'

interface SimilarTaskRow {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string
  readonly key: string
  readonly title: string
  readonly promise?: string | null | undefined
  readonly description?: string | null | undefined
  readonly acceptanceCriteria: readonly string[]
}

const taskRowToSimilarRecord = (task: SimilarTaskRow): SimilarSourceRecord => {
  const parts = [task.title, task.promise ?? '', task.description ?? '', ...task.acceptanceCriteria].flatMap(part => {
    const trimmed = part.trim()

    return trimmed.length > 0 ? [trimmed] : []
  })

  return {
    kind: 'task',
    id: task.id,
    title: task.title,
    owner: { kind: 'team', teamId: task.teamId },
    ownerTeamId: task.teamId,
    link: `/work/tasks/${encodeURIComponent(task.key)}`,
    text: parts.join('\n')
  }
}

const taskToSimilarRecord = (task: Task): SimilarSourceRecord => taskRowToSimilarRecord(task)

const taskSimilarColumns = {
  id: tasks.id,
  workspaceId: tasks.workspaceId,
  teamId: tasks.teamId,
  key: tasks.taskKey,
  title: tasks.title,
  promise: tasks.promise,
  description: tasks.description,
  acceptanceCriteria: tasks.acceptanceCriteriaJson
}

const readTaskIn = (tx: Transaction, workspaceId: string, id: string) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    const [row] = yield* tx
      .select(taskSimilarColumns)
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.id, id), readableTeam(tasks.teamId, reader)))
      .limit(1)

    return row === undefined ? undefined : taskRowToSimilarRecord(row)
  })

const readTasksManyIn = (tx: Transaction, workspaceId: string, ids: readonly string[]) =>
  Effect.gen(function* () {
    if (ids.length === 0) return new Map<string, SimilarSourceRecord>()

    const reader = yield* TeamReader

    const rows = yield* tx
      .select(taskSimilarColumns)
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), inArray(tasks.id, [...ids]), readableTeam(tasks.teamId, reader)))

    const result = new Map<string, SimilarSourceRecord>()

    for (const row of rows) result.set(row.id, taskRowToSimilarRecord(row))

    return result
  })

const lexicalTasksIn = (tx: Transaction, { workspaceId, scope, text, exclude, limit, after }: SimilarLexicalQuery) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader
    const scopeFilter = scope === 'workspace' ? undefined : eq(tasks.teamId, scope.teamId)
    const excludeFilter = exclude?.kind === 'task' ? ne(tasks.id, exclude.id) : undefined

    // Build an OR tsquery from the deduplicated stemmed lexemes so long Task texts match partial overlaps
    // and rank by cover density weighted toward title/Promise ('A') over description/criteria ('B').
    const tsqExpr = sql`query.tsq`
    const rankExpr = sql<number>`ts_rank_cd(${tasks.search}, ${tsqExpr})::float8`

    const afterFilter =
      after === undefined
        ? undefined
        : sql`(${rankExpr} < ${after.rank}::float8 OR (${rankExpr} = ${after.rank}::float8 AND ${tasks.id} > ${after.id}))`

    const conditions: (SQL | undefined)[] = [
      eq(tasks.workspaceId, workspaceId),
      sql`query.tsq IS NOT NULL`,
      sql`${tasks.search} @@ query.tsq`,
      readableTeam(tasks.teamId, reader),
      scopeFilter,
      excludeFilter,
      afterFilter
    ]

    const result = yield* tx.execute<{ readonly id: string; readonly rank: number }>(sql`
      SELECT
        ${tasks.id} AS id,
        ${rankExpr} AS rank
      FROM ${tasks},
      LATERAL (
        SELECT string_agg(format('%L', lexeme), ' | ')::tsquery AS tsq
        FROM unnest(tsvector_to_array(to_tsvector('english', ${text}))) AS lexeme
      ) AS query
      WHERE ${and(...conditions)}
      ORDER BY rank DESC, ${tasks.id} ASC
      LIMIT ${limit}
    `)

    return result.rows.map((row): SimilarLexicalHit => ({
      kind: 'task',
      id: row.id,
      rank: Number(row.rank)
    }))
  })

export interface TaskSimilarHandlerOptions {
  readonly db: KitmanDbValue
  readonly tasks: TaskRepository['Service']
}

/**
 * Registers the `task` kind for `similar()`.
 * - Reads go through `TaskRepository` under the caller's live `TeamReader` (or directly on `tx` for `*In`).
 * - Lexical search uses the generated `tasks.search` `tsvector` column with OR-ed lexemes from the query text.
 */
export const makeTaskSimilarHandler = (options: TaskSimilarHandlerOptions): SimilarKindHandler => ({
  kind: 'task',
  read: ({ workspaceId, id }) =>
    options.tasks.find(TaskId.make(id)).pipe(
      Effect.map(found => {
        if (Option.isNone(found) || found.value.workspaceId !== workspaceId) return undefined

        return taskToSimilarRecord(found.value)
      })
    ),
  readIn: (tx, { workspaceId, id }) => readTaskIn(tx, workspaceId, id),
  readMany: ({ workspaceId, ids }) =>
    options.tasks.findAll(ids.map(id => TaskId.make(id))).pipe(
      Effect.map(found => {
        const result = new Map<string, SimilarSourceRecord>()

        for (const task of found) {
          if (task.workspaceId !== workspaceId) continue

          result.set(task.id, taskToSimilarRecord(task))
        }

        return result
      })
    ),
  readManyIn: (tx, { workspaceId, ids }) => readTasksManyIn(tx, workspaceId, ids),
  lexical: input => lexicalTasksIn(options.db, input),
  lexicalIn: (tx, input) => lexicalTasksIn(tx, input)
})

const taskOnlyEmbeddingStore = (db: Transaction): EmbeddingStoreValue => ({
  replaceSlices: () => Effect.die('replaceSlices is not supported by task-only similar service'),
  deleteSource: () => Effect.die('deleteSource is not supported by task-only similar service'),
  retarget: () => Effect.die('retarget is not supported by task-only similar service'),
  nearest: input => nearestIn(db, input),
  nearestIn: (tx, input) => nearestIn(tx, input)
})

/**
 * Constructs a `task`-kind-only `SimilarServiceValue` backed purely by `db`/`tx` (no `TaskRepository`,
 * `QueryEmbedding`, `AppConfig`, or `similar.ts` runtime dependency).
 *
 * Used by admission, settlement, worker, and step-start paths that run `collectSimilarTaggedTasks`
 * with `to: { kind: 'task', id }` and `kinds: ['task']` so every path computes identical
 * `inputHash`/`baseInputHash` values inside the caller's transaction without layer or import cycles.
 */
export const taskSimilarIn = (db: Transaction, cursorSecret = createId()): SimilarServiceValue => {
  const handler: SimilarKindHandler = {
    kind: 'task',
    read: ({ workspaceId, id }) => readTaskIn(db, workspaceId, id),
    readIn: (tx, { workspaceId, id }) => readTaskIn(tx, workspaceId, id),
    readMany: ({ workspaceId, ids }) => readTasksManyIn(db, workspaceId, ids),
    readManyIn: (tx, { workspaceId, ids }) => readTasksManyIn(tx, workspaceId, ids),
    lexical: input => lexicalTasksIn(db, input),
    lexicalIn: (tx, input) => lexicalTasksIn(tx, input)
  }

  const findOptions: SimilarFindOptions = {
    registry: {
      get: kind => (kind === 'task' ? handler : undefined),
      kinds: () => ['task']
    },
    embeddingStore: taskOnlyEmbeddingStore(db),
    queryEmbedding: {
      embed: () =>
        Effect.fail(
          new ApplicationError(
            'query_embedding_unavailable',
            'Query embedding is not configured on the task-only similar service.'
          )
        )
    },
    cursorSecret
  }

  return {
    find: input => findSimilarIn(db, input, findOptions, false),
    findIn: (tx, input) => findSimilarIn(tx, input, findOptions, true),
    recordClick: () =>
      Effect.fail(
        new ApplicationError(
          'record_click_unavailable',
          'recordClick is not supported on the task-only similar helper.'
        )
      )
  }
}
