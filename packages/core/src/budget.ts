import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import {
  knownBooleanFact,
  knownIntFact,
  knownNumberFact,
  unknownFact,
  type FactDefinition,
  type FactSnapshot
} from './facts'
import { ModelProfileName, ModelProfileOwner } from './model-profile'

/** The Owner of a Budget: the Workspace, or one of its Teams. */
export const BudgetOwner = ModelProfileOwner

export type BudgetOwner = (typeof BudgetOwner)['Type']

/** Lowercase slug unique per Owner (shared slug rules with Model Profiles and Classifiers). */
export const BudgetName = ModelProfileName

export type BudgetName = (typeof BudgetName)['Type']

/** Calendar UTC period over which a Budget aggregates matching attempts' `price.usd` Signals. */
export const BudgetPeriods = ['day', 'week', 'month'] as const

export const BudgetPeriod = Schema.Literals(BudgetPeriods)

export type BudgetPeriod = (typeof BudgetPeriod)['Type']

/** Optional filter restricting which StepAttempts count toward a Budget. */
export const BudgetMatch = Schema.Struct({
  agent: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  exact: Schema.optionalKey(Schema.Boolean),
  loop: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)))
})

export type BudgetMatch = (typeof BudgetMatch)['Type']

/** Strictly positive finite USD budget amount (required, no default; used as divisor for `spent_share`). */
export const BudgetAmountUsd = Schema.Finite.check(Schema.isGreaterThan(0))

export type BudgetAmountUsd = (typeof BudgetAmountUsd)['Type']

/** Live spend status for a Budget over its current calendar UTC period. */
export const BudgetStatus = Schema.Struct({
  periodStart: Timestamp,
  periodEnd: Timestamp,
  spentUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  remainingUsd: Schema.Finite,
  spentShare: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  complete: Schema.Boolean,
  unpriced: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  priced: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

export type BudgetStatus = (typeof BudgetStatus)['Type']

/** A Budget owned by a Workspace or one of its Teams, with immutable revisions. */
export const Budget = Schema.Struct({
  id: Id,
  owner: BudgetOwner,
  name: BudgetName,
  amountUsd: BudgetAmountUsd,
  period: BudgetPeriod,
  match: Schema.optionalKey(BudgetMatch),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  shadowedByTeam: Schema.optionalKey(Schema.Boolean),
  status: Schema.optionalKey(BudgetStatus),
  createdBy: Id,
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export type Budget = (typeof Budget)['Type']

export const BudgetRevisionActions = ['created', 'updated', 'deleted'] as const

export const BudgetRevisionAction = Schema.Literals(BudgetRevisionActions)

export type BudgetRevisionAction = (typeof BudgetRevisionAction)['Type']

/** An immutable revision written for every create, update, or delete of a Budget. */
export const BudgetRevision = Schema.Struct({
  id: Id,
  budgetId: Id,
  owner: BudgetOwner,
  name: BudgetName,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  action: BudgetRevisionAction,
  amountUsd: BudgetAmountUsd,
  period: BudgetPeriod,
  match: Schema.optionalKey(BudgetMatch),
  createdBy: Id,
  createdAt: Timestamp
})

export type BudgetRevision = (typeof BudgetRevision)['Type']

export const BudgetQuery = Schema.Struct({
  teamId: Schema.optionalKey(Id)
})

export type BudgetQuery = (typeof BudgetQuery)['Type']

export const BudgetList = Schema.Struct({
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  items: Schema.Array(Budget)
})

export type BudgetList = (typeof BudgetList)['Type']

export const BudgetSetInput = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  amountUsd: BudgetAmountUsd,
  period: BudgetPeriod,
  match: Schema.optionalKey(BudgetMatch)
})

export type BudgetSetInput = (typeof BudgetSetInput)['Type']

export const BudgetDeleted = Schema.Struct({
  id: Id,
  owner: BudgetOwner,
  name: BudgetName,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  deleted: Schema.Literal(true),
  createdBy: Id,
  createdAt: Timestamp
})

export type BudgetDeleted = (typeof BudgetDeleted)['Type']

export const BudgetHistory = Schema.Struct({
  budgetId: Id,
  owner: BudgetOwner,
  name: BudgetName,
  deleted: Schema.Boolean,
  items: Schema.Array(BudgetRevision)
})

export type BudgetHistory = (typeof BudgetHistory)['Type']

/** Closed set of Fact fields exposed under `budget.<name>.*`. */
export const BudgetFactFields = ['spent', 'remaining', 'spent_share', 'complete', 'unpriced'] as const

export type BudgetFactField = (typeof BudgetFactFields)[number]

const BudgetFactNamePattern = /^budget\.([a-z0-9]+(?:-[a-z0-9]+)*)\.(spent|remaining|spent_share|complete|unpriced)$/u

export interface ParsedBudgetFactName {
  readonly name: string
  readonly field: BudgetFactField
}

/** Parses a `budget.<name>.<field>` Fact name, returning `undefined` if malformed or unknown field. */
export const parseBudgetFactName = (factName: string): ParsedBudgetFactName | undefined => {
  const match = BudgetFactNamePattern.exec(factName)

  if (match === null) return undefined
  const name = match[1]
  const field = match[2]

  if (name === undefined || name.length > 80 || field === undefined) return undefined

  return {
    name,
    // SAFETY: regex capture group 2 matches exactly the BudgetFactFields union.
    field: field as BudgetFactField
  }
}

/** Returns the typed `FactDefinition` for a `budget.<name>.<field>` Fact. */
export const budgetFactDefinition = (field: BudgetFactField): FactDefinition => {
  switch (field) {
    case 'spent':
      return {
        type: 'number',
        description: 'Sum of known price.usd in the current UTC period (unknown to predicates when complete is false).'
      }
    case 'remaining':
      return {
        type: 'number',
        description: 'amountUsd minus spent in USD; may be negative (unknown to predicates when complete is false).'
      }
    case 'spent_share':
      return {
        type: 'number',
        description:
          'spent divided by amountUsd; may exceed 1 on overspend (unknown to predicates when complete is false).'
      }
    case 'complete':
      return {
        type: 'boolean',
        description: 'true when every matching attempt in the current UTC period has a known price.usd Signal.'
      }
    case 'unpriced':
      return {
        type: 'int',
        description: 'Count of matching attempts in the current UTC period with missing or unknown price.usd.'
      }
  }
}

/** Returns the companion `complete` and `unpriced` Fact names for any `budget.<name>.*` Fact. */
export const budgetFactCompanionNames = (factName: string): readonly string[] => {
  const parsed = parseBudgetFactName(factName)

  if (parsed === undefined) return []

  return [`budget.${parsed.name}.complete`, `budget.${parsed.name}.unpriced`]
}

/** Normalizes a `BudgetMatch`, stripping empty/undefined fields and ignoring `exact` without `agent`. */
export const normalizeBudgetMatch = (match: BudgetMatch | null | undefined): BudgetMatch | undefined => {
  if (match === null || match === undefined) return undefined
  const agent = match.agent?.trim()
  const loop = match.loop?.trim()
  const hasAgent = agent !== undefined && agent.length > 0
  const hasLoop = loop !== undefined && loop.length > 0

  if (!hasAgent && !hasLoop) return undefined

  return {
    ...(hasAgent ? { agent } : undefined),
    ...(hasAgent && match.exact === true ? { exact: true } : undefined),
    ...(hasLoop ? { loop } : undefined)
  }
}

/** Short human-readable summary of a Budget's match filter. */
export const formatBudgetMatch = (match: BudgetMatch | undefined): string => {
  const normalized = normalizeBudgetMatch(match)

  if (normalized === undefined) return 'all attempts'
  const parts: string[] = []

  if (normalized.agent !== undefined)
    parts.push(`agent=${normalized.agent}${normalized.exact === true ? ' (exact)' : ''}`)

  if (normalized.loop !== undefined) parts.push(`loop=${normalized.loop}`)

  return parts.join(' ')
}

export interface BudgetUtcPeriodBounds {
  readonly start: Date
  readonly end: Date
}

/**
 * Returns the half-open calendar UTC period `[start, end)` containing `at`:
 * - `day`: `[YYYY-MM-DDT00:00:00.000Z, next day 00:00:00.000Z)`
 * - `week`: ISO week starting Monday `00:00:00.000Z` UTC
 * - `month`: `[YYYY-MM-01T00:00:00.000Z, next month 1st 00:00:00.000Z)`
 */
export const budgetUtcPeriodBounds = (period: BudgetPeriod, at: Date): BudgetUtcPeriodBounds => {
  const year = at.getUTCFullYear()
  const month = at.getUTCMonth()
  const date = at.getUTCDate()

  if (period === 'day') {
    return {
      start: new Date(Date.UTC(year, month, date)),
      end: new Date(Date.UTC(year, month, date + 1))
    }
  }

  if (period === 'week') {
    const dayOfWeek = at.getUTCDay()
    const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek

    return {
      start: new Date(Date.UTC(year, month, date + diffToMonday)),
      end: new Date(Date.UTC(year, month, date + diffToMonday + 7))
    }
  }

  return {
    start: new Date(Date.UTC(year, month, 1)),
    end: new Date(Date.UTC(year, month + 1, 1))
  }
}

/**
 * Computes spend metrics for a Budget over matching attempts in its current UTC period.
 * - `spentUsd` is the sum of known `price.usd` values (`0` when no attempts exist yet).
 * - `unpriced` counts attempts whose `price.usd` Signal is missing or unknown.
 * - `complete` is `true` only when `unpriced === 0`.
 * - `remainingUsd = amountUsd - spentUsd` (may be negative; upper bound when `!complete`).
 * - `spentShare = spentUsd / amountUsd` (no upper limit; above `1` on overspend).
 */
export const computeBudgetSpend = (
  amountUsd: number,
  bounds: { readonly start: Date; readonly end: Date },
  prices: readonly (number | null | undefined)[]
): BudgetStatus => {
  let spentUsd = 0
  let priced = 0
  let unpriced = 0

  for (const price of prices) {
    if (price !== null && price !== undefined && Number.isFinite(price)) {
      spentUsd += price
      priced += 1
    } else {
      unpriced += 1
    }
  }

  const complete = unpriced === 0
  const remainingUsd = amountUsd - spentUsd
  const spentShare = spentUsd / amountUsd

  return {
    periodStart: bounds.start.toISOString(),
    periodEnd: bounds.end.toISOString(),
    spentUsd,
    remainingUsd,
    spentShare,
    complete,
    unpriced,
    priced
  }
}

/**
 * Converts a computed `BudgetStatus` into its `budget.<name>.*` Fact snapshot entries.
 * When `complete` is `false`, `spent`, `remaining`, and `spent_share` are exposed as `unknown`
 * to predicates while `complete: false` and `unpriced` remain known.
 */
export const budgetFactsForStatus = (name: string, status: BudgetStatus): FactSnapshot => ({
  [`budget.${name}.spent`]: status.complete ? knownNumberFact(status.spentUsd) : unknownFact,
  [`budget.${name}.remaining`]: status.complete ? knownNumberFact(status.remainingUsd) : unknownFact,
  [`budget.${name}.spent_share`]: status.complete ? knownNumberFact(status.spentShare) : unknownFact,
  [`budget.${name}.complete`]: knownBooleanFact(status.complete),
  [`budget.${name}.unpriced`]: knownIntFact(status.unpriced)
})

/**
 * Resolves effective Budgets for an Owner: when `team` Budgets are supplied,
 * a Team Budget shadows any Workspace Budget of the same name.
 */
export const effectiveBudgets = <T extends { readonly name: string }>(input: {
  readonly workspace: readonly T[]
  readonly team?: readonly T[] | undefined
}): T[] => {
  const byName = new Map<string, T>()

  for (const budget of input.workspace) byName.set(budget.name, budget)

  for (const budget of input.team ?? []) byName.set(budget.name, budget)

  return [...byName.values()].sort((left, right) => left.name.localeCompare(right.name))
}
