import { currentDate, toDate } from '@kitman/core/time'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  assertDataLifecycleTransition,
  assertSafeDataLifecycleMetadata,
  assertSafeDataLifecycleText,
  canonicalSha256,
  createId,
  DefaultRunnerHeartbeatStaleAfterSeconds,
  isDataLifecycleSecurityContained,
  isDataLifecycleTransitionAllowed,
  lifecycleRequestDigest,
  type DataLifecycleCase,
  type DataLifecycleDisposition,
  type DataLifecycleErasure,
  type DataLifecycleExportManifest,
  type DataLifecycleHold,
  type DataLifecycleResidueResource,
  type DataLifecycleState,
  type DataLifecycleSubjectKind,
  type DataLifecycleTombstone
} from '@kitman/core'
import {
  agentHosts,
  agents,
  runnerReplicas,
  runners,
  runs,
  stepAttempts,
  workUnits,
  auditEvents,
  effectIntents,
  effectReservations,
  externalEffects,
  lifecycleCases,
  lifecycleErasures,
  lifecycleEvents,
  lifecycleExportManifests,
  lifecycleHolds,
  lifecycleOutbox,
  lifecycleResidue,
  lifecycleRevocations,
  lifecycleTombstones,
  lifecycleTransitions,
  teams,
  tasks,
  type LifecycleCaseRow
} from '@kitman/db'
import { and, desc, eq, inArray, lt, or, sql, type SQL } from 'drizzle-orm'
import {
  appendLifecycleTransition,
  disposalResidueKind,
  disposalResidueRef,
  lifecycleActorFields,
  markScopeForDisposal,
  recordRunDisplays,
  replicaEnded,
  type DataLifecycleMetadata,
  type LifecycleActor
} from '@kitman/application'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, ConflictError, InternalError, NotFoundError } from '../http-error'
import { Db, type DbValue } from '../infra/db'
import { WorkspaceAccessService, requireWorkspaceOwnerOrAdminForActor } from './workspace-access.service'

type LifecycleTransaction = Parameters<DbValue['transaction']>[0] extends (tx: infer T) => infer _Result ? T : never

interface DataLifecycleRequestInput {
  readonly subjectKind: DataLifecycleSubjectKind
  readonly subjectId: string
  readonly workspaceId: string
  readonly teamId?: string
  readonly requestedDisposition: DataLifecycleDisposition
  readonly policyDigest: string
  readonly reasonClass: string
  readonly idempotencyKey: string
}

interface DataLifecycleTransitionInput {
  readonly caseId: string
  readonly toState: DataLifecycleState
  readonly expectedResourceVersion: number
  readonly idempotencyKey: string
  readonly reasonClass: string
  readonly metadata?: DataLifecycleMetadata
}

interface DataLifecycleListInput {
  readonly limit?: number
  readonly cursor?: string
}

interface DataLifecycleHoldInput {
  readonly caseId: string
  readonly expectedResourceVersion: number
  readonly scopeKind: DataLifecycleSubjectKind
  readonly scopeRef: string
  readonly categories: readonly string[]
  readonly authorityRef: string
  readonly reasonClass: string
  readonly reviewAt: string
  readonly policyDigest: string
  readonly idempotencyKey: string
}

interface DataLifecycleExportInput {
  readonly caseId: string
  readonly expectedResourceVersion: number
  readonly memberDigests: readonly string[]
  readonly omissions: readonly Record<string, string>[]
  readonly idempotencyKey: string
}

interface DataLifecycleEraseInput {
  readonly caseId: string
  readonly expectedResourceVersion: number
  readonly reasonClass: string
  readonly retentionPolicyDigest: string
  readonly holdSummary: string
  readonly idempotencyKey: string
}

interface DataLifecycleResidueInput {
  readonly caseId: string
  readonly expectedResourceVersion: number
  readonly resources: readonly DataLifecycleResidueResource[]
  readonly idempotencyKey: string
}

interface DataLifecycleServiceValue {
  readonly request: (actor: ActorContext, input: DataLifecycleRequestInput) => Effect.Effect<DataLifecycleCase, Error>
  readonly get: (actor: ActorContext, caseId: string) => Effect.Effect<DataLifecycleCase, Error>
  readonly getTombstone: (actor: ActorContext, caseId: string) => Effect.Effect<DataLifecycleTombstone, Error>
  readonly list: (
    actor: ActorContext,
    workspaceId: string,
    input?: DataLifecycleListInput
  ) => Effect.Effect<{ items: DataLifecycleCase[]; nextCursor?: string }, Error>
  readonly transition: (
    actor: ActorContext,
    input: DataLifecycleTransitionInput
  ) => Effect.Effect<DataLifecycleCase, Error>
  readonly assertExecutionAllowed: (workspaceId: string, teamId: string, taskId: string) => Effect.Effect<void, Error>
  readonly openHold: (actor: ActorContext, input: DataLifecycleHoldInput) => Effect.Effect<DataLifecycleHold, Error>
  readonly releaseHold: (
    actor: ActorContext,
    input: {
      readonly caseId: string
      readonly holdId: string
      readonly expectedResourceVersion: number
      readonly idempotencyKey: string
    }
  ) => Effect.Effect<DataLifecycleCase, Error>
  readonly createExport: (
    actor: ActorContext,
    input: DataLifecycleExportInput
  ) => Effect.Effect<{ case: DataLifecycleCase; manifest: DataLifecycleExportManifest }, Error>
  readonly erase: (
    actor: ActorContext,
    input: DataLifecycleEraseInput
  ) => Effect.Effect<{ case: DataLifecycleCase; erasure: DataLifecycleErasure; tombstone?: string }, Error>
  readonly recordResidue: (
    actor: ActorContext,
    input: DataLifecycleResidueInput
  ) => Effect.Effect<DataLifecycleCase, Error>
}

export class DataLifecycleService extends Context.Service<DataLifecycleService, DataLifecycleServiceValue>()(
  'DataLifecycleService'
) {}

function asError<ErrorType>(error: ErrorType) {
  if (error instanceof BadRequestError || error instanceof ConflictError || error instanceof NotFoundError) return error

  if (error instanceof Error && error.message === 'LIFECYCLE_TRANSITION_NOT_ALLOWED')
    return new BadRequestError('Lifecycle transition is not allowed')

  if (
    error instanceof Error &&
    (error.message.startsWith('LIFECYCLE_UNSAFE_METADATA') || error.message.startsWith('LIFECYCLE_TEXT_'))
  )
    return new BadRequestError('Lifecycle metadata contains disallowed content')

  return error instanceof Error ? error : new Error(String(error))
}

function lifecycleActor(actor: ActorContext): LifecycleActor {
  return {
    actorType: actor.actorType,
    actorId: actor.actorId,
    ...(actor.actorType === 'delegated_agent' ? { delegatedByUserId: actor.delegatedByUserId } : undefined)
  }
}

function caseValue(row: LifecycleCaseRow): DataLifecycleCase {
  return {
    contractVersion: 'data-lifecycle.v1',
    id: row.id,
    subjectKind: row.subjectKind,
    subjectId: row.subjectId,
    workspaceId: row.workspaceId,
    ...(row.teamId === null ? undefined : { teamId: row.teamId }),
    requestedDisposition: row.requestedDisposition,
    policyDigest: row.policyDigest,
    state: row.state,
    holdStatus: row.holdStatus,
    resourceVersion: row.resourceVersion,
    containmentVersion: row.containmentVersion,
    ...(row.exportManifestId === null ? undefined : { exportManifestId: row.exportManifestId }),
    ...(row.erasureId === null ? undefined : { erasureId: row.erasureId }),
    ...(row.tombstoneId === null ? undefined : { tombstoneId: row.tombstoneId }),
    residueUnknown: row.residueUnknown,
    owner: {
      // SAFETY: the column only stores values this service writes from the same domain union.
      actorType: row.ownerActorType as 'human' | 'delegated_agent' | 'agent',
      actorId: row.ownerActorId,
      ...(row.delegatedByUserId === null ? undefined : { delegatedByUserId: row.delegatedByUserId })
    },
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

function holdValue(row: typeof lifecycleHolds.$inferSelect): DataLifecycleHold {
  return {
    contractVersion: 'data-lifecycle.v1',
    id: row.id,
    caseId: row.caseId,
    scopeKind: row.scopeKind,
    scopeRef: row.scopeRef,
    categories: [...row.categoriesJson],
    authorityRef: row.authorityRef,
    reasonClass: row.reasonClass,
    openedAt: row.openedAt.toISOString(),
    reviewAt: row.reviewAt.toISOString(),
    ...(row.releasedAt === null ? undefined : { releasedAt: row.releasedAt.toISOString() }),
    policyDigest: row.policyDigest,
    actor: {
      // SAFETY: the column only stores values this service writes from the same domain union.
      actorType: row.actorType as 'human' | 'delegated_agent' | 'agent',
      actorId: row.actorId,
      ...(row.delegatedByUserId === null ? undefined : { delegatedByUserId: row.delegatedByUserId })
    },
    status: row.status
  }
}

function exportValue(row: typeof lifecycleExportManifests.$inferSelect): DataLifecycleExportManifest {
  return {
    contractVersion: 'data-lifecycle.v1',
    id: row.id,
    caseId: row.caseId,
    subjectKind: row.subjectKind,
    subjectId: row.subjectId,
    workspaceId: row.workspaceId,
    policyDigest: row.policyDigest,
    memberDigests: [...row.memberDigestsJson],
    omissions: row.omissionsJson.map(item => ({
      category: item.category ?? 'omitted',
      // SAFETY: the column only stores values this service writes from the same domain union.
      reason: item.reason as DataLifecycleExportManifest['omissions'][number]['reason']
    })),
    manifestDigest: row.manifestDigest,
    createdAt: row.createdAt.toISOString(),
    actor: {
      // SAFETY: the column only stores values this service writes from the same domain union.
      actorType: row.actorType as 'human' | 'delegated_agent' | 'agent',
      actorId: row.actorId,
      ...(row.delegatedByUserId === null ? undefined : { delegatedByUserId: row.delegatedByUserId })
    }
  }
}

function erasureValue(row: typeof lifecycleErasures.$inferSelect): DataLifecycleErasure {
  return {
    id: row.id,
    caseId: row.caseId,
    status: row.status,
    reasonClass: row.reasonClass,
    policyDigest: row.policyDigest,
    holdSummary: row.holdSummary,
    finalRedactionEpoch: row.finalRedactionEpoch,
    ...(row.tombstoneId === null ? undefined : { tombstoneId: row.tombstoneId }),
    providerOwnedNonclaim: row.providerOwnedNonclaim,
    ...(row.actorType === null || row.actorId === null
      ? undefined
      : {
          actor: {
            // SAFETY: the column only stores values this service writes from the same domain union.
            actorType: row.actorType as 'human' | 'delegated_agent' | 'agent',
            actorId: row.actorId,
            ...(row.delegatedByUserId === null ? undefined : { delegatedByUserId: row.delegatedByUserId })
          }
        }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

function tombstoneValue(row: typeof lifecycleTombstones.$inferSelect): DataLifecycleTombstone {
  return {
    contractVersion: 'data-lifecycle.v1',
    id: row.id,
    caseId: row.caseId,
    subjectKind: row.subjectKind,
    subjectId: row.subjectId,
    workspaceId: row.workspaceId,
    ...(row.teamId === null ? undefined : { teamId: row.teamId }),
    ...(row.taskId === null ? undefined : { taskId: row.taskId }),
    ...(row.priorSafeDigest === null ? undefined : { priorSafeDigest: row.priorSafeDigest }),
    finalRedactionEpoch: row.finalRedactionEpoch,
    disposition: row.disposition,
    erasureReasonClass: row.erasureReasonClass,
    retentionPolicyDigest: row.retentionPolicyDigest,
    holdSummary: row.holdSummary,
    ...(row.residueDisposition === null ? undefined : { residueDisposition: row.residueDisposition }),
    createdAt: row.createdAt.toISOString(),
    eventRef: row.eventRef
  }
}

function transitionDigest(input: DataLifecycleTransitionInput) {
  return canonicalSha256({
    caseId: input.caseId,
    toState: input.toState,
    reasonClass: input.reasonClass,
    metadata: input.metadata ?? null
  })
}

function conflict(message: string): never {
  throw new ConflictError(message)
}

function requireIdempotencyKey(value: string) {
  if (value.trim().length === 0) throw new BadRequestError('Idempotency key cannot be empty')

  if (value.length > 240) throw new BadRequestError('Idempotency key is too long')
}

function assertSafeLifecycleInput(input: {
  readonly reasonClass?: string
  readonly authorityRef?: string
  readonly holdSummary?: string
  readonly categories?: readonly string[]
  readonly resourceKind?: string
  readonly resourceRef?: string
  readonly ownerRef?: string
}) {
  for (const [path, value] of Object.entries(input)) {
    if (value === undefined) continue

    if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) assertSafeDataLifecycleText(item, `${path}.${index}`)
    } else if (RuntimeType.isString(value)) {
      assertSafeDataLifecycleText(value, path)
    }
  }
}

function assertDigest(value: string, label: string) {
  if (!/^[a-f0-9]{64}$/.test(value)) throw new BadRequestError(`${label} must be a lowercase SHA-256 digest`)
}

function parseLifecycleTimestamp(value: string, label: string): Date {
  const parsed = toDate(value)

  if (Number.isNaN(parsed.getTime())) throw new BadRequestError(`${label} must be a valid timestamp`)

  return parsed
}

function assertResidueResourceInput(resource: DataLifecycleResidueResource) {
  assertSafeLifecycleInput({
    resourceKind: resource.resourceKind,
    resourceRef: resource.resourceRef,
    ...(resource.ownerRef === undefined ? undefined : { ownerRef: resource.ownerRef })
  })
  assertDigest(resource.policyDigest, 'Residue policyDigest')

  if (resource.receiptDigest !== undefined) assertDigest(resource.receiptDigest, 'Residue receiptDigest')

  if (resource.disposition !== 'unknown' && resource.receiptDigest === undefined)
    throw new BadRequestError('Known residue dispositions require a receipt digest')

  if (resource.disposition === 'retained_until') {
    if (resource.retainedUntil === undefined || resource.ownerRef === undefined || resource.nextCheckAt === undefined)
      throw new BadRequestError('Retained residue requires an owner, expiry, and next cleanup check')
  }

  if (resource.retainedUntil !== undefined) parseLifecycleTimestamp(resource.retainedUntil, 'Residue retainedUntil')

  if (resource.nextCheckAt !== undefined) parseLifecycleTimestamp(resource.nextCheckAt, 'Residue nextCheckAt')
}

function lifecycleSubjectMatchesHold(row: LifecycleCaseRow, input: DataLifecycleHoldInput): boolean {
  return input.scopeKind === row.subjectKind && input.scopeRef === row.subjectId
}

function lifecycleSubjectIsTerminal(state: DataLifecycleState): boolean {
  return state === 'erased' || state === 'tombstoned' || state === 'rejected' || state === 'canceled'
}

function erasureTarget(blocked: boolean, disposition: DataLifecycleDisposition): DataLifecycleState {
  if (blocked) return 'blocked_by_hold'

  if (disposition === 'erase') return 'erased'

  return 'tombstoned'
}

function residueTarget(residueUnknown: boolean, currentState: DataLifecycleState): DataLifecycleState {
  if (residueUnknown) return 'residue_unknown'

  if (currentState === 'residue_unknown') return 'draining'

  return currentState
}

function validateSubjectScope(
  tx: LifecycleTransaction,
  input: DataLifecycleRequestInput
): Effect.Effect<{ readonly teamId: string | null }, Error> {
  return Effect.gen(function* () {
    if (input.subjectKind === 'workspace') {
      if (input.subjectId !== input.workspaceId || input.teamId !== undefined)
        return yield* new BadRequestError(
          'Workspace lifecycle subjects must match workspaceId and cannot include teamId'
        )

      return { teamId: null }
    }

    if (input.subjectKind === 'team') {
      const [team] = yield* tx
        .select({ id: teams.id })
        .from(teams)
        .where(and(eq(teams.id, input.subjectId), eq(teams.organizationId, input.workspaceId)))
        .limit(1)

      if (!team) return yield* new NotFoundError('Lifecycle subject not found')

      if (input.teamId !== undefined && input.teamId !== team.id)
        return yield* new BadRequestError('Team lifecycle subject must match teamId')

      return { teamId: team.id }
    }

    if (input.subjectKind === 'task') {
      const [task] = yield* tx
        .select({ id: tasks.id, teamId: tasks.teamId })
        .from(tasks)
        .where(and(eq(tasks.id, input.subjectId), eq(tasks.workspaceId, input.workspaceId)))
        .limit(1)

      if (!task) return yield* new NotFoundError('Lifecycle subject not found')

      if (input.teamId !== undefined && input.teamId !== task.teamId)
        return yield* new BadRequestError('Task lifecycle subject must match teamId')

      return { teamId: task.teamId }
    }

    if (input.teamId !== undefined) return yield* new BadRequestError('Runner lifecycle subjects cannot include teamId')

    if (input.subjectKind === 'runner') {
      const [runner] = yield* tx
        .select({ id: runners.id })
        .from(runners)
        .where(and(eq(runners.id, input.subjectId), eq(runners.workspaceId, input.workspaceId)))
        .limit(1)

      if (!runner) return yield* new NotFoundError('Lifecycle subject not found')

      return { teamId: null }
    }

    const [replica] = yield* tx
      .select({ id: runnerReplicas.id })
      .from(runnerReplicas)
      .where(and(eq(runnerReplicas.id, input.subjectId), eq(runnerReplicas.workspaceId, input.workspaceId)))
      .limit(1)

    if (!replica) return yield* new NotFoundError('Lifecycle subject not found')

    return { teamId: null }
  })
}

function appendSideEffect(
  tx: LifecycleTransaction,
  input: {
    readonly caseId: string
    readonly workspaceId: string
    readonly kind: string
    readonly effectKey: string
    readonly payload: DataLifecycleMetadata
    readonly actor: LifecycleActor
    readonly now: Date
  }
) {
  return Effect.gen(function* () {
    const eventId = createId()
    const actor = lifecycleActorFields(input.actor)
    yield* tx.insert(lifecycleEvents).values({
      id: eventId,
      caseId: input.caseId,
      kind: input.kind,
      payloadJson: input.payload,
      ...actor,
      createdAt: input.now
    })
    yield* tx.insert(lifecycleOutbox).values({
      id: createId(),
      caseId: input.caseId,
      eventId,
      effectKey: input.effectKey,
      status: 'pending',
      payloadJson: { eventId, kind: input.kind },
      availableAt: input.now,
      createdAt: input.now
    })
    yield* tx.insert(auditEvents).values({
      id: createId(),
      workspaceId: input.workspaceId,
      ...actor,
      action: input.kind.replaceAll('.', '_'),
      entityType: 'lifecycle_case',
      entityId: input.caseId,
      metadataJson: input.payload,
      createdAt: input.now
    })

    return eventId
  })
}

function revocationFor(
  caseId: string,
  resourceKind: string,
  resourceRef: string,
  credentialKind: string,
  actor: LifecycleActor,
  now: Date
) {
  return {
    id: createId(),
    caseId,
    resourceKind,
    resourceRef,
    credentialKind,
    credentialRefDigest: canonicalSha256({ resourceKind, resourceRef, credentialKind }),
    status: 'revoked' as const,
    revokedAt: now,
    ...lifecycleActorFields(actor),
    createdAt: now
  }
}

/** The agent Steps these replicas lease or leased: a settled Work Unit keeps the replica that held it. */
const stepsLeasedBy = (tx: Pick<LifecycleTransaction, 'select'>, replicaIds: readonly string[]) =>
  tx
    .select({ id: workUnits.id })
    .from(workUnits)
    .where(and(eq(workUnits.kind, 'agent_step'), inArray(workUnits.leaseRunnerReplicaId, [...replicaIds])))

const cancelAttempts = (tx: LifecycleTransaction, where: SQL | undefined, failureSummary: string, now: Date) =>
  Effect.gen(function* () {
    const canceled = yield* tx
      .update(stepAttempts)
      .set({ status: 'canceled', failureSummary, completedAt: now, updatedAt: now })
      .where(and(where, sql`${stepAttempts.status} IN ('pending', 'running', 'waiting', 'blocked')`))
      .returning({ id: stepAttempts.id })

    const ids = canceled.map(attempt => attempt.id)

    if (ids.length > 0)
      yield* tx
        .update(workUnits)
        .set({ status: 'canceled', settledAt: now, updatedAt: now })
        .where(and(inArray(workUnits.id, ids), eq(workUnits.status, 'active')))

    return ids
  })

const fencedOut = {
  leaseOwnerId: null,
  leaseRunnerReplicaId: null,
  leaseId: null,
  fencingToken: null,
  capacitySlot: null,
  leaseExpiresAt: null,
  lastHeartbeatAt: null
} as const

function runnerIsLost(lastHeartbeatAt: Date | null, now: Date): boolean {
  if (lastHeartbeatAt === null) return true

  return now.getTime() - lastHeartbeatAt.getTime() > DefaultRunnerHeartbeatStaleAfterSeconds * 1000
}

function replicaIsLost(replica: { readonly healthStatus: string; readonly lastHeartbeatAt: Date | null }, now: Date) {
  return replica.healthStatus === 'unhealthy' || runnerIsLost(replica.lastHeartbeatAt, now)
}

function containExecution(
  tx: LifecycleTransaction,
  row: LifecycleCaseRow,
  runIds: readonly string[],
  stepAttemptIds: readonly string[],
  replicaIds: readonly string[],
  now: Date
) {
  return Effect.gen(function* () {
    let residueUnknown = false
    const residueRefs: string[] = []
    const runScope = [eq(runs.workspaceId, row.workspaceId)]

    if (row.subjectKind === 'team' && row.teamId !== null) runScope.push(eq(runs.teamId, row.teamId))

    if (row.subjectKind === 'task') runScope.push(eq(runs.taskId, row.subjectId))

    if (row.subjectKind === 'runner' || row.subjectKind === 'runner_replica')
      runScope.push(runIds.length === 0 ? sql`false` : inArray(runs.id, runIds))

    const runRows = yield* tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(...runScope, sql`${runs.status} IN ('pending', 'running', 'blocked')`))

    const allRunIds = [...new Set([...runIds, ...runRows.map(item => item.id)])]

    if (allRunIds.length > 0) {
      yield* tx
        .update(runs)
        .set({ status: 'canceled', completedAt: now, updatedAt: now })
        .where(and(inArray(runs.id, allRunIds), sql`${runs.status} IN ('pending', 'running', 'blocked')`))
      yield* recordRunDisplays(tx, allRunIds, now)
    }

    const attemptScope = [eq(stepAttempts.workspaceId, row.workspaceId)]

    if (row.subjectKind === 'team' && row.teamId !== null) attemptScope.push(eq(stepAttempts.teamId, row.teamId))

    if (row.subjectKind === 'task') attemptScope.push(eq(stepAttempts.taskId, row.subjectId))

    if (allRunIds.length > 0) attemptScope.push(inArray(stepAttempts.runId, allRunIds))

    if (row.subjectKind === 'runner' || row.subjectKind === 'runner_replica') {
      if (replicaIds.length === 0) return { residueUnknown, residueRefs }
      attemptScope.push(inArray(stepAttempts.id, stepsLeasedBy(tx, replicaIds)))
    }

    if (!(row.subjectKind === 'task' && allRunIds.length === 0)) {
      const fenced = yield* cancelAttempts(tx, and(...attemptScope), 'offboarding_fenced', now)

      if (fenced.length > 0)
        yield* tx
          .update(workUnits)
          .set({ ...fencedOut, updatedAt: now })
          .where(inArray(workUnits.id, fenced))
    }

    const effectScope = [eq(externalEffects.workspaceId, row.workspaceId)]
    let scopedEffectIds: string[] = []
    let scopedIntentIds: string[] = []

    if (row.subjectKind === 'team' && row.teamId !== null) effectScope.push(eq(externalEffects.teamId, row.teamId))

    if (row.subjectKind === 'task') {
      if (stepAttemptIds.length === 0 && allRunIds.length === 0) return { residueUnknown, residueRefs }

      const taskEffectScope = or(
        stepAttemptIds.length === 0 ? undefined : inArray(externalEffects.workUnitId, stepAttemptIds),
        allRunIds.length === 0 ? undefined : inArray(externalEffects.rootRunId, allRunIds),
        allRunIds.length === 0 ? undefined : inArray(externalEffects.runId, allRunIds)
      )

      if (taskEffectScope === undefined) return { residueUnknown, residueRefs }
      effectScope.push(taskEffectScope)
    }

    if (row.subjectKind === 'runner' || row.subjectKind === 'runner_replica') {
      if (replicaIds.length === 0) return { residueUnknown, residueRefs }

      const reservations = yield* tx
        .select({
          externalEffectId: effectReservations.externalEffectId,
          effectIntentId: effectReservations.effectIntentId
        })
        .from(effectReservations)
        .where(
          and(
            inArray(effectReservations.ownerReplicaId, replicaIds),
            sql`${effectReservations.phase} IN ('claimed', 'executing', 'reconciling')`
          )
        )

      const effectIds = reservations.flatMap(item => (item.externalEffectId === null ? [] : [item.externalEffectId]))
      scopedIntentIds = reservations.flatMap(item => (item.effectIntentId === null ? [] : [item.effectIntentId]))

      if (effectIds.length === 0) effectScope.push(sql`false`)
      else effectScope.push(inArray(externalEffects.id, effectIds))
    }

    const effectRows = yield* tx
      .select({
        id: externalEffects.id,
        state: externalEffects.state,
        currentReservationId: externalEffects.currentReservationId
      })
      .from(externalEffects)
      .where(and(...effectScope, sql`${externalEffects.state} IN ('prepared', 'executing', 'unknown', 'reconciling')`))

    const effectIds = effectRows.map(item => item.id)
    scopedEffectIds = effectIds

    const uncertainEffectIds = effectRows
      .filter(item => item.state === 'executing' || item.state === 'unknown' || item.state === 'reconciling')
      .map(item => item.id)

    if (uncertainEffectIds.length > 0) {
      residueUnknown = true
      residueRefs.push(...uncertainEffectIds.map(id => `external-effect:${id}`))
    }

    const activeReservations =
      effectIds.length === 0
        ? []
        : yield* tx
            .select({ id: effectReservations.id })
            .from(effectReservations)
            .where(
              and(
                inArray(effectReservations.externalEffectId, effectIds),
                sql`${effectReservations.phase} IN ('claimed', 'executing', 'reconciling')`
              )
            )

    const reservationIds = activeReservations.map(item => item.id)

    if (effectIds.length > 0) {
      yield* tx
        .update(externalEffects)
        .set({
          state: 'manual',
          resourceVersion: sql`${externalEffects.resourceVersion} + 1`,
          lastReasonCode: 'OFFBOARDING_FENCED',
          currentReservationId: null,
          reservationExpiresAt: null,
          outcomeJson: { kind: 'manual', reasonCode: 'OFFBOARDING_FENCED' },
          updatedAt: now
        })
        .where(inArray(externalEffects.id, effectIds))

      if (reservationIds.length > 0)
        yield* tx
          .update(effectReservations)
          .set({ phase: 'fenced', releasedAt: now, reasonCode: 'OFFBOARDING_FENCED' })
          .where(
            and(
              inArray(effectReservations.id, reservationIds),
              sql`${effectReservations.phase} IN ('claimed', 'executing', 'reconciling')`
            )
          )
    }

    const intentScope = [eq(effectIntents.workspaceId, row.workspaceId)]

    if (row.subjectKind === 'team' && row.teamId !== null) intentScope.push(eq(effectIntents.teamId, row.teamId))

    if (row.subjectKind === 'task' || row.subjectKind === 'runner' || row.subjectKind === 'runner_replica') {
      if (scopedIntentIds.length === 0 && scopedEffectIds.length === 0) intentScope.push(sql`false`)
      else if (scopedIntentIds.length > 0 || scopedEffectIds.length > 0) {
        const scopedIntentOrEffect = or(
          scopedIntentIds.length === 0 ? undefined : inArray(effectIntents.id, scopedIntentIds),
          scopedEffectIds.length === 0 ? undefined : inArray(effectIntents.externalEffectId, scopedEffectIds)
        )

        if (scopedIntentOrEffect === undefined)
          return yield* Effect.die(new Error('Lifecycle effect scope is unexpectedly empty'))
        intentScope.push(scopedIntentOrEffect)
      }
    }

    const intentRows = yield* tx
      .select({
        id: effectIntents.id,
        publicationStatus: effectIntents.publicationStatus,
        currentReservationId: effectIntents.currentReservationId
      })
      .from(effectIntents)
      .where(
        and(
          ...intentScope,
          sql`${effectIntents.publicationStatus} IN ('pending', 'claimed', 'executing', 'retryable', 'unknown')`
        )
      )

    const intentIds = intentRows.map(item => item.id)

    if (intentRows.some(item => item.publicationStatus === 'executing' || item.publicationStatus === 'unknown')) {
      residueUnknown = true
      residueRefs.push(...intentRows.map(item => `effect-intent:${item.id}`))
    }

    const activeIntentReservations =
      intentIds.length === 0
        ? []
        : yield* tx
            .select({ id: effectReservations.id })
            .from(effectReservations)
            .where(
              and(
                inArray(effectReservations.effectIntentId, intentIds),
                sql`${effectReservations.phase} IN ('claimed', 'executing', 'reconciling')`
              )
            )

    const intentReservationIds = activeIntentReservations.map(item => item.id)

    if (intentIds.length > 0) {
      yield* tx
        .update(effectIntents)
        .set({
          publicationStatus: 'blocked',
          resourceVersion: sql`${effectIntents.resourceVersion} + 1`,
          currentReservationId: null,
          lastReasonCode: 'OFFBOARDING_FENCED',
          updatedAt: now
        })
        .where(inArray(effectIntents.id, intentIds))

      if (intentReservationIds.length > 0)
        yield* tx
          .update(effectReservations)
          .set({ phase: 'fenced', releasedAt: now, reasonCode: 'OFFBOARDING_FENCED' })
          .where(
            and(
              inArray(effectReservations.id, intentReservationIds),
              sql`${effectReservations.phase} IN ('claimed', 'executing', 'reconciling')`
            )
          )
    }

    return { residueUnknown, residueRefs }
  })
}

function containSubject(
  tx: LifecycleTransaction,
  row: LifecycleCaseRow,
  actor: LifecycleActor,
  now: Date,
  requestIdempotencyKey: string
) {
  return Effect.gen(function* () {
    const revocations: ReturnType<typeof revocationFor>[] = []
    let residueUnknown = false
    const runIds: string[] = []
    const stepAttemptIds: string[] = []
    const replicaIds: string[] = []

    if (row.subjectKind === 'runner') {
      const [runner] = yield* tx
        .select()
        .from(runners)
        .where(and(eq(runners.id, row.subjectId), eq(runners.workspaceId, row.workspaceId)))
        .limit(1)

      if (!runner) {
        residueUnknown = true
        revocations.push(revocationFor(row.id, 'runner', row.subjectId, 'runner_credential', actor, now))
      } else {
        const replicas = yield* tx
          .select({
            id: runnerReplicas.id,
            healthStatus: runnerReplicas.healthStatus,
            lastHeartbeatAt: runnerReplicas.lastHeartbeatAt
          })
          .from(runnerReplicas)
          .where(and(eq(runnerReplicas.runnerId, runner.id), eq(runnerReplicas.workspaceId, row.workspaceId)))

        replicaIds.push(...replicas.map(replica => replica.id))

        // One read for both: replica ids stay on finished attempts, and none is indexed.
        const attempts =
          replicaIds.length === 0
            ? []
            : yield* tx
                .select({ id: stepAttempts.id, runId: stepAttempts.runId })
                .from(stepAttempts)
                .where(
                  and(
                    eq(stepAttempts.workspaceId, row.workspaceId),
                    inArray(stepAttempts.id, stepsLeasedBy(tx, replicaIds))
                  )
                )

        runIds.push(...attempts.map(attempt => attempt.runId))

        const lost = runnerIsLost(runner.lastHeartbeatAt, now)
        residueUnknown = lost || replicas.some(replica => replicaIsLost(replica, now))
        yield* tx.update(runners).set({ status: 'disabled', updatedAt: now }).where(eq(runners.id, runner.id))
        yield* tx
          .update(runnerReplicas)
          .set({ drainState: 'draining', status: 'disabled', ...replicaEnded(now), updatedAt: now })
          .where(and(eq(runnerReplicas.runnerId, runner.id), eq(runnerReplicas.workspaceId, row.workspaceId)))

        stepAttemptIds.push(...attempts.map(attempt => attempt.id))

        if (attempts.length > 0)
          yield* cancelAttempts(
            tx,
            and(
              eq(stepAttempts.workspaceId, row.workspaceId),
              inArray(
                stepAttempts.id,
                attempts.map(attempt => attempt.id)
              )
            ),
            'offboarding_canceled',
            now
          )

        yield* tx.update(agents).set({ status: 'revoked', updatedAt: now }).where(eq(agents.id, runner.agentIdentityId))
        revocations.push(
          revocationFor(row.id, 'agent_identity', runner.agentIdentityId, 'agent_credential', actor, now)
        )

        if (runner.credentialHostId !== null) {
          yield* tx
            .update(agentHosts)
            .set({ status: 'revoked', updatedAt: now })
            .where(eq(agentHosts.id, runner.credentialHostId))
          revocations.push(revocationFor(row.id, 'agent_host', runner.credentialHostId, 'host_credential', actor, now))
        }

        revocations.push(revocationFor(row.id, 'runner', runner.id, 'runner_credential', actor, now))
      }
    } else if (row.subjectKind === 'runner_replica') {
      const [replica] = yield* tx
        .select()
        .from(runnerReplicas)
        .where(and(eq(runnerReplicas.id, row.subjectId), eq(runnerReplicas.workspaceId, row.workspaceId)))
        .limit(1)

      if (!replica) {
        residueUnknown = true
        revocations.push(revocationFor(row.id, 'runner_replica', row.subjectId, 'replica_credential', actor, now))
      } else {
        replicaIds.push(replica.id)

        // One read for both: replica ids stay on finished attempts, and none is indexed.
        const attempts = yield* tx
          .select({ id: stepAttempts.id, runId: stepAttempts.runId })
          .from(stepAttempts)
          .where(
            and(
              eq(stepAttempts.workspaceId, row.workspaceId),
              inArray(stepAttempts.id, stepsLeasedBy(tx, [replica.id]))
            )
          )

        runIds.push(...attempts.map(attempt => attempt.runId))

        const [runner] = yield* tx
          .select({ lastHeartbeatAt: runners.lastHeartbeatAt })
          .from(runners)
          .where(and(eq(runners.id, replica.runnerId), eq(runners.workspaceId, row.workspaceId)))
          .limit(1)

        residueUnknown =
          runner === undefined || runnerIsLost(runner.lastHeartbeatAt, now) || replicaIsLost(replica, now)
        yield* tx
          .update(runnerReplicas)
          .set({ drainState: 'draining', status: 'disabled', ...replicaEnded(now), updatedAt: now })
          .where(and(eq(runnerReplicas.id, replica.id), eq(runnerReplicas.workspaceId, row.workspaceId)))

        stepAttemptIds.push(...attempts.map(attempt => attempt.id))

        if (attempts.length > 0)
          yield* cancelAttempts(
            tx,
            and(
              eq(stepAttempts.workspaceId, row.workspaceId),
              inArray(
                stepAttempts.id,
                attempts.map(attempt => attempt.id)
              )
            ),
            'offboarding_canceled',
            now
          )
        revocations.push(revocationFor(row.id, 'runner_replica', replica.id, 'replica_credential', actor, now))
      }
    } else {
      revocations.push(
        revocationFor(row.id, row.subjectKind, row.subjectId, `${row.subjectKind}_capability`, actor, now)
      )

      if (row.subjectKind === 'workspace') {
        const workspaceRunners = yield* tx.select().from(runners).where(eq(runners.workspaceId, row.workspaceId))
        residueUnknown = workspaceRunners.some(runner => runnerIsLost(runner.lastHeartbeatAt, now))

        const replicas = yield* tx
          .select({
            id: runnerReplicas.id,
            healthStatus: runnerReplicas.healthStatus,
            lastHeartbeatAt: runnerReplicas.lastHeartbeatAt
          })
          .from(runnerReplicas)
          .where(eq(runnerReplicas.workspaceId, row.workspaceId))

        residueUnknown = residueUnknown || replicas.some(replica => replicaIsLost(replica, now))
        replicaIds.push(...replicas.map(replica => replica.id))

        if (workspaceRunners.length > 0) {
          const runnerIds = workspaceRunners.map(runner => runner.id)
          const identityIds = workspaceRunners.map(runner => runner.agentIdentityId)

          const hostIds = workspaceRunners.flatMap(runner =>
            runner.credentialHostId === null ? [] : [runner.credentialHostId]
          )

          yield* tx
            .update(runners)
            .set({ status: 'disabled', updatedAt: now })
            .where(eq(runners.workspaceId, row.workspaceId))
          yield* tx
            .update(runnerReplicas)
            .set({ drainState: 'draining', status: 'disabled', ...replicaEnded(now), updatedAt: now })
            .where(eq(runnerReplicas.workspaceId, row.workspaceId))
          yield* cancelAttempts(tx, eq(stepAttempts.workspaceId, row.workspaceId), 'offboarding_canceled', now)
          yield* tx.update(agents).set({ status: 'disabled', updatedAt: now }).where(inArray(agents.id, identityIds))

          if (hostIds.length > 0)
            yield* tx
              .update(agentHosts)
              .set({ status: 'expired', updatedAt: now })
              .where(inArray(agentHosts.id, hostIds))

          for (const runner of runnerIds)
            revocations.push(revocationFor(row.id, 'runner', runner, 'runner_credential', actor, now))

          for (const identity of identityIds)
            revocations.push(revocationFor(row.id, 'agent_identity', identity, 'agent_credential', actor, now))

          for (const host of hostIds)
            revocations.push(revocationFor(row.id, 'agent_host', host, 'host_credential', actor, now))
        }
      }

      if (row.subjectKind === 'team') {
        const attempts = yield* tx
          .select({ id: stepAttempts.id })
          .from(stepAttempts)
          .where(and(eq(stepAttempts.workspaceId, row.workspaceId), eq(stepAttempts.teamId, row.subjectId)))

        stepAttemptIds.push(...attempts.map(attempt => attempt.id))

        if (attempts.length > 0)
          yield* cancelAttempts(
            tx,
            and(eq(stepAttempts.workspaceId, row.workspaceId), eq(stepAttempts.teamId, row.subjectId)),
            'offboarding_canceled',
            now
          )
      }

      if (row.subjectKind === 'task') {
        const attempts = yield* tx
          .select({ id: stepAttempts.id })
          .from(stepAttempts)
          .where(and(eq(stepAttempts.workspaceId, row.workspaceId), eq(stepAttempts.taskId, row.subjectId)))

        stepAttemptIds.push(...attempts.map(attempt => attempt.id))

        if (attempts.length > 0)
          yield* cancelAttempts(
            tx,
            and(eq(stepAttempts.workspaceId, row.workspaceId), eq(stepAttempts.taskId, row.subjectId)),
            'offboarding_canceled',
            now
          )
      }
    }

    if (stepAttemptIds.length > 0)
      yield* tx
        .update(workUnits)
        .set({ ...fencedOut, updatedAt: now })
        .where(inArray(workUnits.id, [...new Set(stepAttemptIds)]))
    const containment = yield* containExecution(tx, row, runIds, stepAttemptIds, replicaIds, now)
    residueUnknown = residueUnknown || containment.residueUnknown

    if (residueUnknown) {
      const residueRefs = new Set([`${row.subjectKind}:${row.subjectId}`, ...containment.residueRefs])

      yield* tx
        .insert(lifecycleResidue)
        .values(
          [...residueRefs].map(resourceRef => ({
            id: createId(),
            caseId: row.id,
            resourceKind: 'offboarding_residue',
            resourceRef,
            disposition: 'unknown' as const,
            retainedUntil: null,
            ownerRef: null,
            policyDigest: row.policyDigest,
            nextCheckAt: null,
            receiptDigest: null,
            requestIdempotencyKey,
            requestDigest: canonicalSha256({ caseId: row.id, requestIdempotencyKey, resourceRef }),
            createdAt: now
          }))
        )
        .onConflictDoNothing()
    }

    if (revocations.length > 0) yield* tx.insert(lifecycleRevocations).values(revocations).onConflictDoNothing()

    const disposalIds =
      row.subjectKind === 'workspace' || row.subjectKind === 'team' || row.subjectKind === 'task'
        ? yield* markScopeForDisposal(tx, { workspaceId: row.workspaceId, kind: row.subjectKind, id: row.subjectId })
        : []

    // The disposal worker resolves these as it deletes each object.
    if (disposalIds.length > 0)
      yield* tx
        .insert(lifecycleResidue)
        .values(
          disposalIds.map(disposalId => {
            const resourceRef = disposalResidueRef(disposalId)

            return {
              id: createId(),
              caseId: row.id,
              resourceKind: disposalResidueKind,
              resourceRef,
              disposition: 'unknown' as const,
              policyDigest: row.policyDigest,
              requestIdempotencyKey,
              requestDigest: canonicalSha256({ caseId: row.id, requestIdempotencyKey, resourceRef }),
              createdAt: now
            }
          })
        )
        .onConflictDoNothing()

    return { residueUnknown: residueUnknown || disposalIds.length > 0 }
  })
}

export const DataLifecycleServiceLive = Layer.effect(
  DataLifecycleService,
  Effect.gen(function* () {
    const db = yield* Db
    const workspaceAccess = yield* WorkspaceAccessService

    const findCase = (caseId: string) =>
      Effect.gen(function* () {
        const [row] = yield* db.select().from(lifecycleCases).where(eq(lifecycleCases.id, caseId)).limit(1)

        if (!row) return yield* new NotFoundError('Lifecycle case not found')

        return row
      })

    const request = (actor: ActorContext, input: DataLifecycleRequestInput) =>
      Effect.gen(function* () {
        requireIdempotencyKey(input.idempotencyKey)
        assertSafeLifecycleInput({ reasonClass: input.reasonClass })
        assertDigest(input.policyDigest, 'Lifecycle policyDigest')

        if (input.workspaceId.trim().length === 0 || input.subjectId.trim().length === 0)
          return yield* new BadRequestError('Lifecycle scope identifiers are required')

        if (input.teamId !== undefined && input.teamId.trim().length === 0)
          return yield* new BadRequestError('Lifecycle teamId cannot be empty')

        if (!['retain', 'erase', 'tombstone'].includes(input.requestedDisposition))
          return yield* new BadRequestError('Lifecycle disposition is invalid')
        yield* requireWorkspaceOwnerOrAdminForActor(workspaceAccess, actor, input.workspaceId)
        const requestDigest = lifecycleRequestDigest(input)
        const now = yield* currentDate

        const result = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [sameKey] = yield* tx
              .select()
              .from(lifecycleCases)
              .where(
                and(
                  eq(lifecycleCases.workspaceId, input.workspaceId),
                  eq(lifecycleCases.requestIdempotencyKey, input.idempotencyKey)
                )
              )
              .limit(1)

            if (sameKey) {
              if (sameKey.requestDigest !== requestDigest)
                conflict('Lifecycle idempotency key was reused with different content')

              return sameKey
            }

            const [sameRequest] = yield* tx
              .select()
              .from(lifecycleCases)
              .where(
                and(eq(lifecycleCases.workspaceId, input.workspaceId), eq(lifecycleCases.requestDigest, requestDigest))
              )
              .limit(1)

            if (sameRequest) return sameRequest

            const [active] = yield* tx
              .select()
              .from(lifecycleCases)
              .where(
                and(
                  eq(lifecycleCases.subjectKind, input.subjectKind),
                  eq(lifecycleCases.subjectId, input.subjectId),
                  eq(lifecycleCases.workspaceId, input.workspaceId),
                  sql`${lifecycleCases.state} IN ('requested', 'draining', 'export_evaluated', 'blocked_by_hold', 'residue_unknown')`
                )
              )
              .limit(1)

            if (active) conflict('An active lifecycle case already exists for this subject')

            const [priorTombstone] = yield* tx
              .select({ id: lifecycleTombstones.id })
              .from(lifecycleTombstones)
              .where(
                and(
                  eq(lifecycleTombstones.subjectKind, input.subjectKind),
                  eq(lifecycleTombstones.subjectId, input.subjectId),
                  eq(lifecycleTombstones.workspaceId, input.workspaceId)
                )
              )
              .limit(1)

            if (priorTombstone) conflict('Lifecycle subject has already been tombstoned')
            const subjectScope = yield* validateSubjectScope(tx, input)
            const caseId = createId()
            const actorValue = lifecycleActorFields(lifecycleActor(actor))

            const [inserted] = yield* tx
              .insert(lifecycleCases)
              .values({
                id: caseId,
                subjectKind: input.subjectKind,
                subjectId: input.subjectId,
                workspaceId: input.workspaceId,
                teamId: subjectScope.teamId,
                requestedDisposition: input.requestedDisposition,
                policyDigest: input.policyDigest,
                reasonClass: input.reasonClass,
                state: 'requested',
                holdStatus: 'none',
                resourceVersion: 1,
                containmentVersion: 0,
                ownerActorType: actorValue.actorType,
                ownerActorId: actorValue.actorId,
                delegatedByUserId: actorValue.delegatedByUserId,
                requestIdempotencyKey: input.idempotencyKey,
                requestDigest,
                residueUnknown: false,
                createdAt: now,
                updatedAt: now
              })
              .onConflictDoNothing()
              .returning()

            if (!inserted) {
              const [raced] = yield* tx
                .select()
                .from(lifecycleCases)
                .where(
                  or(
                    and(
                      eq(lifecycleCases.workspaceId, input.workspaceId),
                      eq(lifecycleCases.requestIdempotencyKey, input.idempotencyKey)
                    ),
                    and(
                      eq(lifecycleCases.workspaceId, input.workspaceId),
                      eq(lifecycleCases.requestDigest, requestDigest)
                    )
                  )
                )
                .limit(1)

              if (raced) {
                if (raced.requestDigest !== requestDigest)
                  conflict('Lifecycle idempotency key was reused with different content')

                return raced
              }

              conflict('Lifecycle subject is already being offboarded')
            }

            yield* appendLifecycleTransition(tx, {
              caseId,
              fromState: null,
              toState: 'requested',
              resourceVersionBefore: 0,
              resourceVersionAfter: 1,
              requestDigest,
              idempotencyKey: input.idempotencyKey,
              reasonClass: input.reasonClass,
              actor: lifecycleActor(actor),
              metadata: { workspaceId: input.workspaceId },
              now
            })

            return inserted
          })
        )

        return caseValue(result)
      }).pipe(Effect.mapError(asError))

    const assertExecutionAllowed = (workspaceId: string, teamId: string, taskId: string) =>
      Effect.gen(function* () {
        const [blocked] = yield* db
          .select({ id: lifecycleCases.id, state: lifecycleCases.state })
          .from(lifecycleCases)
          .where(
            and(
              eq(lifecycleCases.workspaceId, workspaceId),
              sql`${lifecycleCases.state} IN ('draining', 'export_evaluated', 'blocked_by_hold', 'residue_unknown', 'erased', 'tombstoned')`,
              or(
                eq(lifecycleCases.subjectKind, 'workspace'),
                and(eq(lifecycleCases.subjectKind, 'team'), eq(lifecycleCases.subjectId, teamId)),
                and(eq(lifecycleCases.subjectKind, 'task'), eq(lifecycleCases.subjectId, taskId))
              )
            )
          )
          .limit(1)

        if (blocked) return yield* new BadRequestError(`Agent work is fenced by lifecycle case ${blocked.id}`)
      }).pipe(Effect.mapError(asError))

    const get = (actor: ActorContext, caseId: string) =>
      Effect.gen(function* () {
        const row = yield* findCase(caseId)
        yield* requireWorkspaceOwnerOrAdminForActor(workspaceAccess, actor, row.workspaceId)

        return caseValue(row)
      }).pipe(Effect.mapError(asError))

    const getTombstone = (actor: ActorContext, caseId: string) =>
      Effect.gen(function* () {
        const row = yield* findCase(caseId)
        yield* requireWorkspaceOwnerOrAdminForActor(workspaceAccess, actor, row.workspaceId)

        const [tombstone] = yield* db
          .select()
          .from(lifecycleTombstones)
          .where(eq(lifecycleTombstones.caseId, caseId))
          .limit(1)

        if (!tombstone) return yield* new NotFoundError('Lifecycle tombstone not found')

        return tombstoneValue(tombstone)
      }).pipe(Effect.mapError(asError))

    const list = (actor: ActorContext, workspaceId: string, input: DataLifecycleListInput = {}) =>
      Effect.gen(function* () {
        yield* requireWorkspaceOwnerOrAdminForActor(workspaceAccess, actor, workspaceId)
        const limit = Math.min(Math.max(input.limit ?? 50, 1), 100)
        const filters = [eq(lifecycleCases.workspaceId, workspaceId)]

        if (input.cursor !== undefined) {
          const [cursorRow] = yield* db
            .select({ id: lifecycleCases.id, updatedAt: lifecycleCases.updatedAt })
            .from(lifecycleCases)
            .where(and(eq(lifecycleCases.workspaceId, workspaceId), eq(lifecycleCases.id, input.cursor)))
            .limit(1)

          if (!cursorRow) return yield* new BadRequestError('Lifecycle cursor is invalid')

          const cursorCondition = or(
            lt(lifecycleCases.updatedAt, cursorRow.updatedAt),
            and(eq(lifecycleCases.updatedAt, cursorRow.updatedAt), lt(lifecycleCases.id, cursorRow.id))
          )

          if (cursorCondition === undefined)
            return yield* new InternalError({ message: 'Lifecycle cursor condition is unexpectedly empty' })
          filters.push(cursorCondition)
        }

        const rows = yield* db
          .select()
          .from(lifecycleCases)
          .where(and(...filters))
          .orderBy(desc(lifecycleCases.updatedAt), desc(lifecycleCases.id))
          .limit(limit + 1)

        const page = rows.slice(0, limit)

        const result = {
          items: page.map(caseValue)
        } satisfies { items: DataLifecycleCase[]; nextCursor?: string }

        const lastPageRow = page.at(-1)

        if (rows.length > limit && lastPageRow !== undefined) return { ...result, nextCursor: lastPageRow.id }

        return result
      }).pipe(Effect.mapError(asError))

    const transition = (actor: ActorContext, input: DataLifecycleTransitionInput) =>
      Effect.gen(function* () {
        requireIdempotencyKey(input.idempotencyKey)
        assertSafeLifecycleInput({ reasonClass: input.reasonClass })

        if (input.metadata !== undefined) assertSafeDataLifecycleMetadata(input.metadata)

        if (['export_evaluated', 'blocked_by_hold', 'erased', 'tombstoned', 'residue_unknown'].includes(input.toState))
          return yield* new BadRequestError('Lifecycle state must be advanced through its specialized operation')
        const initial = yield* findCase(input.caseId)
        yield* requireWorkspaceOwnerOrAdminForActor(workspaceAccess, actor, initial.workspaceId)
        const requestDigest = transitionDigest(input)
        const now = yield* currentDate

        const result = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [existing] = yield* tx
              .select()
              .from(lifecycleTransitions)
              .where(
                and(
                  eq(lifecycleTransitions.caseId, input.caseId),
                  eq(lifecycleTransitions.requestIdempotencyKey, input.idempotencyKey)
                )
              )
              .limit(1)

            if (existing) {
              if (existing.requestDigest !== requestDigest)
                conflict('Lifecycle idempotency key was reused with different content')
              const row = yield* tx.select().from(lifecycleCases).where(eq(lifecycleCases.id, input.caseId)).limit(1)

              if (!row[0]) return yield* new NotFoundError('Lifecycle case not found')

              return row[0]
            }

            const [sameRequest] = yield* tx
              .select({ id: lifecycleTransitions.id })
              .from(lifecycleTransitions)
              .where(
                and(
                  eq(lifecycleTransitions.caseId, input.caseId),
                  eq(lifecycleTransitions.requestDigest, requestDigest)
                )
              )
              .limit(1)

            if (sameRequest) {
              const [row] = yield* tx.select().from(lifecycleCases).where(eq(lifecycleCases.id, input.caseId)).limit(1)

              if (!row) return yield* new NotFoundError('Lifecycle case not found')

              return row
            }

            const [row] = yield* tx
              .select()
              .from(lifecycleCases)
              .where(eq(lifecycleCases.id, input.caseId))
              .for('update')
              .limit(1)

            if (!row) return yield* new NotFoundError('Lifecycle case not found')

            if (row.resourceVersion !== input.expectedResourceVersion)
              return yield* new ConflictError('Lifecycle resource version does not match If-Match')
            let target = input.toState
            let containmentResult: { readonly residueUnknown: boolean } | undefined
            const contained = isDataLifecycleSecurityContained(input.toState)

            if (contained && row.containmentVersion === 0) {
              containmentResult = yield* containSubject(tx, row, lifecycleActor(actor), now, input.idempotencyKey)

              if (input.toState === 'draining' && containmentResult.residueUnknown) target = 'residue_unknown'
            }

            assertDataLifecycleTransition(row.state, target)
            const nextVersion = row.resourceVersion + 1

            const [updated] = yield* tx
              .update(lifecycleCases)
              .set({
                state: target,
                resourceVersion: nextVersion,
                containmentVersion: contained ? Math.max(row.containmentVersion, 1) : row.containmentVersion,
                residueUnknown: row.residueUnknown || containmentResult?.residueUnknown === true,
                updatedAt: now
              })
              .where(and(eq(lifecycleCases.id, input.caseId), eq(lifecycleCases.resourceVersion, row.resourceVersion)))
              .returning()

            if (!updated) return yield* new ConflictError('Lifecycle resource version does not match If-Match')
            yield* appendLifecycleTransition(tx, {
              caseId: input.caseId,
              fromState: row.state,
              toState: target,
              resourceVersionBefore: row.resourceVersion,
              resourceVersionAfter: nextVersion,
              requestDigest,
              idempotencyKey: input.idempotencyKey,
              reasonClass: input.reasonClass,
              actor: lifecycleActor(actor),
              metadata: { ...input.metadata, workspaceId: row.workspaceId },
              now
            })

            return updated
          })
        )

        return caseValue(result)
      }).pipe(Effect.mapError(asError))

    const openHold = (actor: ActorContext, input: DataLifecycleHoldInput) =>
      Effect.gen(function* () {
        requireIdempotencyKey(input.idempotencyKey)
        assertSafeLifecycleInput({
          categories: input.categories,
          authorityRef: input.authorityRef,
          reasonClass: input.reasonClass,
          resourceRef: input.scopeRef
        })
        assertDigest(input.policyDigest, 'Hold policyDigest')

        if (input.categories.length === 0) return yield* new BadRequestError('Legal hold categories are required')
        const initial = yield* findCase(input.caseId)
        yield* requireWorkspaceOwnerOrAdminForActor(workspaceAccess, actor, initial.workspaceId)
        const now = yield* currentDate

        const requestDigest = canonicalSha256({
          caseId: input.caseId,
          scopeKind: input.scopeKind,
          scopeRef: input.scopeRef,
          categories: input.categories,
          authorityRef: input.authorityRef,
          reasonClass: input.reasonClass,
          reviewAt: input.reviewAt,
          policyDigest: input.policyDigest
        })

        const result = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [existing] = yield* tx
              .select()
              .from(lifecycleHolds)
              .where(
                and(eq(lifecycleHolds.caseId, input.caseId), eq(lifecycleHolds.idempotencyKey, input.idempotencyKey))
              )
              .limit(1)

            if (existing) {
              if (existing.requestDigest !== requestDigest)
                conflict('Lifecycle hold idempotency key was reused with different content')

              return existing
            }

            const [sameRequest] = yield* tx
              .select()
              .from(lifecycleHolds)
              .where(and(eq(lifecycleHolds.caseId, input.caseId), eq(lifecycleHolds.requestDigest, requestDigest)))
              .limit(1)

            if (sameRequest) return sameRequest

            const [row] = yield* tx
              .select()
              .from(lifecycleCases)
              .where(eq(lifecycleCases.id, input.caseId))
              .for('update')
              .limit(1)

            if (!row) return yield* new NotFoundError('Lifecycle case not found')

            if (lifecycleSubjectIsTerminal(row.state))
              return yield* new BadRequestError('Legal holds cannot be opened on a terminal lifecycle case')

            if (!lifecycleSubjectMatchesHold(row, input))
              return yield* new BadRequestError('Legal hold scope must match the lifecycle subject')

            if (row.resourceVersion !== input.expectedResourceVersion)
              return yield* new ConflictError('Lifecycle resource version does not match If-Match')
            const reviewAt = toDate(input.reviewAt)

            if (Number.isNaN(reviewAt.getTime()))
              return yield* new BadRequestError('Legal hold reviewAt must be a valid timestamp')

            if (reviewAt.getTime() < now.getTime())
              return yield* new BadRequestError('Legal hold reviewAt cannot be in the past')

            const [activeHold] = yield* tx
              .select({ id: lifecycleHolds.id })
              .from(lifecycleHolds)
              .where(and(eq(lifecycleHolds.caseId, row.id), eq(lifecycleHolds.status, 'active')))
              .limit(1)

            if (activeHold) conflict('An active legal hold already exists for this lifecycle case')

            const [hold] = yield* tx
              .insert(lifecycleHolds)
              .values({
                id: createId(),
                caseId: input.caseId,
                scopeKind: input.scopeKind,
                scopeRef: input.scopeRef,
                categoriesJson: input.categories,
                authorityRef: input.authorityRef,
                reasonClass: input.reasonClass,
                openedAt: now,
                reviewAt,
                policyDigest: input.policyDigest,
                actorType: actor.actorType,
                actorId: actor.actorId,
                delegatedByUserId: actor.actorType === 'delegated_agent' ? (actor.delegatedByUserId ?? null) : null,
                status: 'active',
                idempotencyKey: input.idempotencyKey,
                requestDigest,
                createdAt: now
              })
              .returning()

            if (!hold) return yield* Effect.die(new Error('Lifecycle hold insert did not return a row'))
            const target = row.state === 'export_evaluated' ? 'blocked_by_hold' : row.state
            const nextVersion = row.resourceVersion + 1

            const [updated] = yield* tx
              .update(lifecycleCases)
              .set({
                holdStatus: 'active',
                state: target,
                resourceVersion: nextVersion,
                updatedAt: now
              })
              .where(and(eq(lifecycleCases.id, row.id), eq(lifecycleCases.resourceVersion, row.resourceVersion)))
              .returning()

            if (!updated) return yield* new ConflictError('Lifecycle resource version changed while opening hold')

            const transitionDigestValue = canonicalSha256({
              caseId: input.caseId,
              holdId: hold.id,
              requestDigest
            })

            if (target !== row.state) {
              yield* appendLifecycleTransition(tx, {
                caseId: row.id,
                fromState: row.state,
                toState: target,
                resourceVersionBefore: row.resourceVersion,
                resourceVersionAfter: nextVersion,
                requestDigest: transitionDigestValue,
                idempotencyKey: input.idempotencyKey,
                reasonClass: input.reasonClass,
                actor: lifecycleActor(actor),
                metadata: { workspaceId: row.workspaceId, holdId: hold.id },
                now
              })
            } else {
              yield* appendSideEffect(tx, {
                caseId: row.id,
                workspaceId: row.workspaceId,
                kind: 'lifecycle.hold_opened',
                effectKey: `lifecycle:${row.id}:hold:${transitionDigestValue}`,
                payload: { holdId: hold.id, resourceVersion: nextVersion },
                actor: lifecycleActor(actor),
                now
              })
            }

            return hold
          })
        )

        return holdValue(result)
      }).pipe(Effect.mapError(asError))

    const releaseHold = (
      actor: ActorContext,
      input: {
        readonly caseId: string
        readonly holdId: string
        readonly expectedResourceVersion: number
        readonly idempotencyKey: string
      }
    ) =>
      Effect.gen(function* () {
        requireIdempotencyKey(input.idempotencyKey)
        const initial = yield* findCase(input.caseId)
        yield* requireWorkspaceOwnerOrAdminForActor(workspaceAccess, actor, initial.workspaceId)
        const now = yield* currentDate

        const releaseRequestDigest = canonicalSha256({
          caseId: input.caseId,
          holdId: input.holdId,
          expectedResourceVersion: input.expectedResourceVersion
        })

        const result = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [replayed] = yield* tx
              .select()
              .from(lifecycleHolds)
              .where(
                and(
                  eq(lifecycleHolds.caseId, input.caseId),
                  eq(lifecycleHolds.releaseIdempotencyKey, input.idempotencyKey)
                )
              )
              .limit(1)

            if (replayed) {
              if (replayed.releaseRequestDigest !== releaseRequestDigest)
                conflict('Lifecycle hold release idempotency key was reused with different content')

              const [current] = yield* tx
                .select()
                .from(lifecycleCases)
                .where(eq(lifecycleCases.id, input.caseId))
                .limit(1)

              if (!current) return yield* new NotFoundError('Lifecycle case not found')

              return current
            }

            const [row] = yield* tx
              .select()
              .from(lifecycleCases)
              .where(eq(lifecycleCases.id, input.caseId))
              .for('update')
              .limit(1)

            if (!row) return yield* new NotFoundError('Lifecycle case not found')

            if (row.resourceVersion !== input.expectedResourceVersion)
              return yield* new ConflictError('Lifecycle resource version does not match If-Match')

            const [hold] = yield* tx
              .select()
              .from(lifecycleHolds)
              .where(and(eq(lifecycleHolds.id, input.holdId), eq(lifecycleHolds.caseId, input.caseId)))
              .limit(1)

            if (!hold) return yield* new NotFoundError('Lifecycle hold not found')

            if (hold.status !== 'active')
              return yield* new ConflictError('Lifecycle legal hold has already been released')
            yield* tx
              .update(lifecycleHolds)
              .set({
                status: 'released',
                releasedAt: now,
                releaseIdempotencyKey: input.idempotencyKey,
                releaseRequestDigest
              })
              .where(eq(lifecycleHolds.id, hold.id))

            const [remaining] = yield* tx
              .select({ id: lifecycleHolds.id })
              .from(lifecycleHolds)
              .where(and(eq(lifecycleHolds.caseId, row.id), eq(lifecycleHolds.status, 'active')))
              .limit(1)

            const target = row.state === 'blocked_by_hold' && !remaining ? 'export_evaluated' : row.state
            const nextVersion = row.resourceVersion + 1

            const [updated] = yield* tx
              .update(lifecycleCases)
              .set({
                holdStatus: remaining ? 'active' : 'released',
                state: target,
                resourceVersion: nextVersion,
                updatedAt: now
              })
              .where(and(eq(lifecycleCases.id, row.id), eq(lifecycleCases.resourceVersion, row.resourceVersion)))
              .returning()

            if (!updated) return yield* new ConflictError('Lifecycle resource version changed while releasing hold')

            const requestDigest = canonicalSha256({
              caseId: row.id,
              holdId: hold.id,
              releaseRequestDigest
            })

            if (target !== row.state) {
              yield* appendLifecycleTransition(tx, {
                caseId: row.id,
                fromState: row.state,
                toState: target,
                resourceVersionBefore: row.resourceVersion,
                resourceVersionAfter: nextVersion,
                requestDigest,
                idempotencyKey: input.idempotencyKey,
                reasonClass: 'legal_hold_released',
                actor: lifecycleActor(actor),
                metadata: { workspaceId: row.workspaceId, holdId: hold.id },
                now
              })
            } else {
              yield* appendSideEffect(tx, {
                caseId: row.id,
                workspaceId: row.workspaceId,
                kind: 'lifecycle.hold_released',
                effectKey: `lifecycle:${row.id}:hold-release:${requestDigest}`,
                payload: { holdId: hold.id, resourceVersion: nextVersion },
                actor: lifecycleActor(actor),
                now
              })
            }

            return updated
          })
        )

        return caseValue(result)
      }).pipe(Effect.mapError(asError))

    const createExport = (actor: ActorContext, input: DataLifecycleExportInput) =>
      Effect.gen(function* () {
        requireIdempotencyKey(input.idempotencyKey)

        if (input.memberDigests.length > 10_000) return yield* new BadRequestError('Lifecycle export is too large')

        for (const digest of input.memberDigests) assertDigest(digest, 'Export member digest')

        for (const omission of input.omissions) {
          const category = omission.category ?? 'omitted'
          const reason = omission.reason
          assertSafeLifecycleInput({ categories: [category] })

          if (
            !RuntimeType.isString(reason) ||
            ![
              'authorization',
              'redaction',
              'retention',
              'legal_hold',
              'raw_local',
              'provider_owned',
              'derived'
            ].includes(reason)
          )
            return yield* new BadRequestError('Lifecycle export omission reason is invalid')
        }

        // Vectors are recomputed from their sources and omitted from every export.
        const recordedOmissions: Record<string, string>[] = []
        let hasEmbeddingsDerivedOmission = false

        for (const omission of input.omissions) {
          const category = omission.category ?? 'omitted'

          if (category === 'embeddings' && omission.reason === 'derived') {
            if (hasEmbeddingsDerivedOmission) continue
            hasEmbeddingsDerivedOmission = true
          }

          recordedOmissions.push(omission)
        }

        if (!hasEmbeddingsDerivedOmission) {
          if (recordedOmissions.length >= 1_000)
            return yield* new BadRequestError('Lifecycle export cannot exceed 1,000 omissions')

          recordedOmissions.push({ category: 'embeddings', reason: 'derived' })
        }

        const initial = yield* findCase(input.caseId)
        yield* requireWorkspaceOwnerOrAdminForActor(workspaceAccess, actor, initial.workspaceId)
        const now = yield* currentDate

        const requestDigest = canonicalSha256({
          caseId: input.caseId,
          memberDigests: input.memberDigests,
          omissions: input.omissions
        })

        const result = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [existing] = yield* tx
              .select()
              .from(lifecycleExportManifests)
              .where(
                and(
                  eq(lifecycleExportManifests.caseId, input.caseId),
                  eq(lifecycleExportManifests.idempotencyKey, input.idempotencyKey)
                )
              )
              .limit(1)

            if (existing) {
              if (existing.requestDigest !== requestDigest)
                conflict('Lifecycle export idempotency key was reused with different content')
              const [row] = yield* tx.select().from(lifecycleCases).where(eq(lifecycleCases.id, input.caseId)).limit(1)

              if (!row) return yield* new NotFoundError('Lifecycle case not found')

              return { case: row, manifest: existing }
            }

            const [row] = yield* tx
              .select()
              .from(lifecycleCases)
              .where(eq(lifecycleCases.id, input.caseId))
              .for('update')
              .limit(1)

            if (!row) return yield* new NotFoundError('Lifecycle case not found')

            if (row.resourceVersion !== input.expectedResourceVersion)
              return yield* new ConflictError('Lifecycle resource version does not match If-Match')

            if (!['draining', 'export_evaluated', 'blocked_by_hold'].includes(row.state))
              return yield* new BadRequestError('Lifecycle case must be draining before export evaluation')

            const [previous] = yield* tx
              .select()
              .from(lifecycleExportManifests)
              .where(eq(lifecycleExportManifests.caseId, row.id))
              .limit(1)

            if (previous) {
              if (previous.requestDigest !== requestDigest)
                conflict('A different export manifest already exists for this case')

              return { case: row, manifest: previous }
            }

            const manifestDigest = canonicalSha256({
              caseId: row.id,
              subjectKind: row.subjectKind,
              subjectId: row.subjectId,
              workspaceId: row.workspaceId,
              policyDigest: row.policyDigest,
              memberDigests: input.memberDigests,
              omissions: recordedOmissions
            })

            const [manifest] = yield* tx
              .insert(lifecycleExportManifests)
              .values({
                id: createId(),
                caseId: row.id,
                subjectKind: row.subjectKind,
                subjectId: row.subjectId,
                workspaceId: row.workspaceId,
                policyDigest: row.policyDigest,
                memberDigestsJson: input.memberDigests,
                omissionsJson: recordedOmissions,
                manifestDigest,
                idempotencyKey: input.idempotencyKey,
                requestDigest,
                actorType: actor.actorType,
                actorId: actor.actorId,
                delegatedByUserId: actor.actorType === 'delegated_agent' ? (actor.delegatedByUserId ?? null) : null,
                createdAt: now
              })
              .returning()

            if (!manifest) return yield* Effect.die(new Error('Lifecycle export manifest insert did not return a row'))
            const target = row.state === 'draining' ? 'export_evaluated' : row.state
            const nextVersion = row.resourceVersion + 1

            const [updated] = yield* tx
              .update(lifecycleCases)
              .set({
                state: target,
                exportManifestId: manifest.id,
                resourceVersion: nextVersion,
                updatedAt: now
              })
              .where(and(eq(lifecycleCases.id, row.id), eq(lifecycleCases.resourceVersion, row.resourceVersion)))
              .returning()

            if (!updated) return yield* new ConflictError('Lifecycle resource version changed while evaluating export')

            const transitionDigestValue = canonicalSha256({
              caseId: row.id,
              manifestDigest,
              requestDigest
            })

            if (target !== row.state) {
              yield* appendLifecycleTransition(tx, {
                caseId: row.id,
                fromState: row.state,
                toState: target,
                resourceVersionBefore: row.resourceVersion,
                resourceVersionAfter: nextVersion,
                requestDigest: transitionDigestValue,
                idempotencyKey: input.idempotencyKey,
                reasonClass: 'export_evaluated',
                actor: lifecycleActor(actor),
                metadata: { workspaceId: row.workspaceId, manifestId: manifest.id },
                now
              })
            } else {
              yield* appendSideEffect(tx, {
                caseId: row.id,
                workspaceId: row.workspaceId,
                kind: 'lifecycle.export_evaluated',
                effectKey: `lifecycle:${row.id}:export:${transitionDigestValue}`,
                payload: { manifestId: manifest.id, resourceVersion: nextVersion },
                actor: lifecycleActor(actor),
                now
              })
            }

            return { case: updated, manifest }
          })
        )

        return { case: caseValue(result.case), manifest: exportValue(result.manifest) }
      }).pipe(Effect.mapError(asError))

    const erase = (actor: ActorContext, input: DataLifecycleEraseInput) =>
      Effect.gen(function* () {
        requireIdempotencyKey(input.idempotencyKey)
        assertSafeLifecycleInput({ reasonClass: input.reasonClass, holdSummary: input.holdSummary })
        assertDigest(input.retentionPolicyDigest, 'Retention policyDigest')
        const initial = yield* findCase(input.caseId)
        yield* requireWorkspaceOwnerOrAdminForActor(workspaceAccess, actor, initial.workspaceId)
        const now = yield* currentDate

        const requestDigest = canonicalSha256({
          caseId: input.caseId,
          reasonClass: input.reasonClass,
          retentionPolicyDigest: input.retentionPolicyDigest,
          holdSummary: input.holdSummary,
          expectedResourceVersion: input.expectedResourceVersion
        })

        const result = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [existing] = yield* tx
              .select()
              .from(lifecycleErasures)
              .where(
                and(
                  eq(lifecycleErasures.caseId, input.caseId),
                  eq(lifecycleErasures.idempotencyKey, input.idempotencyKey)
                )
              )
              .limit(1)

            if (existing) {
              if (existing.requestDigest !== requestDigest)
                conflict('Lifecycle erasure idempotency key was reused with different content')
              const [row] = yield* tx.select().from(lifecycleCases).where(eq(lifecycleCases.id, input.caseId)).limit(1)

              if (!row) return yield* new NotFoundError('Lifecycle case not found')

              return {
                case: row,
                erasure: existing,
                ...(existing.tombstoneId === null ? undefined : { tombstone: existing.tombstoneId })
              }
            }

            const [row] = yield* tx
              .select()
              .from(lifecycleCases)
              .where(eq(lifecycleCases.id, input.caseId))
              .for('update')
              .limit(1)

            if (!row) return yield* new NotFoundError('Lifecycle case not found')

            if (row.resourceVersion !== input.expectedResourceVersion)
              return yield* new ConflictError('Lifecycle resource version does not match If-Match')

            if (row.requestedDisposition === 'retain')
              return yield* new BadRequestError('Retain dispositions cannot be erased')

            if (row.state !== 'export_evaluated' && row.state !== 'blocked_by_hold')
              return yield* new BadRequestError('Lifecycle export must be evaluated before erasure')

            const [hold] = yield* tx
              .select()
              .from(lifecycleHolds)
              .where(and(eq(lifecycleHolds.caseId, row.id), eq(lifecycleHolds.status, 'active')))
              .limit(1)

            const [existingForCase] = yield* tx
              .select()
              .from(lifecycleErasures)
              .where(eq(lifecycleErasures.caseId, row.id))
              .limit(1)

            const blocked = hold !== undefined

            if (blocked && existingForCase)
              return yield* new ConflictError('Lifecycle erasure is already blocked by an active legal hold')

            if (!blocked && existingForCase !== undefined && existingForCase.status !== 'blocked_by_hold')
              return yield* new ConflictError('Lifecycle erasure has already been finalized')
            const target = erasureTarget(blocked, row.requestedDisposition)
            const nextVersion = row.resourceVersion + 1

            const [updated] = yield* tx
              .update(lifecycleCases)
              .set({ state: target, resourceVersion: nextVersion, updatedAt: now })
              .where(and(eq(lifecycleCases.id, row.id), eq(lifecycleCases.resourceVersion, row.resourceVersion)))
              .returning()

            if (!updated) return yield* new ConflictError('Lifecycle resource version changed while applying erasure')

            const transitionDigestValue = canonicalSha256({
              caseId: row.id,
              target,
              requestDigest
            })

            let eventId: string

            if (target !== row.state) {
              const event = yield* appendLifecycleTransition(tx, {
                caseId: row.id,
                fromState: row.state,
                toState: target,
                resourceVersionBefore: row.resourceVersion,
                resourceVersionAfter: nextVersion,
                requestDigest: transitionDigestValue,
                idempotencyKey: input.idempotencyKey,
                reasonClass: input.reasonClass,
                actor: lifecycleActor(actor),
                metadata: { workspaceId: row.workspaceId, holdId: hold?.id ?? null },
                now
              })

              eventId = event.eventId
            } else {
              eventId = yield* appendSideEffect(tx, {
                caseId: row.id,
                workspaceId: row.workspaceId,
                kind: 'lifecycle.erasure_blocked',
                effectKey: `lifecycle:${row.id}:erase:${transitionDigestValue}`,
                payload: { resourceVersion: nextVersion, holdId: hold?.id ?? null },
                actor: lifecycleActor(actor),
                now
              })
            }

            const erasureId = existingForCase?.id ?? createId()
            const tombstoneId = blocked ? null : (existingForCase?.tombstoneId ?? createId())
            const finalRedactionEpoch = Math.max(1, existingForCase?.finalRedactionEpoch ?? 1)

            if (tombstoneId !== null && existingForCase?.tombstoneId === null) {
              yield* tx.insert(lifecycleTombstones).values({
                id: tombstoneId,
                caseId: row.id,
                subjectKind: row.subjectKind,
                subjectId: row.subjectId,
                workspaceId: row.workspaceId,
                teamId: row.teamId,
                taskId: row.subjectKind === 'task' ? row.subjectId : null,
                priorSafeDigest: null,
                finalRedactionEpoch,
                disposition: row.requestedDisposition,
                erasureReasonClass: input.reasonClass,
                retentionPolicyDigest: input.retentionPolicyDigest,
                holdSummary: input.holdSummary,
                residueDisposition: row.residueUnknown ? 'unknown' : null,
                eventRef: eventId,
                createdAt: now
              })
            }

            let erasure: typeof lifecycleErasures.$inferSelect

            if (existingForCase) {
              const [updatedErasure] = yield* tx
                .update(lifecycleErasures)
                .set({
                  status: 'completed',
                  reasonClass: input.reasonClass,
                  policyDigest: input.retentionPolicyDigest,
                  holdSummary: input.holdSummary,
                  finalRedactionEpoch,
                  tombstoneId,
                  providerOwnedNonclaim: false,
                  actorType: actor.actorType,
                  actorId: actor.actorId,
                  delegatedByUserId: actor.actorType === 'delegated_agent' ? (actor.delegatedByUserId ?? null) : null,
                  eventId,
                  updatedAt: now
                })
                .where(eq(lifecycleErasures.id, existingForCase.id))
                .returning()

              if (!updatedErasure) return yield* Effect.die(new Error('Lifecycle erasure update did not return a row'))
              erasure = updatedErasure
            } else {
              const [insertedErasure] = yield* tx
                .insert(lifecycleErasures)
                .values({
                  id: erasureId,
                  caseId: row.id,
                  status: blocked ? 'blocked_by_hold' : 'completed',
                  reasonClass: input.reasonClass,
                  policyDigest: input.retentionPolicyDigest,
                  holdSummary: input.holdSummary,
                  finalRedactionEpoch,
                  tombstoneId,
                  providerOwnedNonclaim: false,
                  actorType: actor.actorType,
                  actorId: actor.actorId,
                  delegatedByUserId: actor.actorType === 'delegated_agent' ? (actor.delegatedByUserId ?? null) : null,
                  eventId,
                  idempotencyKey: input.idempotencyKey,
                  requestDigest,
                  createdAt: now,
                  updatedAt: now
                })
                .returning()

              if (!insertedErasure) return yield* Effect.die(new Error('Lifecycle erasure insert did not return a row'))
              erasure = insertedErasure
            }

            const [withReferences] = yield* tx
              .update(lifecycleCases)
              .set({ erasureId, tombstoneId, updatedAt: now })
              .where(eq(lifecycleCases.id, row.id))
              .returning()

            if (!withReferences)
              return yield* Effect.die(new Error('Lifecycle erasure reference update did not return a row'))
            const tombstone = tombstoneId === null ? undefined : tombstoneId

            return {
              case: withReferences,
              erasure,
              ...(tombstone === undefined ? undefined : { tombstone })
            }
          })
        )

        return {
          case: caseValue(result.case),
          erasure: erasureValue(result.erasure),
          ...(result.tombstone === undefined ? undefined : { tombstone: result.tombstone })
        }
      }).pipe(Effect.mapError(asError))

    const recordResidue = (actor: ActorContext, input: DataLifecycleResidueInput) =>
      Effect.gen(function* () {
        requireIdempotencyKey(input.idempotencyKey)

        if (input.resources.length === 0) return yield* new BadRequestError('Residue resources are required')

        for (const resource of input.resources) assertResidueResourceInput(resource)
        const initial = yield* findCase(input.caseId)
        yield* requireWorkspaceOwnerOrAdminForActor(workspaceAccess, actor, initial.workspaceId)
        const now = yield* currentDate

        const requestDigest = canonicalSha256({
          caseId: input.caseId,
          resources: input.resources
        })

        const result = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [alreadyRecorded] = yield* tx
              .select({ id: lifecycleResidue.id, requestDigest: lifecycleResidue.requestDigest })
              .from(lifecycleResidue)
              .where(
                and(
                  eq(lifecycleResidue.caseId, input.caseId),
                  eq(lifecycleResidue.requestIdempotencyKey, input.idempotencyKey)
                )
              )
              .limit(1)

            if (alreadyRecorded) {
              if (alreadyRecorded.requestDigest !== requestDigest)
                conflict('Lifecycle residue idempotency key was reused with different content')
              const [row] = yield* tx.select().from(lifecycleCases).where(eq(lifecycleCases.id, input.caseId)).limit(1)

              if (!row) return yield* new NotFoundError('Lifecycle case not found')

              return row
            }

            const [row] = yield* tx
              .select()
              .from(lifecycleCases)
              .where(eq(lifecycleCases.id, input.caseId))
              .for('update')
              .limit(1)

            if (!row) return yield* new NotFoundError('Lifecycle case not found')

            if (lifecycleSubjectIsTerminal(row.state))
              return yield* new BadRequestError('Residue cannot be recorded on a terminal lifecycle case')

            if (row.resourceVersion !== input.expectedResourceVersion)
              return yield* new ConflictError('Lifecycle resource version does not match If-Match')

            if (!isDataLifecycleSecurityContained(row.state))
              return yield* new BadRequestError('Residue can only be recorded after a case enters containment')

            const residueByKey = new Map<string, (typeof input.resources)[number]>()

            for (const resource of input.resources)
              residueByKey.set(`${resource.resourceKind}\0${resource.resourceRef}`, resource)

            const dedupedResources = [...residueByKey.values()]

            if (dedupedResources.length > 0)
              yield* tx
                .insert(lifecycleResidue)
                .values(
                  dedupedResources.map(resource => ({
                    id: createId(),
                    caseId: row.id,
                    resourceKind: resource.resourceKind,
                    resourceRef: resource.resourceRef,
                    disposition: resource.disposition,
                    retainedUntil: resource.retainedUntil === undefined ? null : toDate(resource.retainedUntil),
                    ownerRef: resource.ownerRef ?? null,
                    policyDigest: resource.policyDigest,
                    nextCheckAt: resource.nextCheckAt === undefined ? null : toDate(resource.nextCheckAt),
                    receiptDigest: resource.receiptDigest ?? null,
                    requestIdempotencyKey: input.idempotencyKey,
                    requestDigest,
                    createdAt: now
                  }))
                )
                .onConflictDoUpdate({
                  target: [lifecycleResidue.caseId, lifecycleResidue.resourceKind, lifecycleResidue.resourceRef],
                  set: {
                    disposition: sql`excluded.disposition`,
                    retainedUntil: sql`excluded.retained_until`,
                    ownerRef: sql`excluded.owner_ref`,
                    policyDigest: sql`excluded.policy_digest`,
                    nextCheckAt: sql`excluded.next_check_at`,
                    receiptDigest: sql`excluded.receipt_digest`,
                    requestIdempotencyKey: sql`excluded.request_idempotency_key`,
                    requestDigest: sql`excluded.request_digest`
                  }
                })

            const [unresolved] = yield* tx
              .select({ id: lifecycleResidue.id })
              .from(lifecycleResidue)
              .where(and(eq(lifecycleResidue.caseId, row.id), eq(lifecycleResidue.disposition, 'unknown')))
              .limit(1)

            const residueUnknown = unresolved !== undefined

            if (residueUnknown && !isDataLifecycleTransitionAllowed(row.state, 'residue_unknown'))
              return yield* new BadRequestError('Residue cannot transition from the current lifecycle state')
            const target = residueTarget(residueUnknown, row.state)

            if (target !== row.state && !isDataLifecycleTransitionAllowed(row.state, target))
              return yield* new BadRequestError('Residue cannot transition from the current lifecycle state')
            const nextVersion = row.resourceVersion + 1

            const [updated] = yield* tx
              .update(lifecycleCases)
              .set({
                state: target,
                residueUnknown,
                resourceVersion: nextVersion,
                updatedAt: now
              })
              .where(and(eq(lifecycleCases.id, row.id), eq(lifecycleCases.resourceVersion, row.resourceVersion)))
              .returning()

            if (!updated) return yield* new ConflictError('Lifecycle resource version changed while recording residue')
            const transitionDigestValue = canonicalSha256({ caseId: row.id, requestDigest, target })

            if (target !== row.state) {
              yield* appendLifecycleTransition(tx, {
                caseId: row.id,
                fromState: row.state,
                toState: target,
                resourceVersionBefore: row.resourceVersion,
                resourceVersionAfter: nextVersion,
                requestDigest: transitionDigestValue,
                idempotencyKey: input.idempotencyKey,
                reasonClass: 'residue_reconciled',
                actor: lifecycleActor(actor),
                metadata: { workspaceId: row.workspaceId, residueUnknown },
                now
              })
            } else {
              yield* appendSideEffect(tx, {
                caseId: row.id,
                workspaceId: row.workspaceId,
                kind: 'lifecycle.residue_reconciled',
                effectKey: `lifecycle:${row.id}:residue:${transitionDigestValue}`,
                payload: { resourceCount: input.resources.length, residueUnknown, resourceVersion: nextVersion },
                actor: lifecycleActor(actor),
                now
              })
            }

            return updated
          })
        )

        return caseValue(result)
      }).pipe(Effect.mapError(asError))

    return DataLifecycleService.of({
      request,
      get,
      getTombstone,
      list,
      transition,
      assertExecutionAllowed,
      openHold,
      releaseHold,
      createExport,
      erase,
      recordResidue
    })
  })
)
