import type { SignalName, SignalQueryGroup, SignalQueryResult } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { formatAgentReportCount, formatAgentReportDuration } from './agent-report'

const unknownLabel = 'unknown'

export const agentSignalGroupDimensions = [
  { value: 'model', label: 'Model' },
  { value: 'harness', label: 'Harness' },
  { value: 'effort', label: 'Effort' },
  { value: 'profile', label: 'Profile' }
] as const

export type AgentSignalGroupDimension = (typeof agentSignalGroupDimensions)[number]['value']

export const defaultAgentSignalGroupDimension: AgentSignalGroupDimension = 'model'

interface SignalMeta {
  readonly label: string
  readonly groupableByAttempt: boolean
  readonly isImpression?: boolean
}

const signalMeta = {
  'latency.ms': { label: 'Latency', groupableByAttempt: true },
  'tokens.input': { label: 'Input tokens', groupableByAttempt: true },
  'tokens.output': { label: 'Output tokens', groupableByAttempt: true },
  'tokens.cache': { label: 'Cache tokens', groupableByAttempt: true },
  'price.usd': { label: 'Price (USD)', groupableByAttempt: true },
  'attempts.to_serve': { label: 'Attempts to serve', groupableByAttempt: true },
  served: { label: 'Served', groupableByAttempt: true },
  'failed.reason': { label: 'Failed reason', groupableByAttempt: true },
  'holds.hit': { label: 'Holds hit', groupableByAttempt: true },
  'finding.raised': { label: 'Findings raised', groupableByAttempt: true },
  'finding.fate': { label: 'Finding fates', groupableByAttempt: true },
  'rounds.to_green': { label: 'Rounds to green', groupableByAttempt: false },
  'ci.result': { label: 'CI result', groupableByAttempt: false },
  'alignment.verdict': { label: 'Alignment verdict', groupableByAttempt: false },
  'cr.merged': { label: 'CR merged', groupableByAttempt: false },
  'cr.reverted': { label: 'CR reverted', groupableByAttempt: false },
  rework: { label: 'Rework', groupableByAttempt: false },
  'classifier.agreement': { label: 'Classifier agreement', groupableByAttempt: false },
  'similar.suggestion_decision': { label: 'Suggestion decisions', groupableByAttempt: false },
  'similar.click': { label: 'Similar clicks', groupableByAttempt: false, isImpression: true }
} as const satisfies Readonly<Record<SignalName, SignalMeta>>

// SAFETY: `signalMeta` satisfies `Readonly<Record<SignalName, SignalMeta>>` and owns no extra keys.
const allSignalNames = Object.keys(signalMeta) as readonly SignalName[]

/** Platform Signals whose attribution supports grouping by model, Harness, effort, and Profile. */
export const chartableSignalNames: readonly SignalName[] = allSignalNames.filter(
  name => signalMeta[name].groupableByAttempt
)

const isRunOrTaskSignal = (meta: SignalMeta): boolean => !meta.groupableByAttempt && !meta.isImpression

/** Run and Task Signals rejected by `signals.query` when grouped by attempt-level dimensions. */
export const runOrTaskSignalNames: readonly SignalName[] = allSignalNames.filter(name =>
  isRunOrTaskSignal(signalMeta[name])
)

export const defaultSelectedSignals: readonly SignalName[] = ['latency.ms']

export const signalLabel = (signal: SignalName): string => signalMeta[signal].label

export const signalGroupDimensionLabel = (dimension: AgentSignalGroupDimension): string =>
  agentSignalGroupDimensions.find(item => item.value === dimension)?.label ?? dimension

/** Builds the API path for `GET /v1/workspaces/:workspaceId/signals`. */
export const agentSignalsPath = (input: {
  readonly workspaceId: string
  readonly teamId?: string
  readonly agent: string
  readonly since: string
  readonly until?: string
  readonly signals: readonly SignalName[]
  readonly by: AgentSignalGroupDimension
}) => {
  const params = new URLSearchParams({
    signal: input.signals.join(','),
    agent: input.agent,
    since: input.since,
    by: input.by
  })

  if (input.teamId) params.set('teamId', input.teamId)

  if (input.until) params.set('until', input.until)

  return `/workspaces/${encodeURIComponent(input.workspaceId)}/signals?${params.toString()}`
}

export const formatSignalValue = (signal: SignalName, value: number | undefined): string => {
  if (value === undefined) return unknownLabel

  if (signal === 'latency.ms') return formatAgentReportDuration(value)

  if (signal === 'tokens.input' || signal === 'tokens.output' || signal === 'tokens.cache')
    return formatAgentReportCount(Math.round(value))

  return Number.isInteger(value) ? formatAgentReportCount(value) : value.toFixed(2).replace(/\.?0+$/, '')
}

export const signalGroupLabel = (group: SignalQueryGroup, by: AgentSignalGroupDimension): string => {
  const value = group.key[by]

  return value && value.length > 0 ? value : unknownLabel
}

export interface SignalCountEntry {
  readonly label: string
  readonly count: number
  readonly ratio: number
}

export interface SignalChartRow {
  readonly id: string
  readonly label: string
  readonly count: number
  readonly unknown: number
  readonly median: number | undefined
  readonly p90: number | undefined
  readonly medianLabel: string
  readonly p90Label: string
  readonly hasNumericStats: boolean
  readonly medianRatio: number
  readonly p90Ratio: number
  readonly counts: readonly SignalCountEntry[]
  readonly countsTotal: number
}

export interface SignalChartSeries {
  readonly signal: SignalName
  readonly label: string
  readonly rows: readonly SignalChartRow[]
  readonly maxValue: number
  readonly totalCount: number
  readonly totalUnknown: number
  readonly hasNumericStats: boolean
  readonly hasCounts: boolean
  readonly ariaLabel: string
}

const sortCountEntries = (counts: Readonly<Record<string, number>> | undefined): readonly SignalCountEntry[] => {
  if (counts === undefined) return []

  const entries = Object.entries(counts).toSorted(([left], [right]) => left.localeCompare(right))
  const total = entries.reduce((sum, [, count]) => sum + count, 0)

  return entries.map(([label, count]) => ({
    label,
    count,
    ratio: total > 0 ? count / total : 0
  }))
}

const scaleRatio = (value: number | undefined, maxValue: number): number => {
  if (value === undefined || maxValue <= 0) return 0

  return Math.min(1, Math.max(0, value / maxValue))
}

/** Transforms a `signals.query` result into chart-ready series for one chosen Signal. */
export const buildSignalChartSeries = (
  result: SignalQueryResult | undefined,
  signal: SignalName,
  by: AgentSignalGroupDimension
): SignalChartSeries => {
  const matching = (result?.groups ?? []).filter(group => group.signal === signal)

  const maxValue = matching.reduce((max, group) => Math.max(max, group.median ?? 0, group.p90 ?? 0), 0)

  const rows: SignalChartRow[] = matching.map((group, index) => {
    const label = signalGroupLabel(group, by)
    const counts = sortCountEntries(group.counts)
    const countsTotal = counts.reduce((sum, entry) => sum + entry.count, 0)
    const hasNumericStats = group.median !== undefined || group.p90 !== undefined

    return {
      id: `${signal}:${label}:${index}`,
      label,
      count: group.count,
      unknown: group.unknown,
      median: group.median,
      p90: group.p90,
      medianLabel: formatSignalValue(signal, group.median),
      p90Label: formatSignalValue(signal, group.p90),
      hasNumericStats,
      medianRatio: scaleRatio(group.median, maxValue),
      p90Ratio: scaleRatio(group.p90, maxValue),
      counts,
      countsTotal
    }
  })

  const totalCount = rows.reduce((sum, row) => sum + row.count, 0)
  const totalUnknown = rows.reduce((sum, row) => sum + row.unknown, 0)
  const hasNumericStats = rows.some(row => row.hasNumericStats)
  const hasCounts = rows.some(row => row.counts.length > 0)
  const label = signalLabel(signal)
  const dimensionLabel = signalGroupDimensionLabel(by).toLowerCase()

  const summary = rows
    .map(row => {
      const stats = row.hasNumericStats
        ? `median ${row.medianLabel}, p90 ${row.p90Label}`
        : row.counts.length > 0
          ? row.counts.map(entry => `${entry.label} ${formatAgentReportCount(entry.count)}`).join(', ')
          : 'no reported values'

      return `${row.label}: ${stats}, ${formatAgentReportCount(row.unknown)} unknown`
    })
    .join('; ')

  const ariaLabel =
    rows.length === 0
      ? `${label} (${signal}) grouped by ${dimensionLabel}: no data`
      : `${label} (${signal}) grouped by ${dimensionLabel}. ${summary}`

  return {
    signal,
    label,
    rows,
    maxValue,
    totalCount,
    totalUnknown,
    hasNumericStats,
    hasCounts,
    ariaLabel
  }
}

export const isSignalQueryResult = (value: unknown): value is SignalQueryResult =>
  RuntimeType.isObject(value) && value !== null && 'groups' in value && Array.isArray(value.groups)
