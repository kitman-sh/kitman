import { readableTeam, TeamReader } from '@kitman/db/team-reader'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { digestSha256 } from '@kitman/core/crypto'
import type { GlobalSearchItem, GlobalSearchKind, GlobalSearchPage, TaskStateCategory } from '@kitman/core'
import { programLoops } from '@kitman/application'
import { labels, runners, taskKeys, taskLabels, tasks, workflowStates } from '@kitman/db'
import { and, asc, eq, gt, ilike, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as SqlClient from 'effect/sql/SqlClient'
import { BadRequestError } from '../http-error'
import { Db, type DbValue } from '../infra/db'

const DefaultGlobalSearchLimit = 24

const MaxGlobalSearchLimit = 50

const kindOrder = {
  task: 0,
  loop: 1,
  runner: 2
} satisfies Record<GlobalSearchKind, number>

type GlobalSearchPosition = {
  readonly rank: number
  readonly normalizedTitle: string
  readonly kindOrder: number
  readonly id: string
}

type GlobalSearchRankedItem = GlobalSearchItem & GlobalSearchPosition

type GlobalSearchSourceQuery = {
  readonly workspaceId: string
  readonly teamId: string
  readonly query: string
  readonly limit: number
  readonly after?: GlobalSearchPosition
}

export interface GlobalSearchSourceReaders {
  readonly tasks: (input: GlobalSearchSourceQuery) => Effect.Effect<readonly GlobalSearchRankedItem[], Error>
  readonly loops: (input: GlobalSearchSourceQuery) => Effect.Effect<readonly GlobalSearchRankedItem[], Error>
  readonly runners: (input: GlobalSearchSourceQuery) => Effect.Effect<readonly GlobalSearchRankedItem[], Error>
}

type GlobalSearchInput = {
  readonly workspaceId: string
  readonly teamId: string
  readonly query: string
  readonly limit?: number
  readonly cursor?: string
  readonly includeRunners: boolean
}

interface GlobalSearchServiceValue {
  readonly search: (input: GlobalSearchInput) => Effect.Effect<GlobalSearchPage, Error>
}

export class GlobalSearchService extends Context.Service<GlobalSearchService, GlobalSearchServiceValue>()(
  'GlobalSearchService'
) {}

function normalizeQuery(value: string) {
  return value.trim().replace(/\s+/g, ' ').toLocaleLowerCase()
}

function digest(value: string) {
  return digestSha256(value, 'base64url').slice(0, 16)
}

function cursorChecksum(payload: readonly unknown[]) {
  return digest(`global-search.v1:${JSON.stringify(payload)}`)
}

function encodeCursor(input: GlobalSearchInput, query: string, position: GlobalSearchPosition) {
  const payload = [
    1,
    digest(input.workspaceId),
    digest(input.teamId),
    digest(query),
    input.includeRunners ? 1 : 0,
    position.rank,
    position.normalizedTitle,
    position.kindOrder,
    position.id
  ] as const

  return Buffer.from(JSON.stringify([...payload, cursorChecksum(payload)]), 'utf8').toString('base64url')
}

function decodeCursor(cursor: string, input: GlobalSearchInput, query: string): GlobalSearchPosition {
  try {
    const decoded: unknown = decodeJsonStringSync(Buffer.from(cursor, 'base64url').toString('utf8'))

    if (!Array.isArray(decoded) || decoded.length !== 10) throw new Error('invalid cursor')
    const [version, workspace, team, queryHash, runners, rank, normalizedTitle, sourceOrder, id, checksum] = decoded
    const payload = decoded.slice(0, 9)

    if (
      version !== 1 ||
      workspace !== digest(input.workspaceId) ||
      team !== digest(input.teamId) ||
      queryHash !== digest(query) ||
      runners !== (input.includeRunners ? 1 : 0) ||
      !RuntimeType.isNumber(rank) ||
      !Number.isSafeInteger(rank) ||
      rank < 0 ||
      rank > 3 ||
      !RuntimeType.isString(normalizedTitle) ||
      normalizedTitle.length === 0 ||
      normalizedTitle.length > 500 ||
      !RuntimeType.isNumber(sourceOrder) ||
      !Number.isSafeInteger(sourceOrder) ||
      sourceOrder < 0 ||
      sourceOrder > 3 ||
      !RuntimeType.isString(id) ||
      id.length === 0 ||
      id.length > 240 ||
      checksum !== cursorChecksum(payload)
    )
      throw new Error('invalid cursor')

    return { rank, normalizedTitle, kindOrder: sourceOrder, id }
  } catch {
    throw new BadRequestError('The Global Search continuation cursor is invalid for this query and scope.')
  }
}

function compareRanked(left: GlobalSearchPosition, right: GlobalSearchPosition) {
  return (
    left.rank - right.rank ||
    left.normalizedTitle.localeCompare(right.normalizedTitle) ||
    left.kindOrder - right.kindOrder ||
    left.id.localeCompare(right.id)
  )
}

function publicItem(item: GlobalSearchRankedItem): GlobalSearchItem {
  return {
    id: item.id,
    kind: item.kind,
    title: item.title,
    subtitle: item.subtitle,
    to: item.to,
    ...(item.task === undefined ? undefined : { task: item.task })
  }
}

export function makeGlobalSearchService(readers: GlobalSearchSourceReaders): GlobalSearchServiceValue {
  return GlobalSearchService.of({
    search: input =>
      Effect.gen(function* () {
        const query = normalizeQuery(input.query)
        const limit = input.limit ?? DefaultGlobalSearchLimit

        if (!Number.isSafeInteger(limit) || limit < 1 || limit > MaxGlobalSearchLimit)
          return yield* new BadRequestError('Global Search limit must be between 1 and 50.')

        if (query.length > 200) return yield* new BadRequestError('Global Search query is too long.')

        const scope = { workspaceId: input.workspaceId, teamId: input.teamId }

        if (query.length === 0) {
          return {
            scope,
            query,
            items: [],
            pageInfo: { limit, hasNextPage: false },
            completeness: 'complete'
          }
        }

        const after = input.cursor === undefined ? undefined : decodeCursor(input.cursor, input, query)

        const sourceInput: GlobalSearchSourceQuery = {
          ...scope,
          query,
          limit: limit + 1,
          ...(after === undefined ? undefined : { after })
        }

        const sources = [
          readers.tasks(sourceInput),
          readers.loops(sourceInput),
          ...(input.includeRunners ? [readers.runners(sourceInput)] : [])
        ]

        const ranked = (yield* Effect.all(sources, { concurrency: 'unbounded' })).flat().sort(compareRanked)
        const visible = ranked.slice(0, limit)
        const hasNextPage = ranked.length > limit
        const last = visible.at(-1)

        return {
          scope,
          query,
          items: visible.map(publicItem),
          pageInfo:
            hasNextPage && last
              ? { limit, hasNextPage: true, nextCursor: encodeCursor(input, query, last) }
              : { limit, hasNextPage: false },
          completeness: hasNextPage ? 'partial' : 'complete'
        }
      })
  })
}

function titleRank(title: SQLWrapper, query: string) {
  return sql<number>`case
    when lower(${title}) = ${query} then 0
    when left(lower(${title}), length(${query})) = ${query} then 1
    when position(${query} in lower(${title})) > 0 then 2
    else 3
  end`
}

/** `titleRank`, for a title read outside the database. */
function titleRankOf(title: string, query: string) {
  const lower = title.toLowerCase()

  if (lower === query) return 0

  if (lower.startsWith(query)) return 1

  return lower.includes(query) ? 2 : 3
}

function containsQuery(query: string, ...fields: SQLWrapper[]) {
  return sql<boolean>`position(${query} in lower(concat_ws(' ', ${sql.join(fields, sql`, `)}))) > 0`
}

function afterPosition(
  rank: SQL<number>,
  normalizedTitle: SQL<string>,
  sourceOrder: number,
  id: SQLWrapper,
  after: GlobalSearchPosition | undefined
) {
  if (after === undefined) return

  return or(
    gt(rank, after.rank),
    and(eq(rank, after.rank), gt(normalizedTitle, after.normalizedTitle)),
    and(eq(rank, after.rank), eq(normalizedTitle, after.normalizedTitle), sql`${sourceOrder} > ${after.kindOrder}`),
    and(
      eq(rank, after.rank),
      eq(normalizedTitle, after.normalizedTitle),
      sql`${sourceOrder} = ${after.kindOrder}`,
      gt(id, after.id)
    )
  )
}

function createDatabaseReaders(db: DbValue, client: SqlClient.SqlClient): GlobalSearchSourceReaders {
  return {
    tasks: input =>
      Effect.gen(function* () {
        const reader = yield* TeamReader
        const normalizedTitle = sql<string>`lower(${tasks.title})`

        // The Workspace makes the key a point read on its unique index, rather than a scan of every Workspace's keys.
        const keyed = sql<boolean>`exists (
          select 1 from ${taskKeys}
          where ${taskKeys.workspaceId} = ${input.workspaceId}
            and ${taskKeys.key} = upper(${input.query})
            and ${taskKeys.taskId} = ${tasks.id}
        )`

        const rank = sql<number>`case when ${keyed} then 0 else ${titleRank(tasks.title, input.query)} end`

        const pattern = `%${input.query.replaceAll(/[\\%_]/g, character => `\\${character}`)}%`

        // Ranked and limited on tasks alone, so only the page joins its workflow states. Each match arm reads an index:
        // trigrams for title and description, and key and label matches come back as arrays, so the arms OR into one
        // bitmap instead of building every Task's label list.
        const matched = db
          .select({
            id: tasks.id,
            title: tasks.title,
            key: tasks.taskKey,
            stateId: tasks.stateId,
            normalizedTitle: normalizedTitle.as('normalized_title'),
            rank: rank.as('rank')
          })
          .from(tasks)
          .where(
            and(
              eq(tasks.workspaceId, input.workspaceId),
              readableTeam(tasks.teamId, reader),
              or(
                ilike(tasks.title, pattern),
                ilike(tasks.description, pattern),
                sql`${tasks.id} = any(array(
                  select ${taskKeys.taskId} from ${taskKeys}
                  where ${taskKeys.workspaceId} = ${input.workspaceId} and ${taskKeys.key} = upper(${input.query})
                ))`,
                sql`${tasks.id} = any(array(
                  select ${taskLabels.taskId} from ${labels}
                  join ${taskLabels} on ${taskLabels.labelId} = ${labels.id}
                  where ${labels.workspaceId} = ${input.workspaceId} and ${ilike(labels.name, pattern)}
                ))`
              ),
              afterPosition(rank, normalizedTitle, kindOrder.task, tasks.id, input.after)
            )
          )
          .orderBy(asc(rank), asc(normalizedTitle), asc(tasks.id))
          .limit(input.limit)
          .as('matched')

        const { sql: text, params } = db
          .select({
            id: matched.id,
            title: matched.title,
            key: matched.key,
            state: workflowStates.name,
            category: workflowStates.category,
            color: workflowStates.color,
            normalizedTitle: matched.normalizedTitle,
            rank: matched.rank
          })
          .from(matched)
          .innerJoin(workflowStates, eq(workflowStates.id, matched.stateId))
          .orderBy(asc(matched.rank), asc(matched.normalizedTitle), asc(matched.id))
          .toSQL()

        // Unprepared, so Postgres plans it for this Workspace and text: a prepared statement's generic plan sizes every
        // Workspace by the average and filters a large one's Tasks one by one.
        const rows = yield* client.unsafe(text, params).valuesUnprepared

        return rows.map(([id, title, key, state, category, color, normalized, rankValue]) => ({
          id: String(id),
          kind: 'task' as const,
          title: String(title),
          subtitle: `${String(key)} / ${String(state)}`,
          task: {
            key: String(key),
            // SAFETY: the workflow_states_category_check constraint holds the column to these categories.
            state: { name: String(state), category: String(category) as TaskStateCategory, color: String(color) }
          },
          to: `/work/tasks/${encodeURIComponent(String(key))}`,
          rank: Number(rankValue),
          normalizedTitle: String(normalized),
          kindOrder: kindOrder.task
        }))
      }),
    loops: input =>
      Effect.map(programLoops(db, input), loops =>
        loops
          .filter(loop => `${loop.title} ${loop.outcome ?? ''}`.toLowerCase().includes(input.query))
          .map(loop => ({
            id: loop.id,
            kind: 'loop' as const,
            title: loop.title,
            subtitle: `${loop.kit} loop`,
            to: `/loops/${encodeURIComponent(loop.id)}`,
            rank: titleRankOf(loop.title, input.query),
            normalizedTitle: loop.title.toLowerCase(),
            kindOrder: kindOrder.loop
          }))
          .filter(item => input.after === undefined || compareRanked(item, input.after) > 0)
          .sort(compareRanked)
          .slice(0, input.limit)
      ),
    runners: input =>
      Effect.gen(function* () {
        const normalizedTitle = sql<string>`lower(${runners.name})`
        const rank = titleRank(runners.name, input.query)

        const rows = yield* db
          .select({
            id: runners.id,
            title: runners.name,
            status: runners.status,
            normalizedTitle,
            rank
          })
          .from(runners)
          .where(
            and(
              eq(runners.workspaceId, input.workspaceId),
              containsQuery(input.query, runners.name, runners.status, sql`coalesce(${runners.labels}::text, '')`),
              afterPosition(rank, normalizedTitle, kindOrder.runner, runners.id, input.after)
            )
          )
          .orderBy(asc(rank), asc(normalizedTitle), asc(runners.id))
          .limit(input.limit)

        return rows.map(row => ({
          id: row.id,
          kind: 'runner' as const,
          title: row.title,
          subtitle: `${row.status} runner`,
          to: '/runners',
          rank: Number(row.rank),
          normalizedTitle: row.normalizedTitle,
          kindOrder: kindOrder.runner
        }))
      })
  }
}

export const GlobalSearchServiceLive = Layer.effect(
  GlobalSearchService,
  Effect.gen(function* () {
    return makeGlobalSearchService(createDatabaseReaders(yield* Db, yield* SqlClient.SqlClient))
  })
)
