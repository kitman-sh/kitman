import { toDate } from '@kitman/core/time'
import { runs, taskKeys, taskLabels, tasks, taskTeams, taskTypes, workflowStates } from '@kitman/db'
import { and, eq, gte, inArray, isNotNull, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm'
import type { PgColumn } from 'drizzle-orm/pg-core'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  priorityValue,
  stateCategories,
  taskDeliveryRank,
  TaskDeliveryStatus,
  type TaskCondition,
  type TaskGrouping,
  type TaskOrdering,
  type TaskQuery,
  type UserId
} from '../domain'
import { taskDeliveryRankSql } from './task-delivery-sql'

/** The Workspace the query reads, and who `me` names. */
type Context = { readonly workspaceId: string; readonly person?: UserId }

const never = sql`false`

/** `none` matches no value; `me` the person running the query, or nobody when there is none. */
const oneOf = (column: PgColumn, values: readonly string[], context: Context) => {
  const ids = values.flatMap(value => {
    if (value === 'none') return []

    if (value === 'me') return context.person === undefined ? [] : [context.person]

    return [value]
  })

  return or(values.includes('none') ? isNull(column) : undefined, ids.length > 0 ? inArray(column, ids) : never)
}

const unfinishedRun = ['pending', 'running', 'blocked'] as const

/** Whether the Task has a run in one of the statuses, from the Workspace's such runs read once (see labelled). */
const withRunIn = (statuses: readonly (typeof runs.$inferSelect)['status'][], context: Context) =>
  sql`(${tasks.id} IN (SELECT ${runs.taskId} FROM ${runs} WHERE ${runs.workspaceId} = ${context.workspaceId} AND ${inArray(runs.status, [...statuses])}))`

const latestRunStatus = sql`(SELECT ${runs.status} FROM ${runs} WHERE ${runs.taskId} = ${tasks.id} ORDER BY ${runs.createdAt} DESC, ${runs.id} DESC LIMIT 1)`

/**
 * Whether the Task is among those with the labels, which Postgres reads once into a hashed SubPlan. As an EXISTS the
 * generic plan semi-joins it and rescans the labels' rows for each Task of a large team; IN stays a SubPlan only
 * inside an expression, hence IS TRUE. Neither side is ever null, so NOT of it means "without the labels".
 */
const labelled = (labelIds: readonly string[], having?: SQL) =>
  sql`(${tasks.id} IN (SELECT ${taskLabels.taskId} FROM ${taskLabels} WHERE ${inArray(taskLabels.labelId, [...labelIds])}${having ?? sql``}))`

const escapeLike = (text: string) => text.replaceAll(/[\\%_]/g, character => `\\${character}`)

const conditionSql = (condition: TaskCondition, context: Context): SQL | undefined => {
  switch (condition.field) {
    case 'team':
      return inArray(tasks.teamId, [...condition.value])
    case 'state':
      return inArray(tasks.stateId, [...condition.value])
    case 'stateCategory':
      return inArray(tasks.stateCategory, [...condition.value])
    case 'assignee':
      return oneOf(tasks.assigneeId, condition.value, context)
    case 'creator':
      return and(eq(tasks.creatorActorType, 'human'), oneOf(tasks.creatorActorId, condition.value, context))
    case 'priority':
      return inArray(tasks.priority, condition.value.map(priorityValue))
    case 'labels':
      switch (condition.op) {
        case 'any':
          return sql`${labelled(condition.value)} IS TRUE`
        case 'none':
          return sql`NOT ${labelled(condition.value)}`
        case 'all':
          return sql`${labelled(
            condition.value,
            sql` GROUP BY ${taskLabels.taskId} HAVING count(DISTINCT ${taskLabels.labelId}) = ${new Set(condition.value).size}`
          )} IS TRUE`
      }

      return undefined
    case 'repository':
      return oneOf(tasks.repoBindingId, condition.value, context)
    case 'project':
      return oneOf(tasks.projectId, condition.value, context)
    case 'milestone':
      return oneOf(tasks.milestoneId, condition.value, context)
    case 'parent':
      switch (condition.op) {
        case 'any':
          return isNotNull(tasks.parentId)
        case 'none':
          return isNull(tasks.parentId)
        case 'is':
          return eq(tasks.parentId, condition.value)
      }

      return undefined
    case 'type':
      return inArray(tasks.typeId, [...condition.value])
    case 'text': {
      const pattern = escapeLike(condition.value)

      // The keys come back as an array, so the three arms OR into one bitmap of trigram reads; a correlated EXISTS
      // made Postgres filter every Task of the scope by ILIKE instead (12,699 Tasks: 37 ms -> 1-3 ms).
      return sql`(${tasks.title} ILIKE ${`%${pattern}%`} OR ${tasks.description} ILIKE ${`%${pattern}%`} OR ${tasks.id} = ANY(ARRAY(
        SELECT ${taskKeys.taskId} FROM ${taskKeys}
        WHERE ${taskKeys.workspaceId} = ${context.workspaceId}
          AND ${taskKeys.key} ILIKE ${`${pattern}%`}
      )))`
    }

    case 'created':
    case 'updated': {
      const column = condition.field === 'created' ? tasks.createdAt : tasks.updatedAt

      return and(
        condition.value.from === undefined ? undefined : gte(column, toDate(condition.value.from)),
        condition.value.to === undefined ? undefined : lte(column, toDate(condition.value.to))
      )
    }

    case 'run':
      switch (condition.value) {
        case 'active':
          return sql`${withRunIn(unfinishedRun, context)} IS TRUE`
        // Only a Task with a blocked run can have one as its latest, so the cheap check goes first.
        case 'needs_person':
          return sql`${withRunIn(['blocked'], context)} IS TRUE AND ${latestRunStatus} = 'blocked'`
        case 'none':
          return sql`NOT EXISTS (SELECT 1 FROM ${runs} WHERE ${runs.taskId} = ${tasks.id})`
      }

      return undefined
    case 'delivery':
      return sql`${taskDeliveryRankSql(tasks.id)} = ${taskDeliveryRank(condition.value)}`
  }
}

/** A negated condition also matches the Tasks the condition leaves unknown, such as those with no repository. */
const matching = (condition: TaskCondition, context: Context) => {
  const matched = conditionSql(condition, context) ?? sql`true`

  return condition.negate === true ? sql`NOT coalesce((${matched}), false)` : matched
}

/**
 * The workflow states whose Tasks can match: those in the categories every match must be in. A Task's category is
 * its state's, so a board need not read the Tasks of a column the query excludes.
 */
export const statesMatchedSql = (query: TaskQuery) =>
  and(
    query.includeTriage ? undefined : ne(workflowStates.category, 'triage'),
    ...(query.filter.match === 'all' || query.filter.conditions.length === 1
      ? query.filter.conditions.flatMap(condition =>
          condition.field === 'stateCategory' && condition.negate !== true
            ? [inArray(workflowStates.category, [...condition.value])]
            : []
        )
      : [])
  )

/** Whether the query's statement needs `taskDeliveryRanks`. */
export const readsDelivery = (query: TaskQuery) =>
  query.grouping === 'delivery' || query.filter.conditions.some(condition => condition.field === 'delivery')

export const filterSql = (query: TaskQuery, context: Context) => {
  const conditions = query.filter.conditions.map(condition => matching(condition, context))

  return and(
    query.includeTriage ? undefined : sql`${tasks.stateCategory} <> 'triage'`,
    conditions.length === 0 ? undefined : query.filter.match === 'all' ? and(...conditions) : or(...conditions)
  )
}

type SortKey = { readonly expr: SQL; readonly type: 'int' | 'text' | 'time'; readonly descending?: boolean }

const int = (expr: SQL): SortKey => ({ expr, type: 'int' })

const text = (expr: SQL): SortKey => ({ expr, type: 'text' })

/** Tasks without the value come last. */
const valueThenNone = (column: PgColumn): readonly SortKey[] => [
  int(sql`(${column} IS NULL)::int`),
  text(sql`coalesce(${column}, '')`)
]

const priorityRank = int(sql`CASE ${tasks.priority} WHEN 0 THEN 5 ELSE ${tasks.priority} END`)

/**
 * Each state's position, read once per statement as a map from state id. A join to workflow_states per Task makes
 * the generic plan probe the states index for every Task of a large Workspace.
 */
const statePosition = (workspaceId: string) =>
  sql`((SELECT jsonb_object_agg(${workflowStates.id}, ${workflowStates.position}) FROM ${workflowStates} WHERE ${workflowStates.teamId} IN (SELECT ${taskTeams.teamId} FROM ${taskTeams} WHERE ${taskTeams.workspaceId} = ${workspaceId})) ->> ${tasks.stateId})::int`

const groupKeys = (workspaceId: string): Record<TaskGrouping, readonly SortKey[]> => ({
  none: [],
  state: [
    int(
      sql`array_position(ARRAY[${sql.join(
        stateCategories.map(category => sql`${category}`),
        sql`, `
      )}]::text[], ${tasks.stateCategory})`
    ),
    int(statePosition(workspaceId))
  ],
  type: [
    int(sql`coalesce((SELECT ${taskTypes.position} FROM ${taskTypes} WHERE ${taskTypes.id} = ${tasks.typeId}), 0)`),
    text(sql`${tasks.typeId}`)
  ],
  assignee: valueThenNone(tasks.assigneeId),
  priority: [priorityRank],
  repository: valueThenNone(tasks.repoBindingId),
  project: valueThenNone(tasks.projectId),
  milestone: valueThenNone(tasks.milestoneId),
  delivery: [int(sql`coalesce(${taskDeliveryRankSql(tasks.id)}, ${TaskDeliveryStatus.literals.length + 1})`)]
})

const orderKeys: Record<TaskOrdering, readonly SortKey[]> = {
  manual: [text(sql`${tasks.sortKey}`)],
  priority: [priorityRank],
  created: [{ expr: sql`${tasks.createdAt}`, type: 'time', descending: true }],
  updated: [{ expr: sql`${tasks.updatedAt}`, type: 'time', descending: true }],
  key: [text(sql`split_part(${tasks.taskKey}, '-', 1)`), int(sql`${tasks.number}`)]
}

/** Rows of a group together, then the ordering within it, then id so the order is total. */
const sortKeys = (query: TaskQuery, workspaceId: string): readonly SortKey[] => [
  ...groupKeys(workspaceId)[query.grouping],
  ...orderKeys[query.ordering],
  text(sql`${tasks.id}`)
]

const comparable = (key: SortKey) => (key.type === 'text' ? sql`(${key.expr}) COLLATE "C"` : key.expr)

const cursorValue = (key: SortKey, value: string | number) => {
  switch (key.type) {
    case 'int':
      return sql`${value}::int`
    case 'text':
      return sql`${String(value)} COLLATE "C"`
    case 'time':
      return sql`${String(value)}::timestamp`
  }
}

const Cursor = Schema.fromJsonString(Schema.Array(Schema.Union([Schema.String, Schema.Finite])))

const selected = (key: SortKey) =>
  key.type === 'time' ? sql`to_char(${key.expr}, 'YYYY-MM-DD"T"HH24:MI:SS.US')` : key.expr

/** Each row's position in the query's order, as the cursor that pages after it. */
export const cursorOf = (query: TaskQuery, workspaceId: string) =>
  sql<string>`jsonb_build_array(${sql.join(sortKeys(query, workspaceId).map(selected), sql`, `)})::text`

export const encodeCursor = (position: string) => Buffer.from(position).toString('base64url')

/** The rows after the cursor in the query's order; an unreadable cursor pages from the start. */
export const afterCursor = (query: TaskQuery, workspaceId: string, cursor: string | undefined) => {
  const keys = sortKeys(query, workspaceId)

  const values = Option.filter(
    cursor === undefined ? Option.none() : Schema.decodeOption(Cursor)(Buffer.from(cursor, 'base64url').toString()),
    found => found.length === keys.length
  )

  if (Option.isNone(values)) return undefined

  const beyond = keys.map((key, index) => {
    const value = values.value[index] ?? ''

    const earlier = keys
      .slice(0, index)
      .map((before, at) => sql`${comparable(before)} = ${cursorValue(before, values.value[at] ?? '')}`)

    const step = key.descending === true ? sql`<` : sql`>`

    return and(...earlier, sql`${comparable(key)} ${step} ${cursorValue(key, value)}`)
  })

  return or(...beyond)
}

export const orderSql = (query: TaskQuery, workspaceId: string) =>
  sortKeys(query, workspaceId).map(key =>
    key.descending === true ? sql`${comparable(key)} DESC` : sql`${comparable(key)} ASC`
  )
