import type { TriageAction, TriageCondition, TriageRuleDraft } from '@kitman-sh/sdk/effect'
import { priorityLabel } from './task-view'

export type ConditionField = TriageCondition['field']

export type ActionKind = TriageAction['kind']

/** The names a rule's ids stand for. */
export type RuleNames = {
  readonly people: ReadonlyMap<string, string>
  readonly labels: ReadonlyMap<string, string>
  readonly teams: ReadonlyMap<string, string>
  readonly types: ReadonlyMap<string, string>
  readonly repositories: ReadonlyMap<string, string>
  readonly states: ReadonlyMap<string, string>
}

export const conditionFields: readonly { readonly value: ConditionField; readonly label: string }[] = [
  { value: 'creatorIsMember', label: 'Creator’s membership' },
  { value: 'creator', label: 'Creator' },
  { value: 'origin', label: 'How it was made' },
  { value: 'labels', label: 'Labels' },
  { value: 'priority', label: 'Priority' },
  { value: 'repository', label: 'Repository' },
  { value: 'text', label: 'Title or description' }
]

export const actionKinds: readonly { readonly value: ActionKind; readonly label: string }[] = [
  { value: 'setTeam', label: 'Move to Team' },
  { value: 'setType', label: 'Set Task Type' },
  { value: 'assign', label: 'Assign' },
  { value: 'addLabels', label: 'Add Labels' },
  { value: 'setPriority', label: 'Set priority' },
  { value: 'setRepository', label: 'Set repository' },
  { value: 'accept', label: 'Accept into a state' }
]

export const origins: readonly {
  readonly value: 'manual' | 'plan_ticket' | 'launch' | 'event' | 'alert' | 'follow_up' | 'migrated'
  readonly label: string
}[] = [
  { value: 'manual', label: 'by hand' },
  { value: 'plan_ticket', label: 'from a plan' },
  { value: 'launch', label: 'by a Run' },
  { value: 'event', label: 'by an Event' },
  { value: 'alert', label: 'by an alert' },
  { value: 'follow_up', label: 'as a Run’s follow-up' },
  { value: 'migrated', label: 'by migration' }
]

export const blankCondition = (field: ConditionField): TriageCondition => {
  switch (field) {
    case 'creator':
      return { field, userIds: [], negate: false }
    case 'creatorIsMember':
      return { field, negate: true }
    case 'origin':
      return { field, kinds: [], negate: false }
    case 'labels':
      return { field, match: 'any', labelIds: [], negate: false }
    case 'priority':
      return { field, priorities: [], negate: false }
    case 'repository':
      return { field, repoBindingIds: [], none: false, negate: false }
    case 'text':
      return { field, text: '', negate: false }
  }
}

/** A new action, its choice still to make where it names something. */
export const blankAction = (kind: ActionKind): TriageAction => {
  switch (kind) {
    case 'setTeam':
      return { kind, teamId: '' }
    case 'setType':
      return { kind, typeId: '' }
    case 'assign':
      return { kind, assigneeId: '' }
    case 'addLabels':
      return { kind, labelIds: [] }
    case 'setPriority':
      return { kind, priority: 'high' }
    case 'setRepository':
      return { kind }
    case 'accept':
      return { kind, stateId: '' }
  }
}

const listed = (items: readonly string[], word: 'and' | 'or') =>
  items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} ${word} ${items.at(-1)}`

const nameIn = (names: ReadonlyMap<string, string>, missing: string) => (id: string) => names.get(id) ?? missing

const describeCondition = (condition: TriageCondition, names: RuleNames) => {
  const not = condition.negate ? ' not' : ''

  switch (condition.field) {
    case 'creator':
      return `the creator is${not} ${listed(condition.userIds.map(nameIn(names.people, 'someone no longer here')), 'or')}`
    case 'creatorIsMember':
      return `the creator is${not} a member`
    case 'origin':
      return `it was${not} made ${listed(
        condition.kinds.map(kind => origins.find(origin => origin.value === kind)?.label ?? kind),
        'or'
      )}`
    case 'labels': {
      const labels = condition.labelIds.map(nameIn(names.labels, 'a deleted Label'))

      if (condition.match === 'any')
        return condition.negate ? `it has none of ${listed(labels, 'or')}` : `it has any of ${listed(labels, 'or')}`

      return `it ${condition.negate ? 'does not have' : 'has'} all of ${listed(labels, 'and')}`
    }

    case 'priority':
      return `the priority is${not} ${listed(condition.priorities.map(priorityLabel), 'or')}`
    case 'repository':
      return `the repository is${not} ${listed(
        [
          ...condition.repoBindingIds.map(nameIn(names.repositories, 'a deleted Repository')),
          ...(condition.none ? ['none'] : [])
        ],
        'or'
      )}`
    case 'text':
      return `the title or description ${condition.negate ? 'does not contain' : 'contains'} “${condition.text}”`
  }
}

const describeAction = (action: TriageAction, names: RuleNames) => {
  switch (action.kind) {
    case 'setTeam':
      return `move it to ${nameIn(names.teams, 'a deleted Team')(action.teamId)}`
    case 'setType':
      return `make it a ${nameIn(names.types, 'deleted Task Type')(action.typeId)}`
    case 'assign':
      return `assign it to ${nameIn(names.people, 'someone no longer here')(action.assigneeId)}`
    case 'addLabels':
      return `label it ${listed(action.labelIds.map(nameIn(names.labels, 'a deleted Label')), 'and')}`
    case 'setPriority':
      return `set its priority to ${priorityLabel(action.priority)}`
    case 'setRepository':
      return action.repoBindingId === undefined
        ? 'take it out of its repository'
        : `put it in ${nameIn(names.repositories, 'a deleted Repository')(action.repoBindingId)}`
    case 'accept':
      return `accept it into ${nameIn(names.states, 'a deleted state')(action.stateId)}`
  }
}

/** The rule as a sentence: "When the creator is not a member, move it to SEC." */
export const describeRule = (rule: Pick<TriageRuleDraft, 'match' | 'conditions' | 'actions'>, names: RuleNames) =>
  `When ${rule.conditions
    .map(condition => describeCondition(condition, names))
    .join(rule.match === 'all' ? ' and ' : ' or ')}, ${listed(
    rule.actions.map(action => describeAction(action, names)),
    'and'
  )}.`

const finished = (condition: TriageCondition) => {
  switch (condition.field) {
    case 'creator':
      return condition.userIds.length > 0
    case 'origin':
      return condition.kinds.length > 0
    case 'labels':
      return condition.labelIds.length > 0
    case 'priority':
      return condition.priorities.length > 0
    case 'repository':
      return condition.none || condition.repoBindingIds.length > 0
    case 'text':
      return condition.text.trim() !== ''
    case 'creatorIsMember':
      return true
  }
}

const done = (action: TriageAction) => {
  switch (action.kind) {
    case 'setTeam':
      return action.teamId !== ''
    case 'setType':
      return action.typeId !== ''
    case 'assign':
      return action.assigneeId !== ''
    case 'addLabels':
      return action.labelIds.length > 0
    case 'accept':
      return action.stateId !== ''
    case 'setPriority':
    case 'setRepository':
      return true
  }
}

/** What keeps the rule from being saved, or nothing when it is ready. */
export const ruleProblem = (rule: TriageRuleDraft) => {
  const kinds = new Set(rule.actions.map(action => action.kind))

  if (rule.name.trim() === '') return 'Name the rule'

  if (rule.conditions.length === 0) return 'Add a condition'

  if (!rule.conditions.every(finished)) return 'Finish every condition'

  if (rule.actions.length === 0) return 'Add an action'

  if (!rule.actions.every(done)) return 'Finish every action'

  if (kinds.size !== rule.actions.length) return 'Use each kind of action once'

  if (kinds.has('setTeam') && kinds.has('accept')) return 'A rule either moves the Task or accepts it'

  return undefined
}

/** The rule as the API takes it: its name and text trimmed. */
export const savedRule = (rule: TriageRuleDraft): TriageRuleDraft => ({
  ...rule,
  name: rule.name.trim(),
  conditions: rule.conditions.map(condition =>
    condition.field === 'text' ? { ...condition, text: condition.text.trim() } : condition
  )
})
