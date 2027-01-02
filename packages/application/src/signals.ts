import {
  attemptOnlyGroupDimensionSet,
  ChoiceRecord,
  impressionSignalNameSet,
  matchesAgentFamily,
  runOrTaskSignalNameSet,
  type SignalGroupDimension,
  type SignalName,
  type SignalQueryGroup,
  type SignalQueryGroupKey,
  type SignalQueryResult
} from '@kitman/core'
import { toDate } from '@kitman/core/time'
import {
  changeRequests,
  classifierRevisions,
  classifiers,
  experiments,
  runs,
  signals,
  similarImpressions,
  stepAttempts,
  taskClassifierCorrections,
  tasks
} from '@kitman/db'
import { signalsStartedAtIn, type SignalDb } from '@kitman/db/signals'
import { readableRun, readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import * as RuntimeType from '@kitman/core/runtime-type'
import { and, asc, desc, eq, gte, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { ApplicationError } from './errors'

const decodeChoiceRecord = Schema.decodeUnknownOption(ChoiceRecord)

const decodeArmField = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ arm: Schema.String.check(Schema.isMinLength(1)) }),
    Schema.Struct({ arm: Schema.Struct({ id: Schema.String.check(Schema.isMinLength(1)) }) }),
    Schema.Struct({ arm: Schema.Struct({ arm: Schema.NullOr(Schema.String) }) })
  ])
)

const unknownLabel = 'unknown'

export const signalsStartedAt = (db: SignalDb, workspaceId: string): Effect.Effect<Date | undefined, Error> =>
  signalsStartedAtIn(db, workspaceId)

const percentile = (sorted: readonly number[], p: number): number | undefined => {
  if (sorted.length === 0) return undefined
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))

  return sorted[index]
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

const normalizeBy = (by: readonly SignalGroupDimension[] | undefined): readonly SignalGroupDimension[] => {
  if (by === undefined) return []
  const seen = new Set<SignalGroupDimension>()
  const result: SignalGroupDimension[] = []

  for (const dimension of by) {
    if (seen.has(dimension)) continue
    seen.add(dimension)
    result.push(dimension)
  }

  return result
}

const normalizeSignals = (names: readonly SignalName[]): readonly SignalName[] => {
  const seen = new Set<SignalName>()
  const result: SignalName[] = []

  for (const name of names) {
    if (seen.has(name)) continue
    seen.add(name)
    result.push(name)
  }

  return result
}

const readArm = (raw: ChoiceRecord | null): string | undefined => {
  const decoded = decodeArmField(raw)

  if (Option.isNone(decoded)) return undefined

  if (RuntimeType.isString(decoded.value.arm)) return decoded.value.arm

  if ('id' in decoded.value.arm) return decoded.value.arm.id

  return decoded.value.arm.arm === null || decoded.value.arm.arm.length === 0 ? undefined : decoded.value.arm.arm
}

const profileFromCandidate = (record: ChoiceRecord, index: number): string | undefined => {
  const candidate = record.candidates[index]

  if (candidate?.source.kind !== 'profile') return undefined
  const profileId = candidate.source.profileId
  const expanded = record.profiles?.find(entry => entry.profileId === profileId)

  return expanded?.name ?? profileId
}

interface Attribution {
  readonly harness: string
  readonly model: string
  readonly effort: string
  readonly profile: string
  readonly agent: string
  readonly arm: string
  readonly loop: string
  readonly classifier: string
  readonly revision: string
  readonly stage: string
  readonly mode: string
}

const unknownAttribution = (loop = unknownLabel): Attribution => ({
  harness: unknownLabel,
  model: unknownLabel,
  effort: unknownLabel,
  profile: unknownLabel,
  agent: unknownLabel,
  arm: unknownLabel,
  loop,
  classifier: unknownLabel,
  revision: unknownLabel,
  stage: unknownLabel,
  mode: unknownLabel
})

const attributionFromChosen = (raw: ChoiceRecord | null, record: ChoiceRecord, loop: string): Attribution => {
  const claim = record.claim
  const chosen = claim?.chosen

  return {
    harness: chosen?.harness ?? unknownLabel,
    model: chosen?.model ?? unknownLabel,
    effort: chosen?.effort ?? unknownLabel,
    profile: claim === undefined ? unknownLabel : (profileFromCandidate(record, claim.chosenIndex) ?? unknownLabel),
    agent: record.agent.id,
    arm: readArm(raw) ?? unknownLabel,
    loop,
    classifier: unknownLabel,
    revision: unknownLabel,
    stage: unknownLabel,
    mode: unknownLabel
  }
}

const attributionFromFirstCandidate = (raw: ChoiceRecord | null, record: ChoiceRecord, loop: string): Attribution => {
  const first = record.candidates[0]

  return {
    harness: first?.harness ?? unknownLabel,
    model: first?.model ?? unknownLabel,
    effort: first?.effort ?? unknownLabel,
    profile: profileFromCandidate(record, 0) ?? unknownLabel,
    agent: record.agent.id,
    arm: readArm(raw) ?? unknownLabel,
    loop,
    classifier: unknownLabel,
    revision: unknownLabel,
    stage: unknownLabel,
    mode: unknownLabel
  }
}

const groupKeyFor = (by: readonly SignalGroupDimension[], attribution: Attribution): SignalQueryGroupKey => ({
  ...(by.includes('harness') ? { harness: attribution.harness } : undefined),
  ...(by.includes('model') ? { model: attribution.model } : undefined),
  ...(by.includes('effort') ? { effort: attribution.effort } : undefined),
  ...(by.includes('profile') ? { profile: attribution.profile } : undefined),
  ...(by.includes('agent') ? { agent: attribution.agent } : undefined),
  ...(by.includes('arm') ? { arm: attribution.arm } : undefined),
  ...(by.includes('loop') ? { loop: attribution.loop } : undefined),
  ...(by.includes('classifier') ? { classifier: attribution.classifier } : undefined),
  ...(by.includes('revision') ? { revision: attribution.revision } : undefined),
  ...(by.includes('stage') ? { stage: attribution.stage } : undefined),
  ...(by.includes('mode') ? { mode: attribution.mode } : undefined)
})

const serializeGroup = (by: readonly SignalGroupDimension[], key: SignalQueryGroupKey, signal: SignalName): string =>
  JSON.stringify([signal, ...by.map(dimension => key[dimension] ?? unknownLabel)])

const compareGroups = (
  by: readonly SignalGroupDimension[],
  left: { readonly signal: SignalName; readonly key: SignalQueryGroupKey },
  right: { readonly signal: SignalName; readonly key: SignalQueryGroupKey }
) => {
  const signalCmp = left.signal.localeCompare(right.signal)

  if (signalCmp !== 0) return signalCmp

  for (const dimension of by) {
    const cmp = (left.key[dimension] ?? unknownLabel).localeCompare(right.key[dimension] ?? unknownLabel)

    if (cmp !== 0) return cmp
  }

  return 0
}

type GroupAccumulator = {
  readonly signal: SignalName
  readonly key: SignalQueryGroupKey
  count: number
  unknown: number
  readonly numbers: number[]
  readonly enumCounts: Map<string, number>
}

const correctionStageKey = (correctionId: string, stage: 'static' | 'model'): string => `${correctionId}\0${stage}`

const splitStepSubjectId = (subjectId: string): { readonly runId: string; readonly stepKey: string } | undefined => {
  const separator = subjectId.indexOf(':')

  if (separator <= 0 || separator === subjectId.length - 1) return undefined

  return { runId: subjectId.slice(0, separator), stepKey: subjectId.slice(separator + 1) }
}

export interface SignalQueryInput {
  readonly workspaceId: string
  readonly teamId?: string | undefined
  readonly agent?: string | undefined
  readonly exact?: boolean | undefined
  readonly loop?: string | undefined
  readonly since: string | undefined
  readonly until?: string | undefined
  readonly signals: readonly SignalName[]
  readonly by?: readonly SignalGroupDimension[] | undefined
  readonly reader: TeamReaderValue | undefined
}

export const querySignals = (db: SignalDb, input: SignalQueryInput): Effect.Effect<SignalQueryResult, Error> =>
  Effect.gen(function* () {
    const requestedSignals = normalizeSignals(input.signals)

    if (requestedSignals.length === 0)
      return yield* new ApplicationError('invalid_signal', 'At least one signal name is required')

    const by = normalizeBy(input.by)
    const hasRunOrTaskSignal = requestedSignals.some(name => runOrTaskSignalNameSet.has(name))
    const hasImpressionSignal = requestedSignals.some(name => impressionSignalNameSet.has(name))
    const hasAttemptOnlyDimension = by.some(dimension => attemptOnlyGroupDimensionSet.has(dimension))

    if ((hasRunOrTaskSignal || hasImpressionSignal) && hasAttemptOnlyDimension)
      return yield* new ApplicationError(
        'invalid_grouping',
        `Run, Task, and Impression signals (${requestedSignals.filter(name => runOrTaskSignalNameSet.has(name) || impressionSignalNameSet.has(name)).join(', ')}) cannot be grouped by ${by.filter(dimension => attemptOnlyGroupDimensionSet.has(dimension)).join(', ')}. Group them only by agent, loop, arm, or mode.`
      )

    const since = yield* parseRequiredTimestamp(input.since, 'since')
    const until = yield* parseOptionalTimestamp(input.until, 'until')

    if (until !== undefined && until.getTime() < since.getTime())
      return yield* new ApplicationError('invalid_period', 'until must be at or after since')

    const rows = yield* db
      .select({
        id: signals.id,
        teamId: signals.teamId,
        subjectKind: signals.subjectKind,
        subjectId: signals.subjectId,
        name: signals.name,
        valueKind: signals.valueKind,
        valueNumber: signals.valueNumber,
        valueBoolean: signals.valueBoolean,
        valueEnum: signals.valueEnum,
        at: signals.at,
        source: signals.source,
        key: signals.key,
        attributionJson: signals.attributionJson
      })
      .from(signals)
      .where(
        and(
          eq(signals.workspaceId, input.workspaceId),
          inArray(signals.name, [...requestedSignals]),
          gte(signals.at, since),
          until === undefined ? undefined : lte(signals.at, until),
          input.teamId === undefined ? undefined : eq(signals.teamId, input.teamId),
          readableTeam(signals.teamId, input.reader),
          sql`NOT EXISTS (SELECT 1 FROM ${signals} AS newer WHERE newer.supersedes = ${signals.id})`
        )
      )
      .orderBy(asc(signals.at), asc(signals.id))

    const attemptIds = [...new Set(rows.filter(row => row.subjectKind === 'attempt').map(row => row.subjectId))]

    const stepPairs = rows
      .filter(row => row.subjectKind === 'step')
      .flatMap(row => {
        const parsed = splitStepSubjectId(row.subjectId)

        return parsed === undefined ? [] : [{ subjectId: row.subjectId, ...parsed }]
      })

    const runIdsFromSignals = rows.filter(row => row.subjectKind === 'run').map(row => row.subjectId)
    const runIdsFromSteps = stepPairs.map(pair => pair.runId)
    const reworkRunIds = rows.filter(row => row.subjectKind === 'task' && row.name === 'rework').map(row => row.key)

    const taskCrIds = rows
      .filter(row => row.subjectKind === 'task' && (row.name === 'cr.merged' || row.name === 'cr.reverted'))
      .map(row => row.key)

    const taskIds = [...new Set(rows.filter(row => row.subjectKind === 'task').map(row => row.subjectId))]
    const impressionIds = [...new Set(rows.filter(row => row.subjectKind === 'impression').map(row => row.subjectId))]

    // Attribution & readability lookups (bounded to matched subject ids).
    const attemptMap = new Map<string, { readonly loopId: string; readonly choiceRecordJson: ChoiceRecord | null }>()

    if (attemptIds.length > 0) {
      const attemptRows = yield* db
        .select({
          id: stepAttempts.id,
          loopId: runs.loopId,
          choiceRecordJson: stepAttempts.choiceRecordJson
        })
        .from(stepAttempts)
        .innerJoin(runs, eq(runs.id, stepAttempts.runId))
        .where(
          and(
            eq(stepAttempts.workspaceId, input.workspaceId),
            eq(runs.workspaceId, input.workspaceId),
            inArray(stepAttempts.id, attemptIds),
            readableRun(input.reader)
          )
        )

      for (const row of attemptRows)
        attemptMap.set(row.id, { loopId: row.loopId, choiceRecordJson: row.choiceRecordJson })
    }

    const stepMap = new Map<
      string,
      { readonly loopId: string; readonly attribution: Attribution; readonly record?: ChoiceRecord }
    >()

    if (stepPairs.length > 0) {
      const stepRunIds = [...new Set(runIdsFromSteps)]

      const stepAttemptRows = yield* db
        .select({
          runId: stepAttempts.runId,
          stepKey: stepAttempts.stepKey,
          attempt: stepAttempts.attempt,
          status: stepAttempts.status,
          loopId: runs.loopId,
          choiceRecordJson: stepAttempts.choiceRecordJson,
          createdAt: stepAttempts.createdAt,
          id: stepAttempts.id
        })
        .from(stepAttempts)
        .innerJoin(runs, eq(runs.id, stepAttempts.runId))
        .where(
          and(
            eq(stepAttempts.workspaceId, input.workspaceId),
            eq(runs.workspaceId, input.workspaceId),
            inArray(stepAttempts.runId, stepRunIds),
            readableRun(input.reader)
          )
        )
        .orderBy(asc(stepAttempts.runId), asc(stepAttempts.stepKey), asc(stepAttempts.attempt), asc(stepAttempts.id))

      const grouped = new Map<string, (typeof stepAttemptRows)[number][]>()

      for (const row of stepAttemptRows) {
        const subjectId = `${row.runId}:${row.stepKey}`
        const list = grouped.get(subjectId)

        if (list === undefined) grouped.set(subjectId, [row])
        else list.push(row)
      }

      for (const [subjectId, entries] of grouped) {
        const first = entries[0]

        if (first === undefined) continue

        // Serving attempt matches agents.report: the first completed attempt, else first candidate of the earliest attempt.
        const serving = entries.find(entry => entry.status === 'completed')
        const chosenRaw = serving?.choiceRecordJson ?? first.choiceRecordJson
        const decodedChosen = decodeChoiceRecord(chosenRaw)

        if (serving !== undefined && Option.isSome(decodedChosen))
          stepMap.set(subjectId, {
            loopId: first.loopId,
            attribution: attributionFromChosen(chosenRaw, decodedChosen.value, first.loopId),
            record: decodedChosen.value
          })
        else {
          const decodedFirst = decodeChoiceRecord(first.choiceRecordJson)

          stepMap.set(subjectId, {
            loopId: first.loopId,
            attribution: Option.isSome(decodedFirst)
              ? attributionFromFirstCandidate(first.choiceRecordJson, decodedFirst.value, first.loopId)
              : unknownAttribution(first.loopId),
            ...(Option.isSome(decodedFirst) ? { record: decodedFirst.value } : undefined)
          })
        }
      }
    }

    const allRunIds = [...new Set([...runIdsFromSignals, ...reworkRunIds])]
    const runMap = new Map<string, { readonly loopId: string; readonly agent?: ChoiceRecord['agent'] }>()

    if (allRunIds.length > 0) {
      const runRows = yield* db
        .select({ id: runs.id, loopId: runs.loopId })
        .from(runs)
        .where(and(eq(runs.workspaceId, input.workspaceId), inArray(runs.id, allRunIds), readableRun(input.reader)))

      for (const row of runRows) runMap.set(row.id, { loopId: row.loopId })

      const readableRunIds = runRows.map(row => row.id)

      if (readableRunIds.length > 0) {
        const runAttemptRows = yield* db
          .select({ runId: stepAttempts.runId, choiceRecordJson: stepAttempts.choiceRecordJson })
          .from(stepAttempts)
          .where(and(eq(stepAttempts.workspaceId, input.workspaceId), inArray(stepAttempts.runId, readableRunIds)))
          .orderBy(
            asc(stepAttempts.runId),
            asc(stepAttempts.createdAt),
            asc(stepAttempts.attempt),
            asc(stepAttempts.id)
          )

        for (const attemptRow of runAttemptRows) {
          const entry = runMap.get(attemptRow.runId)

          if (entry === undefined || entry.agent !== undefined) continue
          const decoded = decodeChoiceRecord(attemptRow.choiceRecordJson)

          if (Option.isSome(decoded)) runMap.set(attemptRow.runId, { loopId: entry.loopId, agent: decoded.value.agent })
        }
      }
    }

    const readableTaskSet = new Set<string>()

    if (taskIds.length > 0) {
      const taskRows = yield* db
        .select({ id: tasks.id })
        .from(tasks)
        .where(
          and(
            eq(tasks.workspaceId, input.workspaceId),
            inArray(tasks.id, taskIds),
            readableTeam(tasks.teamId, input.reader)
          )
        )

      for (const row of taskRows) readableTaskSet.add(row.id)
    }

    const readableImpressionSet = new Set<string>()

    if (impressionIds.length > 0) {
      const expTeamReadable = readableTeam(experiments.teamId, input.reader)
      const taskTeamReadable = readableTeam(tasks.teamId, input.reader)

      const impressionRows = yield* db
        .select({ id: similarImpressions.id })
        .from(similarImpressions)
        .leftJoin(
          experiments,
          and(eq(experiments.id, similarImpressions.experimentId), eq(experiments.workspaceId, input.workspaceId))
        )
        .leftJoin(
          tasks,
          and(
            eq(similarImpressions.unitKind, 'task'),
            eq(tasks.id, similarImpressions.unitId),
            eq(tasks.workspaceId, input.workspaceId)
          )
        )
        .where(
          and(
            eq(similarImpressions.workspaceId, input.workspaceId),
            inArray(similarImpressions.id, impressionIds),
            expTeamReadable === undefined ? undefined : or(isNull(similarImpressions.experimentId), expTeamReadable),
            taskTeamReadable === undefined
              ? undefined
              : or(isNull(similarImpressions.unitKind), ne(similarImpressions.unitKind, 'task'), taskTeamReadable)
          )
        )

      for (const row of impressionRows) readableImpressionSet.add(row.id)
    }

    const crMap = new Map<string, { readonly loopId: string; readonly agent?: ChoiceRecord['agent'] }>()

    if (taskCrIds.length > 0) {
      const crRows = yield* db
        .select({
          crId: changeRequests.id,
          loopId: runs.loopId,
          choiceRecordJson: stepAttempts.choiceRecordJson
        })
        .from(changeRequests)
        .innerJoin(stepAttempts, eq(stepAttempts.id, changeRequests.stepAttemptId))
        .innerJoin(runs, eq(runs.id, stepAttempts.runId))
        .where(
          and(
            eq(changeRequests.workspaceId, input.workspaceId),
            eq(runs.workspaceId, input.workspaceId),
            inArray(changeRequests.id, [...new Set(taskCrIds)]),
            readableRun(input.reader)
          )
        )

      for (const row of crRows) {
        const decoded = decodeChoiceRecord(row.choiceRecordJson)

        crMap.set(row.crId, {
          loopId: row.loopId,
          ...(Option.isSome(decoded) ? { agent: decoded.value.agent } : undefined)
        })
      }
    }

    const exact = input.exact === true
    const accumulators = new Map<string, GroupAccumulator>()
    const coveredCorrectionStages = new Set<string>()

    for (const row of rows) {
      if (row.name === 'classifier.agreement' && row.source === 'classifier.correction.cleared') continue

      let attribution: Attribution
      let agentRef: ChoiceRecord['agent'] | undefined

      if (row.subjectKind === 'attempt') {
        const entry = attemptMap.get(row.subjectId)

        if (entry === undefined) continue
        const decoded = decodeChoiceRecord(entry.choiceRecordJson)
        const record = Option.isSome(decoded) ? decoded.value : undefined

        agentRef = record?.agent
        attribution =
          record === undefined
            ? unknownAttribution(entry.loopId)
            : attributionFromChosen(entry.choiceRecordJson, record, entry.loopId)
      } else if (row.subjectKind === 'step') {
        const entry = stepMap.get(row.subjectId)

        if (entry === undefined) continue
        agentRef = entry.record?.agent
        attribution = entry.attribution
      } else if (row.subjectKind === 'run') {
        const entry = runMap.get(row.subjectId)

        if (entry === undefined) continue
        agentRef = entry.agent
        // Runs do not store an arm column yet (Experiments land in KIT-836).
        attribution = { ...unknownAttribution(entry.loopId), agent: entry.agent?.id ?? unknownLabel }
      } else if (row.subjectKind === 'impression') {
        if (!readableImpressionSet.has(row.subjectId)) continue

        const attr = row.attributionJson?.kind === 'similar' ? row.attributionJson : null

        attribution = {
          ...unknownAttribution(),
          arm: attr?.arm ?? unknownLabel,
          mode: attr?.servedMode ?? unknownLabel
        }
      } else if (row.name === 'similar.suggestion_decision') {
        if (!readableTaskSet.has(row.subjectId)) continue

        const attr = row.attributionJson?.kind === 'similar' ? row.attributionJson : null

        attribution = {
          ...unknownAttribution(),
          arm: attr?.arm ?? unknownLabel,
          mode: attr?.servedMode ?? unknownLabel
        }
      } else if (row.name === 'classifier.agreement') {
        if (!readableTaskSet.has(row.subjectId)) continue

        const attr = row.attributionJson?.kind === 'classifier.agreement' ? row.attributionJson : null

        if (attr !== null) coveredCorrectionStages.add(correctionStageKey(attr.correctionId, attr.stage))

        attribution = {
          ...unknownAttribution(),
          classifier: attr?.classifierName ?? unknownLabel,
          revision: attr === null ? unknownLabel : String(attr.revision),
          stage: attr?.stage ?? unknownLabel,
          mode: attr?.mode ?? unknownLabel,
          arm: attr?.arm ?? unknownLabel
        }
      } else {
        if (!readableTaskSet.has(row.subjectId)) continue

        const origin = row.name === 'rework' ? runMap.get(row.key) : crMap.get(row.key)

        agentRef = origin?.agent
        // Tasks do not store an arm column yet (Experiments land in KIT-836).
        attribution = {
          ...unknownAttribution(origin?.loopId ?? unknownLabel),
          agent: origin?.agent?.id ?? unknownLabel
        }
      }

      if (input.loop !== undefined && attribution.loop !== input.loop) continue

      if (input.agent !== undefined) {
        const target = agentRef ?? { id: attribution.agent, extendsChain: [] }

        if (!matchesAgentFamily(target, input.agent, exact)) continue
      }

      const key = groupKeyFor(by, attribution)
      const groupId = serializeGroup(by, key, row.name)
      let acc = accumulators.get(groupId)

      if (acc === undefined) {
        acc = { signal: row.name, key, count: 0, unknown: 0, numbers: [], enumCounts: new Map() }
        accumulators.set(groupId, acc)
      }

      if (row.valueKind === 'unknown') acc.unknown += 1
      else if (row.valueKind === 'number' && row.valueNumber !== null) {
        acc.count += 1
        acc.numbers.push(row.valueNumber)
      } else if (row.valueKind === 'boolean' && row.valueBoolean !== null) {
        acc.count += 1
        acc.numbers.push(row.valueBoolean ? 1 : 0)
        const label = row.valueBoolean ? 'true' : 'false'

        acc.enumCounts.set(label, (acc.enumCounts.get(label) ?? 0) + 1)
      } else if (row.valueKind === 'enum' && row.valueEnum !== null) {
        acc.count += 1
        acc.enumCounts.set(row.valueEnum, (acc.enumCounts.get(row.valueEnum) ?? 0) + 1)
      } else acc.unknown += 1
    }

    // Count `no_prediction` for active corrections whose prediction stage(s) wrote no `classifier.agreement` Signal.
    if (
      requestedSignals.includes('classifier.agreement') &&
      (input.loop === undefined || input.loop === unknownLabel) &&
      (input.agent === undefined || input.agent === unknownLabel)
    ) {
      const latestCorrections = yield* db
        .selectDistinctOn([taskClassifierCorrections.taskId, taskClassifierCorrections.classifierId], {
          id: taskClassifierCorrections.id,
          taskId: taskClassifierCorrections.taskId,
          classifierId: taskClassifierCorrections.classifierId,
          classifierRevision: taskClassifierCorrections.classifierRevision,
          tagsJson: taskClassifierCorrections.tagsJson,
          at: taskClassifierCorrections.at
        })
        .from(taskClassifierCorrections)
        .innerJoin(tasks, eq(tasks.id, taskClassifierCorrections.taskId))
        .where(
          and(
            eq(taskClassifierCorrections.workspaceId, input.workspaceId),
            eq(tasks.workspaceId, input.workspaceId),
            input.teamId === undefined ? undefined : eq(tasks.teamId, input.teamId),
            readableTeam(tasks.teamId, input.reader)
          )
        )
        .orderBy(
          taskClassifierCorrections.taskId,
          taskClassifierCorrections.classifierId,
          desc(taskClassifierCorrections.revision)
        )

      const activeInWindow = latestCorrections.filter(
        row =>
          row.tagsJson !== null &&
          row.tagsJson.length > 0 &&
          row.at.getTime() >= since.getTime() &&
          (until === undefined || row.at.getTime() <= until.getTime())
      )

      if (activeInWindow.length > 0) {
        const revPairs = [
          ...new Map(activeInWindow.map(row => [`${row.classifierId}:${row.classifierRevision}`, row])).values()
        ]

        const revRows = yield* db
          .select({
            classifierId: classifierRevisions.classifierId,
            revision: classifierRevisions.revision,
            name: classifierRevisions.name,
            stagesJson: classifierRevisions.stagesJson
          })
          .from(classifierRevisions)
          .where(
            and(
              eq(classifierRevisions.workspaceId, input.workspaceId),
              or(
                ...revPairs.map(pair =>
                  and(
                    eq(classifierRevisions.classifierId, pair.classifierId),
                    eq(classifierRevisions.revision, pair.classifierRevision)
                  )
                )
              )
            )
          )

        const revMap = new Map(revRows.map(row => [`${row.classifierId}:${row.revision}`, row]))

        const missingClassifierIds = [
          ...new Set(
            activeInWindow
              .filter(row => !revMap.has(`${row.classifierId}:${row.classifierRevision}`))
              .map(row => row.classifierId)
          )
        ]

        const fallbackMap = new Map<
          string,
          { readonly name: string; readonly stagesJson: (typeof revRows)[number]['stagesJson'] }
        >()

        if (missingClassifierIds.length > 0) {
          const fallbackRows = yield* db
            .select({
              id: classifiers.id,
              name: classifiers.name,
              stagesJson: classifiers.stagesJson
            })
            .from(classifiers)
            .where(and(eq(classifiers.workspaceId, input.workspaceId), inArray(classifiers.id, missingClassifierIds)))

          for (const row of fallbackRows) fallbackMap.set(row.id, { name: row.name, stagesJson: row.stagesJson })
        }

        const addNoPrediction = (classifierName: string, revision: number, stage: 'static' | 'model', mode: string) => {
          const attribution: Attribution = {
            ...unknownAttribution(),
            classifier: classifierName,
            revision: String(revision),
            stage,
            mode
          }

          const key = groupKeyFor(by, attribution)
          const groupId = serializeGroup(by, key, 'classifier.agreement')
          let acc = accumulators.get(groupId)

          if (acc === undefined) {
            acc = { signal: 'classifier.agreement', key, count: 0, unknown: 0, numbers: [], enumCounts: new Map() }
            accumulators.set(groupId, acc)
          }

          acc.enumCounts.set('no_prediction', (acc.enumCounts.get('no_prediction') ?? 0) + 1)
        }

        for (const correction of activeInWindow) {
          const rev =
            revMap.get(`${correction.classifierId}:${correction.classifierRevision}`) ??
            fallbackMap.get(correction.classifierId)

          if (rev === undefined) continue

          const staticStage = rev.stagesJson.find(stage => stage.kind === 'static')
          const modelStage = rev.stagesJson.find(stage => stage.kind === 'model')

          if (staticStage !== undefined && !coveredCorrectionStages.has(correctionStageKey(correction.id, 'static')))
            addNoPrediction(rev.name, correction.classifierRevision, 'static', unknownLabel)

          if (modelStage !== undefined && !coveredCorrectionStages.has(correctionStageKey(correction.id, 'model')))
            addNoPrediction(rev.name, correction.classifierRevision, 'model', modelStage.mode)
        }
      }
    }

    const groups: SignalQueryGroup[] = [...accumulators.values()]
      .toSorted((left, right) => compareGroups(by, left, right))
      .map(acc => {
        const sorted = acc.numbers.toSorted((left, right) => left - right)
        const sum = sorted.length === 0 ? undefined : sorted.reduce((total, value) => total + value, 0)
        const mean = sum === undefined ? undefined : sum / sorted.length
        const median = percentile(sorted, 0.5)
        const p90 = percentile(sorted, 0.9)

        const counts =
          acc.enumCounts.size === 0
            ? undefined
            : Object.fromEntries([...acc.enumCounts.entries()].toSorted(([left], [right]) => left.localeCompare(right)))

        return {
          key: acc.key,
          signal: acc.signal,
          count: acc.count,
          ...(sum === undefined ? undefined : { sum }),
          ...(mean === undefined ? undefined : { mean }),
          ...(median === undefined ? undefined : { median }),
          ...(p90 === undefined ? undefined : { p90 }),
          unknown: acc.unknown,
          ...(counts === undefined ? undefined : { counts })
        }
      })

    return {
      since: since.toISOString(),
      ...(until === undefined ? undefined : { until: until.toISOString() }),
      ...(input.agent === undefined ? undefined : { agent: input.agent }),
      ...(input.exact === undefined ? undefined : { exact: input.exact }),
      ...(input.loop === undefined ? undefined : { loop: input.loop }),
      ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
      signals: [...requestedSignals],
      by: [...by],
      groups
    }
  })
