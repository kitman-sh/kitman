import {
  agentRuleClassifierNames,
  createId,
  DefaultExperimentErrorRate,
  effectiveClassifiers,
  effectiveModelProfiles,
  evaluate,
  experimentMatches,
  experimentPerIntervalErrorRate,
  experimentProfileNames,
  experimentsOverlap,
  isAAExperiment,
  isClassifierArmSet,
  isKnownHarness,
  isSimilarArmSet,
  isValidExperimentErrorRate,
  normalizeExperimentMatch,
  PinnedHarnessIds,
  validateAgentRuleFactsAgainstClassifiers,
  validateExperimentArms,
  validateExperimentMeasureForDesign,
  validateExperimentTrafficConfig,
  validateReplayExperimentSample,
  validateSimilarExperimentUnit,
  type AgentRuleCandidate,
  type AgentRuleInlineChoiceInput,
  type AgentRuleInstructionPatch,
  type AgentRuleSkillsPatch,
  type ChoiceRecordArm,
  type Classifier,
  type Experiment,
  type ExperimentArm,
  type ExperimentArmInput,
  type ExperimentArmRole,
  type ExperimentArmSet,
  type ExperimentArmSetInput,
  type ExperimentAssignment,
  type ExperimentDeleted,
  type ExperimentDesign,
  type ExperimentGuardrail,
  type ExperimentHistory,
  type ExperimentList,
  type ExperimentMatch,
  type ExperimentMeasure,
  type ExperimentNeighbourExamples,
  type ExperimentOwner,
  type ExperimentPairProgress,
  type ExperimentPinnedProfile,
  type ExperimentRevision,
  type ExperimentServedModeCount,
  type ExperimentShares,
  type ExperimentShow,
  type ExperimentUnit,
  type ExperimentVerdictSummary,
  type FactSnapshot,
  type ModelProfile,
  type ModelProfileHarness,
  type ReplayProgress,
  type ReplaySample
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import { classifiers, experimentRevisions, experiments, modelProfiles, similarImpressions } from '@kitman/db'
import { TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, asc, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import type { KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import {
  assignExperimentArmIn,
  experimentHasNeighbourExamplesArm,
  experimentHasSimilarModeArm,
  experimentUnitKey,
  resolveSimilarModeArmIn,
  similarExperimentCallSiteUnit,
  type SimilarExperimentArmResolution
} from './experiment-assignment'
import { experimentPairProgressIn, markIncompletePairElementsOnStopIn } from './experiment-pair-elements'
import { drawReplaySample, replayProgressIn, type ReplayCommitChecker } from './experiment-replay'
import { cancelExperimentSideAttemptsIn } from './experiment-side-attempts'
import { computeExperimentVerdictsIn, findConcludedAAExperimentIn, toExperimentRow } from './experiment-verdicts'
import type { Transaction } from './program-journal'

export {
  assignExperimentArmIn,
  experimentHasNeighbourExamplesArm,
  experimentHasSimilarModeArm,
  experimentUnitKey,
  resolveSimilarModeArmIn,
  similarExperimentCallSiteUnit,
  type SimilarExperimentArmResolution
}

type Reader = KitmanDbValue | Transaction

/**
 * Per-Owner advisory transaction lock for Experiment lifecycle mutations and overlap checks.
 * Scoped to `(workspaceId, teamId ?? '')` so concurrent starts in the same Owner serialize,
 * while a Team Experiment and a Workspace Experiment over the same Agent can start independently.
 */
export const lockExperimentOwner = (tx: Transaction, owner: ExperimentOwner) =>
  tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`experiment_owner:${owner.workspaceId}:${owner.teamId ?? ''}`}, 0))`
  )

const ownerOfRow = (row: { readonly workspaceId: string; readonly teamId: string | null }): ExperimentOwner => ({
  workspaceId: row.workspaceId,
  ...(row.teamId === null ? undefined : { teamId: row.teamId })
})

const ownerWhere = (owner: ExperimentOwner) =>
  and(
    eq(experiments.workspaceId, owner.workspaceId),
    owner.teamId === undefined ? isNull(experiments.teamId) : eq(experiments.teamId, owner.teamId)
  )

const assertValidErrorRate = (value: number): Effect.Effect<number, ApplicationError> =>
  isValidExperimentErrorRate(value)
    ? Effect.succeed(value)
    : Effect.fail(
        new ApplicationError(
          'experiment_invalid',
          `Invalid errorRate ${String(value)}: must be a finite number strictly between 0 and 1.`
        )
      )

const assertKnownHarness = (harness: string): Effect.Effect<ModelProfileHarness, ApplicationError> =>
  isKnownHarness(harness)
    ? Effect.succeed(harness)
    : Effect.fail(
        new ApplicationError(
          'unknown_harness',
          `Unknown Harness "${harness}". Known Harnesses: ${PinnedHarnessIds.join(', ')}.`
        )
      )

const validateInlineChoice = (
  choice: AgentRuleInlineChoiceInput
): Effect.Effect<AgentRuleCandidate, ApplicationError> =>
  Effect.map(assertKnownHarness(choice.harness), harness => ({
    harness,
    ...(choice.model === undefined ? undefined : { model: choice.model }),
    ...(choice.effort === undefined ? undefined : { effort: choice.effort })
  }))

const normalizeSkillsPatch = (patch: AgentRuleSkillsPatch): AgentRuleSkillsPatch => {
  const add = patch.add === undefined ? undefined : [...new Set(patch.add)]
  const remove = patch.remove === undefined ? undefined : [...new Set(patch.remove)]

  return {
    ...(add === undefined ? undefined : { add }),
    ...(remove === undefined ? undefined : { remove })
  }
}

const normalizeInstructionPatches = (
  patches: readonly AgentRuleInstructionPatch[]
): readonly AgentRuleInstructionPatch[] =>
  patches.map(patch => ({
    section: patch.section.trim(),
    mode: patch.mode,
    text: patch.text
  }))

const validateArmSet = (set: ExperimentArmSetInput | ExperimentArmSet): Effect.Effect<ExperimentArmSet, Error> =>
  Effect.gen(function* () {
    if (isClassifierArmSet(set)) {
      if (
        set.classifierRevision !== undefined &&
        (!Number.isInteger(set.classifierRevision) || set.classifierRevision < 0)
      )
        return yield* new ApplicationError(
          'experiment_invalid',
          'classifierRevision must be an integer greater than or equal to 0.'
        )

      if (set.neighbourExamples !== undefined && set.neighbourExamples !== 'on' && set.neighbourExamples !== 'off')
        return yield* new ApplicationError('experiment_invalid', 'neighbourExamples must be either "on" or "off".')

      return {
        ...(set.classifierRevision === undefined ? undefined : { classifierRevision: set.classifierRevision }),
        ...(set.neighbourExamples === undefined ? undefined : { neighbourExamples: set.neighbourExamples })
      }
    }

    if (isSimilarArmSet(set)) {
      if (set.mode !== 'hybrid' && set.mode !== 'lexical_only')
        return yield* new ApplicationError('experiment_invalid', 'mode must be either "hybrid" or "lexical_only".')

      return { mode: set.mode }
    }

    const candidates =
      set.candidates === undefined
        ? undefined
        : yield* Effect.forEach(set.candidates, candidate =>
            RuntimeType.isString(candidate) ? Effect.succeed(candidate) : validateInlineChoice(candidate)
          )

    const skills = set.skills === undefined ? undefined : normalizeSkillsPatch(set.skills)
    const instructions = set.instructions === undefined ? undefined : normalizeInstructionPatches(set.instructions)

    return {
      ...(candidates === undefined ? undefined : { candidates }),
      ...(set.effort === undefined ? undefined : { effort: set.effort }),
      ...(skills === undefined ? undefined : { skills }),
      ...(instructions === undefined ? undefined : { instructions })
    }
  })

const validateArms = (
  arms: readonly (ExperimentArmInput | ExperimentArm)[],
  baseline: string
): Effect.Effect<readonly ExperimentArm[], Error> =>
  Effect.gen(function* () {
    const error = validateExperimentArms(arms, baseline)

    if (error !== undefined) return yield* new ApplicationError('experiment_invalid', error)

    return yield* Effect.forEach(arms, arm =>
      Effect.map(validateArmSet(arm.set), set => ({
        name: arm.name,
        set
      }))
    )
  })

const toClassifierRef = (row: typeof classifiers.$inferSelect): Classifier => ({
  id: row.id,
  owner: ownerOfRow(row),
  name: row.name,
  description: row.description,
  cardinality: row.cardinality,
  tags: [...row.tagsJson],
  stages: [...row.stagesJson],
  revision: row.revision,
  createdBy: row.createdBy,
  createdAt: row.createdAt.toISOString()
})

const validateExperimentMatch = (
  db: Reader,
  owner: ExperimentOwner,
  match: ExperimentMatch
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    if (match.facts === undefined) return

    const referencedNames = agentRuleClassifierNames(match)

    let effective: readonly Classifier[] = []

    if (referencedNames.length > 0) {
      const ownerCondition =
        owner.teamId === undefined
          ? isNull(classifiers.teamId)
          : or(isNull(classifiers.teamId), eq(classifiers.teamId, owner.teamId))

      const foundRows = yield* db
        .select()
        .from(classifiers)
        .where(
          and(
            eq(classifiers.workspaceId, owner.workspaceId),
            ownerCondition,
            inArray(classifiers.name, referencedNames),
            isNull(classifiers.deletedAt)
          )
        )

      const workspace = foundRows.filter(row => row.teamId === null).map(toClassifierRef)
      const team = foundRows.filter(row => row.teamId !== null).map(toClassifierRef)

      effective = effectiveClassifiers({ workspace, ...(owner.teamId === undefined ? undefined : { team }) })

      const found = new Set(effective.map(classifier => classifier.name))
      const missing = referencedNames.filter(name => !found.has(name))

      if (missing.length > 0) {
        const scope = owner.teamId === undefined ? 'Workspace' : `Team "${owner.teamId}" or its Workspace`

        return yield* new ApplicationError(
          'classifier_missing',
          `Classifier(s) not found for ${scope}: ${missing.join(', ')}.`
        )
      }
    }

    const predicateError = validateAgentRuleFactsAgainstClassifiers(match.facts, effective)

    if (predicateError !== undefined) return yield* new ApplicationError('experiment_invalid', predicateError)
  })

const toModelProfile = (row: typeof modelProfiles.$inferSelect): ModelProfile => ({
  id: row.id,
  owner: ownerOfRow(row),
  name: row.name,
  // SAFETY: persisted rows are validated against ModelProfileHarness on write.
  harness: row.harness as ModelProfileHarness,
  model: row.model,
  ...(row.effort === null ? undefined : { effort: row.effort }),
  ...(row.contextWindow === null ? undefined : { contextWindow: row.contextWindow }),
  revision: row.revision,
  createdBy: row.createdBy,
  createdAt: row.createdAt.toISOString()
})

const toPinnedProfile = (profile: ModelProfile): ExperimentPinnedProfile => ({
  name: profile.name,
  profileId: profile.id,
  revision: profile.revision,
  owner: profile.owner,
  harness: profile.harness,
  model: profile.model,
  ...(profile.effort === undefined ? undefined : { effort: profile.effort }),
  ...(profile.contextWindow === undefined ? undefined : { contextWindow: profile.contextWindow })
})

const toExperiment = toExperimentRow

const toExperimentShow = (
  experiment: Experiment,
  extras?: {
    readonly servedModes?: readonly ExperimentServedModeCount[] | undefined
    readonly replay?: ReplayProgress | undefined
    readonly pairs?: ExperimentPairProgress | undefined
    readonly verdicts?: ExperimentVerdictSummary | undefined
  }
): ExperimentShow => ({
  ...experiment,
  perInterval: experimentPerIntervalErrorRate(experiment),
  ...(extras?.servedModes === undefined ? undefined : { servedModes: extras.servedModes }),
  ...(extras?.replay === undefined ? undefined : { replay: extras.replay }),
  ...(extras?.pairs === undefined ? undefined : { pairs: extras.pairs }),
  ...(extras?.verdicts === undefined ? undefined : { verdicts: extras.verdicts })
})

const toExperimentRevision = (row: typeof experimentRevisions.$inferSelect): ExperimentRevision => ({
  id: row.id,
  experimentId: row.experimentId,
  owner: ownerOfRow(row),
  revision: row.revision,
  action: row.action,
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
  createdBy: row.createdBy,
  createdAt: row.createdAt.toISOString()
})

const writeRevision = (
  tx: Transaction,
  row: typeof experiments.$inferSelect,
  action: ExperimentRevision['action'],
  userId: string,
  now: Date
) =>
  tx.insert(experimentRevisions).values({
    id: createId(),
    experimentId: row.id,
    workspaceId: row.workspaceId,
    teamId: row.teamId,
    revision: row.revision,
    action,
    name: row.name,
    matchJson: row.matchJson,
    armsJson: row.armsJson,
    baseline: row.baseline,
    design: row.design,
    sharesJson: row.sharesJson,
    stepsJson: row.stepsJson,
    currentStepIndex: row.currentStepIndex,
    guardrailsJson: row.guardrailsJson,
    vetoJson: row.vetoJson,
    sampleJson: row.sampleJson,
    unit: row.unit,
    measureJson: row.measureJson,
    errorRate: row.errorRate,
    stop: row.stop,
    status: row.status,
    createdBy: userId,
    createdAt: now
  })

/** Lists active (non-deleted) Experiments for an Owner, newest first. */
export const listExperiments = (db: Reader, owner: ExperimentOwner): Effect.Effect<ExperimentList, Error> =>
  Effect.gen(function* () {
    const rows = yield* db
      .select()
      .from(experiments)
      .where(and(ownerWhere(owner), isNull(experiments.deletedAt)))
      .orderBy(desc(experiments.createdAt), asc(experiments.id))

    return {
      workspaceId: owner.workspaceId,
      ...(owner.teamId === undefined ? undefined : { teamId: owner.teamId }),
      items: rows.map(toExperiment)
    }
  })

/** Shows an active Experiment by id for an Owner, including its Bonferroni `perInterval` error rate and served-mode breakdown for `similar()` Experiments. */
export const showExperiment = (db: Reader, owner: ExperimentOwner, id: string): Effect.Effect<ExperimentShow, Error> =>
  Effect.gen(function* () {
    const [row] = yield* db
      .select()
      .from(experiments)
      .where(and(ownerWhere(owner), eq(experiments.id, id), isNull(experiments.deletedAt)))
      .limit(1)

    if (row === undefined) return yield* new ApplicationNotFoundError(`Experiment "${id}" not found`)

    const experiment = toExperiment(row)
    const computedVerdicts = yield* computeExperimentVerdictsIn(db, owner, row)

    const replay =
      experiment.design === 'replay' ? yield* replayProgressIn(db, owner, row.id, experiment.arms) : undefined

    const pairs =
      experiment.design === 'paired' || experiment.design === 'shadow'
        ? yield* experimentPairProgressIn(db, owner, row.id)
        : undefined

    if (!experimentHasSimilarModeArm(experiment.arms))
      return toExperimentShow(experiment, {
        verdicts: computedVerdicts.verdicts,
        ...(replay === undefined ? undefined : { replay }),
        ...(pairs === undefined ? undefined : { pairs })
      })

    const modeRows = yield* db
      .select({
        arm: similarImpressions.arm,
        assignedMode: similarImpressions.assignedMode,
        servedMode: similarImpressions.mode,
        lexicalReason: similarImpressions.lexicalReason,
        total: sql<number>`count(*)::int`
      })
      .from(similarImpressions)
      .where(and(eq(similarImpressions.workspaceId, owner.workspaceId), eq(similarImpressions.experimentId, row.id)))
      .groupBy(
        similarImpressions.arm,
        similarImpressions.assignedMode,
        similarImpressions.mode,
        similarImpressions.lexicalReason
      )

    const servedModes: ExperimentServedModeCount[] = modeRows
      .flatMap(entry =>
        entry.arm === null || entry.assignedMode === null
          ? []
          : [
              {
                arm: entry.arm,
                assignedMode: entry.assignedMode,
                servedMode: entry.servedMode,
                ...(entry.lexicalReason === null ? undefined : { lexicalReason: entry.lexicalReason }),
                count: Number(entry.total)
              }
            ]
      )
      .sort((left, right) => {
        const armCmp = left.arm.localeCompare(right.arm)

        if (armCmp !== 0) return armCmp

        const assignedCmp = left.assignedMode.localeCompare(right.assignedMode)

        if (assignedCmp !== 0) return assignedCmp

        const servedCmp = left.servedMode.localeCompare(right.servedMode)

        if (servedCmp !== 0) return servedCmp

        return (left.lexicalReason ?? '').localeCompare(right.lexicalReason ?? '')
      })

    return toExperimentShow(experiment, {
      servedModes,
      verdicts: computedVerdicts.verdicts,
      ...(replay === undefined ? undefined : { replay }),
      ...(pairs === undefined ? undefined : { pairs })
    })
  })

/** Creates a draft Experiment, storing `errorRate` explicitly (0.05 when omitted), and writes revision 1. */
export const createExperiment = (
  db: KitmanDbValue,
  owner: ExperimentOwner,
  input: {
    readonly name: string
    readonly match: ExperimentMatch
    readonly arms: readonly ExperimentArmInput[]
    readonly baseline: string
    readonly design: ExperimentDesign
    readonly shares?: ExperimentShares | undefined
    readonly steps?: readonly number[] | undefined
    readonly guardrails?: readonly ExperimentGuardrail[] | undefined
    readonly sample?: ReplaySample | undefined
    readonly unit: ExperimentUnit
    readonly measure: ExperimentMeasure
    readonly errorRate?: number | undefined
    readonly stop?: 'auto' | undefined
    readonly userId: string
    readonly now?: Date
  }
): Effect.Effect<Experiment, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)
    const errorRate = yield* assertValidErrorRate(input.errorRate ?? DefaultExperimentErrorRate)
    const match = normalizeExperimentMatch(input.match)

    return yield* db.transaction(tx =>
      Effect.gen(function* () {
        yield* lockExperimentOwner(tx, owner)
        yield* validateExperimentMatch(tx, owner, match)
        const arms = yield* validateArms(input.arms, input.baseline)
        const unitError = validateSimilarExperimentUnit(arms, input.unit)

        if (unitError !== undefined) return yield* new ApplicationError('experiment_invalid', unitError)

        const sampleError = validateReplayExperimentSample(input.design, input.sample)

        if (sampleError !== undefined) return yield* new ApplicationError('experiment_invalid', sampleError)

        const trafficError = validateExperimentTrafficConfig({
          design: input.design,
          arms,
          shares: input.shares,
          steps: input.steps,
          guardrails: input.guardrails
        })

        if (trafficError !== undefined) return yield* new ApplicationError('experiment_invalid', trafficError)

        const measureError = validateExperimentMeasureForDesign(input.design, input.measure)

        if (measureError !== undefined) return yield* new ApplicationError('experiment_invalid', measureError)

        const id = createId()

        const [row] = yield* tx
          .insert(experiments)
          .values({
            id,
            workspaceId: owner.workspaceId,
            teamId: owner.teamId ?? null,
            name: input.name,
            matchJson: match,
            armsJson: arms,
            baseline: input.baseline,
            design: input.design,
            sharesJson: input.shares ?? null,
            stepsJson: input.steps === undefined ? null : [...input.steps],
            currentStepIndex: input.design === 'canary' && input.steps !== undefined ? 0 : null,
            guardrailsJson: input.guardrails === undefined ? null : [...input.guardrails],
            vetoJson: null,
            sampleJson: input.sample ?? null,
            unit: input.unit,
            measureJson: input.measure,
            errorRate,
            stop: input.stop ?? 'auto',
            status: 'draft',
            revision: 1,
            startedAt: null,
            stoppedAt: null,
            createdBy: input.userId,
            createdAt: now,
            updatedAt: now,
            deletedAt: null
          })
          .returning()

        if (row === undefined) return yield* new ApplicationError('internal', 'Failed to persist Experiment')

        yield* writeRevision(tx, row, 'created', input.userId, now)

        return toExperiment(row)
      })
    )
  })

/** Updates a draft Experiment and writes a new revision. Refuses running, stopped, or concluded Experiments. */
export const updateExperiment = (
  db: KitmanDbValue,
  owner: ExperimentOwner,
  id: string,
  input: {
    readonly name?: string | undefined
    readonly match?: ExperimentMatch | undefined
    readonly arms?: readonly ExperimentArmInput[] | undefined
    readonly baseline?: string | undefined
    readonly design?: ExperimentDesign | undefined
    readonly shares?: ExperimentShares | null | undefined
    readonly steps?: readonly number[] | null | undefined
    readonly guardrails?: readonly ExperimentGuardrail[] | null | undefined
    readonly sample?: ReplaySample | null | undefined
    readonly unit?: ExperimentUnit | undefined
    readonly measure?: ExperimentMeasure | undefined
    readonly errorRate?: number | undefined
    readonly stop?: 'auto' | undefined
    readonly userId: string
    readonly now?: Date
  }
): Effect.Effect<Experiment, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    return yield* db.transaction(tx =>
      Effect.gen(function* () {
        yield* lockExperimentOwner(tx, owner)

        const [current] = yield* tx
          .select()
          .from(experiments)
          .where(and(ownerWhere(owner), eq(experiments.id, id), isNull(experiments.deletedAt)))
          .limit(1)
          .for('update')

        if (current === undefined) return yield* new ApplicationNotFoundError(`Experiment "${id}" not found`)

        if (current.status !== 'draft')
          return yield* new ApplicationError(
            'experiment_not_draft',
            `Cannot edit Experiment "${current.name}" because it is ${current.status}; only draft Experiments can be edited.`
          )

        const errorRate = yield* assertValidErrorRate(input.errorRate ?? current.errorRate)
        const match = input.match === undefined ? current.matchJson : normalizeExperimentMatch(input.match)

        if (input.match !== undefined) yield* validateExperimentMatch(tx, owner, match)

        const baseline = input.baseline ?? current.baseline
        const arms = yield* validateArms(input.arms ?? current.armsJson, baseline)
        const unit = input.unit ?? current.unit
        const unitError = validateSimilarExperimentUnit(arms, unit)

        if (unitError !== undefined) return yield* new ApplicationError('experiment_invalid', unitError)

        const design = input.design ?? current.design
        const shares = input.shares === undefined ? (current.sharesJson ?? undefined) : (input.shares ?? undefined)
        const steps = input.steps === undefined ? (current.stepsJson ?? undefined) : (input.steps ?? undefined)

        const guardrails =
          input.guardrails === undefined ? (current.guardrailsJson ?? undefined) : (input.guardrails ?? undefined)

        const sample = input.sample === undefined ? (current.sampleJson ?? undefined) : (input.sample ?? undefined)
        const sampleError = validateReplayExperimentSample(design, sample)

        if (sampleError !== undefined) return yield* new ApplicationError('experiment_invalid', sampleError)

        const trafficError = validateExperimentTrafficConfig({
          design,
          arms,
          shares,
          steps,
          guardrails
        })

        if (trafficError !== undefined) return yield* new ApplicationError('experiment_invalid', trafficError)

        const measure = input.measure ?? current.measureJson
        const measureError = validateExperimentMeasureForDesign(design, measure)

        if (measureError !== undefined) return yield* new ApplicationError('experiment_invalid', measureError)

        const revision = current.revision + 1

        const [row] = yield* tx
          .update(experiments)
          .set({
            name: input.name ?? current.name,
            matchJson: match,
            armsJson: arms,
            baseline,
            design,
            sharesJson: shares ?? null,
            stepsJson: steps === undefined ? null : [...steps],
            currentStepIndex: design === 'canary' && steps !== undefined ? 0 : null,
            guardrailsJson: guardrails === undefined ? null : [...guardrails],
            sampleJson: sample ?? null,
            unit: input.unit ?? current.unit,
            measureJson: input.measure ?? current.measureJson,
            errorRate,
            stop: input.stop ?? current.stop,
            revision,
            updatedAt: now
          })
          .where(eq(experiments.id, current.id))
          .returning()

        if (row === undefined) return yield* new ApplicationError('internal', 'Failed to update Experiment')

        yield* writeRevision(tx, row, 'updated', input.userId, now)

        return toExperiment(row)
      })
    )
  })

/** Deletes a draft Experiment while keeping its revision history readable. */
export const deleteExperiment = (
  db: KitmanDbValue,
  owner: ExperimentOwner,
  id: string,
  input: { readonly userId: string; readonly now?: Date }
): Effect.Effect<ExperimentDeleted, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    return yield* db.transaction(tx =>
      Effect.gen(function* () {
        yield* lockExperimentOwner(tx, owner)

        const [current] = yield* tx
          .select()
          .from(experiments)
          .where(and(ownerWhere(owner), eq(experiments.id, id), isNull(experiments.deletedAt)))
          .limit(1)
          .for('update')

        if (current === undefined) return yield* new ApplicationNotFoundError(`Experiment "${id}" not found`)

        if (current.status !== 'draft')
          return yield* new ApplicationError(
            'experiment_not_draft',
            `Cannot delete Experiment "${current.name}" because it is ${current.status}; only draft Experiments can be deleted.`
          )

        const revision = current.revision + 1

        const [row] = yield* tx
          .update(experiments)
          .set({
            revision,
            updatedAt: now,
            deletedAt: now
          })
          .where(eq(experiments.id, current.id))
          .returning()

        if (row === undefined) return yield* new ApplicationError('internal', 'Failed to delete Experiment')

        yield* writeRevision(tx, row, 'deleted', input.userId, now)

        return {
          id: row.id,
          owner: ownerOfRow(row),
          revision,
          deleted: true as const,
          createdBy: input.userId,
          createdAt: now.toISOString()
        }
      })
    )
  })

/** Returns the immutable revision history for an Owner's Experiment (including deleted drafts). */
export const experimentHistory = (
  db: Reader,
  owner: ExperimentOwner,
  id: string
): Effect.Effect<ExperimentHistory, Error> =>
  Effect.gen(function* () {
    const [experiment] = yield* db
      .select()
      .from(experiments)
      .where(and(ownerWhere(owner), eq(experiments.id, id)))
      .limit(1)

    if (experiment === undefined) return yield* new ApplicationNotFoundError(`Experiment "${id}" not found`)

    const rows = yield* db
      .select()
      .from(experimentRevisions)
      .where(eq(experimentRevisions.experimentId, experiment.id))
      .orderBy(asc(experimentRevisions.revision))

    return {
      experimentId: experiment.id,
      owner: ownerOfRow(experiment),
      deleted: experiment.deletedAt !== null,
      items: rows.map(toExperimentRevision)
    }
  })

/**
 * Starts a draft Experiment inside a transaction holding a per-Owner advisory lock.
 * Refuses out-of-range error rates, overlapping running Experiments in the same Owner,
 * and missing Model Profiles. Pins every referenced Model Profile to its current revision on each arm.
 */
export const startExperiment = (
  db: KitmanDbValue,
  owner: ExperimentOwner,
  id: string,
  input: {
    readonly userId: string
    readonly now?: Date
    readonly isCommitReachable?: ReplayCommitChecker | undefined
    readonly reader?: TeamReaderValue | undefined
    readonly deferReplayDraw?: boolean | undefined
  }
): Effect.Effect<Experiment, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    const started = yield* db.transaction(tx =>
      Effect.gen(function* () {
        yield* lockExperimentOwner(tx, owner)

        const [current] = yield* tx
          .select()
          .from(experiments)
          .where(and(ownerWhere(owner), eq(experiments.id, id), isNull(experiments.deletedAt)))
          .limit(1)
          .for('update')

        if (current === undefined) return yield* new ApplicationNotFoundError(`Experiment "${id}" not found`)

        if (current.status !== 'draft')
          return yield* new ApplicationError(
            'experiment_invalid_transition',
            `Cannot start Experiment "${current.name}" because it is ${current.status}; only draft Experiments can be started.`
          )

        yield* assertValidErrorRate(current.errorRate)
        const armError = validateExperimentArms(current.armsJson, current.baseline)

        if (armError !== undefined) return yield* new ApplicationError('experiment_invalid', armError)

        const unitError = validateSimilarExperimentUnit(current.armsJson, current.unit)

        if (unitError !== undefined) return yield* new ApplicationError('experiment_invalid', unitError)

        if (current.design === 'replay' && current.sampleJson === null)
          return yield* new ApplicationError(
            'experiment_invalid',
            `Replay Experiment "${current.name}" requires an explicit sample { since, until?, limit } before starting.`
          )

        const sampleError = validateReplayExperimentSample(current.design, current.sampleJson ?? undefined)

        if (sampleError !== undefined) return yield* new ApplicationError('experiment_invalid', sampleError)

        const trafficError = validateExperimentTrafficConfig({
          design: current.design,
          arms: current.armsJson,
          shares: current.sharesJson ?? undefined,
          steps: current.stepsJson ?? undefined,
          guardrails: current.guardrailsJson ?? undefined
        })

        if (trafficError !== undefined) return yield* new ApplicationError('experiment_invalid', trafficError)

        const measureError = validateExperimentMeasureForDesign(current.design, current.measureJson)

        if (measureError !== undefined) return yield* new ApplicationError('experiment_invalid', measureError)

        let matchedAA: { readonly id: string; readonly aaFloor: number; readonly aaErrorRate: number } | undefined

        if (current.measureJson.quality !== undefined && !isAAExperiment(current.armsJson)) {
          const baselineArm = current.armsJson.find(arm => arm.name === current.baseline)

          if (baselineArm === undefined)
            return yield* new ApplicationError(
              'experiment_invalid',
              `Baseline "${current.baseline}" does not match any arm name.`
            )

          matchedAA = yield* findConcludedAAExperimentIn(tx, owner, current.matchJson, baselineArm.set)

          if (matchedAA === undefined)
            return yield* new ApplicationError(
              'experiment_aa_required',
              `Cannot start quality A/B Experiment "${current.name}" until an A/A Experiment on the same match and baseline arm has concluded.`
            )
        }

        const running = yield* tx
          .select({ id: experiments.id, name: experiments.name, matchJson: experiments.matchJson })
          .from(experiments)
          .where(and(ownerWhere(owner), eq(experiments.status, 'running'), isNull(experiments.deletedAt)))

        for (const other of running) {
          if (other.id === current.id) continue

          if (experimentsOverlap(current.matchJson, other.matchJson))
            return yield* new ApplicationError(
              'experiment_overlap',
              `Cannot start Experiment "${current.name}" because its match overlaps running Experiment "${other.name}" (${other.id}).`
            )
        }

        const profileNames = experimentProfileNames(current.armsJson)
        let profileByName = new Map<string, ModelProfile>()

        if (profileNames.length > 0) {
          const ownerCondition =
            owner.teamId === undefined
              ? isNull(modelProfiles.teamId)
              : or(isNull(modelProfiles.teamId), eq(modelProfiles.teamId, owner.teamId))

          const foundRows = yield* tx
            .select()
            .from(modelProfiles)
            .where(
              and(
                eq(modelProfiles.workspaceId, owner.workspaceId),
                ownerCondition,
                inArray(modelProfiles.name, profileNames),
                isNull(modelProfiles.deletedAt)
              )
            )

          const workspace = foundRows.filter(row => row.teamId === null).map(toModelProfile)
          const team = foundRows.filter(row => row.teamId !== null).map(toModelProfile)

          const effective = effectiveModelProfiles({
            workspace,
            ...(owner.teamId === undefined ? undefined : { team })
          })

          profileByName = new Map(effective.map(profile => [profile.name, profile]))

          const missing = profileNames.filter(name => !profileByName.has(name))

          if (missing.length > 0) {
            const scope = owner.teamId === undefined ? 'Workspace' : `Team "${owner.teamId}" or its Workspace`

            return yield* new ApplicationError(
              'model_profile_missing',
              `Model Profile(s) not found for ${scope}: ${missing.join(', ')}.`
            )
          }
        }

        const pinnedArms: ExperimentArm[] = current.armsJson.map(arm => {
          if (isClassifierArmSet(arm.set) || isSimilarArmSet(arm.set)) return arm
          const names = new Set<string>()

          for (const candidate of arm.set.candidates ?? []) {
            if (RuntimeType.isString(candidate)) names.add(candidate)
          }

          if (names.size === 0) return arm

          const pinnedProfiles = [...names].flatMap(name => {
            const profile = profileByName.get(name)

            return profile === undefined ? [] : [toPinnedProfile(profile)]
          })

          return {
            name: arm.name,
            set: arm.set,
            pinnedProfiles
          }
        })

        const revision = current.revision + 1

        const [row] = yield* tx
          .update(experiments)
          .set({
            armsJson: pinnedArms,
            status: 'running',
            ...(current.design === 'canary' && current.stepsJson !== null ? { currentStepIndex: 0 } : undefined),
            revision,
            startedAt: now,
            updatedAt: now,
            ...(matchedAA === undefined
              ? undefined
              : {
                  aaExperimentId: matchedAA.id,
                  aaFloor: matchedAA.aaFloor,
                  aaErrorRate: matchedAA.aaErrorRate
                })
          })
          .where(eq(experiments.id, current.id))
          .returning()

        if (row === undefined) return yield* new ApplicationError('internal', 'Failed to start Experiment')

        yield* writeRevision(tx, row, 'started', input.userId, now)

        return toExperiment(row)
      })
    )

    if (started.design === 'replay' && input.deferReplayDraw !== true) {
      const drawEffect = drawReplaySample(db, owner, started.id, {
        ...(input.isCommitReachable === undefined ? undefined : { isCommitReachable: input.isCommitReachable }),
        ...(input.now === undefined ? undefined : { now: input.now })
      })

      yield* input.reader === undefined ? drawEffect : drawEffect.pipe(Effect.provideService(TeamReader, input.reader))

      const [refreshed] = yield* db
        .select()
        .from(experiments)
        .where(and(ownerWhere(owner), eq(experiments.id, started.id), isNull(experiments.deletedAt)))
        .limit(1)

      if (refreshed !== undefined) return toExperiment(refreshed)
    }

    return started
  })

/**
 * Advances a running canary Experiment to its next step and writes an `advanced` revision.
 * Refuses non-canary, non-running, vetoed, or already-at-last-step Experiments.
 * Authorization (personDeciding + editor access) is enforced at the API route boundary.
 */
export const advanceExperiment = (
  db: KitmanDbValue,
  owner: ExperimentOwner,
  id: string,
  input: { readonly userId: string; readonly now?: Date }
): Effect.Effect<Experiment, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    return yield* db.transaction(tx =>
      Effect.gen(function* () {
        yield* lockExperimentOwner(tx, owner)

        const [current] = yield* tx
          .select()
          .from(experiments)
          .where(and(ownerWhere(owner), eq(experiments.id, id), isNull(experiments.deletedAt)))
          .limit(1)
          .for('update')

        if (current === undefined) return yield* new ApplicationNotFoundError(`Experiment "${id}" not found`)

        if (current.design !== 'canary')
          return yield* new ApplicationError(
            'experiment_invalid_transition',
            `Cannot advance Experiment "${current.name}" because its design is "${current.design}"; only canary Experiments can be advanced.`
          )

        if (current.status !== 'running')
          return yield* new ApplicationError(
            'experiment_invalid_transition',
            `Cannot advance Experiment "${current.name}" because it is ${current.status}; only running canary Experiments can be advanced.`
          )

        if (current.vetoJson !== null)
          return yield* new ApplicationError(
            'experiment_invalid_transition',
            `Cannot advance Experiment "${current.name}" because it has been vetoed by guardrail "${current.vetoJson.signal}".`
          )

        const steps = current.stepsJson

        if (steps === null || steps.length === 0)
          return yield* new ApplicationError(
            'experiment_invalid',
            `Canary Experiment "${current.name}" has no configured steps.`
          )

        const currentIndex = current.currentStepIndex ?? 0

        if (currentIndex >= steps.length - 1)
          return yield* new ApplicationError(
            'experiment_invalid_transition',
            `Cannot advance Experiment "${current.name}": already at the last step (${steps[currentIndex]}%, step ${currentIndex + 1} of ${steps.length}).`
          )

        const nextStepIndex = currentIndex + 1
        const revision = current.revision + 1

        const [row] = yield* tx
          .update(experiments)
          .set({
            currentStepIndex: nextStepIndex,
            revision,
            updatedAt: now
          })
          .where(eq(experiments.id, current.id))
          .returning()

        if (row === undefined) return yield* new ApplicationError('internal', 'Failed to advance Experiment')

        yield* writeRevision(tx, row, 'advanced', input.userId, now)

        return toExperiment(row)
      })
    )
  })

/** Stops a running Experiment and writes a `stopped` revision. */
export const stopExperiment = (
  db: KitmanDbValue,
  owner: ExperimentOwner,
  id: string,
  input: { readonly userId: string; readonly now?: Date }
): Effect.Effect<Experiment, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    return yield* db.transaction(tx =>
      Effect.gen(function* () {
        yield* lockExperimentOwner(tx, owner)

        const [current] = yield* tx
          .select()
          .from(experiments)
          .where(and(ownerWhere(owner), eq(experiments.id, id), isNull(experiments.deletedAt)))
          .limit(1)
          .for('update')

        if (current === undefined) return yield* new ApplicationNotFoundError(`Experiment "${id}" not found`)

        if (current.status !== 'running')
          return yield* new ApplicationError(
            'experiment_invalid_transition',
            `Cannot stop Experiment "${current.name}" because it is ${current.status}; only running Experiments can be stopped.`
          )

        const revision = current.revision + 1

        const [row] = yield* tx
          .update(experiments)
          .set({
            status: 'stopped',
            revision,
            stoppedAt: now,
            updatedAt: now
          })
          .where(eq(experiments.id, current.id))
          .returning()

        if (row === undefined) return yield* new ApplicationError('internal', 'Failed to stop Experiment')

        yield* writeRevision(tx, row, 'stopped', input.userId, now)
        yield* cancelExperimentSideAttemptsIn(tx, owner, row.id, `Experiment "${current.name}" stopped`, now)
        yield* markIncompletePairElementsOnStopIn(tx, owner, row.id, now)

        return toExperiment(row)
      })
    )
  })

/**
 * Returns the sticky arm assignment for `(experimentId, unitKey)`, creating and storing it
 * with the arm's pinned Profile revisions on first assignment. Safe under concurrent calls.
 */
export const assignExperimentArm = (
  db: KitmanDbValue,
  input: {
    readonly experimentId: string
    readonly unitKey: string
    readonly preferredArm?: string | undefined
    readonly now?: Date
  }
): Effect.Effect<ExperimentAssignment, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    return yield* db.transaction(tx => assignExperimentArmIn(tx, { ...input, now }))
  })

const neighbourExamplesOfArm = (arm: ExperimentArm): ExperimentNeighbourExamples =>
  isClassifierArmSet(arm.set) && arm.set.neighbourExamples !== undefined ? arm.set.neighbourExamples : 'on'

export interface ClassifierExperimentArmResolution {
  readonly experimentId: string
  readonly design: ExperimentDesign
  readonly role: ExperimentArmRole
  readonly arm: string
  readonly neighbourExamples: ExperimentNeighbourExamples
  readonly unit: ExperimentUnit
  readonly unitKey: string
  readonly pinnedProfiles: readonly ExperimentPinnedProfile[]
}

/** Converts a resolved Classifier Experiment arm into Choice Record provenance. */
export const toClassifierChoiceRecordArm = (resolution: ClassifierExperimentArmResolution): ChoiceRecordArm => {
  const pinnedProfiles = resolution.pinnedProfiles.map(profile => ({
    name: profile.name,
    profileId: profile.profileId,
    revision: profile.revision,
    owner: profile.owner
  }))

  return {
    experimentId: resolution.experimentId,
    arm: resolution.arm,
    design: resolution.design,
    role: resolution.role,
    ...(pinnedProfiles.length === 0 ? undefined : { pinnedProfiles })
  }
}

/**
 * Matches a Classifier model stage against running live-arm (`split`/`canary`/`bandit`) Experiments
 * patching `neighbourExamples` (Team takes precedence over Workspace) and returns the sticky arm
 * assignment for the Experiment's unit (creating it on first sight).
 */
export const resolveClassifierNeighbourExamplesArmIn = (
  tx: Transaction,
  input: {
    readonly workspaceId: string
    readonly teamId: string | null
    readonly runId: string
    readonly taskId: string | null
    readonly stepKey?: string | undefined
    readonly target: {
      readonly agent: { readonly id: string; readonly extendsChain: readonly string[] }
      readonly role?: string | undefined
      readonly loop?: string | undefined
    }
    readonly facts?: FactSnapshot | undefined
    readonly now?: Date | undefined
  }
): Effect.Effect<ClassifierExperimentArmResolution | undefined, Error> =>
  Effect.gen(function* () {
    const ownerCondition =
      input.teamId === null
        ? isNull(experiments.teamId)
        : or(isNull(experiments.teamId), eq(experiments.teamId, input.teamId))

    const rows = yield* tx
      .select()
      .from(experiments)
      .where(
        and(
          eq(experiments.workspaceId, input.workspaceId),
          ownerCondition,
          eq(experiments.status, 'running'),
          isNull(experiments.deletedAt)
        )
      )
      .orderBy(asc(experiments.createdAt), asc(experiments.id))

    if (rows.length === 0) return undefined

    const ordered = [...rows.filter(row => row.teamId !== null), ...rows.filter(row => row.teamId === null)]

    for (const row of ordered) {
      if (row.design !== 'split' && row.design !== 'canary' && row.design !== 'bandit') continue

      if (!experimentHasNeighbourExamplesArm(row.armsJson)) continue

      if (!experimentMatches(row.matchJson, input.target)) continue

      if (row.matchJson.facts !== undefined) {
        if (input.facts === undefined || !evaluate(row.matchJson.facts, input.facts).result) continue
      }

      const unitKey = experimentUnitKey(row.unit, {
        runId: input.runId,
        taskId: input.taskId,
        stepKey: input.stepKey
      })

      const assignment = yield* assignExperimentArmIn(tx, {
        experimentId: row.id,
        unitKey,
        ...(input.now === undefined ? undefined : { now: input.now })
      })

      const chosenArm = row.armsJson.find(arm => arm.name === assignment.arm)

      if (chosenArm === undefined) continue

      return {
        experimentId: row.id,
        design: row.design,
        role: 'live_arm',
        arm: assignment.arm,
        neighbourExamples: neighbourExamplesOfArm(chosenArm),
        unit: row.unit,
        unitKey,
        pinnedProfiles: assignment.pinnedProfiles
      }
    }

    return undefined
  })

export interface LiveTrafficExperimentResolution {
  readonly experimentId: string
  readonly design: 'split' | 'canary'
  readonly baseline: string
  readonly effectiveArm: ExperimentArm
  readonly assignedArmName: string
  readonly stepIndex: number
  readonly vetoed: boolean
  readonly choiceRecordArm: ChoiceRecordArm
}

/**
 * Matches a live agent Step against running `split` or `canary` agent-rule Experiments
 * (Team takes precedence over Workspace). Assigns new units deterministically against current shares,
 * keeps assignments sticky, and redirects both new and existing challenger units to baseline with
 * `vetoed: true` once a guardrail veto has fired.
 */
export const resolveLiveTrafficExperimentIn = (
  tx: Transaction,
  input: {
    readonly workspaceId: string
    readonly teamId: string | null
    readonly runId: string
    readonly taskId: string | null
    readonly stepKey: string
    readonly personId?: string | null
    readonly target: {
      readonly agent: { readonly id: string; readonly extendsChain: readonly string[] }
      readonly role?: string | undefined
      readonly loop?: string | undefined
    }
    readonly facts: FactSnapshot
    readonly now?: Date | undefined
  }
): Effect.Effect<LiveTrafficExperimentResolution | undefined, Error> =>
  Effect.gen(function* () {
    const ownerCondition =
      input.teamId === null
        ? isNull(experiments.teamId)
        : or(isNull(experiments.teamId), eq(experiments.teamId, input.teamId))

    const rows = yield* tx
      .select()
      .from(experiments)
      .where(
        and(
          eq(experiments.workspaceId, input.workspaceId),
          ownerCondition,
          eq(experiments.status, 'running'),
          isNull(experiments.deletedAt)
        )
      )
      .orderBy(asc(experiments.createdAt), asc(experiments.id))

    if (rows.length === 0) return undefined

    const ordered = [...rows.filter(row => row.teamId !== null), ...rows.filter(row => row.teamId === null)]

    for (const row of ordered) {
      if (row.design !== 'split' && row.design !== 'canary') continue

      if (row.sharesJson === null && row.stepsJson === null) continue

      if (experimentHasSimilarModeArm(row.armsJson) || experimentHasNeighbourExamplesArm(row.armsJson)) continue

      if (!experimentMatches(row.matchJson, input.target)) continue

      if (row.matchJson.facts !== undefined && !evaluate(row.matchJson.facts, input.facts).result) continue

      const unitKeyResult = yield* Effect.try(() =>
        experimentUnitKey(row.unit, {
          runId: input.runId,
          taskId: input.taskId,
          stepKey: input.stepKey,
          personId: input.personId ?? null
        })
      ).pipe(Effect.option)

      if (Option.isNone(unitKeyResult)) continue
      const unitKey = unitKeyResult.value

      const assignment = yield* assignExperimentArmIn(tx, {
        experimentId: row.id,
        unitKey,
        ...(input.now === undefined ? undefined : { now: input.now })
      })

      const isVetoed = row.vetoJson !== null
      const redirectedFromChallenger = isVetoed && assignment.arm !== row.baseline
      const effectiveArmName = redirectedFromChallenger ? row.baseline : assignment.arm
      const effectiveArm = row.armsJson.find(arm => arm.name === effectiveArmName)

      if (effectiveArm === undefined) continue

      const stepIndex = assignment.stepIndex ?? (row.design === 'canary' ? (row.currentStepIndex ?? 0) : 0)

      const pinnedProfiles = (effectiveArm.pinnedProfiles ?? []).map(profile => ({
        name: profile.name,
        profileId: profile.profileId,
        revision: profile.revision,
        owner: profile.owner
      }))

      const choiceRecordArm: ChoiceRecordArm = {
        experimentId: row.id,
        arm: effectiveArm.name,
        design: row.design,
        role: 'live_arm',
        stepIndex,
        ...(isVetoed ? { vetoed: true as const } : undefined),
        ...(redirectedFromChallenger ? { assignedArm: assignment.arm } : undefined),
        ...(pinnedProfiles.length === 0 ? undefined : { pinnedProfiles })
      }

      return {
        experimentId: row.id,
        design: row.design,
        baseline: row.baseline,
        effectiveArm,
        assignedArmName: assignment.arm,
        stepIndex,
        vetoed: isVetoed,
        choiceRecordArm
      }
    }

    return undefined
  })

/**
 * Checks whether a previously assigned `split` or `canary` Experiment arm on a retried Step
 * has since been vetoed and, if so, returns the baseline arm to redirect to with `vetoed: true`.
 */
export const resolveVetoRedirectForRetryIn = (
  tx: Transaction,
  workspaceId: string,
  arm: ChoiceRecordArm
): Effect.Effect<
  { readonly effectiveArm: ExperimentArm; readonly choiceRecordArm: ChoiceRecordArm } | undefined,
  Error
> =>
  Effect.gen(function* () {
    if (arm.design !== 'split' && arm.design !== 'canary') return undefined

    if (arm.arm === null || arm.vetoed === true) return undefined

    const [row] = yield* tx
      .select()
      .from(experiments)
      .where(and(eq(experiments.workspaceId, workspaceId), eq(experiments.id, arm.experimentId)))
      .limit(1)

    if (row === undefined || row.vetoJson === null || arm.arm === row.baseline) return undefined

    const baselineArm = row.armsJson.find(entry => entry.name === row.baseline)

    if (baselineArm === undefined) return undefined

    const pinnedProfiles = (baselineArm.pinnedProfiles ?? []).map(profile => ({
      name: profile.name,
      profileId: profile.profileId,
      revision: profile.revision,
      owner: profile.owner
    }))

    return {
      effectiveArm: baselineArm,
      choiceRecordArm: {
        experimentId: row.id,
        arm: baselineArm.name,
        design: arm.design,
        role: 'live_arm',
        ...(arm.stepIndex === undefined ? undefined : { stepIndex: arm.stepIndex }),
        vetoed: true,
        assignedArm: arm.arm,
        ...(pinnedProfiles.length === 0 ? undefined : { pinnedProfiles })
      }
    }
  })

/**
 * Matches a live Step against running Experiments (Team takes precedence over Workspace).
 * In S3, layer 4 changes no live attempt:
 * - `replay` (and unimplemented S4/S5 designs) are skipped so lower-precedence `paired`/`shadow` Experiments can still match.
 * - `paired` returns `{ experimentId, arm: null, design: 'paired', role: 'live_not_arm' }`.
 * - `shadow` returns `{ experimentId, arm: null, design: 'shadow', role: 'baseline_live', pinnedProfiles? }`.
 */
export const matchLiveExperiment = (
  db: Reader,
  input: {
    readonly workspaceId: string
    readonly teamId: string | null
    readonly target: {
      readonly agent: { readonly id: string; readonly extendsChain: readonly string[] }
      readonly role?: string | undefined
      readonly loop?: string | undefined
    }
    readonly facts: FactSnapshot
  }
): Effect.Effect<ChoiceRecordArm | undefined, Error> =>
  Effect.gen(function* () {
    const ownerCondition =
      input.teamId === null
        ? isNull(experiments.teamId)
        : or(isNull(experiments.teamId), eq(experiments.teamId, input.teamId))

    const rows = yield* db
      .select()
      .from(experiments)
      .where(
        and(
          eq(experiments.workspaceId, input.workspaceId),
          ownerCondition,
          eq(experiments.status, 'running'),
          isNull(experiments.deletedAt)
        )
      )
      .orderBy(asc(experiments.createdAt), asc(experiments.id))

    if (rows.length === 0) return undefined

    // Team running Experiments take precedence over Workspace running Experiments.
    const ordered = [...rows.filter(row => row.teamId !== null), ...rows.filter(row => row.teamId === null)]

    for (const row of ordered) {
      if (!experimentMatches(row.matchJson, input.target)) continue

      if (row.matchJson.facts !== undefined && !evaluate(row.matchJson.facts, input.facts).result) continue

      if (row.design === 'paired')
        return {
          experimentId: row.id,
          arm: null,
          design: 'paired',
          role: 'live_not_arm'
        } satisfies ChoiceRecordArm

      if (row.design === 'shadow') {
        const baselineArm = row.armsJson.find(arm => arm.name === row.baseline)

        const pinnedProfiles = (baselineArm?.pinnedProfiles ?? []).map(profile => ({
          name: profile.name,
          profileId: profile.profileId,
          revision: profile.revision,
          owner: profile.owner
        }))

        return {
          experimentId: row.id,
          arm: null,
          design: 'shadow',
          role: 'baseline_live',
          ...(pinnedProfiles.length === 0 ? undefined : { pinnedProfiles })
        } satisfies ChoiceRecordArm
      }

      continue
    }

    return undefined
  })
