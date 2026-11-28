import * as RuntimeType from '@kitman/core/runtime-type'
import {
  assertFinalMergeGate,
  assertExactGitHubSha,
  assertGitHubDeliveryTarget,
  assertGitHubProviderOperation,
  assertIndependentReview,
  assertIntermediateMergeGate,
  canonicalSha256,
  effectKeyDigest,
  lookupIdentityDigest,
  providerIdempotencyKey,
  providerTargetDigest,
  requestDigest,
  classifyGitHubProviderObservation,
  githubIdentityPinsForOperation,
  normalizeGitHubDeliveryExpectation,
  safeGitHubProviderEvidence,
  type DeliveryAttempt,
  type DeliveryGateEvidence,
  type DeliveryPolicy,
  type DeliveryPolicyOperation,
  type ExternalEffect,
  type GitHubDeliveryExpectation,
  type GitHubProviderEvidence,
  type GitHubProviderObservation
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
import {
  ForgeConflictError,
  ForgeLostResponseError,
  type ForgeDeliveryError,
  type ProtectedBranchSnapshot,
  type RulesetEvidence
} from './forge-errors'

export interface GitHubExternalEffectInput {
  readonly preparation: ExternalEffectPreparationInput
  readonly expectation: GitHubDeliveryExpectation
  readonly policy: DeliveryPolicy
  readonly attempt: DeliveryAttempt
  readonly operation: DeliveryPolicyOperation
  /** Certified identity of the declared GitHub adapter row used to prepare this effect. */
  readonly providerAdapterVersion: string
  readonly accountScopeDigest: string
  readonly gateEvidence?: DeliveryGateEvidence
  readonly reviewEvidence?: DeliveryGateEvidence['reviews'][number]
  readonly protectionEvidence?: ProtectedBranchSnapshot
  readonly rulesetEvidence?: RulesetEvidence
  readonly execute: Effect.Effect<GitHubProviderObservation, ForgeDeliveryError>
  readonly lookup: Effect.Effect<GitHubProviderObservation | null, ForgeDeliveryError>
  readonly ownerId: string
  readonly ownerReplicaId?: string
  readonly now: string
  readonly leaseDurationSeconds: number
}

interface GitHubExternalEffectResult {
  readonly disposition: 'applied' | 'unknown' | 'reconciled_absent' | 'reconciled_applied' | 'conflict' | 'manual'
  readonly effect: ExternalEffect
  readonly observation?: GitHubProviderObservation
}

function requiredGitHubString(value: string | undefined, label: string): string {
  if (value === undefined || value.length === 0)
    throw new ApplicationError('DELIVERY_IDENTITY_INCOMPLETE', `${label} is required`)

  return value
}

export function assertGitHubExternalEffectInput(
  input: Pick<
    GitHubExternalEffectInput,
    | 'preparation'
    | 'policy'
    | 'attempt'
    | 'operation'
    | 'providerAdapterVersion'
    | 'accountScopeDigest'
    | 'expectation'
    | 'gateEvidence'
    | 'reviewEvidence'
    | 'protectionEvidence'
    | 'rulesetEvidence'
  >
): void {
  const expectation = normalizeGitHubDeliveryExpectation(input.expectation, input.attempt)

  const policyBinding = {
    provider: 'github',
    policy: input.policy,
    attempt: input.attempt,
    operation: input.operation,
    expectation: {
      deliveryOperation: expectation.deliveryOperation,
      providerRepositoryId: expectation.repositoryId,
      host: expectation.host
    }
  } as const

  assertExternalEffectPolicyOperationBinding(policyBinding)

  try {
    assertGitHubProviderOperation(expectation.deliveryOperation, expectation.operation)
  } catch (error) {
    throw new ApplicationError(
      'PROVIDER_OPERATION_MISMATCH',
      error instanceof Error ? error.message : 'GitHub provider operation is not allowed'
    )
  }

  assertExternalEffectAttemptRepositoryBinding(policyBinding)
  assertPinnedExpectation({ ...input, expectation })
  assertExternalEffectIdentity({ ...input, expectation })

  if (
    githubIdentityPinsForOperation(expectation.operation).some(pin => {
      const value = expectation[pin]

      return !RuntimeType.isString(value) || value.length === 0
    })
  )
    throw new ApplicationError(
      'DELIVERY_IDENTITY_INCOMPLETE',
      'GitHub delivery requires all operation-specific identity pins before execution'
    )
  const targetBranch = requiredGitHubString(expectation.targetBranch, 'GitHub delivery target branch')
  assertGitHubDeliveryTarget({
    policy: input.policy,
    operation: input.operation,
    targetBranch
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

    if (
      !isBoundProtectedBranchEvidence(input.protectionEvidence, expectation, input.policy) ||
      !isBoundRulesetEvidence(input.rulesetEvidence, expectation, input.policy)
    )
      throw new ApplicationError(
        'PROTECTION_UNKNOWN',
        'GitHub final merge requires authoritative protected-branch and ruleset evidence bound to the target'
      )
  }

  if (input.operation === 'record_review') {
    if (input.reviewEvidence === undefined || input.reviewEvidence.outcome !== 'approved')
      throw new ApplicationError('REVIEW_NOT_INDEPENDENT', 'An approved review evidence record is required')
    assertIndependentReview(input.attempt, input.reviewEvidence)
  }
}

const githubDigestPattern = /^[a-f0-9]{64}$/

function assertExternalEffectIdentity(
  input: Pick<
    GitHubExternalEffectInput,
    'preparation' | 'expectation' | 'providerAdapterVersion' | 'accountScopeDigest'
  >
): void {
  const { preparation, expectation } = input
  const requestInput = preparation.request
  const lookup = preparation.lookupIdentity

  if (
    preparation.operationFamily !== expectation.operation ||
    requestInput.contract !== 'external-effect-reconciliation.v1' ||
    requestInput.providerPath !== 'github' ||
    requestInput.providerAdapterVersion !== input.providerAdapterVersion ||
    input.providerAdapterVersion !== 'github.v1' ||
    !githubDigestPattern.test(input.accountScopeDigest) ||
    !RuntimeType.isString(requestInput.providerRequestSchemaDigest) ||
    requestInput.providerRequestSchemaDigest.length !== 64 ||
    !githubDigestPattern.test(requestInput.providerRequestSchemaDigest) ||
    requestInput.operation !== expectation.operation ||
    lookup.providerPath !== 'github' ||
    lookup.providerAdapterVersion !== input.providerAdapterVersion ||
    lookup.accountScopeDigest !== input.accountScopeDigest ||
    lookup.lookupMode !== requestInput.semanticIdempotencyMode ||
    lookup.lookupMode !== 'provider_query_fingerprint' ||
    lookup.queryFingerprint !==
      githubExternalEffectLookupFingerprint(expectation, input.providerAdapterVersion, input.accountScopeDigest) ||
    !githubDigestPattern.test(lookup.lookupSchemaDigest) ||
    !expectation.effectMarker.trim()
  )
    throw new ApplicationError(
      'EXTERNAL_EFFECT_IDENTITY_MISMATCH',
      'GitHub ExternalEffect operation identity is not bound to the certified adapter row'
    )

  const expectedTarget = githubTargetIdentity(expectation, input.accountScopeDigest)

  for (const target of [requestInput.providerTargetIdentity, lookup.providerTargetIdentity]) {
    if (canonicalSha256(target) !== canonicalSha256(expectedTarget))
      throw new ApplicationError(
        'EXTERNAL_EFFECT_IDENTITY_MISMATCH',
        'GitHub ExternalEffect target identity is not bound to the exact repository and resource'
      )
  }

  const request = requestInput.normalizedRequest

  const expectedFields = {
    operation: expectation.operation,
    ...(expectation.sourceBranch === undefined ? undefined : { sourceBranch: expectation.sourceBranch }),
    ...(expectation.targetBranch === undefined ? undefined : { targetBranch: expectation.targetBranch }),
    ...(expectation.sourceSha === undefined ? undefined : { sourceSha: expectation.sourceSha }),
    ...(expectation.targetSha === undefined ? undefined : { targetSha: expectation.targetSha }),
    ...(expectation.pullRequestNumber === undefined ? undefined : { pullRequestNumber: expectation.pullRequestNumber }),
    effectMarker: expectation.effectMarker
  } satisfies Record<string, string>

  for (const [key, expected] of Object.entries(expectedFields)) {
    const observed = request[key]

    if (
      !RuntimeType.isString(observed) ||
      (key.endsWith('Sha') ? observed.toLowerCase() !== expected.toLowerCase() : observed !== expected)
    )
      throw new ApplicationError(
        'EXTERNAL_EFFECT_IDENTITY_MISMATCH',
        `GitHub ExternalEffect request is missing its immutable ${key} pin`
      )
  }
}

function githubTargetIdentity(expectation: GitHubDeliveryExpectation, accountScopeDigest: string) {
  return {
    providerPath: 'github' as const,
    providerHostRef: expectation.host,
    accountScopeDigest,
    resourceKind: `github_${expectation.operation}`,
    repositoryOrProjectId: expectation.repositoryId,
    ...(expectation.sourceBranch === undefined
      ? undefined
      : {
          refOrBranch: expectation.sourceBranch,
          sourceBranch: expectation.sourceBranch
        }),
    ...(expectation.targetBranch === undefined ? undefined : { targetBranch: expectation.targetBranch }),
    ...(expectation.sourceSha === undefined ? undefined : { sourceSha: expectation.sourceSha }),
    ...(expectation.targetSha === undefined ? undefined : { targetSha: expectation.targetSha }),
    ...(expectation.pullRequestNumber === undefined ? undefined : { parentResourceId: expectation.pullRequestNumber }),
    effectMarker: expectation.effectMarker,
    targetIdentityVersion: 'github.v1' as const
  }
}

export function githubExternalEffectLookupFingerprint(
  expectation: GitHubDeliveryExpectation,
  providerAdapterVersion: string,
  accountScopeDigest: string
): string {
  return canonicalSha256({
    contract: 'github-delivery.lookup.v1',
    providerAdapterVersion,
    accountScopeDigest,
    target: githubTargetIdentity(expectation, accountScopeDigest)
  })
}

function assertPersistedExternalEffectIdentity(
  effect: ExternalEffect,
  input: GitHubExternalEffectInput,
  expectation: GitHubDeliveryExpectation
): void {
  const preparation = input.preparation
  const expectedTarget = githubTargetIdentity(expectation, input.accountScopeDigest)

  const expectedEffectKeyDigest = effectKeyDigest({
    contract: 'external-effect-reconciliation.v1',
    workspaceId: preparation.workspaceId,
    rootRunId: preparation.rootRunId,
    runId: preparation.runId,
    snapshotDigest: preparation.snapshotDigest,
    workUnitKind: preparation.workUnitKind,
    ...(preparation.stepKey === undefined || preparation.stepKey === null
      ? undefined
      : { stepKey: preparation.stepKey }),
    ...(preparation.participantKey === undefined || preparation.participantKey === null
      ? undefined
      : { participantKey: preparation.participantKey }),
    effectSlot: preparation.effectSlot,
    operationFamily: preparation.operationFamily
  })

  const expectedRequestDigest = requestDigest(preparation.request)
  const expectedTargetDigest = providerTargetDigest(expectedTarget)
  const expectedLookupDigest = lookupIdentityDigest(preparation.lookupIdentity)

  const mismatched =
    (preparation.id !== undefined && effect.id !== preparation.id) ||
    effect.workspaceId !== preparation.workspaceId ||
    (effect.teamId ?? null) !== (preparation.teamId ?? null) ||
    effect.rootRunId !== preparation.rootRunId ||
    effect.runId !== preparation.runId ||
    effect.workUnitId !== preparation.workUnitId ||
    (effect.stepKey ?? null) !== (preparation.stepKey ?? null) ||
    (effect.participantKey ?? null) !== (preparation.participantKey ?? null) ||
    effect.workUnitKind !== preparation.workUnitKind ||
    effect.effectSlot !== preparation.effectSlot ||
    effect.operationFamily !== expectation.operation ||
    effect.snapshotDigest !== preparation.snapshotDigest ||
    effect.authorityDigest !== preparation.authorityDigest ||
    effect.budgetDigest !== preparation.budgetDigest ||
    effect.effectKeyDigest !== expectedEffectKeyDigest ||
    effect.requestDigest !== expectedRequestDigest ||
    canonicalSha256(effect.providerTargetIdentity) !== canonicalSha256(expectedTarget) ||
    effect.providerTargetDigest !== expectedTargetDigest ||
    effect.lookupMode !== preparation.lookupIdentity.lookupMode ||
    canonicalSha256(effect.lookupIdentity) !== canonicalSha256(preparation.lookupIdentity) ||
    effect.lookupIdentityDigest !== expectedLookupDigest ||
    effect.providerIdempotencyKey !==
      providerIdempotencyKey('github', input.accountScopeDigest, expectedEffectKeyDigest) ||
    (effect.providerIdempotencyScope ?? null) !== (preparation.providerIdempotencyScope ?? null) ||
    (effect.providerIdempotencyRetentionSeconds ?? null) !== (preparation.providerIdempotencyRetentionSeconds ?? null)

  if (mismatched)
    throw new ApplicationError(
      'EXTERNAL_EFFECT_IDENTITY_MISMATCH',
      'Persisted GitHub ExternalEffect identity is not bound to the requested operation, target, or revision'
    )
}

function isBoundProtectedBranchEvidence(
  evidence: ProtectedBranchSnapshot | undefined,
  expectation: GitHubDeliveryExpectation,
  policy: DeliveryPolicy
): evidence is ProtectedBranchSnapshot {
  const requiredChecks = policy.verification.requiredChecks
  const requiredCheckContexts = evidence?.requiredCheckContexts
  const requiredApprovingReviewCount = evidence?.requiredApprovingReviewCount

  return (
    evidence !== undefined &&
    evidence.repositoryId === expectation.repositoryId &&
    RuntimeType.isString(evidence.host) &&
    evidence.host.toLowerCase() === expectation.host.toLowerCase() &&
    evidence.branch === expectation.targetBranch &&
    evidence.protected &&
    evidence.pushAccessKnown &&
    evidence.mergeAccessKnown &&
    evidence.requiredChecksKnown &&
    evidence.requiredReviewsKnown &&
    Array.isArray(requiredCheckContexts) &&
    requiredChecks.every(check => requiredCheckContexts.includes(check)) &&
    RuntimeType.isNumber(requiredApprovingReviewCount) &&
    Number.isInteger(requiredApprovingReviewCount) &&
    requiredApprovingReviewCount >= policy.finalReview.requiredApprovals
  )
}

function isBoundRulesetEvidence(
  evidence: RulesetEvidence | undefined,
  expectation: GitHubDeliveryExpectation,
  policy: DeliveryPolicy
): evidence is RulesetEvidence {
  const targetBranch = expectation.targetBranch

  if (
    evidence === undefined ||
    evidence.repositoryId !== expectation.repositoryId ||
    !RuntimeType.isString(evidence.host) ||
    evidence.host.toLowerCase() !== expectation.host.toLowerCase() ||
    targetBranch === undefined ||
    evidence.branch !== targetBranch ||
    !evidence.readComplete ||
    !Array.isArray(evidence.rulesets)
  )
    return false

  const applicable = evidence.rulesets.filter(
    ruleset =>
      RuntimeType.isString(ruleset.target) &&
      ruleset.target.toLowerCase() === 'branch' &&
      RuntimeType.isString(ruleset.enforcement) &&
      ruleset.enforcement.toLowerCase() === 'active' &&
      Array.isArray(ruleset.branchPatterns) &&
      ruleset.branchPatterns.every(<PatternType>(pattern: PatternType) => RuntimeType.isString(pattern)) &&
      Array.isArray(ruleset.requiredChecks) &&
      ruleset.requiredChecks.every(<CheckType>(check: CheckType) => RuntimeType.isString(check)) &&
      rulesetAppliesToBranch(ruleset.branchPatterns, targetBranch, policy.defaultBranch.ref)
  )

  if (applicable.length === 0) return false
  const requiredChecks = new Set(applicable.flatMap(ruleset => ruleset.requiredChecks))

  return (
    policy.verification.requiredChecks.every(check => requiredChecks.has(check)) &&
    applicable.some(ruleset => {
      const approvalCount = ruleset.requiredApprovingReviewCount

      return Number.isInteger(approvalCount) && approvalCount >= policy.finalReview.requiredApprovals
    })
  )
}

function rulesetAppliesToBranch(patterns: readonly string[], branch: string, defaultBranch: string): boolean {
  return patterns.some(pattern => {
    if (pattern === '~ALL') return true

    if (pattern === '~DEFAULT_BRANCH') return branch === defaultBranch
    const normalized = pattern.startsWith('refs/heads/') ? pattern.slice('refs/heads/'.length) : pattern

    const escaped = normalized
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replaceAll('\\*', '.*')
      .replaceAll('\\?', '.')

    return new RegExp(`^${escaped}$`).test(branch)
  })
}

function assertPinnedExpectation(input: Pick<GitHubExternalEffectInput, 'attempt' | 'expectation'>): void {
  const { attempt, expectation } = input

  try {
    assertExactGitHubSha(attempt.source.sha, attempt.source.sha, 'source')
    assertExactGitHubSha(attempt.target.sha, attempt.target.sha, 'target')
  } catch {
    throw new ApplicationError('INVALID_DELIVERY_SHA', 'GitHub delivery attempts require hexadecimal SHA pins')
  }

  if (
    expectation.sourceBranch !== attempt.source.ref ||
    expectation.targetBranch !== attempt.target.ref ||
    expectation.sourceSha?.toLowerCase() !== attempt.source.sha.toLowerCase() ||
    expectation.targetSha?.toLowerCase() !== attempt.target.sha.toLowerCase()
  )
    throw new ApplicationError('DELIVERY_PIN_MISMATCH', 'GitHub expectation does not match the immutable attempt pins')
}

/**
 * Runs one GitHub write behind the ExternalEffect ledger. Once execution is fenced,
 * provider errors are conservative: the effect becomes unknown and must be looked up.
 */
export function executeGitHubExternalEffect(
  ledger: ExternalEffectLedgerValue,
  input: GitHubExternalEffectInput
): Effect.Effect<GitHubExternalEffectResult, Error> {
  assertGitHubExternalEffectInput(input)
  const expectation = normalizeGitHubDeliveryExpectation(input.expectation, input.attempt)

  return Effect.gen(function* () {
    let prepared = yield* ledger.prepareEffect(input.preparation)
    assertPersistedExternalEffectIdentity(prepared, input, expectation)

    if (prepared.state === 'confirmed_applied') return { disposition: 'applied', effect: prepared }

    if (prepared.state === 'unknown' || prepared.state === 'manual')
      return yield* reconcileGitHubExternalEffect(ledger, input, prepared)

    if (prepared.state === 'confirmed_absent') {
      prepared = yield* ledger.prepareRetry({
        effectId: prepared.id,
        now: input.now
      })
      assertPersistedExternalEffectIdentity(prepared, input, expectation)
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
    const execution = yield* Effect.exit(input.execute)

    if (Exit.isFailure(execution)) {
      const error = Cause.squash(execution.cause)

      if (error instanceof ForgeConflictError) {
        const blocked = yield* ledger.manualDisposition({
          effectId: prepared.id,
          fence: externalEffectFence(reservation, executing.resourceVersion),
          now: input.now,
          reasonCode: 'MERGE_CONFLICT',
          safeData: {
            operation: input.operation,
            repositoryId: expectation.repositoryId
          }
        })

        return { disposition: 'conflict', effect: blocked }
      }

      const unknown = yield* ledger.markEffectUnknown({
        effectId: prepared.id,
        fence: externalEffectFence(reservation, executing.resourceVersion),
        now: input.now,
        reasonCode: error instanceof ForgeLostResponseError ? 'EXTERNAL_EFFECT_UNKNOWN' : 'GITHUB_PROVIDER_ERROR',
        safeData: {
          operation: expectation.operation,
          repositoryId: expectation.repositoryId
        }
      })

      return {
        disposition: unknown.state === 'manual' ? 'manual' : 'unknown',
        effect: unknown
      }
    }

    const observation = execution.value
    const safeData = safeGitHubEvidence(observation)

    if (safeData === undefined) {
      const unknown = yield* ledger.markEffectUnknown({
        effectId: prepared.id,
        fence: externalEffectFence(reservation, executing.resourceVersion),
        now: input.now,
        reasonCode: 'UNSAFE_PROVIDER_EVIDENCE',
        safeData: {
          operation: input.operation,
          repositoryId: expectation.repositoryId
        }
      })

      return { disposition: 'unknown', effect: unknown }
    }

    return yield* settleExecutedExternalEffect(ledger, {
      effect: prepared,
      reservation,
      executingResourceVersion: executing.resourceVersion,
      now: input.now,
      classification: classifyGitHubProviderObservation(expectation, observation),
      observation,
      safeData
    })
  })
}

export function reconcileGitHubExternalEffect(
  ledger: ExternalEffectLedgerValue,
  input: GitHubExternalEffectInput,
  knownEffect?: ExternalEffect
): Effect.Effect<GitHubExternalEffectResult, Error> {
  assertGitHubExternalEffectInput(input)
  const expectation = normalizeGitHubDeliveryExpectation(input.expectation, input.attempt)

  return Effect.gen(function* () {
    const effect = knownEffect ?? (yield* ledger.getEffect(input.preparation.id ?? ''))
    assertPersistedExternalEffectIdentity(effect, input, expectation)

    const reservation = yield* ledger.beginEffectReconciliation({
      effectId: effect.id,
      ownerId: input.ownerId,
      ...(input.ownerReplicaId === undefined ? undefined : { ownerReplicaId: input.ownerReplicaId }),
      now: input.now,
      leaseDurationSeconds: input.leaseDurationSeconds
    })

    const observed = yield* input.lookup.pipe(
      Effect.catchCause(cause => {
        const error = Cause.squash(cause)

        return Effect.fail(
          new ApplicationError('PROVIDER_UNAVAILABLE', error instanceof Error ? error.message : 'GitHub lookup failed')
        )
      })
    )

    const safeData = observed === null ? { classification: 'not_found' } : safeGitHubEvidence(observed)

    return yield* settleReconciledExternalEffect(ledger, {
      effect,
      reservation,
      now: input.now,
      classification:
        safeData === undefined ? 'found_conflict' : classifyGitHubProviderObservation(expectation, observed),
      observation: observed,
      safeData: safeData ?? { classification: 'unsafe_provider_evidence' }
    })
  })
}

function safeGitHubEvidence(observation: GitHubProviderObservation): GitHubProviderEvidence | undefined {
  try {
    return safeGitHubProviderEvidence({
      operation: observation.operation,
      repositoryId: observation.repositoryId,
      host: observation.host,
      ...(observation.providerObjectId === undefined ? undefined : { providerObjectId: observation.providerObjectId }),
      ...(observation.pullRequestNumber === undefined
        ? undefined
        : { pullRequestNumber: observation.pullRequestNumber }),
      ...(observation.sourceBranch === undefined ? undefined : { sourceBranch: observation.sourceBranch }),
      ...(observation.targetBranch === undefined ? undefined : { targetBranch: observation.targetBranch }),
      ...(observation.sourceSha === undefined ? undefined : { sourceSha: observation.sourceSha }),
      ...(observation.targetSha === undefined ? undefined : { targetSha: observation.targetSha }),
      ...(observation.effectMarker === undefined ? undefined : { effectMarker: observation.effectMarker }),
      ...(observation.resultingSha === undefined ? undefined : { resultingSha: observation.resultingSha })
    })
  } catch {
    return undefined
  }
}
