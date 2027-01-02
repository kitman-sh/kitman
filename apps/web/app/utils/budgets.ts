import type { Budget, BudgetPeriod, BudgetRevision, BudgetSetInput, BudgetStatus } from '@kitman/core'
import { BudgetPeriods, formatBudgetMatch } from '@kitman/core/browser'
import * as RuntimeType from '@kitman/core/runtime-type'
import { BrowserRequestError } from './browser-request'

export type BudgetDraft = {
  name: string
  amountUsd: string | number | undefined
  period: BudgetPeriod
  agent: string
  exact: boolean
  loop: string
}

export type BudgetFieldErrors = Partial<Record<'name' | 'amountUsd' | 'period' | 'agent' | 'loop' | 'form', string>>

export type BudgetHistoryTarget = {
  readonly name: string
  readonly ownerTeamId: string
  readonly ownerLabel: string
}

const budgetNameSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

const usdFormatter = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 4
})

export const budgetPeriodOptions: readonly { readonly value: BudgetPeriod; readonly label: string }[] =
  BudgetPeriods.map(period => ({
    value: period,
    label: period === 'day' ? 'Daily (UTC)' : period === 'week' ? 'Weekly (UTC, Mon)' : 'Monthly (UTC)'
  }))

export const budgetPeriodLabel = (period: BudgetPeriod): string => {
  if (period === 'day') return 'Daily'

  if (period === 'week') return 'Weekly'

  return 'Monthly'
}

export const formatBudgetUsd = (usd: number | undefined): string => {
  if (usd === undefined || !Number.isFinite(usd)) return '—'

  if (usd === 0) return '$0.00'

  return usdFormatter.format(usd)
}

export const formatBudgetShare = (share: number | undefined): string => {
  if (share === undefined || !Number.isFinite(share)) return '—'

  return `${(share * 100).toFixed(1)}%`
}

export const budgetCompletenessLabel = (status: BudgetStatus | undefined): string => {
  if (status === undefined) return 'Unknown'

  if (status.complete) return 'Complete'

  return `Incomplete (${status.unpriced} unpriced)`
}

export const budgetMatchLabel = formatBudgetMatch

export const budgetScopeLabel = (budget: { readonly owner: Budget['owner'] }): 'Team' | 'Workspace' =>
  budget.owner.teamId !== undefined ? 'Team' : 'Workspace'

export const isBudgetEditableInOwner = (budget: Budget, teamId: string): boolean =>
  teamId.length > 0 ? budget.owner.teamId === teamId : budget.owner.teamId === undefined

export const emptyBudgetDraft = (): BudgetDraft => ({
  name: '',
  amountUsd: '',
  period: 'day',
  agent: '',
  exact: false,
  loop: ''
})

export const draftFromBudget = (budget: Budget | undefined): BudgetDraft => {
  if (budget === undefined) return emptyBudgetDraft()

  return {
    name: budget.name,
    amountUsd: String(budget.amountUsd),
    period: budget.period,
    agent: budget.match?.agent ?? '',
    exact: budget.match?.exact === true,
    loop: budget.match?.loop ?? ''
  }
}

export const parsePositiveUsd = (
  raw: string | number | null | undefined
): { readonly valid: true; readonly value: number } | { readonly valid: false; readonly message: string } => {
  if (raw === null || raw === undefined) {
    return { valid: false, message: 'Enter a USD amount greater than 0.' }
  }

  if (RuntimeType.isNumber(raw)) {
    if (!Number.isFinite(raw) || raw <= 0) {
      return { valid: false, message: 'Enter a finite USD amount greater than 0.' }
    }

    return { valid: true, value: raw }
  }

  const trimmed = raw.trim()

  if (trimmed.length === 0) {
    return { valid: false, message: 'Enter a USD amount greater than 0.' }
  }

  const parsed = Number(trimmed)

  if (!Number.isFinite(parsed) || parsed <= 0) {
    return { valid: false, message: 'Enter a finite USD amount greater than 0.' }
  }

  return { valid: true, value: parsed }
}

export const validateBudgetDraft = (draft: BudgetDraft): BudgetFieldErrors => {
  const errors: BudgetFieldErrors = {}
  const name = draft.name.trim()

  if (name.length === 0) errors.name = 'Enter a budget name.'
  else if (name.length > 80 || !budgetNameSlug.test(name))
    errors.name = 'Use lowercase letters, digits, and hyphens (max 80 characters).'

  const amount = parsePositiveUsd(draft.amountUsd)

  if (!amount.valid) errors.amountUsd = amount.message

  if (draft.agent.trim().length > 120) errors.agent = 'Agent id must be 120 characters or fewer.'

  if (draft.loop.trim().length > 120) errors.loop = 'Loop id must be 120 characters or fewer.'

  return errors
}

export const toBudgetSetPayload = (draft: BudgetDraft, teamId?: string): BudgetSetInput => {
  const amount = parsePositiveUsd(draft.amountUsd)

  if (!amount.valid) throw new Error(amount.message)

  const agent = draft.agent.trim()
  const loop = draft.loop.trim()

  const match =
    agent.length > 0 || loop.length > 0
      ? {
          ...(agent.length > 0 ? { agent } : undefined),
          ...(agent.length > 0 && draft.exact ? { exact: true } : undefined),
          ...(loop.length > 0 ? { loop } : undefined)
        }
      : undefined

  return {
    ...(teamId ? { teamId } : undefined),
    amountUsd: amount.value,
    period: draft.period,
    ...(match === undefined ? undefined : { match })
  }
}

export const sortBudgetRevisionsNewestFirst = (revisions: readonly BudgetRevision[]): readonly BudgetRevision[] =>
  [...revisions].toSorted((left, right) => {
    const revDiff = right.revision - left.revision

    return revDiff !== 0 ? revDiff : right.createdAt.localeCompare(left.createdAt)
  })

export const budgetErrorMessage = <Failure>(error: Failure, fallback: string): string => {
  if (error instanceof BrowserRequestError && error.message.trim().length > 0) return error.message

  if (error instanceof Error && error.message.trim().length > 0) return error.message

  return fallback
}
