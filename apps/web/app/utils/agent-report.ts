import type {
  AgentReport,
  AgentReportAttemptGroup,
  AgentReportAttemptsToServe,
  AgentReportDimension,
  AgentReportGroupKey,
  AgentReportLatency,
  AgentReportStepGroup,
  AgentReportTokens
} from '@kitman/core'

const numberFormat = new Intl.NumberFormat('en-US')

const unknownLabel = 'unknown'

const defaultReportDimensions: readonly AgentReportDimension[] = ['harness', 'model', 'effort']

const dateOnlyPattern = /^\d{4}-\d{2}-\d{2}$/

const keyValue = (value: string | undefined) => (value && value.length > 0 ? value : unknownLabel)

const keySignature = (key: AgentReportGroupKey) =>
  JSON.stringify([keyValue(key.harness), keyValue(key.model), keyValue(key.effort)])

/** Parses a date (`YYYY-MM-DD`), `datetime-local`, or ISO timestamp into a UTC ISO string. */
export const parsePeriodTimestamp = (raw: string, bound: 'since' | 'until'): string | undefined => {
  const trimmed = raw.trim()

  if (trimmed.length === 0) return undefined

  if (dateOnlyPattern.test(trimmed)) {
    const suffix = bound === 'since' ? 'T00:00:00.000Z' : 'T23:59:59.999Z'
    const parsed = Date.parse(`${trimmed}${suffix}`)

    if (Number.isNaN(parsed)) return undefined

    const iso = new Date(parsed).toISOString()

    return iso.startsWith(trimmed) ? iso : undefined
  }

  const parsed = Date.parse(trimmed)

  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString()
}

export interface AgentReportPeriodValidation {
  readonly since: string | undefined
  readonly until: string | undefined
  readonly error: string | undefined
}

/** Validates the Report tab's required `since` and optional `until >= since` bounds. */
export const validateAgentReportPeriod = (sinceRaw: string, untilRaw: string): AgentReportPeriodValidation => {
  const sinceTrimmed = sinceRaw.trim()
  const untilTrimmed = untilRaw.trim()

  if (sinceTrimmed.length === 0) return { since: undefined, until: undefined, error: undefined }

  const since = parsePeriodTimestamp(sinceTrimmed, 'since')

  if (since === undefined)
    return { since: undefined, until: undefined, error: 'Start time must be a valid date and time.' }

  if (untilTrimmed.length === 0) return { since, until: undefined, error: undefined }

  const until = parsePeriodTimestamp(untilTrimmed, 'until')

  if (until === undefined)
    return { since: undefined, until: undefined, error: 'End time must be a valid date and time.' }

  if (Date.parse(until) < Date.parse(since))
    return { since: undefined, until: undefined, error: 'End time must be at or after start time.' }

  return { since, until, error: undefined }
}

/** Builds the API path for `GET /v1/workspaces/:workspaceId/agents/report`. */
export const agentReportPath = (input: {
  readonly workspaceId: string
  readonly teamId?: string
  readonly agent: string
  readonly since: string
  readonly until?: string
  readonly by?: readonly AgentReportDimension[]
}) => {
  const params = new URLSearchParams({
    agent: input.agent,
    since: input.since,
    by: (input.by ?? defaultReportDimensions).join(',')
  })

  if (input.teamId) params.set('teamId', input.teamId)

  if (input.until) params.set('until', input.until)

  return `/workspaces/${encodeURIComponent(input.workspaceId)}/agents/report?${params.toString()}`
}

export interface AgentReportRow {
  readonly id: string
  readonly harness: string
  readonly model: string
  readonly effort: string
  readonly attempt: AgentReportAttemptGroup | undefined
  readonly step: AgentReportStepGroup | undefined
}

/** Joins attempt groups and step groups by `(harness, model, effort)`, filling missing values with `"unknown"`. */
export const agentReportRows = (report: AgentReport): readonly AgentReportRow[] => {
  const attemptsByKey = new Map<string, AgentReportAttemptGroup>()
  const stepsByKey = new Map<string, AgentReportStepGroup>()
  const keys = new Map<string, AgentReportGroupKey>()

  for (const group of report.groups) {
    const id = keySignature(group.key)

    attemptsByKey.set(id, group)
    keys.set(id, group.key)
  }

  for (const step of report.steps) {
    const id = keySignature(step.key)

    stepsByKey.set(id, step)

    if (!keys.has(id)) keys.set(id, step.key)
  }

  return [...keys.entries()]
    .map(([id, key]): AgentReportRow => ({
      id,
      harness: keyValue(key.harness),
      model: keyValue(key.model),
      effort: keyValue(key.effort),
      attempt: attemptsByKey.get(id),
      step: stepsByKey.get(id)
    }))
    .toSorted(
      (left, right) =>
        left.harness.localeCompare(right.harness) ||
        left.model.localeCompare(right.model) ||
        left.effort.localeCompare(right.effort)
    )
}

export const formatAgentReportCount = (value: number) => numberFormat.format(value)

export const formatAgentReportCounts = (counts: Readonly<Record<string, number>> | undefined) => {
  if (counts === undefined) return []

  return Object.entries(counts)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([label, count]) => `${label}: ${formatAgentReportCount(count)}`)
}

export const formatAgentReportDuration = (ms: number | undefined) => {
  if (ms === undefined) return unknownLabel

  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`
}

export const formatAgentReportTokens = (tokens: AgentReportTokens | undefined) => {
  if (tokens === undefined || tokens.reported === 0) return unknownLabel

  const input = tokens.input === undefined ? unknownLabel : formatAgentReportCount(tokens.input)
  const output = tokens.output === undefined ? unknownLabel : formatAgentReportCount(tokens.output)
  const cached = tokens.cached === undefined ? unknownLabel : formatAgentReportCount(tokens.cached)

  return `in ${input} · out ${output} · cached ${cached}`
}

export const formatAgentReportLatency = (latency: AgentReportLatency | undefined) => {
  if (latency === undefined || latency.reported === 0) return unknownLabel

  return `p50 ${formatAgentReportDuration(latency.medianMs)} · p90 ${formatAgentReportDuration(latency.p90Ms)}`
}

export const formatAgentReportFallback = (step: AgentReportStepGroup | undefined) => {
  if (step === undefined || step.fallbackRate === undefined) return unknownLabel

  const known = step.servedSteps - step.fallbackUnknownSteps

  return `${Math.round(step.fallbackRate * 100)}% (${formatAgentReportCount(step.fallenBackSteps)}/${formatAgentReportCount(known)})`
}

export const formatAgentReportAttemptsToServe = (attemptsToServe: AgentReportAttemptsToServe | undefined) => {
  if (attemptsToServe === undefined || attemptsToServe.reported === 0) return unknownLabel

  const p50 = attemptsToServe.median === undefined ? unknownLabel : String(attemptsToServe.median)
  const p90 = attemptsToServe.p90 === undefined ? unknownLabel : String(attemptsToServe.p90)

  return `p50 ${p50} · p90 ${p90}`
}
