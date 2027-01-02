import { toDate } from '@kitman/core/time'
import type { JsonValue } from '@kitman/core/runtime-type'
import {
  createDeliveryPolicy,
  findForbiddenLoopPayloadPath,
  type DeliveryAttempt,
  type DeliveryChangeRequest,
  type DeliveryPolicy,
  type DeliveryPolicyDraft,
  canonicalJson
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  changeRequestObservations,
  changeRequests,
  deliveryAttemptEffects,
  deliveryAttemptObservations,
  deliveryAttempts,
  deliveryPolicies
} from '@kitman/db'
import { and, eq, lte } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { KitmanDb } from './db'
import { linkBySignal, tasksOf } from './change-request-tasks'
import { observedChangeRequest } from './notifications'
import { enqueueChangeRequestDiffStatsIn } from './run-diff-stat-records'
import { Notifications, TaskProgress } from '@kitman/tasks/application'

type DeliverySafeEvidence = { readonly [key: string]: JsonValue }

function deliveryBranchPin<ValueType>(value: ValueType): NonNullable<DeliveryAttempt['integrationBranch']> {
  if (!RuntimeType.isObject(value) || value === null) throw new Error('Stored Delivery branch pin is invalid')
  const ref = 'ref' in value ? value.ref : undefined
  const sha = 'sha' in value ? value.sha : undefined

  if (!RuntimeType.isString(ref) || !RuntimeType.isString(sha)) throw new Error('Stored Delivery branch pin is invalid')

  return { ref, sha }
}

interface DeliveryPolicyStoreValue {
  readonly createPolicy: (draft: DeliveryPolicyDraft) => Effect.Effect<DeliveryPolicy, Error>
  readonly getPolicy: (workspaceId: string, policyId: string) => Effect.Effect<DeliveryPolicy, Error>
  readonly getAttempt: (workspaceId: string, attemptId: string) => Effect.Effect<DeliveryAttempt, Error>
  readonly createAttempt: (attempt: DeliveryAttempt) => Effect.Effect<DeliveryAttempt, Error>
  readonly createChangeRequest: (changeRequest: DeliveryChangeRequest) => Effect.Effect<DeliveryChangeRequest, Error>
  readonly appendAttemptObservation: (input: {
    readonly id: string
    readonly workspaceId: string
    readonly teamId: string
    readonly deliveryAttemptId: string
    readonly status: DeliveryAttempt['status']
    readonly reconciliationState: DeliveryAttempt['reconciliationState']
    readonly sourceSha?: string
    readonly targetSha?: string
    readonly externalEffectId?: string
    readonly safeEvidence: DeliverySafeEvidence
    readonly createdAt: string
  }) => Effect.Effect<void, Error>
  readonly linkExternalEffect: (input: {
    readonly id: string
    readonly workspaceId: string
    readonly teamId: string
    readonly deliveryAttemptId: string
    readonly externalEffectId: string
    readonly operation: DeliveryAttempt['operation']
    readonly createdAt: string
  }) => Effect.Effect<void, Error>
}

export class DeliveryPolicyStore extends Context.Service<DeliveryPolicyStore, DeliveryPolicyStoreValue>()(
  'DeliveryPolicyStore'
) {}

function asDate(value: string) {
  const date = toDate(value)

  if (Number.isNaN(date.getTime())) throw new ApplicationError('invalid_timestamp', `Invalid timestamp: ${value}`)

  return date
}

export function deliveryPolicyFromRow(row: typeof deliveryPolicies.$inferSelect): DeliveryPolicy {
  return {
    id: row.id,
    version: row.version,
    digest: row.digest,
    workspaceId: row.workspaceId,
    ...(row.teamId === null ? undefined : { teamId: row.teamId }),
    repoBindingId: row.repoBindingId,
    epicTaskId: row.epicTaskId,
    ...(row.childTaskId === null ? undefined : { childTaskId: row.childTaskId }),
    providerHostClass: row.providerHostClass,
    repositoryIdentity: row.repositoryIdentityJson,
    topology: row.topology,
    ...(row.integrationBranchJson === null
      ? undefined
      : {
          integrationBranch: row.integrationBranchJson
        }),
    defaultBranch: row.defaultBranchJson,
    taskBranchNamespace: row.taskBranchJson.namespace,
    allowStackedBranches: row.taskBranchJson.allowStacked,
    operations: row.operationsJson,
    verification: row.verificationJson,
    intermediateReview: row.intermediateReviewJson,
    finalReview: row.finalReviewJson,
    directDefaultRisk: row.directDefaultRiskJson,
    conflicts: row.conflictsJson,
    maxActiveWriteAttempts: row.concurrencyJson.maxActiveWriteAttempts,
    singleWriterIntegrationBranch: row.concurrencyJson.singleWriterIntegrationBranch,
    ...(row.identityJson.allowedDeliveryAgentIdentityId === undefined
      ? undefined
      : { allowedDeliveryAgentIdentityId: row.identityJson.allowedDeliveryAgentIdentityId }),
    accountScopeReference: row.identityJson.accountScopeReference,
    evidenceRetentionClass: row.evidenceJson.retentionClass,
    createdByActorType: row.createdByActorType,
    createdByActorId: row.createdByActorId,
    createdAt: row.createdAt.toISOString()
  }
}

export function deliveryAttemptFromRow(row: typeof deliveryAttempts.$inferSelect): DeliveryAttempt {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    teamId: row.teamId,
    taskId: row.taskId,
    deliveryId: row.deliveryId,
    workUnitId: row.workUnitId,
    attemptNumber: row.attemptNumber,
    policyId: row.policyId,
    policyDigest: row.policyDigest,
    snapshotDigest: row.snapshotDigest,
    operation: row.operation,
    repositoryIdentity: row.repositoryIdentityJson,
    source: { ref: row.sourceRef, sha: row.sourceSha },
    target: { ref: row.targetRef, sha: row.targetSha },
    ...(row.integrationBranchJson === null
      ? undefined
      : {
          integrationBranch: deliveryBranchPin(row.integrationBranchJson)
        }),
    verificationSnapshotDigest: row.verificationSnapshotDigest,
    reviewPolicyDigest: row.reviewPolicyDigest,
    effectKeys: row.effectKeysJson,
    authorActorType: row.authorActorType,
    authorActorId: row.authorActorId,
    ...(row.authorAgentIdentityId === null ? undefined : { authorAgentIdentityId: row.authorAgentIdentityId }),
    ...(row.authorLineageJson.length === 0 ? undefined : { authorLineage: row.authorLineageJson }),
    status: row.status,
    reconciliationState: row.reconciliationState,
    ...(row.failureCode === null ? undefined : { failureCode: row.failureCode }),
    createdAt: row.createdAt.toISOString()
  }
}

export const DeliveryPolicyStoreLive = Layer.effect(
  DeliveryPolicyStore,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const notifications = yield* Notifications
    const progress = yield* TaskProgress

    const noticed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provideService(Notifications, notifications), Effect.provideService(TaskProgress, progress))

    const createPolicy = (draft: DeliveryPolicyDraft) =>
      Effect.gen(function* () {
        const policy = createDeliveryPolicy(draft)

        const row = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [existing] = yield* tx
              .select()
              .from(deliveryPolicies)
              .where(
                and(
                  eq(deliveryPolicies.workspaceId, policy.workspaceId),
                  eq(deliveryPolicies.repoBindingId, policy.repoBindingId),
                  eq(deliveryPolicies.epicTaskId, policy.epicTaskId),
                  eq(deliveryPolicies.version, policy.version)
                )
              )
              .limit(1)

            if (existing !== undefined) {
              if (existing.digest !== policy.digest)
                return yield* new ApplicationError(
                  'DELIVERY_POLICY_IMMUTABLE',
                  'Policy version already exists with different content'
                )

              return existing
            }

            const [inserted] = yield* tx
              .insert(deliveryPolicies)
              .values({
                id: policy.id,
                workspaceId: policy.workspaceId,
                teamId: policy.teamId ?? null,
                repoBindingId: policy.repoBindingId,
                epicTaskId: policy.epicTaskId,
                childTaskId: policy.childTaskId ?? null,
                version: policy.version,
                digest: policy.digest,
                providerHostClass: policy.providerHostClass,
                repositoryIdentityJson: policy.repositoryIdentity,
                topology: policy.topology,
                integrationBranchJson: policy.integrationBranch ?? null,
                defaultBranchJson: policy.defaultBranch,
                taskBranchJson: {
                  namespace: policy.taskBranchNamespace,
                  allowStacked: policy.allowStackedBranches
                },
                operationsJson: [...policy.operations],
                verificationJson: policy.verification,
                intermediateReviewJson: policy.intermediateReview,
                finalReviewJson: policy.finalReview,
                directDefaultRiskJson: policy.directDefaultRisk,
                conflictsJson: policy.conflicts,
                concurrencyJson: {
                  maxActiveWriteAttempts: policy.maxActiveWriteAttempts,
                  singleWriterIntegrationBranch: policy.singleWriterIntegrationBranch
                },
                identityJson: {
                  ...(policy.allowedDeliveryAgentIdentityId === undefined
                    ? undefined
                    : {
                        allowedDeliveryAgentIdentityId: policy.allowedDeliveryAgentIdentityId
                      }),
                  accountScopeReference: policy.accountScopeReference
                },
                evidenceJson: { retentionClass: policy.evidenceRetentionClass },
                createdByActorType: policy.createdByActorType,
                createdByActorId: policy.createdByActorId,
                createdAt: asDate(policy.createdAt)
              })
              .returning()

            if (inserted === undefined)
              return yield* new ApplicationError('DELIVERY_POLICY_PERSIST_FAILED', 'Policy insert returned no row')

            return inserted
          })
        )

        return deliveryPolicyFromRow(row)
      })

    const getPolicy = (workspaceId: string, policyId: string) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .select()
          .from(deliveryPolicies)
          .where(and(eq(deliveryPolicies.workspaceId, workspaceId), eq(deliveryPolicies.id, policyId)))
          .limit(1)

        if (row === undefined) return yield* new ApplicationNotFoundError('DeliveryPolicy not found')

        return deliveryPolicyFromRow(row)
      })

    const createAttempt = (attempt: DeliveryAttempt) =>
      Effect.gen(function* () {
        const forbiddenPath = findForbiddenLoopPayloadPath(attempt, 'deliveryAttempt')

        if (forbiddenPath !== undefined)
          return yield* new ApplicationError('UNSAFE_DELIVERY_EVIDENCE', `Unsafe delivery evidence at ${forbiddenPath}`)

        const [existing] = yield* db
          .select()
          .from(deliveryAttempts)
          .where(
            and(
              eq(deliveryAttempts.workspaceId, attempt.workspaceId),
              eq(deliveryAttempts.deliveryId, attempt.deliveryId),
              eq(deliveryAttempts.attemptNumber, attempt.attemptNumber)
            )
          )
          .limit(1)

        if (existing !== undefined) {
          if (
            existing.id !== attempt.id ||
            existing.policyDigest !== attempt.policyDigest ||
            existing.snapshotDigest !== attempt.snapshotDigest ||
            existing.operation !== attempt.operation ||
            existing.sourceRef !== attempt.source.ref ||
            existing.sourceSha !== attempt.source.sha ||
            existing.targetRef !== attempt.target.ref ||
            existing.targetSha !== attempt.target.sha ||
            canonicalJson(existing.authorLineageJson) !== canonicalJson(attempt.authorLineage ?? [])
          )
            return yield* new ApplicationError(
              'DELIVERY_ATTEMPT_IMMUTABLE',
              'Attempt identity or SHA pins conflict with the stored record'
            )

          return deliveryAttemptFromRow(existing)
        }

        yield* db.insert(deliveryAttempts).values({
          id: attempt.id,
          workspaceId: attempt.workspaceId,
          teamId: attempt.teamId,
          taskId: attempt.taskId,
          deliveryId: attempt.deliveryId,
          workUnitId: attempt.workUnitId,
          attemptNumber: attempt.attemptNumber,
          policyId: attempt.policyId,
          policyDigest: attempt.policyDigest,
          snapshotDigest: attempt.snapshotDigest,
          operation: attempt.operation,
          repositoryIdentityJson: attempt.repositoryIdentity,
          sourceRef: attempt.source.ref,
          sourceSha: attempt.source.sha,
          targetRef: attempt.target.ref,
          targetSha: attempt.target.sha,
          integrationBranchJson: attempt.integrationBranch ?? null,
          verificationSnapshotDigest: attempt.verificationSnapshotDigest,
          reviewPolicyDigest: attempt.reviewPolicyDigest,
          effectKeysJson: [...attempt.effectKeys],
          authorActorType: attempt.authorActorType,
          authorActorId: attempt.authorActorId,
          authorAgentIdentityId: attempt.authorAgentIdentityId ?? null,
          authorLineageJson: [...(attempt.authorLineage ?? [])],
          status: attempt.status,
          reconciliationState: attempt.reconciliationState,
          failureCode: attempt.failureCode ?? null,
          closeoutEvidenceJson: null,
          createdAt: asDate(attempt.createdAt)
        })

        return attempt
      })

    const createChangeRequest = (changeRequest: DeliveryChangeRequest) =>
      Effect.gen(function* () {
        const teamId =
          changeRequest.teamId ??
          (() => {
            throw new ApplicationError('DELIVERY_CHANGE_REQUEST_TEAM_REQUIRED', 'ChangeRequest requires a team')
          })()

        const [attempt] = yield* db
          .select()
          .from(deliveryAttempts)
          .where(
            and(
              eq(deliveryAttempts.id, changeRequest.deliveryAttemptId),
              eq(deliveryAttempts.teamId, teamId),
              eq(deliveryAttempts.taskId, changeRequest.taskId)
            )
          )
          .limit(1)

        if (attempt === undefined) return yield* new ApplicationNotFoundError('DeliveryAttempt not found')

        const [policy] = yield* db
          .select()
          .from(deliveryPolicies)
          .where(
            and(eq(deliveryPolicies.id, attempt.policyId), eq(deliveryPolicies.workspaceId, changeRequest.workspaceId))
          )
          .limit(1)

        if (
          policy === undefined ||
          policy.repoBindingId !== changeRequest.repoBindingId ||
          policy.repositoryIdentityJson.providerRepositoryId !== changeRequest.providerRepositoryId
        )
          return yield* new ApplicationError(
            'DELIVERY_CHANGE_REQUEST_REPOSITORY_MISMATCH',
            'ChangeRequest repository identity must match its DeliveryPolicy'
          )

        const [providerExisting] = yield* db
          .select()
          .from(changeRequests)
          .where(
            and(
              eq(changeRequests.repoBindingId, changeRequest.repoBindingId),
              eq(changeRequests.provider, changeRequest.provider),
              eq(changeRequests.host, changeRequest.host),
              eq(changeRequests.providerRepositoryId, changeRequest.providerRepositoryId),
              eq(changeRequests.externalId, changeRequest.externalId)
            )
          )
          .limit(1)

        if (providerExisting !== undefined && providerExisting.id !== changeRequest.id)
          return yield* new ApplicationError(
            'IDEMPOTENCY_CONFLICT',
            'Provider ChangeRequest identity is already linked to another attempt'
          )

        const safeEvidence = {
          provider: changeRequest.provider,
          host: changeRequest.host,
          providerRepositoryId: changeRequest.providerRepositoryId,
          externalId: changeRequest.externalId,
          sourceRef: changeRequest.source.ref,
          sourceSha: changeRequest.source.sha,
          targetRef: changeRequest.target.ref,
          targetSha: changeRequest.target.sha,
          headSha: changeRequest.headSha,
          baseSha: changeRequest.baseSha,
          status: changeRequest.status,
          providerObjectDigest: changeRequest.providerObjectDigest
        } satisfies DeliverySafeEvidence

        const forbiddenPath = findForbiddenLoopPayloadPath(safeEvidence, 'deliveryChangeRequestEvidence')

        if (forbiddenPath !== undefined)
          return yield* new ApplicationError('UNSAFE_DELIVERY_EVIDENCE', `Unsafe delivery evidence at ${forbiddenPath}`)
        yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [observed] =
              providerExisting === undefined
                ? yield* tx
                    .insert(changeRequests)
                    .values({
                      id: changeRequest.id,
                      workspaceId: changeRequest.workspaceId,
                      teamId,
                      repoBindingId: changeRequest.repoBindingId,
                      provider: changeRequest.provider,
                      host: changeRequest.host,
                      owner: changeRequest.owner,
                      repositoryName: changeRequest.repositoryName,
                      providerRepositoryId: changeRequest.providerRepositoryId,
                      url: changeRequest.url,
                      externalId: changeRequest.externalId,
                      title: changeRequest.title,
                      sourceBranch: changeRequest.source.ref,
                      targetBranch: changeRequest.target.ref,
                      status: changeRequest.status,
                      draft: changeRequest.status === 'draft',
                      providerMetadataJson: {
                        headCommitSha: changeRequest.headSha,
                        baseCommitSha: changeRequest.baseSha
                      },
                      lastObservedAt: asDate(changeRequest.createdAt),
                      createdByActorType: changeRequest.createdByActorType,
                      createdByActorId: changeRequest.createdByActorId,
                      createdAt: asDate(changeRequest.createdAt),
                      updatedAt: asDate(changeRequest.createdAt)
                    })
                    .returning()
                : yield* tx
                    .update(changeRequests)
                    .set({
                      url: changeRequest.url,
                      title: changeRequest.title,
                      sourceBranch: changeRequest.source.ref,
                      targetBranch: changeRequest.target.ref,
                      status: changeRequest.status,
                      draft: changeRequest.status === 'draft',
                      providerMetadataJson: {
                        headCommitSha: changeRequest.headSha,
                        baseCommitSha: changeRequest.baseSha
                      },
                      lastObservedAt: asDate(changeRequest.createdAt),
                      updatedAt: asDate(changeRequest.createdAt)
                    })
                    .where(
                      and(
                        eq(changeRequests.id, providerExisting.id),
                        lte(changeRequests.lastObservedAt, asDate(changeRequest.createdAt))
                      )
                    )
                    .returning()

            const observationId = `${changeRequest.id}:${changeRequest.providerObjectDigest}`

            // The DeliveryAttempt's Task is one the ChangeRequest delivers.
            yield* linkBySignal(tx, {
              changeRequestId: providerExisting?.id ?? changeRequest.id,
              teamId,
              taskId: changeRequest.taskId,
              workspaceId: changeRequest.workspaceId,
              actor: { type: changeRequest.createdByActorType, id: changeRequest.createdByActorId }
            })

            if (observed !== undefined) {
              yield* observedChangeRequest({
                tx,
                ...(providerExisting === undefined ? undefined : { before: providerExisting }),
                after: observed,
                taskIds: yield* tasksOf(tx, observed.id),
                observationId
              }).pipe(noticed)

              const previousHead = providerExisting?.providerMetadataJson.headCommitSha
              const nextHead = observed.providerMetadataJson.headCommitSha

              if (
                providerExisting?.providerMetadataJson.forked !== true &&
                observed.providerMetadataJson.forked !== true &&
                nextHead !== undefined &&
                nextHead.toLowerCase() !== previousHead?.toLowerCase()
              )
                yield* enqueueChangeRequestDiffStatsIn(tx, {
                  workspaceId: observed.workspaceId,
                  repoBindingId: observed.repoBindingId,
                  sourceBranch: observed.sourceBranch,
                  changeRequestId: observed.id,
                  headSha: nextHead
                })
            }

            yield* tx
              .insert(changeRequestObservations)
              .values({
                id: observationId,
                workspaceId: changeRequest.workspaceId,
                teamId,
                changeRequestId: providerExisting?.id ?? changeRequest.id,
                status: changeRequest.status,
                draft: changeRequest.status === 'draft',
                headSha: changeRequest.headSha,
                baseSha: changeRequest.baseSha,
                providerObjectDigest: changeRequest.providerObjectDigest,
                safeEvidenceJson: safeEvidence,
                observedAt: asDate(changeRequest.createdAt),
                createdAt: asDate(changeRequest.createdAt)
              })
              .onConflictDoNothing()
            yield* tx
              .update(deliveryAttempts)
              .set({
                changeRequestId: providerExisting?.id ?? changeRequest.id
              })
              .where(eq(deliveryAttempts.id, changeRequest.deliveryAttemptId))
          })
        )

        return changeRequest
      })

    const appendAttemptObservation = (input: Parameters<DeliveryPolicyStoreValue['appendAttemptObservation']>[0]) =>
      Effect.gen(function* () {
        const forbiddenPath = findForbiddenLoopPayloadPath(input.safeEvidence, 'deliveryAttemptObservation')

        if (forbiddenPath !== undefined)
          return yield* new ApplicationError('UNSAFE_DELIVERY_EVIDENCE', `Unsafe delivery evidence at ${forbiddenPath}`)
        yield* db.insert(deliveryAttemptObservations).values({
          id: input.id,
          workspaceId: input.workspaceId,
          teamId: input.teamId,
          deliveryAttemptId: input.deliveryAttemptId,
          status: input.status,
          reconciliationState: input.reconciliationState,
          sourceSha: input.sourceSha ?? null,
          targetSha: input.targetSha ?? null,
          externalEffectId: input.externalEffectId ?? null,
          safeEvidenceJson: input.safeEvidence,
          createdAt: asDate(input.createdAt)
        })
      })

    const linkExternalEffect = (input: Parameters<DeliveryPolicyStoreValue['linkExternalEffect']>[0]) =>
      db
        .insert(deliveryAttemptEffects)
        .values({ ...input, createdAt: asDate(input.createdAt) })
        .onConflictDoNothing()
        .pipe(Effect.asVoid)

    const getAttempt = (workspaceId: string, attemptId: string) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .select()
          .from(deliveryAttempts)
          .where(and(eq(deliveryAttempts.workspaceId, workspaceId), eq(deliveryAttempts.id, attemptId)))
          .limit(1)

        if (row === undefined) return yield* new ApplicationNotFoundError('DeliveryAttempt not found')

        return deliveryAttemptFromRow(row)
      })

    return {
      createPolicy,
      getPolicy,
      getAttempt,
      createAttempt,
      createChangeRequest: (changeRequest: DeliveryChangeRequest) => noticed(createChangeRequest(changeRequest)),
      appendAttemptObservation,
      linkExternalEffect
    }
  })
)
