import { toDate } from '@kitman/core/time'
import type { JsonValue } from '@kitman/core/runtime-type'
import {
  assertExternalEffectProof,
  canonicalSha256,
  createId,
  effectKeyDigest,
  ExternalEffectInvariantError,
  getProcessTelemetry,
  findForbiddenLoopPayloadPath,
  lookupIdentityDigest,
  providerIdempotencyKey,
  providerTargetDigest,
  requestDigest,
  transitionEffectIntent,
  transitionExternalEffect,
  type EffectIntent,
  type EffectIntentKind,
  type EffectObservation,
  type EffectReservation,
  type EffectReservationFence,
  type ExternalEffect,
  type ExternalEffectLookupIdentity,
  type ExternalEffectProof,
  type ExternalEffectProviderTargetIdentity,
  type RequestDigestInput
} from '@kitman/core'
import {
  effectIntents,
  effectObservations,
  effectReservations,
  externalEffects,
  lifecycleCases,
  stepAttempts,
  runs
} from '@kitman/db'
import { and, eq, or, sql, type SQL } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb, type KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError, toApplicationError } from './errors'

const outboxTelemetry = getProcessTelemetry('kitman-workflow')

type EffectPayload = { readonly [key: string]: JsonValue }

export interface ExternalEffectPreparationInput {
  readonly id?: string
  readonly workspaceId: string
  readonly teamId?: string | null
  readonly rootRunId: string
  readonly runId: string
  readonly workUnitId: string
  readonly stepKey?: string | null
  readonly participantKey?: string | null
  readonly workUnitKind: string
  readonly effectSlot: string
  readonly operationFamily: string
  readonly snapshotDigest: string
  readonly authorityDigest: string
  readonly budgetDigest: string
  readonly request: RequestDigestInput
  readonly lookupIdentity: ExternalEffectLookupIdentity
  readonly providerIdempotencyKey?: string
  readonly providerIdempotencyScope?: string
  readonly providerIdempotencyRetentionSeconds?: number
  readonly availableAt: string
  readonly executeBy: string
  readonly reconcileBy: string
  readonly manualBy: string
  readonly traceparent?: string
}

export interface EffectIntentPreparationInput {
  readonly id?: string
  readonly workspaceId: string
  readonly teamId?: string | null
  readonly kind: EffectIntentKind
  readonly intentKey: string
  readonly externalEffectId?: string | null
  readonly snapshotDigest?: string | null
  readonly targetRef: EffectPayload
  readonly payload?: EffectPayload
  readonly availableAt: string
  readonly executeBy: string
  readonly reconcileBy: string
  readonly traceparent?: string
}

interface ReserveEffectInput {
  readonly effectId: string
  readonly ownerKind: EffectReservation['ownerKind']
  readonly ownerId: string
  readonly ownerReplicaId?: string
  readonly leaseId?: string
  readonly now: string
  readonly leaseDurationSeconds: number
}

interface ReserveIntentInput {
  readonly intentId: string
  readonly ownerKind: EffectReservation['ownerKind']
  readonly ownerId: string
  readonly ownerReplicaId?: string
  readonly leaseId?: string
  readonly now: string
  readonly leaseDurationSeconds: number
}

interface EffectFenceInput {
  readonly effectId: string
  readonly fence: EffectReservationFence
  readonly now: string
}

interface EffectProofInput extends EffectFenceInput {
  readonly proof: ExternalEffectProof
  readonly safeData?: EffectPayload
}

interface MarkUnknownInput extends EffectFenceInput {
  readonly reasonCode: string
  readonly safeData?: EffectPayload
}

interface BeginReconciliationInput {
  readonly effectId: string
  readonly ownerId: string
  readonly ownerReplicaId?: string
  readonly leaseId?: string
  readonly now: string
  readonly leaseDurationSeconds: number
}

interface ReclaimExpiredInput {
  readonly effectId: string
  readonly now: string
}

interface ReclaimExpiredIntentInput {
  readonly intentId: string
  readonly now: string
}

interface ManualDispositionInput {
  readonly effectId: string
  readonly reasonCode: string
  readonly now: string
  readonly fence?: EffectReservationFence
  readonly safeData?: EffectPayload
}

interface ReclaimExpiredResult {
  readonly effect: ExternalEffect
  readonly reconciliationIntent?: EffectIntent
}

export interface ExternalEffectLedgerValue {
  readonly prepareEffect: (input: ExternalEffectPreparationInput) => Effect.Effect<ExternalEffect, Error>
  readonly prepareIntent: (input: EffectIntentPreparationInput) => Effect.Effect<EffectIntent, Error>
  readonly getEffect: (effectId: string) => Effect.Effect<ExternalEffect, Error>
  readonly getIntent: (intentId: string) => Effect.Effect<EffectIntent, Error>
  readonly reserveEffect: (input: ReserveEffectInput) => Effect.Effect<EffectReservation, Error>
  readonly reserveIntent: (input: ReserveIntentInput) => Effect.Effect<EffectReservation, Error>
  readonly beginEffectExecution: (input: EffectFenceInput) => Effect.Effect<ExternalEffect, Error>
  readonly beginIntentExecution: (input: {
    readonly intentId: string
    readonly fence: EffectReservationFence
    readonly now: string
  }) => Effect.Effect<EffectIntent, Error>
  readonly recordEffectApplied: (input: EffectProofInput) => Effect.Effect<ExternalEffect, Error>
  readonly recordEffectAbsent: (input: EffectProofInput) => Effect.Effect<ExternalEffect, Error>
  readonly markEffectUnknown: (input: MarkUnknownInput) => Effect.Effect<ExternalEffect, Error>
  readonly beginEffectReconciliation: (input: BeginReconciliationInput) => Effect.Effect<EffectReservation, Error>
  readonly recordEffectLookup: (input: EffectProofInput) => Effect.Effect<ExternalEffect, Error>
  readonly prepareRetry: (input: {
    readonly effectId: string
    readonly now: string
  }) => Effect.Effect<ExternalEffect, Error>
  readonly manualDisposition: (input: ManualDispositionInput) => Effect.Effect<ExternalEffect, Error>
  readonly settleIntentApplied: (input: {
    readonly intentId: string
    readonly fence: EffectReservationFence
    readonly now: string
  }) => Effect.Effect<EffectIntent, Error>
  readonly markIntentRetryable: (input: {
    readonly intentId: string
    readonly fence: EffectReservationFence
    readonly now: string
    readonly reasonCode?: string
  }) => Effect.Effect<EffectIntent, Error>
  readonly markIntentUnknown: (input: {
    readonly intentId: string
    readonly fence: EffectReservationFence
    readonly now: string
    readonly reasonCode: string
  }) => Effect.Effect<EffectIntent, Error>
  readonly blockIntent: (input: {
    readonly intentId: string
    readonly now: string
    readonly reasonCode: string
  }) => Effect.Effect<EffectIntent, Error>
  readonly reclaimExpired: (input: ReclaimExpiredInput) => Effect.Effect<ReclaimExpiredResult, Error>
  readonly reclaimExpiredIntent: (input: ReclaimExpiredIntentInput) => Effect.Effect<EffectIntent, Error>
}

export class ExternalEffectLedger extends Context.Service<ExternalEffectLedger, ExternalEffectLedgerValue>()(
  'ExternalEffectLedger'
) {}

function asDate(value: string) {
  const date = toDate(value)

  if (Number.isNaN(date.getTime())) throw new ApplicationError('invalid_timestamp', `Invalid timestamp: ${value}`)

  return date
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null

  return value instanceof Date ? value.toISOString() : value
}

function requiredIso(value: Date | string | null | undefined, field: string): string {
  const normalized = iso(value)

  if (normalized === null)
    throw new ApplicationError('invalid_database_row', `Missing ${field} on ExternalEffect record`)

  return normalized
}

function safeData(value: EffectPayload | undefined): EffectPayload {
  return value ?? {}
}

function safeDataEffect(value: EffectPayload | undefined): Effect.Effect<EffectPayload, Error> {
  const data = safeData(value)
  const forbiddenPath = findForbiddenLoopPayloadPath(data, 'effect')

  return forbiddenPath === undefined
    ? Effect.succeed(data)
    : Effect.fail(
        new ApplicationError(
          'unsafe_external_effect_data',
          `ExternalEffect data contains forbidden content at ${forbiddenPath}`
        )
      )
}

function validateLeaseDuration(seconds: number) {
  if (!Number.isInteger(seconds) || seconds <= 0 || seconds > 3600)
    throw new ApplicationError(
      'invalid_effect_reservation',
      'Effect reservation duration must be between 1 and 3600 seconds'
    )
}

function providerProofKind(kind: ExternalEffectProof['kind']): EffectObservation['kind'] {
  if (kind === 'provider_lookup') return 'provider_lookup'

  return kind
}

function effectFromRow(row: typeof externalEffects.$inferSelect): ExternalEffect {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    teamId: row.teamId,
    rootRunId: row.rootRunId,
    runId: row.runId,
    workUnitId: row.workUnitId,
    stepKey: row.stepKey,
    participantKey: row.participantKey,
    workUnitKind: row.workUnitKind,
    effectSlot: row.effectSlot,
    operationFamily: row.operationFamily,
    snapshotDigest: row.snapshotDigest,
    authorityDigest: row.authorityDigest,
    budgetDigest: row.budgetDigest,
    effectKeyDigest: row.effectKeyDigest,
    requestDigest: row.requestDigest,
    providerTargetIdentity: row.providerTargetJson,
    providerTargetDigest: row.providerTargetDigest,
    lookupMode: row.lookupMode,
    lookupIdentity: row.lookupIdentityJson,
    lookupIdentityDigest: row.lookupIdentityDigest,
    providerIdempotencyKey: row.providerIdempotencyKey,
    providerIdempotencyScope: row.providerIdempotencyScope,
    providerIdempotencyRetentionSeconds: row.providerIdempotencyRetentionSeconds,
    state: row.state,
    resourceVersion: row.resourceVersion,
    lastReasonCode: row.lastReasonCode,
    currentReservationId: row.currentReservationId,
    attemptCount: row.attemptCount,
    reconciliationCount: row.reconciliationCount,
    availableAt: requiredIso(row.availableAt, 'availableAt'),
    executeBy: requiredIso(row.executeBy, 'executeBy'),
    reservationExpiresAt: iso(row.reservationExpiresAt),
    reconcileBy: requiredIso(row.reconcileBy, 'reconcileBy'),
    manualBy: requiredIso(row.manualBy, 'manualBy'),
    outcome: row.outcomeJson
  }
}

function intentFromRow(row: typeof effectIntents.$inferSelect): EffectIntent {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    teamId: row.teamId,
    kind: row.kind,
    intentKey: row.intentKey,
    payloadDigest: row.payloadDigest,
    externalEffectId: row.externalEffectId,
    snapshotDigest: row.snapshotDigest,
    targetRef: row.targetRefJson,
    availableAt: requiredIso(row.availableAt, 'availableAt'),
    executeBy: requiredIso(row.executeBy, 'executeBy'),
    reconcileBy: requiredIso(row.reconcileBy, 'reconcileBy'),
    publicationStatus: row.publicationStatus,
    resourceVersion: row.resourceVersion,
    attemptCount: row.attemptCount,
    currentReservationId: row.currentReservationId,
    lastReasonCode: row.lastReasonCode
  }
}

function reservationFromRow(row: typeof effectReservations.$inferSelect): EffectReservation {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    externalEffectId: row.externalEffectId,
    effectIntentId: row.effectIntentId,
    attempt: row.attempt,
    ownerKind: row.ownerKind,
    ownerId: row.ownerId,
    ownerReplicaId: row.ownerReplicaId,
    leaseId: row.leaseId,
    fencingToken: row.fencingToken,
    expectedResourceVersion: row.expectedResourceVersion,
    reservedAt: requiredIso(row.reservedAt, 'reservedAt'),
    expiresAt: requiredIso(row.expiresAt, 'expiresAt'),
    releasedAt: iso(row.releasedAt),
    phase: row.phase,
    reasonCode: row.reasonCode
  }
}

type KitmanDbTransaction = Parameters<KitmanDbValue['transaction']>[0] extends (
  tx: infer Transaction
) => Effect.Effect<unknown, unknown, unknown>
  ? Transaction
  : never

function effectObservationValues(input: {
  readonly id?: string
  readonly workspaceId: string
  readonly externalEffectId?: string | null
  readonly effectIntentId?: string | null
  readonly reservationId?: string | null
  readonly kind: EffectObservation['kind']
  readonly target?: ExternalEffectProviderTargetIdentity
  readonly adapterVersion?: string | null
  readonly observedAt: Date
  readonly proof?: ExternalEffectProof
  readonly safeData?: EffectPayload
  readonly reasonCode?: string
}) {
  const data = safeData(input.safeData)

  return {
    id: input.id ?? createId(),
    workspaceId: input.workspaceId,
    externalEffectId: input.externalEffectId ?? null,
    effectIntentId: input.effectIntentId ?? null,
    reservationId: input.reservationId ?? null,
    kind: input.kind,
    providerPath: input.target?.providerPath ?? null,
    accountScopeDigest: input.target?.accountScopeDigest ?? null,
    adapterVersion: input.adapterVersion ?? null,
    observedAt: input.observedAt,
    providerTimestamp: null,
    classification: input.proof?.classification ?? (input.reasonCode === 'NOT_STARTED' ? 'not_started' : null),
    requestDigest: input.proof?.requestDigest ?? null,
    responseDigest: input.proof?.responseDigest ?? null,
    lookupIdentityDigest: input.proof?.lookupIdentityDigest ?? null,
    evidenceGrade: input.proof?.evidenceGrade ?? 'none',
    safeDataJson: {
      ...data,
      ...(input.reasonCode === undefined ? undefined : { reasonCode: input.reasonCode })
    },
    createdAt: input.observedAt
  }
}

function optionalSafeData(value: EffectPayload | undefined) {
  return value === undefined ? {} : { safeData: value }
}

function effectReservationConflict() {
  return new ApplicationError('EFFECT_RESERVATION_ALREADY_HELD', 'An active effect reservation already exists')
}

function rowNotFound(message: string): never {
  throw new ApplicationNotFoundError(message)
}

function requiredCondition(condition: SQL | undefined, label: string): SQL {
  if (condition === undefined) throw new ApplicationError('invalid_query', `Missing SQL condition: ${label}`)

  return condition
}

function activeReservation(row: typeof effectReservations.$inferSelect | undefined, now: Date) {
  if (row === undefined) return false

  return (
    (row.phase === 'claimed' || row.phase === 'executing' || row.phase === 'reconciling') &&
    asDate(requiredIso(row.expiresAt, 'reservation expiresAt')).getTime() > now.getTime()
  )
}

function assertFence(
  effect: ExternalEffect,
  reservation: EffectReservation,
  fence: EffectReservationFence,
  target: 'effect' | 'intent'
) {
  if (
    (target === 'effect' && reservation.externalEffectId !== effect.id) ||
    (target === 'intent' && reservation.effectIntentId !== effect.id) ||
    reservation.id !== fence.reservationId ||
    reservation.ownerId !== fence.ownerId ||
    reservation.ownerReplicaId !== (fence.ownerReplicaId ?? null) ||
    reservation.attempt !== fence.attempt ||
    reservation.fencingToken !== fence.fencingToken ||
    reservation.expectedResourceVersion !== fence.expectedResourceVersion ||
    effect.resourceVersion !== fence.expectedResourceVersion
  )
    throw new ApplicationError(
      'EFFECT_RESERVATION_FENCE_MISMATCH',
      'The supplied reservation tuple is stale or incomplete'
    )
}

function assertReservationLive(reservation: EffectReservation, now: Date) {
  if (asDate(reservation.expiresAt).getTime() <= now.getTime())
    throw new ApplicationError('EFFECT_RESERVATION_FENCE_MISMATCH', 'The effect reservation has expired')
}

function transitionError<ErrorType>(error: ErrorType): ApplicationError {
  if (error instanceof ExternalEffectInvariantError) {
    outboxTelemetry.counter('transition_durability_bad_total', { reason_code: 'transition_missing_outbox' })
    outboxTelemetry.log('outbox.transition.rejected', { outcome: 'error' })

    return new ApplicationError(error.code, error.message)
  }

  if (error instanceof Error) return toApplicationError('EXTERNAL_EFFECT_TRANSITION_FAILED')(error)
  outboxTelemetry.counter('transition_durability_bad_total', { reason_code: 'durability_unavailable' })
  outboxTelemetry.log('outbox.transition.rejected', { outcome: 'error' })

  return new ApplicationError('EXTERNAL_EFFECT_TRANSITION_FAILED', 'ExternalEffect transition failed')
}

function reclaimedEffectDisposition(
  beforeExecution: boolean,
  beyondReconciliation: boolean,
  lookupMode: ExternalEffect['lookupMode']
) {
  if (beforeExecution && !beyondReconciliation) {
    return { nextState: 'prepared' as const, reasonCode: 'RESERVATION_RECLAIMED' }
  }

  if (lookupMode === 'none') {
    return { nextState: 'manual' as const, reasonCode: 'RECONCILIATION_UNAVAILABLE' }
  }

  if (beyondReconciliation) {
    return { nextState: 'manual' as const, reasonCode: 'RECONCILIATION_DEADLINE_EXPIRED' }
  }

  return { nextState: 'unknown' as const, reasonCode: 'RESERVATION_EXPIRED_UNKNOWN' }
}

function reclaimedIntentStatus(phase: EffectReservation['phase'], beforeExecutionDeadline: boolean) {
  if (phase !== 'claimed') return 'unknown' as const

  return beforeExecutionDeadline ? ('pending' as const) : ('blocked' as const)
}

export const ExternalEffectLedgerLive = Layer.effect(
  ExternalEffectLedger,
  Effect.gen(function* () {
    const db = yield* KitmanDb

    const assertLifecycleScopeOpen = (
      tx: KitmanDbTransaction,
      workspaceId: string,
      teamId: string | null | undefined,
      execution?: {
        readonly workUnitId?: string
        readonly rootRunId?: string
        readonly runId?: string
      }
    ) =>
      Effect.gen(function* () {
        const subjectFilters = [eq(lifecycleCases.subjectKind, 'workspace')]

        if (teamId !== undefined && teamId !== null)
          subjectFilters.push(
            requiredCondition(
              and(eq(lifecycleCases.subjectKind, 'team'), eq(lifecycleCases.subjectId, teamId)),
              'team lifecycle subject'
            )
          )

        if (execution?.workUnitId !== undefined)
          subjectFilters.push(
            requiredCondition(
              and(
                eq(lifecycleCases.subjectKind, 'task'),
                sql`${lifecycleCases.subjectId} IN (SELECT ${stepAttempts.taskId} FROM ${stepAttempts} WHERE ${stepAttempts.id} = ${execution.workUnitId})`
              ),
              'work-unit lifecycle subject'
            )
          )

        for (const runId of [execution?.rootRunId, execution?.runId]) {
          if (runId === undefined) continue
          subjectFilters.push(
            requiredCondition(
              and(
                eq(lifecycleCases.subjectKind, 'task'),
                sql`${lifecycleCases.subjectId} IN (SELECT ${runs.taskId} FROM ${runs} WHERE ${runs.id} = ${runId})`
              ),
              'run lifecycle subject'
            )
          )
        }

        const filters = [
          eq(lifecycleCases.workspaceId, workspaceId),
          sql`${lifecycleCases.state} IN ('draining', 'export_evaluated', 'blocked_by_hold', 'residue_unknown', 'erased', 'tombstoned')`,
          requiredCondition(or(...subjectFilters), 'lifecycle subject alternatives')
        ]

        const rows = yield* tx
          .select({ id: lifecycleCases.id })
          .from(lifecycleCases)
          .where(and(...filters))
          .for('update')

        if (rows.length > 0)
          return yield* new ApplicationError(
            'lifecycle_offboarding_contained',
            `External execution is fenced by lifecycle case ${rows[0]?.id ?? 'unknown'}`
          )
      })

    const assertIntentLifecycleScopeOpen = (
      tx: KitmanDbTransaction,
      workspaceId: string,
      teamId: string | null | undefined,
      externalEffectId: string | null | undefined
    ) =>
      Effect.gen(function* () {
        if (externalEffectId === null || externalEffectId === undefined)
          return yield* assertLifecycleScopeOpen(tx, workspaceId, teamId)

        const [effect] = yield* tx
          .select({
            workspaceId: externalEffects.workspaceId,
            teamId: externalEffects.teamId,
            workUnitId: externalEffects.workUnitId,
            rootRunId: externalEffects.rootRunId,
            runId: externalEffects.runId
          })
          .from(externalEffects)
          .where(eq(externalEffects.id, externalEffectId))
          .limit(1)

        if (effect === undefined) return yield* new ApplicationNotFoundError('ExternalEffect not found')
        yield* assertLifecycleScopeOpen(tx, effect.workspaceId, effect.teamId, effect)
      })

    const getEffectRow = (effectId: string) =>
      Effect.gen(function* () {
        const [row] = yield* db.select().from(externalEffects).where(eq(externalEffects.id, effectId)).limit(1)

        if (row === undefined) return rowNotFound('ExternalEffect not found')

        return row
      })

    const getIntentRow = (intentId: string) =>
      Effect.gen(function* () {
        const [row] = yield* db.select().from(effectIntents).where(eq(effectIntents.id, intentId)).limit(1)

        if (row === undefined) return rowNotFound('EffectIntent not found')

        return row
      })

    const getCurrentEffectReservation = (tx: KitmanDbTransaction, effect: typeof externalEffects.$inferSelect) =>
      Effect.gen(function* () {
        if (effect.currentReservationId === null) return

        const [row] = yield* tx
          .select()
          .from(effectReservations)
          .where(
            and(
              eq(effectReservations.id, effect.currentReservationId),
              eq(effectReservations.externalEffectId, effect.id)
            )
          )
          .for('update')
          .limit(1)

        return row
      })

    const getCurrentIntentReservation = (tx: KitmanDbTransaction, intent: typeof effectIntents.$inferSelect) =>
      Effect.gen(function* () {
        if (intent.currentReservationId === null) return

        const [row] = yield* tx
          .select()
          .from(effectReservations)
          .where(
            and(
              eq(effectReservations.id, intent.currentReservationId),
              eq(effectReservations.effectIntentId, intent.id)
            )
          )
          .for('update')
          .limit(1)

        return row
      })

    const prepareEffect = (input: ExternalEffectPreparationInput): Effect.Effect<ExternalEffect, Error> =>
      Effect.gen(function* () {
        const span = outboxTelemetry.startSpan('outbox.effect.prepare', {
          ...(input.traceparent === undefined ? undefined : { parent: input.traceparent }),
          attributes: { operation: 'outbox.effect.prepare', transport: 'internal' }
        })

        yield* safeDataEffect(input.request.normalizedRequest)

        if (input.request.semanticIdempotencyMode !== input.lookupIdentity.lookupMode)
          return yield* new ApplicationError(
            'EXTERNAL_EFFECT_LOOKUP_UNSUPPORTED',
            'Request and lookup idempotency modes differ'
          )

        if (
          (input.lookupIdentity.lookupMode === 'provider_resource' &&
            input.lookupIdentity.providerTargetIdentity.providerResourceId === undefined) ||
          (input.lookupIdentity.lookupMode === 'provider_idempotency_key' &&
            input.lookupIdentity.providerIdempotencyKey === undefined) ||
          (input.lookupIdentity.lookupMode === 'provider_query_fingerprint' &&
            input.lookupIdentity.queryFingerprint === undefined)
        )
          return yield* new ApplicationError(
            'EXTERNAL_EFFECT_LOOKUP_UNSUPPORTED',
            'Lookup identity is incomplete for its declared mode'
          )
        const targetDigest = providerTargetDigest(input.request.providerTargetIdentity)
        const lookupTargetDigest = providerTargetDigest(input.lookupIdentity.providerTargetIdentity)

        if (targetDigest !== lookupTargetDigest)
          return yield* new ApplicationError(
            'EXTERNAL_EFFECT_TARGET_CONFLICT',
            'Request and lookup target identities differ'
          )

        const effectKey = effectKeyDigest({
          contract: 'external-effect-reconciliation.v1',
          workspaceId: input.workspaceId,
          rootRunId: input.rootRunId,
          runId: input.runId,
          snapshotDigest: input.snapshotDigest,
          workUnitKind: input.workUnitKind,
          ...(input.stepKey === undefined || input.stepKey === null ? undefined : { stepKey: input.stepKey }),
          ...(input.participantKey === undefined || input.participantKey === null
            ? undefined
            : { participantKey: input.participantKey }),
          effectSlot: input.effectSlot,
          operationFamily: input.operationFamily
        })

        const requestDigestValue = requestDigest(input.request)
        const lookupDigest = lookupIdentityDigest(input.lookupIdentity)

        const derivedIdempotencyKey =
          input.lookupIdentity.lookupMode === 'none'
            ? null
            : providerIdempotencyKey(
                input.request.providerPath,
                input.request.providerTargetIdentity.accountScopeDigest,
                effectKey
              )

        if (input.providerIdempotencyKey !== undefined && input.providerIdempotencyKey !== derivedIdempotencyKey)
          return yield* new ApplicationError(
            'EXTERNAL_EFFECT_REQUEST_CONFLICT',
            'Provider idempotency key is not stable for this effect key'
          )
        const idempotencyKey = derivedIdempotencyKey
        const availableAt = asDate(input.availableAt)
        const executeBy = asDate(input.executeBy)
        const reconcileBy = asDate(input.reconcileBy)
        const manualBy = asDate(input.manualBy)

        if (
          executeBy.getTime() < availableAt.getTime() ||
          reconcileBy.getTime() < executeBy.getTime() ||
          manualBy.getTime() < reconcileBy.getTime()
        )
          return yield* new ApplicationError('EXTERNAL_EFFECT_DEADLINE_INVALID', 'Effect deadlines are not ordered')

        const row = yield* db.transaction(tx =>
          Effect.gen(function* () {
            yield* assertLifecycleScopeOpen(tx, input.workspaceId, input.teamId, {
              workUnitId: input.workUnitId,
              rootRunId: input.rootRunId,
              runId: input.runId
            })

            const [existing] = yield* tx
              .select()
              .from(externalEffects)
              .where(
                and(eq(externalEffects.workspaceId, input.workspaceId), eq(externalEffects.effectKeyDigest, effectKey))
              )
              .for('update')
              .limit(1)

            if (existing !== undefined) {
              if (
                existing.requestDigest !== requestDigestValue ||
                existing.providerTargetDigest !== targetDigest ||
                existing.lookupIdentityDigest !== lookupDigest
              )
                return yield* new ApplicationError(
                  'EXTERNAL_EFFECT_REQUEST_CONFLICT',
                  'Effect key was reused with different immutable identities'
                )

              return existing
            }

            const createdAt = availableAt

            const [inserted] = yield* tx
              .insert(externalEffects)
              .values({
                id: input.id ?? createId(),
                workspaceId: input.workspaceId,
                teamId: input.teamId ?? null,
                rootRunId: input.rootRunId,
                runId: input.runId,
                workUnitId: input.workUnitId,
                stepKey: input.stepKey ?? null,
                participantKey: input.participantKey ?? null,
                workUnitKind: input.workUnitKind,
                effectSlot: input.effectSlot,
                operationFamily: input.operationFamily,
                snapshotDigest: input.snapshotDigest,
                authorityDigest: input.authorityDigest,
                budgetDigest: input.budgetDigest,
                effectKeyDigest: effectKey,
                requestDigest: requestDigestValue,
                providerTargetJson: input.request.providerTargetIdentity,
                providerTargetDigest: targetDigest,
                lookupMode: input.lookupIdentity.lookupMode,
                lookupIdentityJson: input.lookupIdentity,
                lookupIdentityDigest: lookupDigest,
                providerIdempotencyKey: idempotencyKey,
                providerIdempotencyScope: input.providerIdempotencyScope ?? null,
                providerIdempotencyRetentionSeconds: input.providerIdempotencyRetentionSeconds ?? null,
                state: 'prepared',
                resourceVersion: 1,
                lastReasonCode: null,
                currentReservationId: null,
                attemptCount: 0,
                reconciliationCount: 0,
                availableAt,
                executeBy,
                reservationExpiresAt: null,
                reconcileBy,
                manualBy,
                outcomeJson: null,
                createdAt,
                updatedAt: createdAt
              })
              .onConflictDoNothing({ target: [externalEffects.workspaceId, externalEffects.effectKeyDigest] })
              .returning()

            if (inserted !== undefined) return inserted

            const [raced] = yield* tx
              .select()
              .from(externalEffects)
              .where(
                and(eq(externalEffects.workspaceId, input.workspaceId), eq(externalEffects.effectKeyDigest, effectKey))
              )
              .for('update')
              .limit(1)

            if (raced === undefined)
              return yield* new ApplicationError(
                'EXTERNAL_EFFECT_PERSIST_FAILED',
                'ExternalEffect insert returned no row'
              )

            if (
              raced.requestDigest !== requestDigestValue ||
              raced.providerTargetDigest !== targetDigest ||
              raced.lookupIdentityDigest !== lookupDigest
            )
              return yield* new ApplicationError(
                'EXTERNAL_EFFECT_REQUEST_CONFLICT',
                'Effect key was reused with different immutable identities'
              )

            return raced
          })
        )

        const result = effectFromRow(row)
        span.end('ok')
        outboxTelemetry.log('outbox.effect.prepared', { outcome: 'ok' }, span)

        return result
      }).pipe(Effect.mapError(transitionError))

    const prepareIntent = (input: EffectIntentPreparationInput): Effect.Effect<EffectIntent, Error> =>
      Effect.gen(function* () {
        const payload = {
          ...input.payload,
          ...(input.traceparent === undefined ? undefined : { traceparent: input.traceparent })
        }

        yield* safeDataEffect(input.targetRef)
        yield* safeDataEffect(payload)

        const payloadDigest = canonicalSha256({
          contract: 'external-effect-reconciliation.v1',
          kind: input.kind,
          intentKey: input.intentKey,
          targetRef: input.targetRef,
          payload,
          snapshotDigest: input.snapshotDigest ?? null
        })

        const availableAt = asDate(input.availableAt)
        const executeBy = asDate(input.executeBy)
        const reconcileBy = asDate(input.reconcileBy)

        if (executeBy.getTime() < availableAt.getTime() || reconcileBy.getTime() < executeBy.getTime())
          return yield* new ApplicationError('EFFECT_INTENT_DEADLINE_INVALID', 'Intent deadlines are not ordered')

        const row = yield* db.transaction(tx =>
          Effect.gen(function* () {
            yield* assertIntentLifecycleScopeOpen(tx, input.workspaceId, input.teamId, input.externalEffectId)

            const [existing] = yield* tx
              .select()
              .from(effectIntents)
              .where(
                and(
                  eq(effectIntents.workspaceId, input.workspaceId),
                  eq(effectIntents.kind, input.kind),
                  eq(effectIntents.intentKey, input.intentKey)
                )
              )
              .for('update')
              .limit(1)

            if (existing !== undefined) {
              if (
                existing.payloadDigest !== payloadDigest ||
                existing.externalEffectId !== (input.externalEffectId ?? null)
              )
                return yield* new ApplicationError(
                  'EFFECT_INTENT_PAYLOAD_CONFLICT',
                  'Intent key was reused with a different payload'
                )

              return existing
            }

            const createdAt = availableAt

            const [inserted] = yield* tx
              .insert(effectIntents)
              .values({
                id: input.id ?? createId(),
                workspaceId: input.workspaceId,
                teamId: input.teamId ?? null,
                kind: input.kind,
                intentKey: input.intentKey,
                payloadDigest,
                externalEffectId: input.externalEffectId ?? null,
                snapshotDigest: input.snapshotDigest ?? null,
                targetRefJson: input.targetRef,
                payloadJson: payload,
                availableAt,
                executeBy,
                reconcileBy,
                publicationStatus: 'pending',
                resourceVersion: 1,
                attemptCount: 0,
                currentReservationId: null,
                lastReasonCode: null,
                createdAt,
                updatedAt: createdAt
              })
              .onConflictDoNothing({ target: [effectIntents.workspaceId, effectIntents.kind, effectIntents.intentKey] })
              .returning()

            if (inserted !== undefined) return inserted

            const [raced] = yield* tx
              .select()
              .from(effectIntents)
              .where(
                and(
                  eq(effectIntents.workspaceId, input.workspaceId),
                  eq(effectIntents.kind, input.kind),
                  eq(effectIntents.intentKey, input.intentKey)
                )
              )
              .for('update')
              .limit(1)

            if (raced === undefined)
              return yield* new ApplicationError('EFFECT_INTENT_PERSIST_FAILED', 'EffectIntent insert returned no row')

            if (raced.payloadDigest !== payloadDigest || raced.externalEffectId !== (input.externalEffectId ?? null))
              return yield* new ApplicationError(
                'EFFECT_INTENT_PAYLOAD_CONFLICT',
                'Intent key was reused with a different payload'
              )

            return raced
          })
        )

        const result = intentFromRow(row)
        outboxTelemetry.log('outbox.intent.prepared', { operation: input.kind, outcome: 'ok' })

        return result
      }).pipe(Effect.mapError(transitionError))

    const getEffect = (effectId: string) =>
      getEffectRow(effectId).pipe(Effect.map(effectFromRow), Effect.mapError(transitionError))

    const getIntent = (intentId: string) =>
      getIntentRow(intentId).pipe(Effect.map(intentFromRow), Effect.mapError(transitionError))

    const reserveEffect = (input: ReserveEffectInput): Effect.Effect<EffectReservation, Error> =>
      Effect.gen(function* () {
        validateLeaseDuration(input.leaseDurationSeconds)
        const now = asDate(input.now)

        const result = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [scope] = yield* tx
              .select({
                workspaceId: externalEffects.workspaceId,
                teamId: externalEffects.teamId,
                workUnitId: externalEffects.workUnitId,
                rootRunId: externalEffects.rootRunId,
                runId: externalEffects.runId
              })
              .from(externalEffects)
              .where(eq(externalEffects.id, input.effectId))
              .limit(1)

            if (scope === undefined) return yield* new ApplicationNotFoundError('ExternalEffect not found')
            yield* assertLifecycleScopeOpen(tx, scope.workspaceId, scope.teamId, scope)

            const [row] = yield* tx
              .select()
              .from(externalEffects)
              .where(eq(externalEffects.id, input.effectId))
              .for('update')
              .limit(1)

            if (row === undefined) return yield* new ApplicationNotFoundError('ExternalEffect not found')

            if (row.state === 'unknown' || row.state === 'reconciling' || row.state === 'manual')
              return yield* new ApplicationError(
                'SAFE_RETRY_PROHIBITED',
                'Unknown or manual effects require reconciliation before a write'
              )

            if (row.state !== 'prepared')
              return yield* new ApplicationError(
                'EFFECT_EXECUTION_ALREADY_SETTLED',
                'Only prepared effects may be reserved for a write'
              )

            if (asDate(requiredIso(row.availableAt, 'availableAt')).getTime() > now.getTime())
              return yield* new ApplicationError('EXTERNAL_EFFECT_NOT_AVAILABLE', 'Effect is not available yet')

            if (asDate(requiredIso(row.executeBy, 'executeBy')).getTime() <= now.getTime())
              return yield* new ApplicationError(
                'EXTERNAL_EFFECT_DEADLINE_EXPIRED',
                'Effect execution deadline has passed'
              )
            const current = yield* getCurrentEffectReservation(tx, row)

            if (activeReservation(current, now)) return yield* effectReservationConflict()

            if (
              current !== undefined &&
              (current.phase === 'claimed' || current.phase === 'executing' || current.phase === 'reconciling')
            )
              return yield* new ApplicationError(
                'EFFECT_RESERVATION_EXPIRED',
                'Expired reservation must be reclaimed before another claim'
              )
            const nextResourceVersion = row.resourceVersion + 1
            const reservedAt = now
            const expiresAt = toDate(now.getTime() + input.leaseDurationSeconds * 1000)
            const reservationId = createId()

            const [reservation] = yield* tx
              .insert(effectReservations)
              .values({
                id: reservationId,
                workspaceId: row.workspaceId,
                externalEffectId: row.id,
                effectIntentId: null,
                attempt: row.attemptCount + 1,
                ownerKind: input.ownerKind,
                ownerId: input.ownerId,
                ownerReplicaId: input.ownerReplicaId ?? null,
                leaseId: input.leaseId ?? null,
                fencingToken: createId(),
                expectedResourceVersion: nextResourceVersion,
                reservedAt,
                expiresAt,
                releasedAt: null,
                phase: 'claimed',
                reasonCode: null,
                createdAt: reservedAt
              })
              .returning()

            if (reservation === undefined)
              return yield* new ApplicationError(
                'EFFECT_RESERVATION_PERSIST_FAILED',
                'Reservation insert returned no row'
              )
            yield* tx
              .update(externalEffects)
              .set({
                resourceVersion: nextResourceVersion,
                currentReservationId: reservation.id,
                reservationExpiresAt: expiresAt,
                attemptCount: row.attemptCount + 1,
                updatedAt: now
              })
              .where(eq(externalEffects.id, row.id))

            return reservation
          })
        )

        return reservationFromRow(result)
      }).pipe(Effect.mapError(transitionError))

    const reserveIntent = (input: ReserveIntentInput): Effect.Effect<EffectReservation, Error> =>
      Effect.gen(function* () {
        validateLeaseDuration(input.leaseDurationSeconds)
        const now = asDate(input.now)

        const result = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [scope] = yield* tx
              .select({
                workspaceId: effectIntents.workspaceId,
                teamId: effectIntents.teamId,
                externalEffectId: effectIntents.externalEffectId
              })
              .from(effectIntents)
              .where(eq(effectIntents.id, input.intentId))
              .limit(1)

            if (scope === undefined) return yield* new ApplicationNotFoundError('EffectIntent not found')
            yield* assertIntentLifecycleScopeOpen(tx, scope.workspaceId, scope.teamId, scope.externalEffectId)

            const [row] = yield* tx
              .select()
              .from(effectIntents)
              .where(eq(effectIntents.id, input.intentId))
              .for('update')
              .limit(1)

            if (row === undefined) return yield* new ApplicationNotFoundError('EffectIntent not found')

            if (row.publicationStatus === 'unknown')
              return yield* new ApplicationError(
                'SAFE_RETRY_PROHIBITED',
                'Unknown intents require target reconciliation'
              )

            if (row.publicationStatus !== 'pending' && row.publicationStatus !== 'retryable')
              return yield* new ApplicationError(
                'EFFECT_EXECUTION_ALREADY_SETTLED',
                'Only pending intents may be reserved'
              )

            if (asDate(requiredIso(row.availableAt, 'availableAt')).getTime() > now.getTime())
              return yield* new ApplicationError('EFFECT_INTENT_NOT_AVAILABLE', 'Intent is not available yet')

            if (asDate(requiredIso(row.executeBy, 'executeBy')).getTime() <= now.getTime())
              return yield* new ApplicationError(
                'EXTERNAL_EFFECT_DEADLINE_EXPIRED',
                'Intent execution deadline has passed'
              )
            const current = yield* getCurrentIntentReservation(tx, row)

            if (activeReservation(current, now)) return yield* effectReservationConflict()

            if (
              current !== undefined &&
              (current.phase === 'claimed' || current.phase === 'executing' || current.phase === 'reconciling')
            )
              return yield* new ApplicationError(
                'EFFECT_RESERVATION_EXPIRED',
                'Expired reservation must be reclaimed before another claim'
              )
            const nextResourceVersion = row.resourceVersion + 1
            const reservedAt = now
            const expiresAt = toDate(now.getTime() + input.leaseDurationSeconds * 1000)

            const [reservation] = yield* tx
              .insert(effectReservations)
              .values({
                id: createId(),
                workspaceId: row.workspaceId,
                externalEffectId: null,
                effectIntentId: row.id,
                attempt: row.attemptCount + 1,
                ownerKind: input.ownerKind,
                ownerId: input.ownerId,
                ownerReplicaId: input.ownerReplicaId ?? null,
                leaseId: input.leaseId ?? null,
                fencingToken: createId(),
                expectedResourceVersion: nextResourceVersion,
                reservedAt,
                expiresAt,
                releasedAt: null,
                phase: 'claimed',
                reasonCode: null,
                createdAt: reservedAt
              })
              .returning()

            if (reservation === undefined)
              return yield* new ApplicationError(
                'EFFECT_RESERVATION_PERSIST_FAILED',
                'Reservation insert returned no row'
              )
            yield* tx
              .update(effectIntents)
              .set({
                publicationStatus: 'claimed',
                resourceVersion: nextResourceVersion,
                currentReservationId: reservation.id,
                attemptCount: row.attemptCount + 1,
                updatedAt: now
              })
              .where(eq(effectIntents.id, row.id))

            return reservation
          })
        )

        return reservationFromRow(result)
      }).pipe(Effect.mapError(transitionError))

    const beginEffectExecution = (input: EffectFenceInput): Effect.Effect<ExternalEffect, Error> =>
      Effect.gen(function* () {
        const now = asDate(input.now)

        const row = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [scope] = yield* tx
              .select({
                workspaceId: externalEffects.workspaceId,
                teamId: externalEffects.teamId,
                workUnitId: externalEffects.workUnitId,
                rootRunId: externalEffects.rootRunId,
                runId: externalEffects.runId
              })
              .from(externalEffects)
              .where(eq(externalEffects.id, input.effectId))
              .limit(1)

            if (scope === undefined) return yield* new ApplicationNotFoundError('ExternalEffect not found')
            yield* assertLifecycleScopeOpen(tx, scope.workspaceId, scope.teamId, scope)

            const [effectRow] = yield* tx
              .select()
              .from(externalEffects)
              .where(eq(externalEffects.id, input.effectId))
              .for('update')
              .limit(1)

            if (effectRow === undefined) return yield* new ApplicationNotFoundError('ExternalEffect not found')
            const reservationRow = yield* getCurrentEffectReservation(tx, effectRow)

            if (reservationRow === undefined)
              return yield* new ApplicationError(
                'EFFECT_RESERVATION_FENCE_MISMATCH',
                'Current effect reservation not found'
              )
            const effect = effectFromRow(effectRow)
            const reservation = reservationFromRow(reservationRow)
            assertFence(effect, reservation, input.fence, 'effect')

            if (reservation.phase !== 'claimed')
              return yield* new ApplicationError(
                'EFFECT_RESERVATION_FENCE_MISMATCH',
                'Effect reservation is not claim-owned'
              )

            if (asDate(reservation.expiresAt).getTime() <= now.getTime())
              return yield* new ApplicationError('EFFECT_RESERVATION_FENCE_MISMATCH', 'Effect reservation expired')

            const next = yield* Effect.try({
              try: () =>
                transitionExternalEffect(effect, {
                  kind: 'begin_executing',
                  reservation,
                  expectedResourceVersion: effect.resourceVersion,
                  now: input.now
                }),
              catch: error => transitionError(error)
            })

            const [updatedReservation] = yield* tx
              .update(effectReservations)
              .set({ phase: 'executing', expectedResourceVersion: next.resourceVersion })
              .where(eq(effectReservations.id, reservation.id))
              .returning()

            if (updatedReservation === undefined)
              return yield* new ApplicationError(
                'EFFECT_RESERVATION_UPDATE_FAILED',
                'Effect reservation update returned no row'
              )

            const [updatedEffect] = yield* tx
              .update(externalEffects)
              .set({
                state: next.state,
                resourceVersion: next.resourceVersion,
                lastReasonCode: next.lastReasonCode,
                reservationExpiresAt: asDate(next.reservationExpiresAt ?? input.now),
                updatedAt: now
              })
              .where(eq(externalEffects.id, effect.id))
              .returning()

            if (updatedEffect === undefined)
              return yield* new ApplicationError(
                'EXTERNAL_EFFECT_UPDATE_FAILED',
                'ExternalEffect update returned no row'
              )

            return updatedEffect
          })
        )

        return effectFromRow(row)
      }).pipe(Effect.mapError(transitionError))

    const beginIntentExecution = (input: {
      readonly intentId: string
      readonly fence: EffectReservationFence
      readonly now: string
    }): Effect.Effect<EffectIntent, Error> =>
      Effect.gen(function* () {
        const now = asDate(input.now)

        const row = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [scope] = yield* tx
              .select({
                workspaceId: effectIntents.workspaceId,
                teamId: effectIntents.teamId,
                externalEffectId: effectIntents.externalEffectId
              })
              .from(effectIntents)
              .where(eq(effectIntents.id, input.intentId))
              .limit(1)

            if (scope === undefined) return yield* new ApplicationNotFoundError('EffectIntent not found')
            yield* assertIntentLifecycleScopeOpen(tx, scope.workspaceId, scope.teamId, scope.externalEffectId)

            const [intentRow] = yield* tx
              .select()
              .from(effectIntents)
              .where(eq(effectIntents.id, input.intentId))
              .for('update')
              .limit(1)

            if (intentRow === undefined) return yield* new ApplicationNotFoundError('EffectIntent not found')
            const reservationRow = yield* getCurrentIntentReservation(tx, intentRow)

            if (reservationRow === undefined)
              return yield* new ApplicationError(
                'EFFECT_RESERVATION_FENCE_MISMATCH',
                'Current intent reservation not found'
              )
            const intent = intentFromRow(intentRow)
            const reservation = reservationFromRow(reservationRow)

            if (
              reservation.effectIntentId !== intent.id ||
              reservation.id !== input.fence.reservationId ||
              reservation.ownerId !== input.fence.ownerId ||
              reservation.ownerReplicaId !== (input.fence.ownerReplicaId ?? null) ||
              reservation.attempt !== input.fence.attempt ||
              reservation.fencingToken !== input.fence.fencingToken ||
              reservation.expectedResourceVersion !== input.fence.expectedResourceVersion ||
              intent.resourceVersion !== input.fence.expectedResourceVersion
            )
              return yield* new ApplicationError(
                'EFFECT_RESERVATION_FENCE_MISMATCH',
                'The supplied intent reservation tuple is stale'
              )

            if (reservation.phase !== 'claimed')
              return yield* new ApplicationError(
                'EFFECT_RESERVATION_FENCE_MISMATCH',
                'Intent reservation is not claim-owned'
              )

            if (asDate(reservation.expiresAt).getTime() <= now.getTime())
              return yield* new ApplicationError('EFFECT_RESERVATION_FENCE_MISMATCH', 'Intent reservation expired')

            if (asDate(intent.executeBy).getTime() <= now.getTime())
              return yield* new ApplicationError(
                'EXTERNAL_EFFECT_DEADLINE_EXPIRED',
                'Intent execution deadline has passed'
              )

            const next = transitionEffectIntent(intent, {
              kind: 'begin_executing',
              reservation: { ...reservation, phase: 'executing' },
              expectedResourceVersion: intent.resourceVersion
            })

            yield* tx
              .update(effectReservations)
              .set({ phase: 'executing', expectedResourceVersion: next.resourceVersion })
              .where(eq(effectReservations.id, reservation.id))

            const [updated] = yield* tx
              .update(effectIntents)
              .set({ publicationStatus: next.publicationStatus, resourceVersion: next.resourceVersion, updatedAt: now })
              .where(eq(effectIntents.id, intent.id))
              .returning()

            if (updated === undefined)
              return yield* new ApplicationError('EFFECT_INTENT_UPDATE_FAILED', 'EffectIntent update returned no row')

            return updated
          })
        )

        return intentFromRow(row)
      }).pipe(Effect.mapError(transitionError))

    const settleEffect = (
      input: EffectProofInput,
      outcome: 'applied' | 'absent'
    ): Effect.Effect<ExternalEffect, Error> =>
      Effect.gen(function* () {
        yield* safeDataEffect(input.safeData)
        const now = asDate(input.now)

        const row = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [effectRow] = yield* tx
              .select()
              .from(externalEffects)
              .where(eq(externalEffects.id, input.effectId))
              .for('update')
              .limit(1)

            if (effectRow === undefined) return yield* new ApplicationNotFoundError('ExternalEffect not found')
            yield* assertLifecycleScopeOpen(tx, effectRow.workspaceId, effectRow.teamId, effectRow)

            if (effectRow.state === (outcome === 'applied' ? 'confirmed_applied' : 'confirmed_absent')) {
              const effect = effectFromRow(effectRow)

              yield* Effect.try({
                try: () =>
                  assertExternalEffectProof(
                    effect,
                    input.proof,
                    outcome === 'applied' ? 'one_matching' : 'none_authoritative'
                  ),
                catch: error => transitionError(error)
              })

              yield* tx.insert(effectObservations).values(
                effectObservationValues({
                  workspaceId: effect.workspaceId,
                  externalEffectId: effect.id,
                  reservationId: null,
                  kind: providerProofKind(input.proof.kind),
                  target: effect.providerTargetIdentity,
                  adapterVersion: effect.lookupIdentity.providerAdapterVersion,
                  observedAt: now,
                  proof: input.proof,
                  ...optionalSafeData(input.safeData)
                })
              )

              return effectRow
            }

            const reservationRow = yield* getCurrentEffectReservation(tx, effectRow)

            if (reservationRow === undefined)
              return yield* new ApplicationError(
                'EFFECT_RESERVATION_FENCE_MISMATCH',
                'Current effect reservation not found'
              )
            const effect = effectFromRow(effectRow)
            const reservation = reservationFromRow(reservationRow)
            assertFence(effect, reservation, input.fence, 'effect')
            assertReservationLive(reservation, now)

            const next = yield* Effect.try({
              try: () =>
                transitionExternalEffect(effect, {
                  kind: outcome === 'applied' ? 'record_applied' : 'record_absent',
                  reservation,
                  expectedResourceVersion: effect.resourceVersion,
                  proof: input.proof,
                  now: input.now
                }),
              catch: error => transitionError(error)
            })

            const observationId = createId()
            yield* tx.insert(effectObservations).values(
              effectObservationValues({
                id: observationId,
                workspaceId: effect.workspaceId,
                externalEffectId: effect.id,
                reservationId: reservation.id,
                kind: providerProofKind(input.proof.kind),
                target: effect.providerTargetIdentity,
                adapterVersion: effect.lookupIdentity.providerAdapterVersion,
                observedAt: now,
                proof: input.proof,
                ...optionalSafeData(input.safeData)
              })
            )
            yield* tx
              .update(effectReservations)
              .set({ phase: 'settled', releasedAt: now })
              .where(eq(effectReservations.id, reservation.id))

            const [updated] = yield* tx
              .update(externalEffects)
              .set({
                state: next.state,
                resourceVersion: next.resourceVersion,
                lastReasonCode: next.lastReasonCode,
                currentReservationId: null,
                reservationExpiresAt: null,
                outcomeJson: next.outcome === null ? null : { ...next.outcome, observationId },
                updatedAt: now
              })
              .where(eq(externalEffects.id, effect.id))
              .returning()

            if (updated === undefined)
              return yield* new ApplicationError(
                'EXTERNAL_EFFECT_UPDATE_FAILED',
                'ExternalEffect update returned no row'
              )

            return updated
          })
        )

        return effectFromRow(row)
      }).pipe(Effect.mapError(transitionError))

    const recordEffectApplied = (input: EffectProofInput) => settleEffect(input, 'applied')
    const recordEffectAbsent = (input: EffectProofInput) => settleEffect(input, 'absent')

    const ensureReconciliationIntent = (
      tx: KitmanDbTransaction,
      effect: typeof externalEffects.$inferSelect,
      now: Date
    ) =>
      Effect.gen(function* () {
        const generation = Math.max(1, effect.reconciliationCount)
        const intentKey = `external-effect:${effect.id}:reconcile:${generation}`

        const payload = {
          externalEffectId: effect.id,
          lookupIdentityDigest: effect.lookupIdentityDigest,
          generation
        }

        const payloadDigest = canonicalSha256({
          contract: 'external-effect-reconciliation.v1',
          kind: 'reconcile_external_effect',
          intentKey,
          targetRef: { kind: 'external_effect', id: effect.id },
          payload,
          snapshotDigest: effect.snapshotDigest
        })

        const [existing] = yield* tx
          .select()
          .from(effectIntents)
          .where(
            and(
              eq(effectIntents.workspaceId, effect.workspaceId),
              eq(effectIntents.kind, 'reconcile_external_effect'),
              eq(effectIntents.intentKey, intentKey)
            )
          )
          .for('update')
          .limit(1)

        if (existing !== undefined) return existing

        const [inserted] = yield* tx
          .insert(effectIntents)
          .values({
            id: createId(),
            workspaceId: effect.workspaceId,
            teamId: effect.teamId,
            kind: 'reconcile_external_effect',
            intentKey,
            payloadDigest,
            externalEffectId: effect.id,
            snapshotDigest: effect.snapshotDigest,
            targetRefJson: { kind: 'external_effect', id: effect.id },
            payloadJson: payload,
            availableAt: now,
            executeBy: effect.reconcileBy,
            reconcileBy: effect.reconcileBy,
            publicationStatus: 'pending',
            resourceVersion: 1,
            attemptCount: 0,
            currentReservationId: null,
            lastReasonCode: null,
            createdAt: now,
            updatedAt: now
          })
          .returning()

        if (inserted === undefined)
          return yield* new ApplicationError(
            'EFFECT_INTENT_PERSIST_FAILED',
            'Reconciliation intent insert returned no row'
          )

        return inserted
      })

    const markEffectUnknown = (input: MarkUnknownInput): Effect.Effect<ExternalEffect, Error> =>
      Effect.gen(function* () {
        yield* safeDataEffect(input.safeData)
        const now = asDate(input.now)

        const result = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [effectRow] = yield* tx
              .select()
              .from(externalEffects)
              .where(eq(externalEffects.id, input.effectId))
              .for('update')
              .limit(1)

            if (effectRow === undefined) return yield* new ApplicationNotFoundError('ExternalEffect not found')
            yield* assertLifecycleScopeOpen(tx, effectRow.workspaceId, effectRow.teamId, effectRow)

            if (effectRow.state === 'unknown' && effectRow.lastReasonCode === input.reasonCode)
              return { effect: effectRow, reconciliationIntent: undefined }
            const reservationRow = yield* getCurrentEffectReservation(tx, effectRow)

            if (reservationRow === undefined)
              return yield* new ApplicationError(
                'EFFECT_RESERVATION_FENCE_MISMATCH',
                'Current effect reservation not found'
              )
            const effect = effectFromRow(effectRow)
            const reservation = reservationFromRow(reservationRow)
            assertFence(effect, reservation, input.fence, 'effect')
            assertReservationLive(reservation, now)

            const next = yield* Effect.try({
              try: () =>
                effect.lookupMode === 'none'
                  ? transitionExternalEffect(effect, {
                      kind: 'manual',
                      reservation,
                      expectedResourceVersion: effect.resourceVersion,
                      reasonCode: 'RECONCILIATION_UNAVAILABLE',
                      now: input.now
                    })
                  : transitionExternalEffect(effect, {
                      kind: 'record_unknown',
                      reservation,
                      expectedResourceVersion: effect.resourceVersion,
                      reasonCode: input.reasonCode,
                      now: input.now
                    }),
              catch: error => transitionError(error)
            })

            const observationId = createId()
            yield* tx.insert(effectObservations).values(
              effectObservationValues({
                id: observationId,
                workspaceId: effect.workspaceId,
                externalEffectId: effect.id,
                reservationId: reservation.id,
                kind: input.reasonCode.includes('TIMEOUT') ? 'timeout' : 'lease_loss',
                target: effect.providerTargetIdentity,
                adapterVersion: effect.lookupIdentity.providerAdapterVersion,
                observedAt: now,
                ...optionalSafeData(input.safeData),
                reasonCode: input.reasonCode
              })
            )
            yield* tx
              .update(effectReservations)
              .set({ phase: 'fenced', releasedAt: now, reasonCode: input.reasonCode })
              .where(eq(effectReservations.id, reservation.id))

            const [updated] = yield* tx
              .update(externalEffects)
              .set({
                state: next.state,
                resourceVersion: next.resourceVersion,
                lastReasonCode: next.lastReasonCode,
                currentReservationId: null,
                reservationExpiresAt: null,
                outcomeJson: next.outcome === null ? null : { ...next.outcome, observationId },
                reconciliationCount:
                  next.state === 'unknown' ? effect.reconciliationCount + 1 : effect.reconciliationCount,
                updatedAt: now
              })
              .where(eq(externalEffects.id, effect.id))
              .returning()

            if (updated === undefined)
              return yield* new ApplicationError(
                'EXTERNAL_EFFECT_UPDATE_FAILED',
                'ExternalEffect update returned no row'
              )

            const reconciliationIntent =
              next.state === 'unknown' ? yield* ensureReconciliationIntent(tx, updated, now) : undefined

            return { effect: updated, reconciliationIntent }
          })
        )

        return effectFromRow(result.effect)
      }).pipe(Effect.mapError(transitionError))

    const beginEffectReconciliation = (input: BeginReconciliationInput): Effect.Effect<EffectReservation, Error> =>
      Effect.gen(function* () {
        validateLeaseDuration(input.leaseDurationSeconds)
        const now = asDate(input.now)

        const result = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [row] = yield* tx
              .select()
              .from(externalEffects)
              .where(eq(externalEffects.id, input.effectId))
              .for('update')
              .limit(1)

            if (row === undefined) return yield* new ApplicationNotFoundError('ExternalEffect not found')
            yield* assertLifecycleScopeOpen(tx, row.workspaceId, row.teamId, row)

            if (row.lookupMode === 'none')
              return yield* new ApplicationError(
                'RECONCILIATION_UNAVAILABLE',
                'This effect has no safe provider lookup identity'
              )

            if (row.state !== 'unknown' && row.state !== 'manual')
              return yield* new ApplicationError(
                'RECONCILIATION_REQUIRED',
                'Only unknown or manual effects may reconcile'
              )

            if (asDate(requiredIso(row.reconcileBy, 'reconcileBy')).getTime() <= now.getTime())
              return yield* new ApplicationError(
                'RECONCILIATION_DEADLINE_EXPIRED',
                'Reconciliation deadline has passed'
              )
            const current = yield* getCurrentEffectReservation(tx, row)

            if (current !== undefined && activeReservation(current, now)) return yield* effectReservationConflict()

            if (
              current !== undefined &&
              (current.phase === 'claimed' || current.phase === 'executing' || current.phase === 'reconciling')
            )
              return yield* new ApplicationError(
                'EFFECT_RESERVATION_EXPIRED',
                'Expired reconciliation reservation must be reclaimed'
              )
            const nextResourceVersion = row.resourceVersion + 1
            const reservationAt = now
            const expiresAt = toDate(now.getTime() + input.leaseDurationSeconds * 1000)

            const [reservation] = yield* tx
              .insert(effectReservations)
              .values({
                id: createId(),
                workspaceId: row.workspaceId,
                externalEffectId: row.id,
                effectIntentId: null,
                attempt: row.reconciliationCount + 1,
                ownerKind: 'reconciler',
                ownerId: input.ownerId,
                ownerReplicaId: input.ownerReplicaId ?? null,
                leaseId: input.leaseId ?? null,
                fencingToken: createId(),
                expectedResourceVersion: nextResourceVersion,
                reservedAt: reservationAt,
                expiresAt,
                releasedAt: null,
                phase: 'reconciling',
                reasonCode: null,
                createdAt: reservationAt
              })
              .returning()

            if (reservation === undefined)
              return yield* new ApplicationError(
                'EFFECT_RESERVATION_PERSIST_FAILED',
                'Reconciliation reservation insert returned no row'
              )
            yield* tx
              .update(externalEffects)
              .set({
                state: 'reconciling',
                resourceVersion: nextResourceVersion,
                currentReservationId: reservation.id,
                reservationExpiresAt: expiresAt,
                reconciliationCount: row.reconciliationCount + 1,
                outcomeJson: null,
                updatedAt: now
              })
              .where(eq(externalEffects.id, row.id))

            return reservation
          })
        )

        return reservationFromRow(result)
      }).pipe(Effect.mapError(transitionError))

    const recordEffectLookup = (input: EffectProofInput): Effect.Effect<ExternalEffect, Error> =>
      Effect.gen(function* () {
        yield* safeDataEffect(input.safeData)
        const now = asDate(input.now)

        const result = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [effectRow] = yield* tx
              .select()
              .from(externalEffects)
              .where(eq(externalEffects.id, input.effectId))
              .for('update')
              .limit(1)

            if (effectRow === undefined) return yield* new ApplicationNotFoundError('ExternalEffect not found')
            yield* assertLifecycleScopeOpen(tx, effectRow.workspaceId, effectRow.teamId, effectRow)

            if (effectRow.state === 'confirmed_applied' || effectRow.state === 'confirmed_absent') {
              const effect = effectFromRow(effectRow)

              const expectedClassification =
                effectRow.state === 'confirmed_applied' ? 'one_matching' : 'none_authoritative'

              yield* Effect.try({
                try: () => assertExternalEffectProof(effect, input.proof, expectedClassification),
                catch: error => transitionError(error)
              })

              yield* tx.insert(effectObservations).values(
                effectObservationValues({
                  workspaceId: effect.workspaceId,
                  externalEffectId: effect.id,
                  reservationId: null,
                  kind: 'provider_lookup',
                  target: effect.providerTargetIdentity,
                  adapterVersion: effect.lookupIdentity.providerAdapterVersion,
                  observedAt: now,
                  proof: input.proof,
                  ...optionalSafeData(input.safeData)
                })
              )

              return effectRow
            }

            const reservationRow = yield* getCurrentEffectReservation(tx, effectRow)

            if (reservationRow === undefined)
              return yield* new ApplicationError(
                'EFFECT_RESERVATION_FENCE_MISMATCH',
                'Current reconciliation reservation not found'
              )
            const effect = effectFromRow(effectRow)
            const reservation = reservationFromRow(reservationRow)
            assertFence(effect, reservation, input.fence, 'effect')
            assertReservationLive(reservation, now)

            const next = yield* Effect.try({
              try: () =>
                transitionExternalEffect(effect, {
                  kind: 'record_lookup',
                  reservation,
                  expectedResourceVersion: effect.resourceVersion,
                  proof: input.proof,
                  now: input.now
                }),
              catch: error => transitionError(error)
            })

            const observationId = createId()
            yield* tx.insert(effectObservations).values(
              effectObservationValues({
                id: observationId,
                workspaceId: effect.workspaceId,
                externalEffectId: effect.id,
                reservationId: reservation.id,
                kind: 'provider_lookup',
                target: effect.providerTargetIdentity,
                adapterVersion: effect.lookupIdentity.providerAdapterVersion,
                observedAt: now,
                proof: input.proof,
                ...optionalSafeData(input.safeData)
              })
            )
            yield* tx
              .update(effectReservations)
              .set({ phase: 'settled', releasedAt: now })
              .where(eq(effectReservations.id, reservation.id))

            const [updated] = yield* tx
              .update(externalEffects)
              .set({
                state: next.state,
                resourceVersion: next.resourceVersion,
                lastReasonCode: next.lastReasonCode,
                currentReservationId: null,
                reservationExpiresAt: null,
                outcomeJson: next.outcome === null ? null : { ...next.outcome, observationId },
                reconciliationCount:
                  next.state === 'unknown' ? effect.reconciliationCount + 1 : effect.reconciliationCount,
                updatedAt: now
              })
              .where(eq(externalEffects.id, effect.id))
              .returning()

            if (updated === undefined)
              return yield* new ApplicationError(
                'EXTERNAL_EFFECT_UPDATE_FAILED',
                'ExternalEffect update returned no row'
              )

            if (next.state === 'unknown') {
              yield* ensureReconciliationIntent(tx, updated, now)
            }

            return updated
          })
        )

        return effectFromRow(result)
      }).pipe(Effect.mapError(transitionError))

    const prepareRetry = (input: {
      readonly effectId: string
      readonly now: string
    }): Effect.Effect<ExternalEffect, Error> =>
      Effect.gen(function* () {
        const now = asDate(input.now)

        const row = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [effectRow] = yield* tx
              .select()
              .from(externalEffects)
              .where(eq(externalEffects.id, input.effectId))
              .for('update')
              .limit(1)

            if (effectRow === undefined) return yield* new ApplicationNotFoundError('ExternalEffect not found')
            yield* assertLifecycleScopeOpen(tx, effectRow.workspaceId, effectRow.teamId, effectRow)

            if (effectRow.state !== 'confirmed_absent')
              return yield* new ApplicationError(
                'SAFE_RETRY_PROHIBITED',
                'Only confirmed absent effects can be prepared again'
              )

            if (asDate(requiredIso(effectRow.executeBy, 'executeBy')).getTime() <= now.getTime())
              return yield* new ApplicationError(
                'EXTERNAL_EFFECT_DEADLINE_EXPIRED',
                'Effect execution deadline has passed'
              )

            const [updated] = yield* tx
              .update(externalEffects)
              .set({
                state: 'prepared',
                resourceVersion: effectRow.resourceVersion + 1,
                currentReservationId: null,
                reservationExpiresAt: null,
                outcomeJson: null,
                lastReasonCode: null,
                updatedAt: now
              })
              .where(eq(externalEffects.id, effectRow.id))
              .returning()

            if (updated === undefined)
              return yield* new ApplicationError(
                'EXTERNAL_EFFECT_UPDATE_FAILED',
                'ExternalEffect update returned no row'
              )

            return updated
          })
        )

        return effectFromRow(row)
      }).pipe(Effect.mapError(transitionError))

    const manualDisposition = (input: ManualDispositionInput): Effect.Effect<ExternalEffect, Error> =>
      Effect.gen(function* () {
        yield* safeDataEffect(input.safeData)
        const now = asDate(input.now)

        const row = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [effectRow] = yield* tx
              .select()
              .from(externalEffects)
              .where(eq(externalEffects.id, input.effectId))
              .for('update')
              .limit(1)

            if (effectRow === undefined) return yield* new ApplicationNotFoundError('ExternalEffect not found')
            yield* assertLifecycleScopeOpen(tx, effectRow.workspaceId, effectRow.teamId, effectRow)
            const effect = effectFromRow(effectRow)
            const reservationRow = yield* getCurrentEffectReservation(tx, effectRow)

            if (reservationRow !== undefined) {
              if (input.fence === undefined)
                return yield* new ApplicationError(
                  'EFFECT_RESERVATION_FENCE_MISMATCH',
                  'Manual disposition must present the active reservation fence'
                )
              assertFence(effect, reservationFromRow(reservationRow), input.fence, 'effect')
            }

            const next = yield* Effect.try({
              try: () =>
                transitionExternalEffect(effect, {
                  kind: 'manual',
                  ...(reservationRow === undefined ? undefined : { reservation: reservationFromRow(reservationRow) }),
                  expectedResourceVersion: effect.resourceVersion,
                  reasonCode: input.reasonCode,
                  now: input.now
                }),
              catch: error => transitionError(error)
            })

            const observationId = createId()

            if (reservationRow !== undefined)
              yield* tx
                .update(effectReservations)
                .set({ phase: 'fenced', releasedAt: now, reasonCode: input.reasonCode })
                .where(eq(effectReservations.id, reservationRow.id))
            yield* tx.insert(effectObservations).values(
              effectObservationValues({
                id: observationId,
                workspaceId: effect.workspaceId,
                externalEffectId: effect.id,
                reservationId: reservationRow?.id ?? null,
                kind: 'cleanup',
                target: effect.providerTargetIdentity,
                adapterVersion: effect.lookupIdentity.providerAdapterVersion,
                observedAt: now,
                ...optionalSafeData(input.safeData),
                reasonCode: input.reasonCode
              })
            )

            const [updated] = yield* tx
              .update(externalEffects)
              .set({
                state: next.state,
                resourceVersion: next.resourceVersion,
                lastReasonCode: next.lastReasonCode,
                currentReservationId: null,
                reservationExpiresAt: null,
                outcomeJson: next.outcome === null ? null : { ...next.outcome, observationId },
                updatedAt: now
              })
              .where(eq(externalEffects.id, effect.id))
              .returning()

            if (updated === undefined)
              return yield* new ApplicationError(
                'EXTERNAL_EFFECT_UPDATE_FAILED',
                'ExternalEffect update returned no row'
              )

            return updated
          })
        )

        return effectFromRow(row)
      }).pipe(Effect.mapError(transitionError))

    const settleIntent = (
      input: { readonly intentId: string; readonly fence: EffectReservationFence; readonly now: string },
      kind: 'applied' | 'retryable' | 'unknown',
      reasonCode?: string
    ): Effect.Effect<EffectIntent, Error> =>
      Effect.gen(function* () {
        const now = asDate(input.now)

        const row = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [intentRow] = yield* tx
              .select()
              .from(effectIntents)
              .where(eq(effectIntents.id, input.intentId))
              .for('update')
              .limit(1)

            if (intentRow === undefined) return yield* new ApplicationNotFoundError('EffectIntent not found')
            yield* assertIntentLifecycleScopeOpen(
              tx,
              intentRow.workspaceId,
              intentRow.teamId,
              intentRow.externalEffectId
            )

            if (
              (kind === 'applied' && intentRow.publicationStatus === 'applied') ||
              (kind === 'retryable' && intentRow.publicationStatus === 'retryable') ||
              (kind === 'unknown' && intentRow.publicationStatus === 'unknown')
            )
              return intentRow
            const reservationRow = yield* getCurrentIntentReservation(tx, intentRow)

            if (reservationRow === undefined)
              return yield* new ApplicationError(
                'EFFECT_RESERVATION_FENCE_MISMATCH',
                'Current intent reservation not found'
              )
            const intent = intentFromRow(intentRow)
            const reservation = reservationFromRow(reservationRow)

            if (
              reservation.effectIntentId !== intent.id ||
              reservation.id !== input.fence.reservationId ||
              reservation.ownerId !== input.fence.ownerId ||
              reservation.ownerReplicaId !== (input.fence.ownerReplicaId ?? null) ||
              reservation.attempt !== input.fence.attempt ||
              reservation.fencingToken !== input.fence.fencingToken ||
              reservation.expectedResourceVersion !== input.fence.expectedResourceVersion ||
              intent.resourceVersion !== input.fence.expectedResourceVersion
            )
              return yield* new ApplicationError(
                'EFFECT_RESERVATION_FENCE_MISMATCH',
                'The supplied intent reservation tuple is stale'
              )
            assertReservationLive(reservation, now)

            const next = yield* Effect.try({
              try: () =>
                transitionEffectIntent(
                  intent,
                  kind === 'unknown'
                    ? {
                        kind: 'record_unknown',
                        reservation: { ...reservation, phase: 'executing' },
                        expectedResourceVersion: intent.resourceVersion,
                        reasonCode: reasonCode ?? 'EFFECT_INTENT_UNKNOWN'
                      }
                    : {
                        kind,
                        reservation: { ...reservation, phase: kind === 'applied' ? 'executing' : 'claimed' },
                        expectedResourceVersion: intent.resourceVersion
                      }
                ),
              catch: transitionError
            })

            yield* tx
              .update(effectReservations)
              .set({
                phase: kind === 'unknown' ? 'fenced' : 'settled',
                releasedAt: now,
                reasonCode: reasonCode ?? null
              })
              .where(eq(effectReservations.id, reservation.id))

            const [updated] = yield* tx
              .update(effectIntents)
              .set({
                publicationStatus: next.publicationStatus,
                resourceVersion: next.resourceVersion,
                currentReservationId: null,
                lastReasonCode: next.lastReasonCode,
                updatedAt: now
              })
              .where(eq(effectIntents.id, intent.id))
              .returning()

            if (updated === undefined)
              return yield* new ApplicationError('EFFECT_INTENT_UPDATE_FAILED', 'EffectIntent update returned no row')

            return updated
          })
        )

        return intentFromRow(row)
      }).pipe(Effect.mapError(transitionError))

    const settleIntentApplied = (input: {
      readonly intentId: string
      readonly fence: EffectReservationFence
      readonly now: string
    }) => settleIntent(input, 'applied')

    const markIntentRetryable = (input: {
      readonly intentId: string
      readonly fence: EffectReservationFence
      readonly now: string
      readonly reasonCode?: string
    }) => settleIntent(input, 'retryable', input.reasonCode)

    const markIntentUnknown = (input: {
      readonly intentId: string
      readonly fence: EffectReservationFence
      readonly now: string
      readonly reasonCode: string
    }) => settleIntent(input, 'unknown', input.reasonCode)

    const blockIntent = (input: {
      readonly intentId: string
      readonly now: string
      readonly reasonCode: string
    }): Effect.Effect<EffectIntent, Error> =>
      Effect.gen(function* () {
        const now = asDate(input.now)

        const row = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [intentRow] = yield* tx
              .select()
              .from(effectIntents)
              .where(eq(effectIntents.id, input.intentId))
              .for('update')
              .limit(1)

            if (intentRow === undefined) return yield* new ApplicationNotFoundError('EffectIntent not found')
            yield* assertIntentLifecycleScopeOpen(
              tx,
              intentRow.workspaceId,
              intentRow.teamId,
              intentRow.externalEffectId
            )
            const intent = intentFromRow(intentRow)

            const next = transitionEffectIntent(intent, {
              kind: 'blocked',
              expectedResourceVersion: intent.resourceVersion,
              reasonCode: input.reasonCode
            })

            const current = yield* getCurrentIntentReservation(tx, intentRow)

            if (current !== undefined)
              yield* tx
                .update(effectReservations)
                .set({ phase: 'fenced', releasedAt: now, reasonCode: input.reasonCode })
                .where(eq(effectReservations.id, current.id))

            const [updated] = yield* tx
              .update(effectIntents)
              .set({
                publicationStatus: next.publicationStatus,
                resourceVersion: next.resourceVersion,
                currentReservationId: null,
                lastReasonCode: input.reasonCode,
                updatedAt: now
              })
              .where(eq(effectIntents.id, intent.id))
              .returning()

            if (updated === undefined)
              return yield* new ApplicationError('EFFECT_INTENT_UPDATE_FAILED', 'EffectIntent update returned no row')

            return updated
          })
        )

        return intentFromRow(row)
      }).pipe(Effect.mapError(transitionError))

    const reclaimExpired = (input: ReclaimExpiredInput): Effect.Effect<ReclaimExpiredResult, Error> =>
      Effect.gen(function* () {
        const now = asDate(input.now)

        const result = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [effectRow] = yield* tx
              .select()
              .from(externalEffects)
              .where(eq(externalEffects.id, input.effectId))
              .for('update')
              .limit(1)

            if (effectRow === undefined) return yield* new ApplicationNotFoundError('ExternalEffect not found')
            yield* assertLifecycleScopeOpen(tx, effectRow.workspaceId, effectRow.teamId, effectRow)
            const reservationRow = yield* getCurrentEffectReservation(tx, effectRow)

            if (reservationRow === undefined) return { effect: effectRow, reconciliationIntent: undefined }
            const reservation = reservationFromRow(reservationRow)

            if (asDate(reservation.expiresAt).getTime() > now.getTime())
              return yield* new ApplicationError('EFFECT_RESERVATION_NOT_EXPIRED', 'Effect reservation has not expired')
            const effect = effectFromRow(effectRow)
            const beforeExecution = reservation.phase === 'claimed'
            const beyondReconciliation = now.getTime() >= asDate(effect.reconcileBy).getTime()

            const { nextState, reasonCode } = reclaimedEffectDisposition(
              beforeExecution,
              beyondReconciliation,
              effect.lookupMode
            )

            const nextResourceVersion = effect.resourceVersion + 1
            const observationId = createId()
            yield* tx
              .update(effectReservations)
              .set({ phase: 'fenced', releasedAt: now, reasonCode })
              .where(eq(effectReservations.id, reservation.id))

            const [updated] = yield* tx
              .update(externalEffects)
              .set({
                state: nextState,
                resourceVersion: nextResourceVersion,
                currentReservationId: null,
                reservationExpiresAt: null,
                lastReasonCode: reasonCode,
                outcomeJson:
                  nextState === 'prepared'
                    ? null
                    : { kind: nextState === 'manual' ? 'manual' : 'unknown', reasonCode, observationId },
                reconciliationCount:
                  nextState === 'unknown' ? effect.reconciliationCount + 1 : effect.reconciliationCount,
                updatedAt: now
              })
              .where(eq(externalEffects.id, effect.id))
              .returning()

            if (updated === undefined)
              return yield* new ApplicationError(
                'EXTERNAL_EFFECT_UPDATE_FAILED',
                'ExternalEffect update returned no row'
              )
            yield* tx.insert(effectObservations).values(
              effectObservationValues({
                id: observationId,
                workspaceId: effect.workspaceId,
                externalEffectId: effect.id,
                reservationId: reservation.id,
                kind: beforeExecution ? 'cleanup' : 'lease_loss',
                target: effect.providerTargetIdentity,
                adapterVersion: effect.lookupIdentity.providerAdapterVersion,
                observedAt: now,
                reasonCode
              })
            )

            const reconciliationIntent =
              nextState === 'unknown' ? yield* ensureReconciliationIntent(tx, updated, now) : undefined

            return { effect: updated, reconciliationIntent }
          })
        )

        return {
          effect: effectFromRow(result.effect),
          ...(result.reconciliationIntent === undefined
            ? undefined
            : { reconciliationIntent: intentFromRow(result.reconciliationIntent) })
        }
      }).pipe(Effect.mapError(transitionError))

    const reclaimExpiredIntent = (input: ReclaimExpiredIntentInput): Effect.Effect<EffectIntent, Error> =>
      Effect.gen(function* () {
        const now = asDate(input.now)

        const row = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [intentRow] = yield* tx
              .select()
              .from(effectIntents)
              .where(eq(effectIntents.id, input.intentId))
              .for('update')
              .limit(1)

            if (intentRow === undefined) return yield* new ApplicationNotFoundError('EffectIntent not found')
            yield* assertIntentLifecycleScopeOpen(
              tx,
              intentRow.workspaceId,
              intentRow.teamId,
              intentRow.externalEffectId
            )
            const current = yield* getCurrentIntentReservation(tx, intentRow)

            if (current === undefined) return intentRow

            if (asDate(requiredIso(current.expiresAt, 'reservation expiresAt')).getTime() > now.getTime())
              return yield* new ApplicationError('EFFECT_RESERVATION_NOT_EXPIRED', 'Intent reservation has not expired')
            const intent = intentFromRow(intentRow)
            const nextStatus = reclaimedIntentStatus(current.phase, now.getTime() < asDate(intent.executeBy).getTime())
            yield* tx
              .update(effectReservations)
              .set({
                phase: 'fenced',
                releasedAt: now,
                reasonCode: nextStatus === 'pending' ? 'RESERVATION_RECLAIMED' : 'PUBLISHER_RESERVATION_EXPIRED'
              })
              .where(eq(effectReservations.id, current.id))

            const [updated] = yield* tx
              .update(effectIntents)
              .set({
                publicationStatus: nextStatus,
                resourceVersion: intent.resourceVersion + 1,
                currentReservationId: null,
                lastReasonCode: nextStatus === 'pending' ? null : 'PUBLISHER_RESERVATION_EXPIRED',
                updatedAt: now
              })
              .where(eq(effectIntents.id, intent.id))
              .returning()

            if (updated === undefined)
              return yield* new ApplicationError('EFFECT_INTENT_UPDATE_FAILED', 'EffectIntent update returned no row')

            return updated
          })
        )

        return intentFromRow(row)
      }).pipe(Effect.mapError(transitionError))

    return {
      prepareEffect,
      prepareIntent,
      getEffect,
      getIntent,
      reserveEffect,
      reserveIntent,
      beginEffectExecution,
      beginIntentExecution,
      recordEffectApplied,
      recordEffectAbsent,
      markEffectUnknown,
      beginEffectReconciliation,
      recordEffectLookup,
      prepareRetry,
      manualDisposition,
      settleIntentApplied,
      markIntentRetryable,
      markIntentUnknown,
      blockIntent,
      reclaimExpired,
      reclaimExpiredIntent
    }
  })
)
