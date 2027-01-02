import { feedbackTaskTitle } from '@kitman/core/kitman-feedback'
import type { JsonValue } from '@kitman/core/runtime-type'
import { kitmanFeedback, tasks, teamMembers, teams } from '@kitman/db'
import { readableTeam, TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, eq, inArray, ne, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import {
  extractFeedbackPersonText,
  KITMAN_FEEDBACK_SOURCE_TYPE,
  type FeedbackDestination
} from './kitman-feedback-embedding-source'
import {
  formatSimilarTitle,
  similarOrTsQuery,
  type SimilarKindHandler,
  type SimilarLexicalHit,
  type SimilarSourceRecord
} from './similar'

/**
 * Matches the existing Kitman Feedback read authority:
 * a triager of the destination Team, OR a reader of the linked Task.
 * Senders and other Workspace members who are neither read nothing; autonomous agents (no person) read nothing.
 */
export const readableKitmanFeedbackSql = (
  destination: FeedbackDestination,
  reader: TeamReaderValue | undefined
): SQL => {
  if (reader === undefined) return sql`true`

  if (reader.person === undefined) return sql`false`

  const person = reader.person

  return sql`(
    EXISTS (
      SELECT 1 FROM ${teamMembers}
      JOIN ${teams} ON ${teams.id} = ${teamMembers.teamId}
      WHERE ${teamMembers.teamId} = ${destination.teamId}
        AND ${teams.organizationId} = ${destination.workspaceId}
        AND ${teamMembers.userId} = ${person}
    )
    OR EXISTS (
      SELECT 1 FROM ${tasks} AS fb_task
      WHERE fb_task.id = ${kitmanFeedback.taskId}
        AND fb_task.workspace_id = ${destination.workspaceId}
        AND ${readableTeam(sql`fb_task.team_id`, { person })}
    )
  )`
}

interface KitmanFeedbackReadRow {
  readonly id: string
  readonly kind: 'bug' | 'idea'
  readonly payload: JsonValue
  readonly taskKey: string | null
}

const feedbackToSimilarRecord = (
  row: KitmanFeedbackReadRow,
  destination: FeedbackDestination
): SimilarSourceRecord | undefined => {
  const personText = extractFeedbackPersonText(row.payload)

  if (personText === undefined) return undefined

  return {
    kind: KITMAN_FEEDBACK_SOURCE_TYPE,
    id: row.id,
    title: formatSimilarTitle(personText, feedbackTaskTitle(row.kind)),
    owner: { kind: 'team', teamId: destination.teamId },
    ownerTeamId: destination.teamId,
    link: row.taskKey !== null ? `/work/tasks/${encodeURIComponent(row.taskKey)}` : '/work/teams',
    text: personText
  }
}

const readAuthorizedFeedback = (
  db: KitmanDbValue,
  destination: FeedbackDestination,
  ids: readonly string[],
  reader: TeamReaderValue | undefined
): Effect.Effect<readonly KitmanFeedbackReadRow[], Error> => {
  if (ids.length === 0) return Effect.succeed([])

  if (reader !== undefined && reader.person === undefined) return Effect.succeed([])

  return db
    .select({
      id: kitmanFeedback.id,
      kind: kitmanFeedback.kind,
      payload: kitmanFeedback.payload,
      taskKey: tasks.taskKey
    })
    .from(kitmanFeedback)
    .leftJoin(tasks, and(eq(tasks.id, kitmanFeedback.taskId), eq(tasks.workspaceId, destination.workspaceId)))
    .where(and(inArray(kitmanFeedback.id, [...ids]), readableKitmanFeedbackSql(destination, reader)))
}

export interface KitmanFeedbackSimilarHandlerOptions {
  readonly db: KitmanDbValue
  readonly destination: FeedbackDestination | undefined
}

/**
 * Registers the `kitman_feedback` kind for `similar()`.
 * - Served only in the configured destination Workspace, scoped to the destination Team.
 * - Reader is strictly a triager of the destination Team OR a reader of the linked Task.
 * - Lexical search runs over the person's own text (`payload->>'text'`) using English full-text search.
 */
export const makeKitmanFeedbackSimilarHandler = (options: KitmanFeedbackSimilarHandlerOptions): SimilarKindHandler => ({
  kind: KITMAN_FEEDBACK_SOURCE_TYPE,
  read: ({ workspaceId, id }) =>
    Effect.gen(function* () {
      const destination = options.destination

      if (destination === undefined || workspaceId !== destination.workspaceId) return undefined

      const reader = yield* TeamReader
      const [row] = yield* readAuthorizedFeedback(options.db, destination, [id], reader)

      return row === undefined ? undefined : feedbackToSimilarRecord(row, destination)
    }),
  readMany: ({ workspaceId, ids }) =>
    Effect.gen(function* () {
      const destination = options.destination

      if (destination === undefined || workspaceId !== destination.workspaceId) return new Map()

      const reader = yield* TeamReader
      const rows = yield* readAuthorizedFeedback(options.db, destination, ids, reader)
      const result = new Map<string, SimilarSourceRecord>()

      for (const row of rows) {
        const record = feedbackToSimilarRecord(row, destination)

        if (record !== undefined) result.set(row.id, record)
      }

      return result
    }),
  lexical: ({ workspaceId, scope, text, exclude, limit, after }) =>
    Effect.gen(function* () {
      const destination = options.destination

      if (destination === undefined || workspaceId !== destination.workspaceId) return []

      if (scope !== 'workspace' && scope.teamId !== destination.teamId) return []

      const reader = yield* TeamReader

      if (reader !== undefined && reader.person === undefined) return []

      const excludeFilter =
        exclude?.kind === KITMAN_FEEDBACK_SOURCE_TYPE ? ne(kitmanFeedback.id, exclude.id) : undefined

      const searchVector = sql`to_tsvector('english', ${kitmanFeedback.payload}->>'text')`
      const rankExpr = sql<number>`ts_rank_cd(${searchVector}, query.tsq)::float8`

      const afterFilter =
        after === undefined
          ? undefined
          : sql`(${rankExpr} < ${after.rank}::float8 OR (${rankExpr} = ${after.rank}::float8 AND ${kitmanFeedback.id} > ${after.id}))`

      const conditions: (SQL | undefined)[] = [
        sql`jsonb_typeof(${kitmanFeedback.payload}->'text') = 'string'`,
        sql`query.tsq IS NOT NULL`,
        sql`${searchVector} @@ query.tsq`,
        readableKitmanFeedbackSql(destination, reader),
        excludeFilter,
        afterFilter
      ]

      const result = yield* options.db.execute<{ readonly id: string; readonly rank: number }>(sql`
        SELECT
          ${kitmanFeedback.id} AS id,
          ${rankExpr} AS rank
        FROM ${kitmanFeedback},
        ${similarOrTsQuery(text)}
        WHERE ${and(...conditions)}
        ORDER BY rank DESC, ${kitmanFeedback.id} ASC
        LIMIT ${limit}
      `)

      return result.rows.map((row): SimilarLexicalHit => ({
        kind: KITMAN_FEEDBACK_SOURCE_TYPE,
        id: row.id,
        rank: Number(row.rank)
      }))
    })
})
