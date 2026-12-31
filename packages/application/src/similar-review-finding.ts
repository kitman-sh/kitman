import { reviewFindingTexts, runArtifacts, runs } from '@kitman/db'
import { readableRun, TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, eq, ne, or, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import {
  formatReviewFindingSourceId,
  parseReviewFindingSourceId,
  REVIEW_FINDING_ARTIFACT_KIND,
  REVIEW_FINDING_SOURCE_TYPE
} from './review-finding-embedding-source'
import {
  formatSimilarTitle,
  similarOrTsQuery,
  type SimilarKindHandler,
  type SimilarLexicalHit,
  type SimilarSourceRecord
} from './similar'

interface ReviewFindingReadRow {
  readonly artifactId: string
  readonly findingId: string
  readonly runId: string
  readonly teamId: string | null
  readonly detail: string
}

const reviewFindingToSimilarRecord = (row: ReviewFindingReadRow): SimilarSourceRecord => {
  const id = formatReviewFindingSourceId(row.artifactId, row.findingId)

  return {
    kind: REVIEW_FINDING_SOURCE_TYPE,
    id,
    title: formatSimilarTitle(row.detail, row.findingId),
    owner: row.teamId === null ? { kind: 'workspace' } : { kind: 'team', teamId: row.teamId },
    ownerTeamId: row.teamId,
    link: `/runs/${encodeURIComponent(row.runId)}?artifact=${encodeURIComponent(row.artifactId)}#finding-${encodeURIComponent(row.findingId)}`,
    text: row.detail
  }
}

const findingTieBreak = (artifactId: string, ordinal: number, findingId: string): string =>
  `${artifactId}\0${String(ordinal).padStart(10, '0')}\0${findingId}`

const readAuthorizedReviewFindings = (
  db: KitmanDbValue,
  workspaceId: string,
  ids: readonly string[],
  reader: TeamReaderValue | undefined
): Effect.Effect<readonly ReviewFindingReadRow[], Error> => {
  const pairs = ids.flatMap(id => {
    const parsed = parseReviewFindingSourceId(id)

    return parsed === undefined ? [] : [parsed]
  })

  if (pairs.length === 0) return Effect.succeed([])

  const pairFilters = pairs.map(pair =>
    and(eq(reviewFindingTexts.artifactId, pair.artifactId), eq(reviewFindingTexts.findingId, pair.findingId))
  )

  return db
    .select({
      artifactId: reviewFindingTexts.artifactId,
      findingId: reviewFindingTexts.findingId,
      runId: runArtifacts.runId,
      teamId: runArtifacts.teamId,
      detail: reviewFindingTexts.detail
    })
    .from(reviewFindingTexts)
    .innerJoin(runArtifacts, eq(runArtifacts.id, reviewFindingTexts.artifactId))
    .innerJoin(runs, eq(runs.id, runArtifacts.runId))
    .where(
      and(
        eq(runArtifacts.workspaceId, workspaceId),
        eq(runs.workspaceId, workspaceId),
        eq(runArtifacts.kind, REVIEW_FINDING_ARTIFACT_KIND),
        readableRun(reader),
        or(...pairFilters)
      )
    )
}

export interface ReviewFindingSimilarHandlerOptions {
  readonly db: KitmanDbValue
}

/**
 * Registers the `review_finding` kind for `similar()`.
 * - Source IDs use `<artifactId>:<findingId>` via `formatReviewFindingSourceId` / `parseReviewFindingSourceId`.
 * - Lexical search runs over `review_finding_texts`, ordered within each artifact by `ordinal`.
 * - Authorized through the owning artifact's Run `readableRun` rule under the caller's live `TeamReader`.
 */
export const makeReviewFindingSimilarHandler = (options: ReviewFindingSimilarHandlerOptions): SimilarKindHandler => ({
  kind: REVIEW_FINDING_SOURCE_TYPE,
  read: ({ workspaceId, id }) =>
    Effect.gen(function* () {
      const reader = yield* TeamReader
      const [row] = yield* readAuthorizedReviewFindings(options.db, workspaceId, [id], reader)

      return row === undefined ? undefined : reviewFindingToSimilarRecord(row)
    }),
  readMany: ({ workspaceId, ids }) =>
    Effect.gen(function* () {
      const reader = yield* TeamReader
      const rows = yield* readAuthorizedReviewFindings(options.db, workspaceId, ids, reader)
      const result = new Map<string, SimilarSourceRecord>()

      for (const row of rows) {
        result.set(formatReviewFindingSourceId(row.artifactId, row.findingId), reviewFindingToSimilarRecord(row))
      }

      return result
    }),
  lexical: ({ workspaceId, scope, text, exclude, filter, limit, after }) =>
    Effect.gen(function* () {
      const reader = yield* TeamReader
      const scopeFilter = scope === 'workspace' ? undefined : eq(runArtifacts.teamId, scope.teamId)

      const repoFilter = filter?.repoBindingId === undefined ? undefined : eq(runs.repoBindingId, filter.repoBindingId)

      const excludeLineageFilter =
        filter?.excludeRootRunId === undefined ? undefined : ne(runArtifacts.rootRunId, filter.excludeRootRunId)

      const excludePair =
        exclude?.kind === REVIEW_FINDING_SOURCE_TYPE ? parseReviewFindingSourceId(exclude.id) : undefined

      const excludeFilter =
        excludePair === undefined
          ? undefined
          : sql`NOT (${reviewFindingTexts.artifactId} = ${excludePair.artifactId} AND ${reviewFindingTexts.findingId} = ${excludePair.findingId})`

      const rankExpr = sql<number>`ts_rank_cd(${reviewFindingTexts.search}, query.tsq)::float8`
      const afterPair = after === undefined ? undefined : parseReviewFindingSourceId(after.id)

      const afterFilter =
        after === undefined || afterPair === undefined
          ? undefined
          : sql`(
              ${rankExpr} < ${after.rank}::float8
              OR (${rankExpr} = ${after.rank}::float8 AND (
                ${reviewFindingTexts.artifactId} > ${afterPair.artifactId}
                OR (${reviewFindingTexts.artifactId} = ${afterPair.artifactId} AND (
                  ${reviewFindingTexts.ordinal} > COALESCE(
                    (SELECT rf_cur.ordinal FROM ${reviewFindingTexts} AS rf_cur
                     WHERE rf_cur.artifact_id = ${afterPair.artifactId}
                       AND rf_cur.finding_id = ${afterPair.findingId}),
                    -1
                  )
                  OR (${reviewFindingTexts.ordinal} = COALESCE(
                    (SELECT rf_cur.ordinal FROM ${reviewFindingTexts} AS rf_cur
                     WHERE rf_cur.artifact_id = ${afterPair.artifactId}
                       AND rf_cur.finding_id = ${afterPair.findingId}),
                    -1
                  ) AND ${reviewFindingTexts.findingId} > ${afterPair.findingId})
                ))
              ))
            )`

      const conditions: (SQL | undefined)[] = [
        eq(runArtifacts.workspaceId, workspaceId),
        eq(runs.workspaceId, workspaceId),
        eq(runArtifacts.kind, REVIEW_FINDING_ARTIFACT_KIND),
        sql`query.tsq IS NOT NULL`,
        sql`${reviewFindingTexts.search} @@ query.tsq`,
        readableRun(reader),
        scopeFilter,
        repoFilter,
        excludeLineageFilter,
        excludeFilter,
        afterFilter
      ]

      const result = yield* options.db.execute<{
        readonly artifact_id: string
        readonly finding_id: string
        readonly ordinal: number
        readonly rank: number
      }>(sql`
        SELECT
          ${reviewFindingTexts.artifactId} AS artifact_id,
          ${reviewFindingTexts.findingId} AS finding_id,
          ${reviewFindingTexts.ordinal} AS ordinal,
          ${rankExpr} AS rank
        FROM ${reviewFindingTexts}
        INNER JOIN ${runArtifacts} ON ${runArtifacts.id} = ${reviewFindingTexts.artifactId}
        INNER JOIN ${runs} ON ${runs.id} = ${runArtifacts.runId},
        ${similarOrTsQuery(text)}
        WHERE ${and(...conditions)}
        ORDER BY rank DESC, ${reviewFindingTexts.artifactId} ASC, ${reviewFindingTexts.ordinal} ASC, ${reviewFindingTexts.findingId} ASC
        LIMIT ${limit}
      `)

      return result.rows.map((row): SimilarLexicalHit => {
        const ordinal = Number(row.ordinal)

        return {
          kind: REVIEW_FINDING_SOURCE_TYPE,
          id: formatReviewFindingSourceId(row.artifact_id, row.finding_id),
          rank: Number(row.rank),
          tieBreak: findingTieBreak(row.artifact_id, ordinal, row.finding_id)
        }
      })
    })
})
