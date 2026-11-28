import * as RuntimeType from '@kitman/core/runtime-type'
import {
  assertFinalMergeGate,
  assertGitLabDeliveryTarget,
  assertGitLabProviderOperation,
  formatTraceparent,
  getProcessTelemetry,
  gitLabIdentityPinsForOperation,
  assertIndependentReview,
  assertIntermediateMergeGate,
  classifyGitLabProviderObservation,
  normalizeGitLabDeliveryExpectation,
  safeGitLabProviderEvidence,
  type DeliveryAttempt,
  type DeliveryGateEvidence,
  type DeliveryPolicy,
  type DeliveryPolicyOperation,
  type ExternalEffect,
  type GitLabDeliveryExpectation,
  type GitLabProviderEvidence,
  type GitLabProviderObservation,
  type Telemetry
} from '@kitman/core'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import type { ExternalEffectLedgerValue, ExternalEffectPreparationInput } from './external-effect-ledger'
import { ApplicationError } from './errors'
import {
  assertExternalEffectAttemptRepositoryBinding,
  assertExternalEffectPolicyOperationBinding
} from './external-effect-policy-binding'
import {
  externalEffectFence,
  settleExecutedExternalEffect,
  settleReconciledExternalEffect
} from './external-effect-settlement'
import { ForgeConflictError, ForgeLostResponseError, type ForgeDeliveryError } from './forge-errors'

export interface GitLabExternalEffectInput {
  readonly preparation: ExternalEffectPreparationInput
  readonly expectation: GitLabDeliveryExpectation
  readonly policy: DeliveryPolicy
  readonly attempt: DeliveryAttempt
  readonly operation: DeliveryPolicyOperation
  readonly gateEvidence?: DeliveryGateEvidence
  readonly reviewEvidence?: DeliveryGateEvidence['reviews'][number]
  readonly execute: (input: {
    readonly traceparent: string
  }) => Effect.Effect<GitLabProviderObservation, ForgeDeliveryError>
  readonly lookup: (input: {
    readonly traceparent: string
  }) => Effect.Effect<GitLabProviderObservation | null, ForgeDeliveryError>
  readonly ownerId: string
  readonly ownerReplicaId?: string
  readonly now: string
  readonly leaseDurationSeconds: number
  readonly traceparent?: string
  readonly telemetry?: Telemetry
}

interface GitLabExternalEffectResult {
  readonly disposition: 'applied' | 'unknown' | 'reconciled_absent' | 'reconciled_applied' | 'conflict' | 'manual'
  readonly effect: ExternalEffect
  readonly observation?: GitLabProviderObservation
}

function requiredGitLabString(value: string | undefined, label: string): string {
  if (value === undefined || value.length === 0)
    throw new ApplicationError('DELIVERY_IDENTITY_INCOMPLETE', `${label} is required`)

  return value
}

function safeGitLabEvidence(observation: GitLabProviderObservation): GitLabProviderEvidence {
  return safeGitLabProviderEvidence({
    operation: observation.operation,
    projectId: observation.projectId,
    host: observation.host,
    ...(observation.providerObjectId === undefined ? undefined : { providerObjectId: observation.providerObjectId }),
    ...(observation.mergeRequestIid === undefined ? undefined : { mergeRequestIid: observation.mergeRequestIid }),
    ...(observation.sourceBranch === undefined ? undefined : { sourceBranch: observation.sourceBranch }),
    ...(observation.targetBranch === undefined ? undefined : { targetBranch: observation.targetBranch }),
    ...(observation.sourceSha === undefined ? undefined : { sourceSha: observation.sourceSha }),
    ...(observation.targetSha === undefined ? undefined : { targetSha: observation.targetSha }),
    ...(observation.effectMarker === undefined ? undefined : { effectMarker: observation.effectMarker }),
    ...(observation.resultingSha === undefined ? undefined : { resultingSha: observation.resultingSha })
  })
}

export function assertGitLabExternalEffectInput(
  input: Pick<
    GitLabExternalEffectInput,
    'policy' | 'attempt' | 'operation' | 'expectation' | 'gateEvidence' | 'reviewEvidence'
  >
): void {
  const expectation = normalizeGitLabDeliveryExpectation(input.expectation, input.attempt)

  const policyBinding = {
    provider: 'gitlab',
    policy: input.policy,
    attempt: input.attempt,
    operation: input.operation,
    expectation: {
      deliveryOperation: expectation.deliveryOperation,
      providerRepositoryId: expectation.projectId,
      host: expectation.host
    }
  } as const

  assertExternalEffectPolicyOperationBinding(policyBinding)

  try {
    assertGitLabProviderOperation(expectation.deliveryOperation, expectation.operation)
  } catch (error) {
    throw new ApplicationError(
      'PROVIDER_OPERATION_MISMATCH',
      error instanceof Error ? error.message : 'GitLab provider operation is not allowed'
    )
  }

  assertExternalEffectAttemptRepositoryBinding(policyBinding)
  assertPinnedExpectation({ ...input, expectation })

  if (
    gitLabIdentityPinsForOperation(expectation.operation).some(pin => {
      const value = expectation[pin]

      return !RuntimeType.isString(value) || value.length === 0
    })
  )
    throw new ApplicationError(
      'DELIVERY_IDENTITY_INCOMPLETE',
      'GitLab delivery requires all operation-specific identity pins before execution'
    )
  assertGitLabDeliveryTarget({
    policy: input.policy,
    operation: input.operation,
    targetBranch: requiredGitLabString(expectation.targetBranch, 'GitLab delivery target branch')
  })

  if (input.operation === 'merge_intermediate') {
    if (input.gateEvidence === undefined)
      throw new ApplicationError('MERGE_GATE_BLOCKED', 'Intermediate merge requires gate evidence')
    assertIntermediateMergeGate(input.policy, input.attempt, input.gateEvidence)
  }

  if (input.operation === 'merge_final') {
    if (input.gateEvidence === undefined)
      throw new ApplicationError('MERGE_GATE_BLOCKED', 'Final merge requires gate evidence')
    assertFinalMergeGate(input.policy, input.attempt, input.gateEvidence)
  }

  if (input.operation === 'record_review') {
    if (input.reviewEvidence === undefined)
      throw new ApplicationError('REVIEW_NOT_INDEPENDENT', 'Review evidence is required')
    assertIndependentReview(input.attempt, input.reviewEvidence)
  }
}

function assertPinnedExpectation(input: Pick<GitLabExternalEffectInput, 'attempt' | 'expectation'>): void {
  const { attempt, expectation } = input

  if (
    expectation.sourceBranch !== attempt.source.ref ||
    expectation.targetBranch !== attempt.target.ref ||
    expectation.sourceSha?.toLowerCase() !== attempt.source.sha.toLowerCase() ||
    expectation.targetSha?.toLowerCase() !== attempt.target.sha.toLowerCase()
  )
    throw new ApplicationError('DELIVERY_PIN_MISMATCH', 'GitLab expectation does not match the immutable attempt pins')
}

/**
 * Runs one GitLab write behind the ExternalEffect ledger. Once beginEffectExecution
 * succeeds, every provider error is conservative: it becomes unknown and must be
 * reconciled before the caller can retry.
 */
export function executeGitLabExternalEffect(
  ledger: ExternalEffectLedgerValue,
  input: GitLabExternalEffectInput
): Effect.Effect<GitLabExternalEffectResult, Error> {
  assertGitLabExternalEffectInput(input)
  const expectation = normalizeGitLabDeliveryExpectation(input.expectation, input.attempt)
  const telemetry = input.telemetry ?? getProcessTelemetry('kitman-provider')
  const startedAt = telemetry.now()

  const span = telemetry.startSpan('provider.delivery', {
    ...(input.traceparent === undefined ? undefined : { parent: input.traceparent }),
    attributes: { provider_path: 'gitlab', operation: input.operation, transport: 'provider' }
  })

  let outcome = 'error'

  const finish = () => {
    span.end(['unknown', 'conflict', 'manual', 'error'].includes(outcome) ? 'error' : 'ok')
    telemetry.counter('provider_delivery_total', {
      provider_path: 'gitlab',
      operation: input.operation,
      outcome
    })

    if (outcome === 'unknown' || outcome === 'manual') {
      telemetry.counter('provider_delivery_unknown_total', {
        provider_path: 'gitlab',
        operation: input.operation
      })
    }

    telemetry.histogram('provider_delivery_duration_seconds', (telemetry.now() - startedAt) / 1_000, {
      provider_path: 'gitlab',
      operation: input.operation,
      outcome
    })
    telemetry.log('provider.delivery.completed', { operation: input.operation, outcome }, span)
  }

  return Effect.gen(function* () {
    let prepared = yield* ledger.prepareEffect({
      ...input.preparation,
      traceparent: formatTraceparent(span.context)
    })

    if (prepared.state === 'confirmed_applied') {
      outcome = 'applied'

      return { disposition: 'applied' as const, effect: prepared }
    }

    if (prepared.state === 'unknown' || prepared.state === 'manual') {
      const reconciled = yield* reconcileGitLabExternalEffect(
        ledger,
        { ...input, traceparent: formatTraceparent(span.context) },
        prepared
      )

      outcome = reconciled.disposition

      return reconciled
    }

    if (prepared.state === 'confirmed_absent') {
      prepared = yield* ledger.prepareRetry({ effectId: prepared.id, now: input.now })
    }

    const reservation = yield* ledger.reserveEffect({
      effectId: prepared.id,
      ownerKind: 'publisher',
      ownerId: input.ownerId,
      ...(input.ownerReplicaId === undefined ? undefined : { ownerReplicaId: input.ownerReplicaId }),
      now: input.now,
      leaseDurationSeconds: input.leaseDurationSeconds
    })

    const executing = yield* ledger.beginEffectExecution({
      effectId: prepared.id,
      fence: externalEffectFence(reservation),
      now: input.now
    })

    // Any failure or defect after the fence is conservative: the effect may have been applied.
    const execution = yield* Effect.exit(input.execute({ traceparent: formatTraceparent(span.context) }))

    if (Exit.isFailure(execution)) {
      const error = Cause.squash(execution.cause)

      if (error instanceof ForgeConflictError) {
        const blocked = yield* ledger.manualDisposition({
          effectId: prepared.id,
          fence: externalEffectFence(reservation, executing.resourceVersion),
          now: input.now,
          reasonCode: 'MERGE_CONFLICT',
          safeData: { operation: input.operation, projectId: expectation.projectId }
        })

        outcome = 'conflict'

        return { disposition: 'conflict' as const, effect: blocked }
      }

      const unknown = yield* ledger.markEffectUnknown({
        effectId: prepared.id,
        fence: externalEffectFence(reservation, executing.resourceVersion),
        now: input.now,
        reasonCode: error instanceof ForgeLostResponseError ? 'EXTERNAL_EFFECT_UNKNOWN' : 'GITLAB_PROVIDER_ERROR',
        safeData: { operation: expectation.operation, projectId: expectation.projectId }
      })

      const disposition: GitLabExternalEffectResult['disposition'] = unknown.state === 'manual' ? 'manual' : 'unknown'
      outcome = disposition

      return { disposition, effect: unknown }
    }

    const observation = execution.value

    const settled = yield* settleExecutedExternalEffect(ledger, {
      effect: prepared,
      reservation,
      executingResourceVersion: executing.resourceVersion,
      now: input.now,
      classification: classifyGitLabProviderObservation(expectation, observation),
      observation,
      safeData: safeGitLabEvidence(observation)
    })

    outcome = settled.disposition

    return settled
  }).pipe(Effect.ensuring(Effect.sync(finish)))
}

export function reconcileGitLabExternalEffect(
  ledger: ExternalEffectLedgerValue,
  input: GitLabExternalEffectInput,
  knownEffect?: ExternalEffect
): Effect.Effect<GitLabExternalEffectResult, Error> {
  assertGitLabExternalEffectInput(input)
  const expectation = normalizeGitLabDeliveryExpectation(input.expectation, input.attempt)
  const telemetry = input.telemetry ?? getProcessTelemetry('kitman-provider')
  const startedAt = telemetry.now()

  const span = telemetry.startSpan('provider.reconcile', {
    ...(input.traceparent === undefined ? undefined : { parent: input.traceparent }),
    attributes: { provider_path: 'gitlab', operation: 'reconcile', transport: 'provider' }
  })

  let outcome = 'error'

  const finish = () => {
    span.end(['conflict', 'manual', 'error'].includes(outcome) ? 'error' : 'ok')
    telemetry.counter('provider_delivery_total', {
      provider_path: 'gitlab',
      operation: 'reconcile',
      outcome
    })

    telemetry.histogram('provider_delivery_duration_seconds', (telemetry.now() - startedAt) / 1_000, {
      provider_path: 'gitlab',
      operation: 'reconcile',
      outcome
    })
    telemetry.log('provider.reconcile.completed', { operation: 'reconcile', outcome }, span)
  }

  return Effect.gen(function* () {
    const effect = knownEffect ?? (yield* ledger.getEffect(input.preparation.id ?? ''))

    const reservation = yield* ledger.beginEffectReconciliation({
      effectId: effect.id,
      ownerId: input.ownerId,
      ...(input.ownerReplicaId === undefined ? undefined : { ownerReplicaId: input.ownerReplicaId }),
      now: input.now,
      leaseDurationSeconds: input.leaseDurationSeconds
    })

    const observed = yield* input.lookup({ traceparent: formatTraceparent(span.context) }).pipe(
      Effect.catchCause(cause => {
        const error = Cause.squash(cause)

        return Effect.fail(
          new ApplicationError('PROVIDER_UNAVAILABLE', error instanceof Error ? error.message : 'GitLab lookup failed')
        )
      })
    )

    const settled = yield* settleReconciledExternalEffect(ledger, {
      effect,
      reservation,
      now: input.now,
      classification: classifyGitLabProviderObservation(expectation, observed),
      observation: observed,
      safeData: observed === null ? { classification: 'not_found' } : safeGitLabEvidence(observed)
    })

    outcome = settled.disposition

    return settled
  }).pipe(Effect.ensuring(Effect.sync(finish)))
}
