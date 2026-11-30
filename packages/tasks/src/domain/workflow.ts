import * as Schema from 'effect/Schema'
import { WorkflowStateId } from './ids'

export class StateNotInTeam extends Schema.TaggedError<StateNotInTeam>()('StateNotInTeam', {
  stateId: Schema.String,
  teamId: Schema.String
}) {
  override get message() {
    return "The state is not in the Team's workflow"
  }
}

/** In workflow order. */
export const stateCategories = [
  'triage',
  'backlog',
  'unstarted',
  'started',
  'completed',
  'canceled',
  'duplicate'
] as const

export const StateCategory = Schema.Literals(stateCategories)

export type StateCategory = typeof StateCategory.Type

export class WorkflowState extends Schema.Class<WorkflowState>('WorkflowState')({
  id: WorkflowStateId,
  name: Schema.NonEmptyString,
  category: StateCategory,
  position: Schema.Int,
  color: Schema.String,
  /** Entering it starts the Task Type's default Loop for the Task (ADR-0057). */
  agentPickup: Schema.Boolean
}) {}

/**
 * What happens to a Task's work: its Run starts, completes, fails or is blocked, its ChangeRequest opens or merges, or
 * a full Release contains every ChangeRequest of it that merged.
 */
export const TaskMilestone = Schema.Literals([
  'started',
  'completed',
  'failed',
  'blocked',
  'change_request_opened',
  'merged',
  'released'
])

export type TaskMilestone = typeof TaskMilestone.Type

/** The milestones a Team maps to its states; a milestone left out moves no Task. */
export const MilestoneMapping = Schema.Struct({
  started: Schema.optionalKey(WorkflowStateId),
  completed: Schema.optionalKey(WorkflowStateId),
  change_request_opened: Schema.optionalKey(WorkflowStateId),
  merged: Schema.optionalKey(WorkflowStateId),
  released: Schema.optionalKey(WorkflowStateId),
  failed: Schema.optionalKey(WorkflowStateId),
  blocked: Schema.optionalKey(WorkflowStateId)
})

export type MilestoneMapping = typeof MilestoneMapping.Type

const defaultStates = [
  ['Triage', 'triage', '#8b5cf6'],
  ['Backlog', 'backlog', '#94a3b8'],
  ['Todo', 'unstarted', '#64748b'],
  ['Ready for agents', 'unstarted', '#0ea5e9'],
  ['In Progress', 'started', '#f59e0b'],
  ['In Review', 'started', '#22c55e'],
  ['Blocked', 'started', '#ef4444'],
  ['Done', 'completed', '#6366f1'],
  ['Canceled', 'canceled', '#9ca3af'],
  ['Duplicate', 'duplicate', '#9ca3af']
] as const

/** The number of states in a new Team's workflow, each needing an id. */
export const defaultStateCount = defaultStates.length

/** A new Team's workflow, its states given `stateIds` in order: Backlog is the default and Triage is on. */
export const defaultWorkflow = (stateIds: readonly WorkflowStateId[]) => {
  const idAt = (position: number) => {
    const id = stateIds[position]

    if (id === undefined || stateIds.length !== defaultStateCount)
      throw new Error(`A default workflow needs ${defaultStateCount} state ids, not ${stateIds.length}`)

    return id
  }

  const states = defaultStates.map(
    ([name, category, color], position) =>
      new WorkflowState({
        id: idAt(position),
        name,
        category,
        position,
        color,
        agentPickup: name === 'Ready for agents'
      })
  )

  const idOf = (name: (typeof defaultStates)[number][0]) =>
    idAt(defaultStates.findIndex(([candidate]) => candidate === name))

  return {
    states,
    defaultStateId: idOf('Backlog'),
    triageEnabled: true,
    milestoneMapping: {
      started: idOf('In Progress'),
      completed: idOf('In Review'),
      change_request_opened: idOf('In Review'),
      merged: idOf('Done'),
      blocked: idOf('Blocked')
    }
  }
}
