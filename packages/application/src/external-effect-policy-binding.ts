import {
  assertDeliveryPolicy,
  type DeliveryAttempt,
  type DeliveryPolicy,
  type DeliveryPolicyOperation,
  ForgeLabels,
  type ForgeKind
} from '@kitman/core'
import { ApplicationError } from './errors'

type ExternalEffectPolicyBindingInput = {
  readonly provider: ForgeKind
  readonly policy: DeliveryPolicy
  readonly attempt: DeliveryAttempt
  readonly operation: DeliveryPolicyOperation
  readonly expectation: {
    readonly deliveryOperation: DeliveryPolicyOperation
    readonly providerRepositoryId: string
    readonly host: string
  }
}

export function assertExternalEffectPolicyOperationBinding(input: ExternalEffectPolicyBindingInput): void {
  const providerName = ForgeLabels[input.provider]

  try {
    assertDeliveryPolicy(input.policy)
  } catch (error) {
    throw new ApplicationError(
      'DELIVERY_POLICY_INVALID',
      error instanceof Error ? error.message : `${providerName} delivery policy is invalid`
    )
  }

  if (input.expectation.deliveryOperation !== input.operation)
    throw new ApplicationError(
      'DELIVERY_OPERATION_MISMATCH',
      `${providerName} provider and policy operations do not match`
    )
}

export function assertExternalEffectAttemptRepositoryBinding(input: ExternalEffectPolicyBindingInput): void {
  const providerName = ForgeLabels[input.provider]

  if (!input.policy.operations.includes(input.operation))
    throw new ApplicationError(
      'OPERATION_NOT_ALLOWED',
      `${providerName} operation is not allowed by the delivery policy`
    )

  if (input.attempt.operation !== input.operation)
    throw new ApplicationError(
      'ATTEMPT_OPERATION_MISMATCH',
      `${providerName} attempt and provider operations do not match`
    )

  if (
    input.attempt.policyId !== input.policy.id ||
    input.attempt.policyDigest !== input.policy.digest ||
    input.attempt.repositoryIdentity.provider !== input.provider ||
    input.attempt.repositoryIdentity.providerRepositoryId !== input.policy.repositoryIdentity.providerRepositoryId ||
    input.attempt.repositoryIdentity.host.toLowerCase() !== input.policy.repositoryIdentity.host.toLowerCase()
  )
    throw new ApplicationError(
      'DELIVERY_POLICY_MISMATCH',
      `${providerName} attempt is not bound to the delivery policy`
    )

  if (
    input.expectation.providerRepositoryId !== input.policy.repositoryIdentity.providerRepositoryId ||
    input.expectation.host.toLowerCase() !== input.policy.repositoryIdentity.host.toLowerCase()
  )
    throw new ApplicationError(
      'REPOSITORY_MISMATCH',
      `${providerName} expectation is not bound to the delivery policy repository`
    )
}
