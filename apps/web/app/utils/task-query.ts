import { missionCopy } from '~~/shared/types/mission-copy'
import type { SavedView, TeamTask, TeamTaskQuery } from '@kitman-sh/sdk/effect'
import { presetQuery, validateTaskQuery, type TaskListTab } from '@kitman/tasks/domain'
import * as Result from 'effect/Result'
import { deliveryStatuses } from './task-delivery'

export type TaskQuery = TeamTaskQuery

export type TaskFilter = TaskQuery['filter']

export type TaskCondition = TaskFilter['conditions'][number]

export type FilterField = TaskCondition['field']

export type Grouping = TaskQuery['grouping']

export type Ordering = TaskQuery['ordering']

export type { TaskListTab }

/** A condition as the filter bar edits it: a field, an operator, the values it names, and whether it is negated. */
export type FilterChip = {
  readonly field: FilterField
  readonly op: string
  readonly values: readonly string[]
  readonly negate: boolean
}

type Op = { readonly value: string; readonly label: string; readonly negated: string }

const is: Op = { value: 'in', label: 'is', negated: 'is not' }

/** Each field's label and operators, the first being a new chip's. */
export const filterFields: Record<FilterField, { readonly label: string; readonly ops: readonly Op[] }> = {
  team: { label: 'Team', ops: [is] },
  state: { label: 'State', ops: [is] },
  stateCategory: { label: 'State category', ops: [is] },
  assignee: { label: 'Assignee', ops: [is] },
  creator: { label: 'Creator', ops: [is] },
  priority: { label: 'Priority', ops: [is] },
  labels: {
    label: 'Labels',
    ops: [
      { value: 'any', label: 'include any of', negated: 'include none of' },
      { value: 'all', label: 'include all of', negated: 'lack one of' },
      { value: 'none', label: 'include none of', negated: 'include one of' }
    ]
  },
  repository: { label: 'Repository', ops: [is] },
  project: { label: missionCopy.noun, ops: [is] },
  milestone: { label: 'Milestone', ops: [is] },
  parent: {
    label: 'Parent',
    ops: [
      { value: 'any', label: 'is set', negated: 'is not set' },
      { value: 'none', label: 'is not set', negated: 'is set' },
      { value: 'is', label: 'is', negated: 'is not' }
    ]
  },
  type: { label: 'Task Type', ops: [is] },
  text: { label: 'Text', ops: [{ value: 'contains', label: 'contains', negated: 'does not contain' }] },
  created: { label: 'Created', ops: [{ value: 'between', label: 'between', negated: 'not between' }] },
  updated: { label: 'Updated', ops: [{ value: 'between', label: 'between', negated: 'not between' }] },
  run: { label: 'Run', ops: [is] },
  delivery: { label: 'Release', ops: [is] }
}

export const emptyChip = (field: FilterField): FilterChip => ({
  field,
  op: filterFields[field].ops[0]?.value ?? 'in',
  values: [],
  negate: false
})

const negated = (chip: FilterChip) => (chip.negate ? { negate: true } : undefined)

const range = ([from = '', to = '']: readonly string[]) => ({
  ...(from === '' ? undefined : { from }),
  ...(to === '' ? undefined : { to })
})

/** The chip's condition, or nothing while it is still being filled in. */
const chipToCondition = (chip: FilterChip): readonly TaskCondition[] => {
  const values = chip.values.filter(value => value.trim() !== '')

  switch (chip.field) {
    case 'parent':
      if (chip.op === 'any' || chip.op === 'none') return [{ field: 'parent', op: chip.op, ...negated(chip) }]

      return values[0] === undefined ? [] : [{ field: 'parent', op: 'is', value: values[0], ...negated(chip) }]
    case 'text':
      return values[0] === undefined
        ? []
        : [{ field: 'text', op: 'contains', value: values[0].trim(), ...negated(chip) }]
    case 'created':
    case 'updated': {
      const between = range(chip.values)

      return Object.keys(between).length === 0
        ? []
        : [{ field: chip.field, op: 'between', value: between, ...negated(chip) }]
    }

    case 'run': {
      const status = values.find(value => value === 'active' || value === 'needs_person' || value === 'none')

      return status === undefined ? [] : [{ field: 'run', op: 'is', value: status, ...negated(chip) }]
    }

    case 'delivery': {
      const status = deliveryStatuses.find(value => values.includes(value))

      return status === undefined ? [] : [{ field: 'delivery', op: 'is', value: status, ...negated(chip) }]
    }

    case 'labels': {
      const op = chip.op === 'all' || chip.op === 'none' ? chip.op : 'any'

      return values.length === 0 ? [] : [{ field: 'labels', op, value: values, ...negated(chip) }]
    }

    default:
      // SAFETY: each listed field takes ids or its own literals, which the server validates.
      return values.length === 0
        ? []
        : [{ field: chip.field, op: 'in', value: values, ...negated(chip) } as TaskCondition]
  }
}

const valuesOf = (condition: TaskCondition): readonly string[] => {
  switch (condition.field) {
    case 'parent':
      return condition.op === 'is' ? [condition.value] : []
    case 'text':
    case 'run':
    case 'delivery':
      return [condition.value]
    case 'created':
    case 'updated':
      return [condition.value.from ?? '', condition.value.to ?? '']
    default:
      return condition.value
  }
}

export const chipsToFilter = (match: TaskFilter['match'], chips: readonly FilterChip[]): TaskFilter => ({
  match,
  conditions: chips.flatMap(chipToCondition)
})

/** A filter split into the tab's own conditions, applied only when they lead an all-match filter, and the rest, which the bar shows. */
export const splitFilter = (filter: TaskFilter, tabConditions: readonly TaskCondition[]) => {
  const leading = filter.conditions.slice(0, tabConditions.length)

  const fromTab =
    tabConditions.length > 0 && filter.match === 'all' && JSON.stringify(leading) === JSON.stringify(tabConditions)

  return fromTab
    ? { applied: leading, shown: filter.conditions.slice(tabConditions.length) }
    : { applied: [], shown: filter.conditions }
}

export const filterToChips = (filter: TaskFilter) => ({
  match: filter.match,
  chips: filter.conditions.map((condition): FilterChip => ({
    field: condition.field,
    op: condition.op,
    values: valuesOf(condition),
    negate: condition.negate === true
  }))
})

export { presetQuery }

export const groupings: readonly { readonly value: Grouping; readonly label: string }[] = [
  { value: 'state', label: 'State' },
  { value: 'type', label: 'Task Type' },
  { value: 'assignee', label: 'Assignee' },
  { value: 'priority', label: 'Priority' },
  { value: 'repository', label: 'Repository' },
  { value: 'project', label: missionCopy.noun },
  { value: 'milestone', label: 'Milestone' },
  { value: 'delivery', label: 'Release' },
  { value: 'none', label: 'No grouping' }
]

export const orderings: readonly { readonly value: Ordering; readonly label: string }[] = [
  { value: 'manual', label: 'Manual' },
  { value: 'priority', label: 'Priority' },
  { value: 'created', label: 'Created' },
  { value: 'updated', label: 'Updated' },
  { value: 'key', label: 'Key' }
]

/** The `q` parameter for a query, or nothing when it is the tab's own. */
export const queryParam = (query: TaskQuery, tab: TaskListTab) => {
  const written = JSON.stringify(query)

  return written === JSON.stringify(presetQuery(tab)) ? undefined : written
}

/** A query read from the address bar, or nothing when it is not one. */
export const readQueryParam = (param: string | undefined): TaskQuery | undefined =>
  param === undefined ? undefined : Result.getOrUndefined(validateTaskQuery(param))

const groupKey: Record<Grouping, (task: TeamTask) => string> = {
  none: () => 'all',
  state: task => task.state.id,
  type: task => task.type.id,
  assignee: task => task.assigneeId ?? 'none',
  priority: task => task.priority,
  repository: task => task.repoBindingId ?? 'none',
  project: task => task.projectId ?? 'none',
  milestone: task => task.milestoneId ?? 'none',
  delivery: task => task.delivery?.status ?? 'none'
}

export type RowGroup = { readonly key: string; readonly tasks: readonly TeamTask[] }

/** Rows by group, in the server's order; a row a pending change moved joins its new group. */
export const groupRows = (tasks: readonly TeamTask[], grouping: Grouping): readonly RowGroup[] => {
  const groups = Map.groupBy(tasks, task => groupKey[grouping](task))

  return [...groups].map(([key, grouped]) => ({ key, tasks: grouped }))
}

/** Where a Saved View opens: its Team's view, the one Team its filter names, else a list across Teams. */
export const savedViewPath = (
  view: Pick<SavedView, 'id' | 'scope' | 'query'>,
  teams: readonly { readonly id: string; readonly key: string }[]
) => {
  const named = view.query.filter.conditions.flatMap(condition =>
    condition.field === 'team' && condition.negate !== true && view.query.filter.match === 'all' ? condition.value : []
  )

  const teamId = view.scope.kind === 'team' ? view.scope.teamId : named.length === 1 ? named[0] : undefined

  const team = teams.find(candidate => candidate.id === teamId)

  return team === undefined
    ? `/work/views/${encodeURIComponent(view.id)}`
    : `/work/teams/${encodeURIComponent(team.key)}?view=${encodeURIComponent(view.id)}`
}
