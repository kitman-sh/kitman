import {
  bettingConfidenceSequence,
  clusterSignStatistic,
  createId,
  experimentGuardrailErrorRate,
  experimentMeasureSpecOf,
  isGuardrailVetoed,
  notificationPreferenceOf,
  type ChoiceRecord,
  type ExperimentGuardrail,
  type ExperimentOwner,
  type ExperimentVeto,
  type SignalName
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import {
  experimentAssignments,
  experimentRevisions,
  experiments,
  members,
  notifications as notificationRecords,
  organizations,
  runs,
  signals,
  stepAttempts,
  teamMembers,
  teams,
  type ProgramStepLaunch
} from '@kitman/db'
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { experimentUnitKey } from './experiment-assignment'
import type { Transaction } from './program-run/agent-step-unit'
import { workspaceNotificationPreferences } from './workspace-preferences'

type Reader = KitmanDbValue | Transaction

const terminalRunStatuses = new Set<string>(['completed', 'failed', 'canceled', 'expired'])

const terminalAttemptStatuses = new Set<string>(['completed', 'failed', 'canceled'])

const ownerOfRow = (row: { readonly workspaceId: string; readonly teamId: string | null }): ExperimentOwner => ({
  workspaceId: row.workspaceId,
  ...(row.teamId === null ? undefined : { teamId: row.teamId })
})

const ownerWhere = (owner: ExperimentOwner) =>
  and(
    eq(experiments.workspaceId, owner.workspaceId),
    owner.teamId === undefined ? isNull(experiments.teamId) : eq(experiments.teamId, owner.teamId)
  )

/** True when an Experiment uses live traffic placement (`split`/`canary`) with shares or canary steps. */
export const isLiveTrafficExperimentRow = (row: {
  readonly design: string
  readonly sharesJson: unknown
  readonly stepsJson: unknown
}): boolean =>
  (row.design === 'split' && row.sharesJson !== null) || (row.design === 'canary' && row.stepsJson !== null)

const didLiveAttemptFallBack = (attempt: {
  readonly launchJson: ProgramStepLaunch | null
  readonly choiceRecordJson: ChoiceRecord | null
}): boolean =>
  attempt.choiceRecordJson?.arm?.unavailableReason === 'arm_unavailable' ||
  attempt.launchJson?.arm?.unavailableReason === 'arm_unavailable' ||
  (attempt.choiceRecordJson?.claim !== undefined && attempt.choiceRecordJson.claim.chosenIndex > 0) ||
  (attempt.launchJson?.launchedChoice !== undefined && attempt.launchJson.launchedChoice > 0) ||
  attempt.launchJson?.firstPassedOver !== undefined

const claimedAtMsOf = (record: ChoiceRecord | null): number | undefined => {
  const claimedAt = record?.claim?.claimedAt

  if (claimedAt === undefined) return undefined

  const ms = Date.parse(claimedAt)

  return Number.isFinite(ms) ? ms : undefined
}

const meanOf = (values: readonly number[]): number => {
  let sum = 0

  for (const value of values) sum += value

  return sum / values.length
}

/**
 * Returns the user ids who may edit an Experiment (mirrors `agent-rule.ts` editor visibility):
 * - Workspace Experiment: Workspace owners and admins.
 * - Private Team Experiment: members of the Team who are also Workspace members.
 * - Open Team Experiment: all Workspace members.
 */
export const experimentEditorUserIds = (tx: Reader, owner: ExperimentOwner): Effect.Effect<readonly string[], Error> =>
  Effect.gen(function* () {
    if (owner.teamId === undefined) {
      const rows = yield* tx
        .select({ userId: members.userId })
        .from(members)
        .where(and(eq(members.organizationId, owner.workspaceId), inArray(members.role, ['owner', 'admin'])))

      return [...new Set(rows.map(row => row.userId))]
    }

    const [team] = yield* tx
      .select({ visibility: teams.visibility })
      .from(teams)
      .where(and(eq(teams.id, owner.teamId), eq(teams.organizationId, owner.workspaceId)))
      .limit(1)

    if (team === undefined) return []

    const rows =
      team.visibility === 'private'
        ? yield* tx
            .select({ userId: teamMembers.userId })
            .from(teamMembers)
            .innerJoin(
              members,
              and(eq(members.userId, teamMembers.userId), eq(members.organizationId, owner.workspaceId))
            )
            .where(eq(teamMembers.teamId, owner.teamId))
        : yield* tx
            .select({ userId: members.userId })
            .from(members)
            .where(eq(members.organizationId, owner.workspaceId))

    return [...new Set(rows.map(row => row.userId))]
  })

export interface LiveTrafficAttemptData {
  readonly stepAttemptId: string
  readonly runId: string
  readonly stepKey: string
  readonly status: string
  readonly runStatus: string
  readonly runCompletedAtMs?: number | undefined
  readonly fellBack: boolean
  readonly armUnavailable: boolean
  readonly chosenIndex: number | undefined
  readonly tokensReported: boolean | null
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly cachedTokens: number | null
  readonly completedAtMs: number
  readonly claimedAtMs: number | undefined
  readonly skippedChoices: number | undefined
}

export interface LiveTrafficUnit {
  readonly unitKey: string
  readonly arm: string
  readonly stepIndex: number
  readonly completedAtMs: number
  readonly attempts: readonly LiveTrafficAttemptData[]
}

export interface LiveTrafficPair {
  readonly stepIndex: number
  readonly index: number
  readonly baseline: LiveTrafficUnit
  readonly challenger: LiveTrafficUnit
}

export interface LiveTrafficExcludedCounts {
  readonly incomplete: number
  readonly armUnavailable: number
  readonly skipped: number
  readonly missingData: number
  readonly total: number
}

const loadLatestNumericSignalsIn = (
  db: Reader,
  workspaceId: string,
  subjectKind: 'attempt' | 'step',
  subjectIds: readonly string[],
  names: readonly SignalName[]
): Effect.Effect<Map<string, number>, Error> =>
  Effect.gen(function* () {
    const map = new Map<string, number>()

    if (subjectIds.length === 0 || names.length === 0) return map

    const uniqueIds = [...new Set(subjectIds)]

    const rows = yield* db
      .select({
        subjectId: signals.subjectId,
        name: signals.name,
        valueKind: signals.valueKind,
        valueNumber: signals.valueNumber
      })
      .from(signals)
      .where(
        and(
          eq(signals.workspaceId, workspaceId),
          eq(signals.subjectKind, subjectKind),
          inArray(signals.subjectId, uniqueIds),
          inArray(signals.name, [...names]),
          sql`NOT EXISTS (SELECT 1 FROM signals s2 WHERE s2.supersedes = ${signals.id})`
        )
      )
      .orderBy(desc(signals.at), desc(signals.id))

    for (const row of rows) {
      const key = `${row.subjectId}\0${row.name}`

      if (map.has(key)) continue

      if (row.valueKind === 'number' && row.valueNumber !== null && Number.isFinite(row.valueNumber)) {
        map.set(key, row.valueNumber)
      }
    }

    return map
  })

const numericSignalValueOf = (
  measureName: string,
  data: LiveTrafficAttemptData,
  attemptSignals: Map<string, number>,
  stepSignals: Map<string, number>
): number | undefined => {
  if (measureName === 'tokens.input') {
    if (data.tokensReported === true && data.inputTokens !== null && Number.isFinite(data.inputTokens)) {
      return data.inputTokens
    }

    return attemptSignals.get(`${data.stepAttemptId}\0tokens.input`)
  }

  if (measureName === 'tokens.output') {
    if (data.tokensReported === true && data.outputTokens !== null && Number.isFinite(data.outputTokens)) {
      return data.outputTokens
    }

    return attemptSignals.get(`${data.stepAttemptId}\0tokens.output`)
  }

  if (measureName === 'tokens.cache') {
    if (data.tokensReported === true && data.cachedTokens !== null && Number.isFinite(data.cachedTokens)) {
      return data.cachedTokens
    }

    return attemptSignals.get(`${data.stepAttemptId}\0tokens.cache`)
  }

  if (measureName === 'price.usd') {
    return attemptSignals.get(`${data.stepAttemptId}\0price.usd`)
  }

  if (measureName === 'latency.ms') {
    const fromSignal = attemptSignals.get(`${data.stepAttemptId}\0latency.ms`)

    if (fromSignal !== undefined) return fromSignal

    if (data.status === 'completed' && data.claimedAtMs !== undefined) {
      const delta = data.completedAtMs - data.claimedAtMs

      return delta >= 0 ? delta : undefined
    }

    return undefined
  }

  if (measureName === 'holds.hit') {
    const fromSignal = attemptSignals.get(`${data.stepAttemptId}\0holds.hit`)

    if (fromSignal !== undefined) return fromSignal

    return data.skippedChoices
  }

  if (measureName === 'attempts.to_serve') {
    if (data.fellBack || data.armUnavailable) {
      return Math.max(2, (data.chosenIndex ?? 1) + 1)
    }

    if (data.status === 'completed') {
      const fromStepSignal = stepSignals.get(`${data.runId}:${data.stepKey}\0attempts.to_serve`)

      if (fromStepSignal !== undefined) return fromStepSignal

      return data.chosenIndex !== undefined ? data.chosenIndex + 1 : 1
    }

    if (data.status === 'failed' || data.status === 'canceled') {
      return Math.max(2, (data.chosenIndex ?? 0) + 2)
    }

    return undefined
  }

  return undefined
}

const servedValueOf = (data: LiveTrafficAttemptData): 0 | 1 | undefined => {
  if (data.fellBack || data.armUnavailable) return 0

  if (data.status === 'completed') return 1

  if (data.status === 'failed' || data.status === 'canceled') return 0

  return undefined
}

const safeUnitKey = (
  unit: 'step' | 'run' | 'task' | 'person',
  context: {
    readonly stepKey: string
    readonly runId: string
    readonly taskId: string | null
    readonly personId: string | null
  }
): string | undefined => {
  try {
    return experimentUnitKey(unit, context)
  } catch {
    return undefined
  }
}

export interface LoadedLiveTrafficData {
  readonly completedUnits: readonly LiveTrafficUnit[]
  readonly incompleteUnitCount: number
  readonly attemptSignals: Map<string, number>
  readonly stepSignals: Map<string, number>
}

/**
 * Loads sticky live assignments and their non-vetoed attempts for a split or canary Experiment.
 * Units assigned after a veto (`vetoedAt IS NOT NULL`) and Steps redirected by a veto
 * (`choiceRecord.arm.vetoed === true`) are excluded so pre-veto history remains unconfounded.
 */
export const loadLiveTrafficDataIn = (
  db: Reader,
  owner: ExperimentOwner,
  experiment: typeof experiments.$inferSelect
): Effect.Effect<LoadedLiveTrafficData, Error> =>
  Effect.gen(function* () {
    const assignments = yield* db
      .select({
        unitKey: experimentAssignments.unitKey,
        arm: experimentAssignments.arm,
        stepIndex: experimentAssignments.stepIndex
      })
      .from(experimentAssignments)
      .where(
        and(
          eq(experimentAssignments.workspaceId, owner.workspaceId),
          eq(experimentAssignments.experimentId, experiment.id),
          isNull(experimentAssignments.vetoedAt)
        )
      )

    if (assignments.length === 0) {
      return {
        completedUnits: [],
        incompleteUnitCount: 0,
        attemptSignals: new Map(),
        stepSignals: new Map()
      }
    }

    const assignmentByUnitKey = new Map(
      assignments.map(row => [
        row.unitKey,
        {
          arm: row.arm,
          stepIndex: row.stepIndex ?? 0
        }
      ])
    )

    const attemptRows = yield* db
      .select({
        id: stepAttempts.id,
        runId: stepAttempts.runId,
        taskId: stepAttempts.taskId,
        stepKey: stepAttempts.stepKey,
        status: stepAttempts.status,
        tokensReported: stepAttempts.tokensReported,
        inputTokens: stepAttempts.inputTokens,
        outputTokens: stepAttempts.outputTokens,
        cachedTokens: stepAttempts.cachedTokens,
        launchJson: stepAttempts.launchJson,
        choiceRecordJson: stepAttempts.choiceRecordJson,
        completedAt: stepAttempts.completedAt,
        updatedAt: stepAttempts.updatedAt,
        runStatus: runs.status,
        runRequestedBy: sql<string | null>`${runs.triggerJson}->'metadata'->>'requestedByUserId'`,
        runCompletedAt: runs.completedAt
      })
      .from(stepAttempts)
      .innerJoin(runs, eq(runs.id, stepAttempts.runId))
      .where(
        and(
          eq(stepAttempts.workspaceId, owner.workspaceId),
          sql`coalesce(${stepAttempts.choiceRecordJson}->'arm'->>'experimentId', ${stepAttempts.launchJson}->'arm'->>'experimentId') = ${experiment.id}`
        )
      )

    const attemptsByUnit = new Map<string, LiveTrafficAttemptData[]>()
    const attemptIds: string[] = []
    const stepSubjectIds: string[] = []

    for (const row of attemptRows) {
      const armRecord = row.choiceRecordJson?.arm ?? row.launchJson?.arm

      // Exclude attempts redirected to baseline after a guardrail veto.
      if (armRecord?.vetoed === true) continue

      const unitKey = safeUnitKey(experiment.unit, {
        stepKey: row.stepKey,
        runId: row.runId,
        taskId: row.taskId,
        personId: row.runRequestedBy
      })

      if (unitKey === undefined || !assignmentByUnitKey.has(unitKey)) continue

      const fellBack = didLiveAttemptFallBack({
        launchJson: row.launchJson,
        choiceRecordJson: row.choiceRecordJson
      })

      const armUnavailable =
        armRecord?.unavailableReason === 'arm_unavailable' || (fellBack && armRecord?.role === 'live_arm')

      const completedAtMs = (row.completedAt ?? row.runCompletedAt ?? row.updatedAt).getTime()

      let bucket = attemptsByUnit.get(unitKey)

      if (bucket === undefined) {
        bucket = []
        attemptsByUnit.set(unitKey, bucket)
      }

      bucket.push({
        stepAttemptId: row.id,
        runId: row.runId,
        stepKey: row.stepKey,
        status: row.status,
        runStatus: row.runStatus,
        ...(row.runCompletedAt === null ? undefined : { runCompletedAtMs: row.runCompletedAt.getTime() }),
        fellBack,
        armUnavailable,
        chosenIndex: row.choiceRecordJson?.claim?.chosenIndex,
        tokensReported: row.tokensReported,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        cachedTokens: row.cachedTokens,
        completedAtMs,
        claimedAtMs: claimedAtMsOf(row.choiceRecordJson),
        skippedChoices: row.choiceRecordJson?.claim?.skipped.length
      })

      attemptIds.push(row.id)
      stepSubjectIds.push(`${row.runId}:${row.stepKey}`)
    }

    const [attemptSignals, stepSignals] = yield* Effect.all([
      loadLatestNumericSignalsIn(db, owner.workspaceId, 'attempt', attemptIds, [
        'tokens.input',
        'tokens.output',
        'tokens.cache',
        'price.usd',
        'latency.ms',
        'holds.hit'
      ]),
      loadLatestNumericSignalsIn(db, owner.workspaceId, 'step', stepSubjectIds, ['attempts.to_serve'])
    ])

    const isStopped = experiment.status === 'stopped' || experiment.status === 'concluded'
    const completedUnits: LiveTrafficUnit[] = []
    let incompleteUnitCount = 0

    for (const [unitKey, meta] of assignmentByUnitKey) {
      const unitAttempts = attemptsByUnit.get(unitKey)

      if (unitAttempts === undefined || unitAttempts.length === 0) {
        if (isStopped) incompleteUnitCount++
        continue
      }

      if (experiment.unit === 'task') {
        const attemptsByRun = new Map<string, LiveTrafficAttemptData[]>()

        for (const attempt of unitAttempts) {
          let runBucket = attemptsByRun.get(attempt.runId)

          if (runBucket === undefined) {
            runBucket = []
            attemptsByRun.set(attempt.runId, runBucket)
          }

          runBucket.push(attempt)
        }

        const terminalRuns: {
          readonly runId: string
          readonly completedAtMs: number
          readonly attempts: LiveTrafficAttemptData[]
        }[] = []

        for (const [runId, runAttempts] of attemptsByRun) {
          const isTerminalRun =
            runAttempts.every(attempt => terminalRunStatuses.has(attempt.runStatus)) ||
            (isStopped &&
              runAttempts.every(
                attempt => terminalRunStatuses.has(attempt.runStatus) || terminalAttemptStatuses.has(attempt.status)
              ))

          if (!isTerminalRun) continue

          let runCompletedAtMs = 0

          for (const attempt of runAttempts) {
            const candidateMs = attempt.runCompletedAtMs ?? attempt.completedAtMs

            if (candidateMs > runCompletedAtMs) runCompletedAtMs = candidateMs
          }

          terminalRuns.push({ runId, completedAtMs: runCompletedAtMs, attempts: runAttempts })
        }

        if (terminalRuns.length === 0) {
          incompleteUnitCount++
          continue
        }

        // Anchor task completion to the first terminal Run so a later Run for the same Task
        // cannot shift its completedAtMs or within-step pairing index.
        terminalRuns.sort((left, right) => {
          if (left.completedAtMs !== right.completedAtMs) return left.completedAtMs - right.completedAtMs

          return left.runId.localeCompare(right.runId)
        })

        const firstTerminal = terminalRuns[0]

        if (firstTerminal === undefined) {
          incompleteUnitCount++
          continue
        }

        completedUnits.push({
          unitKey,
          arm: meta.arm,
          stepIndex: meta.stepIndex,
          completedAtMs: firstTerminal.completedAtMs,
          attempts: firstTerminal.attempts
        })
        continue
      }

      const unitComplete =
        experiment.unit === 'step'
          ? unitAttempts.every(attempt => terminalAttemptStatuses.has(attempt.status))
          : unitAttempts.every(attempt => terminalRunStatuses.has(attempt.runStatus)) ||
            (isStopped &&
              unitAttempts.every(
                attempt => terminalRunStatuses.has(attempt.runStatus) || terminalAttemptStatuses.has(attempt.status)
              ))

      if (!unitComplete) {
        incompleteUnitCount++
        continue
      }

      let completedAtMs = 0

      for (const attempt of unitAttempts) {
        if (attempt.completedAtMs > completedAtMs) completedAtMs = attempt.completedAtMs
      }

      completedUnits.push({
        unitKey,
        arm: meta.arm,
        stepIndex: meta.stepIndex,
        completedAtMs,
        attempts: unitAttempts
      })
    }

    return {
      completedUnits,
      incompleteUnitCount,
      attemptSignals,
      stepSignals
    }
  })

/**
 * Pairs the k-th completed challenger unit with the k-th completed baseline unit in completion order
 * strictly within the same canary step (or single split period, stepIndex 0). Pairs never cross steps.
 */
export const buildWithinStepPairs = (
  completedUnits: readonly LiveTrafficUnit[],
  baseline: string,
  challenger: string
): readonly LiveTrafficPair[] => {
  const stepBuckets = new Map<number, { readonly base: LiveTrafficUnit[]; readonly chal: LiveTrafficUnit[] }>()

  for (const unit of completedUnits) {
    if (unit.arm !== baseline && unit.arm !== challenger) continue

    let bucket = stepBuckets.get(unit.stepIndex)

    if (bucket === undefined) {
      bucket = { base: [], chal: [] }
      stepBuckets.set(unit.stepIndex, bucket)
    }

    if (unit.arm === baseline) bucket.base.push(unit)
    else bucket.chal.push(unit)
  }

  const compareUnits = (left: LiveTrafficUnit, right: LiveTrafficUnit): number => {
    if (left.completedAtMs !== right.completedAtMs) return left.completedAtMs - right.completedAtMs

    return left.unitKey.localeCompare(right.unitKey)
  }

  const sortedSteps = [...stepBuckets.keys()].sort((a, b) => a - b)
  const pairs: LiveTrafficPair[] = []

  for (const stepIndex of sortedSteps) {
    const bucket = stepBuckets.get(stepIndex)

    if (bucket === undefined) continue

    const baseUnits = bucket.base.sort(compareUnits)
    const chalUnits = bucket.chal.sort(compareUnits)
    const count = Math.min(baseUnits.length, chalUnits.length)

    for (let k = 0; k < count; k++) {
      const baseUnit = baseUnits[k]
      const chalUnit = chalUnits[k]

      if (baseUnit !== undefined && chalUnit !== undefined) {
        pairs.push({
          stepIndex,
          index: k,
          baseline: baseUnit,
          challenger: chalUnit
        })
      }
    }
  }

  return pairs
}

const unitMeasureValue = (
  unit: LiveTrafficUnit,
  measureName: string,
  intentionToTreat: boolean,
  attemptSignals: Map<string, number>,
  stepSignals: Map<string, number>
):
  | { readonly kind: 'value'; readonly value: number }
  | { readonly kind: 'arm_unavailable' }
  | { readonly kind: 'missing' } => {
  const values: number[] = []
  let sawArmUnavailable = false

  for (const attempt of unit.attempts) {
    if (!intentionToTreat && (attempt.fellBack || attempt.armUnavailable)) {
      sawArmUnavailable = true
      continue
    }

    const value =
      measureName === 'served'
        ? servedValueOf(attempt)
        : numericSignalValueOf(measureName, attempt, attemptSignals, stepSignals)

    if (value !== undefined) values.push(value)
  }

  if (values.length > 0) return { kind: 'value', value: meanOf(values) }

  if (sawArmUnavailable) return { kind: 'arm_unavailable' }

  return { kind: 'missing' }
}

export interface LiveTrafficSeriesResult {
  readonly stats: readonly number[]
  readonly excluded: LiveTrafficExcludedCounts
}

const emptyGuardrailResults: readonly GuardrailVetoEvaluationResult[] = []

/**
 * Computes per-pair statistics for a split or canary measure/guardrail over within-step pairs:
 * - boolean (`served`): `challengerUnitRate - baselineUnitRate` in `[-1, 1]` (intention-to-treat)
 * - numeric (`tokens.*`, `latency.ms`, `attempts.to_serve`, `holds.hit`): `clusterSignStatistic(baseMean, chalMean)` in `{0, 0.5, 1}`
 */
export const computeLiveTrafficSeries = (
  data: LoadedLiveTrafficData,
  baseline: string,
  challenger: string,
  measureName: string
): LiveTrafficSeriesResult => {
  const spec = experimentMeasureSpecOf(measureName)

  if (spec === undefined) {
    return {
      stats: [],
      excluded: {
        incomplete: data.incompleteUnitCount,
        armUnavailable: 0,
        skipped: 0,
        missingData: 0,
        total: data.incompleteUnitCount
      }
    }
  }

  const pairs = buildWithinStepPairs(data.completedUnits, baseline, challenger)
  const stats: number[] = []
  let armUnavailable = 0
  let missingData = 0

  for (const pair of pairs) {
    const baseRes = unitMeasureValue(
      pair.baseline,
      measureName,
      spec.intentionToTreat,
      data.attemptSignals,
      data.stepSignals
    )

    const chalRes = unitMeasureValue(
      pair.challenger,
      measureName,
      spec.intentionToTreat,
      data.attemptSignals,
      data.stepSignals
    )

    if (baseRes.kind === 'arm_unavailable' || chalRes.kind === 'arm_unavailable') {
      armUnavailable++
      continue
    }

    if (baseRes.kind === 'missing' || chalRes.kind === 'missing') {
      missingData++
      continue
    }

    if (spec.kind === 'difference') {
      stats.push(Math.max(-1, Math.min(1, chalRes.value - baseRes.value)))
    } else {
      stats.push(clusterSignStatistic(baseRes.value, chalRes.value))
    }
  }

  return {
    stats,
    excluded: {
      incomplete: data.incompleteUnitCount,
      armUnavailable,
      skipped: 0,
      missingData,
      total: data.incompleteUnitCount + armUnavailable + missingData
    }
  }
}

export interface GuardrailVetoEvaluationResult {
  readonly vetoed: boolean
  readonly veto?: ExperimentVeto | undefined
}

const formatVetoNotificationReason = (veto: ExperimentVeto): string =>
  `Guardrail "${veto.signal}" (margin ${veto.margin}) vetoed arm "${veto.challenger}" vs baseline "${veto.baseline}": ` +
  `interval=[${veto.interval.low.toFixed(4)}, ${veto.interval.high.toFixed(4)}] on n=${veto.nPairs} within-step pairs ` +
  `(errorRate=${veto.errorRate}). New and existing units now route to baseline.`

/**
 * Evaluates all person-written guardrails for a running split or canary Experiment inside a transaction
 * holding `experiments FOR UPDATE`. On the first guardrail whose betting confidence sequence at
 * `errorRate / guardrails.length` shows the challenger worse than baseline by more than `margin`:
 * - persists `veto_json` on the Experiment (keeping `status = 'running'` so live traffic redirects to baseline);
 * - writes a `vetoed` revision;
 * - sends ONE `experiment_vetoed` Inbox Notification per editor (respecting private Team visibility and
 *   workspace notification preferences).
 */
export const evaluateExperimentGuardrailsIn = (
  tx: Transaction,
  owner: ExperimentOwner,
  current: typeof experiments.$inferSelect,
  now: Date
): Effect.Effect<GuardrailVetoEvaluationResult, Error> =>
  Effect.gen(function* () {
    if (current.vetoJson !== null) {
      return { vetoed: true, veto: current.vetoJson }
    }

    if (current.status !== 'running' || !isLiveTrafficExperimentRow(current)) {
      return { vetoed: false }
    }

    const guardrails: readonly ExperimentGuardrail[] = current.guardrailsJson ?? []

    if (guardrails.length === 0) return { vetoed: false }

    const alpha = experimentGuardrailErrorRate(current.errorRate, guardrails.length)

    if (alpha === null) return { vetoed: false }

    const loaded = yield* loadLiveTrafficDataIn(tx, owner, current)

    const challengers = current.armsJson.filter(arm => arm.name !== current.baseline)

    let triggeredVeto: ExperimentVeto | undefined

    for (const challenger of challengers) {
      for (const guardrail of guardrails) {
        const spec = experimentMeasureSpecOf(guardrail.signal)

        if (spec === undefined) continue

        const series = computeLiveTrafficSeries(loaded, current.baseline, challenger.name, guardrail.signal)

        if (series.stats.length === 0) continue

        const cs = bettingConfidenceSequence(series.stats, {
          alpha,
          domain: spec.kind === 'sign' ? 'unit' : 'signed'
        })

        if (
          isGuardrailVetoed({
            kind: spec.kind,
            margin: guardrail.margin,
            interval: { low: cs.low, high: cs.high },
            nPairs: cs.n
          })
        ) {
          triggeredVeto = {
            signal: guardrail.signal,
            margin: guardrail.margin,
            challenger: challenger.name,
            baseline: current.baseline,
            interval: { low: cs.low, high: cs.high },
            nPairs: cs.n,
            errorRate: current.errorRate,
            ...(current.currentStepIndex === null ? undefined : { stepIndex: current.currentStepIndex }),
            vetoedAt: now.toISOString()
          }
          break
        }
      }

      if (triggeredVeto !== undefined) break
    }

    if (triggeredVeto === undefined) return { vetoed: false }

    const revision = current.revision + 1

    const [updated] = yield* tx
      .update(experiments)
      .set({
        vetoJson: triggeredVeto,
        revision,
        updatedAt: now
      })
      .where(and(eq(experiments.id, current.id), isNull(experiments.vetoJson)))
      .returning()

    if (updated === undefined) {
      return { vetoed: true, veto: triggeredVeto }
    }

    yield* tx.insert(experimentRevisions).values({
      id: createId(),
      experimentId: updated.id,
      workspaceId: updated.workspaceId,
      teamId: updated.teamId,
      revision: updated.revision,
      action: 'vetoed',
      name: updated.name,
      matchJson: updated.matchJson,
      armsJson: updated.armsJson,
      baseline: updated.baseline,
      design: updated.design,
      sharesJson: updated.sharesJson,
      stepsJson: updated.stepsJson,
      currentStepIndex: updated.currentStepIndex,
      guardrailsJson: updated.guardrailsJson,
      vetoJson: triggeredVeto,
      sampleJson: updated.sampleJson,
      unit: updated.unit,
      measureJson: updated.measureJson,
      errorRate: updated.errorRate,
      stop: updated.stop,
      status: updated.status,
      createdBy: 'system',
      createdAt: now
    })

    const [workspace] = yield* tx
      .select({ metadata: organizations.metadata })
      .from(organizations)
      .where(eq(organizations.id, owner.workspaceId))
      .limit(1)

    const notificationsEnabled = workspaceNotificationPreferences(workspace?.metadata)[
      notificationPreferenceOf('experiment_vetoed')
    ]

    if (notificationsEnabled) {
      const editors = yield* experimentEditorUserIds(tx, owner)

      if (editors.length > 0) {
        yield* tx
          .insert(notificationRecords)
          .values(
            editors.map(recipientUserId => ({
              id: createId(),
              recipientUserId,
              workspaceId: owner.workspaceId,
              kind: 'experiment_vetoed' as const,
              subjectKind: 'experiment' as const,
              subjectId: updated.id,
              actorId: null,
              cause: `vetoed:${triggeredVeto.signal}:${triggeredVeto.challenger}`,
              payloadJson: {
                cause: updated.name,
                reason: formatVetoNotificationReason(triggeredVeto)
              },
              createdAt: now
            }))
          )
          .onConflictDoNothing()
      }
    }

    return { vetoed: true, veto: triggeredVeto }
  })

/**
 * Evaluates guardrails for a single running split or canary Experiment inside a transaction
 * holding `experiments FOR UPDATE`.
 */
export const evaluateExperimentGuardrails = (
  db: KitmanDbValue,
  owner: ExperimentOwner,
  experimentId: string,
  options?: { readonly now?: Date | undefined }
): Effect.Effect<GuardrailVetoEvaluationResult, Error> =>
  Effect.gen(function* () {
    const now = options?.now ?? (yield* currentDate)

    return yield* db.transaction(tx =>
      Effect.gen(function* () {
        const [current] = yield* tx
          .select()
          .from(experiments)
          .where(and(ownerWhere(owner), eq(experiments.id, experimentId), isNull(experiments.deletedAt)))
          .limit(1)
          .for('update')

        if (current === undefined) {
          return yield* new ApplicationNotFoundError(`Experiment "${experimentId}" not found`)
        }

        return yield* evaluateExperimentGuardrailsIn(tx, owner, current, now)
      })
    )
  })

export interface LiveTrafficGuardrailTarget {
  readonly workspaceId: string
  readonly runId: string
}

/**
 * Extracts the Run target for post-commit guardrail evaluation when a settled `StepAttempt`
 * carries a live-traffic `split` or `canary` arm.
 */
export const liveTrafficGuardrailTargetOf = (attempt: {
  readonly workspaceId: string
  readonly runId: string
  readonly choiceRecordJson?: { readonly arm?: { readonly design?: string } } | null
  readonly launchJson: { readonly arm?: { readonly design?: string } } | null
}): LiveTrafficGuardrailTarget | undefined => {
  const design = attempt.choiceRecordJson?.arm?.design ?? attempt.launchJson?.arm?.design

  return design === 'split' || design === 'canary'
    ? { workspaceId: attempt.workspaceId, runId: attempt.runId }
    : undefined
}

/**
 * Finds running split/canary Experiments referenced by `stepAttempts` in `runId` and evaluates
 * their guardrails post-commit. Best-effort: logs failures without rejecting.
 */
export const evaluateGuardrailsForRun = (
  db: KitmanDbValue,
  workspaceId: string,
  runId: string,
  options?: { readonly now?: Date | undefined }
): Effect.Effect<readonly GuardrailVetoEvaluationResult[]> =>
  Effect.gen(function* () {
    const rows = yield* db
      .selectDistinct({
        id: experiments.id,
        workspaceId: experiments.workspaceId,
        teamId: experiments.teamId
      })
      .from(stepAttempts)
      .innerJoin(
        experiments,
        sql`${experiments.id} = coalesce(${stepAttempts.choiceRecordJson}->'arm'->>'experimentId', ${stepAttempts.launchJson}->'arm'->>'experimentId')`
      )
      .where(
        and(
          eq(stepAttempts.workspaceId, workspaceId),
          eq(stepAttempts.runId, runId),
          eq(experiments.workspaceId, workspaceId),
          eq(experiments.status, 'running'),
          isNull(experiments.vetoJson),
          isNull(experiments.deletedAt),
          inArray(experiments.design, ['split', 'canary'])
        )
      )

    const results: GuardrailVetoEvaluationResult[] = []

    for (const row of rows) {
      const evaluated = yield* evaluateExperimentGuardrails(db, ownerOfRow(row), row.id, options).pipe(
        Effect.catch(error =>
          error instanceof ApplicationNotFoundError || error instanceof ApplicationError
            ? Effect.undefined
            : Effect.as(
                Effect.logWarning(
                  'experiment_guardrail_eval_failed',
                  { workspaceId, experimentId: row.id },
                  error.message
                ),
                undefined
              )
        )
      )

      if (evaluated !== undefined) results.push(evaluated)
    }

    return results
  }).pipe(
    Effect.catch(error =>
      Effect.as(
        Effect.logWarning('experiment_guardrail_eval_failed', { workspaceId, runId }, error.message),
        emptyGuardrailResults
      )
    )
  )
