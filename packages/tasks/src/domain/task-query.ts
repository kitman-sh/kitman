import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import { ProjectId, LabelId, MilestoneId, TaskId, TaskTypeId, TeamId, UserId, WorkflowStateId } from './ids'
import { TaskDeliveryStatus } from './delivery'
import { Priority } from './priority'
import { StateCategory } from './workflow'

const negate = { negate: Schema.optionalKey(Schema.Boolean) }

const someOf = <S extends Schema.Top>(item: S) =>
  Schema.Array(item).check(Schema.isMinLength(1), Schema.isMaxLength(100))

const inList = <Field extends string, S extends Schema.Top>(field: Field, item: S) =>
  Schema.Struct({ field: Schema.Literal(field), op: Schema.Literal('in'), value: someOf(item), ...negate })

const Instant = Schema.String.check(
  Schema.makeFilter((value: string) => !Number.isNaN(Date.parse(value)) || 'an ISO date or time')
)

/** At least one end; `from` no later than `to`. */
const DateRange = Schema.Struct({ from: Schema.optionalKey(Instant), to: Schema.optionalKey(Instant) }).check(
  Schema.makeFilter(range => {
    if (range.from === undefined && range.to === undefined) return 'a range with a start, an end or both'

    return range.from === undefined || range.to === undefined || Date.parse(range.from) <= Date.parse(range.to)
      ? undefined
      : 'a range that starts before it ends'
  })
)

/** `me` is whoever runs the query. */
export const TaskCondition = Schema.Union([
  inList('team', TeamId),
  inList('state', WorkflowStateId),
  inList('stateCategory', StateCategory),
  inList('assignee', Schema.Union([Schema.Literals(['me', 'none']), UserId])),
  inList('creator', Schema.Union([Schema.Literal('me'), UserId])),
  inList('priority', Priority),
  Schema.Struct({
    field: Schema.Literal('labels'),
    op: Schema.Literals(['any', 'all', 'none']),
    value: someOf(LabelId),
    ...negate
  }),
  inList('repository', Schema.Union([Schema.Literal('none'), Schema.String])),
  inList('project', Schema.Union([Schema.Literal('none'), ProjectId])),
  inList('milestone', Schema.Union([Schema.Literal('none'), MilestoneId])),
  Schema.Struct({ field: Schema.Literal('parent'), op: Schema.Literals(['any', 'none']), ...negate }),
  Schema.Struct({ field: Schema.Literal('parent'), op: Schema.Literal('is'), value: TaskId, ...negate }),
  inList('type', TaskTypeId),
  Schema.Struct({
    field: Schema.Literal('text'),
    op: Schema.Literal('contains'),
    value: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(200)),
    ...negate
  }),
  Schema.Struct({
    field: Schema.Literals(['created', 'updated']),
    op: Schema.Literal('between'),
    value: DateRange,
    ...negate
  }),
  Schema.Struct({
    field: Schema.Literal('run'),
    op: Schema.Literal('is'),
    value: Schema.Literals(['active', 'needs_person', 'none']),
    ...negate
  }),
  Schema.Struct({ field: Schema.Literal('delivery'), op: Schema.Literal('is'), value: TaskDeliveryStatus, ...negate })
])

export type TaskCondition = typeof TaskCondition.Type

export const TaskFilter = Schema.Struct({
  match: Schema.Literals(['all', 'any']),
  conditions: Schema.Array(TaskCondition).check(Schema.isMaxLength(50))
})

export type TaskFilter = typeof TaskFilter.Type

export const TaskGrouping = Schema.Literals([
  'none',
  'state',
  'type',
  'assignee',
  'priority',
  'repository',
  'project',
  'milestone',
  'delivery'
])

export type TaskGrouping = typeof TaskGrouping.Type

export const TaskOrdering = Schema.Literals(['manual', 'priority', 'created', 'updated', 'key'])

export type TaskOrdering = typeof TaskOrdering.Type

export const TaskQuery = Schema.Struct({
  filter: TaskFilter,
  grouping: TaskGrouping,
  ordering: TaskOrdering,
  layout: Schema.Literals(['list', 'board']),
  includeTriage: Schema.Boolean
})

export type TaskQuery = typeof TaskQuery.Type

export class InvalidTaskQuery extends Schema.TaggedError<InvalidTaskQuery>()('InvalidTaskQuery', {
  reason: Schema.String
}) {
  override get message() {
    return this.reason
  }
}

const decodeQuery = Schema.decodeResult(Schema.fromJsonString(TaskQuery))

/** The query written as JSON, or why a condition's operator or value does not fit its field. */
export const validateTaskQuery = (json: string): Result.Result<TaskQuery, InvalidTaskQuery> =>
  Result.mapError(decodeQuery(json), error => new InvalidTaskQuery({ reason: error.message }))

/** Whether a Task in the state can match the query, so a board shows a lane for it. */
export const stateCanMatch = (query: TaskQuery, state: { readonly id: string; readonly category: StateCategory }) => {
  if (!query.includeTriage && state.category === 'triage') return false

  const required = query.filter.match === 'all' || query.filter.conditions.length === 1 ? query.filter.conditions : []

  return required.every(condition => {
    const named =
      condition.field === 'stateCategory'
        ? condition.value.includes(state.category)
        : condition.field === 'state'
          ? condition.value.some(stateId => stateId === state.id)
          : undefined

    return named === undefined || named !== (condition.negate === true)
  })
}

/** A Team view's tabs: Active is unstarted and started, All is everything but Triage. */
export const TaskListTab = Schema.Literals(['active', 'backlog', 'all'])

export type TaskListTab = typeof TaskListTab.Type

const tabCategories: Record<TaskListTab, readonly StateCategory[]> = {
  active: ['unstarted', 'started'],
  backlog: ['backlog'],
  all: []
}

export const presetQuery = (tab: TaskListTab): TaskQuery => {
  const categories = tabCategories[tab]

  return {
    filter: {
      match: 'all',
      conditions: categories.length === 0 ? [] : [{ field: 'stateCategory', op: 'in', value: categories }]
    },
    grouping: 'state',
    ordering: 'manual',
    layout: 'list',
    includeTriage: false
  }
}
