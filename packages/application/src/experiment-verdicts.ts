import {
  allExperimentMeasuresDecided,
  bettingConfidenceSequence,
  canonicalExperimentArmSetKey,
  canonicalExperimentMatchKey,
  classifierAgreementExperimentAgent,
  clusterQualityContrast,
  clusterSignStatistic,
  computeAAFloor,
  createId,
  decideMeasureVerdict,
  experimentMeasureSpecOf,
  experimentPerIntervalErrorRate,
  isAAExperiment,
  isClassifierAgreementExperiment,
  qualifyingExperimentArms,
  type ChoiceRecord,
  type Experiment,
  type ExperimentAAFloor,
  type ExperimentArm,
  type ExperimentArmSet,
  type ExperimentConcludedReason,
  type ExperimentMatch,
  type ExperimentMeasureVerdict,
  type ExperimentOwner,
  type ExperimentProposalOutcome,
  type ExperimentVerdictExcludedCounts,
  type ExperimentVerdictSummary,
  type SignalName
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import {
  experimentFindingPairings,
  experimentPairElements,
  experimentReplaySkips,
  experimentRevisions,
  experiments,
  experimentSideAttempts,
  reviewFindings,
  runs,
  signals,
  stepAttempts,
  type ProgramStepLaunch
} from '@kitman/db'
import { and, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { computeClassifierAgreementSeriesIn } from './classifier-agreement-experiment'
import type { KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { cancelExperimentSideAttemptsIn, markIncompletePairElementsOnStopIn } from './experiment-pair-elements'
import { findAutoExperimentProposalIdIn, openExperimentProposalIn } from './experiment-proposal-writer'
import {
  computeLiveTrafficSeries,
  evaluateExperimentGuardrailsIn,
  isLiveTrafficExperimentRow,
  loadLiveTrafficDataIn
} from './experiment-traffic'
import type { Transaction } from './program-run/agent-step-unit'

type Reader = KitmanDbValue | Transaction

const maxRootHops = 100

const terminalRunStatuses = new Set<string>(['completed', 'failed', 'canceled', 'expired'])

const ownerOfRow = (row: { readonly workspaceId: string; readonly teamId: string | null }): ExperimentOwner => ({
  workspaceId: row.workspaceId,
  ...(row.teamId === null ? undefined : { teamId: row.teamId })
})

const ownerWhere = (owner: ExperimentOwner) =>
  and(
    eq(experiments.workspaceId, owner.workspaceId),
    owner.teamId === undefined ? isNull(experiments.teamId) : eq(experiments.teamId, owner.teamId)
  )

export const toExperimentRow = (row: typeof experiments.$inferSelect): Experiment => ({
  id: row.id,
  owner: ownerOfRow(row),
  name: row.name,
  match: row.matchJson,
  arms: row.armsJson,
  baseline: row.baseline,
  design: row.design,
  ...(row.sharesJson === null ? undefined : { shares: row.sharesJson }),
  ...(row.stepsJson === null ? undefined : { steps: row.stepsJson }),
  ...(row.currentStepIndex === null ? undefined : { currentStepIndex: row.currentStepIndex }),
  ...(row.guardrailsJson === null ? undefined : { guardrails: row.guardrailsJson }),
  ...(row.vetoJson === null ? undefined : { veto: row.vetoJson }),
  ...(row.sampleJson === null ? undefined : { sample: row.sampleJson }),
  unit: row.unit,
  measure: row.measureJson,
  errorRate: row.errorRate,
  stop: row.stop,
  status: row.status,
  revision: row.revision,
  ...(row.startedAt === null ? undefined : { startedAt: row.startedAt.toISOString() }),
  ...(row.stoppedAt === null ? undefined : { stoppedAt: row.stoppedAt.toISOString() }),
  ...(row.aaFloor === null ? undefined : { aaFloor: row.aaFloor }),
  ...(row.aaExperimentId === null ? undefined : { aaExperimentId: row.aaExperimentId }),
  ...(row.aaErrorRate === null ? undefined : { aaErrorRate: row.aaErrorRate }),
  ...(row.concludedReason === null ? undefined : { concludedReason: row.concludedReason }),
  ...(row.sampleDrawnAt === null ? undefined : { sampleDrawnAt: row.sampleDrawnAt.toISOString() }),
  createdBy: row.createdBy,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString()
})

const didAttemptFallBack = (attempt: {
  readonly launchJson: ProgramStepLaunch | null
  readonly choiceRecordJson: ChoiceRecord | null
}): boolean =>
  attempt.choiceRecordJson?.arm?.unavailableReason === 'arm_unavailable' ||
  attempt.launchJson?.arm?.unavailableReason === 'arm_unavailable' ||
  (attempt.choiceRecordJson?.claim !== undefined && attempt.choiceRecordJson.claim.chosenIndex > 0) ||
  (attempt.launchJson?.launchedChoice !== undefined && attempt.launchJson.launchedChoice > 0) ||
  attempt.launchJson?.firstPassedOver !== undefined

export interface ConcludedAAFloorMatch {
  readonly id: string
  readonly aaFloor: number
  readonly aaErrorRate: number
}

/**
 * Finds the most recently concluded A/A Experiment in the same Owner whose normalized `match`
 * and baseline arm `set` match the candidate quality A/B Experiment.
 */
export const findConcludedAAExperimentIn = (
  db: Reader,
  owner: ExperimentOwner,
  match: ExperimentMatch,
  baselineSet: ExperimentArmSet
): Effect.Effect<ConcludedAAFloorMatch | undefined, Error> =>
  Effect.gen(function* () {
    const matchKey = canonicalExperimentMatchKey(match)
    const baselineKey = canonicalExperimentArmSetKey(baselineSet)

    const rows = yield* db
      .select({
        id: experiments.id,
        matchJson: experiments.matchJson,
        armsJson: experiments.armsJson,
        baseline: experiments.baseline,
        errorRate: experiments.errorRate,
        aaFloor: experiments.aaFloor,
        aaErrorRate: experiments.aaErrorRate
      })
      .from(experiments)
      .where(
        and(
          ownerWhere(owner),
          eq(experiments.status, 'concluded'),
          isNotNull(experiments.aaFloor),
          lt(experiments.aaFloor, 1),
          isNull(experiments.deletedAt)
        )
      )
      .orderBy(desc(experiments.stoppedAt), desc(experiments.updatedAt), desc(experiments.id))

    for (const row of rows) {
      if (row.aaFloor === null) continue

      if (!isAAExperiment(row.armsJson)) continue

      if (canonicalExperimentMatchKey(row.matchJson) !== matchKey) continue

      const baselineArm = row.armsJson.find(arm => arm.name === row.baseline)

      if (baselineArm === undefined) continue

      if (canonicalExperimentArmSetKey(baselineArm.set) !== baselineKey) continue

      return {
        id: row.id,
        aaFloor: row.aaFloor,
        aaErrorRate: row.aaErrorRate ?? row.errorRate
      }
    }

    return undefined
  })

interface RootRunInfo {
  readonly id: string
  readonly status: string
  readonly settledAtMs: number
}

const resolveRootRunsMapIn = (
  db: Reader,
  workspaceId: string,
  initialRunIds: readonly string[]
): Effect.Effect<Map<string, RootRunInfo>, Error> =>
  Effect.gen(function* () {
    const runRows = new Map<
      string,
      {
        readonly id: string
        readonly status: string
        readonly parentRunId: string | null
        readonly continuesRunId: string | null
        readonly completedAt: Date | null
        readonly updatedAt: Date
      }
    >()

    let frontier = [...new Set(initialRunIds)]

    for (let hop = 0; hop < maxRootHops && frontier.length > 0; hop++) {
      const missing = frontier.filter(id => !runRows.has(id))

      if (missing.length === 0) break

      const fetched = yield* db
        .select({
          id: runs.id,
          status: runs.status,
          parentRunId: runs.parentRunId,
          continuesRunId: runs.continuesRunId,
          completedAt: runs.completedAt,
          updatedAt: runs.updatedAt
        })
        .from(runs)
        .where(and(eq(runs.workspaceId, workspaceId), inArray(runs.id, missing)))

      const next = new Set<string>()

      for (const row of fetched) {
        runRows.set(row.id, row)
        const parentId = row.parentRunId ?? row.continuesRunId

        if (parentId !== null && !runRows.has(parentId)) next.add(parentId)
      }

      frontier = [...next]
    }

    const result = new Map<string, RootRunInfo>()

    for (const startId of initialRunIds) {
      const visited = new Set<string>([startId])
      let current = runRows.get(startId)

      if (current === undefined) continue

      for (let hop = 0; hop < maxRootHops; hop++) {
        const nextId = current.parentRunId ?? current.continuesRunId

        if (nextId === null || visited.has(nextId)) break
        const parent = runRows.get(nextId)

        if (parent === undefined) break
        visited.add(nextId)
        current = parent
      }

      result.set(startId, {
        id: current.id,
        status: current.status,
        settledAtMs: (current.completedAt ?? current.updatedAt).getTime()
      })
    }

    return result
  })

interface ArmAttemptData {
  readonly stepAttemptId: string
  readonly runId: string
  readonly stepKey: string
  readonly status: string
  readonly fellBack: boolean
  readonly armUnavailable: boolean
  readonly chosenIndex: number | undefined
  readonly tokensReported: boolean | null
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly cachedTokens: number | null
  readonly completedAt: Date | null
  readonly claimedAtMs: number | undefined
  readonly skippedChoices: number | undefined
}

const claimedAtMsOf = (record: ChoiceRecord | null): number | undefined => {
  const claimedAt = record?.claim?.claimedAt

  if (claimedAt === undefined) return undefined
  const ms = Date.parse(claimedAt)

  return Number.isFinite(ms) ? ms : undefined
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

    // Read only active unsuperseded signal heads per linear-chain invariant.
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
  armData: ArmAttemptData,
  attemptSignals: Map<string, number>,
  stepSignals: Map<string, number>
): number | undefined => {
  if (measureName === 'tokens.input') {
    if (armData.tokensReported === true && armData.inputTokens !== null && Number.isFinite(armData.inputTokens)) {
      return armData.inputTokens
    }

    return attemptSignals.get(`${armData.stepAttemptId}\0tokens.input`)
  }

  if (measureName === 'tokens.output') {
    if (armData.tokensReported === true && armData.outputTokens !== null && Number.isFinite(armData.outputTokens)) {
      return armData.outputTokens
    }

    return attemptSignals.get(`${armData.stepAttemptId}\0tokens.output`)
  }

  if (measureName === 'tokens.cache') {
    if (armData.tokensReported === true && armData.cachedTokens !== null && Number.isFinite(armData.cachedTokens)) {
      return armData.cachedTokens
    }

    return attemptSignals.get(`${armData.stepAttemptId}\0tokens.cache`)
  }

  if (measureName === 'price.usd') {
    return attemptSignals.get(`${armData.stepAttemptId}\0price.usd`)
  }

  if (measureName === 'latency.ms') {
    const fromSignal = attemptSignals.get(`${armData.stepAttemptId}\0latency.ms`)

    if (fromSignal !== undefined) return fromSignal

    if (armData.status === 'completed' && armData.completedAt !== null && armData.claimedAtMs !== undefined) {
      const delta = armData.completedAt.getTime() - armData.claimedAtMs

      return delta >= 0 ? delta : undefined
    }

    return undefined
  }

  if (measureName === 'holds.hit') {
    const fromSignal = attemptSignals.get(`${armData.stepAttemptId}\0holds.hit`)

    if (fromSignal !== undefined) return fromSignal

    return armData.skippedChoices
  }

  if (measureName === 'attempts.to_serve') {
    if (armData.fellBack || armData.armUnavailable) {
      return Math.max(2, (armData.chosenIndex ?? 1) + 1)
    }

    if (armData.status === 'completed') {
      const fromStepSignal = stepSignals.get(`${armData.runId}:${armData.stepKey}\0attempts.to_serve`)

      if (fromStepSignal !== undefined) return fromStepSignal

      return armData.chosenIndex !== undefined ? armData.chosenIndex + 1 : 1
    }

    if (armData.status === 'failed' || armData.status === 'canceled') {
      return Math.max(2, (armData.chosenIndex ?? 0) + 2)
    }

    return undefined
  }

  return undefined
}

const servedValueOf = (armData: ArmAttemptData): 0 | 1 | undefined => {
  if (armData.fellBack || armData.armUnavailable) return 0

  if (armData.status === 'completed') return 1

  if (armData.status === 'failed' || armData.status === 'canceled') return 0

  return undefined
}

const meanOf = (values: readonly number[]): number => {
  let sum = 0

  for (const value of values) sum += value

  return sum / values.length
}

const excludedTotalsOf = (counts: {
  readonly incomplete: number
  readonly armUnavailable: number
  readonly skipped: number
  readonly missingData: number
}): ExperimentVerdictExcludedCounts => ({
  incomplete: counts.incomplete,
  armUnavailable: counts.armUnavailable,
  skipped: counts.skipped,
  missingData: counts.missingData,
  total: counts.incomplete + counts.armUnavailable + counts.skipped + counts.missingData
})

const referenceFindingKey = (entry: {
  readonly reviewLineage?: string | undefined
  readonly findingId: string
}): string => JSON.stringify([entry.reviewLineage ?? '', entry.findingId])

export interface ComputedExperimentVerdicts {
  readonly verdicts: ExperimentVerdictSummary
  readonly computedAAFloor: number | null
  readonly aaClusterCount: number
}

/**
 * Computes sequential anytime-valid verdicts per measure and challenger over settled root-Run clusters
 * (or all complete clusters once the Experiment stops or concludes).
 */
export const computeExperimentVerdictsIn = (
  db: Reader,
  owner: ExperimentOwner,
  experiment: typeof experiments.$inferSelect,
  options?: { readonly skipSourceAAFloorLookup?: boolean }
): Effect.Effect<ComputedExperimentVerdicts, Error> =>
  Effect.gen(function* () {
    const arms: readonly ExperimentArm[] = experiment.armsJson
    const baseline = experiment.baseline
    const challengers = arms.filter(arm => arm.name !== baseline)
    const isAA = isAAExperiment(arms)

    const perInterval = experimentPerIntervalErrorRate({
      errorRate: experiment.errorRate,
      measure: experiment.measureJson,
      arms
    })

    const measureNames = [
      ...experiment.measureJson.signals,
      ...(experiment.measureJson.quality === undefined ? [] : [experiment.measureJson.quality])
    ]

    const isStopped = experiment.status === 'stopped' || experiment.status === 'concluded'

    const pairElementRows = yield* db
      .select()
      .from(experimentPairElements)
      .where(
        and(
          eq(experimentPairElements.workspaceId, owner.workspaceId),
          owner.teamId === undefined
            ? isNull(experimentPairElements.teamId)
            : eq(experimentPairElements.teamId, owner.teamId),
          eq(experimentPairElements.experimentId, experiment.id)
        )
      )

    const pairElementById = new Map<string, typeof experimentPairElements.$inferSelect>(
      pairElementRows.map(row => [row.pairElementId, row])
    )

    const replaySkipRows =
      experiment.design === 'replay'
        ? yield* db
            .select({ total: sql<number>`count(*)::int` })
            .from(experimentReplaySkips)
            .where(
              and(
                eq(experimentReplaySkips.workspaceId, owner.workspaceId),
                owner.teamId === undefined
                  ? isNull(experimentReplaySkips.teamId)
                  : eq(experimentReplaySkips.teamId, owner.teamId),
                eq(experimentReplaySkips.experimentId, experiment.id)
              )
            )
        : []

    const replaySkipCount = Number(replaySkipRows[0]?.total ?? 0)

    const sideRows = yield* db
      .select({
        side: experimentSideAttempts,
        stepKey: stepAttempts.stepKey,
        tokensReported: stepAttempts.tokensReported,
        inputTokens: stepAttempts.inputTokens,
        outputTokens: stepAttempts.outputTokens,
        cachedTokens: stepAttempts.cachedTokens,
        launchJson: stepAttempts.launchJson,
        choiceRecordJson: stepAttempts.choiceRecordJson,
        completedAt: stepAttempts.completedAt
      })
      .from(experimentSideAttempts)
      .innerJoin(stepAttempts, eq(stepAttempts.id, experimentSideAttempts.stepAttemptId))
      .where(
        and(
          eq(experimentSideAttempts.workspaceId, owner.workspaceId),
          owner.teamId === undefined
            ? isNull(experimentSideAttempts.teamId)
            : eq(experimentSideAttempts.teamId, owner.teamId),
          eq(experimentSideAttempts.experimentId, experiment.id),
          eq(experimentSideAttempts.overhead, false)
        )
      )

    const liveAttemptIds =
      experiment.design === 'shadow' ? [...new Set(pairElementRows.map(row => row.liveStepAttemptId))] : []

    const liveAttemptRows =
      liveAttemptIds.length === 0
        ? []
        : yield* db
            .select()
            .from(stepAttempts)
            .where(and(eq(stepAttempts.workspaceId, owner.workspaceId), inArray(stepAttempts.id, liveAttemptIds)))

    const liveAttemptById = new Map<string, typeof stepAttempts.$inferSelect>(liveAttemptRows.map(row => [row.id, row]))

    const pairingRows =
      experiment.measureJson.quality === undefined
        ? []
        : yield* db
            .select({ pairing: experimentFindingPairings })
            .from(experimentFindingPairings)
            .innerJoin(experimentSideAttempts, eq(experimentSideAttempts.id, experimentFindingPairings.sideAttemptId))
            .where(
              and(
                eq(experimentFindingPairings.workspaceId, owner.workspaceId),
                owner.teamId === undefined
                  ? isNull(experimentFindingPairings.teamId)
                  : eq(experimentFindingPairings.teamId, owner.teamId),
                eq(experimentFindingPairings.experimentId, experiment.id),
                eq(experimentSideAttempts.status, 'completed'),
                eq(experimentSideAttempts.overhead, false)
              )
            )

    const pairingByPairArm = new Map<string, typeof experimentFindingPairings.$inferSelect>()

    for (const { pairing } of pairingRows) {
      pairingByPairArm.set(`${pairing.pairElementId}\0${pairing.arm}`, pairing)
    }

    // In `shadow` design, the baseline arm is the live attempt (no `experiment_side_attempts` row).
    // Resolve its found set from `review_findings.raisedBy` for each challenger pairing's reference Review Run.
    const shadowRefRunsWithFindings = new Set<string>()
    const shadowLiveRaisedByRunAttempt = new Map<string, Set<string>>()

    if (experiment.design === 'shadow' && experiment.measureJson.quality !== undefined) {
      const shadowRefRunIds = [
        ...new Set(
          pairingRows
            .filter(
              ({ pairing }) =>
                pairing.arm !== baseline && !pairingByPairArm.has(`${pairing.pairElementId}\0${baseline}`)
            )
            .map(({ pairing }) => pairing.referenceRunId)
        )
      ]

      if (shadowRefRunIds.length > 0) {
        const refRows = yield* db
          .select({
            reviewRunId: reviewFindings.reviewRunId,
            reviewLineage: reviewFindings.reviewLineage,
            findingId: reviewFindings.findingId,
            raisedBy: reviewFindings.raisedBy
          })
          .from(reviewFindings)
          .where(
            and(eq(reviewFindings.workspaceId, owner.workspaceId), inArray(reviewFindings.reviewRunId, shadowRefRunIds))
          )

        for (const row of refRows) {
          shadowRefRunsWithFindings.add(row.reviewRunId)
          const key = referenceFindingKey({ reviewLineage: row.reviewLineage, findingId: row.findingId })

          for (const attemptId of row.raisedBy) {
            const mapKey = `${row.reviewRunId}\0${attemptId}`
            let found = shadowLiveRaisedByRunAttempt.get(mapKey)

            if (found === undefined) {
              found = new Set<string>()
              shadowLiveRaisedByRunAttempt.set(mapKey, found)
            }

            found.add(key)
          }
        }
      }
    }

    const attemptIdsForSignals: string[] = []
    const stepSubjectIdsForSignals: string[] = []

    for (const row of sideRows) attemptIdsForSignals.push(row.side.stepAttemptId)

    for (const row of liveAttemptRows) {
      attemptIdsForSignals.push(row.id)
      stepSubjectIdsForSignals.push(`${row.runId}:${row.stepKey}`)
    }

    const attemptSignals = yield* loadLatestNumericSignalsIn(db, owner.workspaceId, 'attempt', attemptIdsForSignals, [
      'tokens.input',
      'tokens.output',
      'tokens.cache',
      'price.usd',
      'latency.ms',
      'holds.hit'
    ])

    const stepSignals = yield* loadLatestNumericSignalsIn(db, owner.workspaceId, 'step', stepSubjectIdsForSignals, [
      'attempts.to_serve'
    ])

    const sideByPairArm = new Map<string, Map<string, ArmAttemptData>>()
    const runIdByPair = new Map<string, string>()

    for (const row of sideRows) {
      const peId = row.side.pairElementId
      let byArm = sideByPairArm.get(peId)

      if (byArm === undefined) {
        byArm = new Map<string, ArmAttemptData>()
        sideByPairArm.set(peId, byArm)
      }

      const fellBack = didAttemptFallBack({
        launchJson: row.launchJson,
        choiceRecordJson: row.choiceRecordJson
      })

      const tokensReported = row.side.tokensReported ?? row.tokensReported
      const inputTokens = row.side.tokensReported === true ? row.side.inputTokens : row.inputTokens
      const outputTokens = row.side.tokensReported === true ? row.side.outputTokens : row.outputTokens
      const cachedTokens = row.side.tokensReported === true ? row.side.cachedTokens : row.cachedTokens

      byArm.set(row.side.arm, {
        stepAttemptId: row.side.stepAttemptId,
        runId: row.side.runId,
        stepKey: row.stepKey,
        status: row.side.status,
        fellBack,
        armUnavailable: fellBack,
        chosenIndex: row.choiceRecordJson?.claim?.chosenIndex,
        tokensReported,
        inputTokens,
        outputTokens,
        cachedTokens,
        completedAt: row.side.completedAt ?? row.completedAt,
        claimedAtMs: claimedAtMsOf(row.choiceRecordJson),
        skippedChoices: row.choiceRecordJson?.claim?.skipped.length
      })

      if (!runIdByPair.has(peId)) runIdByPair.set(peId, row.side.runId)
    }

    for (const pe of pairElementRows) {
      if (!runIdByPair.has(pe.pairElementId)) runIdByPair.set(pe.pairElementId, pe.runId)
    }

    const allPairElementIds = [...new Set([...pairElementById.keys(), ...sideByPairArm.keys()])].sort((a, b) =>
      a.localeCompare(b)
    )

    const rootRunsByRunId = yield* resolveRootRunsMapIn(db, owner.workspaceId, [...new Set(runIdByPair.values())])

    const getArmData = (pairElementId: string, armName: string): ArmAttemptData | undefined => {
      if (experiment.design === 'shadow' && armName === baseline) {
        const pe = pairElementById.get(pairElementId)

        if (pe === undefined) return undefined
        const liveAttempt = liveAttemptById.get(pe.liveStepAttemptId)

        if (liveAttempt === undefined) return undefined

        const fellBack =
          pe.status === 'arm_unavailable' ||
          pe.liveArmUnavailable ||
          didAttemptFallBack({
            launchJson: liveAttempt.launchJson,
            choiceRecordJson: liveAttempt.choiceRecordJson
          })

        return {
          stepAttemptId: liveAttempt.id,
          runId: liveAttempt.runId,
          stepKey: liveAttempt.stepKey,
          status: liveAttempt.status,
          fellBack,
          armUnavailable: pe.status === 'arm_unavailable' || pe.liveArmUnavailable,
          chosenIndex: liveAttempt.choiceRecordJson?.claim?.chosenIndex,
          tokensReported: liveAttempt.tokensReported,
          inputTokens: liveAttempt.inputTokens,
          outputTokens: liveAttempt.outputTokens,
          cachedTokens: liveAttempt.cachedTokens,
          completedAt: liveAttempt.completedAt,
          claimedAtMs: claimedAtMsOf(liveAttempt.choiceRecordJson),
          skippedChoices: liveAttempt.choiceRecordJson?.claim?.skipped.length
        }
      }

      return sideByPairArm.get(pairElementId)?.get(armName)
    }

    const isElementCompleteForAllArms = (peId: string): boolean => {
      const pe = pairElementById.get(peId)

      if (pe !== undefined) {
        if (pe.status === 'skipped' || pe.status === 'incomplete' || pe.status === 'open') return false
      }

      for (const arm of arms) {
        const data = getArmData(peId, arm.name)

        if (data === undefined || data.status !== 'completed') return false
      }

      return true
    }

    const computeQualitySeries = (challengerName: string) => {
      const excluded = { incomplete: 0, armUnavailable: 0, skipped: replaySkipCount, missingData: 0 }

      const clusters = new Map<
        string,
        {
          readonly rootRunId: string
          readonly settledAtMs: number
          readonly foundA: Set<string>
          readonly foundB: Set<string>
          readonly union: Set<string>
        }
      >()

      for (const peId of allPairElementIds) {
        const pe = pairElementById.get(peId)
        const runId = runIdByPair.get(peId)
        const root = runId === undefined ? undefined : rootRunsByRunId.get(runId)

        if (pe?.status === 'skipped') {
          excluded.skipped++
          continue
        }

        const isReady = isStopped || (root !== undefined && terminalRunStatuses.has(root.status))

        if (!isReady) continue

        const baseData = getArmData(peId, baseline)
        const chalData = getArmData(peId, challengerName)

        if (pe?.status === 'arm_unavailable' || (experiment.design === 'shadow' && pe?.liveArmUnavailable)) {
          excluded.armUnavailable++
          continue
        }

        if (pe?.status === 'incomplete' || pe?.status === 'open') {
          excluded.incomplete++
          continue
        }

        if (baseData === undefined || chalData === undefined) {
          excluded.incomplete++
          continue
        }

        if (baseData.status !== 'completed' || chalData.status !== 'completed') {
          excluded.incomplete++
          continue
        }

        if (baseData.fellBack || chalData.fellBack || !isElementCompleteForAllArms(peId)) {
          if (baseData.fellBack || chalData.fellBack) excluded.armUnavailable++
          else excluded.incomplete++
          continue
        }

        const basePairing = pairingByPairArm.get(`${peId}\0${baseline}`)
        const chalPairing = pairingByPairArm.get(`${peId}\0${challengerName}`)

        if (chalPairing === undefined) {
          excluded.missingData++
          continue
        }

        const canUseShadowBaseline =
          basePairing === undefined &&
          experiment.design === 'shadow' &&
          pe !== undefined &&
          shadowRefRunsWithFindings.has(chalPairing.referenceRunId)

        if (basePairing === undefined && !canUseShadowBaseline) {
          excluded.missingData++
          continue
        }

        const clusterId = root?.id ?? runId ?? peId
        const settledAtMs = root?.settledAtMs ?? 0
        let bucket = clusters.get(clusterId)

        if (bucket === undefined) {
          bucket = {
            rootRunId: clusterId,
            settledAtMs,
            foundA: new Set<string>(),
            foundB: new Set<string>(),
            union: new Set<string>()
          }
          clusters.set(clusterId, bucket)
        }

        if (basePairing !== undefined) {
          for (const ref of basePairing.referencesJson) {
            const key = referenceFindingKey(ref)

            bucket.union.add(key)

            if (ref.status === 'found') bucket.foundA.add(key)
          }
        } else if (pe !== undefined) {
          const liveFound = shadowLiveRaisedByRunAttempt.get(`${chalPairing.referenceRunId}\0${pe.liveStepAttemptId}`)

          for (const ref of chalPairing.referencesJson) {
            const key = referenceFindingKey(ref)

            bucket.union.add(key)

            if (liveFound?.has(key) === true) bucket.foundA.add(key)
          }
        }

        for (const ref of chalPairing.referencesJson) {
          const key = referenceFindingKey(ref)

          bucket.union.add(key)

          if (ref.status === 'found') bucket.foundB.add(key)
        }
      }

      const ordered = [...clusters.values()].sort((left, right) => {
        if (left.settledAtMs !== right.settledAtMs) return left.settledAtMs - right.settledAtMs

        return left.rootRunId.localeCompare(right.rootRunId)
      })

      const stats: number[] = []

      for (const cluster of ordered) {
        const q = clusterQualityContrast(cluster.foundA.size, cluster.foundB.size, cluster.union.size)

        if (q === null) {
          excluded.missingData++
          continue
        }

        stats.push(q)
      }

      return { stats, excluded: excludedTotalsOf(excluded) }
    }

    const computeSignalSeries = (measureName: string, challengerName: string, intentionToTreat: boolean) => {
      const excluded = { incomplete: 0, armUnavailable: 0, skipped: replaySkipCount, missingData: 0 }

      const clusters = new Map<
        string,
        {
          readonly rootRunId: string
          readonly settledAtMs: number
          readonly valuesA: number[]
          readonly valuesB: number[]
        }
      >()

      for (const peId of allPairElementIds) {
        const pe = pairElementById.get(peId)
        const runId = runIdByPair.get(peId)
        const root = runId === undefined ? undefined : rootRunsByRunId.get(runId)

        if (pe?.status === 'skipped') {
          excluded.skipped++
          continue
        }

        const isReady = isStopped || (root !== undefined && terminalRunStatuses.has(root.status))

        if (!isReady) continue

        const baseData = getArmData(peId, baseline)
        const chalData = getArmData(peId, challengerName)

        if (intentionToTreat) {
          if (pe?.status === 'open') {
            excluded.incomplete++
            continue
          }

          if (pe?.status === 'incomplete' && baseData?.armUnavailable !== true && chalData?.armUnavailable !== true) {
            excluded.incomplete++
            continue
          }

          const valA =
            baseData === undefined
              ? undefined
              : measureName === 'served'
                ? servedValueOf(baseData)
                : numericSignalValueOf(measureName, baseData, attemptSignals, stepSignals)

          const valB =
            chalData === undefined
              ? undefined
              : measureName === 'served'
                ? servedValueOf(chalData)
                : numericSignalValueOf(measureName, chalData, attemptSignals, stepSignals)

          if (valA === undefined && valB === undefined) {
            excluded.missingData++
            continue
          }

          const clusterId = root?.id ?? runId ?? peId
          const settledAtMs = root?.settledAtMs ?? 0
          let bucket = clusters.get(clusterId)

          if (bucket === undefined) {
            bucket = { rootRunId: clusterId, settledAtMs, valuesA: [], valuesB: [] }
            clusters.set(clusterId, bucket)
          }

          if (valA !== undefined) bucket.valuesA.push(valA)

          if (valB !== undefined) bucket.valuesB.push(valB)

          continue
        }

        // Non-ITT measures: only complete pairs where every arm served on its assigned choice.
        if (pe?.status === 'arm_unavailable' || (experiment.design === 'shadow' && pe?.liveArmUnavailable)) {
          excluded.armUnavailable++
          continue
        }

        if (pe?.status === 'incomplete' || pe?.status === 'open') {
          excluded.incomplete++
          continue
        }

        if (baseData === undefined || chalData === undefined) {
          excluded.incomplete++
          continue
        }

        if (baseData.status !== 'completed' || chalData.status !== 'completed') {
          excluded.incomplete++
          continue
        }

        if (baseData.fellBack || chalData.fellBack || !isElementCompleteForAllArms(peId)) {
          if (baseData.fellBack || chalData.fellBack) excluded.armUnavailable++
          else excluded.incomplete++
          continue
        }

        const valA = numericSignalValueOf(measureName, baseData, attemptSignals, stepSignals)
        const valB = numericSignalValueOf(measureName, chalData, attemptSignals, stepSignals)

        if (valA === undefined || valB === undefined) {
          excluded.missingData++
          continue
        }

        const clusterId = root?.id ?? runId ?? peId
        const settledAtMs = root?.settledAtMs ?? 0
        let bucket = clusters.get(clusterId)

        if (bucket === undefined) {
          bucket = { rootRunId: clusterId, settledAtMs, valuesA: [], valuesB: [] }
          clusters.set(clusterId, bucket)
        }

        bucket.valuesA.push(valA)
        bucket.valuesB.push(valB)
      }

      const ordered = [...clusters.values()].sort((left, right) => {
        if (left.settledAtMs !== right.settledAtMs) return left.settledAtMs - right.settledAtMs

        return left.rootRunId.localeCompare(right.rootRunId)
      })

      const stats: number[] = []

      for (const cluster of ordered) {
        if (cluster.valuesA.length === 0 || cluster.valuesB.length === 0) {
          excluded.missingData++
          continue
        }

        const meanA = meanOf(cluster.valuesA)
        const meanB = meanOf(cluster.valuesB)

        if (measureName === 'served') {
          stats.push(Math.max(-1, Math.min(1, meanB - meanA)))
        } else {
          stats.push(clusterSignStatistic(meanA, meanB))
        }
      }

      return { stats, excluded: excludedTotalsOf(excluded) }
    }

    let computedAAFloor: number | null = null
    let aaClusterCount = 0

    if (isAA && experiment.measureJson.quality !== undefined) {
      const firstChallenger = challengers[0]

      if (firstChallenger !== undefined) {
        const qualitySeries = computeQualitySeries(firstChallenger.name)

        aaClusterCount = qualitySeries.stats.length
        computedAAFloor =
          aaClusterCount > 0
            ? computeAAFloor(
                qualitySeries.stats.map(q => Math.abs(q)),
                experiment.errorRate
              )
            : null
      }
    }

    let sourceAAClusterCount = aaClusterCount

    if (
      !isAA &&
      experiment.aaFloor !== null &&
      experiment.aaExperimentId !== null &&
      options?.skipSourceAAFloorLookup !== true
    ) {
      const [aaRow] = yield* db
        .select()
        .from(experiments)
        .where(and(ownerWhere(owner), eq(experiments.id, experiment.aaExperimentId), isNull(experiments.deletedAt)))
        .limit(1)

      if (aaRow !== undefined && aaRow.id !== experiment.id && isAAExperiment(aaRow.armsJson)) {
        const sourceAA = yield* computeExperimentVerdictsIn(db, owner, aaRow, { skipSourceAAFloorLookup: true })

        sourceAAClusterCount = sourceAA.aaClusterCount
      }
    }

    const effectiveAAFloor: ExperimentAAFloor | undefined =
      experiment.aaFloor !== null
        ? {
            ...(experiment.aaExperimentId === null ? undefined : { experimentId: experiment.aaExperimentId }),
            floor: experiment.aaFloor,
            errorRate: experiment.aaErrorRate ?? experiment.errorRate,
            nClusters: isAA ? aaClusterCount : sourceAAClusterCount
          }
        : computedAAFloor !== null
          ? {
              experimentId: experiment.id,
              floor: computedAAFloor,
              errorRate: experiment.errorRate,
              nClusters: aaClusterCount
            }
          : undefined

    const isAgreementExperiment = isClassifierAgreementExperiment({
      match: experiment.matchJson,
      measure: experiment.measureJson
    })

    const isLiveTraffic = isLiveTrafficExperimentRow(experiment)
    const liveTrafficData = isLiveTraffic ? yield* loadLiveTrafficDataIn(db, owner, experiment) : undefined

    const verdicts: ExperimentMeasureVerdict[] = []

    for (const challenger of challengers) {
      for (const measureName of measureNames) {
        const spec = experimentMeasureSpecOf(measureName)

        if (spec === undefined) {
          verdicts.push({
            challenger: challenger.name,
            baseline,
            measure: measureName,
            kind: 'sign',
            direction: 'lower_is_better',
            verdict: 'no_difference_shown_yet',
            interval: { low: 0, high: 1 },
            nClusters: 0,
            excluded: excludedTotalsOf({ incomplete: 0, armUnavailable: 0, skipped: 0, missingData: 0 })
          })
          continue
        }

        const series =
          isAgreementExperiment && measureName === 'classifier.agreement'
            ? yield* computeClassifierAgreementSeriesIn(db, owner, experiment)
            : liveTrafficData !== undefined
              ? computeLiveTrafficSeries(liveTrafficData, baseline, challenger.name, measureName)
              : spec.kind === 'quality'
                ? computeQualitySeries(challenger.name)
                : computeSignalSeries(measureName, challenger.name, spec.intentionToTreat)

        const interval =
          perInterval === null
            ? spec.kind === 'sign'
              ? { low: 0, high: 1 }
              : { low: -1, high: 1 }
            : (() => {
                const cs = bettingConfidenceSequence(series.stats, {
                  alpha: perInterval,
                  domain: spec.kind === 'sign' ? 'unit' : 'signed'
                })

                return { low: cs.low, high: cs.high }
              })()

        const floorForMeasure = spec.kind === 'quality' && !isAA ? effectiveAAFloor : undefined

        const verdict = decideMeasureVerdict({
          kind: spec.kind,
          interval,
          floor: floorForMeasure?.floor,
          nClusters: series.stats.length
        })

        verdicts.push({
          challenger: challenger.name,
          baseline,
          measure: measureName,
          kind: spec.kind,
          direction: spec.direction,
          verdict,
          interval,
          nClusters: series.stats.length,
          excluded: series.excluded,
          ...(floorForMeasure === undefined ? undefined : { floor: floorForMeasure })
        })
      }
    }

    const qualifyingArms = qualifyingExperimentArms(
      { isAA, measures: verdicts },
      challengers.map(challenger => challenger.name)
    )

    let proposalId: string | undefined

    if (experiment.status === 'concluded' && !isAA && qualifyingArms.length === 1) {
      proposalId = yield* findAutoExperimentProposalIdIn(db, owner.workspaceId, experiment.id)
    }

    const proposalOutcome: ExperimentProposalOutcome | undefined =
      experiment.status !== 'concluded'
        ? undefined
        : isAA
          ? 'aa_experiment'
          : qualifyingArms.length > 1
            ? 'several_arms_qualify'
            : qualifyingArms.length === 1
              ? 'proposed'
              : 'none_qualifies'

    const proposalMessage = proposalOutcome === 'several_arms_qualify' ? 'several arms qualify' : undefined

    return {
      verdicts: {
        errorRate: experiment.errorRate,
        perInterval,
        isAA,
        ...(experiment.concludedReason === null ? undefined : { concludedReason: experiment.concludedReason }),
        ...(effectiveAAFloor === undefined ? undefined : { aaFloor: effectiveAAFloor }),
        measures: verdicts,
        ...(proposalOutcome === undefined ? undefined : { proposalOutcome }),
        ...(experiment.status === 'concluded' ? { qualifyingArms } : undefined),
        ...(proposalMessage === undefined ? undefined : { proposalMessage }),
        ...(proposalId === undefined ? undefined : { proposalId })
      },
      computedAAFloor,
      aaClusterCount
    }
  })

export interface EvaluateExperimentAutoStopResult {
  readonly experiment: Experiment
  readonly concluded: boolean
  readonly reason?: ExperimentConcludedReason | undefined
  readonly verdicts: ExperimentVerdictSummary
  readonly proposalId?: string | undefined
}

/**
 * Evaluates auto-stop conditions for a running Experiment inside a transaction holding
 * `experiments FOR UPDATE` FIRST (canonical lock order).
 *
 * Concludes the Experiment when:
 * - every measure of every challenger has a verdict other than `no_difference_shown_yet` (`all_decided`); OR
 * - its replay sample has been drawn and every non-overhead side attempt is terminal (`sample_exhausted`).
 *
 * When an A/A Experiment with `measure.quality` concludes, persists its measured one-sided floor
 * and its own `errorRate`.
 */
export const evaluateExperimentAutoStop = (
  db: KitmanDbValue,
  owner: ExperimentOwner,
  experimentId: string,
  options?: { readonly now?: Date | undefined }
): Effect.Effect<EvaluateExperimentAutoStopResult, Error> =>
  Effect.gen(function* () {
    const now = options?.now ?? (yield* currentDate)

    const outcome = yield* db.transaction(tx =>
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

        if (current.status !== 'running') {
          const computed = yield* computeExperimentVerdictsIn(tx, owner, current)

          return {
            experiment: toExperimentRow(current),
            concluded: false,
            ...(current.concludedReason === null ? undefined : { reason: current.concludedReason }),
            verdicts: computed.verdicts
          }
        }

        // For split/canary Experiments, evaluate person-written guardrails BEFORE computing verdicts
        // so vetoed Experiments skip the redundant live-traffic data load.
        // A vetoed Experiment stays `running` with `veto_json` set so live work redirects to baseline.
        if (isLiveTrafficExperimentRow(current)) {
          const vetoResult = yield* evaluateExperimentGuardrailsIn(tx, owner, current, now)

          if (vetoResult.vetoed) {
            return {
              experiment: toExperimentRow({ ...current, vetoJson: vetoResult.veto ?? current.vetoJson }),
              concluded: false,
              verdicts: {
                errorRate: current.errorRate,
                perInterval: null,
                isAA: isAAExperiment(current.armsJson),
                measures: []
              }
            }
          }
        }

        const computed = yield* computeExperimentVerdictsIn(tx, owner, current)

        let concludedReason: ExperimentConcludedReason | undefined

        if (allExperimentMeasuresDecided(computed.verdicts.measures)) {
          concludedReason = 'all_decided'
        } else if (current.design === 'replay' && current.sampleDrawnAt !== null) {
          const [pendingRow] = yield* tx
            .select({ total: sql<number>`count(*)::int` })
            .from(experimentSideAttempts)
            .where(
              and(
                eq(experimentSideAttempts.workspaceId, owner.workspaceId),
                owner.teamId === undefined
                  ? isNull(experimentSideAttempts.teamId)
                  : eq(experimentSideAttempts.teamId, owner.teamId),
                eq(experimentSideAttempts.experimentId, current.id),
                eq(experimentSideAttempts.overhead, false),
                inArray(experimentSideAttempts.status, ['queued', 'running'])
              )
            )

          if (Number(pendingRow?.total ?? 0) === 0) {
            concludedReason = 'sample_exhausted'
          }
        }

        if (concludedReason === undefined) {
          return {
            experiment: toExperimentRow(current),
            concluded: false,
            verdicts: computed.verdicts
          }
        }

        const isAA = isAAExperiment(current.armsJson)

        const persistAAFloor =
          isAA &&
          current.measureJson.quality !== undefined &&
          computed.aaClusterCount > 0 &&
          computed.computedAAFloor !== null

        const revision = current.revision + 1

        const [updated] = yield* tx
          .update(experiments)
          .set({
            status: 'concluded',
            concludedReason,
            ...(persistAAFloor ? { aaFloor: computed.computedAAFloor, aaErrorRate: current.errorRate } : undefined),
            revision,
            stoppedAt: now,
            updatedAt: now
          })
          .where(eq(experiments.id, current.id))
          .returning()

        if (updated === undefined) {
          return yield* new ApplicationError('internal', `Failed to conclude Experiment "${current.id}"`)
        }

        yield* tx.insert(experimentRevisions).values({
          id: createId(),
          experimentId: updated.id,
          workspaceId: updated.workspaceId,
          teamId: updated.teamId,
          revision: updated.revision,
          action: 'concluded',
          name: updated.name,
          matchJson: updated.matchJson,
          armsJson: updated.armsJson,
          baseline: updated.baseline,
          design: updated.design,
          sampleJson: updated.sampleJson,
          unit: updated.unit,
          measureJson: updated.measureJson,
          errorRate: updated.errorRate,
          stop: updated.stop,
          status: updated.status,
          createdBy: 'system',
          createdAt: now
        })

        yield* cancelExperimentSideAttemptsIn(
          tx,
          owner,
          updated.id,
          `Experiment "${updated.name}" concluded (${concludedReason})`,
          now
        )
        yield* markIncompletePairElementsOnStopIn(tx, owner, updated.id, now)

        const qualifyingArms = qualifyingExperimentArms(
          { isAA, measures: computed.verdicts.measures },
          updated.armsJson.filter(arm => arm.name !== updated.baseline).map(arm => arm.name)
        )

        const proposalOutcome: ExperimentProposalOutcome = isAA
          ? 'aa_experiment'
          : qualifyingArms.length > 1
            ? 'several_arms_qualify'
            : qualifyingArms.length === 1
              ? 'proposed'
              : 'none_qualifies'

        const proposalMessage = proposalOutcome === 'several_arms_qualify' ? 'several arms qualify' : undefined

        return {
          experiment: toExperimentRow(updated),
          concluded: true,
          reason: concludedReason,
          verdicts: {
            ...computed.verdicts,
            concludedReason,
            proposalOutcome,
            qualifyingArms,
            ...(proposalMessage === undefined ? undefined : { proposalMessage }),
            ...(persistAAFloor && computed.computedAAFloor !== null
              ? {
                  aaFloor: {
                    experimentId: updated.id,
                    floor: computed.computedAAFloor,
                    errorRate: updated.errorRate,
                    nClusters: computed.aaClusterCount
                  }
                }
              : undefined)
          }
        }
      })
    )

    if (
      outcome.concluded &&
      !outcome.verdicts.isAA &&
      outcome.verdicts.qualifyingArms !== undefined &&
      outcome.verdicts.qualifyingArms.length === 1
    ) {
      const armName = outcome.verdicts.qualifyingArms[0]

      if (armName !== undefined) {
        const opened = yield* db
          .transaction(tx =>
            openExperimentProposalIn(tx, {
              owner,
              experiment: outcome.experiment,
              armName,
              verdicts: outcome.verdicts,
              source: 'auto',
              actor: {
                actorType: 'agent',
                actorId: `experiment:${outcome.experiment.id}`
              },
              now
            })
          )
          .pipe(
            Effect.catch(error =>
              Effect.as(
                Effect.logWarning(
                  'experiment_auto_proposal_failed',
                  { workspaceId: owner.workspaceId, experimentId: outcome.experiment.id, arm: armName },
                  error.message
                ),
                undefined
              )
            )
          )

        if (opened !== undefined) {
          return {
            ...outcome,
            proposalId: opened.proposalId,
            verdicts: {
              ...outcome.verdicts,
              proposalId: opened.proposalId
            }
          }
        }
      }
    }

    return outcome
  })

const emptyAutoStopResults: readonly EvaluateExperimentAutoStopResult[] = []

/**
 * Finds running Experiments that have recorded a side attempt or live pair element on `runId`
 * (or on any descendant Run whose root Run is `runId`) and evaluates auto-stop for each one.
 * Best-effort post-commit: ignores `ApplicationNotFoundError` and logs any other failure without rejecting.
 */
export const evaluateAutoStopForExperimentIds = (
  db: KitmanDbValue,
  workspaceId: string,
  experimentIds: readonly string[],
  options?: { readonly now?: Date | undefined }
): Effect.Effect<readonly EvaluateExperimentAutoStopResult[]> => {
  const uniqueIds = [...new Set(experimentIds)]

  if (uniqueIds.length === 0) return Effect.succeed([])

  return Effect.gen(function* () {
    const rows = yield* db
      .select({
        id: experiments.id,
        workspaceId: experiments.workspaceId,
        teamId: experiments.teamId
      })
      .from(experiments)
      .where(
        and(
          eq(experiments.workspaceId, workspaceId),
          inArray(experiments.id, uniqueIds),
          eq(experiments.status, 'running'),
          isNull(experiments.deletedAt)
        )
      )

    const results: EvaluateExperimentAutoStopResult[] = []

    for (const row of rows) {
      const evaluated = yield* evaluateExperimentAutoStop(db, ownerOfRow(row), row.id, options).pipe(
        Effect.catch(error =>
          error instanceof ApplicationNotFoundError
            ? Effect.undefined
            : Effect.as(
                Effect.logWarning('experiment_auto_stop_failed', { workspaceId, experimentId: row.id }, error.message),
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
        Effect.logWarning('experiment_auto_stop_failed', { workspaceId, experimentIds: uniqueIds }, error.message),
        emptyAutoStopResults
      )
    )
  )
}

/**
 * Finds all running Experiments touching `runId`'s root-Run cluster (via side attempts, pair elements,
 * or finding pairings) and evaluates auto-stop for each one outside the settlement transaction.
 * Best-effort post-commit: logs any failure without rejecting.
 */
export const evaluateAutoStopForRunCluster = (
  db: KitmanDbValue,
  workspaceId: string,
  runId: string,
  options?: { readonly now?: Date | undefined }
): Effect.Effect<readonly EvaluateExperimentAutoStopResult[]> =>
  Effect.gen(function* () {
    const rootMap = yield* resolveRootRunsMapIn(db, workspaceId, [runId])
    const rootRunId = rootMap.get(runId)?.id ?? runId

    const clusterRunsResult = yield* db.execute<{ readonly id: string }>(sql`
      WITH RECURSIVE cluster(id, depth, path) AS (
        SELECT ${runs.id}, 0, ARRAY[${runs.id}]::text[]
        FROM ${runs}
        WHERE ${runs.workspaceId} = ${workspaceId} AND ${runs.id} = ${rootRunId}
        UNION ALL
        SELECT r.id, c.depth + 1, c.path || r.id
        FROM ${runs} r
        INNER JOIN cluster c ON (r.parent_run_id = c.id OR (r.parent_run_id IS NULL AND r.continues_run_id = c.id))
        WHERE r.workspace_id = ${workspaceId} AND c.depth < ${maxRootHops} AND NOT (r.id = ANY(c.path))
      )
      SELECT id FROM cluster
    `)

    const clusterRunIds = [...new Set([runId, rootRunId, ...clusterRunsResult.rows.map(row => row.id)])]

    const [sideMatches, pairMatches, findingMatches, liveTrafficMatches] = yield* Effect.all([
      db
        .selectDistinct({ experimentId: experimentSideAttempts.experimentId })
        .from(experimentSideAttempts)
        .innerJoin(experiments, eq(experiments.id, experimentSideAttempts.experimentId))
        .where(
          and(
            eq(experimentSideAttempts.workspaceId, workspaceId),
            inArray(experimentSideAttempts.runId, clusterRunIds),
            eq(experiments.status, 'running'),
            isNull(experiments.deletedAt)
          )
        ),
      db
        .selectDistinct({ experimentId: experimentPairElements.experimentId })
        .from(experimentPairElements)
        .innerJoin(experiments, eq(experiments.id, experimentPairElements.experimentId))
        .where(
          and(
            eq(experimentPairElements.workspaceId, workspaceId),
            inArray(experimentPairElements.runId, clusterRunIds),
            eq(experiments.status, 'running'),
            isNull(experiments.deletedAt)
          )
        ),
      db
        .selectDistinct({ experimentId: experimentFindingPairings.experimentId })
        .from(experimentFindingPairings)
        .innerJoin(experiments, eq(experiments.id, experimentFindingPairings.experimentId))
        .where(
          and(
            eq(experimentFindingPairings.workspaceId, workspaceId),
            inArray(experimentFindingPairings.rootRunId, clusterRunIds),
            eq(experiments.status, 'running'),
            isNull(experiments.deletedAt)
          )
        ),
      db
        .selectDistinct({ experimentId: experiments.id })
        .from(stepAttempts)
        .innerJoin(
          experiments,
          sql`${experiments.id} = coalesce(${stepAttempts.choiceRecordJson}->'arm'->>'experimentId', ${stepAttempts.launchJson}->'arm'->>'experimentId')`
        )
        .where(
          and(
            eq(stepAttempts.workspaceId, workspaceId),
            inArray(stepAttempts.runId, clusterRunIds),
            eq(experiments.workspaceId, workspaceId),
            eq(experiments.status, 'running'),
            isNull(experiments.deletedAt),
            inArray(experiments.design, ['split', 'canary'])
          )
        )
    ])

    const experimentIds = [
      ...new Set([
        ...sideMatches.map(row => row.experimentId),
        ...pairMatches.map(row => row.experimentId),
        ...findingMatches.map(row => row.experimentId),
        ...liveTrafficMatches.map(row => row.experimentId)
      ])
    ]

    if (experimentIds.length === 0) return []

    return yield* evaluateAutoStopForExperimentIds(db, workspaceId, experimentIds, options)
  }).pipe(
    Effect.catch(error =>
      Effect.as(
        Effect.logWarning('experiment_auto_stop_failed', { workspaceId, runId }, error.message),
        emptyAutoStopResults
      )
    )
  )

/**
 * Finds running shadow agreement Experiments for `classifierId` in the Task's Team or Workspace
 * and evaluates auto-stop for each one outside the correction transaction.
 * Best-effort post-commit: logs any failure without rejecting.
 */
export const evaluateAgreementExperimentsForClassifier = (
  db: KitmanDbValue,
  workspaceId: string,
  teamId: string,
  classifierId: string,
  options?: { readonly now?: Date | undefined }
): Effect.Effect<readonly EvaluateExperimentAutoStopResult[]> =>
  Effect.gen(function* () {
    const agentKey = classifierAgreementExperimentAgent(classifierId)

    const rows = yield* db
      .select({
        id: experiments.id,
        matchJson: experiments.matchJson
      })
      .from(experiments)
      .where(
        and(
          eq(experiments.workspaceId, workspaceId),
          or(isNull(experiments.teamId), eq(experiments.teamId, teamId)),
          eq(experiments.status, 'running'),
          isNull(experiments.deletedAt)
        )
      )

    const matchingIds = rows.filter(row => row.matchJson.agent === agentKey).map(row => row.id)

    if (matchingIds.length === 0) return []

    return yield* evaluateAutoStopForExperimentIds(db, workspaceId, matchingIds, options)
  }).pipe(
    Effect.catch(error =>
      Effect.as(
        Effect.logWarning(
          'classifier_agreement_auto_stop_failed',
          { workspaceId, teamId, classifierId },
          error.message
        ),
        emptyAutoStopResults
      )
    )
  )
