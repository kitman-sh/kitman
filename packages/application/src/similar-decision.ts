import { type SimilarOwner } from '@kitman/core'
import { decisions, tasks, teams } from '@kitman/db'
import { readableTeam, TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, eq, inArray, ne, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import {
  formatSimilarTitle,
  similarOrTsQuery,
  type SimilarKindHandler,
  type SimilarLexicalHit,
  type SimilarSourceRecord
} from './similar'

const teamCheck = (id: SQL, reader: TeamReaderValue | undefined): SQL => readableTeam(id, reader) ?? sql`true`

/**
 * Matches Decisions visible to `reader`, agreeing with `resolveDecisionEffectiveTeamIn` and CONTEXT.md:
 * - Workspace/kit Decisions are visible Workspace-wide.
 * - Team/Task Decisions require the owning Team/Task to exist in the Workspace and its Team to be readable.
 * - Unknown scope types or missing/cross-Workspace targets fail closed.
 */
const readableDecisionSql = (workspaceId: string, reader: TeamReaderValue | undefined): SQL => sql`(
  (${decisions.scopeType} = 'workspace' AND ${decisions.scopeId} = ${workspaceId})
  OR (${decisions.scopeType} = 'kit')
  OR (${decisions.scopeType} = 'team' AND EXISTS (
    SELECT 1 FROM ${teams} AS dec_team
    WHERE dec_team.id = ${decisions.scopeId}
      AND dec_team.organization_id = ${workspaceId}
      AND ${teamCheck(sql`dec_team.id`, reader)}
  ))
  OR (${decisions.scopeType} = 'task' AND EXISTS (
    SELECT 1 FROM ${tasks} AS dec_task
    WHERE dec_task.id = ${decisions.scopeId}
      AND dec_task.workspace_id = ${workspaceId}
      AND ${teamCheck(sql`dec_task.team_id`, reader)}
  ))
)`

const decisionTeamScopeSql = (workspaceId: string, teamId: string): SQL => sql`(
  (${decisions.scopeType} = 'team' AND ${decisions.scopeId} = ${teamId})
  OR (${decisions.scopeType} = 'task' AND EXISTS (
    SELECT 1 FROM ${tasks} AS scope_task
    WHERE scope_task.id = ${decisions.scopeId}
      AND scope_task.workspace_id = ${workspaceId}
      AND scope_task.team_id = ${teamId}
  ))
)`

interface DecisionReadRow {
  readonly id: string
  readonly scopeType: string
  readonly scopeId: string
  readonly title: string
  readonly decision: string
  readonly rationale: string
  readonly alternativesJson: readonly string[]
  readonly consequencesJson: readonly string[]
  readonly taskTeamId: string | null
}

interface ResolvedOwner {
  readonly owner: SimilarOwner
  readonly ownerTeamId: string | null
}

const decisionOwnerOf = (row: DecisionReadRow): ResolvedOwner => {
  switch (row.scopeType) {
    case 'team':
      return { owner: { kind: 'team', teamId: row.scopeId }, ownerTeamId: row.scopeId }
    case 'task':
      return row.taskTeamId === null
        ? { owner: { kind: 'workspace' }, ownerTeamId: null }
        : { owner: { kind: 'team', teamId: row.taskTeamId }, ownerTeamId: row.taskTeamId }
    default:
      return { owner: { kind: 'workspace' }, ownerTeamId: null }
  }
}

const decisionToSimilarRecord = (row: DecisionReadRow): SimilarSourceRecord => {
  const { owner, ownerTeamId } = decisionOwnerOf(row)

  const parts = [row.title, row.decision, row.rationale, ...row.alternativesJson, ...row.consequencesJson].flatMap(
    part => {
      const trimmed = part.trim()

      return trimmed.length > 0 ? [trimmed] : []
    }
  )

  return {
    kind: 'decision',
    id: row.id,
    title: formatSimilarTitle(row.title, 'Decision'),
    owner,
    ownerTeamId,
    link: `/knowledge?tab=decisions#decision-${encodeURIComponent(row.id)}`,
    text: parts.join('\n')
  }
}

const readAuthorizedDecisions = (
  db: KitmanDbValue,
  workspaceId: string,
  ids: readonly string[],
  reader: TeamReaderValue | undefined
): Effect.Effect<readonly DecisionReadRow[], Error> => {
  if (ids.length === 0) return Effect.succeed([])

  return db
    .select({
      id: decisions.id,
      scopeType: decisions.scopeType,
      scopeId: decisions.scopeId,
      title: decisions.title,
      decision: decisions.decision,
      rationale: decisions.rationale,
      alternativesJson: decisions.alternativesJson,
      consequencesJson: decisions.consequencesJson,
      taskTeamId: tasks.teamId
    })
    .from(decisions)
    .leftJoin(
      tasks,
      and(eq(decisions.scopeType, 'task'), eq(tasks.id, decisions.scopeId), eq(tasks.workspaceId, workspaceId))
    )
    .where(
      and(
        eq(decisions.workspaceId, workspaceId),
        inArray(decisions.id, [...ids]),
        readableDecisionSql(workspaceId, reader)
      )
    )
}

export interface DecisionSimilarHandlerOptions {
  readonly db: KitmanDbValue
}

/**
 * Registers the `decision` kind for `similar()`.
 * - Every Decision status (`active`, `superseded`, `deprecated`) is eligible, matching `decision-embedding-source.ts`.
 * - Authorization enforces owning Team/Task visibility under the caller's live `TeamReader`.
 * - Lexical search uses the generated `decisions.search` `tsvector` column.
 */
export const makeDecisionSimilarHandler = (options: DecisionSimilarHandlerOptions): SimilarKindHandler => ({
  kind: 'decision',
  read: ({ workspaceId, id }) =>
    Effect.gen(function* () {
      const reader = yield* TeamReader
      const [row] = yield* readAuthorizedDecisions(options.db, workspaceId, [id], reader)

      return row === undefined ? undefined : decisionToSimilarRecord(row)
    }),
  readMany: ({ workspaceId, ids }) =>
    Effect.gen(function* () {
      const reader = yield* TeamReader
      const rows = yield* readAuthorizedDecisions(options.db, workspaceId, ids, reader)
      const result = new Map<string, SimilarSourceRecord>()

      for (const row of rows) {
        result.set(row.id, decisionToSimilarRecord(row))
      }

      return result
    }),
  lexical: ({ workspaceId, scope, text, exclude, limit, after }) =>
    Effect.gen(function* () {
      const reader = yield* TeamReader
      const scopeFilter = scope === 'workspace' ? undefined : decisionTeamScopeSql(workspaceId, scope.teamId)
      const excludeFilter = exclude?.kind === 'decision' ? ne(decisions.id, exclude.id) : undefined
      const rankExpr = sql<number>`ts_rank_cd(${decisions.search}, query.tsq)::float8`

      const afterFilter =
        after === undefined
          ? undefined
          : sql`(${rankExpr} < ${after.rank}::float8 OR (${rankExpr} = ${after.rank}::float8 AND ${decisions.id} > ${after.id}))`

      const conditions: (SQL | undefined)[] = [
        eq(decisions.workspaceId, workspaceId),
        sql`query.tsq IS NOT NULL`,
        sql`${decisions.search} @@ query.tsq`,
        readableDecisionSql(workspaceId, reader),
        scopeFilter,
        excludeFilter,
        afterFilter
      ]

      const result = yield* options.db.execute<{ readonly id: string; readonly rank: number }>(sql`
        SELECT
          ${decisions.id} AS id,
          ${rankExpr} AS rank
        FROM ${decisions},
        ${similarOrTsQuery(text)}
        WHERE ${and(...conditions)}
        ORDER BY rank DESC, ${decisions.id} ASC
        LIMIT ${limit}
      `)

      return result.rows.map((row): SimilarLexicalHit => ({
        kind: 'decision',
        id: row.id,
        rank: Number(row.rank)
      }))
    })
})
