import { toDate, toIso } from '@kitman/core/time'
import {
  canonicalSha256,
  githubProviderOperationForDeliveryOperation,
  githubRequestMarker,
  type ActorType,
  type DeliveryAttempt,
  type DeliveryOperationRequest,
  type DeliveryPolicy,
  type GitHubDeliveryExpectation
} from '@kitman/core'
import type { ExternalEffectPreparationInput } from './external-effect-ledger'
import { githubExternalEffectLookupFingerprint } from './github-external-effect'

interface GitHubDeliveryOperationPlan {
  readonly expectation: GitHubDeliveryExpectation
  readonly preparation: ExternalEffectPreparationInput
}

export function planGitHubDeliveryOperation(input: {
  readonly request: DeliveryOperationRequest
  readonly attempt: DeliveryAttempt
  readonly policy: DeliveryPolicy
  readonly pullRequestNumber?: string
  readonly providerAdapterVersion: string
  readonly accountScopeDigest: string
  readonly runId: string
  readonly loopStepKey: string
  readonly actorType: ActorType
  readonly actorId: string
  readonly now: string
}): GitHubDeliveryOperationPlan {
  const { request, attempt, policy } = input
  const sourceBranch = attempt.source.ref
  const targetBranch = attempt.target.ref
  const sourceSha = attempt.source.sha
  const targetSha = attempt.target.sha
  const operation = githubProviderOperationForDeliveryOperation(request.operation)

  const effectMarker = githubRequestMarker({
    effectKey: canonicalSha256({
      contract: 'delivery-operation.effect-key.v1',
      deliveryAttemptId: attempt.id,
      operation: request.operation,
      idempotencyKey: request.idempotencyKey
    }),
    policyDigest: policy.digest
  })

  const expectation: GitHubDeliveryExpectation = {
    operation,
    deliveryOperation: request.operation,
    repositoryId: policy.repositoryIdentity.providerRepositoryId,
    host: policy.repositoryIdentity.host,
    sourceBranch,
    targetBranch,
    sourceSha,
    targetSha,
    ...(input.pullRequestNumber === undefined ? undefined : { pullRequestNumber: input.pullRequestNumber }),
    ...('title' in request ? { title: request.title } : undefined),
    effectMarker
  }

  const target = {
    providerPath: 'github' as const,
    providerHostRef: expectation.host,
    accountScopeDigest: input.accountScopeDigest,
    resourceKind: `github_${expectation.operation}`,
    repositoryOrProjectId: expectation.repositoryId,
    refOrBranch: sourceBranch,
    sourceBranch,
    targetBranch,
    sourceSha,
    targetSha,
    ...(expectation.pullRequestNumber === undefined ? undefined : { parentResourceId: expectation.pullRequestNumber }),
    effectMarker,
    targetIdentityVersion: 'github.v1' as const
  }

  const now = toDate(input.now)
  const at = (milliseconds: number) => toIso(now.getTime() + milliseconds)

  const normalizedRequest = {
    operation: expectation.operation,
    sourceBranch,
    targetBranch,
    sourceSha,
    targetSha,
    ...(expectation.pullRequestNumber === undefined ? undefined : { pullRequestNumber: expectation.pullRequestNumber }),
    effectMarker,
    idempotencyKey: request.idempotencyKey,
    payloadDigest: canonicalSha256(request)
  }

  const preparation: ExternalEffectPreparationInput = {
    workspaceId: attempt.workspaceId,
    teamId: attempt.teamId,
    rootRunId: input.runId,
    runId: input.runId,
    workUnitId: attempt.workUnitId,
    stepKey: input.loopStepKey,
    participantKey: null,
    workUnitKind: 'delivery',
    effectSlot: `github:${request.operation}:${canonicalSha256(request.idempotencyKey)}`,
    operationFamily: expectation.operation,
    snapshotDigest: attempt.snapshotDigest,
    authorityDigest: canonicalSha256({
      contract: 'delivery-operation.authority.v1',
      actorType: input.actorType,
      actorId: input.actorId,
      policyDigest: policy.digest,
      workUnitId: attempt.workUnitId,
      operation: request.operation
    }),
    budgetDigest: canonicalSha256({
      contract: 'delivery-operation.budget.v1',
      maxActiveWriteAttempts: policy.maxActiveWriteAttempts,
      attemptNumber: attempt.attemptNumber
    }),
    request: {
      contract: 'external-effect-reconciliation.v1',
      providerPath: 'github',
      providerAdapterVersion: input.providerAdapterVersion,
      providerRequestSchemaDigest: canonicalSha256({ contract: 'delivery-operation.request.v1' }),
      operation: expectation.operation,
      providerTargetIdentity: target,
      normalizedRequest,
      secretReferencePlaceholders: [policy.accountScopeReference],
      semanticIdempotencyMode: 'provider_query_fingerprint'
    },
    lookupIdentity: {
      providerPath: 'github',
      providerAdapterVersion: input.providerAdapterVersion,
      accountScopeDigest: input.accountScopeDigest,
      lookupMode: 'provider_query_fingerprint',
      providerTargetIdentity: target,
      queryFingerprint: githubExternalEffectLookupFingerprint(
        expectation,
        input.providerAdapterVersion,
        input.accountScopeDigest
      ),
      lookupSchemaDigest: canonicalSha256({ contract: 'delivery-operation.lookup.v1' })
    },
    availableAt: input.now,
    executeBy: at(5 * 60_000),
    reconcileBy: at(60 * 60_000),
    manualBy: at(24 * 60 * 60_000)
  }

  return { expectation, preparation }
}
