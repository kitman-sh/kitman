import { docSections, taskTeams } from '@kitman/db'
import { readableTeam, TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, eq, inArray, ne, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { DOC_SOURCE_TYPE, kitDocLink } from './doc-embedding-source'
import {
  formatSimilarTitle,
  similarOrTsQuery,
  type SimilarKindHandler,
  type SimilarLexicalHit,
  type SimilarSourceRecord
} from './similar'

interface DocSectionReadRow {
  readonly id: string
  readonly ownerTeamId: string | null
  readonly sourceKind: 'guide' | 'kit'
  readonly teamKey: string | null
  readonly title: string
  readonly link: string
  readonly body: string
}

const docToSimilarRecord = (row: DocSectionReadRow): SimilarSourceRecord => ({
  kind: DOC_SOURCE_TYPE,
  id: row.id,
  title: formatSimilarTitle(row.title, 'Doc'),
  owner: row.ownerTeamId === null ? { kind: 'workspace' } : { kind: 'team', teamId: row.ownerTeamId },
  ownerTeamId: row.ownerTeamId,
  link: row.sourceKind === 'kit' ? kitDocLink(row.ownerTeamId, row.teamKey) : row.link,
  text: [row.title, row.body].filter(part => part.trim().length > 0).join('\n')
})

const readAuthorizedDocs = (
  db: KitmanDbValue,
  workspaceId: string,
  ids: readonly string[],
  reader: TeamReaderValue | undefined
): Effect.Effect<readonly DocSectionReadRow[], Error> => {
  if (ids.length === 0) return Effect.succeed([])

  return db
    .select({
      id: docSections.id,
      ownerTeamId: docSections.ownerTeamId,
      sourceKind: docSections.sourceKind,
      teamKey: taskTeams.key,
      title: docSections.title,
      link: docSections.link,
      body: docSections.body
    })
    .from(docSections)
    .leftJoin(
      taskTeams,
      and(eq(taskTeams.teamId, docSections.ownerTeamId), eq(taskTeams.workspaceId, docSections.workspaceId))
    )
    .where(
      and(
        eq(docSections.workspaceId, workspaceId),
        inArray(docSections.id, [...ids]),
        readableTeam(docSections.ownerTeamId, reader)
      )
    )
}

export interface DocSimilarHandlerOptions {
  readonly db: KitmanDbValue
}

/**
 * Registers the `doc` kind for `similar()`.
 * - Guides (`owner_team_id IS NULL`) and Workspace-layer Kit docs (`owner_team_id IS NULL`) are readable by every Workspace member.
 * - Team-layer Kit docs (`owner_team_id = teamId`) are readable only by that Team's readers under `TeamReader`.
 * - Lexical search uses the generated `doc_sections.search` `tsvector` column.
 */
export const makeDocSimilarHandler = (options: DocSimilarHandlerOptions): SimilarKindHandler => ({
  kind: DOC_SOURCE_TYPE,
  read: ({ workspaceId, id }) =>
    Effect.gen(function* () {
      const reader = yield* TeamReader
      const [row] = yield* readAuthorizedDocs(options.db, workspaceId, [id], reader)

      return row === undefined ? undefined : docToSimilarRecord(row)
    }),
  readMany: ({ workspaceId, ids }) =>
    Effect.gen(function* () {
      const reader = yield* TeamReader
      const rows = yield* readAuthorizedDocs(options.db, workspaceId, ids, reader)
      const result = new Map<string, SimilarSourceRecord>()

      for (const row of rows) {
        result.set(row.id, docToSimilarRecord(row))
      }

      return result
    }),
  lexical: ({ workspaceId, scope, text, exclude, limit, after }) =>
    Effect.gen(function* () {
      const reader = yield* TeamReader
      const scopeFilter = scope === 'workspace' ? undefined : eq(docSections.ownerTeamId, scope.teamId)
      const excludeFilter = exclude?.kind === DOC_SOURCE_TYPE ? ne(docSections.id, exclude.id) : undefined
      const rankExpr = sql<number>`ts_rank_cd(${docSections.search}, query.tsq)::float8`

      const afterFilter =
        after === undefined
          ? undefined
          : sql`(${rankExpr} < ${after.rank}::float8 OR (${rankExpr} = ${after.rank}::float8 AND ${docSections.id} > ${after.id}))`

      const conditions: (SQL | undefined)[] = [
        eq(docSections.workspaceId, workspaceId),
        sql`query.tsq IS NOT NULL`,
        sql`${docSections.search} @@ query.tsq`,
        readableTeam(docSections.ownerTeamId, reader),
        scopeFilter,
        excludeFilter,
        afterFilter
      ]

      const result = yield* options.db.execute<{ readonly id: string; readonly rank: number }>(sql`
        SELECT
          ${docSections.id} AS id,
          ${rankExpr} AS rank
        FROM ${docSections},
        ${similarOrTsQuery(text)}
        WHERE ${and(...conditions)}
        ORDER BY rank DESC, ${docSections.id} ASC
        LIMIT ${limit}
      `)

      return result.rows.map((row): SimilarLexicalHit => ({
        kind: DOC_SOURCE_TYPE,
        id: row.id,
        rank: Number(row.rank)
      }))
    })
})
