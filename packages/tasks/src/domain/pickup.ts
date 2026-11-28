import * as Schema from 'effect/Schema'
import type { Actor } from './actor'
import { UserId, type WorkflowStateId } from './ids'
import type { WorkflowState } from './workflow'

type Workflow = { readonly states: readonly Pick<WorkflowState, 'id' | 'agentPickup'>[] }

export const isPickupState = (team: Workflow, stateId: WorkflowStateId) =>
  team.states.some(state => state.id === stateId && state.agentPickup)

/** Agent pickup fires when a Task enters a state marked for it from one that is not (ADR-0057). */
export const picksUp = (team: Workflow, fromStateId: WorkflowStateId, toStateId: WorkflowStateId) =>
  isPickupState(team, toStateId) && !isPickupState(team, fromStateId)

/** What a Task agents picked up still needs before its Run can start, such as `owner`, or why its launch failed. */
export const TaskCannotStart = Schema.Struct({
  missing: Schema.Array(Schema.String),
  reason: Schema.optionalKey(Schema.String)
})

export type TaskCannotStart = typeof TaskCannotStart.Type

/** The person an actor is: a person, or the person a tool acts for. */
export const personOf = (actor: Actor): UserId | undefined =>
  actor.type === 'human'
    ? UserId.make(actor.id)
    : actor.onBehalfOf === undefined
      ? undefined
      : UserId.make(actor.onBehalfOf)

/**
 * Who owns the Run pickup starts (ADR-0100): the person behind whoever moved the Task into its pickup state, else its
 * assignee, else the person behind its creator.
 */
export const pickupOwner = (people: {
  readonly mover: UserId | undefined
  readonly assigneeId?: UserId | undefined
  readonly creator: UserId | undefined
}): UserId | undefined => people.mover ?? people.assigneeId ?? people.creator
