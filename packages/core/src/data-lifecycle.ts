import * as Schema from 'effect/Schema'
import type { JsonValue } from './runtime-type'
import * as RuntimeType from './runtime-type'
import { ActorType, Id, Timestamp } from './common'
import { canonicalSha256 } from './loop-version'

const DataLifecycleContractVersion = Schema.Literal('data-lifecycle.v1')

type DataLifecycleContractVersion = (typeof DataLifecycleContractVersion)['Type']

const DataLifecycleSubjectKinds = ['workspace', 'team', 'task', 'runner', 'runner_replica'] as const

export type DataLifecycleSubjectKind = (typeof DataLifecycleSubjectKinds)[number]

export const DataLifecycleStates = [
  'active',
  'requested',
  'draining',
  'export_evaluated',
  'erased',
  'tombstoned',
  'blocked_by_hold',
  'residue_unknown',
  'rejected',
  'canceled'
] as const

export type DataLifecycleState = (typeof DataLifecycleStates)[number]

const DataLifecycleContainedStates = [
  'draining',
  'export_evaluated',
  'erased',
  'tombstoned',
  'blocked_by_hold',
  'residue_unknown'
] as const

const DataLifecycleDispositions = ['retain', 'erase', 'tombstone'] as const

export type DataLifecycleDisposition = (typeof DataLifecycleDispositions)[number]

const DataLifecycleHoldStatuses = ['active', 'released', 'superseded'] as const

export type DataLifecycleHoldStatus = (typeof DataLifecycleHoldStatuses)[number]

const DataLifecycleCaseHoldStatuses = ['none', 'active', 'released'] as const

export type DataLifecycleCaseHoldStatus = (typeof DataLifecycleCaseHoldStatuses)[number]

const DataLifecycleResidueDispositions = ['deleted', 'quarantined', 'retained_until', 'unknown'] as const

export type DataLifecycleResidueDisposition = (typeof DataLifecycleResidueDispositions)[number]

export const DataLifecycleSubjectKind = Schema.Union([
  Schema.Literal('workspace'),
  Schema.Literal('team'),
  Schema.Literal('task'),
  Schema.Literal('runner'),
  Schema.Literal('runner_replica')
])

export const DataLifecycleState = Schema.Union([
  Schema.Literal('active'),
  Schema.Literal('requested'),
  Schema.Literal('draining'),
  Schema.Literal('export_evaluated'),
  Schema.Literal('erased'),
  Schema.Literal('tombstoned'),
  Schema.Literal('blocked_by_hold'),
  Schema.Literal('residue_unknown'),
  Schema.Literal('rejected'),
  Schema.Literal('canceled')
])

export const DataLifecycleDisposition = Schema.Union([
  Schema.Literal('retain'),
  Schema.Literal('erase'),
  Schema.Literal('tombstone')
])

export const DataLifecycleHoldStatus = Schema.Union([
  Schema.Literal('active'),
  Schema.Literal('released'),
  Schema.Literal('superseded')
])

export const DataLifecycleCaseHoldStatus = Schema.Union([
  Schema.Literal('none'),
  Schema.Literal('active'),
  Schema.Literal('released')
])

export const DataLifecycleResidueDisposition = Schema.Union([
  Schema.Literal('deleted'),
  Schema.Literal('quarantined'),
  Schema.Literal('retained_until'),
  Schema.Literal('unknown')
])

const Sha256 = Schema.String.check(Schema.isPattern(new RegExp('^[a-f0-9]{64}$', 'u')))

const SafeText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000))

const DataLifecycleActorRef = Schema.Struct({
  actorType: ActorType,
  actorId: Id,
  delegatedByUserId: Schema.optionalKey(Id)
})

type DataLifecycleActorRef = (typeof DataLifecycleActorRef)['Type']

export const DataLifecycleCase = Schema.Struct({
  contractVersion: DataLifecycleContractVersion,
  id: Id,
  subjectKind: DataLifecycleSubjectKind,
  subjectId: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  requestedDisposition: DataLifecycleDisposition,
  policyDigest: Sha256,
  state: DataLifecycleState,
  holdStatus: DataLifecycleCaseHoldStatus,
  resourceVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  containmentVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  exportManifestId: Schema.optionalKey(Id),
  erasureId: Schema.optionalKey(Id),
  tombstoneId: Schema.optionalKey(Id),
  residueUnknown: Schema.Boolean,
  owner: DataLifecycleActorRef,
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export type DataLifecycleCase = (typeof DataLifecycleCase)['Type']

export const DataLifecycleRequest = Schema.Struct({
  subjectKind: DataLifecycleSubjectKind,
  subjectId: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  requestedDisposition: DataLifecycleDisposition,
  policyDigest: Sha256,
  reasonClass: SafeText,
  expectedResourceVersion: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))
})

export type DataLifecycleRequest = (typeof DataLifecycleRequest)['Type']

export const DataLifecycleHoldRequest = Schema.Struct({
  scopeKind: DataLifecycleSubjectKind,
  scopeRef: Id,
  categories: Schema.Array(SafeText).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  authorityRef: SafeText,
  reasonClass: SafeText,
  reviewAt: Timestamp,
  policyDigest: Sha256
})

export type DataLifecycleHoldRequest = (typeof DataLifecycleHoldRequest)['Type']

export const DataLifecycleHold = Schema.Struct({
  contractVersion: DataLifecycleContractVersion,
  id: Id,
  caseId: Id,
  scopeKind: DataLifecycleSubjectKind,
  scopeRef: Id,
  categories: Schema.Array(SafeText).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  authorityRef: SafeText,
  reasonClass: SafeText,
  openedAt: Timestamp,
  reviewAt: Timestamp,
  releasedAt: Schema.optionalKey(Timestamp),
  policyDigest: Sha256,
  actor: DataLifecycleActorRef,
  status: DataLifecycleHoldStatus
})

export type DataLifecycleHold = (typeof DataLifecycleHold)['Type']

const DataLifecycleOmission = Schema.Struct({
  category: SafeText,
  reason: Schema.Union([
    Schema.Literal('authorization'),
    Schema.Literal('redaction'),
    Schema.Literal('retention'),
    Schema.Literal('legal_hold'),
    Schema.Literal('raw_local'),
    Schema.Literal('provider_owned'),
    Schema.Literal('derived')
  ])
})

export const DataLifecycleExportManifest = Schema.Struct({
  contractVersion: DataLifecycleContractVersion,
  id: Id,
  caseId: Id,
  subjectKind: DataLifecycleSubjectKind,
  subjectId: Id,
  workspaceId: Id,
  policyDigest: Sha256,
  memberDigests: Schema.Array(Sha256).check(Schema.isMaxLength(100_000)),
  omissions: Schema.Array(DataLifecycleOmission).check(Schema.isMaxLength(1_000)),
  manifestDigest: Sha256,
  createdAt: Timestamp,
  actor: DataLifecycleActorRef
})

export type DataLifecycleExportManifest = (typeof DataLifecycleExportManifest)['Type']

export const DataLifecycleExportRequest = Schema.Struct({
  memberDigests: Schema.Array(Sha256).check(Schema.isMaxLength(100_000)),
  omissions: Schema.Array(DataLifecycleOmission).check(Schema.isMaxLength(1_000))
})

export type DataLifecycleExportRequest = (typeof DataLifecycleExportRequest)['Type']

export const DataLifecycleErasure = Schema.Struct({
  id: Id,
  caseId: Id,
  status: Schema.Union([
    Schema.Literal('requested'),
    Schema.Literal('blocked_by_hold'),
    Schema.Literal('approved'),
    Schema.Literal('completed'),
    Schema.Literal('provider_owned_nonclaim')
  ]),
  reasonClass: SafeText,
  policyDigest: Sha256,
  holdSummary: SafeText,
  finalRedactionEpoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  tombstoneId: Schema.optionalKey(Id),
  providerOwnedNonclaim: Schema.Boolean,
  actor: Schema.optionalKey(DataLifecycleActorRef),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export type DataLifecycleErasure = (typeof DataLifecycleErasure)['Type']

export const DataLifecycleResidueResource = Schema.Struct({
  resourceKind: SafeText,
  resourceRef: SafeText,
  disposition: DataLifecycleResidueDisposition,
  retainedUntil: Schema.optionalKey(Timestamp),
  ownerRef: Schema.optionalKey(SafeText),
  policyDigest: Sha256,
  nextCheckAt: Schema.optionalKey(Timestamp),
  receiptDigest: Schema.optionalKey(Sha256)
})

export type DataLifecycleResidueResource = (typeof DataLifecycleResidueResource)['Type']

export const DataLifecycleResidueRequest = Schema.Struct({
  resources: Schema.Array(DataLifecycleResidueResource).check(Schema.isMinLength(1), Schema.isMaxLength(10_000))
})

export type DataLifecycleResidueRequest = (typeof DataLifecycleResidueRequest)['Type']

export const DataLifecycleTombstone = Schema.Struct({
  contractVersion: DataLifecycleContractVersion,
  id: Id,
  caseId: Id,
  subjectKind: DataLifecycleSubjectKind,
  subjectId: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  taskId: Schema.optionalKey(Id),
  priorSafeDigest: Schema.optionalKey(Sha256),
  finalRedactionEpoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  disposition: DataLifecycleDisposition,
  erasureReasonClass: SafeText,
  retentionPolicyDigest: Sha256,
  holdSummary: SafeText,
  residueDisposition: Schema.optionalKey(DataLifecycleResidueDisposition),
  createdAt: Timestamp,
  eventRef: Id
})

export type DataLifecycleTombstone = (typeof DataLifecycleTombstone)['Type']

const allowedTransitions = {
  active: ['requested'],
  requested: ['active', 'draining', 'residue_unknown', 'rejected', 'canceled'],
  draining: ['export_evaluated', 'blocked_by_hold', 'residue_unknown'],
  export_evaluated: ['erased', 'tombstoned', 'blocked_by_hold', 'residue_unknown'],
  blocked_by_hold: ['export_evaluated', 'residue_unknown'],
  residue_unknown: ['draining'],
  erased: [],
  tombstoned: [],
  rejected: [],
  canceled: []
} satisfies Readonly<Record<DataLifecycleState, readonly DataLifecycleState[]>>

export function isDataLifecycleTransitionAllowed(from: DataLifecycleState, to: DataLifecycleState): boolean {
  return allowedTransitions[from].some(candidate => candidate === to)
}

export function assertDataLifecycleTransition(from: DataLifecycleState, to: DataLifecycleState): void {
  if (!isDataLifecycleTransitionAllowed(from, to)) throw new Error('LIFECYCLE_TRANSITION_NOT_ALLOWED')
}

export function isDataLifecycleSecurityContained(state: DataLifecycleState): boolean {
  return RuntimeType.isOneOf(DataLifecycleContainedStates, state)
}

export function lifecycleRequestDigest(input: {
  readonly subjectKind: DataLifecycleSubjectKind
  readonly subjectId: string
  readonly workspaceId: string
  readonly teamId?: string
  readonly requestedDisposition: DataLifecycleDisposition
  readonly policyDigest: string
  readonly reasonClass: string
}) {
  return canonicalSha256({
    subjectKind: input.subjectKind,
    subjectId: input.subjectId,
    workspaceId: input.workspaceId,
    teamId: input.teamId ?? null,
    requestedDisposition: input.requestedDisposition,
    policyDigest: input.policyDigest,
    reasonClass: input.reasonClass
  })
}

const lifecycleUnsafeKey =
  /(?:raw|secret|token|password|credential|authorization|cookie|stdout|stderr|transcript|diff|source|url|uri)/i

const lifecycleUnsafeValue = /(?:Bearer\s+\S+|(?:sk|ghp|glpat)-[A-Za-z0-9_-]{8,}|https?:\/\/\S+)/i

export function assertSafeDataLifecycleText(value: string, path = 'text'): void {
  if (!RuntimeType.isString(value) || value.length === 0) throw new Error('LIFECYCLE_TEXT_REQUIRED')

  if (value.length > 4000) throw new Error('LIFECYCLE_TEXT_TOO_LARGE')

  if (lifecycleUnsafeValue.test(value)) throw new Error(`LIFECYCLE_UNSAFE_METADATA:${path}`)
}

export function assertSafeDataLifecycleMetadata<ValueType>(value: ValueType, path = 'metadata'): void {
  if (Array.isArray(value)) {
    if (value.length > 200) throw new Error('LIFECYCLE_METADATA_TOO_LARGE')

    for (const [index, item] of value.entries()) assertSafeDataLifecycleMetadata(item, `${path}.${index}`)

    return
  }

  if (value !== null && RuntimeType.isObject(value)) {
    if (!isLifecycleMetadataObject(value)) throw new Error('LIFECYCLE_METADATA_INVALID')
    const entries = Object.entries(value)

    if (entries.length > 200) throw new Error('LIFECYCLE_METADATA_TOO_LARGE')

    for (const [key, item] of entries) {
      if (lifecycleUnsafeKey.test(key)) throw new Error(`LIFECYCLE_UNSAFE_METADATA:${path}.${key}`)
      assertSafeDataLifecycleMetadata(item, `${path}.${key}`)
    }

    return
  }

  if (RuntimeType.isString(value) && lifecycleUnsafeValue.test(value))
    throw new Error(`LIFECYCLE_UNSAFE_METADATA:${path}`)
}

type LifecycleMetadataObject = { readonly [key: string]: JsonValue }

function isLifecycleMetadataObject<ValueObject extends object>(
  value: ValueObject
): value is ValueObject & LifecycleMetadataObject {
  return !Array.isArray(value)
}
