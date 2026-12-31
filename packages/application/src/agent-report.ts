import {
  AgentReportDimensions,
  ChoiceRecord,
  type AgentReport,
  type AgentReportAttemptGroup,
  type AgentReportDimension,
  type AgentReportGroupKey,
  type AgentReportStepGroup
} from '@kitman/core'
import { toDate } from '@kitman/core/time'
import { reviewFindings, runs, stepAttempts } from '@kitman/db'
import { readableRun, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, asc, eq, isNotNull, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { KitmanDbValue } from './db'
import { ApplicationError } from './errors'
import type { Transaction } from './program-journal'

const decodeChoiceRecord = Schema.decodeUnknownOption(ChoiceRecord)

const failureReasonRules: readonly { readonly reason: string; readonly phrases: readonly string[] }[] = [
  { reason: 'out_of_quota', phrases: ['is out of quota', 'out_of_quota'] },
  { reason: 'rate_limited', phrases: ['is rate limited', 'rate_limited'] },
  { reason: 'login_refused', phrases: ['had its login refused', 'login_refused'] },
  { reason: 'failed_to_start', phrases: ['failed to start', 'failed_to_start'] },
  { reason: 'harness_error', phrases: ['stopped in its error state', 'harness_error'] },
  { reason: 'timed_out', phrases: ['timed out', 'time budget', 'timed_out'] }
]

const classifyAttemptFailureReason = (failureSummary: string | null): string => {
  if (failureSummary === null) return 'unknown'
  const normalized = failureSummary.trim().toLowerCase()

  if (normalized.length === 0) return 'unknown'

  for (const rule of failureReasonRules)
    if (rule.phrases.some(phrase => normalized.includes(phrase))) return rule.reason

  return 'other'
}

const percentile = (sorted: readonly number[], p: number): number | undefined => {
  if (sorted.length === 0) return undefined
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))

  return sorted[index]
}

const sortedRecord = (counts: ReadonlyMap<string, number>) =>
  Object.fromEntries([...counts.entries()].toSorted(([left], [right]) => left.localeCompare(right)))

const increment = (counts: Map<string, number>, key: string) => {
  counts.set(key, (counts.get(key) ?? 0) + 1)
}

const unknownLabel = 'unknown'

const normalizeBy = (by: readonly AgentReportDimension[] | undefined): readonly AgentReportDimension[] => {
  if (by === undefined) return [...AgentReportDimensions]
  const seen = new Set<AgentReportDimension>()
  const result: AgentReportDimension[] = []

  for (const dimension of by) {
    if (seen.has(dimension)) continue
    seen.add(dimension)
    result.push(dimension)
  }

  return result
}

const keyFor = (
  by: readonly AgentReportDimension[],
  values: {
    readonly agent: string
    readonly harness?: string | undefined
    readonly model?: string | undefined
    readonly effort?: string | undefined
  }
): AgentReportGroupKey => ({
  ...(by.includes('agent') ? { agent: values.agent } : undefined),
  ...(by.includes('harness') ? { harness: values.harness ?? unknownLabel } : undefined),
  ...(by.includes('model') ? { model: values.model ?? unknownLabel } : undefined),
  ...(by.includes('effort') ? { effort: values.effort ?? unknownLabel } : undefined)
})

const serializeKey = (by: readonly AgentReportDimension[], key: AgentReportGroupKey): string =>
  JSON.stringify(by.map(dimension => key[dimension] ?? unknownLabel))

const compareKeys = (by: readonly AgentReportDimension[], left: AgentReportGroupKey, right: AgentReportGroupKey) => {
  for (const dimension of by) {
    const cmp = (left[dimension] ?? unknownLabel).localeCompare(right[dimension] ?? unknownLabel)

    if (cmp !== 0) return cmp
  }

  return 0
}

const matchesAgent = (record: ChoiceRecord, agent: string | undefined, exact: boolean): boolean => {
  if (agent === undefined) return true

  if (record.agent.id === agent) return true

  if (exact) return false

  return record.agent.extendsChain.includes(agent)
}

const parseRequiredTimestamp = (value: string | undefined, field: string): Effect.Effect<Date, ApplicationError> => {
  if (value === undefined || value.trim().length === 0)
    return Effect.fail(new ApplicationError('invalid_period', `${field} is required`))

  const parsed = Date.parse(value)

  if (Number.isNaN(parsed))
    return Effect.fail(new ApplicationError('invalid_period', `${field} must be a valid ISO timestamp`))

  return Effect.succeed(toDate(parsed))
}

const parseOptionalTimestamp = (
  value: string | undefined,
  field: string
): Effect.Effect<Date | undefined, ApplicationError> =>
  value === undefined ? Effect.undefined : parseRequiredTimestamp(value, field)

const claimedAtMillisOf = (record: ChoiceRecord): number | undefined => {
  const claimedAt = record.claim?.claimedAt

  if (claimedAt === undefined) return undefined
  const parsed = Date.parse(claimedAt)

  return Number.isNaN(parsed) ? undefined : parsed
}

const inPeriod = (ms: number, sinceMs: number, untilMs: number | undefined): boolean =>
  ms >= sinceMs && (untilMs === undefined || ms <= untilMs)

export interface AgentReportAttemptRow {
  readonly id: string
  readonly runId: string
  readonly stepKey: string
  readonly attempt: number
  readonly status: string
  readonly choiceRecordJson: unknown
  readonly ranModel: string | null
  readonly tokensReported: boolean | null
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly cachedTokens: number | null
  readonly failureSummary: string | null
  readonly createdAt: Date
  readonly completedAt: Date | null
}

export interface AgentReportFindingRow {
  readonly raisedBy: readonly string[]
  readonly fate: string
}

export interface BuildAgentReportInput {
  readonly since: Date
  readonly until?: Date | undefined
  readonly agent?: string | undefined
  readonly exact?: boolean | undefined
  readonly loop?: string | undefined
  readonly teamId?: string | undefined
  readonly by?: readonly AgentReportDimension[] | undefined
  readonly attempts: readonly AgentReportAttemptRow[]
  readonly findings: readonly AgentReportFindingRow[]
}

type AttemptAccumulator = {
  readonly key: AgentReportGroupKey
  attempts: number
  served: number
  failed: number
  readonly failedByReason: Map<string, number>
  inputSum: number
  outputSum: number
  cachedSum: number
  tokensReported: number
  tokensUnknown: number
  readonly latenciesMs: number[]
  latencyUnknown: number
  readonly reportedModels: Set<string>
  readonly findingFates: Map<string, number>
}

type StepAccumulator = {
  readonly key: AgentReportGroupKey
  steps: number
  servedSteps: number
  fallenBackSteps: number
  fallbackUnknownSteps: number
  readonly attemptsToServe: number[]
  readonly skipsByReason: Map<string, number>
}

/** Pure aggregation helper shared by `reportAgents` and unit tests. */
export const buildAgentReport = (input: BuildAgentReportInput): AgentReport => {
  const by = normalizeBy(input.by)
  const exact = input.exact === true
  const sinceMs = input.since.getTime()
  const untilMs = input.until?.getTime()

  const decodedRows: { readonly row: AgentReportAttemptRow; readonly record: ChoiceRecord }[] = []

  for (const row of input.attempts) {
    const decoded = decodeChoiceRecord(row.choiceRecordJson)

    if (Option.isNone(decoded)) continue
    decodedRows.push({ row, record: decoded.value })
  }

  const attemptGroups = new Map<string, AttemptAccumulator>()
  const attemptIdToGroupId = new Map<string, string>()

  for (const { row, record } of decodedRows) {
    if (!matchesAgent(record, input.agent, exact)) continue

    const claimedMs = claimedAtMillisOf(record)
    const effectiveMs = claimedMs ?? row.createdAt.getTime()

    if (!inPeriod(effectiveMs, sinceMs, untilMs)) continue

    const chosen = record.claim?.chosen

    const key = keyFor(by, {
      agent: record.agent.id,
      harness: chosen?.harness,
      model: chosen?.model,
      effort: chosen?.effort
    })

    const groupId = serializeKey(by, key)
    let group = attemptGroups.get(groupId)

    if (group === undefined) {
      group = {
        key,
        attempts: 0,
        served: 0,
        failed: 0,
        failedByReason: new Map(),
        inputSum: 0,
        outputSum: 0,
        cachedSum: 0,
        tokensReported: 0,
        tokensUnknown: 0,
        latenciesMs: [],
        latencyUnknown: 0,
        reportedModels: new Set(),
        findingFates: new Map()
      }
      attemptGroups.set(groupId, group)
    }

    attemptIdToGroupId.set(row.id, groupId)
    group.attempts += 1

    if (row.status === 'completed') group.served += 1
    else if (row.status === 'failed') {
      group.failed += 1
      increment(group.failedByReason, classifyAttemptFailureReason(row.failureSummary))
    }

    if (
      row.tokensReported === true &&
      row.inputTokens !== null &&
      row.outputTokens !== null &&
      row.cachedTokens !== null
    ) {
      group.tokensReported += 1
      group.inputSum += row.inputTokens
      group.outputSum += row.outputTokens
      group.cachedSum += row.cachedTokens
    } else group.tokensUnknown += 1

    const outputMs = row.status === 'completed' && row.completedAt !== null ? row.completedAt.getTime() : undefined

    if (claimedMs !== undefined && outputMs !== undefined && outputMs >= claimedMs)
      group.latenciesMs.push(outputMs - claimedMs)
    else group.latencyUnknown += 1

    if (chosen !== undefined && row.ranModel !== null && row.ranModel.length > 0 && row.ranModel !== chosen.model)
      group.reportedModels.add(row.ranModel)
  }

  for (const finding of input.findings) {
    const groupsForFinding = new Set<string>()

    for (const attemptId of finding.raisedBy) {
      const groupId = attemptIdToGroupId.get(attemptId)

      if (groupId !== undefined) groupsForFinding.add(groupId)
    }

    for (const groupId of groupsForFinding) {
      const group = attemptGroups.get(groupId)

      if (group !== undefined) increment(group.findingFates, finding.fate)
    }
  }

  const byStep = new Map<string, { readonly row: AgentReportAttemptRow; readonly record: ChoiceRecord }[]>()

  for (const entry of decodedRows) {
    const stepId = `${entry.row.runId}\0${entry.row.stepKey}`
    const existing = byStep.get(stepId)

    if (existing === undefined) byStep.set(stepId, [entry])
    else existing.push(entry)
  }

  const stepGroups = new Map<string, StepAccumulator>()

  for (const entries of byStep.values()) {
    const sorted = entries.toSorted((left, right) => {
      if (left.row.attempt !== right.row.attempt) return left.row.attempt - right.row.attempt
      const createdDiff = left.row.createdAt.getTime() - right.row.createdAt.getTime()

      if (createdDiff !== 0) return createdDiff

      return left.row.id.localeCompare(right.row.id)
    })

    const first = sorted[0]

    if (first === undefined) continue

    if (!matchesAgent(first.record, input.agent, exact)) continue

    if (!inPeriod(first.row.createdAt.getTime(), sinceMs, untilMs)) continue

    const firstCandidate = first.record.candidates[0]

    const key = keyFor(by, {
      agent: first.record.agent.id,
      harness: firstCandidate?.harness,
      model: firstCandidate?.model,
      effort: firstCandidate?.effort
    })

    const groupId = serializeKey(by, key)
    let group = stepGroups.get(groupId)

    if (group === undefined) {
      group = {
        key,
        steps: 0,
        servedSteps: 0,
        fallenBackSteps: 0,
        fallbackUnknownSteps: 0,
        attemptsToServe: [],
        skipsByReason: new Map()
      }
      stepGroups.set(groupId, group)
    }

    group.steps += 1

    for (const entry of sorted)
      for (const skip of entry.record.claim?.skipped ?? []) increment(group.skipsByReason, skip.reason)

    const servingIndex = sorted.findIndex(entry => entry.row.status === 'completed')

    if (servingIndex >= 0) {
      const serving = sorted[servingIndex]

      group.servedSteps += 1
      group.attemptsToServe.push(servingIndex + 1)

      if (serving?.record.claim === undefined) group.fallbackUnknownSteps += 1
      else if (serving.record.claim.chosenIndex > 0) group.fallenBackSteps += 1
    }
  }

  const groups: AgentReportAttemptGroup[] = [...attemptGroups.values()]
    .toSorted((left, right) => compareKeys(by, left.key, right.key))
    .map(group => {
      const sortedLatencies = group.latenciesMs.toSorted((left, right) => left - right)
      const medianMs = percentile(sortedLatencies, 0.5)
      const p90Ms = percentile(sortedLatencies, 0.9)

      return {
        key: group.key,
        attempts: group.attempts,
        served: group.served,
        failed: group.failed,
        failedByReason: sortedRecord(group.failedByReason),
        tokens: {
          ...(group.tokensReported === 0
            ? undefined
            : { input: group.inputSum, output: group.outputSum, cached: group.cachedSum }),
          reported: group.tokensReported,
          unknown: group.tokensUnknown
        },
        latency: {
          ...(medianMs === undefined ? undefined : { medianMs }),
          ...(p90Ms === undefined ? undefined : { p90Ms }),
          reported: sortedLatencies.length,
          unknown: group.latencyUnknown
        },
        reportedModels: [...group.reportedModels].toSorted((left, right) => left.localeCompare(right)),
        findingFates: sortedRecord(group.findingFates)
      }
    })

  const steps: AgentReportStepGroup[] = [...stepGroups.values()]
    .toSorted((left, right) => compareKeys(by, left.key, right.key))
    .map(group => {
      const sortedAttempts = group.attemptsToServe.toSorted((left, right) => left - right)
      const median = percentile(sortedAttempts, 0.5)
      const p90 = percentile(sortedAttempts, 0.9)

      const mean =
        sortedAttempts.length === 0
          ? undefined
          : sortedAttempts.reduce((sum, value) => sum + value, 0) / sortedAttempts.length

      const knownFallback = group.servedSteps - group.fallbackUnknownSteps

      return {
        key: group.key,
        steps: group.steps,
        servedSteps: group.servedSteps,
        fallenBackSteps: group.fallenBackSteps,
        fallbackUnknownSteps: group.fallbackUnknownSteps,
        ...(knownFallback === 0 ? undefined : { fallbackRate: group.fallenBackSteps / knownFallback }),
        attemptsToServe: {
          ...(median === undefined ? undefined : { median }),
          ...(p90 === undefined ? undefined : { p90 }),
          ...(mean === undefined ? undefined : { mean }),
          reported: sortedAttempts.length
        },
        skipsByReason: sortedRecord(group.skipsByReason)
      }
    })

  return {
    since: input.since.toISOString(),
    ...(input.until === undefined ? undefined : { until: input.until.toISOString() }),
    ...(input.agent === undefined ? undefined : { agent: input.agent }),
    ...(input.exact === undefined ? undefined : { exact: input.exact }),
    ...(input.loop === undefined ? undefined : { loop: input.loop }),
    ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
    by: [...by],
    groups,
    steps
  }
}

export interface ReportAgentsInput {
  readonly workspaceId: string
  readonly teamId?: string | undefined
  readonly agent?: string | undefined
  readonly exact?: boolean | undefined
  readonly loop?: string | undefined
  readonly since: string | undefined
  readonly until?: string | undefined
  readonly by?: readonly AgentReportDimension[] | undefined
  readonly reader: TeamReaderValue | undefined
}

const findingOverlapChunkSize = 5000

const timestampArraySql = (ids: readonly string[]): SQL =>
  sql`ARRAY[${sql.join(
    ids.map(id => sql`${id}`),
    sql`, `
  )}]::text[]`

const claimedAtSql = sql`(${stepAttempts.choiceRecordJson}->'claim'->>'claimedAt')`

const effectiveTimeSql = sql`CASE WHEN ${claimedAtSql} ~ '^\\d{4}-\\d{2}-\\d{2}T' AND pg_input_is_valid(${claimedAtSql}, 'timestamptz') THEN ${claimedAtSql}::timestamptz ELSE (${stepAttempts.createdAt} AT TIME ZONE 'UTC') END`

const firstAttemptCreatedAtSql = sql`(SELECT (first_sa.created_at AT TIME ZONE 'UTC') FROM ${stepAttempts} AS first_sa WHERE first_sa.run_id = ${stepAttempts.runId} AND first_sa.step_key = ${stepAttempts.stepKey} AND first_sa.choice_record_json IS NOT NULL ORDER BY first_sa.attempt ASC, first_sa.created_at ASC, first_sa.id ASC LIMIT 1)`

const inWindowSql = (expr: SQL, since: Date, until: Date | undefined): SQL =>
  until === undefined
    ? sql`${expr} >= ${since.toISOString()}::timestamptz`
    : sql`(${expr} >= ${since.toISOString()}::timestamptz AND ${expr} <= ${until.toISOString()}::timestamptz)`

export const reportAgents = (db: KitmanDbValue | Transaction, input: ReportAgentsInput) =>
  Effect.gen(function* () {
    const since = yield* parseRequiredTimestamp(input.since, 'since')
    const until = yield* parseOptionalTimestamp(input.until, 'until')

    if (until !== undefined && until.getTime() < since.getTime())
      return yield* new ApplicationError('invalid_period', 'until must be at or after since')

    const attempts = yield* db
      .select({
        id: stepAttempts.id,
        runId: stepAttempts.runId,
        stepKey: stepAttempts.stepKey,
        attempt: stepAttempts.attempt,
        status: stepAttempts.status,
        choiceRecordJson: stepAttempts.choiceRecordJson,
        ranModel: sql<string | null>`${stepAttempts.launchJson}->>'ranModel'`,
        tokensReported: stepAttempts.tokensReported,
        inputTokens: stepAttempts.inputTokens,
        outputTokens: stepAttempts.outputTokens,
        cachedTokens: stepAttempts.cachedTokens,
        failureSummary: stepAttempts.failureSummary,
        createdAt: stepAttempts.createdAt,
        completedAt: stepAttempts.completedAt
      })
      .from(stepAttempts)
      .innerJoin(runs, eq(runs.id, stepAttempts.runId))
      .where(
        and(
          eq(stepAttempts.workspaceId, input.workspaceId),
          eq(runs.workspaceId, input.workspaceId),
          isNotNull(stepAttempts.choiceRecordJson),
          readableRun(input.reader),
          input.teamId === undefined ? undefined : eq(runs.teamId, input.teamId),
          input.loop === undefined ? undefined : eq(runs.loopId, input.loop),
          sql`(${inWindowSql(effectiveTimeSql, since, until)} OR ${inWindowSql(firstAttemptCreatedAtSql, since, until)})`
        )
      )
      .orderBy(asc(stepAttempts.runId), asc(stepAttempts.stepKey), asc(stepAttempts.attempt), asc(stepAttempts.id))

    const attemptIds = attempts.map(row => row.id)
    const findingsByKey = new Map<string, AgentReportFindingRow>()

    for (let offset = 0; offset < attemptIds.length; offset += findingOverlapChunkSize) {
      const chunk = attemptIds.slice(offset, offset + findingOverlapChunkSize)

      const rows = yield* db
        .select({
          reviewLineage: reviewFindings.reviewLineage,
          findingId: reviewFindings.findingId,
          raisedBy: reviewFindings.raisedBy,
          fate: reviewFindings.fate
        })
        .from(reviewFindings)
        .innerJoin(runs, eq(runs.id, reviewFindings.reviewRunId))
        .where(
          and(
            eq(reviewFindings.workspaceId, input.workspaceId),
            eq(runs.workspaceId, input.workspaceId),
            readableRun(input.reader),
            sql`${reviewFindings.raisedBy} && ${timestampArraySql(chunk)}`
          )
        )

      for (const row of rows)
        findingsByKey.set(`${row.reviewLineage.length}:${row.reviewLineage}:${row.findingId}`, {
          raisedBy: row.raisedBy,
          fate: row.fate
        })
    }

    return buildAgentReport({
      since,
      ...(until === undefined ? undefined : { until }),
      ...(input.agent === undefined ? undefined : { agent: input.agent }),
      ...(input.exact === undefined ? undefined : { exact: input.exact }),
      ...(input.loop === undefined ? undefined : { loop: input.loop }),
      ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
      ...(input.by === undefined ? undefined : { by: input.by }),
      attempts,
      findings: [...findingsByKey.values()]
    })
  })
