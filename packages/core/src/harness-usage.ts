import { Schema } from 'effect'

import { Timestamp } from './common'
import { HarnessWayIn } from './execution-backend'

/** A Harness has usage left in a window while it has used less than this share of it. */
export const UsageLeftBelowPercent = 95

/** One window of a Harness's usage, as its maker told the Harness. */
export const HarnessUsageWindow = Schema.Struct({
  /** How long the window is. */
  windowMinutes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(527_040)),
  usedPercent: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100)),
  resetsAt: Timestamp
})

export type HarnessUsageWindow = (typeof HarnessUsageWindow)['Type']

/** What a Runner read of its Harness's usage during an attempt: shares, windows and times alone. */
export const HarnessUsage = Schema.Struct({
  windows: Schema.Array(HarnessUsageWindow).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  readAt: Timestamp
})

export type HarnessUsage = (typeof HarnessUsage)['Type']

/** A window Kitman keeps for a Runner's Harness and model, with the login method when known. */
export const RunnerHarnessUsageEntry = Schema.Struct({
  harness: Schema.String,
  /** Empty for the Harness's own default model. */
  model: Schema.String,
  wayIn: Schema.optionalKey(HarnessWayIn),
  ...HarnessUsageWindow.fields,
  readAt: Timestamp
})

export type RunnerHarnessUsageEntry = (typeof RunnerHarnessUsageEntry)['Type']

/** What the usage asked for is signed in with; undefined where it is not known. */
export type UsageAsked = {
  readonly harness: string
  readonly model: string
  readonly wayIn?: HarnessWayIn | undefined
}

/** Whether a hold or reading kept for one way in, or for none known, counts for `asked`; one of none known counts for both. */
export const holdsUsage = (kept: UsageAsked, asked: UsageAsked) =>
  kept.harness === asked.harness &&
  kept.model === asked.model &&
  (kept.wayIn === undefined || asked.wayIn === undefined || kept.wayIn === asked.wayIn)

/**
 * Whether a Runner's Harness has usage left for `asked`: less than `UsageLeftBelowPercent` used in every window not yet
 * reset, and no hold on it. A Harness that reports nothing has usage left.
 */
export function hasUsageLeft(
  asked: UsageAsked,
  {
    readings,
    holds,
    now
  }: {
    readonly readings: readonly Omit<RunnerHarnessUsageEntry, 'readAt'>[]
    readonly holds: readonly UsageAsked[]
    readonly now: Date
  }
): boolean {
  const applies = (kept: UsageAsked) => holdsUsage(kept, asked)

  if (holds.some(applies)) return false

  return !readings.some(
    reading =>
      reading.wayIn === asked.wayIn &&
      reading.harness === asked.harness &&
      reading.model === asked.model &&
      Date.parse(reading.resetsAt) > now.getTime() &&
      reading.usedPercent >= UsageLeftBelowPercent
  )
}
