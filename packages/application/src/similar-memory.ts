import { type SimilarOwner } from '@kitman/core'
import { citedProposals, memories, missions, repoBindings, tasks, teams, visions } from '@kitman/db'
import { readableMission, readableTeam, readableVision, TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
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

const missionCheck = (id: SQL, reader: TeamReaderValue | undefined): SQL => readableMission(id, reader) ?? sql`true`

const visionCheck = (id: SQL, reader: TeamReaderValue | undefined): SQL => readableVision(id, reader) ?? sql`true`

/**
 * Matches accepted Memory visible to `reader` per CONTEXT.md Memory rules:
 * - Workspace/loop/kit Memory is visible Workspace-wide.
 * - Team/Task/repository Memory requires the owning record to exist in the Workspace and its Team to be readable.
 * - Mission/Vision Memory requires the subject to exist in the Workspace and be readable (private Mission/Vision
 *   Memory is visible to its members and never to outsiders).
 * - Memory citing a Transcript in `cited_proposals` requires every cited Run's Team to be readable.
 */
const readableMemorySql = (workspaceId: string, reader: TeamReaderValue | undefined): SQL => {
  const scopeAllowed = sql`(
    (${memories.scopeType} = 'workspace' AND ${memories.scopeId} = ${workspaceId})
    OR (${memories.scopeType} = 'loop')
    OR (${memories.scopeType} = 'kit')
    OR (${memories.scopeType} = 'team' AND EXISTS (
      SELECT 1 FROM ${teams} AS mem_team
      WHERE mem_team.id = ${memories.scopeId}
        AND mem_team.organization_id = ${workspaceId}
        AND ${teamCheck(sql`mem_team.id`, reader)}
    ))
    OR (${memories.scopeType} = 'task' AND EXISTS (
      SELECT 1 FROM ${tasks} AS mem_task
      WHERE mem_task.id = ${memories.scopeId}
        AND mem_task.workspace_id = ${workspaceId}
        AND ${teamCheck(sql`mem_task.team_id`, reader)}
    ))
    OR (${memories.scopeType} = 'repository' AND EXISTS (
      SELECT 1 FROM ${repoBindings} AS mem_repo
      WHERE mem_repo.id = ${memories.scopeId}
        AND mem_repo.workspace_id = ${workspaceId}
        AND ${teamCheck(sql`mem_repo.team_id`, reader)}
    ))
    OR (${memories.scopeType} = 'mission' AND EXISTS (
      SELECT 1 FROM ${missions} AS mem_mission
      WHERE mem_mission.id = ${memories.scopeId}
        AND mem_mission.workspace_id = ${workspaceId}
        AND ${missionCheck(sql`mem_mission.id`, reader)}
    ))
    OR (${memories.scopeType} = 'vision' AND EXISTS (
      SELECT 1 FROM ${visions} AS mem_vision
      WHERE mem_vision.id = ${memories.scopeId}
        AND mem_vision.workspace_id = ${workspaceId}
        AND ${visionCheck(sql`mem_vision.id`, reader)}
    ))
  )`

  if (reader === undefined) return scopeAllowed

  const citedReadable = sql`NOT EXISTS (
    SELECT 1
    FROM ${citedProposals} AS cp
    CROSS JOIN LATERAL jsonb_array_elements(cp.citations_json) AS cited
    WHERE cp.subject_kind = 'memory'
      AND cp.subject_id = ${memories.id}
      AND NOT ${teamCheck(sql`(cited ->> 'teamId')`, reader)}
  )`

  return sql`(${scopeAllowed} AND ${citedReadable})`
}

const memoryTeamScopeSql = (workspaceId: string, teamId: string): SQL => sql`(
  (${memories.scopeType} = 'team' AND ${memories.scopeId} = ${teamId})
  OR (${memories.scopeType} = 'task' AND EXISTS (
    SELECT 1 FROM ${tasks} AS scope_task
    WHERE scope_task.id = ${memories.scopeId}
      AND scope_task.workspace_id = ${workspaceId}
      AND scope_task.team_id = ${teamId}
  ))
  OR (${memories.scopeType} = 'repository' AND EXISTS (
    SELECT 1 FROM ${repoBindings} AS scope_repo
    WHERE scope_repo.id = ${memories.scopeId}
      AND scope_repo.workspace_id = ${workspaceId}
      AND scope_repo.team_id = ${teamId}
  ))
)`

interface MemoryReadRow {
  readonly id: string
  readonly scopeType: string
  readonly scopeId: string
  readonly content: string
  readonly taskTeamId: string | null
  readonly repoTeamId: string | null
}

interface ResolvedOwner {
  readonly owner: SimilarOwner
  readonly ownerTeamId: string | null
}

const memoryOwnerOf = (row: MemoryReadRow): ResolvedOwner => {
  switch (row.scopeType) {
    case 'team':
      return { owner: { kind: 'team', teamId: row.scopeId }, ownerTeamId: row.scopeId }
    case 'task':
      return row.taskTeamId === null
        ? { owner: { kind: 'workspace' }, ownerTeamId: null }
        : { owner: { kind: 'team', teamId: row.taskTeamId }, ownerTeamId: row.taskTeamId }
    case 'repository':
      return row.repoTeamId === null
        ? { owner: { kind: 'workspace' }, ownerTeamId: null }
        : { owner: { kind: 'team', teamId: row.repoTeamId }, ownerTeamId: row.repoTeamId }
    default:
      return { owner: { kind: 'workspace' }, ownerTeamId: null }
  }
}

const memoryToSimilarRecord = (row: MemoryReadRow): SimilarSourceRecord => {
  const { owner, ownerTeamId } = memoryOwnerOf(row)

  return {
    kind: 'memory',
    id: row.id,
    title: formatSimilarTitle(row.content, 'Memory'),
    owner,
    ownerTeamId,
    link: `/knowledge?tab=memory#memory-${encodeURIComponent(row.id)}`,
    text: row.content
  }
}

const readAuthorizedMemories = (
  db: KitmanDbValue,
  workspaceId: string,
  ids: readonly string[],
  reader: TeamReaderValue | undefined
): Effect.Effect<readonly MemoryReadRow[], Error> => {
  if (ids.length === 0) return Effect.succeed([])

  return db
    .select({
      id: memories.id,
      scopeType: memories.scopeType,
      scopeId: memories.scopeId,
      content: memories.content,
      taskTeamId: tasks.teamId,
      repoTeamId: repoBindings.teamId
    })
    .from(memories)
    .leftJoin(
      tasks,
      and(eq(memories.scopeType, 'task'), eq(tasks.id, memories.scopeId), eq(tasks.workspaceId, workspaceId))
    )
    .leftJoin(
      repoBindings,
      and(
        eq(memories.scopeType, 'repository'),
        eq(repoBindings.id, memories.scopeId),
        eq(repoBindings.workspaceId, workspaceId)
      )
    )
    .where(
      and(
        eq(memories.workspaceId, workspaceId),
        eq(memories.status, 'accepted'),
        inArray(memories.id, [...ids]),
        readableMemorySql(workspaceId, reader)
      )
    )
}

export interface MemorySimilarHandlerOptions {
  readonly db: KitmanDbValue
}

/**
 * Checks whether `reader` may read a Memory's scope and cited Transcripts regardless of Memory approval status.
 * Used when a non-admin member retries a failed Memory that has been rejected since, so private-scope or
 * private-citation Memories are never exposed or removed by unauthorized callers.
 */
export const isMemoryReadableBy = (
  db: KitmanDbValue | Parameters<Parameters<KitmanDbValue['transaction']>[0]>[0],
  workspaceId: string,
  memoryId: string,
  reader: TeamReaderValue | undefined
): Effect.Effect<boolean, Error> =>
  db
    .select({ id: memories.id })
    .from(memories)
    .where(
      and(eq(memories.workspaceId, workspaceId), eq(memories.id, memoryId), readableMemorySql(workspaceId, reader))
    )
    .limit(1)
    .pipe(Effect.map(rows => rows.length > 0))

/**
 * Registers the `memory` kind for `similar()`.
 * - Only `status = 'accepted'` Memory is eligible (rejected/proposed/deprecated return not-found as a seed and are omitted as candidates).
 * - Authorization enforces live Memory visibility rules including private Teams, Tasks, repositories, Missions, Visions, and cited Transcripts.
 * - Lexical search uses the generated `memories.search` `tsvector` column (`memories` stores content only, with no title column).
 */
export const makeMemorySimilarHandler = (options: MemorySimilarHandlerOptions): SimilarKindHandler => ({
  kind: 'memory',
  read: ({ workspaceId, id }) =>
    Effect.gen(function* () {
      const reader = yield* TeamReader
      const [row] = yield* readAuthorizedMemories(options.db, workspaceId, [id], reader)

      return row === undefined ? undefined : memoryToSimilarRecord(row)
    }),
  readMany: ({ workspaceId, ids }) =>
    Effect.gen(function* () {
      const reader = yield* TeamReader
      const rows = yield* readAuthorizedMemories(options.db, workspaceId, ids, reader)
      const result = new Map<string, SimilarSourceRecord>()

      for (const row of rows) {
        result.set(row.id, memoryToSimilarRecord(row))
      }

      return result
    }),
  lexical: ({ workspaceId, scope, text, exclude, limit, after }) =>
    Effect.gen(function* () {
      const reader = yield* TeamReader
      const scopeFilter = scope === 'workspace' ? undefined : memoryTeamScopeSql(workspaceId, scope.teamId)
      const excludeFilter = exclude?.kind === 'memory' ? ne(memories.id, exclude.id) : undefined
      const rankExpr = sql<number>`ts_rank_cd(${memories.search}, query.tsq)::float8`

      const afterFilter =
        after === undefined
          ? undefined
          : sql`(${rankExpr} < ${after.rank}::float8 OR (${rankExpr} = ${after.rank}::float8 AND ${memories.id} > ${after.id}))`

      const conditions: (SQL | undefined)[] = [
        eq(memories.workspaceId, workspaceId),
        eq(memories.status, 'accepted'),
        sql`query.tsq IS NOT NULL`,
        sql`${memories.search} @@ query.tsq`,
        readableMemorySql(workspaceId, reader),
        scopeFilter,
        excludeFilter,
        afterFilter
      ]

      const result = yield* options.db.execute<{ readonly id: string; readonly rank: number }>(sql`
        SELECT
          ${memories.id} AS id,
          ${rankExpr} AS rank
        FROM ${memories},
        ${similarOrTsQuery(text)}
        WHERE ${and(...conditions)}
        ORDER BY rank DESC, ${memories.id} ASC
        LIMIT ${limit}
      `)

      return result.rows.map((row): SimilarLexicalHit => ({
        kind: 'memory',
        id: row.id,
        rank: Number(row.rank)
      }))
    })
})
