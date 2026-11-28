import { toDate, toIso } from '@kitman/core/time'
import {
  canonicalSha256,
  gitlabProviderOperationForDeliveryOperation,
  gitLabRequestMarker,
  type ActorType,
  type DeliveryAttempt,
  type DeliveryOperationRequest,
  type DeliveryPolicy,
  type GitLabDeliveryExpectation
} from '@kitman/core'
import type { ExternalEffectPreparationInput } from './external-effect-ledger'

interface GitLabDeliveryOperationPlan {
  readonly expectation: GitLabDeliveryExpectation
  readonly preparation: ExternalEffectPreparationInput
}

export function planGitLabDeliveryOperation(input: {
  readonly request: DeliveryOperationRequest
  readonly attempt: DeliveryAttempt
  readonly policy: DeliveryPolicy
  readonly mergeRequestIid?: string
  readonly providerAdapterVersion: string
  readonly accountScopeDigest: string
  readonly runId: string
  readonly loopStepKey: string
  readonly actorType: ActorType
  readonly actorId: string
  readonly now: string
}): GitLabDeliveryOperationPlan {
  const { request, attempt, policy } = input
  const operation = gitlabProviderOperationForDeliveryOperation(request.operation)

  const effectMarker = gitLabRequestMarker({
    effectKey: canonicalSha256({
      contract: 'delivery-operation.effect-key.v1',
      deliveryAttemptId: attempt.id,
      operation: request.operation,
      idempotencyKey: request.idempotencyKey
    }),
    policyDigest: policy.digest
  })

  const expectation: GitLabDeliveryExpectation = {
    operation,
    deliveryOperation: request.operation,
    projectId: policy.repositoryIdentity.providerRepositoryId,
    host: policy.repositoryIdentity.host,
    sourceBranch: attempt.source.ref,
    targetBranch: attempt.target.ref,
    sourceSha: attempt.source.sha,
    targetSha: attempt.target.sha,
    ...(input.mergeRequestIid === undefined ? undefined : { mergeRequestIid: input.mergeRequestIid }),
    ...('title' in request ? { title: request.title } : undefined),
    effectMarker
  }

  const target = {
    providerPath: 'gitlab' as const,
    providerHostRef: expectation.host,
    accountScopeDigest: input.accountScopeDigest,
    resourceKind: `gitlab_${operation}`,
    repositoryOrProjectId: expectation.projectId,
    refOrBranch: attempt.source.ref,
    sourceBranch: attempt.source.ref,
    targetBranch: attempt.target.ref,
    sourceSha: attempt.source.sha,
    targetSha: attempt.target.sha,
    ...(expectation.mergeRequestIid === undefined ? undefined : { parentResourceId: expectation.mergeRequestIid }),
    effectMarker,
    targetIdentityVersion: 'gitlab.v1' as const
  }

  const now = toDate(input.now)
  const at = (milliseconds: number) => toIso(now.getTime() + milliseconds)

  const preparation: ExternalEffectPreparationInput = {
    workspaceId: attempt.workspaceId,
    teamId: attempt.teamId,
    rootRunId: input.runId,
    runId: input.runId,
    workUnitId: attempt.workUnitId,
    stepKey: input.loopStepKey,
    participantKey: null,
    workUnitKind: 'delivery',
    effectSlot: `gitlab:${request.operation}:${canonicalSha256(request.idempotencyKey)}`,
    operationFamily: operation,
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
      providerPath: 'gitlab',
      providerAdapterVersion: input.providerAdapterVersion,
      providerRequestSchemaDigest: canonicalSha256({ contract: 'delivery-operation.request.v1' }),
      operation,
      providerTargetIdentity: target,
      normalizedRequest: {
        operation,
        sourceBranch: attempt.source.ref,
        targetBranch: attempt.target.ref,
        sourceSha: attempt.source.sha,
        targetSha: attempt.target.sha,
        ...(expectation.mergeRequestIid === undefined ? undefined : { mergeRequestIid: expectation.mergeRequestIid }),
        effectMarker,
        idempotencyKey: request.idempotencyKey,
        payloadDigest: canonicalSha256(request)
      },
      secretReferencePlaceholders: [policy.accountScopeReference],
      semanticIdempotencyMode: 'provider_query_fingerprint'
    },
    lookupIdentity: {
      providerPath: 'gitlab',
      providerAdapterVersion: input.providerAdapterVersion,
      accountScopeDigest: input.accountScopeDigest,
      lookupMode: 'provider_query_fingerprint',
      providerTargetIdentity: target,
      queryFingerprint: canonicalSha256({ contract: 'gitlab-delivery.lookup.v1', target }),
      lookupSchemaDigest: canonicalSha256({ contract: 'delivery-operation.lookup.v1' })
    },
    availableAt: input.now,
    executeBy: at(5 * 60_000),
    reconcileBy: at(60 * 60_000),
    manualBy: at(24 * 60 * 60_000)
  }

  return { expectation, preparation }
}
