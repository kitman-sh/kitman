import * as Schema from 'effect/Schema'
import * as Data from 'effect/Data'
import type { JsonValue } from './runtime-type'
import { canonicalSha256 } from './loop-version'

const ExternalEffectStates = [
  'prepared',
  'executing',
  'confirmed_applied',
  'confirmed_absent',
  'unknown',
  'reconciling',
  'manual'
] as const

const EffectIntentKinds = [
  'start_loop_workflow',
  'wake_loop_workflow',
  'publish_work_unit',
  'schedule_wake',
  'reconcile_external_effect',
  'publish_live_projection',
  'quota_revalidate'
] as const

const EffectIntentPublicationStatuses = [
  'pending',
  'claimed',
  'executing',
  'applied',
  'retryable',
  'unknown',
  'blocked'
] as const

const EffectReservationPhases = ['claimed', 'executing', 'reconciling', 'settled', 'fenced'] as const

const EffectObservationKinds = [
  'provider_response',
  'provider_lookup',
  'local_not_started_proof',
  'publisher_target_read',
  'timeout',
  'cancellation',
  'lease_loss',
  'cleanup',
  'reservation_claimed'
] as const

const EffectObservationClassifications = [
  'one_matching',
  'none_authoritative',
  'ambiguous',
  'forbidden',
  'unavailable',
  'malformed',
  'not_started'
] as const

const EffectEvidenceGrades = ['authoritative', 'strong', 'supporting', 'none'] as const

const EffectLookupModes = [
  'provider_resource',
  'provider_idempotency_key',
  'provider_query_fingerprint',
  'none'
] as const

const EffectOwnerKinds = ['publisher', 'runner', 'reconciler', 'operator'] as const

const ExternalEffectState = Schema.Literals(ExternalEffectStates)

export const EffectIntentKind = Schema.Literals(EffectIntentKinds)

export const EffectIntentPublicationStatus = Schema.Literals(EffectIntentPublicationStatuses)

export const EffectReservationPhase = Schema.Literals(EffectReservationPhases)

export const EffectObservationKind = Schema.Literals(EffectObservationKinds)

export const EffectObservationClassification = Schema.Literals(EffectObservationClassifications)

export const EffectEvidenceGrade = Schema.Literals(EffectEvidenceGrades)

export const EffectLookupMode = Schema.Literals(EffectLookupModes)

export const EffectOwnerKind = Schema.Literals(EffectOwnerKinds)

const Digest = Schema.String.check(
  Schema.isMinLength(64),
  Schema.isMaxLength(64),
  Schema.isPattern(new RegExp('^[a-f0-9]{64}$', 'u'))
)

const SafeString = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000))

export const ExternalEffectProviderTargetIdentity = Schema.Struct({
  providerPath: SafeString,
  providerHostRef: SafeString,
  accountScopeDigest: Digest,
  resourceKind: SafeString,
  providerResourceId: Schema.optionalKey(SafeString),
  repositoryOrProjectId: Schema.optionalKey(SafeString),
  refOrBranch: Schema.optionalKey(SafeString),
  parentResourceId: Schema.optionalKey(SafeString),
  sourceBranch: Schema.optionalKey(SafeString),
  targetBranch: Schema.optionalKey(SafeString),
  sourceSha: Schema.optionalKey(SafeString),
  targetSha: Schema.optionalKey(SafeString),
  effectMarker: Schema.optionalKey(SafeString),
  targetIdentityVersion: SafeString
})

export const ExternalEffectLookupIdentity = Schema.Struct({
  providerPath: SafeString,
  providerAdapterVersion: SafeString,
  accountScopeDigest: Digest,
  lookupMode: EffectLookupMode,
  providerTargetIdentity: ExternalEffectProviderTargetIdentity,
  providerIdempotencyKey: Schema.optionalKey(SafeString),
  queryFingerprint: Schema.optionalKey(SafeString),
  lookupSchemaDigest: Digest
})

export const ExternalEffectProof = Schema.Struct({
  kind: Schema.Literals(['provider_response', 'provider_lookup', 'publisher_target_read']),
  classification: EffectObservationClassification,
  requestDigest: Digest,
  providerTargetDigest: Digest,
  lookupIdentityDigest: Digest,
  responseDigest: Schema.optionalKey(Digest),
  evidenceGrade: EffectEvidenceGrade
})

export const EffectReservationFence = Schema.Struct({
  reservationId: SafeString,
  ownerId: SafeString,
  ownerReplicaId: Schema.optionalKey(SafeString),
  attempt: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1), Schema.isMultipleOf(1)),
  fencingToken: SafeString,
  expectedResourceVersion: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1), Schema.isMultipleOf(1))
})

type ExternalEffectState = (typeof ExternalEffectStates)[number]

export type EffectIntentKind = (typeof EffectIntentKinds)[number]

export type EffectIntentPublicationStatus = (typeof EffectIntentPublicationStatuses)[number]

export type EffectReservationPhase = (typeof EffectReservationPhases)[number]

export type EffectObservationKind = (typeof EffectObservationKinds)[number]

export type EffectObservationClassification = (typeof EffectObservationClassifications)[number]

export type EffectEvidenceGrade = (typeof EffectEvidenceGrades)[number]

export type EffectLookupMode = (typeof EffectLookupModes)[number]

export type EffectOwnerKind = (typeof EffectOwnerKinds)[number]

export type ExternalEffectProviderTargetIdentity = (typeof ExternalEffectProviderTargetIdentity)['Type']

export type ExternalEffectLookupIdentity = (typeof ExternalEffectLookupIdentity)['Type']

export type ExternalEffectProof = (typeof ExternalEffectProof)['Type']

export type EffectReservationFence = (typeof EffectReservationFence)['Type']

export interface ExternalEffectOutcome {
  readonly kind: 'applied' | 'absent' | 'unknown' | 'manual'
  readonly observationId?: string
  readonly reasonCode?: string
  readonly responseDigest?: string
}

export interface ExternalEffect {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string | null
  readonly rootRunId: string
  readonly runId: string
  readonly workUnitId: string
  readonly stepKey: string | null
  readonly participantKey: string | null
  readonly workUnitKind: string
  readonly effectSlot: string
  readonly operationFamily: string
  readonly snapshotDigest: string
  readonly authorityDigest: string
  readonly budgetDigest: string
  readonly effectKeyDigest: string
  readonly requestDigest: string
  readonly providerTargetIdentity: ExternalEffectProviderTargetIdentity
  readonly providerTargetDigest: string
  readonly lookupMode: EffectLookupMode
  readonly lookupIdentity: ExternalEffectLookupIdentity
  readonly lookupIdentityDigest: string
  readonly providerIdempotencyKey: string | null
  readonly providerIdempotencyScope: string | null
  readonly providerIdempotencyRetentionSeconds: number | null
  readonly state: ExternalEffectState
  readonly resourceVersion: number
  readonly lastReasonCode: string | null
  readonly currentReservationId: string | null
  readonly attemptCount: number
  readonly reconciliationCount: number
  readonly availableAt: string
  readonly executeBy: string
  readonly reservationExpiresAt: string | null
  readonly reconcileBy: string
  readonly manualBy: string
  readonly outcome: ExternalEffectOutcome | null
}

export interface EffectIntent {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string | null
  readonly kind: EffectIntentKind
  readonly intentKey: string
  readonly payloadDigest: string
  readonly externalEffectId: string | null
  readonly snapshotDigest: string | null
  readonly targetRef: EffectTargetReference
  readonly availableAt: string
  readonly executeBy: string
  readonly reconcileBy: string
  readonly publicationStatus: EffectIntentPublicationStatus
  readonly resourceVersion: number
  readonly attemptCount: number
  readonly currentReservationId: string | null
  readonly lastReasonCode: string | null
}

export interface EffectReservation {
  readonly id: string
  readonly workspaceId: string
  readonly externalEffectId: string | null
  readonly effectIntentId: string | null
  readonly attempt: number
  readonly ownerKind: EffectOwnerKind
  readonly ownerId: string
  readonly ownerReplicaId: string | null
  readonly leaseId: string | null
  readonly fencingToken: string
  readonly expectedResourceVersion: number
  readonly reservedAt: string
  readonly expiresAt: string
  readonly releasedAt: string | null
  readonly phase: EffectReservationPhase
  readonly reasonCode: string | null
}

export interface EffectObservation {
  readonly id: string
  readonly workspaceId: string
  readonly externalEffectId: string | null
  readonly effectIntentId: string | null
  readonly reservationId: string | null
  readonly kind: EffectObservationKind
  readonly providerPath: string | null
  readonly accountScopeDigest: string | null
  readonly adapterVersion: string | null
  readonly observedAt: string
  readonly providerTimestamp: string | null
  readonly classification: EffectObservationClassification | null
  readonly requestDigest: string | null
  readonly responseDigest: string | null
  readonly lookupIdentityDigest: string | null
  readonly evidenceGrade: EffectEvidenceGrade
  readonly safeData: EffectObservationEvidence
}

type EffectTargetReference = { readonly [field: string]: JsonValue }

type EffectObservationEvidence = { readonly [field: string]: JsonValue }

type NormalizedProviderRequest = { readonly [field: string]: JsonValue }

interface EffectKeyInput {
  readonly contract: 'external-effect-reconciliation.v1'
  readonly workspaceId: string
  readonly rootRunId: string
  readonly runId: string
  readonly snapshotDigest: string
  readonly workUnitKind: string
  readonly stepKey?: string
  readonly participantKey?: string
  readonly effectSlot: string
  readonly operationFamily: string
}

export interface RequestDigestInput {
  readonly contract: 'external-effect-reconciliation.v1'
  readonly providerPath: string
  readonly providerAdapterVersion: string
  readonly providerRequestSchemaDigest: string
  readonly operation: string
  readonly providerTargetIdentity: ExternalEffectProviderTargetIdentity
  readonly normalizedRequest: NormalizedProviderRequest
  readonly secretReferencePlaceholders: readonly string[]
  readonly semanticIdempotencyMode: EffectLookupMode
}

export function effectKeyDigest(input: EffectKeyInput): string {
  return canonicalSha256(input)
}

export function requestDigest(input: RequestDigestInput): string {
  return canonicalSha256(input)
}

export function lookupIdentityDigest(input: ExternalEffectLookupIdentity): string {
  return canonicalSha256(input)
}

export function providerTargetDigest(input: ExternalEffectProviderTargetIdentity): string {
  return canonicalSha256(input)
}

export function providerIdempotencyKey(providerPath: string, accountScopeDigest: string, effectKey: string): string {
  return `kitman-ee-v1-${canonicalSha256({ contract: 'external-effect-reconciliation.v1', providerPath, accountScopeDigest, effectKey })}`
}

export class ExternalEffectInvariantError extends Data.TaggedError('ExternalEffectInvariantError')<{
  readonly code: string
  readonly message: string
}> {
  constructor(code: string, message: string) {
    super({ code, message: `${code}: ${message}` })
  }
}

type ExternalEffectTransition =
  | {
      readonly kind: 'begin_executing'
      readonly reservation: EffectReservation
      readonly expectedResourceVersion: number
      readonly now: string
    }
  | {
      readonly kind: 'record_applied'
      readonly reservation: EffectReservation
      readonly expectedResourceVersion: number
      readonly proof: ExternalEffectProof
      readonly now: string
    }
  | {
      readonly kind: 'record_absent'
      readonly reservation: EffectReservation
      readonly expectedResourceVersion: number
      readonly proof: ExternalEffectProof
      readonly now: string
    }
  | {
      readonly kind: 'record_unknown'
      readonly reservation: EffectReservation
      readonly expectedResourceVersion: number
      readonly reasonCode: string
      readonly now: string
    }
  | {
      readonly kind: 'begin_reconciliation'
      readonly reservation: EffectReservation
      readonly expectedResourceVersion: number
      readonly now: string
    }
  | {
      readonly kind: 'record_lookup'
      readonly reservation: EffectReservation
      readonly expectedResourceVersion: number
      readonly proof: ExternalEffectProof
      readonly now: string
    }
  | {
      readonly kind: 'prepare_retry'
      readonly reservation: EffectReservation
      readonly expectedResourceVersion: number
      readonly now: string
    }
  | {
      readonly kind: 'manual'
      readonly reservation?: EffectReservation
      readonly expectedResourceVersion: number
      readonly reasonCode: string
      readonly now: string
    }

function assertCurrentReservation(
  effect: ExternalEffect,
  reservation: EffectReservation,
  expectedResourceVersion: number
) {
  if (reservation.externalEffectId !== effect.id || effect.currentReservationId !== reservation.id)
    throw new ExternalEffectInvariantError(
      'EFFECT_RESERVATION_FENCE_MISMATCH',
      'Reservation is not current for this effect'
    )
  assertResourceVersion(effect, expectedResourceVersion)
}

function assertOpenReservation(reservation: EffectReservation, phase: EffectReservationPhase) {
  if (reservation.phase !== phase)
    throw new ExternalEffectInvariantError('EFFECT_RESERVATION_FENCE_MISMATCH', `Reservation is not in ${phase} phase`)
}

function assertReservationLive(reservation: EffectReservation, now: string) {
  assertBefore(reservation.expiresAt, now, 'EFFECT_RESERVATION_FENCE_MISMATCH', 'The effect reservation has expired')
}

function assertBefore(deadline: string, now: string, code: string, message: string) {
  if (new Date(now).getTime() >= new Date(deadline).getTime()) throw new ExternalEffectInvariantError(code, message)
}

function assertProof(
  effect: ExternalEffect,
  proof: ExternalEffectProof,
  classification: EffectObservationClassification
) {
  const invalidAbsenceProof =
    classification === 'none_authoritative' &&
    (proof.kind !== 'provider_lookup' || proof.evidenceGrade !== 'authoritative')

  const invalidSettlementGrade = proof.evidenceGrade !== 'authoritative'

  if (
    proof.classification !== classification ||
    proof.requestDigest !== effect.requestDigest ||
    proof.providerTargetDigest !== effect.providerTargetDigest ||
    proof.lookupIdentityDigest !== effect.lookupIdentityDigest ||
    invalidAbsenceProof ||
    invalidSettlementGrade
  )
    throw new ExternalEffectInvariantError(
      'PROVIDER_PROOF_MISMATCH',
      'Provider proof does not match the immutable effect identities'
    )
}

export function assertExternalEffectProof(
  effect: ExternalEffect,
  proof: ExternalEffectProof,
  classification: EffectObservationClassification
): void {
  assertProof(effect, proof, classification)
}

function proofOutcome(kind: 'applied' | 'absent', proof: ExternalEffectProof): ExternalEffectOutcome {
  return {
    kind,
    ...(proof.responseDigest === undefined ? undefined : { responseDigest: proof.responseDigest })
  }
}

function settled(
  effect: ExternalEffect,
  state: ExternalEffectState,
  outcome: ExternalEffectOutcome,
  _now: string
): ExternalEffect {
  return {
    ...effect,
    state,
    resourceVersion: effect.resourceVersion + 1,
    lastReasonCode: outcome.reasonCode ?? null,
    currentReservationId: null,
    reservationExpiresAt: null,
    outcome
  }
}

export function transitionExternalEffect(effect: ExternalEffect, transition: ExternalEffectTransition): ExternalEffect {
  switch (transition.kind) {
    case 'begin_executing': {
      if (effect.state !== 'prepared')
        throw new ExternalEffectInvariantError(
          effect.state === 'unknown' || effect.state === 'reconciling' || effect.state === 'manual'
            ? 'SAFE_RETRY_PROHIBITED'
            : 'EFFECT_EXECUTION_ALREADY_SETTLED',
          'Only a prepared effect may cross the provider execution boundary'
        )
      assertCurrentReservation(effect, transition.reservation, transition.expectedResourceVersion)
      assertOpenReservation(transition.reservation, 'claimed')
      assertReservationLive(transition.reservation, transition.now)
      assertBefore(
        effect.executeBy,
        transition.now,
        'EXTERNAL_EFFECT_DEADLINE_EXPIRED',
        'The provider execution deadline has passed'
      )
      assertBefore(
        transition.reservation.expiresAt,
        transition.now,
        'EFFECT_RESERVATION_FENCE_MISMATCH',
        'The effect reservation has expired'
      )

      return {
        ...effect,
        state: 'executing',
        resourceVersion: effect.resourceVersion + 1,
        lastReasonCode: null,
        reservationExpiresAt: transition.reservation.expiresAt
      }
    }

    case 'record_applied': {
      if (effect.state === 'confirmed_applied') return effect
      assertCurrentReservation(effect, transition.reservation, transition.expectedResourceVersion)

      if (effect.state !== 'executing' && effect.state !== 'reconciling')
        throw new ExternalEffectInvariantError(
          'EFFECT_EXECUTION_ALREADY_SETTLED',
          'Applied proof is not valid for this effect state'
        )
      assertReservationLive(transition.reservation, transition.now)
      assertProof(effect, transition.proof, 'one_matching')

      return settled(effect, 'confirmed_applied', proofOutcome('applied', transition.proof), transition.now)
    }

    case 'record_absent': {
      if (effect.state === 'confirmed_absent') return effect
      assertCurrentReservation(effect, transition.reservation, transition.expectedResourceVersion)

      if (effect.state !== 'executing' && effect.state !== 'reconciling')
        throw new ExternalEffectInvariantError(
          'EFFECT_EXECUTION_ALREADY_SETTLED',
          'Absent proof is not valid for this effect state'
        )
      assertReservationLive(transition.reservation, transition.now)
      assertProof(effect, transition.proof, 'none_authoritative')

      return settled(effect, 'confirmed_absent', proofOutcome('absent', transition.proof), transition.now)
    }

    case 'record_unknown': {
      if (effect.state === 'unknown') return effect
      assertCurrentReservation(effect, transition.reservation, transition.expectedResourceVersion)

      if (effect.state !== 'executing' && effect.state !== 'reconciling')
        throw new ExternalEffectInvariantError(
          'EFFECT_EXECUTION_ALREADY_SETTLED',
          'Only an in-flight effect can become unknown'
        )
      assertReservationLive(transition.reservation, transition.now)

      return settled(effect, 'unknown', { kind: 'unknown', reasonCode: transition.reasonCode }, transition.now)
    }

    case 'begin_reconciliation': {
      if (effect.state !== 'unknown' && effect.state !== 'manual')
        throw new ExternalEffectInvariantError(
          'RECONCILIATION_REQUIRED',
          'Only unknown or manual effects may reconcile'
        )
      assertResourceVersion(effect, transition.expectedResourceVersion)
      assertBefore(
        effect.reconcileBy,
        transition.now,
        'RECONCILIATION_DEADLINE_EXPIRED',
        'The reconciliation deadline has passed'
      )

      if (transition.reservation.externalEffectId !== effect.id || transition.reservation.phase !== 'reconciling')
        throw new ExternalEffectInvariantError(
          'EFFECT_RESERVATION_FENCE_MISMATCH',
          'Reconciliation reservation is invalid'
        )
      assertReservationLive(transition.reservation, transition.now)

      return {
        ...effect,
        state: 'reconciling',
        resourceVersion: effect.resourceVersion + 1,
        currentReservationId: transition.reservation.id,
        reservationExpiresAt: transition.reservation.expiresAt,
        reconciliationCount: effect.reconciliationCount + 1,
        outcome: null,
        lastReasonCode: null
      }
    }

    case 'record_lookup': {
      assertCurrentReservation(effect, transition.reservation, transition.expectedResourceVersion)
      assertOpenReservation(transition.reservation, 'reconciling')
      assertReservationLive(transition.reservation, transition.now)

      if (effect.state !== 'reconciling')
        throw new ExternalEffectInvariantError('RECONCILIATION_REQUIRED', 'A lookup requires a reconciling effect')

      if (transition.proof.classification === 'one_matching') {
        assertProof(effect, transition.proof, 'one_matching')

        return settled(effect, 'confirmed_applied', proofOutcome('applied', transition.proof), transition.now)
      }

      if (transition.proof.classification === 'none_authoritative') {
        assertProof(effect, transition.proof, 'none_authoritative')

        return settled(effect, 'confirmed_absent', proofOutcome('absent', transition.proof), transition.now)
      }

      const expired = new Date(transition.now).getTime() >= new Date(effect.reconcileBy).getTime()

      return settled(
        effect,
        expired ? 'manual' : 'unknown',
        {
          kind: expired ? 'manual' : 'unknown',
          reasonCode: expired ? 'RECONCILIATION_DEADLINE_EXPIRED' : 'RECONCILIATION_AMBIGUOUS'
        },
        transition.now
      )
    }

    case 'prepare_retry': {
      if (effect.state !== 'confirmed_absent')
        throw new ExternalEffectInvariantError(
          'SAFE_RETRY_PROHIBITED',
          'Only an authoritative absent proof permits a new write reservation'
        )
      assertResourceVersion(effect, transition.expectedResourceVersion)

      if (
        transition.reservation.externalEffectId !== effect.id ||
        transition.reservation.attempt <= effect.attemptCount
      )
        throw new ExternalEffectInvariantError(
          'EFFECT_RESERVATION_FENCE_MISMATCH',
          'Retry must use a fresh reservation attempt'
        )
      assertBefore(
        effect.executeBy,
        transition.now,
        'EXTERNAL_EFFECT_DEADLINE_EXPIRED',
        'The provider execution deadline has passed'
      )

      return {
        ...effect,
        state: 'prepared',
        resourceVersion: effect.resourceVersion + 1,
        currentReservationId: transition.reservation.id,
        reservationExpiresAt: transition.reservation.expiresAt,
        attemptCount: transition.reservation.attempt,
        outcome: null,
        lastReasonCode: null
      }
    }

    case 'manual': {
      if (effect.state === 'confirmed_applied' || effect.state === 'confirmed_absent') return effect
      assertResourceVersion(effect, transition.expectedResourceVersion)

      if (transition.reservation !== undefined)
        assertCurrentReservation(effect, transition.reservation, transition.expectedResourceVersion)

      return settled(effect, 'manual', { kind: 'manual', reasonCode: transition.reasonCode }, transition.now)
    }
  }
}

type EffectIntentTransition =
  | { readonly kind: 'claim'; readonly reservation: EffectReservation; readonly expectedResourceVersion: number }
  | {
      readonly kind: 'begin_executing'
      readonly reservation: EffectReservation
      readonly expectedResourceVersion: number
    }
  | { readonly kind: 'applied'; readonly reservation: EffectReservation; readonly expectedResourceVersion: number }
  | { readonly kind: 'retryable'; readonly reservation: EffectReservation; readonly expectedResourceVersion: number }
  | {
      readonly kind: 'record_unknown'
      readonly reservation: EffectReservation
      readonly expectedResourceVersion: number
      readonly reasonCode: string
    }
  | { readonly kind: 'blocked'; readonly expectedResourceVersion: number; readonly reasonCode: string }

function assertIntentReservation(
  intent: EffectIntent,
  reservation: EffectReservation,
  expectedResourceVersion: number
) {
  if (
    reservation.effectIntentId !== intent.id ||
    intent.currentReservationId !== reservation.id ||
    intent.resourceVersion !== expectedResourceVersion
  )
    throw new ExternalEffectInvariantError(
      'EFFECT_RESERVATION_FENCE_MISMATCH',
      'Reservation is not current for this intent'
    )
}

export function transitionEffectIntent(intent: EffectIntent, transition: EffectIntentTransition): EffectIntent {
  switch (transition.kind) {
    case 'claim':
      if (intent.publicationStatus !== 'pending' && intent.publicationStatus !== 'retryable')
        throw new ExternalEffectInvariantError(
          intent.publicationStatus === 'unknown' ? 'SAFE_RETRY_PROHIBITED' : 'EFFECT_EXECUTION_ALREADY_SETTLED',
          'Only pending or pre-execution retryable intents may be claimed'
        )

      if (transition.reservation.effectIntentId !== intent.id || transition.reservation.phase !== 'claimed')
        throw new ExternalEffectInvariantError(
          'EFFECT_RESERVATION_FENCE_MISMATCH',
          'Intent claim reservation is invalid'
        )
      assertResourceVersion(intent, transition.expectedResourceVersion)

      return {
        ...intent,
        publicationStatus: 'claimed',
        resourceVersion: intent.resourceVersion + 1,
        attemptCount: transition.reservation.attempt,
        currentReservationId: transition.reservation.id,
        lastReasonCode: null
      }
    case 'begin_executing':
      assertIntentReservation(intent, transition.reservation, transition.expectedResourceVersion)

      if (intent.publicationStatus !== 'claimed' || transition.reservation.phase !== 'executing')
        throw new ExternalEffectInvariantError(
          'EFFECT_RESERVATION_FENCE_MISMATCH',
          'Intent is not claimed for execution'
        )

      return { ...intent, publicationStatus: 'executing', resourceVersion: intent.resourceVersion + 1 }
    case 'applied':
      if (intent.publicationStatus === 'applied') return intent
      assertIntentReservation(intent, transition.reservation, transition.expectedResourceVersion)

      if (intent.publicationStatus !== 'executing')
        throw new ExternalEffectInvariantError(
          'EFFECT_EXECUTION_ALREADY_SETTLED',
          'Only executing intents may settle applied'
        )

      return {
        ...intent,
        publicationStatus: 'applied',
        resourceVersion: intent.resourceVersion + 1,
        currentReservationId: null,
        lastReasonCode: null
      }
    case 'retryable':
      if (intent.publicationStatus !== 'claimed')
        throw new ExternalEffectInvariantError(
          'SAFE_RETRY_PROHIBITED',
          'An intent is retryable only before target execution'
        )
      assertIntentReservation(intent, transition.reservation, transition.expectedResourceVersion)

      return {
        ...intent,
        publicationStatus: 'retryable',
        resourceVersion: intent.resourceVersion + 1,
        currentReservationId: null,
        lastReasonCode: null
      }
    case 'record_unknown':
      assertIntentReservation(intent, transition.reservation, transition.expectedResourceVersion)

      if (intent.publicationStatus !== 'executing')
        throw new ExternalEffectInvariantError(
          'EFFECT_EXECUTION_ALREADY_SETTLED',
          'Only an executing intent may become unknown'
        )

      return {
        ...intent,
        publicationStatus: 'unknown',
        resourceVersion: intent.resourceVersion + 1,
        currentReservationId: null,
        lastReasonCode: transition.reasonCode
      }
    case 'blocked':
      assertResourceVersion(intent, transition.expectedResourceVersion)

      if (intent.publicationStatus === 'applied') return intent

      return {
        ...intent,
        publicationStatus: 'blocked',
        resourceVersion: intent.resourceVersion + 1,
        currentReservationId: null,
        lastReasonCode: transition.reasonCode
      }
  }
}

function assertResourceVersion(
  value: Pick<ExternalEffect, 'resourceVersion'> | Pick<EffectIntent, 'resourceVersion'>,
  expected: number
) {
  if (value.resourceVersion !== expected)
    throw new ExternalEffectInvariantError('RESOURCE_VERSION_CONFLICT', 'The resource version is stale')
}
