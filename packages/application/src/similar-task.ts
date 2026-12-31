import { tasks } from '@kitman/db'
import { readableTeam, TeamReader } from '@kitman/db/team-reader'
import type { TaskRepository } from '@kitman/tasks/application'
import { TaskId, type Task } from '@kitman/tasks/domain'
import { and, eq, ne, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import type { KitmanDbValue } from './db'
import type { SimilarKindHandler, SimilarLexicalHit, SimilarSourceRecord } from './similar'

const taskToSimilarRecord = (task: Task): SimilarSourceRecord => {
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

export interface TaskSimilarHandlerOptions {
  readonly db: KitmanDbValue
  readonly tasks: TaskRepository['Service']
}

/**
 * Registers the `task` kind for `similar()`.
 * - Reads go through `TaskRepository` under the caller's live `TeamReader`.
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
  lexical: ({ workspaceId, scope, text, exclude, limit, after }) =>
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

      const result = yield* options.db.execute<{ readonly id: string; readonly rank: number }>(sql`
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
})
