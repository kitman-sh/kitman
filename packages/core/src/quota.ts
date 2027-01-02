import * as Schema from 'effect/Schema'
import { Timestamp } from './common'
import { HarnessWayIn } from './execution-backend'
import { HarnessHoldReasons } from './loop'

export const QuotaAccountLabel = 'per Runner' as const

export const QuotaAccountIdentityUnavailable = 'unavailable' as const

export const QuotaEstimateLabel = 'estimated' as const

export const QuotaAccountIdentity = Schema.Struct({
  label: Schema.Literal(QuotaAccountLabel),
  identity: Schema.Literal(QuotaAccountIdentityUnavailable)
})

export type QuotaAccountIdentity = (typeof QuotaAccountIdentity)['Type']

export const QuotaResetEvent = Schema.Struct({
  id: Schema.String,
  runnerId: Schema.String,
  harness: Schema.String,
  /** Null for a Harness-wide hold (no model). */
  model: Schema.NullOr(Schema.String),
  reason: Schema.Literals(HarnessHoldReasons),
  reportedResetAt: Timestamp,
  reportedAt: Timestamp,
  attemptId: Schema.String
})

export type QuotaResetEvent = (typeof QuotaResetEvent)['Type']

export const QuotaCurrentHold = Schema.Struct({
  harness: Schema.String,
  /** Null for a Harness-wide hold (no model). */
  model: Schema.NullOr(Schema.String),
  wayIn: Schema.optionalKey(HarnessWayIn),
  reason: Schema.Literals(HarnessHoldReasons),
  until: Timestamp,
  quotaResetsAt: Schema.optionalKey(Timestamp)
})

export type QuotaCurrentHold = (typeof QuotaCurrentHold)['Type']

export const QuotaEstimatedWindow = Schema.Struct({
  lengthMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  label: Schema.Literal(QuotaEstimateLabel),
  gapCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
})

export type QuotaEstimatedWindow = (typeof QuotaEstimatedWindow)['Type']

export const QuotaBucketUsage = Schema.Struct({
  inputTokens: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  outputTokens: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  cachedTokens: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  totalTokens: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Sum of numeric `price.usd` Signals across readable attempts; null when none are priced. */
  priceUsd: Schema.NullOr(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  pricedAttempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  unpricedAttempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  attemptCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

export type QuotaBucketUsage = (typeof QuotaBucketUsage)['Type']

export const QuotaBucketView = Schema.Struct({
  runnerId: Schema.String,
  runnerName: Schema.String,
  harness: Schema.String,
  /** Null for a Harness-wide hold (no model). */
  model: Schema.NullOr(Schema.String),
  account: QuotaAccountIdentity,
  currentHold: Schema.NullOr(QuotaCurrentHold),
  recentResets: Schema.Array(QuotaResetEvent),
  /** Median gap between successive distinct reported resets, absent with fewer than two distinct resets. */
  estimatedWindow: Schema.NullOr(QuotaEstimatedWindow),
  /** Usage over readable attempts after the last reported reset; null when no reset has been reported. */
  usageSinceLastReset: Schema.NullOr(QuotaBucketUsage)
})

export type QuotaBucketView = (typeof QuotaBucketView)['Type']

export const QuotaViewQuery = Schema.Struct({
  teamId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  harness: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

export type QuotaViewQuery = (typeof QuotaViewQuery)['Type']

export const QuotaView = Schema.Struct({
  workspaceId: Schema.String,
  teamId: Schema.optionalKey(Schema.String),
  accountGrouping: Schema.Literal(QuotaAccountLabel),
  accountIdentity: Schema.Literal(QuotaAccountIdentityUnavailable),
  items: Schema.Array(QuotaBucketView)
})

export type QuotaView = (typeof QuotaView)['Type']

/**
 * Estimates a quota window length as the median gap between successive distinct reported reset instants.
 * Returns null when fewer than two distinct resets have been reported.
 */
export function estimateQuotaWindow(reportedResetAts: readonly (Date | string)[]): QuotaEstimatedWindow | null {
  const uniqueMs = [
    ...new Set(
      reportedResetAts.flatMap(value => {
        const ms = value instanceof Date ? value.getTime() : Date.parse(value)

        return Number.isFinite(ms) ? [ms] : []
      })
    )
  ].toSorted((a, b) => a - b)

  if (uniqueMs.length < 2) return null

  const gaps: number[] = []

  for (let index = 1; index < uniqueMs.length; index++) {
    const previous = uniqueMs[index - 1]
    const current = uniqueMs[index]

    if (previous !== undefined && current !== undefined) gaps.push(current - previous)
  }

  const sortedGaps = gaps.toSorted((a, b) => a - b)
  const mid = Math.floor(sortedGaps.length / 2)

  const median =
    sortedGaps.length % 2 === 1 ? (sortedGaps[mid] ?? 0) : ((sortedGaps[mid - 1] ?? 0) + (sortedGaps[mid] ?? 0)) / 2

  return {
    lengthMs: median,
    label: QuotaEstimateLabel,
    gapCount: sortedGaps.length
  }
}

const MINUTE_MS = 60_000

const HOUR_MS = 60 * MINUTE_MS

const DAY_MS = 24 * HOUR_MS

/** Formats an estimated quota window duration compactly for UI and CLI output. */
export function formatQuotaWindowDuration(lengthMs: number): string {
  if (!Number.isFinite(lengthMs) || lengthMs <= 0) return '0m'

  const roundedMinutes = Math.round(lengthMs / MINUTE_MS)

  if (roundedMinutes < 60) return `${Math.max(1, roundedMinutes)}m`

  const days = Math.floor(lengthMs / DAY_MS)
  const remainingHours = Math.round((lengthMs % DAY_MS) / HOUR_MS)

  if (days > 0) {
    if (remainingHours === 0) return `${days}d`

    if (remainingHours === 24) return `${days + 1}d`

    return `${days}d ${remainingHours}h`
  }

  const hours = Math.floor(lengthMs / HOUR_MS)
  const minutes = Math.round((lengthMs % HOUR_MS) / MINUTE_MS)

  if (minutes === 0) return `${hours}h`

  if (minutes === 60) return `${hours + 1}h`

  return `${hours}h ${minutes}m`
}
