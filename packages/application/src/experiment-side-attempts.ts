import {
  choiceLaunch,
  createId,
  firstChoice,
  resolveWithArm,
  safeFailureSummary,
  type AgentCapability,
  type AgentChoice,
  type AgentEffort,
  type ChoiceRecordArm,
  type ExperimentSideAttempt,
  type ExperimentSideAttemptCheckout,
  type ExperimentSideAttemptGrant,
  type ResolveWithArmResult,
  type ResolveWithArmStep,
  type StepBrief
} from '@kitman/core'
import type { ResourceClass } from '@kitman/core/resource-class'
import type { JsonValue } from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import {
  experiments,
  experimentSideAttempts,
  questions,
  runs,
  stepAttempts,
  workUnits,
  type ProgramStepLaunch
} from '@kitman/db'
import { experimentStepPrefix } from '@kitman/db/runs-below'
import { readableRun, TeamReader } from '@kitman/db/team-reader'
import { and, asc, eq, inArray, isNull, like, sql } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { pairSideAttemptWithReferenceIn } from './experiment-finding-pairings'
import { refreshPairElementOnSideOutputIn } from './experiment-pair-elements'
import { insertAgentStepUnit, type Transaction } from './program-run/agent-step-unit'
import { buildChoiceRecord, createAgentStepAttempt, freshChoiceRecord } from './program-run/choice-record'
import { failPendingSteers } from './steering'

type Reader = KitmanDbValue | Transaction

export { experimentStepPrefix }

export const experimentSideAttemptYieldedReason = 'It gave its Runner slot to waiting live work'

/** Returns true when `attempt` is an isolated Experiment side attempt (`experiment/` prefix). */
export const isExperimentSideAttempt = (attempt: { readonly deferredName: string | null }): boolean =>
  attempt.deferredName?.startsWith(experimentStepPrefix) === true

/** Builds the strict read-only grant descriptor carried by an isolated Experiment side attempt. */
export const experimentSideGrantFor = (side: {
  readonly experimentId: string
  readonly arm: string
  readonly pairElementId: string
  readonly pinnedCommitSha: string
  readonly checkout: ExperimentSideAttemptCheckout
  readonly attemptNumber: number
}): ExperimentSideAttemptGrant => ({
  experimentId: side.experimentId,
  arm: side.arm,
  pairElementId: side.pairElementId,
  pinnedCommitSha: side.pinnedCommitSha,
  checkout: side.checkout,
  attemptNumber: side.attemptNumber,
  kitmanGrant: 'read_only_output',
  allowPush: false,
  allowChangeRequest: false,
  discardWriteCheckout: side.checkout === 'write'
})

const ownerOfRow = (row: { readonly workspaceId: string; readonly teamId: string | null }) => ({
  workspaceId: row.workspaceId,
  ...(row.teamId === null ? undefined : { teamId: row.teamId })
})

const ownerWhere = (
  table: { readonly workspaceId: AnyPgColumn; readonly teamId: AnyPgColumn },
  owner: { readonly workspaceId: string; readonly teamId?: string | undefined }
) =>
  and(
    eq(table.workspaceId, owner.workspaceId),
    owner.teamId === undefined ? isNull(table.teamId) : eq(table.teamId, owner.teamId)
  )

const toExperimentSideAttempt = (row: typeof experimentSideAttempts.$inferSelect): ExperimentSideAttempt => ({
  id: row.id,
  experimentId: row.experimentId,
  owner: ownerOfRow(row),
  runId: row.runId,
  stepAttemptId: row.stepAttemptId,
  arm: row.arm,
  pairElementId: row.pairElementId,
  pinnedCommitSha: row.pinnedCommitSha,
  checkout: row.checkout,
  status: row.status,
  attemptNumber: row.attemptNumber,
  ...(row.yieldedFromAttemptId === null ? undefined : { yieldedFromAttemptId: row.yieldedFromAttemptId }),
  ...(row.failureSummary === null ? undefined : { failureSummary: row.failureSummary }),
  ...(row.outputJson === null ? undefined : { output: row.outputJson }),
  ...(row.tokensReported === null ? undefined : { tokensReported: row.tokensReported }),
  ...(row.inputTokens === null ? undefined : { inputTokens: row.inputTokens }),
  ...(row.outputTokens === null ? undefined : { outputTokens: row.outputTokens }),
  ...(row.cachedTokens === null ? undefined : { cachedTokens: row.cachedTokens }),
  overhead: row.overhead,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  ...(row.completedAt === null ? undefined : { completedAt: row.completedAt.toISOString() })
})

export interface EnqueueExperimentSideAttemptInput {
  readonly owner: { readonly workspaceId: string; readonly teamId?: string | undefined }
  readonly experimentId: string
  readonly runId: string
  readonly arm: string
  readonly pairElementId: string
  readonly pinnedCommitSha: string
  readonly checkout: ExperimentSideAttemptCheckout
  readonly role: string
  readonly seat?: string | undefined
  readonly round?: number | undefined
  readonly prompt: string
  readonly contextPackId?: string | undefined
  readonly skill?: string | undefined
  readonly brief?: StepBrief | undefined
  readonly outputSchema: JsonValue
  readonly step: ResolveWithArmStep
  readonly resolvedArm?: {
    readonly resolved: ResolveWithArmResult
    readonly choices: readonly AgentChoice[]
  }
  readonly fallbackChoices?: readonly AgentChoice[] | undefined
  readonly repoBindingId?: string | null | undefined
  readonly tools?: readonly AgentCapability[] | undefined
  readonly toolless?: boolean | undefined
  readonly resourceClass?: ResourceClass | undefined
  readonly timeoutMillis?: number | undefined
  readonly now?: Date | undefined
}

const buildSideLaunch = (input: {
  readonly experimentId: string
  readonly arm: string
  readonly pairElementId: string
  readonly pinnedCommitSha: string
  readonly checkout: ExperimentSideAttemptCheckout
  readonly attemptNumber: number
  readonly role: string
  readonly agentId: string
  readonly prompt: string
  readonly contextPackId?: string | undefined
  readonly skill?: string | undefined
  readonly outputSchema: JsonValue
  readonly choices: readonly AgentChoice[]
  readonly effort?: AgentEffort | undefined
  readonly skills?: readonly string[] | undefined
  readonly instructions?: string | undefined
  readonly tools?: readonly AgentCapability[] | undefined
  readonly toolless?: boolean | undefined
  readonly resourceClass?: ResourceClass | undefined
  readonly timeoutMillis?: number | undefined
}): ProgramStepLaunch => ({
  role: input.role,
  agentId: input.agentId,
  questions: 'refuse',
  steers: 'leave',
  resourceClass: input.resourceClass ?? 'io',
  ...choiceLaunch(firstChoice(input.choices)),
  choices: input.choices,
  ...(input.effort === undefined ? undefined : { effort: input.effort }),
  ...(input.skills === undefined ? undefined : { skills: input.skills }),
  ...(input.instructions === undefined ? undefined : { instructions: input.instructions }),
  ...(input.tools === undefined ? undefined : { tools: input.tools }),
  ...(input.toolless === true ? { toolless: true as const } : undefined),
  ...(input.timeoutMillis === undefined ? undefined : { timeoutMillis: input.timeoutMillis }),
  prompt: input.prompt,
  ...(input.contextPackId === undefined ? undefined : { contextPackId: input.contextPackId }),
  ...(input.skill === undefined ? undefined : { skill: input.skill }),
  outputSchema: input.outputSchema,
  experimentSide: {
    experimentId: input.experimentId,
    arm: input.arm,
    pairElementId: input.pairElementId,
    pinnedCommitSha: input.pinnedCommitSha,
    checkout: input.checkout,
    attemptNumber: input.attemptNumber
  }
})

/** Strips per-claim/execution fields when re-queueing a yielded side attempt. */
const requeuedLaunch = (launch: ProgramStepLaunch, nextAttemptNumber: number): ProgramStepLaunch => {
  const {
    harnessRan: _harnessRan,
    ranIn: _ranIn,
    wayIn: _wayIn,
    ranModel: _ranModel,
    earlierLeases: _earlierLeases,
    launchedChoice: _launchedChoice,
    firstPassedOver: _firstPassedOver,
    skipped: _skipped,
    offDefault: _offDefault,
    effortIgnored: _effortIgnored,
    changedPaths: _changedPaths,
    ...rest
  } = launch

  const choices = rest.choices ?? []

  return {
    ...rest,
    ...(choices.length === 0 ? undefined : choiceLaunch(firstChoice(choices))),
    ...(rest.experimentSide === undefined
      ? undefined
      : {
          experimentSide: {
            ...rest.experimentSide,
            attemptNumber: nextAttemptNumber
          }
        })
  }
}

/**
 * Queues an isolated Experiment side attempt inside `tx`.
 * Builds the Step's effective candidates/skills/instructions/effort with `resolveWithArm`,
 * pins `pinnedCommitSha`, sets `checkout` to `read` or `write`, and leaves the Run's branch untouched.
 */
export const enqueueExperimentSideAttemptIn = (
  tx: Transaction,
  input: EnqueueExperimentSideAttemptInput
): Effect.Effect<{ readonly sideAttempt: ExperimentSideAttempt; readonly stepAttemptId: string }, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    const [experiment] = yield* tx
      .select()
      .from(experiments)
      .where(
        and(ownerWhere(experiments, input.owner), eq(experiments.id, input.experimentId), isNull(experiments.deletedAt))
      )
      .limit(1)
      .for('no key update')

    if (experiment === undefined)
      return yield* new ApplicationNotFoundError(`Experiment "${input.experimentId}" not found`)

    if (experiment.status !== 'running')
      return yield* new ApplicationError(
        'experiment_invalid_transition',
        `Cannot queue side attempt for Experiment "${experiment.name}" because it is ${experiment.status}; only running Experiments accept side attempts.`
      )

    const arm = experiment.armsJson.find(candidate => candidate.name === input.arm)

    if (arm === undefined)
      return yield* new ApplicationError(
        'experiment_invalid',
        `Arm "${input.arm}" does not exist on Experiment "${experiment.name}".`
      )

    const [run] = yield* tx
      .select({
        id: runs.id,
        workspaceId: runs.workspaceId,
        teamId: runs.teamId,
        taskId: runs.taskId,
        repoBindingId: runs.repoBindingId
      })
      .from(runs)
      .where(and(eq(runs.id, input.runId), eq(runs.workspaceId, input.owner.workspaceId)))
      .limit(1)

    if (run === undefined) return yield* new ApplicationNotFoundError(`Run "${input.runId}" not found`)

    if (input.owner.teamId !== undefined && run.teamId !== input.owner.teamId)
      return yield* new ApplicationNotFoundError(`Run "${input.runId}" not found`)

    const resolved = input.resolvedArm?.resolved ?? resolveWithArm(input.step, { id: experiment.id }, arm)

    const choices: readonly AgentChoice[] =
      input.resolvedArm?.choices ??
      (resolved.candidates !== undefined && resolved.candidates.length > 0
        ? resolved.candidates.map(candidate => candidate.choice)
        : (input.fallbackChoices ?? []))

    if (choices.length === 0)
      return yield* new ApplicationError(
        'experiment_invalid',
        `Arm "${arm.name}" produced no launchable model choices for Experiment "${experiment.name}".`
      )

    const pinnedProfiles = (arm.pinnedProfiles ?? []).map(profile => ({
      name: profile.name,
      profileId: profile.profileId,
      revision: profile.revision,
      owner: profile.owner
    }))

    const choiceArm: ChoiceRecordArm = {
      experimentId: experiment.id,
      arm: arm.name,
      design: experiment.design,
      role: 'side',
      ...(pinnedProfiles.length === 0 ? undefined : { pinnedProfiles })
    }

    const sideAttemptId = createId()
    const stepAttemptId = createId()
    const attemptNumber = 1
    const effectiveEffort = resolved.effort ?? firstChoice(choices).effort
    const briefJson = input.brief === undefined ? undefined : { ...input.brief, stepAttemptId }

    const launchJson = buildSideLaunch({
      experimentId: experiment.id,
      arm: arm.name,
      pairElementId: input.pairElementId,
      pinnedCommitSha: input.pinnedCommitSha,
      checkout: input.checkout,
      attemptNumber,
      role: input.role,
      agentId: input.step.agent.id,
      prompt: input.prompt,
      ...(input.contextPackId === undefined ? undefined : { contextPackId: input.contextPackId }),
      ...(input.skill === undefined ? undefined : { skill: input.skill }),
      outputSchema: input.outputSchema,
      choices,
      effort: effectiveEffort,
      skills: resolved.skills,
      instructions: resolved.instructions,
      tools: input.tools,
      toolless: input.toolless,
      resourceClass: input.resourceClass,
      timeoutMillis: input.timeoutMillis
    })

    const repoBindingId = input.repoBindingId === undefined ? run.repoBindingId : input.repoBindingId

    yield* createAgentStepAttempt(
      tx,
      {
        id: stepAttemptId,
        workspaceId: run.workspaceId,
        teamId: run.teamId,
        ...(run.taskId === null ? undefined : { taskId: run.taskId }),
        runId: run.id,
        stepKey: `experiment:${experiment.id}:${arm.name}:${input.pairElementId}:${attemptNumber}`,
        sequence: 0,
        required: false,
        outputRejections: 0,
        reviewEvidenceJson: [],
        attempt: 1,
        status: 'waiting',
        deferredName: `${experimentStepPrefix}${experiment.id}/${sideAttemptId}`,
        checkout: input.checkout,
        repoBindingId,
        branch: null,
        baseRevision: input.pinnedCommitSha,
        revision: null,
        inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
        executionJson: {
          agent: { id: input.step.agent.id },
          metadata: {
            role: input.role,
            experimentId: experiment.id,
            arm: arm.name,
            pairElementId: input.pairElementId,
            ...(input.seat === undefined ? undefined : { seat: input.seat }),
            ...(input.round === undefined ? undefined : { round: input.round })
          }
        },
        launchJson,
        ...(briefJson === undefined ? undefined : { briefJson }),
        createdAt: now,
        updatedAt: now
      },
      buildChoiceRecord({
        agentId: input.step.agent.id,
        choices,
        ruleCandidates: resolved.candidates,
        profiles: resolved.profiles,
        arm: choiceArm
      })
    )

    yield* insertAgentStepUnit(tx, {
      id: stepAttemptId,
      workspaceId: run.workspaceId,
      teamId: run.teamId,
      runId: run.id,
      launchJson,
      createdAt: now
    })

    const [inserted] = yield* tx
      .insert(experimentSideAttempts)
      .values({
        id: sideAttemptId,
        experimentId: experiment.id,
        workspaceId: experiment.workspaceId,
        teamId: experiment.teamId,
        runId: run.id,
        stepAttemptId,
        arm: arm.name,
        pairElementId: input.pairElementId,
        pinnedCommitSha: input.pinnedCommitSha,
        checkout: input.checkout,
        status: 'queued',
        attemptNumber,
        yieldedFromAttemptId: null,
        failureSummary: null,
        outputJson: null,
        tokensReported: null,
        inputTokens: null,
        outputTokens: null,
        cachedTokens: null,
        overhead: false,
        createdAt: now,
        updatedAt: now,
        completedAt: null
      })
      .returning()

    if (inserted === undefined)
      return yield* new ApplicationError('internal', 'Failed to persist Experiment side attempt')

    return { sideAttempt: toExperimentSideAttempt(inserted), stepAttemptId }
  })

/** Queues an isolated Experiment side attempt in its own transaction. */
export const enqueueExperimentSideAttempt = (db: KitmanDbValue, input: EnqueueExperimentSideAttemptInput) =>
  db.transaction(tx => enqueueExperimentSideAttemptIn(tx, input))

/**
 * Locks a side attempt's owning Experiment (`FOR NO KEY UPDATE`) before locking `step_attempts`, `work_units`, or
 * `experiment_side_attempts`, matching `stopExperiment`'s lock order and preventing AB-BA deadlocks.
 */
export const lockExperimentOfSideAttemptIn = (tx: Transaction, stepAttemptId: string) =>
  Effect.gen(function* () {
    const [side] = yield* tx
      .select({
        experimentId: experimentSideAttempts.experimentId,
        workspaceId: experimentSideAttempts.workspaceId
      })
      .from(stepAttempts)
      .innerJoin(experimentSideAttempts, eq(experimentSideAttempts.stepAttemptId, stepAttempts.id))
      .where(and(eq(stepAttempts.id, stepAttemptId), like(stepAttempts.deferredName, `${experimentStepPrefix}%`)))
      .limit(1)

    if (side === undefined) return false

    yield* tx
      .select({ id: experiments.id })
      .from(experiments)
      .where(and(eq(experiments.id, side.experimentId), eq(experiments.workspaceId, side.workspaceId)))
      .for('no key update')
      .limit(1)

    return true
  })

/** Marks a queued side attempt as `running` when a Runner claims it. */
export const markExperimentSideAttemptRunningIn = (tx: Transaction, stepAttemptId: string, now: Date) =>
  tx
    .update(experimentSideAttempts)
    .set({ status: 'running', updatedAt: now })
    .where(and(eq(experimentSideAttempts.stepAttemptId, stepAttemptId), eq(experimentSideAttempts.status, 'queued')))

/** Reads whether a side attempt already has an Output recorded on its Experiment row. */
export const hasExperimentSideAttemptOutputIn = (tx: Reader, stepAttemptId: string) =>
  Effect.map(
    tx
      .select({ outputJson: experimentSideAttempts.outputJson })
      .from(experimentSideAttempts)
      .where(eq(experimentSideAttempts.stepAttemptId, stepAttemptId))
      .limit(1),
    ([row]) => row?.outputJson !== null && row?.outputJson !== undefined
  )

/** Reads the Output stored on the Experiment side attempt, if any. */
export const readExperimentSideAttemptOutputIn = (tx: Reader, stepAttemptId: string) =>
  Effect.map(
    tx
      .select({ outputJson: experimentSideAttempts.outputJson })
      .from(experimentSideAttempts)
      .where(eq(experimentSideAttempts.stepAttemptId, stepAttemptId))
      .limit(1),
    ([row]) => row?.outputJson ?? null
  )

/** Stores a side attempt's Output on the Experiment only, never on the Run or StepAttempt. */
export const recordExperimentSideAttemptOutputIn = (
  tx: Transaction,
  stepAttemptId: string,
  output: JsonValue,
  now: Date
) =>
  Effect.map(
    tx
      .update(experimentSideAttempts)
      .set({ outputJson: output, updatedAt: now })
      .where(and(eq(experimentSideAttempts.stepAttemptId, stepAttemptId), isNull(experimentSideAttempts.outputJson)))
      .returning({ id: experimentSideAttempts.id }),
    rows => rows.length > 0
  )

/** Synchronizes reported tokens onto `experiment_side_attempts` (including late reports after yield). */
export const recordExperimentSideAttemptTokensIn = (
  tx: Transaction,
  attempt: {
    readonly id: string
    readonly tokensReported: boolean | null
    readonly inputTokens: number | null
    readonly outputTokens: number | null
    readonly cachedTokens: number | null
  },
  now: Date
) =>
  attempt.tokensReported === true
    ? tx
        .update(experimentSideAttempts)
        .set({
          tokensReported: true,
          inputTokens: attempt.inputTokens,
          outputTokens: attempt.outputTokens,
          cachedTokens: attempt.cachedTokens,
          updatedAt: now
        })
        .where(eq(experimentSideAttempts.stepAttemptId, attempt.id))
    : tx
        .update(experimentSideAttempts)
        .set({
          tokensReported: sql`COALESCE(${experimentSideAttempts.tokensReported}, false)`,
          updatedAt: now
        })
        .where(eq(experimentSideAttempts.stepAttemptId, attempt.id))

/**
 * Settles an Experiment side attempt row. When `yielded: true`, marks the row `yielded` with `overhead: true`,
 * preserves its reported tokens as Experiment overhead, and queues a replacement side attempt for the same
 * pair element unless the Experiment is no longer running.
 */
export const settleExperimentSideAttemptIn = (
  tx: Transaction,
  attempt: typeof stepAttempts.$inferSelect,
  settled:
    | { readonly status: 'completed'; readonly output?: JsonValue | undefined }
    | { readonly status: 'failed' | 'canceled'; readonly reason: string; readonly yielded?: true | undefined },
  now: Date
): Effect.Effect<{ readonly yielded: boolean; readonly requeuedStepAttemptId?: string }, Error> =>
  Effect.gen(function* () {
    const [row] = yield* tx
      .select()
      .from(experimentSideAttempts)
      .where(eq(experimentSideAttempts.stepAttemptId, attempt.id))
      .for('update')
      .limit(1)

    if (row === undefined) return { yielded: false }

    const tokenFields = (() => {
      if (attempt.tokensReported === true)
        return {
          tokensReported: true,
          inputTokens: attempt.inputTokens,
          outputTokens: attempt.outputTokens,
          cachedTokens: attempt.cachedTokens
        }

      if (attempt.tokensReported === false)
        return { tokensReported: sql<boolean>`COALESCE(${experimentSideAttempts.tokensReported}, false)` }

      return undefined
    })()

    if (settled.status === 'completed') {
      const [completedRow] = yield* tx
        .update(experimentSideAttempts)
        .set({
          status: 'completed',
          ...(settled.output === undefined ? undefined : { outputJson: settled.output }),
          ...tokenFields,
          completedAt: now,
          updatedAt: now
        })
        .where(eq(experimentSideAttempts.id, row.id))
        .returning()

      yield* pairSideAttemptWithReferenceIn(tx, completedRow ?? row, attempt, settled.output, now)
      yield* refreshPairElementOnSideOutputIn(tx, row.experimentId, row.pairElementId, now)

      return { yielded: false }
    }

    if (settled.status === 'canceled' && settled.yielded === true) {
      yield* tx
        .update(experimentSideAttempts)
        .set({
          status: 'yielded',
          overhead: true,
          outputJson: null,
          failureSummary: safeFailureSummary(settled.reason),
          ...tokenFields,
          completedAt: now,
          updatedAt: now
        })
        .where(eq(experimentSideAttempts.id, row.id))

      const [experiment] = yield* tx
        .select({ id: experiments.id, status: experiments.status, deletedAt: experiments.deletedAt })
        .from(experiments)
        .where(and(eq(experiments.id, row.experimentId), eq(experiments.workspaceId, row.workspaceId)))
        .limit(1)
        .for('no key update')

      if (experiment === undefined || experiment.status !== 'running' || experiment.deletedAt !== null)
        return { yielded: true }

      const nextAttemptNumber = row.attemptNumber + 1
      const nextSideAttemptId = createId()
      const nextStepAttemptId = createId()

      const nextLaunch = attempt.launchJson === null ? null : requeuedLaunch(attempt.launchJson, nextAttemptNumber)

      yield* createAgentStepAttempt(
        tx,
        {
          id: nextStepAttemptId,
          workspaceId: attempt.workspaceId,
          teamId: attempt.teamId,
          ...(attempt.taskId === null ? undefined : { taskId: attempt.taskId }),
          runId: attempt.runId,
          stepKey: `experiment:${row.experimentId}:${row.arm}:${row.pairElementId}:${nextAttemptNumber}`,
          sequence: 0,
          required: false,
          outputRejections: 0,
          reviewEvidenceJson: [],
          attempt: 1,
          status: 'waiting',
          deferredName: `${experimentStepPrefix}${row.experimentId}/${nextSideAttemptId}`,
          checkout: row.checkout,
          repoBindingId: attempt.repoBindingId,
          branch: null,
          baseRevision: row.pinnedCommitSha,
          revision: null,
          inputManifestJson: attempt.inputManifestJson,
          executionJson: attempt.executionJson,
          launchJson: nextLaunch,
          ...(attempt.briefJson === null
            ? undefined
            : { briefJson: { ...attempt.briefJson, stepAttemptId: nextStepAttemptId } }),
          createdAt: now,
          updatedAt: now
        },
        freshChoiceRecord(attempt.choiceRecordJson)
      )

      yield* insertAgentStepUnit(tx, {
        id: nextStepAttemptId,
        workspaceId: attempt.workspaceId,
        teamId: attempt.teamId,
        runId: attempt.runId,
        launchJson: nextLaunch,
        createdAt: now
      })

      yield* tx.insert(experimentSideAttempts).values({
        id: nextSideAttemptId,
        experimentId: row.experimentId,
        workspaceId: row.workspaceId,
        teamId: row.teamId,
        runId: row.runId,
        stepAttemptId: nextStepAttemptId,
        arm: row.arm,
        pairElementId: row.pairElementId,
        pinnedCommitSha: row.pinnedCommitSha,
        checkout: row.checkout,
        status: 'queued',
        attemptNumber: nextAttemptNumber,
        yieldedFromAttemptId: row.id,
        failureSummary: null,
        outputJson: null,
        tokensReported: null,
        inputTokens: null,
        outputTokens: null,
        cachedTokens: null,
        overhead: false,
        createdAt: now,
        updatedAt: now,
        completedAt: null
      })

      return { yielded: true, requeuedStepAttemptId: nextStepAttemptId }
    }

    yield* tx
      .update(experimentSideAttempts)
      .set({
        status: settled.status,
        failureSummary: safeFailureSummary(settled.reason),
        ...tokenFields,
        completedAt: now,
        updatedAt: now
      })
      .where(eq(experimentSideAttempts.id, row.id))

    return { yielded: false }
  })

/**
 * Cancels every queued and running side attempt belonging to an Experiment within its Owner.
 * Never touches cross-workspace rows, Run state, or Run Outputs.
 */
export const cancelExperimentSideAttemptsIn = (
  tx: Transaction,
  owner: { readonly workspaceId: string; readonly teamId?: string | undefined },
  experimentId: string,
  reason: string,
  now: Date
): Effect.Effect<{ readonly canceledCount: number }, Error> =>
  Effect.gen(function* () {
    const safeReason = safeFailureSummary(reason)

    // Read candidates unlocked, then lock in canonical order: step_attempts -> work_units -> experiment_side_attempts
    // (the caller already holds experiments FOR UPDATE), matching submitStepOutput / completeAgentStep / yieldExperimentSideAttempt.
    const candidates = yield* tx
      .select({
        id: experimentSideAttempts.id,
        stepAttemptId: experimentSideAttempts.stepAttemptId
      })
      .from(experimentSideAttempts)
      .where(
        and(
          ownerWhere(experimentSideAttempts, owner),
          eq(experimentSideAttempts.experimentId, experimentId),
          inArray(experimentSideAttempts.status, ['queued', 'running'])
        )
      )
      .orderBy(asc(experimentSideAttempts.stepAttemptId), asc(experimentSideAttempts.id))

    if (candidates.length === 0) return { canceledCount: 0 }

    const candidateSideIds = candidates.map(row => row.id)
    const candidateStepAttemptIds = candidates.map(row => row.stepAttemptId)

    yield* tx
      .select({ id: stepAttempts.id })
      .from(stepAttempts)
      .where(inArray(stepAttempts.id, candidateStepAttemptIds))
      .orderBy(asc(stepAttempts.id))
      .for('update')

    yield* tx
      .select({ id: workUnits.id })
      .from(workUnits)
      .where(inArray(workUnits.id, candidateStepAttemptIds))
      .orderBy(asc(workUnits.id))
      .for('update')

    const active = yield* tx
      .select({
        id: experimentSideAttempts.id,
        stepAttemptId: experimentSideAttempts.stepAttemptId
      })
      .from(experimentSideAttempts)
      .where(
        and(
          ownerWhere(experimentSideAttempts, owner),
          eq(experimentSideAttempts.experimentId, experimentId),
          inArray(experimentSideAttempts.id, candidateSideIds),
          inArray(experimentSideAttempts.status, ['queued', 'running'])
        )
      )
      .orderBy(asc(experimentSideAttempts.id))
      .for('update')

    if (active.length === 0) return { canceledCount: 0 }

    const sideIds = active.map(row => row.id)
    const stepAttemptIds = active.map(row => row.stepAttemptId)

    yield* tx
      .update(experimentSideAttempts)
      .set({
        status: 'canceled',
        failureSummary: safeReason,
        completedAt: now,
        updatedAt: now
      })
      .where(inArray(experimentSideAttempts.id, sideIds))

    yield* tx
      .update(stepAttempts)
      .set({
        status: 'canceled',
        failureSummary: safeReason,
        completedAt: now,
        updatedAt: now
      })
      .where(and(inArray(stepAttempts.id, stepAttemptIds), eq(stepAttempts.status, 'waiting')))

    yield* tx
      .update(workUnits)
      .set({
        status: 'canceled',
        settledAt: now,
        updatedAt: now
      })
      .where(and(inArray(workUnits.id, stepAttemptIds), eq(workUnits.status, 'active')))

    yield* tx
      .update(questions)
      .set({ status: 'cancelled', resolvedAt: now, updatedAt: now })
      .where(and(inArray(questions.stepAttemptId, stepAttemptIds), eq(questions.status, 'open')))

    for (const stepAttemptId of stepAttemptIds) yield* failPendingSteers(tx, stepAttemptId)

    return { canceledCount: active.length }
  })

/**
 * Lists an Experiment's side attempts visible to the current `TeamReader` (following the Run's Transcripts visibility).
 * By default returns all rows; pass `{ includeOverhead: false }` to exclude yielded overhead attempts (e.g. for pairing).
 */
export const listExperimentSideAttempts = (
  db: Reader,
  owner: { readonly workspaceId: string; readonly teamId?: string | undefined },
  experimentId: string,
  options?: { readonly includeOverhead?: boolean }
): Effect.Effect<readonly ExperimentSideAttempt[], Error> =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    const [experiment] = yield* db
      .select({ id: experiments.id })
      .from(experiments)
      .where(and(ownerWhere(experiments, owner), eq(experiments.id, experimentId)))
      .limit(1)

    if (experiment === undefined) return yield* new ApplicationNotFoundError(`Experiment "${experimentId}" not found`)

    const rows = yield* db
      .select({ side: experimentSideAttempts })
      .from(experimentSideAttempts)
      .innerJoin(runs, eq(runs.id, experimentSideAttempts.runId))
      .where(
        and(
          ownerWhere(experimentSideAttempts, owner),
          eq(experimentSideAttempts.experimentId, experimentId),
          options?.includeOverhead === false ? eq(experimentSideAttempts.overhead, false) : undefined,
          readableRun(reader)
        )
      )
      .orderBy(asc(experimentSideAttempts.createdAt), asc(experimentSideAttempts.id))

    return rows.map(({ side }) => toExperimentSideAttempt(side))
  })

/**
 * Lists non-overhead Outputs stored on an Experiment, filtered by the Run's Transcripts visibility.
 */
export const listExperimentSideOutputs = (
  db: Reader,
  owner: { readonly workspaceId: string; readonly teamId?: string | undefined },
  experimentId: string
): Effect.Effect<
  readonly {
    readonly sideAttemptId: string
    readonly runId: string
    readonly arm: string
    readonly pairElementId: string
    readonly pinnedCommitSha: string
    readonly checkout: ExperimentSideAttemptCheckout
    readonly output: JsonValue
    readonly completedAt: string | null
  }[],
  Error
> =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    const [experiment] = yield* db
      .select({ id: experiments.id })
      .from(experiments)
      .where(and(ownerWhere(experiments, owner), eq(experiments.id, experimentId)))
      .limit(1)

    if (experiment === undefined) return yield* new ApplicationNotFoundError(`Experiment "${experimentId}" not found`)

    const rows = yield* db
      .select({
        id: experimentSideAttempts.id,
        runId: experimentSideAttempts.runId,
        arm: experimentSideAttempts.arm,
        pairElementId: experimentSideAttempts.pairElementId,
        pinnedCommitSha: experimentSideAttempts.pinnedCommitSha,
        checkout: experimentSideAttempts.checkout,
        outputJson: experimentSideAttempts.outputJson,
        completedAt: experimentSideAttempts.completedAt
      })
      .from(experimentSideAttempts)
      .innerJoin(runs, eq(runs.id, experimentSideAttempts.runId))
      .where(
        and(
          ownerWhere(experimentSideAttempts, owner),
          eq(experimentSideAttempts.experimentId, experimentId),
          eq(experimentSideAttempts.status, 'completed'),
          eq(experimentSideAttempts.overhead, false),
          readableRun(reader)
        )
      )
      .orderBy(asc(experimentSideAttempts.createdAt), asc(experimentSideAttempts.id))

    return rows.flatMap(row =>
      row.outputJson === null
        ? []
        : [
            {
              sideAttemptId: row.id,
              runId: row.runId,
              arm: row.arm,
              pairElementId: row.pairElementId,
              pinnedCommitSha: row.pinnedCommitSha,
              checkout: row.checkout,
              output: row.outputJson,
              completedAt: row.completedAt?.toISOString() ?? null
            }
          ]
    )
  })

/** Sums tokens spent on yielded Experiment side attempts (overhead that never counts in a pair). */
export const experimentOverheadTokens = (
  db: Reader,
  owner: { readonly workspaceId: string; readonly teamId?: string | undefined },
  experimentId: string
): Effect.Effect<
  { readonly yieldedCount: number; readonly input: number; readonly output: number; readonly cached: number },
  Error
> =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    const [row] = yield* db
      .select({
        yieldedCount: sql<number>`count(*)::int`,
        input: sql<number>`coalesce(sum(${experimentSideAttempts.inputTokens}) FILTER (WHERE ${experimentSideAttempts.tokensReported} IS TRUE), 0)::int`,
        output: sql<number>`coalesce(sum(${experimentSideAttempts.outputTokens}) FILTER (WHERE ${experimentSideAttempts.tokensReported} IS TRUE), 0)::int`,
        cached: sql<number>`coalesce(sum(${experimentSideAttempts.cachedTokens}) FILTER (WHERE ${experimentSideAttempts.tokensReported} IS TRUE), 0)::int`
      })
      .from(experimentSideAttempts)
      .innerJoin(runs, eq(runs.id, experimentSideAttempts.runId))
      .where(
        and(
          ownerWhere(experimentSideAttempts, owner),
          eq(experimentSideAttempts.experimentId, experimentId),
          eq(experimentSideAttempts.overhead, true),
          readableRun(reader)
        )
      )

    return {
      yieldedCount: row?.yieldedCount ?? 0,
      input: row?.input ?? 0,
      output: row?.output ?? 0,
      cached: row?.cached ?? 0
    }
  })
