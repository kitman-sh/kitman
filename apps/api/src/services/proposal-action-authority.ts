import type { Proposal } from '@kitman/core'
import type { ActorContext } from '../auth/actor-context'
import { isPersonsOwnAgent, personsWordsMissing } from '../auth/person-deciding'

type ProposalActionAuthorityInput = {
  readonly actor: ActorContext
  readonly workspaceRole?: string
  readonly action: 'approve' | 'reject' | 'apply' | 'revert'
  readonly status: Proposal['status']
  readonly policyMode: string
  readonly proposedByActorType: string
  readonly proposedByActorId: string
  readonly delegatedByUserId: string | null
  readonly targetType?: string
  /** Nobody but the person the proposing Run acted for may approve the proposal. */
  readonly nobodyElseCanApprove?: boolean
  /** The owner of the Vision a mission Proposal is for. */
  readonly visionOwnerId?: string | null
}

type ProposalActionAuthority = { readonly available: boolean; readonly reason: string }

function effectiveUserId(actor: ActorContext) {
  if (actor.actorType === 'human') return actor.userId

  if (actor.actorType === 'delegated_agent') return actor.delegatedByUserId

  return undefined
}

function authoredBy(input: ProposalActionAuthorityInput, userId: string) {
  return (
    (input.proposedByActorType === 'human' && input.proposedByActorId === userId) ||
    input.delegatedByUserId === userId ||
    (input.actor.actorType === 'delegated_agent' && input.proposedByActorId === input.actor.actorId)
  )
}

/** A person deciding a Task a Run they started proposed, when nobody else may. */
function soleStarterMayDecide(input: ProposalActionAuthorityInput, userId: string) {
  return (
    input.nobodyElseCanApprove === true &&
    input.targetType === 'task' &&
    input.policyMode === 'require_other_team_member' &&
    input.actor.actorType === 'human' &&
    input.proposedByActorType === 'delegated_agent' &&
    input.proposedByActorId.startsWith('run:') &&
    input.delegatedByUserId === userId
  )
}

export const missionDecidedByPerson = 'Only a person decides or applies a mission Proposal.'

export const modelChoiceDecidedByPerson =
  'Only a person decides, applies, or reverts a model_profile, agent_rule, or classifier Proposal.'

/**
 * Only a person decides a mission Proposal, whatever its approval policy: the Vision's owner or a Workspace admin. For
 * their own agent, pass that person as the actor.
 */
function missionAuthority(input: ProposalActionAuthorityInput): ProposalActionAuthority {
  if (input.action === 'revert') return { available: false, reason: 'An applied mission Proposal cannot be reverted.' }

  if (input.actor.actorType !== 'human')
    return {
      available: false,
      reason: isPersonsOwnAgent(input.actor) ? personsWordsMissing : missionDecidedByPerson
    }

  if (input.workspaceRole === 'owner' || input.workspaceRole === 'admin')
    return { available: true, reason: 'A Workspace admin may decide a mission Proposal.' }

  if (input.visionOwnerId != null && input.visionOwnerId === input.actor.userId)
    return { available: true, reason: "The Vision's owner may decide a mission Proposal." }

  return { available: false, reason: "The Vision's owner or a Workspace admin decides a mission Proposal." }
}

function lifecycleAllows(action: ProposalActionAuthorityInput['action'], status: Proposal['status']) {
  if (action === 'approve' || action === 'reject') return status === 'proposed' || status === 'in_review'

  if (action === 'apply') return status === 'approved'

  return status === 'applied'
}

export function proposalActionAuthority(input: ProposalActionAuthorityInput): ProposalActionAuthority {
  if (!lifecycleAllows(input.action, input.status)) {
    const irregularVerbs = { apply: 'applied', reject: 'rejected' } as const

    const verb =
      // SAFETY: guarded by the `in irregularVerbs` check on the same line.
      input.action in irregularVerbs ? irregularVerbs[input.action as keyof typeof irregularVerbs] : `${input.action}d`

    return { available: false, reason: `The Proposal cannot be ${verb} from ${input.status}.` }
  }

  if (input.targetType === 'mission') return missionAuthority(input)

  const userId = effectiveUserId(input.actor)

  if (userId === undefined) {
    return { available: false, reason: 'Autonomous agents cannot decide or apply durable Proposals.' }
  }

  if (
    (input.targetType === 'model_profile' || input.targetType === 'agent_rule' || input.targetType === 'classifier') &&
    input.actor.actorType !== 'human'
  ) {
    return {
      available: false,
      reason: isPersonsOwnAgent(input.actor) ? personsWordsMissing : modelChoiceDecidedByPerson
    }
  }

  const ownerOrAdmin = input.workspaceRole === 'owner' || input.workspaceRole === 'admin'

  if (input.policyMode === 'require_workspace_owner_or_admin') {
    return ownerOrAdmin
      ? { available: true, reason: 'Workspace owner or admin authority is satisfied.' }
      : { available: false, reason: 'Workspace owner or admin authority is required.' }
  }

  if (input.action === 'apply' || input.action === 'revert') {
    return ownerOrAdmin
      ? { available: true, reason: 'Workspace owner or admin may change the applied state.' }
      : { available: false, reason: 'Workspace owner or admin authority is required.' }
  }

  if (authoredBy(input, userId)) {
    if (soleStarterMayDecide(input, userId))
      return { available: true, reason: 'Nobody else can decide what a Run you started proposed.' }

    return { available: false, reason: 'A different human approver is required.' }
  }

  return { available: true, reason: 'The Proposal is awaiting an authorized reviewer.' }
}
