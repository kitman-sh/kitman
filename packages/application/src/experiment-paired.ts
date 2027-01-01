import {
  buildStepBriefFromLaunch,
  createId,
  extractStepBriefContextMarkdown,
  firstChoice,
  programStepContext,
  resolveWithArm,
  type AgentChoice,
  type ChoiceRecord,
  type ExperimentArm,
  type ExperimentOwner,
  type ExperimentPairSkipReason,
  type ExperimentSideAttemptCheckout,
  type ResolveWithArmStep,
  type StepBrief
} from '@kitman/core'
import { agentRoundOf } from '@kitman/core/agent-round'
import * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import { experimentPairElements, experiments, runs, stepAttempts, type ProgramStepLaunch } from '@kitman/db'
import { and, eq, isNull } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { ApplicationError } from './errors'
import {
  baseChoicesOf,
  canExperimentOwnerReadRunIn,
  extractReplayBaseInstructionsAndPrompt,
  launchContextPackIdOf,
  loadActiveRepoBindingIn,
  loadContextPackIn,
  loadRunKitContextIn,
  resolveReplayPinnedCommitSha,
  skillFileFromArchives,
  sourceMetadataSeatAndRound,
  targetOfCandidate,
  type ReplayCommitChecker
} from './experiment-replay'
import { enqueueExperimentSideAttemptIn, isExperimentSideAttempt } from './experiment-side-attempts'
import type { Transaction } from './program-run/agent-step-unit'

const seatedReviewKey = /^seated\[(.+?)\](?:#\d+)?\/review$/u

const directReviewKey = /^review:(.+)$/u

const seatFromStepKey = (stepKey: string): string | undefined =>
  seatedReviewKey.exec(stepKey)?.[1] ?? directReviewKey.exec(stepKey)?.[1]

const ownerOfRow = (row: { readonly workspaceId: string; readonly teamId: string | null }): ExperimentOwner => ({
  workspaceId: row.workspaceId,
  ...(row.teamId === null ? undefined : { teamId: row.teamId })
})

/**
 * Returns true when a live StepAttempt fell back from its first choice to another choice at claim time
 * (or already carries `unavailableReason: 'arm_unavailable'`).
 */
export const didLiveAttemptFallBack = (attempt: {
  readonly launchJson?: ProgramStepLaunch | null
  readonly choiceRecordJson?: ChoiceRecord | null
}): boolean =>
  attempt.choiceRecordJson?.arm?.unavailableReason === 'arm_unavailable' ||
  attempt.launchJson?.arm?.unavailableReason === 'arm_unavailable' ||
  (attempt.choiceRecordJson?.claim !== undefined && attempt.choiceRecordJson.claim.chosenIndex > 0) ||
  (attempt.launchJson?.launchedChoice !== undefined && attempt.launchJson.launchedChoice > 0) ||
  attempt.launchJson?.firstPassedOver !== undefined

/** Resolves Review seat and round metadata from `executionJson`, `stepKey`, `launchJson.loopRound`, and `deferredName`. */
export const liveReviewSeatAndRound = (
  attempt: Pick<typeof stepAttempts.$inferSelect, 'stepKey' | 'deferredName' | 'executionJson' | 'launchJson'>
) => {
  const fromMetadata = sourceMetadataSeatAndRound(attempt.executionJson)
  const seat = fromMetadata.seat ?? seatFromStepKey(attempt.stepKey)

  const round =
    fromMetadata.round ??
    attempt.launchJson?.loopRound ??
    (attempt.deferredName === null ? undefined : agentRoundOf(attempt.deferredName)?.round)

  return {
    ...(seat === undefined ? undefined : { seat }),
    ...(round === undefined ? undefined : { round })
  }
}

export interface EnqueueLiveExperimentSideAttemptsInput {
  readonly stepAttemptId: string
  /** Optional forge commit-reachability check for the live claim's pinned commit SHA. */
  readonly isCommitReachable?: ReplayCommitChecker | undefined
  readonly now?: Date | undefined
}

export type EnqueueLiveExperimentSideAttemptsResult =
  | { readonly status: 'not_applicable' }
  | { readonly status: 'already_processed'; readonly pairElementId: string }
  | {
      readonly status: 'skipped'
      readonly experimentId: string
      readonly pairElementId: string
      readonly reason: ExperimentPairSkipReason
    }
  | {
      readonly status: 'arm_unavailable'
      readonly experimentId: string
      readonly pairElementId: string
    }
  | {
      readonly status: 'queued'
      readonly experimentId: string
      readonly pairElementId: string
      readonly design: 'paired' | 'shadow'
      readonly liveArmUnavailable: boolean
      readonly createdSideAttemptIds: readonly string[]
    }

const insertPairElementOnceIn = (
  tx: Transaction,
  values: typeof experimentPairElements.$inferInsert
): Effect.Effect<boolean, Error> =>
  Effect.map(
    tx
      .insert(experimentPairElements)
      .values(values)
      .onConflictDoNothing({
        target: [experimentPairElements.experimentId, experimentPairElements.pairElementId]
      })
      .returning({ id: experimentPairElements.id }),
    rows => rows.length > 0
  )

/**
 * Handles queueing side attempts for a claimed live StepAttempt matched by a running `paired` or `shadow` Experiment.
 *
 * Lock order: acquires `experiments FOR NO KEY UPDATE` FIRST, before reading `step_attempts` / `runs` and inserting
 * into `experiment_pair_elements` -> `step_attempts` -> `work_units` -> `experiment_side_attempts`.
 * Callers MUST NOT hold row locks on `step_attempts` or `work_units` when invoking this function.
 *
 * Strict idempotency: `experiment_pair_elements` has `UNIQUE (experiment_id, pair_element_id)` inserted first via
 * `ON CONFLICT DO NOTHING`, so repeated calls after crash/resume never queue duplicate side attempts.
 */
export const enqueueLiveExperimentSideAttemptsIn = (
  tx: Transaction,
  input: EnqueueLiveExperimentSideAttemptsInput
): Effect.Effect<EnqueueLiveExperimentSideAttemptsResult, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    // Unlocked pre-read to locate the owning Experiment id so we can lock `experiments` FIRST.
    const [peek] = yield* tx
      .select({
        id: stepAttempts.id,
        workspaceId: stepAttempts.workspaceId,
        deferredName: stepAttempts.deferredName,
        launchJson: stepAttempts.launchJson
      })
      .from(stepAttempts)
      .where(eq(stepAttempts.id, input.stepAttemptId))
      .limit(1)

    if (peek === undefined || isExperimentSideAttempt(peek)) return { status: 'not_applicable' as const }

    const armRef = peek.launchJson?.arm

    if (armRef === undefined || (armRef.design !== 'paired' && armRef.design !== 'shadow'))
      return { status: 'not_applicable' as const }

    const design = armRef.design

    // 1. Canonical lock order: lock `experiments` FIRST.
    const [experiment] = yield* tx
      .select()
      .from(experiments)
      .where(
        and(
          eq(experiments.id, armRef.experimentId),
          eq(experiments.workspaceId, peek.workspaceId),
          isNull(experiments.deletedAt)
        )
      )
      .limit(1)
      .for('no key update')

    if (experiment === undefined || experiment.status !== 'running' || experiment.design !== design)
      return { status: 'not_applicable' as const }

    const owner = ownerOfRow(experiment)

    const [attempt] = yield* tx.select().from(stepAttempts).where(eq(stepAttempts.id, input.stepAttemptId)).limit(1)

    if (attempt === undefined || isExperimentSideAttempt(attempt)) return { status: 'not_applicable' as const }

    const [run] = yield* tx
      .select()
      .from(runs)
      .where(and(eq(runs.id, attempt.runId), eq(runs.workspaceId, experiment.workspaceId)))
      .limit(1)

    if (run === undefined) return { status: 'not_applicable' as const }

    const pairElementId = attempt.id
    const liveArmUnavailable = didLiveAttemptFallBack(attempt)
    const liveHasOutput = attempt.submittedOutputJson !== null

    // Shadow: baseline arm is the live attempt; queue only challengers.
    // Paired: live attempt is `live_not_arm`; queue every arm including baseline.
    const armsToQueue: readonly ExperimentArm[] =
      design === 'shadow' ? experiment.armsJson.filter(arm => arm.name !== experiment.baseline) : experiment.armsJson

    const expectedArms = armsToQueue.map(arm => arm.name)
    const pinnedCommitSha = resolveReplayPinnedCommitSha(attempt, run)

    // Record `arm_unavailable` when a shadow live attempt fell back; exclude from quality pairs without queueing challengers.
    if (design === 'shadow' && liveArmUnavailable) {
      const inserted = yield* insertPairElementOnceIn(tx, {
        id: createId(),
        experimentId: experiment.id,
        workspaceId: experiment.workspaceId,
        teamId: experiment.teamId,
        runId: run.id,
        liveStepAttemptId: attempt.id,
        pairElementId,
        design,
        pinnedCommitSha: pinnedCommitSha ?? null,
        status: 'arm_unavailable',
        skipReason: 'arm_unavailable',
        liveArmUnavailable: true,
        liveHasOutput,
        expectedArmsJson: expectedArms,
        createdAt: now,
        updatedAt: now,
        completedAt: now
      })

      return inserted
        ? { status: 'arm_unavailable' as const, experimentId: experiment.id, pairElementId }
        : { status: 'already_processed' as const, pairElementId }
    }

    const recordSkipped = (reason: ExperimentPairSkipReason) =>
      Effect.map(
        insertPairElementOnceIn(tx, {
          id: createId(),
          experimentId: experiment.id,
          workspaceId: experiment.workspaceId,
          teamId: experiment.teamId,
          runId: run.id,
          liveStepAttemptId: attempt.id,
          pairElementId,
          design,
          pinnedCommitSha: pinnedCommitSha ?? null,
          status: 'skipped',
          skipReason: reason,
          liveArmUnavailable,
          liveHasOutput,
          expectedArmsJson: expectedArms,
          createdAt: now,
          updatedAt: now,
          completedAt: now
        }),
        inserted =>
          inserted
            ? { status: 'skipped' as const, experimentId: experiment.id, pairElementId, reason }
            : { status: 'already_processed' as const, pairElementId }
      )

    if (!(yield* canExperimentOwnerReadRunIn(tx, owner, run.id))) return yield* recordSkipped('not_readable')

    const launch = attempt.launchJson

    if (launch === null || launch.prompt.trim().length === 0 || !RuntimeType.isJsonObject(launch.outputSchema))
      return yield* recordSkipped('no_launch')

    if (pinnedCommitSha === undefined) return yield* recordSkipped('no_pinned_head')

    const target = targetOfCandidate(attempt, run)

    if (target.agent.id.length === 0) return yield* recordSkipped('no_launch')

    const kitCheck = yield* loadRunKitContextIn(tx, run, target.agent.id)

    if (!kitCheck.ok) return yield* recordSkipped(kitCheck.reason)

    const effectiveRepoBindingId = attempt.repoBindingId ?? run.repoBindingId
    const repoBinding = yield* loadActiveRepoBindingIn(tx, run.workspaceId, effectiveRepoBindingId)

    if (repoBinding === undefined) return yield* recordSkipped('repo_gone')

    if (input.isCommitReachable !== undefined) {
      const reachable = yield* input.isCommitReachable({ repoBinding, commitSha: pinnedCommitSha })

      if (!reachable) return yield* recordSkipped('commit_gone')
    }

    const contextPackId = launchContextPackIdOf(attempt)

    let briefPack = attempt.briefJson?.contextPack

    if (briefPack === undefined && contextPackId !== undefined) {
      const packRow = yield* loadContextPackIn(tx, run.workspaceId, contextPackId)

      if (packRow === undefined) return yield* recordSkipped('no_launch')

      briefPack = {
        contextPackId: packRow.id,
        mode: packRow.mode,
        contentMarkdown: packRow.contentMarkdown
      }
    }

    // Re-read `submittedOutputJson` under `step_attempts FOR SHARE` right before inserting `experiment_pair_elements`
    // (preserving lock order `experiments -> step_attempts -> work_units -> runs -> experiment_side_attempts -> experiment_pair_elements`)
    // so a concurrent `settleAgentStep` cannot commit between our read and insert leaving `liveHasOutput = false`.
    const currentLiveHasOutput = liveHasOutput
      ? true
      : yield* Effect.map(
          tx
            .select({ submittedOutputJson: stepAttempts.submittedOutputJson })
            .from(stepAttempts)
            .where(eq(stepAttempts.id, attempt.id))
            .limit(1)
            .for('share'),
          ([row]) => (row === undefined ? false : row.submittedOutputJson !== null)
        )

    // Insert pair element first as atomic idempotency gate.
    const inserted = yield* insertPairElementOnceIn(tx, {
      id: createId(),
      experimentId: experiment.id,
      workspaceId: experiment.workspaceId,
      teamId: experiment.teamId,
      runId: run.id,
      liveStepAttemptId: attempt.id,
      pairElementId,
      design,
      pinnedCommitSha,
      status: 'open',
      skipReason: liveArmUnavailable ? 'arm_unavailable' : null,
      liveArmUnavailable,
      liveHasOutput: currentLiveHasOutput,
      expectedArmsJson: expectedArms,
      createdAt: now,
      updatedAt: now,
      completedAt: null
    })

    if (!inserted) return { status: 'already_processed' as const, pairElementId }

    const { seat, round } = liveReviewSeatAndRound(attempt)
    const checkout: ExperimentSideAttemptCheckout = attempt.checkout === 'write' ? 'write' : 'read'
    const { candidates: ruleCandidates, fallbackChoices } = baseChoicesOf(attempt, launch)

    const contextMarkdown =
      briefPack !== undefined
        ? programStepContext({
            taskContext: briefPack.contentMarkdown,
            runArtifacts: [],
            earlierArtifacts: [],
            handoff: []
          })
        : attempt.briefJson === null
          ? undefined
          : extractStepBriefContextMarkdown(attempt.briefJson.prompt)

    const { baseInstructions, rawPrompt } = extractReplayBaseInstructionsAndPrompt(
      launch,
      kitCheck.context.agentInstructions
    )

    const step: ResolveWithArmStep = {
      agent: target.agent,
      ...(target.role === undefined ? undefined : { role: target.role }),
      loop: target.loop,
      ...(ruleCandidates.length === 0 ? undefined : { candidates: ruleCandidates }),
      ...(launch.effort === undefined ? undefined : { effort: launch.effort }),
      ...(launch.skills === undefined ? undefined : { skills: launch.skills }),
      ...(baseInstructions === undefined ? undefined : { instructions: baseInstructions }),
      ...(kitCheck.context.installedSkills.size === 0
        ? undefined
        : { providedSkills: kitCheck.context.installedSkills })
    }

    const runSkillFile =
      launch.skill === undefined ? undefined : skillFileFromArchives(kitCheck.context.archives, launch.skill)

    const createdSideAttemptIds: string[] = []

    for (const arm of armsToQueue) {
      const resolved = resolveWithArm(step, { id: experiment.id }, arm)

      const armChoices: readonly AgentChoice[] =
        resolved.candidates !== undefined && resolved.candidates.length > 0
          ? resolved.candidates.map(candidate => candidate.choice)
          : fallbackChoices

      const chosen = firstChoice(armChoices)

      if (chosen.harness === undefined)
        return yield* new ApplicationError(
          'experiment_invalid',
          `Arm "${arm.name}" produced no launchable model choices for Experiment "${experiment.name}".`
        )

      const effectiveEffort = resolved.effort ?? chosen.effort

      const rebuiltPrompt = resolved.instructions === undefined ? rawPrompt : `${resolved.instructions}\n\n${rawPrompt}`

      const provisionalBrief: StepBrief = buildStepBriefFromLaunch({
        stepAttemptId: 'pending',
        launch: {
          harness: chosen.harness,
          ...(chosen.model === undefined ? undefined : { model: chosen.model }),
          ...(effectiveEffort === undefined ? undefined : { effort: effectiveEffort }),
          prompt: rebuiltPrompt,
          outputSchema: launch.outputSchema,
          ...(launch.toolless === true ? { toolless: true } : undefined),
          ...(launch.untrustedEvidence === undefined ? undefined : { untrustedEvidence: launch.untrustedEvidence }),
          ...(launch.tools === undefined ? undefined : { tools: launch.tools }),
          ...(resolved.skills === undefined ? undefined : { skills: resolved.skills }),
          ...(launch.skill === undefined ? undefined : { skill: launch.skill })
        },
        ...(kitCheck.context.kits === undefined ? undefined : { kits: kitCheck.context.kits }),
        installedSkills: kitCheck.context.installedSkills,
        ...(runSkillFile === undefined ? undefined : { runSkillFile }),
        ...(contextMarkdown === undefined ? undefined : { contextMarkdown }),
        ...(briefPack === undefined ? undefined : { contextPack: briefPack })
      })

      const enqueued = yield* enqueueExperimentSideAttemptIn(tx, {
        owner,
        experimentId: experiment.id,
        runId: run.id,
        arm: arm.name,
        pairElementId,
        pinnedCommitSha,
        checkout,
        role: launch.role,
        ...(seat === undefined ? undefined : { seat }),
        ...(round === undefined ? undefined : { round }),
        prompt: rebuiltPrompt,
        ...(briefPack === undefined ? undefined : { contextPackId: briefPack.contextPackId }),
        ...(launch.skill === undefined ? undefined : { skill: launch.skill }),
        brief: provisionalBrief,
        outputSchema: launch.outputSchema,
        step,
        resolvedArm: { resolved, choices: armChoices },
        fallbackChoices,
        repoBindingId: repoBinding.id,
        ...(launch.tools === undefined ? undefined : { tools: launch.tools }),
        ...(launch.toolless === true ? { toolless: true } : undefined),
        ...(launch.resourceClass === undefined ? undefined : { resourceClass: launch.resourceClass }),
        ...(launch.timeoutMillis === undefined ? undefined : { timeoutMillis: launch.timeoutMillis }),
        now
      })

      createdSideAttemptIds.push(enqueued.sideAttempt.id)
    }

    return {
      status: 'queued' as const,
      experimentId: experiment.id,
      pairElementId,
      design,
      liveArmUnavailable,
      createdSideAttemptIds
    }
  })

/** Handles queueing paired/shadow side attempts in its own transaction (lock order safe). */
export const enqueueLiveExperimentSideAttempts = (
  db: KitmanDbValue,
  input: EnqueueLiveExperimentSideAttemptsInput
): Effect.Effect<EnqueueLiveExperimentSideAttemptsResult, Error> =>
  db.transaction(tx => enqueueLiveExperimentSideAttemptsIn(tx, input))
