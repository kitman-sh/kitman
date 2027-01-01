import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { digestSha256 } from './crypto'
import { EmbedderSpaceKey, MaxEmbedderDimensions, RunnerEmbedderRoute } from './runner'
import { parseDate } from './time'

/** Canonical `Embedder space` identifier: sha256 of canonical `(model, revision, dimensions)`. */
export function embedderSpaceKey(space: {
  readonly model: string
  readonly revision: string
  readonly dimensions: number
}): string {
  return digestSha256(
    JSON.stringify({ model: space.model, revision: space.revision, dimensions: space.dimensions }),
    'hex'
  )
}

export const EmbedderState = Schema.Literals(['backfilling', 'active', 'retired'])

export type EmbedderState = (typeof EmbedderState)['Type']

export const EmbeddingSourceStatus = Schema.Literals(['pending', 'active', 'stale', 'failed'])

export type EmbeddingSourceStatus = (typeof EmbeddingSourceStatus)['Type']

export const EmbeddingUsagePurpose = Schema.Literals(['index', 'query'])

export type EmbeddingUsagePurpose = (typeof EmbeddingUsagePurpose)['Type']

export const WorkspaceEmbedderRunnerStatus = Schema.Literals(['online', 'no_runner_online'])

export type WorkspaceEmbedderRunnerStatus = (typeof WorkspaceEmbedderRunnerStatus)['Type']

export { describeEmbedderRoute, EmbedderOptOutDisclosure, EmbedderQueryDisclosure } from './embedder-disclosure'

/** One Runner that reports a catalogued Embedder space for a Workspace. */
export const WorkspaceEmbedderRunner = Schema.Struct({
  runnerId: Id,
  runnerName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  online: Schema.Boolean,
  routes: Schema.Array(RunnerEmbedderRoute)
})

export type WorkspaceEmbedderRunner = (typeof WorkspaceEmbedderRunner)['Type']

/** Non-secret disclosure of what text is sent for a selected Embedder space and to which Runner routes. */
export const EmbedderDisclosure = Schema.Struct({
  /** Source kinds the active EmbeddingSourceRegistry enqueues. */
  sourceKinds: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  /** Whether text people type into search is sent to embed the query. */
  searchQueriesSent: Schema.Boolean,
  /** Reporting Runners for the selected space (all for Workspace view; eligible Runners only for Team view). */
  runners: Schema.Array(WorkspaceEmbedderRunner),
  /** Plain-language reminder that switching off stops new sends, not text already sent. */
  optOutNote: Schema.String.check(Schema.isMinLength(1))
})

export type EmbedderDisclosure = (typeof EmbedderDisclosure)['Type']

/** A Private Team that has opted out of embedding, visible only to callers allowed to see that Team. */
export const EmbedderOptedOutTeam = Schema.Struct({
  teamId: Id,
  teamName: Schema.String.check(Schema.isMinLength(1)),
  teamKey: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

export type EmbedderOptedOutTeam = (typeof EmbedderOptedOutTeam)['Type']

/** One catalogued Embedder space for a Workspace, with the Runners reporting it and their routes. */
export const WorkspaceEmbedderSpace = Schema.Struct({
  spaceKey: EmbedderSpaceKey,
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  revision: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  dimensions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MaxEmbedderDimensions)),
  firstSeenAt: Timestamp,
  lastSeenAt: Timestamp,
  runnerCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  onlineRunnerCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  runnerStatus: WorkspaceEmbedderRunnerStatus,
  routes: Schema.Array(RunnerEmbedderRoute),
  runners: Schema.Array(WorkspaceEmbedderRunner)
})

export type WorkspaceEmbedderSpace = (typeof WorkspaceEmbedderSpace)['Type']

/** The Embedder space currently selected by a Workspace. */
export const WorkspaceEmbedderSelection = Schema.Struct({
  embedderId: Id,
  spaceKey: EmbedderSpaceKey,
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  revision: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  dimensions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MaxEmbedderDimensions)),
  state: EmbedderState,
  onlineRunnerCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  runnerStatus: WorkspaceEmbedderRunnerStatus,
  savedBy: Schema.String.check(Schema.isMinLength(1)),
  savedAt: Timestamp
})

export type WorkspaceEmbedderSelection = (typeof WorkspaceEmbedderSelection)['Type']

/** A Workspace's Embedder setting (`selected: null` means `none`) alongside its catalogue of reported spaces. */
export const WorkspaceEmbedder = Schema.Struct({
  selected: Schema.NullOr(WorkspaceEmbedderSelection),
  spaces: Schema.Array(WorkspaceEmbedderSpace),
  disclosure: EmbedderDisclosure,
  optedOutPrivateTeams: Schema.Array(EmbedderOptedOutTeam)
})

export type WorkspaceEmbedder = (typeof WorkspaceEmbedder)['Type']

/** A Team's embedder disclosure and opt-out state (opt-out applies to Private Teams only). */
export const TeamEmbedder = Schema.Struct({
  teamId: Id,
  visibility: Schema.Literals(['workspace', 'private']),
  optedOut: Schema.Boolean,
  canChangeOptOut: Schema.Boolean,
  selected: Schema.NullOr(WorkspaceEmbedderSelection),
  disclosure: EmbedderDisclosure
})

export type TeamEmbedder = (typeof TeamEmbedder)['Type']

/** Sets a Private Team's embedding opt-out flag (`true` opts out and deletes stored vectors/statuses). */
export const TeamEmbedderSet = Schema.Struct({
  optedOut: Schema.Boolean
})

export type TeamEmbedderSet = (typeof TeamEmbedderSet)['Type']

/** Sets the Workspace Embedder to a catalogued `spaceKey`, or `null` for `none`. */
export const WorkspaceEmbedderSet = Schema.Struct({
  spaceKey: Schema.NullOr(EmbedderSpaceKey)
})

export type WorkspaceEmbedderSet = (typeof WorkspaceEmbedderSet)['Type']

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const EmbedderUsageDayPattern = /^\d{4}-\d{2}-\d{2}$/u

export const EmbedderUsageDay = Schema.String.check(Schema.isPattern(EmbedderUsageDayPattern))

/** Returns `true` when `value` is a real calendar date formatted as `YYYY-MM-DD`. */
export function isValidEmbedderUsageDay(value: string): boolean {
  if (!EmbedderUsageDayPattern.test(value)) return false

  const parsed = parseDate(`${value}T00:00:00.000Z`)

  return parsed !== undefined && parsed.toISOString().slice(0, 10) === value
}

/** Authorized `embedding_sources` counts across the four lifecycle statuses. */
export const EmbedderStatusCounts = Schema.Struct({
  pending: NonNegativeInt,
  active: NonNegativeInt,
  stale: NonNegativeInt,
  failed: NonNegativeInt,
  total: NonNegativeInt
})

export type EmbedderStatusCounts = (typeof EmbedderStatusCounts)['Type']

/** Authorized `embedding_sources` counts for one source kind (`source_type`). */
export const EmbedderSourceStatusCount = Schema.Struct({
  sourceType: Schema.String.check(Schema.isMinLength(1)),
  ...EmbedderStatusCounts.fields
})

export type EmbedderSourceStatusCount = (typeof EmbedderSourceStatusCount)['Type']

export const EmbedderKindEnumerationState = Schema.Literals(['pending', 'in_progress', 'completed'])

export type EmbedderKindEnumerationState = (typeof EmbedderKindEnumerationState)['Type']

/** Per-kind enumeration progress from `embedder_kind_enumerations`, without exposing raw source-id cursors. */
export const EmbedderKindEnumeration = Schema.Struct({
  kind: Schema.String.check(Schema.isMinLength(1)),
  status: EmbedderKindEnumerationState,
  completed: Schema.Boolean,
  completedAt: Schema.NullOr(Timestamp)
})

export type EmbedderKindEnumeration = (typeof EmbedderKindEnumeration)['Type']

/** Authorized status snapshot for one non-retired Workspace Embedder (`active` or `backfilling`). */
export const WorkspaceEmbedderInstanceStatus = Schema.Struct({
  embedderId: Id,
  spaceKey: EmbedderSpaceKey,
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  revision: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  dimensions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MaxEmbedderDimensions)),
  state: Schema.Literals(['active', 'backfilling']),
  onlineRunnerCount: NonNegativeInt,
  runnerOnline: Schema.Boolean,
  runnerStatus: WorkspaceEmbedderRunnerStatus,
  counts: EmbedderStatusCounts,
  byKind: Schema.Array(EmbedderSourceStatusCount),
  enumerations: Schema.Array(EmbedderKindEnumeration)
})

export type WorkspaceEmbedderInstanceStatus = (typeof WorkspaceEmbedderInstanceStatus)['Type']

/**
 * Authorized Workspace embedding status for the active and any backfilling Embedder.
 * Source counts include only `owner_team_id IS NULL` or Teams readable by the caller.
 * Failed-source details are intentionally excluded here.
 */
export const WorkspaceEmbedderStatus = Schema.Struct({
  active: Schema.NullOr(WorkspaceEmbedderInstanceStatus),
  backfilling: Schema.NullOr(WorkspaceEmbedderInstanceStatus),
  onlineRunnerCount: NonNegativeInt,
  runnerOnline: Schema.Boolean,
  runnerStatus: WorkspaceEmbedderRunnerStatus
})

export type WorkspaceEmbedderStatus = (typeof WorkspaceEmbedderStatus)['Type']

/** Kitman does not invent embedding prices; cost remains `'unknown'` until a price catalogue prices the model. */
export const EmbeddingUsageCost = Schema.Literal('unknown')

export type EmbeddingUsageCost = (typeof EmbeddingUsageCost)['Type']

export const WorkspaceEmbedderUsageQuery = Schema.Struct({
  since: Schema.optionalKey(EmbedderUsageDay)
})

export type WorkspaceEmbedderUsageQuery = (typeof WorkspaceEmbedderUsageQuery)['Type']

/** Aggregated Workspace embedding usage for one UTC day and purpose (`index` or `query`). */
export const WorkspaceEmbedderUsageRow = Schema.Struct({
  day: EmbedderUsageDay,
  purpose: EmbeddingUsagePurpose,
  requests: NonNegativeInt,
  inputTokens: NonNegativeInt,
  unreportedRequests: NonNegativeInt,
  cost: EmbeddingUsageCost
})

export type WorkspaceEmbedderUsageRow = (typeof WorkspaceEmbedderUsageRow)['Type']

export const WorkspaceEmbedderUsageTotals = Schema.Struct({
  requests: NonNegativeInt,
  inputTokens: NonNegativeInt,
  unreportedRequests: NonNegativeInt,
  cost: EmbeddingUsageCost
})

export type WorkspaceEmbedderUsageTotals = (typeof WorkspaceEmbedderUsageTotals)['Type']

/** Daily Workspace embedding token and request usage from `embedding_usage`, with cost reported as `'unknown'`. */
export const WorkspaceEmbedderUsage = Schema.Struct({
  since: Schema.NullOr(EmbedderUsageDay),
  rows: Schema.Array(WorkspaceEmbedderUsageRow),
  totals: WorkspaceEmbedderUsageTotals
})

export type WorkspaceEmbedderUsage = (typeof WorkspaceEmbedderUsage)['Type']

/** One failed embedding source re-read through its kind's `similar()` reader under the caller's access context. */
export const EmbedderFailedSource = Schema.Struct({
  embedderId: Id,
  embedderState: Schema.Literals(['active', 'backfilling']),
  sourceType: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  sourceId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  title: Schema.String.check(Schema.isMinLength(1)),
  link: Schema.String.check(Schema.isMinLength(1)),
  error: Schema.NullOr(Schema.String),
  generation: Schema.String.check(Schema.isPattern(/^\d+$/u)),
  enqueuedAt: Timestamp
})

export type EmbedderFailedSource = (typeof EmbedderFailedSource)['Type']

/** Readable failed embedding sources grouped by source kind. */
export const EmbedderFailedKindGroup = Schema.Struct({
  kind: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  sources: Schema.Array(EmbedderFailedSource)
})

export type EmbedderFailedKindGroup = (typeof EmbedderFailedKindGroup)['Type']

/**
 * Failed embedding sources visible to the caller, grouped by kind.
 * Each source is re-read through its kind's `similar()` reader; unreadable, missing, or ineligible sources are omitted.
 */
export const WorkspaceEmbedderFailed = Schema.Struct({
  canRetryAll: Schema.Boolean,
  byKind: Schema.Array(EmbedderFailedKindGroup),
  total: NonNegativeInt
})

export type WorkspaceEmbedderFailed = (typeof WorkspaceEmbedderFailed)['Type']

/** Identifies a single embedding source (`<kind>:<id>`) to retry. */
export const EmbeddingSourceTarget = Schema.Struct({
  sourceType: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  sourceId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))
})

export type EmbeddingSourceTarget = (typeof EmbeddingSourceTarget)['Type']

/**
 * Requests retrying failed embedding sources.
 * Omit `source` to retry every failed source in the Workspace (owner/admin only).
 * Provide `source` to retry one failed source (any member who can read it, or owner/admin).
 */
export const WorkspaceEmbedderRetryInput = Schema.Struct({
  source: Schema.optionalKey(EmbeddingSourceTarget)
})

export type WorkspaceEmbedderRetryInput = (typeof WorkspaceEmbedderRetryInput)['Type']

/** Outcome counts from retrying failed embedding sources. */
export const WorkspaceEmbedderRetryResult = Schema.Struct({
  requeued: NonNegativeInt,
  removed: NonNegativeInt,
  skipped: NonNegativeInt
})

export type WorkspaceEmbedderRetryResult = (typeof WorkspaceEmbedderRetryResult)['Type']

export const EmbeddingSourceItem = Schema.Struct({
  sourceType: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  sourceId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  generation: Schema.String.check(Schema.isPattern(/^\d+$/u))
})

export type EmbeddingSourceItem = (typeof EmbeddingSourceItem)['Type']

export const EmbeddingSliceMeta = Schema.Struct({
  sliceKind: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  sliceId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  contentHash: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))
})

export type EmbeddingSliceMeta = (typeof EmbeddingSliceMeta)['Type']

export const EmbeddingIndexPayloadSource = Schema.Struct({
  ...EmbeddingSourceItem.fields,
  slicerVersion: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  contentHash: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  slices: Schema.optionalKey(Schema.Array(EmbeddingSliceMeta))
})

export type EmbeddingIndexPayloadSource = (typeof EmbeddingIndexPayloadSource)['Type']

export const EmbeddingIndexPayload = Schema.Struct({
  purpose: Schema.Literal('index'),
  embedderId: Id,
  spaceKey: EmbedderSpaceKey,
  sources: Schema.Array(EmbeddingIndexPayloadSource)
})

export type EmbeddingIndexPayload = (typeof EmbeddingIndexPayload)['Type']

export const EmbeddingQueryPayload = Schema.Struct({
  purpose: Schema.Literal('query'),
  embedderId: Id,
  spaceKey: EmbedderSpaceKey,
  /** Query text is held only until the unit settles, expires, or is canceled, when this field is cleared. */
  query: Schema.optionalKey(Schema.String),
  /** Ephemeral query vector written on completion for cross-replica polling and cleared on read. */
  resultVector: Schema.optionalKey(Schema.Array(Schema.Finite))
})

export type EmbeddingQueryPayload = (typeof EmbeddingQueryPayload)['Type']

export const EmbeddingWorkUnitPayload = Schema.Union([EmbeddingIndexPayload, EmbeddingQueryPayload])

export type EmbeddingWorkUnitPayload = (typeof EmbeddingWorkUnitPayload)['Type']

export const EmbeddingSliceText = Schema.Struct({
  ...EmbeddingSliceMeta.fields,
  text: Schema.String
})

export type EmbeddingSliceText = (typeof EmbeddingSliceText)['Type']

export const EmbeddingClaimSource = Schema.Struct({
  ...EmbeddingSourceItem.fields,
  slices: Schema.Array(EmbeddingSliceText)
})

export type EmbeddingClaimSource = (typeof EmbeddingClaimSource)['Type']

export const EmbeddingClaimInput = Schema.Struct({
  runnerReplicaId: Id,
  spaceKeys: Schema.Array(EmbedderSpaceKey).check(Schema.isMaxLength(50)),
  maxInputs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  leaseDurationSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(3600))
  )
})

export type EmbeddingClaimInput = (typeof EmbeddingClaimInput)['Type']

export const EmbeddingClaimUnit = Schema.Struct({
  id: Id,
  workspaceId: Id,
  teamId: Schema.NullOr(Id),
  embedderId: Id,
  spaceKey: EmbedderSpaceKey,
  dimensions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MaxEmbedderDimensions)),
  purpose: EmbeddingUsagePurpose,
  fencingToken: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  leaseId: Id,
  leaseExpiresAt: Timestamp,
  sources: Schema.optionalKey(Schema.Array(EmbeddingClaimSource)),
  query: Schema.optionalKey(Schema.String)
})

export type EmbeddingClaimUnit = (typeof EmbeddingClaimUnit)['Type']

export const EmbeddingClaimResult = Schema.Struct({
  workUnit: Schema.optionalKey(EmbeddingClaimUnit)
})

export type EmbeddingClaimResult = (typeof EmbeddingClaimResult)['Type']

export const EmbeddingResultItem = Schema.Struct({
  sourceType: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  sourceId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  sliceId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  vector: Schema.Array(Schema.Finite)
})

export type EmbeddingResultItem = (typeof EmbeddingResultItem)['Type']

export const EmbeddingRefusedItem = Schema.Struct({
  sourceType: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  sourceId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))
})

export type EmbeddingRefusedItem = (typeof EmbeddingRefusedItem)['Type']

export const EmbeddingUsageReport = Schema.Struct({
  inputTokens: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

export type EmbeddingUsageReport = (typeof EmbeddingUsageReport)['Type']

export const EmbeddingErrorCode = Schema.Literals(['rate_limited', 'unavailable', 'too_large'])

export type EmbeddingErrorCode = (typeof EmbeddingErrorCode)['Type']

export const EmbeddingErrorReport = Schema.Struct({
  code: EmbeddingErrorCode,
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))
})

export type EmbeddingErrorReport = (typeof EmbeddingErrorReport)['Type']

export const EmbeddingCompleteInput = Schema.Struct({
  unitId: Id,
  fencingToken: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  results: Schema.Array(EmbeddingResultItem),
  refused: Schema.Array(EmbeddingRefusedItem),
  usage: Schema.NullOr(EmbeddingUsageReport),
  error: Schema.optionalKey(EmbeddingErrorReport)
})

export type EmbeddingCompleteInput = (typeof EmbeddingCompleteInput)['Type']

export const EmbeddingCompleteResult = Schema.Struct({
  settled: Schema.Boolean,
  status: Schema.optionalKey(Schema.Literals(['completed', 'failed'])),
  reason: Schema.optionalKey(Schema.String)
})

export type EmbeddingCompleteResult = (typeof EmbeddingCompleteResult)['Type']
