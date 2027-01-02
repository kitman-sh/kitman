import { runArtifacts, runs } from '@kitman/db'
import { readableRun, TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, eq, inArray, ne, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { ALLOWED_RUN_OUTPUT_ARTIFACT_KINDS, RUN_OUTPUT_SOURCE_TYPE } from './run-output-embedding-source'
import {
  formatSimilarTitle,
  similarOrTsQuery,
  type SimilarKindHandler,
  type SimilarLexicalHit,
  type SimilarSourceRecord
} from './similar'

const allowedKinds = [...ALLOWED_RUN_OUTPUT_ARTIFACT_KINDS]

interface RunOutputReadRow {
  readonly id: string
  readonly runId: string
  readonly teamId: string | null
  readonly kind: string
  readonly title: string
  readonly text: string
}

const runOutputToSimilarRecord = (row: RunOutputReadRow): SimilarSourceRecord => {
  const parts = [row.title, row.text].flatMap(part => {
    const trimmed = part.trim()

    return trimmed.length > 0 ? [trimmed] : []
  })

  return {
    kind: RUN_OUTPUT_SOURCE_TYPE,
    id: row.id,
    title: formatSimilarTitle(row.title, row.kind),
    owner: row.teamId === null ? { kind: 'workspace' } : { kind: 'team', teamId: row.teamId },
    ownerTeamId: row.teamId,
    link: `/runs/${encodeURIComponent(row.runId)}#artifact-${encodeURIComponent(row.id)}`,
    text: parts.join('\n')
  }
}

const readAuthorizedRunOutputs = (
  db: KitmanDbValue,
  workspaceId: string,
  ids: readonly string[],
  reader: TeamReaderValue | undefined
): Effect.Effect<readonly RunOutputReadRow[], Error> => {
  if (ids.length === 0) return Effect.succeed([])

  return db
    .select({
      id: runArtifacts.id,
      runId: runArtifacts.runId,
      teamId: runArtifacts.teamId,
      kind: runArtifacts.kind,
      title: runArtifacts.title,
      text: runArtifacts.text
    })
    .from(runArtifacts)
    .innerJoin(runs, eq(runs.id, runArtifacts.runId))
    .where(
      and(
        eq(runArtifacts.workspaceId, workspaceId),
        eq(runs.workspaceId, workspaceId),
        inArray(runArtifacts.id, [...ids]),
        inArray(runArtifacts.kind, allowedKinds),
        readableRun(reader)
      )
    )
}

export interface RunOutputSimilarHandlerOptions {
  readonly db: KitmanDbValue
}

/**
 * Registers the `run_output` kind for `similar()`.
 * - Restricted to `ALLOWED_RUN_OUTPUT_ARTIFACT_KINDS` exported by `run-output-embedding-source.ts`, so `'transcripts'`
 *   and any other disallowed kind can never be retrieved by lexical search, vector search, or used as a seed.
 * - Authorized through the owning Run's live `readableRun` rule under the caller's `TeamReader`.
 * - Lexical search uses the existing generated `run_artifacts.search` `tsvector` column.
 */
export const makeRunOutputSimilarHandler = (options: RunOutputSimilarHandlerOptions): SimilarKindHandler => ({
  kind: RUN_OUTPUT_SOURCE_TYPE,
  read: ({ workspaceId, id }) =>
    Effect.gen(function* () {
      const reader = yield* TeamReader
      const [row] = yield* readAuthorizedRunOutputs(options.db, workspaceId, [id], reader)

      return row === undefined ? undefined : runOutputToSimilarRecord(row)
    }),
  readMany: ({ workspaceId, ids }) =>
    Effect.gen(function* () {
      const reader = yield* TeamReader
      const rows = yield* readAuthorizedRunOutputs(options.db, workspaceId, ids, reader)
      const result = new Map<string, SimilarSourceRecord>()

      for (const row of rows) {
        result.set(row.id, runOutputToSimilarRecord(row))
      }

      return result
    }),
  lexical: ({ workspaceId, scope, text, exclude, limit, after }) =>
    Effect.gen(function* () {
      const reader = yield* TeamReader
      const scopeFilter = scope === 'workspace' ? undefined : eq(runArtifacts.teamId, scope.teamId)
      const excludeFilter = exclude?.kind === RUN_OUTPUT_SOURCE_TYPE ? ne(runArtifacts.id, exclude.id) : undefined
      const rankExpr = sql<number>`ts_rank_cd(${runArtifacts.search}, query.tsq)::float8`

      const afterFilter =
        after === undefined
          ? undefined
          : sql`(${rankExpr} < ${after.rank}::float8 OR (${rankExpr} = ${after.rank}::float8 AND ${runArtifacts.id} > ${after.id}))`

      const conditions: (SQL | undefined)[] = [
        eq(runArtifacts.workspaceId, workspaceId),
        eq(runs.workspaceId, workspaceId),
        inArray(runArtifacts.kind, allowedKinds),
        sql`query.tsq IS NOT NULL`,
        sql`${runArtifacts.search} @@ query.tsq`,
        readableRun(reader),
        scopeFilter,
        excludeFilter,
        afterFilter
      ]

      const result = yield* options.db.execute<{ readonly id: string; readonly rank: number }>(sql`
        SELECT
          ${runArtifacts.id} AS id,
          ${rankExpr} AS rank
        FROM ${runArtifacts}
        INNER JOIN ${runs} ON ${runs.id} = ${runArtifacts.runId},
        ${similarOrTsQuery(text)}
        WHERE ${and(...conditions)}
        ORDER BY rank DESC, ${runArtifacts.id} ASC
        LIMIT ${limit}
      `)

      return result.rows.map((row): SimilarLexicalHit => ({
        kind: RUN_OUTPUT_SOURCE_TYPE,
        id: row.id,
        rank: Number(row.rank)
      }))
    })
})
