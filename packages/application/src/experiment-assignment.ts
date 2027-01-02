import {
  createId,
  experimentCurrentShares,
  experimentMatches,
  isClassifierArmSet,
  isSimilarArmSet,
  type ExperimentArm,
  type ExperimentArmRole,
  type ExperimentAssignment,
  type ExperimentDesign,
  type ExperimentOwner,
  type ExperimentShares,
  type ExperimentUnit,
  type SimilarCallSite,
  type SimilarMode
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { currentDate } from '@kitman/core/time'
import { experimentAssignments, experiments } from '@kitman/db'
import { and, asc, eq, isNull, or } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-run/agent-step-unit'

const ownerOfRow = (row: { readonly workspaceId: string; readonly teamId: string | null }): ExperimentOwner => ({
  workspaceId: row.workspaceId,
  ...(row.teamId === null ? undefined : { teamId: row.teamId })
})

const toExperimentAssignment = (row: typeof experimentAssignments.$inferSelect): ExperimentAssignment => ({
  id: row.id,
  experimentId: row.experimentId,
  owner: ownerOfRow(row),
  unit: row.unit,
  unitKey: row.unitKey,
  arm: row.arm,
  ...(row.stepIndex === null ? undefined : { stepIndex: row.stepIndex }),
  ...(row.vetoedAt === null ? undefined : { vetoedAt: row.vetoedAt.toISOString() }),
  pinnedProfiles: row.pinnedProfilesJson,
  assignedAt: row.assignedAt.toISOString()
})

/** Computes the sticky unit key for an Experiment unit (`step`, `run`, `task`, or `person`). */
export const experimentUnitKey = (
  unit: ExperimentUnit,
  context: {
    readonly stepKey?: string | undefined
    readonly runId?: string | undefined
    readonly taskId?: string | null
    readonly personId?: string | null
  }
): string => {
  switch (unit) {
    case 'person':
      if (context.personId !== undefined && context.personId !== null && context.personId.length > 0)
        return `person:${context.personId}`
      throw new Error('Cannot compute person unit key without personId')
    case 'task':
      if (context.taskId !== undefined && context.taskId !== null && context.taskId.length > 0)
        return `task:${context.taskId}`

      if (context.runId !== undefined && context.runId.length > 0) return `run:${context.runId}`
      throw new Error('Cannot compute task unit key without taskId or runId')
    case 'run':
      if (context.runId !== undefined && context.runId.length > 0) return `run:${context.runId}`
      throw new Error('Cannot compute run unit key without runId')
    case 'step':
      if (context.runId !== undefined && context.stepKey !== undefined)
        return `step:${context.runId}:${context.stepKey}`

      if (context.stepKey !== undefined && context.stepKey.length > 0) return `step:${context.stepKey}`
      throw new Error('Cannot compute step unit key without stepKey')
  }
}

/**
 * Deterministic hash bucket in `[0, 99]` for `(experimentId, unitKey)`.
 * Used to assign new units against a split or canary Experiment's current shares.
 */
export const experimentShareBucket = (experimentId: string, unitKey: string): number => {
  const hex = digestSha256(`${experimentId}:${unitKey}`, 'hex')

  return Number.parseInt(hex.slice(0, 8), 16) % 100
}

const pickArmForShares = (
  experimentId: string,
  unitKey: string,
  arms: readonly ExperimentArm[],
  shares: ExperimentShares
): ExperimentArm => {
  const bucket = experimentShareBucket(experimentId, unitKey)
  let cumulative = 0

  for (const arm of arms) {
    cumulative += shares[arm.name] ?? 0

    if (bucket < cumulative) return arm
  }

  const last = arms[arms.length - 1]

  if (last === undefined) throw new Error('Experiment has no arms')

  return last
}

const pickArmForUnit = (
  experimentId: string,
  unitKey: string,
  arms: readonly ExperimentArm[],
  shares?: ExperimentShares
): ExperimentArm => {
  if (shares !== undefined) return pickArmForShares(experimentId, unitKey, arms, shares)

  const hex = digestSha256(`${experimentId}:${unitKey}`, 'hex')
  const index = Number.parseInt(hex.slice(0, 8), 16) % arms.length
  const picked = arms[index] ?? arms[0]

  if (picked === undefined) throw new Error('Experiment has no arms')

  return picked
}

/**
 * Returns the sticky arm assignment for `(experimentId, unitKey)` inside an existing transaction,
 * creating and storing it with the arm's pinned Profile revisions on first assignment.
 * Takes no `FOR UPDATE` locks on `experiments` to preserve KIT-837 lock ordering.
 */
export const assignExperimentArmIn = (
  tx: Transaction,
  input: {
    readonly experimentId: string
    readonly unitKey: string
    readonly preferredArm?: string | undefined
    readonly now?: Date
  }
): Effect.Effect<ExperimentAssignment, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    const [existing] = yield* tx
      .select()
      .from(experimentAssignments)
      .where(
        and(
          eq(experimentAssignments.experimentId, input.experimentId),
          eq(experimentAssignments.unitKey, input.unitKey)
        )
      )
      .limit(1)

    if (existing !== undefined) return toExperimentAssignment(existing)

    const [exp] = yield* tx
      .select()
      .from(experiments)
      .where(and(eq(experiments.id, input.experimentId), isNull(experiments.deletedAt)))
      .limit(1)

    if (exp === undefined) return yield* new ApplicationNotFoundError(`Experiment "${input.experimentId}" not found`)

    const shares = experimentCurrentShares({
      design: exp.design,
      arms: exp.armsJson,
      baseline: exp.baseline,
      shares: exp.sharesJson ?? undefined,
      steps: exp.stepsJson ?? undefined,
      currentStepIndex: exp.currentStepIndex ?? undefined
    })

    let stepIndex: number | null = null

    if (exp.design === 'canary') stepIndex = exp.currentStepIndex ?? 0
    else if (exp.design === 'split') stepIndex = 0

    const isVetoed = exp.vetoJson !== null

    const chosen = isVetoed
      ? exp.armsJson.find(arm => arm.name === exp.baseline)
      : input.preferredArm === undefined
        ? pickArmForUnit(exp.id, input.unitKey, exp.armsJson, shares)
        : exp.armsJson.find(arm => arm.name === input.preferredArm)

    if (chosen === undefined)
      return yield* new ApplicationError(
        'experiment_invalid',
        `Arm "${isVetoed ? exp.baseline : input.preferredArm}" does not exist on Experiment "${exp.name}".`
      )

    const pinnedProfiles = chosen.pinnedProfiles ?? []

    const [inserted] = yield* tx
      .insert(experimentAssignments)
      .values({
        id: createId(),
        experimentId: exp.id,
        workspaceId: exp.workspaceId,
        teamId: exp.teamId,
        unit: exp.unit,
        unitKey: input.unitKey,
        arm: chosen.name,
        stepIndex,
        vetoedAt: isVetoed ? now : null,
        pinnedProfilesJson: pinnedProfiles,
        assignedAt: now
      })
      .onConflictDoNothing({
        target: [experimentAssignments.experimentId, experimentAssignments.unitKey]
      })
      .returning()

    if (inserted !== undefined) return toExperimentAssignment(inserted)

    const [winner] = yield* tx
      .select()
      .from(experimentAssignments)
      .where(
        and(
          eq(experimentAssignments.experimentId, input.experimentId),
          eq(experimentAssignments.unitKey, input.unitKey)
        )
      )
      .limit(1)

    if (winner === undefined) return yield* new ApplicationError('internal', 'Failed to persist arm assignment')

    return toExperimentAssignment(winner)
  })

/** Returns true when an Experiment's arms patch `neighbourExamples` on a Classifier model stage. */
export const experimentHasNeighbourExamplesArm = (arms: readonly ExperimentArm[]): boolean =>
  arms.length > 0 && arms.every(arm => isClassifierArmSet(arm.set) && arm.set.neighbourExamples !== undefined)

/** Returns true when an Experiment's arms patch `mode` (`hybrid` | `lexical_only`) on `similar()`. */
export const experimentHasSimilarModeArm = (arms: readonly ExperimentArm[]): boolean =>
  arms.length > 0 && arms.every(arm => isSimilarArmSet(arm.set))

/**
 * Returns the sticky randomization unit defined for a `similar()` call site (KIT-895):
 * - `person` for `search`, `related`, and `create_dialog`
 * - `task` for `task_suggestions`
 * - `undefined` for `classifier` (KIT-891) and `dedupe` (no Signal).
 */
export const similarExperimentCallSiteUnit = (callSite: SimilarCallSite | undefined): 'person' | 'task' | undefined => {
  switch (callSite) {
    case 'search':
    case 'related':
    case 'create_dialog':
      return 'person'
    case 'task_suggestions':
      return 'task'
    default:
      return undefined
  }
}

export interface SimilarExperimentArmResolution {
  readonly experimentId: string
  readonly teamId: string | null
  readonly design: ExperimentDesign
  readonly role: ExperimentArmRole
  readonly arm: string
  readonly mode: SimilarMode
  readonly unit: 'person' | 'task'
  readonly unitId: string
  readonly unitKey: string
}

/**
 * Matches a person-facing `similar()` call site against running live-arm (`split`/`canary`/`bandit`)
 * Experiments patching `mode` (Team takes precedence over Workspace) and returns the sticky arm
 * assignment for the call site's unit (`person` or `task`), creating it on first sight.
 */
export const resolveSimilarModeArmIn = (
  tx: Transaction,
  input: {
    readonly workspaceId: string
    readonly teamId: string | null
    readonly callSite: SimilarCallSite
    readonly unit: 'person' | 'task'
    readonly unitId: string
    readonly now?: Date | undefined
  }
): Effect.Effect<SimilarExperimentArmResolution | undefined, Error> =>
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
          eq(experiments.unit, input.unit),
          isNull(experiments.deletedAt)
        )
      )
      .orderBy(asc(experiments.createdAt), asc(experiments.id))

    if (rows.length === 0) return undefined

    const ordered = [...rows.filter(row => row.teamId !== null), ...rows.filter(row => row.teamId === null)]
    const target = { agent: { id: 'similar', extendsChain: ['similar'] }, role: input.callSite }

    for (const row of ordered) {
      if (row.design !== 'split' && row.design !== 'canary' && row.design !== 'bandit') continue

      if (!experimentHasSimilarModeArm(row.armsJson)) continue

      if (!experimentMatches(row.matchJson, target)) continue

      const unitKey = experimentUnitKey(
        input.unit,
        input.unit === 'person' ? { personId: input.unitId } : { taskId: input.unitId }
      )

      const assignment = yield* assignExperimentArmIn(tx, {
        experimentId: row.id,
        unitKey,
        ...(input.now === undefined ? undefined : { now: input.now })
      })

      const chosenArm = row.armsJson.find(arm => arm.name === assignment.arm)

      if (chosenArm === undefined || !isSimilarArmSet(chosenArm.set)) continue

      return {
        experimentId: row.id,
        teamId: row.teamId,
        design: row.design,
        role: 'live_arm',
        arm: assignment.arm,
        mode: chosenArm.set.mode,
        unit: input.unit,
        unitId: input.unitId,
        unitKey
      }
    }

    return undefined
  })
