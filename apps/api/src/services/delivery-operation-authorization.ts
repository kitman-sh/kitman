import {
  deliveryOperationLoopCapability,
  type ForgeCapability,
  type DeliveryAttempt,
  type DeliveryOperationAvailability,
  type DeliveryPolicy,
  type LoopCapabilityKind
} from '@kitman/core'

const DeliveryOperationDenialReasons = [
  'actor_not_authorized',
  'attempt_not_executable',
  'attempt_operation_mismatch',
  'policy_operation_denied',
  'repository_binding_mismatch',
  'provider_capability_missing',
  'loop_capability_missing',
  'normalized_operation_unavailable'
] as const

type DeliveryOperationDenialReason = (typeof DeliveryOperationDenialReasons)[number]

function requiredProviderCapability(operation: DeliveryAttempt['operation']): ForgeCapability {
  if (operation === 'create_branch' || operation === 'push_commit' || operation === 'delete_merged_branch')
    return 'repository_write'

  if (operation === 'publish_check') return 'check_write'

  return operation === 'reconcile' ? 'change_request_read' : 'change_request_write'
}

export function authorizeDeliveryOperation(input: {
  readonly attempt: DeliveryAttempt
  readonly policy: DeliveryPolicy
  readonly repoBindingId: string
  readonly repoBindingProvider: string
  readonly providerCapabilities: readonly ForgeCapability[]
  readonly loopCapabilities: readonly LoopCapabilityKind[]
  readonly actorAuthorized: boolean
}): DeliveryOperationAvailability {
  const reasons: DeliveryOperationDenialReason[] = []
  const { attempt, policy } = input

  if (!input.actorAuthorized) reasons.push('actor_not_authorized')

  if (!['prepared', 'running', 'unknown_reconciliation_required'].includes(attempt.status))
    reasons.push('attempt_not_executable')

  if (attempt.operation !== policy.operations.find(operation => operation === attempt.operation))
    reasons.push('policy_operation_denied')

  if (attempt.policyId !== policy.id || attempt.policyDigest !== policy.digest)
    reasons.push('attempt_operation_mismatch')

  if (
    policy.repoBindingId !== input.repoBindingId ||
    attempt.repositoryIdentity.provider !== input.repoBindingProvider ||
    policy.repositoryIdentity.provider !== input.repoBindingProvider
  )
    reasons.push('repository_binding_mismatch')

  if (!input.providerCapabilities.includes(requiredProviderCapability(attempt.operation)))
    reasons.push('provider_capability_missing')

  if (!input.loopCapabilities.includes(deliveryOperationLoopCapability(attempt.operation)))
    reasons.push('loop_capability_missing')

  if (attempt.operation === 'reconcile' || attempt.operation === 'revert')
    reasons.push('normalized_operation_unavailable')

  return {
    deliveryAttemptId: attempt.id,
    operation: attempt.operation,
    available: reasons.length === 0,
    reasons
  }
}
