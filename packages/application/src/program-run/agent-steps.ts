import {
  agentRuleClassifierNames,
  agentRuleMatches,
  choiceNeedsAcceptance,
  classify,
  classifierResultToFactValue,
  ClassifierNeeds,
  claudeSubscriptionVariable,
  HarnessesInVm,
  HarnessKeyVariables,
  HarnessKeyVariablesInDocker,
  harnessesThatCanRun,
  harnessRunsInVm,
  JudgementNeeds,
  PiKeyProviders,
  PinnedHarnessIds,
  resolveAgentRules,
  choiceLaunch,
  createId,
  decodeJournalExit,
  firstChoice,
  launchChoices,
  offeredChoice,
  reportedModelName,
  requestedCapture,
  safeFailureSummary,
  projectPlatformsOf,
  withStepAttemptFact,
  type AgentChoice,
  type ChoiceRecordClassifier,
  type ClassifierWaitOutcome,
  type FactSnapshot,
  type FactValue,
  type PolicyLevel,
  type ProjectPlatform,
  type RunnerAppliedChange,
  type RunnerExecutionBackend,
  type RunSandbox,
  RunSandboxes,
  type StepNeeds,
  type BoundaryChange,
  type CatchUp,
  type UnsettledSync,
  type AttemptTokens,
  type HarnessHold,
  type HarnessHoldReason,
  type HarnessProviders,
  type HarnessSupply,
  type HarnessUsageReading,
  type HarnessWayIn,
  type LeftOutChoice,
  type VmLogins,
  type PassOverReason,
  type ProgramCrash,
  type RefusedPush,
  type SkippedChoice,
  type StepRestart,
  type SurfaceRef,
  type WorkDomain,
  type WorkSize,
  type WorkUnitFailureClass
} from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import type { ResourceClass, ResourcePool } from '@kitman/core/resource-class'
import type { ClaimTurn } from '@kitman/core/run-queue'
import { overranReason } from '@kitman/core/step-time'
import { currentDate, toDate } from '@kitman/core/time'
import {
  changeRequests,
  experiments,
  experimentSideAttempts,
  questions,
  repoBindings,
  runJournalDeferreds,
  harnessResetEvents,
  runnerHarnessHolds,
  runners,
  runnerWorkspaceAttachments,
  runs,
  runVerifications,
  stepAttempts,
  transcriptEntries,
  workSessionUpdates,
  workUnits,
  type ProgramStepLaunch
} from '@kitman/db'
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  like,
  lte,
  ne,
  not,
  notExists,
  notInArray,
  notLike,
  or,
  sql,
  type SQL
} from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import { listAgentRules } from '../agent-rule'
import {
  matchLiveExperiment,
  resolveClassifierNeighbourExamplesArmIn,
  resolveLiveTrafficExperimentIn,
  resolveVetoRedirectForRetryIn,
  toClassifierChoiceRecordArm,
  type ClassifierExperimentArmResolution
} from '../experiment'
import { classificationInput } from '../classification-input'
import { listClassifiers } from '../classifier'
import { triggerRunClassificationsIn } from '../run-classifications'
import { taskSimilarIn } from '../similar-task'
import { readLatestTaskCorrections, toClassifyTaskInput } from '../task-classifier-corrections'
import { isClassifierStep, readRunClassificationForStep } from './classifier-step'
import {
  buildClassifierProvenance,
  inspectClassificationStepState,
  modelResultFromRow,
  waitedOutcomeForClassification,
  wakeStepsWaitingOnClassificationSweepIn,
  type ClassificationWaitClassifierEntry,
  type ClassificationWaitState
} from './classification-wait'
import { rootRunCreatedAt } from './agent-step-unit'
import { stepFacts } from '../facts'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { heldLeaseWhere, holdsLease } from '../lease'
import { declaredSecrets, ownerKitSkillNames, resolveProgramAgentWithProvenance, runManifest } from '../loop-catalog'
import { listModelProfiles } from '../model-profile'
import {
  buildChoiceClaim,
  buildChoiceRecord,
  createAgentStepAttempt,
  freshChoiceRecord,
  recordChoiceClaim
} from './choice-record'
import { insertAgentStepUnit, settleAgentStep, settleWorkUnit, type Transaction } from '../program-journal'
import { emitAttemptEndedSignalsIn, supersedeAttemptTokenSignalsIn } from '../signal-producers'
import {
  forgetCheckpoints,
  forgetFailedSessions,
  recordCheckpoint,
  resumePoint,
  settledCheckpoints,
  type CheckpointSession,
  type StepCheckpoint
} from '../step-checkpoints'
import { failedRunner, lostEnvironment, recordLoss } from './lost-runners'
import { budgetAtClaim, carriedBudget, spentTime, stopBudgetClockOnPark } from './step-budget'
import { enqueueLiveExperimentSideAttempts } from '../experiment-paired'
import {
  experimentStepPrefix,
  isExperimentSideAttempt,
  lockExperimentOfSideAttemptIn,
  markExperimentSideAttemptRunningIn,
  readExperimentSideAttemptOutputIn,
  recordExperimentSideAttemptTokensIn,
  supersedeExperimentSideAttemptPriceSignalIn
} from '../experiment-side-attempts'
import {
  evaluateGuardrailsForRun,
  liveTrafficGuardrailTargetOf,
  type LiveTrafficGuardrailTarget
} from '../experiment-traffic'
import { evaluateAutoStopForExperimentIds } from '../experiment-verdicts'
import { intentBriefIn, isBaseSync, isChangeApply, isJudgement, judgementPrefix } from '../oversight'
import { platformAmong, runPlatform, stepPlatform, worksInProject } from '../project-platform'
import { lockRuns, recordRunDisplays } from '../run-display-record'
import { readSubscriptionsBlockedBy } from '../subscription-policy'
import { tellOfRefusedLogin } from '../runner-people'
import { claimableRun, existsPerRow, launchesModel, unpausedRun } from '../runner-eligibility'
import { failPendingSteers, pendingSteers, recordSteerDelivery, returnTakenSteers, takeQueuedSteers } from '../steering'
import { agentStepNeedColumns } from '../runner-fit'
import {
  recordHostCauseIn,
  type ProgramLease,
  type StoreContext,
  staleLease,
  heartbeatLease,
  leaseWorkUnit,
  heldOrOffered,
  claimOf,
  lockWorkUnit,
  releaseLeaseIn,
  releaseUnstartedLease,
  requireLease,
  requireCapability,
  requireGranted,
  anyRow,
  claimOrderBy,
  claimOverdueSince,
  reachedWorkUnit,
  heldByClaim,
  inScope,
  inPool,
  awaitsItsRunner,
  lapsedLease,
  requestedBy,
  requesterOf,
  type TeamReach
} from './shared'
import { manifestOf } from './admission'
import { lockMissionEventWaitsIn } from './questions'
import { agentAsked, askAboutRefusedPushIn, stepWaitsOnQuestion } from './refused-push'
import {
  type EnvironmentClaim,
  holdUnlessItFits,
  offeredOutsideEnvironments,
  sizeInEnvironment,
  unitFitsAfterOutOfMemory
} from './environment-room'
import { recordOutOfMemory } from './out-of-memory'
import type { RunnerHostCause } from '@kitman/core/runner-host-cause'
import { readDefinitionIn } from './surface-readings'
import {
  applyLiveTrafficArmIn,
  loadWorkspaceModelRoutingPolicy,
  resolveRunStepRouting,
  routedThatCanRun,
  runnerMeetsFleetBestForAttempt
} from './model-routing'
import {
  firstPassedOver,
  hasUntriedChoice,
  launchableAt,
  liveHolds,
  nextReset,
  passedOver,
  placedStepChoices,
  recordHarnessUsage,
  refusedOffDefault,
  stepNeeds
} from './quota-wait'

type StepAttempt = typeof stepAttempts.$inferSelect

export type ResumedCheckpoint = Omit<StepCheckpoint, 'session'> & {
  readonly session?: CheckpointSession & { readonly url: string; readonly headers?: Record<string, string> }
}

const sessionUrlSeconds = 15 * 60

type LeasedAgentStep = { readonly attempt: StepAttempt; readonly unit: typeof workUnits.$inferSelect }

/** A claimed agent Step, with what its brief is built from. */
export type ClaimedAgentStep = LeasedAgentStep & {
  readonly launch: ProgramStepLaunch & { readonly harness: string }
  readonly run: typeof runs.$inferSelect
  readonly repoBinding?: typeof repoBindings.$inferSelect
  /** SessionUpdates the Step's earlier attempts recorded, oldest first. */
  readonly handoff: readonly { readonly attempt: number; readonly kind: string; readonly content: string }[]
  /** Steers sent while no agent Session was live; the claim delivers them. */
  readonly steering: readonly string[]
  /** What the agent asked last and what came of it, for an attempt that stopped while it waited or after. */
  readonly lastQuestion?: { readonly prompt: string; readonly answer?: string }
  /** The last Transcript entry this attempt holds, when it ran before. */
  readonly transcriptSequence?: number
  readonly intent?: string
  /** Where the Run's first write Step started. */
  readonly runBaseRevision?: string
  /** The branch whose head holds the Repository Profile the Step reads; the default branch when null. */
  readonly baselineBranch?: string | null
  /** The platform its repository's project needs, once known. */
  readonly projectPlatform?: ProjectPlatform
  /** What it is expected to need, when it runs in an Environment. */
  readonly expected?: WorkSize
}

const projectPlatformOf = (tx: Transaction, attempt: Pick<StepAttempt, 'runId' | 'repoBindingId' | 'checkout'>) =>
  worksInProject(attempt)
    ? Effect.map(
        tx.select({ platform: runPlatform }).from(runs).where(eq(runs.id, attempt.runId)).limit(1),
        ([run]) => run?.platform ?? null
      )
    : Effect.succeed(null)

export const runSandboxOf = (tx: Transaction, runId: string) =>
  Effect.map(
    tx.select({ sandbox: runs.sandbox }).from(runs).where(eq(runs.id, runId)).limit(1),
    ([run]) => run?.sandbox ?? null
  )

export interface AgentStepsStore {
  /** Launches a program's agent Step as a StepAttempt; a replay gets back the one it already launched. */
  readonly startAgentStep: (
    lease: ProgramLease,
    launch: {
      readonly step: string
      readonly deferredName: string
      readonly role: string
      readonly agentId: string
      readonly prompt: string
      /** The skill the Step runs, whose body the brief puts ahead of the prompt. */
      readonly skill?: string
      readonly outputSchema: JsonValue
      /** Secrets for the Step's sandbox; each must be one the Loop declares. */
      readonly secrets?: readonly string[]
      /** The Step's time budget across its attempts; the Step fails once it runs past it. */
      readonly timeoutMillis?: number
      /** The branch whose head the Runner merges into the checkout before the agent starts. */
      readonly mergeTarget?: string
      /** The Runner drops a merge an agent would have to settle, and starts none. */
      readonly leavesConflicts?: true
      /** The merged ChangeRequest whose change the Runner applies to the checkout, or reverts, before any agent starts. */
      readonly applyChange?: { readonly changeRequestId: string; readonly revert?: boolean }
      /** The Surfaces the Runner brings up before the agent starts. */
      readonly surfaces?: readonly SurfaceRef[]
      /** The agent may ask nobody: its every Question is refused with NeedsDecision, failing the Step. */
      readonly questions?: 'refuse'
      /** The agent is handed no steers: they wait for the Run's next agent Step that takes them. */
      readonly steers?: 'leave'
      /** Explicit work domain override for dynamic model routing. */
      readonly domain?: WorkDomain
      /** `io` when left out, since an agent mostly waits on its model. */
      readonly resourceClass?: ResourceClass
      /** The Loop's round number for this Step (positive integer), when declared. */
      readonly round?: number
    }
  ) => Effect.Effect<{ readonly stepAttemptId: string }, Error>
  /**
   * Claims the oldest agent Step this Runner can run. An attempt whose Runner died is retried as a new attempt. Fails
   * with `WorkHeldBack` when that Step needs an Environment larger than `freeMemoryMib`.
   */
  readonly claimAgentStep: (
    input: EnvironmentClaim & {
      readonly workspaceId: string
      readonly teamIds: readonly string[]
      /** The Runner reaches every Team of the Workspace, so `teamIds` need not list them. */
      readonly everyTeam?: boolean
      /** The Workspaces its owner attached the personal Runner to, where it also serves their work. */
      readonly attachedWorkspaceIds?: readonly string[]
      readonly wholeWorkspace?: boolean
      readonly runnerId: string
      readonly runnerReplicaId: string
      /** The pool of the slot that claims. */
      readonly pool: ResourcePool
      readonly capacitySlot: string
      readonly idempotencyKey: string
      /** Harnesses the Runner has; a Step whose Agent needs another is left for a Runner that has it. */
      readonly harnesses: readonly string[]
      /** Where a Step whose Agent names no Harness launches; without it such Steps are left for another Runner. */
      readonly defaultHarness?: string
      /** Which of them start in `srt`, where the Runner reports it: a macOS project's Step launches on no other. */
      readonly harnessesInSrt?: readonly string[]
      /** The providers its Harnesses are signed in to; a choice whose provider is missing is skipped. */
      readonly harnessProviders?: HarnessProviders
      /** What signs its Harnesses in to `vm`, set where its agents run there: a subscription serves only its owner's Runs. */
      readonly vmLogins?: VmLogins | undefined
      readonly harnessKeys?: HarnessProviders | undefined
      /** Models opted out on this Runner; choices naming them are skipped. */
      readonly disabledModels?: readonly string[]
      /** SandboxBackends the Runner advertises; a Step whose Agent requires another is left for one that has it. */
      readonly sandboxBackends: readonly string[]
      /** The Runner reports it applies a merged change; otherwise it is offered no `applyChange` Step. */
      readonly appliesChanges?: boolean
      /** The Runner reports it brings up Surfaces; otherwise it is offered no Step given one. */
      readonly bringsUpSurfaces?: boolean
      /** The Runner reports it pushes finished work held for a person; otherwise it is offered none. */
      readonly pushesFinishedWork?: boolean
      /** The Runner reads the base's Repository Profile; otherwise it is offered no Step in a repository. */
      readonly readsProfiles?: boolean
      /** The platforms whose projects the Runner runs; Linux alone when it reports none. */
      readonly projectPlatforms?: readonly ProjectPlatform[]
      readonly personalOwnerUserId?: string
      readonly leaseDurationSeconds?: number
      /** Claims a completed Run's Judgement instead of a Step that moves a Run forward. */
      readonly finishedJudgement?: boolean
      /** Claims an isolated Experiment side attempt instead of live work or Judgements. */
      readonly experimentSideAttempt?: boolean
      /** Defers queueing paired/shadow side attempts to the caller's `recordStepBrief` step (used by Runner service). */
      readonly deferExperimentSideEnqueue?: boolean
      /** The Steps parked in an Environment the Runner has already, which are never held back for memory. */
      readonly carriesOn?: readonly string[] | undefined
      /** Takes back only a lease this claim already holds, never offered work. */
      readonly heldOnly?: boolean
      /** The turn the claim's order was read on: it fails with `ClaimTurnPassed` once the replica is on another. */
      readonly turn?: ClaimTurn | undefined
      readonly now?: Date
    }
  ) => Effect.Effect<ClaimedAgentStep | undefined, Error>
  readonly heartbeatAgentStep: (
    lease: ProgramLease,
    leaseDurationSeconds?: number,
    /** The Runner saw the Step's Harness start under this lease, `ranIn` and `wayIn` what it says. */
    harnessStarted?: { readonly ranIn?: RunnerExecutionBackend; readonly wayIn?: HarnessWayIn },
    /** Latest rate-limit usage reading observed during this lease: only shares, windows, and times. */
    usageReading?: HarnessUsageReading
  ) => Effect.Effect<
    {
      readonly settled: boolean
      readonly outputSubmitted: boolean
      readonly outputMerged: boolean
      readonly questionOpen: boolean
      /** Whether a Step with a time budget has spent it; left out for one with none. */
      readonly budgetSpent?: boolean
    },
    Error
  >
  /**
   * Gives a Step back that was parked or could not go on, adding what its Harness spent so far to the attempt. A capture
   * starts again as a new attempt. When `crashed` says that its Environment was lost, the same attempt goes on from its
   * last checkpoint, unless its losses say that the Step should end.
   */
  readonly releaseAgentStep: (
    lease: ProgramLease,
    tokens?: AttemptTokens,
    ranModel?: string,
    crashed?: ProgramCrash
  ) => Effect.Effect<void, Error>
  /**
   * Ends the lease of a Step whose agent works on in an Environment without its stopping Runner, to which alone the Step
   * is offered again meanwhile.
   */
  readonly leaveAgentStep: (lease: ProgramLease) => Effect.Effect<void, Error>
  /** Steers waiting to be pushed into a StepAttempt's live Session. */
  readonly pendingSteers: (
    stepAttemptId: string
  ) => Effect.Effect<readonly { readonly messageId: string; readonly text: string }[], Error>
  /** The Runner's report on a pushed steer. */
  readonly recordSteerDelivery: (input: {
    readonly stepAttemptId: string
    readonly messageId: string
    readonly delivered: boolean
  }) => Effect.Effect<void, Error>
  /** Replaces the StepAttempt's checkpoint; its session names a checkpoint file the attempt kept. */
  readonly recordCheckpoint: (lease: ProgramLease, checkpoint: StepCheckpoint) => Effect.Effect<void, Error>
  /** Asks a person about a push of the Step the forge refused, as `askAboutRefusedPushIn` says. */
  readonly askAboutRefusedPush: (
    lease: ProgramLease,
    refused: RefusedPush & { readonly commit?: string | undefined }
  ) => Effect.Effect<void, Error>
  /**
   * The last checkpoint the Step's earlier attempts left, for a retried StepAttempt to continue from, its session as a
   * presigned GET; without object storage the session is left out.
   */
  readonly resumePoint: (lease: ProgramLease) => Effect.Effect<ResumedCheckpoint | undefined, Error>
  /** Checkpoints of the settled Team Runs the Runner serves that are still to be deleted. */
  readonly settledCheckpoints: (runnerId: string) => Effect.Effect<
    readonly {
      readonly stepAttemptId: string
      readonly ref: string | null
      readonly repoBinding: typeof repoBindings.$inferSelect | null
    }[],
    Error
  >
  /** Deletes the `settledCheckpoints` whose refs the Runner deleted, and marks their sessions for disposal. */
  readonly forgetCheckpoints: (runnerId: string, stepAttemptIds: readonly string[]) => Effect.Effect<void, Error>
  /** The Runner's report: the pushed revision and the Run's change once the Output is in, or why the attempt failed. */
  readonly completeAgentStep: (
    lease: ProgramLease,
    outcome:
      | {
          readonly status: 'completed'
          readonly revision?: string
          readonly boundary?: BoundaryChange
          readonly catchUp?: CatchUp
          /** The target's commit a base sync merged in, or tried to. */
          readonly syncedTarget?: string
          /** How a base sync's merge went when it had nothing to settle. */
          readonly cleanSync?: 'up_to_date' | 'merged'
          /** What the Runner dropped a base sync's merge for, when the Step leaves conflicts. */
          readonly unsettledSync?: UnsettledSync
          /** What an `applyChange` Step's Runner did to the branch. */
          readonly appliedChange?: RunnerAppliedChange
          readonly tokens?: AttemptTokens
          /** The model the Harness ran, as its session named it. */
          readonly ranModel?: string
          /** Latest rate-limit usage reading observed during this attempt. */
          readonly usageReading?: HarnessUsageReading
        }
      | {
          readonly status: 'failed' | 'canceled'
          readonly failureSummary: string
          /** The launched Harness cannot run on this Runner: it is held, and the Step starts again on its next choice. */
          readonly harnessHold?: HarnessHold
          /** The Harness never started, though nothing holds it: the next attempt may still resume its session. */
          readonly harnessStarted?: false
          /** The Harness lost its login while it ran: the Step starts again, signed in afresh, a few times at most. */
          readonly restart?: StepRestart
          /** The cause on its own host the Runner found it failed for. */
          readonly hostCause?: RunnerHostCause
          /** The error class the Runner failed the Step with, which the Step's failure carries as its code. */
          readonly failureClass?: WorkUnitFailureClass
          readonly tokens?: AttemptTokens
          readonly ranModel?: string
          readonly usageReading?: HarnessUsageReading
        }
  ) => Effect.Effect<void, Error>
}

type StepClaimant = TeamReach &
  EnvironmentClaim & {
    readonly pool?: ResourcePool | undefined
    readonly runnerId: string
    readonly personalOwnerUserId?: string | undefined
    readonly harnesses: readonly string[]
    readonly defaultHarness?: string | undefined
    readonly harnessesInSrt?: readonly string[] | undefined
    readonly harnessProviders?: HarnessProviders | undefined
    readonly vmLogins?: VmLogins | undefined
    readonly harnessKeys?: HarnessProviders | undefined
    readonly disabledModels?: readonly string[] | undefined
    readonly sandboxBackends: readonly string[]
    /** The Runner applies a merged change; otherwise it is offered no `applyChange` Step. */
    readonly appliesChanges?: boolean | undefined
    /** The Runner brings up Surfaces; otherwise it is offered no Step given one. */
    readonly bringsUpSurfaces?: boolean | undefined
    /** The Runner pushes finished work held for a person; otherwise it is offered none. */
    readonly pushesFinishedWork?: boolean | undefined
    /** The Runner supports fenced tool-less mode (host-listed network + no workspace writes). */
    readonly toollessMode?: boolean | undefined
    /** Harnesses whose adapter on this Runner supports tool-less execution. */
    readonly toollessHarnesses?: readonly string[] | undefined
    /** The Runner reads the base's Repository Profile; otherwise it is offered no Step in a repository. */
    readonly readsProfiles?: boolean | undefined
    /** The platforms whose projects the Runner runs; Linux alone when it reports none. */
    readonly projectPlatforms?: readonly ProjectPlatform[] | undefined
    /** Offered no agent Step that needs an Environment but those of `carriesOn`. */
    readonly withoutAgents?: boolean | undefined
    /** The work the Runner has an Environment for already. */
    readonly carriesOn?: readonly string[] | undefined
  }

/**
 * The Run's base branch, or, when that is a work branch Kitman made for an earlier Run, as for an offered Loop, that
 * Run's, so what the earlier Run broke is not read as already failing.
 */
export const baselineBranchIn = (tx: Transaction, work: { readonly runId: string; readonly repoBindingId: string }) =>
  Effect.gen(function* () {
    const [run] = yield* tx
      .select({ baseBranch: runs.baseBranch, repoBindingId: runs.repoBindingId })
      .from(runs)
      .where(eq(runs.id, work.runId))
      .limit(1)

    // The Run's base branch is one of its own repository; another's baseline is that repository's default branch.
    if (run?.repoBindingId !== work.repoBindingId) return null

    const seen = new Set<string>()
    let branch = run.baseBranch

    while (branch !== null && !seen.has(branch)) {
      seen.add(branch)

      const [earlier] = yield* tx
        .select({ id: runs.id, baseBranch: runs.baseBranch })
        .from(runs)
        .where(and(eq(runs.repoBindingId, work.repoBindingId), eq(runs.branch, branch), ne(runs.id, work.runId)))
        .orderBy(asc(runs.createdAt))
        .limit(1)

      // A Run on a ChangeRequest takes its source branch, which can be long-lived; only Kitman's own ends in a Run's id.
      if (earlier === undefined || !branch.endsWith(`/${earlier.id}`)) return branch

      branch = earlier.baseBranch
    }

    return branch
  })

/** Where the Run's change began: the base of its first write Step or pushing command, or where a first Step would start. */
export const runBaseRevisionIn = (
  tx: Transaction,
  run: Pick<typeof runs.$inferSelect, 'id' | 'headRevision' | 'baseBranch'>,
  defaultTargetBranch: string | undefined
) =>
  Effect.gen(function* () {
    const defaultHead = defaultTargetBranch === undefined ? undefined : `origin/${defaultTargetBranch}`

    const [step] = yield* tx
      .select({ baseRevision: stepAttempts.baseRevision, createdAt: stepAttempts.createdAt })
      .from(stepAttempts)
      .where(and(eq(stepAttempts.runId, run.id), eq(stepAttempts.checkout, 'write')))
      .orderBy(asc(stepAttempts.createdAt), asc(stepAttempts.id))
      .limit(1)

    const commandBase = sql<string>`${runVerifications.commandJson}->>'runBase'`

    const [command] = yield* tx
      .select({ runBase: commandBase, createdAt: runVerifications.createdAt })
      .from(runVerifications)
      .where(and(eq(runVerifications.runId, run.id), isNotNull(commandBase)))
      .orderBy(asc(runVerifications.createdAt), asc(runVerifications.id))
      .limit(1)

    if (command !== undefined && (step === undefined || command.createdAt < step.createdAt)) return command.runBase

    // A first Step with no base started from the default branch, as the Runner checks it out.
    if (step !== undefined) return step.baseRevision ?? defaultHead

    // No Step has begun the change: it begins where a first one would start.
    return run.headRevision ?? (run.baseBranch === null ? defaultHead : `origin/${run.baseBranch}`)
  })

/** The open Question a Step is parked on: it waits for the person, holding no slot. */
export const parkedOnQuestion = (q: Pick<Transaction, 'select'>) =>
  q
    .select({ id: questions.id })
    .from(questions)
    .where(
      and(
        eq(questions.runId, stepAttempts.runId),
        eq(questions.status, 'open'),
        eq(questions.stepKey, stepAttempts.stepKey),
        isNotNull(questions.stepAttemptId),
        stepWaitsOnQuestion
      )
    )

const refusals = sql`jsonb_array_elements(
  coalesce(${stepAttempts.launchJson}->'failedToStart', '[]'::jsonb) ||
    coalesce(${stepAttempts.launchJson}->'cannotServe', '[]'::jsonb)
)`

const launchableOn = (runner: Pick<StepClaimant, 'harnesses' | 'defaultHarness'>) => {
  const launchable = [...runner.harnesses, ...(runner.defaultHarness === undefined ? [] : [runner.defaultHarness])]

  return launchable.length === 0 ? sql`false` : inArray(sql`launch.harness`, launchable)
}

/**
 * A Step of an Agent that requires `docker` runs there whatever the Runner's own sandbox, one on a subscription login runs
 * in no Environment, and one that applies a change or delivers finished work runs no agent.
 */
const needsEnvironment = (
  launch: ProgramStepLaunch | null,
  harness: string | undefined,
  subscriptionsBlockedBy: PolicyLevel | null
) =>
  launch?.sandbox === undefined &&
  launch?.applyChange === undefined &&
  launch?.finishedWork === undefined &&
  (subscriptionsBlockedBy !== null || launch?.secrets?.includes(claudeSubscriptionVariable) !== true) &&
  harness !== undefined &&
  harnessRunsInVm(harness)

const bringsKeyFor = (harness: string, variables = HarnessKeyVariables) => {
  const keys = sql.join(
    (variables.get(harness) ?? []).map(name => sql`${name}`),
    sql`, `
  )

  return sql`coalesce(${stepAttempts.launchJson}->'secrets' ?| ARRAY[${keys}]::text[], false)`
}

const bringsPiKeyOf = (provider: SQL) => sql`EXISTS (
  SELECT 1
  FROM (VALUES ${sql.join(
    [...PiKeyProviders].map(([name, of]) => sql`(${name}::text, ${of}::text)`),
    sql`, `
  )}) AS key(name, provider)
  WHERE key.provider = ${provider}
    AND ${stepAttempts.launchJson}->'secrets' ? key.name
)`

/**
 * Subscription logins are blocked for the Step, and this Runner has no API key for the Harness and provider it would
 * launch on, as `choiceLack` has it. Reads `launch` and `step_attempts`.
 */
const refusedWithoutKey = (
  input: StepClaimant,
  {
    forcedIntoSrt,
    startedIn,
    requiresSandbox
  }: {
    readonly forcedIntoSrt: SQL
    readonly startedIn: (sandbox: RunSandbox) => SQL | undefined
    readonly requiresSandbox: SQL
  }
) => {
  const keyless = ({ inDocker = false, ...where }: Pick<StepNeeds, 'srt' | 'sandbox'> & { inDocker?: boolean }) => {
    const { signIns, keyOnly } = harnessesThatCanRun(input, {
      ...where,
      keyOnly: { level: 'workspace', secrets: [], inDocker }
    })

    const variables = inDocker ? HarnessKeyVariablesInDocker : HarnessKeyVariables

    const lacking = [...(signIns ?? [])].flatMap(([harness, signIn]) => {
      const without = signIn === 'refused' ? not(bringsKeyFor(harness, variables)) : undefined

      if (harness !== 'pi') return without === undefined ? [] : [and(sql`launch.harness = ${harness}`, without)]

      const provider = sql`split_part(launch.model, '/', 1)`

      return [
        and(
          sql`launch.harness = ${harness}`,
          sql`CASE WHEN strpos(launch.model, '/') > 1
            THEN ${notInArray(provider, [...(keyOnly?.providers.get(harness) ?? [])])} AND NOT ${bringsPiKeyOf(provider)}
            ELSE ${without ?? sql`false`}
          END`
        )
      ]
    })

    return or(...lacking) ?? sql`false`
  }

  const keylessWhere = (chosen: Pick<StepNeeds, 'sandbox'>) =>
    sql`CASE WHEN ${requiresSandbox} THEN ${keyless({ ...chosen, inDocker: true })} ELSE ${keyless(chosen)} END`

  // The level is worked out last, as it reads every Run above.
  return and(
    sql`CASE
      WHEN ${forcedIntoSrt} THEN ${keyless({ srt: true })}
      ${sql.join(
        RunSandboxes.map(sandbox => sql`WHEN ${startedIn(sandbox)} THEN ${keylessWhere({ sandbox })}`),
        sql` `
      )}
      ELSE ${keylessWhere({})}
    END`,
    sql`NOT ${agentStepNeedColumns.finishedWork}`,
    sql`${agentStepNeedColumns.subscriptionsBlockedBy} IS NOT NULL`
  )
}

/**
 * The Step would launch on a Harness that only a subscription it may not use signs in to, as `choiceLack` has it;
 * undefined for a Runner without one. Reads `launch`, `step_attempts` and `work_units`.
 */
const refusedSubscription = (
  q: Pick<Transaction, 'select'>,
  input: StepClaimant,
  {
    forcedIntoSrt,
    startedIn
  }: { readonly forcedIntoSrt: SQL; readonly startedIn: (sandbox: RunSandbox) => SQL | undefined }
) => {
  const ownerUserId = input.vmLogins?.ownerUserId

  const refusedTo = (requestedByUserId: string | null) =>
    [
      ...(harnessesThatCanRun(input, { sandbox: 'vm', login: { requestedByUserId, secrets: [] } }).signIns ?? [])
    ].flatMap(([harness, signIn]) => (signIn === 'refused' ? [harness] : []))

  const refused = refusedTo(null)

  if (refused.length === 0) return undefined
  const refusedToOwner = refusedTo(ownerUserId ?? null)

  const onHarness = refused.map(harness =>
    and(
      sql`launch.harness = ${harness}`,
      not(bringsKeyFor(harness)),
      ownerUserId === undefined || refusedToOwner.includes(harness)
        ? undefined
        : not(requestedBy(q, workUnits.runId, ownerUserId))
    )
  )

  return and(
    sql`${stepAttempts.launchJson}->>'sandbox' IS NULL`,
    sql`NOT ${agentStepNeedColumns.finishedWork}`,
    sql`NOT ${agentStepNeedColumns.onSubscription}`,
    sql`(${forcedIntoSrt}) IS NOT TRUE`,
    input.vmLogins?.onlyForVmRuns === true ? startedIn('vm') : not(startedIn('current') ?? sql`false`),
    or(...onHarness)
  )
}

type AwaitedClaim = Pick<StepClaimant, 'runnerId' | 'carriesOn'>

/** More than a Runner takes a Step again before it follows the agent in it. */
const earlierLeasesKept = 8

/** The leases whose credential the agent of a Step that its Runner takes again may still use. */
const leasesBefore = ({ attempt, unit }: LeasedAgentStep) => {
  const earlier = attempt.launchJson?.earlierLeases ?? []

  return unit.leaseId === null || unit.fencingToken === null
    ? earlier
    : [...earlier, { leaseId: unit.leaseId, fencingToken: unit.fencingToken }].slice(-earlierLeasesKept)
}

const withEarlierLeases = (
  launch: ProgramStepLaunch,
  earlierLeases: ProgramStepLaunch['earlierLeases']
): ProgramStepLaunch => {
  const { earlierLeases: _earlierLeases, ...kept } = launch

  return earlierLeases === undefined || earlierLeases.length === 0 ? kept : { ...kept, earlierLeases }
}

/** Whether the Runner takes again the Step whose agent works on in its Environment. */
export const takesAgain = ({ runnerId, carriesOn = [] }: AwaitedClaim, now: Date) =>
  carriesOn.length === 0
    ? sql<boolean>`false`
    : sql<boolean>`(${and(eq(workUnits.leaseOwnerId, runnerId), inArray(workUnits.id, [...carriesOn]), awaitsItsRunner(now))})`

/** Its own Runner, which says what its Environments hold, holds none for the Step any more. */
const lostItHere = ({ runnerId, carriesOn }: AwaitedClaim) =>
  carriesOn === undefined
    ? sql`false`
    : and(eq(workUnits.leaseOwnerId, runnerId), notInArray(workUnits.id, [...carriesOn]))

const offeredAttempt = (q: Pick<Transaction, 'select'>, input: StepClaimant, now: Date) => {
  const toolless = sql`(${stepAttempts.launchJson}->'untrustedEvidence' IS NOT NULL OR (${stepAttempts.launchJson}->>'toolless')::boolean IS TRUE)`
  const classifierStep = sql`((${stepAttempts.launchJson}->>'toolless')::boolean IS TRUE)`
  const platforms = projectPlatformsOf(input)

  const inProject = (where: SQL | undefined) =>
    existsPerRow(
      q
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.id, workUnits.runId), where))
    )

  const forcedIntoSrt = platforms.includes('macos') ? inProject(sql`${stepPlatform} = 'macos'`) : sql`false`

  const requiresSandbox = sql`${stepAttempts.launchJson}->>'sandbox' IS NOT NULL`

  const startedIn = (sandbox: RunSandbox) =>
    and(not(agentStepNeedColumns.finishedWork), inProject(eq(runs.sandbox, sandbox)))

  const suppliesWhere = (when: SQL | undefined, chosen: StepNeeds) => [
    { when: and(when, classifierStep), supply: harnessesThatCanRun(input, { ...chosen, ...ClassifierNeeds }) },
    { when: and(when, toolless), supply: harnessesThatCanRun(input, { ...chosen, ...JudgementNeeds }) },
    { when: and(when, forcedIntoSrt), supply: harnessesThatCanRun(input, { ...chosen, srt: true }) }
  ]

  // As `stepNeeds` has them, the first that holds.
  const supplies = [
    ...RunSandboxes.flatMap(sandbox => [
      ...suppliesWhere(startedIn(sandbox), { sandbox }),
      { when: startedIn(sandbox), supply: harnessesThatCanRun(input, { sandbox }) }
    ]),
    ...suppliesWhere(undefined, {})
  ]

  const bySupply = (read: (supply: Pick<StepClaimant, 'harnesses' | 'defaultHarness'>) => SQL) =>
    sql`CASE ${sql.join(
      supplies.map(({ when, supply }) => sql`WHEN ${when} THEN ${read(supply)}`),
      sql` `
    )} ELSE ${read(input)} END`

  const refused = or(
    refusedSubscription(q, input, { forcedIntoSrt, startedIn }),
    refusedWithoutKey(input, { forcedIntoSrt, startedIn, requiresSandbox })
  )

  const ownerUserId = input.vmLogins?.ownerUserId
  const recordedLoginsList = input.vmLogins?.recorded ?? []
  const waysInMap = new Map(Object.entries(input.vmLogins?.waysIn ?? {}))

  const vmActive =
    input.vmLogins === undefined
      ? sql`false`
      : and(
          sql`${stepAttempts.launchJson}->>'sandbox' IS NULL`,
          sql`NOT ${agentStepNeedColumns.finishedWork}`,
          sql`NOT ${agentStepNeedColumns.onSubscription}`,
          sql`(${forcedIntoSrt}) IS NOT TRUE`,
          input.vmLogins.onlyForVmRuns === true ? startedIn('vm') : not(startedIn('current') ?? sql`false`)
        )

  const vmWayInCases = HarnessesInVm.flatMap(harness => {
    const ways = waysInMap.get(harness) ?? []
    const hasSub = ways.includes('subscription')
    const hasKey = ways.includes('api_key')

    if (!hasSub && !hasKey) return []
    const ownerCanSub = hasSub && ownerUserId !== undefined && recordedLoginsList.includes(harness)

    return [
      sql`WHEN launch.harness = ${harness} AND ${bringsKeyFor(harness)} THEN 'api_key'::text`,
      ...(ownerCanSub
        ? [
            sql`WHEN launch.harness = ${harness} AND ${requestedBy(q, workUnits.runId, ownerUserId)} THEN 'subscription'::text`
          ]
        : []),
      ...(hasKey ? [sql`WHEN launch.harness = ${harness} THEN 'api_key'::text`] : [])
    ]
  })

  const vmWayIn =
    vmWayInCases.length === 0
      ? sql`NULL::text`
      : sql`CASE WHEN ${vmActive} THEN CASE ${sql.join(vmWayInCases, sql` `)} ELSE NULL::text END ELSE NULL::text END`

  const stepWayInSql = sql`CASE
    WHEN NOT ${agentStepNeedColumns.finishedWork} AND ${agentStepNeedColumns.subscriptionsBlockedBy} IS NOT NULL THEN 'api_key'::text
    ELSE ${vmWayIn}
  END`

  // A released attempt resumes on what it launched; one whose Runner was lost is retried, and chooses again.
  const launchableChoices = sql`
      FROM jsonb_array_elements(
        CASE WHEN ${stepAttempts.startedAt} IS NOT NULL AND ${workUnits.leaseId} IS NULL
          THEN jsonb_build_array(${stepAttempts.launchJson})
          ELSE coalesce(${stepAttempts.launchJson}->'choices', jsonb_build_array(${stepAttempts.launchJson}))
        END
      ) WITH ORDINALITY AS choice(value, place)
      -- As stepChoices reads them.
      LEFT JOIN LATERAL ${refusals} AS refused(value)
        ON choice.value->>'harness' IS NULL
          AND refused.value->>'offDefault' IS NULL
          AND refused.value->>'model' = coalesce(choice.value->>'model', '')
      CROSS JOIN LATERAL (
        SELECT
          coalesce(
            choice.value->>'harness',
            refused.value->>'harness',
            ${bySupply(({ defaultHarness }) => sql`${defaultHarness ?? null}::text`)}
          ) AS harness,
          coalesce(choice.value->>'model', '') AS model
      ) AS launch
      WHERE ${bySupply(launchableOn)}
      AND ${launchesModel({
        providers: sql`${encodeJsonStringSync(input.harnessProviders ?? {})}::jsonb`,
        harness: sql`launch.harness`,
        model: sql`launch.model`
      })}
      ${
        input.disabledModels === undefined || input.disabledModels.length === 0
          ? sql``
          : sql`AND NOT (
              launch.model <> ''
              AND (
                ${inArray(sql`launch.model`, [...input.disabledModels])}
                OR ${inArray(sql`launch.harness || '/' || launch.model`, [...input.disabledModels])}
              )
            )`
      }
      ${refused === undefined ? sql`` : sql`AND NOT (${refused})`}
      AND NOT EXISTS (
        SELECT 1
        FROM ${runnerHarnessHolds}
        WHERE ${runnerHarnessHolds.runnerId} = ${input.runnerId}
          AND ${runnerHarnessHolds.until} > ${now}
          AND ${runnerHarnessHolds.harness} = launch.harness
          AND ${runnerHarnessHolds.model} = launch.model
          AND (
            ${runnerHarnessHolds.wayIn} IS NULL
            OR (${stepWayInSql}) IS NULL
            OR ${runnerHarnessHolds.wayIn} = (${stepWayInSql})
          )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM ${refusals} AS passed(value)
        WHERE passed.value->>'harness' = launch.harness
          AND passed.value->>'model' = launch.model
          AND (passed.value->>'until' IS NULL OR (passed.value->>'until')::timestamptz > ${now.toISOString()}::timestamptz)
      )`

  // As `needsEnvironment` has it, of the choice the claim takes first.
  const needsNoEnvironment = sql`(
    ${requiresSandbox}
    OR ${agentStepNeedColumns.appliesChange}
    OR ${agentStepNeedColumns.finishedWork}
    OR ${agentStepNeedColumns.onSubscription}
    OR ${notInArray(sql`(SELECT launch.harness ${launchableChoices} ORDER BY choice.place LIMIT 1)`, [...HarnessesInVm])}
  )`

  return and(
    sql`${workUnits.kind} = 'agent_step'`,
    sql`${workUnits.status} = 'active'`,
    eq(stepAttempts.status, 'waiting'),
    isNotNull(stepAttempts.deferredName),
    isNull(stepAttempts.captureJson),
    isNull(stepAttempts.waitingFor),
    inPool(input.pool),
    reachedWorkUnit(q, input, true),
    inScope(sql`${stepAttempts.workspaceId}`, input),
    or(isNull(workUnits.leaseExpiresAt), lte(workUnits.leaseExpiresAt, now)),
    or(
      takesAgain(input, now),
      and(
        or(not(awaitsItsRunner(now)), lostItHere(input)),
        notExists(parkedOnQuestion(q)),
        sql`EXISTS (SELECT 1 ${launchableChoices})`
      )
    ),
    or(
      sql`${stepAttempts.launchJson}->>'sandbox' IS NULL`,
      forcedIntoSrt,
      input.sandboxBackends.length === 0
        ? sql`false`
        : inArray(sql`${stepAttempts.launchJson}->>'sandbox'`, [...input.sandboxBackends])
    ),
    or(needsNoEnvironment, unitFitsAfterOutOfMemory(input, 'agents', startedIn('vm'))),
    // None of these runs in `vm`, as `agentStepRunSandbox` says of them.
    not(and(startedIn('vm'), or(requiresSandbox, agentStepNeedColumns.onSubscription, forcedIntoSrt)) ?? sql`false`),
    offeredOutsideEnvironments(input, 'agents', {
      without: input.withoutAgents,
      needsNone: needsNoEnvironment,
      goesOn: inArray(workUnits.id, [...(input.carriesOn ?? [])]),
      startedIn
    }),
    // A Runner from before applyChange would run it as agent work, and push what the agent left.
    input.appliesChanges === true ? undefined : sql`${stepAttempts.launchJson}->'applyChange' IS NULL`,
    // A Runner from before Surfaces would start the agent without them.
    input.bringsUpSurfaces === true ? undefined : sql`${stepAttempts.launchJson}->'surfaces' IS NULL`,
    // A Runner from before held work would run the agent again and complete the Step with its earlier Output.
    input.pushesFinishedWork === true ? undefined : sql`${stepAttempts.launchJson}->'finishedWork' IS NULL`,
    // A Runner from before Repository Profiles would run it without the repository's constraints, hosts and after-merge.
    input.readsProfiles === true ? undefined : isNull(stepAttempts.repoBindingId),
    inProject(platformAmong(stepPlatform, platforms))
  )
}

/** An agent Step of a Run still going, which this Runner can run. */
export const offeredStep = (q: Pick<Transaction, 'select'>, input: StepClaimant, now: Date) =>
  and(
    offeredAttempt(q, input, now),
    notLike(stepAttempts.deferredName, `${experimentStepPrefix}%`),
    claimableRun(q, workUnits.runId, input),
    or(takesAgain(input, now), unpausedRun(workUnits.runId))
  )

/** A completed Run's final Judgement: it moves no Run forward, so it comes after all that does. */
export const offeredFinishedJudgement = (q: Pick<Transaction, 'select'>, input: StepClaimant, now: Date) =>
  and(
    offeredAttempt(q, input, now),
    like(stepAttempts.deferredName, `${judgementPrefix}%`),
    claimableRun(q, workUnits.runId, input, ['completed'])
  )

const captureGivenBack = 'Its Runner gave the capture back before it finished, so it starts again'

/** An isolated Experiment side attempt: claimed only after live work and finished Judgements, while its Experiment runs. */
export const offeredExperimentSideAttempt = (q: Pick<Transaction, 'select'>, input: StepClaimant, now: Date) =>
  and(
    offeredAttempt(q, input, now),
    like(stepAttempts.deferredName, `${experimentStepPrefix}%`),
    claimableRun(q, workUnits.runId, input, [
      'pending',
      'running',
      'blocked',
      'completed',
      'failed',
      'canceled',
      'expired'
    ]),
    exists(
      q
        .select({ id: experiments.id })
        .from(experiments)
        .where(
          and(
            eq(experiments.id, sql`${stepAttempts.launchJson}->'experimentSide'->>'experimentId'`),
            eq(experiments.workspaceId, stepAttempts.workspaceId),
            eq(experiments.status, 'running'),
            isNull(experiments.deletedAt)
          )
        )
    )
  )

export const agentStepsStore = ({
  db,
  noticed,
  objects,
  redactorFor,
  redactorForIn,
  storedFailureSummary,
  similarService
}: StoreContext): AgentStepsStore => ({
  startAgentStep: (lease, launch) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'agent_work')

        const [launched] = yield* tx
          .select({ id: stepAttempts.id })
          .from(stepAttempts)
          .where(and(eq(stepAttempts.runId, run.id), eq(stepAttempts.deferredName, launch.deferredName)))
          .orderBy(asc(stepAttempts.attempt))
          .limit(1)

        if (launched !== undefined) return { stepAttemptId: launched.id }
        const now = yield* currentDate

        const manifest = yield* runManifest(tx, run)
        const declared = declaredSecrets(manifest)
        const undeclared = (launch.secrets ?? []).filter(name => !declared.includes(name))

        if (undeclared.length > 0)
          return yield* new ApplicationError(
            'capability_denied',
            `Step "${launch.step}" names Secrets its Loop does not declare: ${undeclared.join(', ')}`
          )

        if (launch.surfaces !== undefined && launch.surfaces.length > 0) yield* requireCapability(run, 'surfaces')

        if (launch.round !== undefined && (!Number.isSafeInteger(launch.round) || launch.round < 1))
          return yield* new ApplicationError(
            'step_refused',
            `Step "${launch.step}" round must be a positive integer; got ${String(launch.round)}`
          )

        const resolvedAgent = yield* resolveProgramAgentWithProvenance(tx, {
          workspaceId: run.workspaceId,
          teamId: run.teamId ?? undefined,
          pinnedVersionId: run.kitVersionId,
          agent: launch.agentId
        })

        const agent = resolvedAgent?.agent
        const isToolless = agent?.toolless === true && (agent.tools === undefined || agent.tools.length === 0)

        const checkout = isToolless || run.repoBindingId === null ? 'none' : manifestOf(manifest ?? {}).checkout

        // A clean merge is delivered before any conflict of the change is settled.
        if (launch.applyChange !== undefined && launch.mergeTarget !== undefined)
          return yield* new ApplicationError(
            'step_refused',
            `Step "${launch.step}" both merges a target and applies a change; one Step does one of them`
          )

        if (launch.applyChange !== undefined && checkout !== 'write')
          return yield* new ApplicationError(
            'step_refused',
            `Step "${launch.step}" applies a change, which needs a write checkout, and its Loop's checkout is ${checkout}`
          )

        const applyChange =
          launch.applyChange === undefined ? undefined : yield* changeToApply(tx, run, launch.step, launch.applyChange)

        const earlier = yield* earlierRound(tx, run.id, launch.step)
        const earlierLaunch = earlier !== undefined && earlier.launchJson !== null ? earlier.launchJson : undefined
        const loopRound = earlierLaunch?.loopRound ?? launch.round

        const stepAttemptId = createId()
        const attemptNumber = (earlier?.attempt ?? 0) + 1

        const surfaceSkills = yield* Effect.forEach(launch.surfaces ?? [], ref =>
          Effect.map(readDefinitionIn(tx, run.id, ref), definition => definition?.skills ?? [])
        )

        const baseFacts = yield* stepFacts(tx, {
          id: stepAttemptId,
          runId: run.id,
          stepKey: launch.step,
          attempt: attemptNumber,
          agentId: launch.agentId,
          role: launch.role,
          loopRound,
          existingFacts: earlierLaunch?.facts,
          now
        })

        const ruleEvaluation =
          earlierLaunch !== undefined
            ? undefined
            : yield* Effect.gen(function* () {
                const workspaceRules = (yield* listAgentRules(tx, { workspaceId: run.workspaceId })).items

                const teamRules =
                  run.teamId === null
                    ? []
                    : (yield* listAgentRules(tx, { workspaceId: run.workspaceId, teamId: run.teamId })).items

                if (workspaceRules.length === 0 && teamRules.length === 0) return undefined

                const target = {
                  agent: {
                    id: launch.agentId,
                    extendsChain: resolvedAgent?.extendsChain ?? [launch.agentId]
                  },
                  role: launch.role,
                  loop: run.loopId
                }

                // Classification Steps (and any toolless Classifier Step) are never routed by `tag.*` Facts.
                const skipTagFacts = launch.agentId === 'classifier' || isToolless

                // Only run `classify` for Classifiers referenced by conditional rules considered for this Step.
                const referencedClassifiers = new Set<string>()

                if (!skipTagFacts) {
                  for (const rule of [...workspaceRules, ...teamRules]) {
                    if (rule.match.facts === undefined) continue

                    if (!agentRuleMatches(rule.match, target)) continue

                    for (const name of agentRuleClassifierNames(rule.match)) referencedClassifiers.add(name)
                  }
                }

                const classifiedFacts: Record<string, FactValue> = {}
                const classifierRecords: ChoiceRecordClassifier[] = []
                const waitEntries: ClassificationWaitClassifierEntry[] = []
                let pendingWaitingFor: string | null = null

                if (referencedClassifiers.size > 0) {
                  const available = (yield* listClassifiers(tx, {
                    workspaceId: run.workspaceId,
                    ...(run.teamId === null ? undefined : { teamId: run.teamId })
                  })).items

                  const labelsEntry = baseFacts['task.labels']

                  const baseLabels =
                    labelsEntry !== undefined && labelsEntry.status === 'known' && Array.isArray(labelsEntry.value)
                      ? labelsEntry.value
                      : undefined

                  const taskCorrections =
                    run.taskId === null ? undefined : yield* readLatestTaskCorrections(tx, run.taskId)

                  let cachedRootRunCreatedAt: Date | undefined
                  let classifierArmLoaded = false
                  let classifierArm: ClassifierExperimentArmResolution | undefined

                  const getClassifierArm = () =>
                    Effect.gen(function* () {
                      if (classifierArmLoaded) return classifierArm
                      classifierArmLoaded = true

                      const resolvedClassifier = yield* resolveProgramAgentWithProvenance(tx, {
                        workspaceId: run.workspaceId,
                        teamId: run.teamId ?? undefined,
                        pinnedVersionId: run.kitVersionId,
                        agent: 'classifier'
                      })

                      classifierArm = yield* resolveClassifierNeighbourExamplesArmIn(tx, {
                        workspaceId: run.workspaceId,
                        teamId: run.teamId,
                        runId: run.id,
                        taskId: run.taskId,
                        target: {
                          agent: {
                            id: 'classifier',
                            extendsChain: resolvedClassifier?.extendsChain ?? ['classifier']
                          },
                          role: resolvedClassifier?.agent.role ?? 'judge',
                          loop: run.loopId
                        },
                        facts: baseFacts,
                        now
                      })

                      return classifierArm
                    })

                  const getRootRunCreatedAt = () =>
                    Effect.gen(function* () {
                      if (cachedRootRunCreatedAt !== undefined) return cachedRootRunCreatedAt

                      const [root] = yield* tx
                        .select({ createdAt: sql<Date>`(${rootRunCreatedAt(run.id)})` })
                        .from(runs)
                        .where(eq(runs.id, run.id))
                        .limit(1)

                      cachedRootRunCreatedAt = root?.createdAt ?? run.createdAt

                      return cachedRootRunCreatedAt
                    })

                  for (const classifier of available) {
                    if (!referencedClassifiers.has(classifier.name)) continue

                    const correction = taskCorrections?.get(classifier.id)

                    const taskInput =
                      baseLabels === undefined && correction === undefined
                        ? undefined
                        : toClassifyTaskInput(baseLabels ?? [], correction)

                    const modelStage = classifier.stages.find(stage => stage.kind === 'model')
                    const nonModelStages = classifier.stages.filter(stage => stage.kind !== 'model')

                    const precheck =
                      modelStage === undefined
                        ? undefined
                        : classify({ ...classifier, stages: nonModelStages }, baseFacts, taskInput)

                    let stored: Effect.Success<ReturnType<typeof readRunClassificationForStep>> | undefined

                    let exampleIds: readonly string[] = []
                    let inputHash: string | undefined
                    let baseInputHash: string | undefined
                    let headSha: string | undefined
                    let usesDiffExcerpt: boolean | undefined
                    let classificationStepAttemptId: string | undefined
                    let waitOutcome: ClassifierWaitOutcome | undefined
                    let classifierChoiceArm: ReturnType<typeof toClassifierChoiceRecordArm> | undefined

                    if (modelStage === undefined || precheck?.value.status === 'known') {
                      waitOutcome = 'not_needed'
                    } else {
                      const redact = yield* redactorFor(run.id)
                      const activeClassifierArm = yield* getClassifierArm()

                      if (activeClassifierArm !== undefined) {
                        classifierChoiceArm = toClassifierChoiceRecordArm(activeClassifierArm)
                      }

                      const snapshot = yield* classificationInput(tx, run, classifier, {
                        redact,
                        similar: similarService ?? taskSimilarIn(tx),
                        ...(activeClassifierArm === undefined
                          ? undefined
                          : { neighbourExamples: activeClassifierArm.neighbourExamples !== 'off' })
                      })

                      exampleIds = snapshot.exampleIds

                      inputHash = snapshot.inputHash
                      baseInputHash = snapshot.baseInputHash
                      headSha = snapshot.headSha
                      usesDiffExcerpt = modelStage.inputs.includes('work.diff.excerpt')

                      stored = yield* readRunClassificationForStep(tx, {
                        runId: run.id,
                        classifierId: classifier.id,
                        classifierRevision: classifier.revision,
                        inputHash: snapshot.inputHash,
                        baseInputHash: snapshot.baseInputHash,
                        headSha: snapshot.headSha,
                        usesDiffExcerpt
                      })

                      if (stored === undefined) {
                        waitOutcome = 'no_runner'
                      } else if (stored.status === 'tags') {
                        waitOutcome = 'cached'
                      } else if (stored.status === 'unknown') {
                        waitOutcome = stored.unknownReason === 'unsure' ? 'cached' : 'failed'
                      } else if (stored.stepAttemptId === null) {
                        waitOutcome = 'no_runner'
                      } else {
                        classificationStepAttemptId = stored.stepAttemptId

                        const availability = yield* inspectClassificationStepState(tx, {
                          classificationStepAttemptId: stored.stepAttemptId,
                          now,
                          waitingStep: {
                            id: stepAttemptId,
                            createdAt: now,
                            rootRunCreatedAt: yield* getRootRunCreatedAt()
                          }
                        })

                        if (availability === 'running' || availability === 'claimable') {
                          if (pendingWaitingFor === null) pendingWaitingFor = stored.stepAttemptId
                        } else if (availability === 'completed') {
                          stored = yield* readRunClassificationForStep(tx, {
                            runId: run.id,
                            classifierId: classifier.id,
                            classifierRevision: classifier.revision,
                            inputHash: snapshot.inputHash,
                            baseInputHash: snapshot.baseInputHash,
                            headSha: snapshot.headSha,
                            usesDiffExcerpt
                          })
                          waitOutcome = waitedOutcomeForClassification(stored)
                        } else {
                          waitOutcome = availability
                        }
                      }
                    }

                    waitEntries.push({
                      classifierId: classifier.id,
                      classifierName: classifier.name,
                      classifierRevision: classifier.revision,
                      ...(inputHash === undefined ? undefined : { inputHash }),
                      ...(baseInputHash === undefined ? undefined : { baseInputHash }),
                      ...(headSha === undefined ? undefined : { headSha }),
                      ...(usesDiffExcerpt === undefined ? undefined : { usesDiffExcerpt }),
                      ...(exampleIds.length === 0 ? undefined : { exampleIds: [...exampleIds] }),
                      ...(classificationStepAttemptId === undefined ? undefined : { classificationStepAttemptId }),
                      ...(waitOutcome === undefined ? undefined : { waitOutcome }),
                      ...(classifierChoiceArm === undefined ? undefined : { arm: classifierChoiceArm })
                    })

                    const modelResult = modelResultFromRow(classifier, stored)
                    const result = classify(classifier, baseFacts, taskInput, modelResult)

                    classifiedFacts[`tag.${classifier.name}`] = classifierResultToFactValue(result)
                    classifierRecords.push(
                      buildClassifierProvenance(
                        classifier,
                        result,
                        { inputHash, headSha, waitOutcome, exampleIds, arm: classifierChoiceArm },
                        stored
                      )
                    )
                  }
                }

                const evalFacts: FactSnapshot =
                  Object.keys(classifiedFacts).length === 0 ? baseFacts : { ...baseFacts, ...classifiedFacts }

                const profiles = (yield* listModelProfiles(tx, {
                  workspaceId: run.workspaceId,
                  ...(run.teamId === null ? undefined : { teamId: run.teamId })
                })).items

                const hasSkillRule = [...workspaceRules, ...teamRules].some(rule => rule.set.skills !== undefined)

                const providedSkills = hasSkillRule
                  ? new Set(
                      yield* ownerKitSkillNames(tx, {
                        workspaceId: run.workspaceId,
                        teamId: run.teamId ?? undefined
                      })
                    )
                  : undefined

                const applied = resolveAgentRules({
                  target,
                  workspaceRules,
                  teamRules,
                  profiles,
                  facts: evalFacts,
                  baseEffort: agent?.effort,
                  baseSkills: agent?.skills,
                  baseInstructions: agent?.instructions,
                  ...(providedSkills === undefined ? undefined : { providedSkills }),
                  ...(skipTagFacts ? { skipTagFacts: true } : undefined)
                })

                if (applied.rules.length === 0 && !applied.hasConditionalRules) return undefined

                return {
                  applied,
                  facts: evalFacts,
                  classifiers: classifierRecords,
                  waitEntries,
                  waitingFor: pendingWaitingFor
                }
              })

        const ruleResolution = ruleEvaluation?.applied
        const facts = ruleEvaluation?.facts ?? baseFacts
        const classifierRecords = ruleEvaluation?.classifiers ?? []
        const waitingFor = ruleEvaluation?.waitingFor ?? null

        if (ruleResolution !== undefined && ruleResolution.missingProfiles.length > 0)
          return yield* new ApplicationError(
            'model_profile_missing',
            `Model Profile(s) not found for Step "${launch.step}": ${ruleResolution.missingProfiles.join(', ')}.`
          )

        const effectiveAgent =
          ruleResolution === undefined
            ? agent
            : {
                id: launch.agentId,
                ...agent,
                ...(ruleResolution.effort === undefined ? undefined : { effort: ruleResolution.effort }),
                ...(ruleResolution.skills === undefined ? undefined : { skills: ruleResolution.skills }),
                ...(ruleResolution.instructions === undefined
                  ? undefined
                  : { instructions: ruleResolution.instructions })
              }

        const effectiveSkills = earlierLaunch !== undefined ? earlierLaunch.skills : effectiveAgent?.skills

        const frozenInstructions =
          earlierLaunch !== undefined ? earlierLaunch.instructions : ruleResolution?.instructions

        const effectiveInstructions =
          earlierLaunch !== undefined
            ? (earlierLaunch.instructions ?? agent?.instructions)
            : effectiveAgent?.instructions

        const resolved =
          earlierLaunch !== undefined
            ? {
                choices: launchChoices(earlierLaunch),
                domain: earlierLaunch.domain,
                routing: earlierLaunch.routing,
                ruleCandidates: undefined,
                rules: undefined,
                profiles: undefined
              }
            : yield* Effect.gen(function* () {
                const routed = yield* resolveRunStepRouting(tx, {
                  run,
                  agent: effectiveAgent,
                  agentId: launch.agentId,
                  role: launch.role,
                  explicitDomain: launch.domain,
                  ...(isToolless ? { needs: ClassifierNeeds } : undefined)
                })

                const ruleLeftOut: LeftOutChoice[] = []

                if (ruleResolution?.candidates !== undefined) {
                  const policy = yield* loadWorkspaceModelRoutingPolicy(tx, run.workspaceId)

                  const accepted = ruleResolution.candidates.filter(candidate => {
                    if (!choiceNeedsAcceptance(candidate.choice, policy)) return true

                    if (
                      !ruleLeftOut.some(
                        ({ harness, model }) => harness === candidate.choice.harness && model === candidate.choice.model
                      )
                    )
                      ruleLeftOut.push({
                        harness: candidate.choice.harness,
                        ...(candidate.choice.model === undefined ? undefined : { model: candidate.choice.model }),
                        ...(candidate.choice.effort === undefined ? undefined : { effort: candidate.choice.effort }),
                        reason: 'not_accepted'
                      })

                    return false
                  })

                  if (accepted.length > 0) {
                    const ruleResult = yield* routedThatCanRun(
                      launch.agentId,
                      {
                        choices: accepted.map(candidate => candidate.choice),
                        provenance: {
                          ...routed.provenance,
                          source: 'workspace-override',
                          ...(ruleResolution.effort === undefined ? undefined : { effort: ruleResolution.effort })
                        },
                        leftOut: ruleLeftOut
                      },
                      isToolless ? ClassifierNeeds : {}
                    )

                    const remainingCandidates = [...accepted]

                    const runnableCandidates = ruleResult.choices.flatMap(choice => {
                      const matchedIndex = remainingCandidates.findIndex(
                        candidate =>
                          candidate.choice.harness === choice.harness &&
                          candidate.choice.model === choice.model &&
                          candidate.choice.effort === choice.effort
                      )

                      if (matchedIndex === -1) return []
                      const [matched] = remainingCandidates.splice(matchedIndex, 1)

                      return matched === undefined ? [] : [matched]
                    })

                    const usedProfileIds = new Set(
                      runnableCandidates.flatMap(candidate =>
                        candidate.source.kind === 'profile' ? [candidate.source.profileId] : []
                      )
                    )

                    return {
                      choices: ruleResult.choices,
                      domain: ruleResult.provenance.domain,
                      routing: ruleResult.provenance,
                      ruleCandidates: runnableCandidates,
                      rules: ruleResolution.hasConditionalRules ? ruleResolution.evaluatedRules : ruleResolution.rules,
                      profiles: ruleResolution.profiles.filter(profile => usedProfileIds.has(profile.profileId))
                    }
                  }
                }

                const mergedLeftOut: readonly LeftOutChoice[] =
                  ruleLeftOut.length === 0
                    ? routed.leftOut
                    : [
                        ...ruleLeftOut,
                        ...routed.leftOut.filter(
                          entry =>
                            !ruleLeftOut.some(
                              ({ harness, model }) => harness === entry.harness && model === entry.model
                            )
                        )
                      ]

                const result = yield* routedThatCanRun(
                  launch.agentId,
                  { ...routed, leftOut: mergedLeftOut },
                  isToolless ? ClassifierNeeds : {}
                )

                const baseRules =
                  ruleResolution === undefined
                    ? undefined
                    : ruleResolution.hasConditionalRules
                      ? ruleResolution.evaluatedRules
                      : ruleResolution.rules

                const rules =
                  ruleResolution === undefined || baseRules === undefined
                    ? undefined
                    : ruleResolution.candidates !== undefined && ruleLeftOut.length > 0
                      ? baseRules.map(rule =>
                          rule.ruleId === ruleResolution.candidatesRule?.ruleId &&
                          rule.revision === ruleResolution.candidatesRule.revision
                            ? { ...rule, candidatesDropped: true as const }
                            : rule
                        )
                      : baseRules

                return {
                  choices: result.choices,
                  domain: result.provenance.domain,
                  routing: result.provenance,
                  ruleCandidates: undefined,
                  rules,
                  profiles: undefined
                }
              })

        const ruleEffortApplied =
          ruleResolution !== undefined && ruleResolution.effort !== undefined && resolved.ruleCandidates === undefined

        const metadata = run.triggerJson.metadata

        const harnessOverride =
          RuntimeType.isString(metadata.harnessOverride) && metadata.harnessOverride.trim() !== ''
            ? metadata.harnessOverride.trim()
            : undefined

        const modelOverride =
          RuntimeType.isString(metadata.modelOverride) && metadata.modelOverride.trim() !== ''
            ? metadata.modelOverride.trim()
            : undefined

        const hasOverride = harnessOverride !== undefined || modelOverride !== undefined

        if (hasOverride) {
          if (resolved.choices.length === 0)
            return yield* new ApplicationError(
              'step_refused',
              `Cannot apply harness/model override to Step ${launch.step}: no launchable routing choice was resolved`
            )

          if (harnessOverride !== undefined) {
            if (harnessOverride.length > 128 || !new Set<string>(PinnedHarnessIds).has(harnessOverride))
              return yield* new ApplicationError(
                'step_refused',
                `Harness override \`${harnessOverride}\` is not a supported Harness (${PinnedHarnessIds.join(', ')})`
              )

            if (run.sandbox === 'vm' && !harnessRunsInVm(harnessOverride))
              return yield* new ApplicationError(
                'step_refused',
                `Harness override \`${harnessOverride}\` cannot run in \`vm\``
              )
          }

          if (modelOverride !== undefined && modelOverride.length > 128)
            return yield* new ApplicationError(
              'step_refused',
              'Model override must be a non-empty string of at most 128 characters'
            )
        }

        const primaryChoice = resolved.choices[0]

        const baseChoices =
          !hasOverride || primaryChoice === undefined
            ? resolved.choices
            : [
                {
                  ...primaryChoice,
                  ...(harnessOverride === undefined ? undefined : { harness: harnessOverride }),
                  ...(modelOverride === undefined ? undefined : { model: modelOverride })
                }
              ]

        const { domain } = resolved

        const targetAgent = {
          id: launch.agentId,
          extendsChain: resolvedAgent?.extendsChain ?? [launch.agentId]
        }

        const liveArmApplication = yield* Effect.gen(function* () {
          if (hasOverride || waitingFor !== null) return undefined

          if (earlierLaunch !== undefined) {
            if (earlierLaunch.arm === undefined) return undefined

            const vetoRedirect = yield* resolveVetoRedirectForRetryIn(tx, run.workspaceId, earlierLaunch.arm)

            if (vetoRedirect === undefined) return undefined

            const applied = yield* applyLiveTrafficArmIn(tx, {
              workspaceId: run.workspaceId,
              experimentId: vetoRedirect.choiceRecordArm.experimentId,
              arm: vetoRedirect.effectiveArm,
              agent: targetAgent,
              agentId: launch.agentId,
              role: launch.role,
              loop: run.loopId,
              choices: baseChoices,
              routing: resolved.routing,
              ruleCandidates: resolved.ruleCandidates,
              effort: effectiveAgent?.effort,
              skills: effectiveSkills,
              instructions: frozenInstructions,
              ...(isToolless ? { needs: ClassifierNeeds } : undefined)
            })

            return {
              choiceRecordArm:
                applied.armUnavailable === true
                  ? { ...vetoRedirect.choiceRecordArm, unavailableReason: 'arm_unavailable' as const }
                  : vetoRedirect.choiceRecordArm,
              applied
            }
          }

          const liveTraffic = yield* resolveLiveTrafficExperimentIn(tx, {
            workspaceId: run.workspaceId,
            teamId: run.teamId,
            runId: run.id,
            taskId: run.taskId,
            stepKey: launch.step,
            personId: RuntimeType.isString(metadata.requestedByUserId) ? metadata.requestedByUserId : null,
            target: {
              agent: targetAgent,
              role: launch.role,
              loop: run.loopId
            },
            facts,
            now
          })

          if (liveTraffic === undefined) return undefined

          const applied = yield* applyLiveTrafficArmIn(tx, {
            workspaceId: run.workspaceId,
            experimentId: liveTraffic.experimentId,
            arm: liveTraffic.effectiveArm,
            agent: targetAgent,
            agentId: launch.agentId,
            role: launch.role,
            loop: run.loopId,
            choices: baseChoices,
            routing: resolved.routing,
            ruleCandidates: resolved.ruleCandidates,
            effort: effectiveAgent?.effort,
            skills: effectiveSkills,
            instructions: frozenInstructions,
            ...(isToolless ? { needs: ClassifierNeeds } : undefined)
          })

          return {
            choiceRecordArm:
              applied.armUnavailable === true
                ? { ...liveTraffic.choiceRecordArm, unavailableReason: 'arm_unavailable' as const }
                : liveTraffic.choiceRecordArm,
            applied
          }
        })

        const choices = liveArmApplication?.applied.choices ?? baseChoices
        const routing = liveArmApplication?.applied.routing ?? resolved.routing
        const finalRuleCandidates = liveArmApplication?.applied.ruleCandidates ?? resolved.ruleCandidates
        const finalArmSkills = liveArmApplication?.applied.skills ?? effectiveSkills

        const finalSkills =
          surfaceSkills.length === 0
            ? finalArmSkills
            : [...new Set([...(finalArmSkills ?? []), ...surfaceSkills.flat()])]

        const finalFrozenInstructions = liveArmApplication?.applied.instructions ?? frozenInstructions

        const finalEffectiveInstructions =
          liveArmApplication?.applied.instructions !== undefined
            ? liveArmApplication.applied.instructions
            : effectiveInstructions

        const experimentArm =
          liveArmApplication !== undefined
            ? liveArmApplication.choiceRecordArm
            : earlierLaunch !== undefined
              ? earlierLaunch.arm === undefined
                ? undefined
                : (() => {
                    const { unavailableReason: _unavailable, ...rest } = earlierLaunch.arm

                    return rest
                  })()
              : waitingFor !== null
                ? undefined
                : yield* matchLiveExperiment(tx, {
                    workspaceId: run.workspaceId,
                    teamId: run.teamId,
                    target: {
                      agent: targetAgent,
                      role: launch.role,
                      loop: run.loopId
                    },
                    facts
                  })

        const choiceRecord =
          !hasOverride && liveArmApplication === undefined && earlier !== undefined && earlier.choiceRecordJson !== null
            ? freshChoiceRecord(earlier.choiceRecordJson)
            : buildChoiceRecord({
                agentId: launch.agentId,
                resolved:
                  ruleEffortApplied && resolvedAgent !== undefined && effectiveAgent !== undefined
                    ? { ...resolvedAgent, agent: effectiveAgent }
                    : resolvedAgent,
                choices,
                routing,
                hasRunOverride: hasOverride,
                ruleCandidates: hasOverride ? undefined : finalRuleCandidates,
                rules: hasOverride ? undefined : resolved.rules,
                profiles: hasOverride ? undefined : resolved.profiles,
                facts:
                  hasOverride || ruleResolution === undefined || !ruleResolution.hasConditionalRules
                    ? undefined
                    : ruleResolution.readFacts,
                classifiers: hasOverride || classifierRecords.length === 0 ? undefined : classifierRecords,
                arm: experimentArm,
                ruleEffortApplied: hasOverride ? false : ruleEffortApplied
              })

        yield* createAgentStepAttempt(
          tx,
          {
            id: stepAttemptId,
            workspaceId: run.workspaceId,
            teamId: run.teamId,
            ...(run.taskId === null ? undefined : { taskId: run.taskId }),
            runId: run.id,
            stepKey: launch.step,
            sequence: 0,
            // The migrated table has no defaults for these.
            required: true,
            outputRejections: 0,
            reviewEvidenceJson: [],
            attempt: attemptNumber,
            ...(waitingFor === null ? undefined : { waitingFor }),
            status: 'waiting',
            inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
            executionJson: { agent: { id: launch.agentId }, metadata: { role: launch.role } },
            deferredName: launch.deferredName,
            ...(launch.timeoutMillis === undefined || earlier === undefined
              ? undefined
              : { deadlineAt: earlier.deadlineAt }),
            checkout,
            repoBindingId: run.repoBindingId,
            branch: run.branch,
            baseRevision: run.headRevision ?? (run.baseBranch === null ? null : `origin/${run.baseBranch}`),
            launchJson: {
              role: launch.role,
              agentId: launch.agentId,
              ...(launch.questions === undefined ? undefined : { questions: launch.questions }),
              ...(launch.steers === undefined ? undefined : { steers: launch.steers }),
              ...(launch.resourceClass === undefined ? undefined : { resourceClass: launch.resourceClass }),
              ...(loopRound === undefined ? undefined : { loopRound }),
              facts,
              ...choiceLaunch(firstChoice(choices)),
              choices,
              ...(domain === undefined ? undefined : { domain }),
              ...(routing === undefined ? undefined : { routing }),
              ...(experimentArm === undefined ? undefined : { arm: experimentArm }),
              ...recoveryState(earlier?.launchJson ?? null),
              ...(agent?.network === undefined ? undefined : { network: agent.network }),
              ...(agent?.sandbox === undefined ? undefined : { sandbox: agent.sandbox }),
              ...(agent?.webSearch === undefined ? undefined : { webSearch: agent.webSearch }),
              ...(isToolless ? { toolless: true } : undefined),
              ...(agent?.tools === undefined ? undefined : { tools: agent.tools }),
              ...(finalSkills === undefined || finalSkills.length === 0 ? undefined : { skills: finalSkills }),
              ...(finalFrozenInstructions === undefined ? undefined : { instructions: finalFrozenInstructions }),
              ...(launch.secrets === undefined || launch.secrets.length === 0
                ? undefined
                : { secrets: [...launch.secrets] }),
              prompt:
                finalEffectiveInstructions === undefined
                  ? launch.prompt
                  : `${finalEffectiveInstructions}\n\n${launch.prompt}`,
              ...(launch.skill === undefined ? undefined : { skill: launch.skill }),
              outputSchema: launch.outputSchema,
              ...(launch.timeoutMillis === undefined
                ? undefined
                : { timeoutMillis: launch.timeoutMillis, ...carriedBudget(earlier?.launchJson ?? null) }),
              ...(launch.mergeTarget === undefined ? undefined : { mergeTarget: launch.mergeTarget }),
              ...(launch.leavesConflicts === undefined ? undefined : { leavesConflicts: launch.leavesConflicts }),
              ...(applyChange === undefined ? undefined : { applyChange }),
              ...(launch.surfaces === undefined || launch.surfaces.length === 0
                ? undefined
                : { surfaces: launch.surfaces }),
              ...(waitingFor === null
                ? undefined
                : {
                    classificationWait: {
                      startedAt: now.toISOString(),
                      rawPrompt: launch.prompt,
                      ...(hasOverride ? { hasRunOverride: true } : undefined),
                      classifiers: ruleEvaluation?.waitEntries ?? []
                    } satisfies ClassificationWaitState
                  })
            },
            createdAt: now,
            updatedAt: now
          },
          choiceRecord
        )
        yield* insertAgentStepUnit(
          tx,
          {
            id: stepAttemptId,
            workspaceId: run.workspaceId,
            teamId: run.teamId,
            runId: run.id,
            launchJson: launch,
            createdAt: now
          },
          waitingFor !== null && launch.timeoutMillis !== undefined
            ? { wakeAt: toDate(now.getTime() + launch.timeoutMillis) }
            : undefined
        )

        return { stepAttemptId }
      })
    ),
  claimAgentStep: input =>
    Effect.gen(function* () {
      const now = input.now ?? (yield* currentDate)

      const heldWhere = and(
        eq(workUnits.kind, 'agent_step'),
        eq(stepAttempts.status, 'waiting'),
        isNull(stepAttempts.captureJson),
        heldByClaim(input, now)
      )

      const offeredWhere = (q: Pick<Transaction, 'select'>) =>
        input.experimentSideAttempt === true
          ? offeredExperimentSideAttempt(q, input, now)
          : input.finishedJudgement === true
            ? offeredFinishedJudgement(q, input, now)
            : offeredStep(q, input, now)

      const unitIds = () =>
        db.select({ id: workUnits.id }).from(workUnits).innerJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))

      if (
        !(yield* anyRow(
          unitIds()
            .where(heldWhere)
            .unionAll(unitIds().where(offeredWhere(db)))
            .limit(1)
        ))
      )
        return undefined

      const claimResult = yield* db.transaction(tx =>
        Effect.gen(function* () {
          const leased = () =>
            tx
              .select({ attempt: stepAttempts, unit: workUnits, takenAgain: takesAgain(input, now) })
              .from(stepAttempts)
              .innerJoin(workUnits, eq(workUnits.id, stepAttempts.id))

          const sizeOf = (
            { attempt, unit }: LeasedAgentStep,
            harness: string | undefined,
            {
              runSandbox,
              subscriptionsBlockedBy
            }: { readonly runSandbox: RunSandbox | null; readonly subscriptionsBlockedBy: PolicyLevel | null }
          ) =>
            needsEnvironment(attempt.launchJson, harness, subscriptionsBlockedBy)
              ? sizeInEnvironment(tx, input, 'agents', {
                  work: { kind: 'agent' },
                  repoBindingId: attempt.repoBindingId,
                  runSandbox,
                  ranOutAtMib: unit.outOfMemoryJson?.memoryMib
                })
              : Effect.undefined

          let ownHolds: Effect.Success<ReturnType<typeof liveHolds>> = []
          let effectiveDisabledModels = input.disabledModels

          const firstOffered = Effect.fnUntraced(function* (turn: ClaimTurn) {
            ownHolds = yield* liveHolds(tx, [input.runnerId], now)

            const candidates = yield* leased()
              .where(offeredWhere(tx))
              .orderBy(
                ...(input.experimentSideAttempt === true
                  ? [asc(workUnits.createdAt), asc(workUnits.id)]
                  : [
                      desc(sql`${takesAgain(input, now)}::int + 0`),
                      ...claimOrderBy(now, turn, claimOverdueSince(now, input))
                    ])
              )
              .limit(20)

            for (const candidateRow of candidates) {
              const candidateLaunch = candidateRow.attempt.launchJson

              const willChoose =
                candidateLaunch !== null &&
                !candidateRow.takenAgain &&
                (candidateRow.attempt.startedAt === null || candidateRow.unit.leaseId !== null)

              if (willChoose) {
                const fleetCheck = yield* runnerMeetsFleetBestForAttempt(tx, {
                  runnerId: input.runnerId,
                  capabilities: input,
                  ownHolds,
                  disabledModels: input.disabledModels,
                  runId: candidateRow.attempt.runId,
                  repoBindingId: candidateRow.attempt.repoBindingId,
                  checkout: candidateRow.attempt.checkout,
                  launch: candidateLaunch,
                  now
                })

                effectiveDisabledModels = fleetCheck.disabledModels

                if (!fleetCheck.allowed) continue
              }

              const [locked] = yield* leased()
                .where(and(eq(stepAttempts.id, candidateRow.attempt.id), offeredWhere(tx)))
                .for('update', { skipLocked: true })
                .limit(1)

              if (locked !== undefined) return locked
            }

            return undefined
          })

          const { held, offered } = yield* heldOrOffered(tx, input, now, {
            held: Effect.suspend(() => Effect.map(leased().where(heldWhere).limit(1), ([step]) => step)),
            offered: firstOffered
          })

          const candidate =
            held ?? (offered === undefined || offered.takenAgain ? offered : yield* retryIfAbandoned(tx, offered, now))

          if (candidate === undefined) return undefined
          const launchJson = candidate.attempt.launchJson

          const choosing = launchJson !== null && candidate.attempt.startedAt === null

          const placed = choosing ? placedStepChoices(launchJson) : []
          const projectPlatform = yield* projectPlatformOf(tx, candidate.attempt)
          const runSandbox = yield* runSandboxOf(tx, candidate.attempt.runId)

          // A Step held already or taken back while its agent works on goes on as it was claimed, whatever was blocked since.
          const subscriptionsBlockedBy =
            held === undefined && offered?.takenAgain !== true
              ? yield* readSubscriptionsBlockedBy(tx, candidate.attempt)
              : (candidate.attempt.launchJson?.subscriptionsBlockedBy ?? null)

          const runnable: HarnessSupply =
            launchJson === null
              ? input
              : harnessesThatCanRun(
                  input,
                  stepNeeds(launchJson, projectPlatform, {
                    sandbox: runSandbox,
                    requestedByUserId: yield* requesterOf(tx, candidate.attempt.runId),
                    subscriptionsBlockedBy
                  })
                )

          const offer = choosing
            ? offeredChoice(
                runnable,
                placed.map(({ choice }) => choice),
                [
                  ...(held === undefined ? ownHolds : yield* liveHolds(tx, [input.runnerId], now)),
                  ...passedOver(launchJson, now)
                ],
                effectiveDisabledModels
              )
            : undefined

          // A hold committed after the select above: the attempt waits for its next claim.
          if (choosing && offer === undefined && held === undefined) return undefined

          if (offered !== undefined && input.carriesOn?.includes(offered.attempt.id) !== true) {
            const { id: workUnitId, runId, stepKey: step } = offered.attempt
            yield* holdUnlessItFits(
              input,
              { workUnitId, runId, step },
              yield* sizeOf(offered, offer?.choice.harness ?? launchJson?.harness, {
                runSandbox,
                subscriptionsBlockedBy
              })
            )
          }

          const budgetMillis = budgetAtClaim(launchJson)
          const earlierLeases = offered?.takenAgain === true ? leasesBefore(offered) : undefined

          const offerPassed =
            launchJson !== null && offer !== undefined ? firstPassedOver(launchJson, placed, offer.skipped) : undefined

          const markArmUnavailable =
            offerPassed !== undefined &&
            (offerPassed.place > 0 || offerPassed.firstPassedOver !== undefined) &&
            launchJson?.arm !== undefined &&
            (launchJson.arm.design === 'paired' ||
              launchJson.arm.design === 'shadow' ||
              launchJson.arm.design === 'split' ||
              launchJson.arm.design === 'canary')

          const claimed =
            held ??
            (yield* Effect.gen(function* () {
              const nextLaunch =
                launchJson === null
                  ? undefined
                  : (() => {
                      const base =
                        offer === undefined
                          ? launchJson
                          : launchedOn(launchJson, offer, placed, runnable.defaultHarness)

                      const withArm =
                        markArmUnavailable && base.arm !== undefined
                          ? { ...base, arm: { ...base.arm, unavailableReason: 'arm_unavailable' as const } }
                          : base

                      return withEarlierLeases(
                        signedInAs(withArm, runnable.signIns, subscriptionsBlockedBy),
                        earlierLeases
                      )
                    })()

              const [attempt] = yield* tx
                .update(stepAttempts)
                .set({
                  ...(nextLaunch === undefined ? undefined : { launchJson: nextLaunch }),
                  startedAt: candidate.attempt.startedAt ?? now,
                  // The budget is for running: a Step queued behind older Runs has spent none of it.
                  ...(candidate.attempt.deadlineAt !== null || budgetMillis === undefined
                    ? undefined
                    : { deadlineAt: toDate(now.getTime() + budgetMillis) }),
                  updatedAt: now
                })
                .where(eq(stepAttempts.id, candidate.attempt.id))
                .returning()

              const unit = yield* leaseWorkUnit(tx, candidate.unit, input, now)

              if (attempt === undefined || unit === undefined) return undefined

              // Strict immutability: write `claim` once; reclaiming keeps any existing `claim`.
              const choiceRecordJson =
                launchJson !== null &&
                offer !== undefined &&
                offerPassed !== undefined &&
                attempt.choiceRecordJson !== null &&
                attempt.choiceRecordJson.claim === undefined
                  ? yield* recordChoiceClaim(tx, {
                      stepAttemptId: attempt.id,
                      claim: buildChoiceClaim({
                        chosenIndex: offerPassed.place,
                        choice: offer.choice,
                        skipped: offer.skipped,
                        runnerId: input.runnerId,
                        claimedAt: now
                      }),
                      ...(markArmUnavailable ? { markArmUnavailable: true } : undefined)
                    })
                  : attempt.choiceRecordJson

              return { attempt: { ...attempt, choiceRecordJson }, unit }
            }))

          if (claimed === undefined) return undefined
          const { attempt, unit } = claimed

          if (isExperimentSideAttempt(attempt)) yield* markExperimentSideAttemptRunningIn(tx, attempt.id, now)
          const launch = attempt.launchJson
          const harness = launch?.harness

          if (launch === null || harness === undefined) return undefined
          const [run] = yield* tx.select().from(runs).where(eq(runs.id, attempt.runId)).limit(1)

          if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')

          const [repoBinding] =
            attempt.repoBindingId === null
              ? []
              : yield* tx.select().from(repoBindings).where(eq(repoBindings.id, attempt.repoBindingId)).limit(1)

          const handoff = yield* tx
            .select({
              attempt: stepAttempts.attempt,
              kind: workSessionUpdates.kind,
              content: workSessionUpdates.content
            })
            .from(workSessionUpdates)
            .innerJoin(stepAttempts, eq(stepAttempts.id, workSessionUpdates.stepAttemptId))
            .where(
              and(
                eq(stepAttempts.runId, attempt.runId),
                eq(stepAttempts.stepKey, attempt.stepKey),
                lte(stepAttempts.attempt, attempt.attempt)
              )
            )
            .orderBy(asc(workSessionUpdates.createdAt), asc(workSessionUpdates.id))

          const [asked] = yield* tx
            .select({ prompt: questions.prompt, answerJson: questions.answerJson })
            .from(questions)
            .where(
              and(
                eq(questions.runId, attempt.runId),
                eq(questions.stepKey, attempt.stepKey),
                isNotNull(questions.stepAttemptId),
                agentAsked
              )
            )
            .orderBy(desc(questions.createdAt))
            .limit(1)

          const [written] = yield* tx
            .select({
              sequence: sql<number>`coalesce(${transcriptEntries.runnerSequence}, ${transcriptEntries.sequence})`
            })
            .from(transcriptEntries)
            .where(
              and(
                eq(transcriptEntries.stepAttemptId, attempt.id),
                or(
                  isNotNull(transcriptEntries.runnerSequence),
                  sql`coalesce(${transcriptEntries.eventJson}->>'kind', '') <> 'terminal_opened'`
                )
              )
            )
            .orderBy(desc(sql`coalesce(${transcriptEntries.runnerSequence}, ${transcriptEntries.sequence})`))
            .limit(1)

          const judge = isJudgement(attempt)
          const classifierJob = isClassifierStep(attempt)
          const sideJob = isExperimentSideAttempt(attempt)
          const intent = judge || classifierJob || sideJob ? undefined : yield* intentBriefIn(tx, run.id)

          const runBaseRevision = yield* runBaseRevisionIn(tx, run, repoBinding?.defaultTargetBranch)

          const baselineBranch =
            repoBinding === undefined
              ? undefined
              : yield* baselineBranchIn(tx, { runId: run.id, repoBindingId: repoBinding.id })

          const claimedPlatform = yield* projectPlatformOf(tx, attempt)
          const expected = yield* sizeOf(claimed, harness, { runSandbox: run.sandbox, subscriptionsBlockedBy })

          return {
            attempt,
            unit,
            launch: { ...withoutBlockedSubscription(launch), harness },
            run,
            ...(repoBinding === undefined ? undefined : { repoBinding }),
            handoff,
            // Steers are for the agents doing the Run's work; a judge, a classifier, a base sync or a side job reads only its brief.
            steering:
              judge || classifierJob || sideJob || launch.finishedWork === true
                ? []
                : yield* takeQueuedSteers(
                    tx,
                    attempt.runId,
                    { stepAttemptId: attempt.id, leaseId: unit.leaseId },
                    { leaves: isBaseSync(attempt) || isChangeApply(attempt) || launch.steers === 'leave' }
                  ),
            ...(asked === undefined
              ? undefined
              : {
                  lastQuestion: {
                    prompt: asked.prompt,
                    ...(asked.answerJson === null ? undefined : { answer: asked.answerJson.value })
                  }
                }),
            ...(written?.sequence == null ? undefined : { transcriptSequence: written.sequence }),
            ...(intent === undefined ? undefined : { intent }),
            ...(runBaseRevision === undefined ? undefined : { runBaseRevision }),
            ...(baselineBranch === undefined ? undefined : { baselineBranch }),
            ...(claimedPlatform === null ? undefined : { projectPlatform: claimedPlatform }),
            ...(expected === undefined ? undefined : { expected })
          }
        })
      )

      // Queue paired/shadow side attempts AFTER the claim transaction commits so lock order stays
      // `experiments -> step_attempts -> work_units -> runs -> experiment_side_attempts`.
      const claimArm = claimResult?.attempt.launchJson?.arm

      if (
        claimResult !== undefined &&
        input.deferExperimentSideEnqueue !== true &&
        !isExperimentSideAttempt(claimResult.attempt) &&
        (claimArm?.design === 'paired' || claimArm?.design === 'shadow') &&
        (claimResult.attempt.briefJson !== null ||
          claimResult.attempt.launchJson?.contextPackId !== undefined ||
          claimResult.run.taskId === null)
      ) {
        yield* enqueueLiveExperimentSideAttempts(db, {
          stepAttemptId: claimResult.attempt.id,
          now
        }).pipe(
          Effect.catch(error =>
            Effect.logWarning('experiment_paired.enqueue_after_claim_failed', {
              stepAttemptId: claimResult.attempt.id,
              experimentId: claimArm.experimentId,
              error: error instanceof Error ? error.message : String(error)
            })
          )
        )
      }

      return claimResult
    }).pipe(noticed),
  heartbeatAgentStep: (lease, leaseDurationSeconds, harnessStarted, usageReading) =>
    Effect.gen(function* () {
      if ((yield* heartbeatLease(db, lease, 'agent_step', leaseDurationSeconds)).settled)
        return { settled: true, outputSubmitted: false, outputMerged: false, questionOpen: false }

      if (harnessStarted !== undefined) {
        const now = yield* currentDate

        const ran = sql`${encodeJsonStringSync({
          harnessRan: true,
          ...(harnessStarted.ranIn === undefined ? undefined : { ranIn: harnessStarted.ranIn }),
          ...(harnessStarted.wayIn === undefined ? undefined : { wayIn: harnessStarted.wayIn })
        })}::jsonb`

        yield* db
          .update(stepAttempts)
          .set({ launchJson: sql`(${stepAttempts.launchJson} - 'earlierLeases') || ${ran}` })
          .where(
            and(
              eq(stepAttempts.id, lease.workUnitId),
              isNotNull(stepAttempts.launchJson),
              sql`(not (${stepAttempts.launchJson} @> ${ran}) OR ${stepAttempts.launchJson} ? 'earlierLeases')`,
              exists(
                db
                  .select({ id: workUnits.id })
                  .from(workUnits)
                  .where(
                    and(
                      eq(workUnits.id, lease.workUnitId),
                      sql`${workUnits.status} = 'active'`,
                      heldLeaseWhere(workUnits, claimOf(lease), now)
                    )
                  )
              )
            )
          )
      }

      if (usageReading !== undefined) {
        const now = yield* currentDate

        const [attempt] = yield* db
          .select({ launchJson: stepAttempts.launchJson })
          .from(stepAttempts)
          .where(eq(stepAttempts.id, lease.workUnitId))
          .limit(1)

        if (attempt !== undefined)
          yield* recordHarnessUsage(db, { runnerId: lease.leaseOwnerId, launch: attempt.launchJson }, usageReading, now)
      }

      const [attempt] = yield* db
        .select({
          outputSubmitted: sql<boolean>`${stepAttempts.submittedOutputJson} IS NOT NULL OR EXISTS (SELECT 1 FROM ${experimentSideAttempts} WHERE ${experimentSideAttempts.stepAttemptId} = ${stepAttempts.id} AND ${experimentSideAttempts.outputJson} IS NOT NULL)`,
          outputMerged: sql<boolean>`COALESCE(${stepAttempts.submittedOutputJson} ->> 'status' = CASE WHEN ${stepAttempts.launchJson} -> 'applyChange' IS NULL THEN 'merged' ELSE 'applied' END, false)`,
          deadlineAt: stepAttempts.deadlineAt,
          hasBudget: sql<boolean>`COALESCE(${stepAttempts.launchJson} ? 'timeoutMillis', false)`,
          questionOpen: sql<boolean>`EXISTS (SELECT 1 FROM ${questions} WHERE ${questions.runId} = ${stepAttempts.runId} AND ${questions.stepAttemptId} = ${stepAttempts.id} AND ${questions.status} = 'open' AND ${stepWaitsOnQuestion})`
        })
        .from(stepAttempts)
        .where(eq(stepAttempts.id, lease.workUnitId))
        .limit(1)

      const beatAt = yield* currentDate

      return {
        settled: false,
        outputSubmitted: attempt?.outputSubmitted ?? false,
        outputMerged: attempt?.outputMerged ?? false,
        questionOpen: attempt?.questionOpen ?? false,
        ...(attempt?.hasBudget === true
          ? { budgetSpent: attempt.deadlineAt !== null && attempt.deadlineAt <= beatAt }
          : undefined)
      }
    }),
  releaseAgentStep: (lease, tokens, ranModel, crashed) =>
    Effect.gen(function* () {
      const [capturing] = yield* db
        .select({ id: stepAttempts.id })
        .from(stepAttempts)
        .where(and(eq(stepAttempts.id, lease.workUnitId), isNotNull(stepAttempts.captureJson)))
        .limit(1)

      // Capturing again under the same attempt would meet the names of the files it already kept.
      if (capturing !== undefined)
        return yield* db.transaction(tx =>
          Effect.gen(function* () {
            const attempt = yield* requireStepLease(tx, lease)
            const unit = yield* requireLease(tx, lease, 'agent_step')

            yield* startNextAttempt(tx, { attempt, unit }, captureGivenBack, yield* currentDate)
          })
        )

      if (tokens !== undefined || ranModel !== undefined)
        yield* db.transaction(tx =>
          Effect.andThen(
            lockExperimentOfSideAttemptIn(tx, lease.workUnitId),
            recordTokens(tx, lease, tokens, ranModel, redactorFor)
          )
        )

      yield* db
        .transaction(tx =>
          Effect.gen(function* () {
            const [attempt] = yield* tx
              .select()
              .from(stepAttempts)
              .where(eq(stepAttempts.id, lease.workUnitId))
              .for('update')
              .limit(1)

            const now = yield* currentDate

            if (attempt?.status === 'waiting') {
              if (crashed?.outOfMemory !== undefined) {
                const unit = yield* requireLease(tx, lease, 'agent_step')
                yield* forgetLostOutput(tx, attempt, now)
                const failure = yield* recordOutOfMemory(tx, unit, crashed.outOfMemory, now)

                if (failure !== undefined) {
                  yield* settleAgentStep(tx, attempt, { status: 'failed', reason: failure, code: 'out_of_memory' }, now)

                  return stepSettlementFollowUpOf(attempt)
                }
              } else if (crashed?.environmentLost === true) {
                const unit = yield* requireLease(tx, lease, 'agent_step')
                const failure = yield* environmentLost(tx, { attempt, unit }, now)

                if (failure !== undefined) {
                  const reason = yield* storedFailureSummary(
                    attempt.runId,
                    `${failure}. The last time: ${crashed.reason}`
                  )

                  yield* settleAgentStep(tx, attempt, { status: 'failed', reason }, now)

                  return stepSettlementFollowUpOf(attempt)
                }
              }

              yield* stopBudgetClockOnPark(tx, attempt, now)
            }

            yield* releaseLeaseIn(tx, lease, 'agent_step')

            return undefined
          })
        )
        .pipe(
          Effect.tap(followUp => runStepSettlementFollowUp(db, followUp)),
          Effect.asVoid,
          noticed
        )
    }),
  leaveAgentStep: lease =>
    db.transaction(tx =>
      Effect.gen(function* () {
        yield* requireStepLease(tx, lease)
        const now = yield* currentDate

        yield* tx
          .update(stepAttempts)
          .set({ launchJson: sql`${stepAttempts.launchJson} || '{"harnessRan": true, "ranIn": "vm"}'::jsonb` })
          .where(and(eq(stepAttempts.id, lease.workUnitId), isNotNull(stepAttempts.launchJson)))
        yield* tx
          .update(workUnits)
          .set({ leaseExpiresAt: now, lastHeartbeatAt: now, updatedAt: now })
          .where(eq(workUnits.id, lease.workUnitId))
      })
    ),
  recordCheckpoint: (lease, checkpoint) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const attempt = yield* requireStepLease(tx, lease)

        yield* recordCheckpoint(tx, attempt, checkpoint, yield* currentDate)
      })
    ),
  askAboutRefusedPush: (lease, refused) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          yield* lockMissionEventWaitsIn(tx, lease)
          yield* askAboutRefusedPushIn(tx, yield* requireStepLease(tx, lease), refused, yield* currentDate)
        })
      )
      .pipe(noticed),
  resumePoint: lease =>
    Effect.gen(function* () {
      const point = yield* db.transaction(tx =>
        Effect.flatMap(requireStepLease(tx, lease), attempt => resumePoint(tx, attempt))
      )

      if (point === undefined) return undefined
      const { session, sessionFile, ...workspace } = point

      if (session === undefined || sessionFile === undefined || objects === undefined) return workspace

      const { url, headers } = yield* objects.presignGet(sessionFile.objectKey, {
        contentType: sessionFile.contentType,
        expiresIn: sessionUrlSeconds
      })

      return { ...workspace, session: { ...session, url, ...(headers === undefined ? undefined : { headers }) } }
    }),
  settledCheckpoints: runnerId => settledCheckpoints(db, runnerId, 100),
  forgetCheckpoints: (runnerId, stepAttemptIds) => forgetCheckpoints(db, runnerId, stepAttemptIds),
  pendingSteers: stepAttemptId => pendingSteers(db, stepAttemptId),
  recordSteerDelivery: input => recordSteerDelivery(db, input),
  completeAgentStep: (lease, reported) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          // Lock a side attempt's Experiment before step_attempts/work_units to match stopExperiment's lock order.
          yield* lockExperimentOfSideAttemptIn(tx, lease.workUnitId)

          // A Harness that failed to start reports what it spent, but it ran no agent.
          yield* recordTokens(tx, lease, reported.tokens, reported.ranModel, redactorFor, {
            harnessRan:
              reported.status !== 'failed' ||
              (reported.harnessHold?.reason !== 'failed_to_start' && reported.harnessStarted !== false)
          })

          const [current] = yield* tx
            .select({ status: stepAttempts.status })
            .from(stepAttempts)
            .where(eq(stepAttempts.id, lease.workUnitId))
            .limit(1)

          // Whichever settles first wins; a later report for a settled Step adds only its tokens and usage reading.
          if (reported.usageReading !== undefined) {
            const [forUsage] = yield* tx
              .select({ launchJson: stepAttempts.launchJson })
              .from(stepAttempts)
              .where(eq(stepAttempts.id, lease.workUnitId))
              .limit(1)

            if (forUsage !== undefined)
              yield* recordHarnessUsage(
                tx,
                { runnerId: lease.leaseOwnerId, launch: forUsage.launchJson },
                reported.usageReading,
                yield* currentDate
              )
          }

          if (current !== undefined && current.status !== 'waiting') return
          const attempt = yield* requireStepLease(tx, lease)
          const now = yield* currentDate

          const hostCause = reported.status === 'failed' ? reported.hostCause : undefined

          const recordHostCause =
            hostCause === undefined
              ? Effect.void
              : recordHostCauseIn(tx, { workUnitId: lease.workUnitId, runnerId: lease.leaseOwnerId, hostCause })

          const outcome =
            reported.status === 'completed'
              ? reported
              : {
                  ...reported,
                  failureSummary: yield* storedFailureSummary(attempt.runId, reported.failureSummary)
                }

          const restart = outcome.status === 'failed' ? outcome.restart : undefined
          const plan = restart === undefined ? undefined : restartPlan(restart, attempt.launchJson)
          const sideAttempt = isExperimentSideAttempt(attempt)

          if (!sideAttempt && outcome.status === 'failed' && plan?.again !== undefined) {
            const next = nextLaunch(attempt.launchJson)

            if (next !== null) {
              // A session in its error state fails again when resumed, so the fresh start keeps only its workspace.
              if (plan.sessionsErrored) yield* forgetFailedSessions(tx, attempt, now, 'forget')

              return yield* startNextAttempt(
                tx,
                { attempt, unit: yield* requireLease(tx, lease, 'agent_step') },
                clipped(plan.again.prefix, outcome.failureSummary),
                now,
                { ...next, ...plan.again.launch },
                plan.again.waitMillis === undefined ? undefined : toDate(now.getTime() + plan.again.waitMillis)
              )
            }
          }

          const harnessHold =
            outcome.status !== 'failed' ? undefined : plan === undefined ? outcome.harnessHold : plan.exhausted.hold

          // A Harness that failed to start never ran the session, so the next attempt may still resume it.
          if (
            outcome.status === 'failed' &&
            harnessHold?.reason !== 'failed_to_start' &&
            outcome.harnessStarted !== false
          )
            yield* forgetFailedSessions(tx, attempt, now, plan?.sessionsErrored === true ? 'forget' : 'keep')

          const failureSummary =
            outcome.status === 'completed'
              ? undefined
              : plan === undefined
                ? outcome.failureSummary
                : clipped(plan.exhausted.prefix, outcome.failureSummary)

          if (!sideAttempt && harnessHold !== undefined && failureSummary !== undefined) {
            const unit = yield* requireLease(tx, lease, 'agent_step')

            const { reason, scope } = harnessHold
            const launched = attempt.launchJson?.harness
            const slowStarts = attempt.launchJson?.slowStarts ?? 0
            const next = nextLaunch(attempt.launchJson)

            // A launch that missed its deadline next to a live session of the same Harness was slow, not broken: one
            // such failure must not hold the Harness from every Step on the Runner (KIT-375).
            // ponytail: two free retries per Step, then it holds as before.
            if (
              reason === 'failed_to_start' &&
              scope !== 'step' &&
              launched !== undefined &&
              next !== null &&
              slowStarts < maxSlowStarts &&
              (yield* harnessLiveOn(tx, lease.leaseOwnerId, launched, attempt.launchJson?.model ?? '', attempt.id, now))
            )
              return yield* startNextAttempt(
                tx,
                { attempt, unit },
                clipped(
                  `${launched} was slow to start while another of its sessions ran on this Runner, so the Step starts again without holding it: `,
                  failureSummary
                ),
                now,
                { ...next, slowStarts: slowStarts + 1 }
              )

            const held =
              scope === 'step'
                ? undefined
                : yield* holdHarness(
                    tx,
                    { runnerId: lease.leaseOwnerId, launch: attempt.launchJson, attemptId: attempt.id },
                    { ...harnessHold, reason },
                    now
                  )

            if (held !== undefined && reason === 'login_refused')
              yield* tellOfRefusedLogin(tx, {
                runnerId: lease.leaseOwnerId,
                harness: held.harness,
                createdAt: held.createdAt,
                summary: failureSummary,
                ...(attempt.launchJson?.wayIn === undefined ? undefined : { wayIn: attempt.launchJson.wayIn })
              })

            // Another Runner may start what failed to start on this one.
            if (held !== undefined && reason === 'failed_to_start')
              return yield* startNextAttempt(tx, { attempt, unit }, heldSummary(held, failureSummary), now)

            // A choice that failed for the Step's own reason, or whose provider would not serve it, is passed over.
            const passed =
              scope === 'step' || held !== undefined ? passOver(attempt.launchJson, harnessHold, held, now) : undefined

            if (passed !== undefined) {
              const failed = `${launchedName(passed.failed)} ${holdReasons[reason]}${held === undefined ? ' for this Step' : ''}`

              const launchable = yield* launchableAt(
                tx,
                {
                  runId: attempt.runId,
                  repoBindingId: attempt.repoBindingId,
                  checkout: attempt.checkout,
                  launch: passed.launch
                },
                lease.leaseOwnerId,
                now
              )

              if (launchable === undefined || (attempt.deadlineAt !== null && launchable >= attempt.deadlineAt)) {
                yield* recordHostCause

                return yield* Effect.flatMap(earlierFailures(tx, attempt), earlier =>
                  settleAgentStep(
                    tx,
                    attempt,
                    {
                      status: 'failed',
                      reason: clipped(
                        `${failed} and the Agent has no choice left, so the Step failed: `,
                        [failureSummary, ...earlier.map(summary => `Before that, ${summary}`)].join(' ')
                      )
                    },
                    now
                  )
                ).pipe(Effect.as(stepSettlementFollowUpOf(attempt)))
              }

              const summary = !passed.untried
                ? clipped(
                    `${failed} and the Agent has no other choice left, so the Step waits until ${launchable.toISOString()} and tries again: `,
                    failureSummary
                  )
                : held === undefined
                  ? clipped(`${failed}, so the Step passes it over: `, failureSummary)
                  : heldSummary(held, failureSummary)

              return yield* startNextAttempt(tx, { attempt, unit }, summary, now, passed.launch)
            }
          }

          if (outcome.status !== 'completed') {
            yield* recordHostCause
            const code = outcome.failureClass ?? plan?.exhausted.code

            // Its Runner saw the budget spent before Kitman's own clock did.
            if (
              outcome.status === 'failed' &&
              code === undefined &&
              hostCause === undefined &&
              harnessHold === undefined &&
              attempt.deadlineAt !== null &&
              attempt.deadlineAt <= now
            ) {
              yield* settleOverrun(tx, attempt, now)

              return stepSettlementFollowUpOf(attempt)
            }

            yield* settleAgentStep(
              tx,
              attempt,
              {
                status: outcome.status,
                reason: failureSummary ?? outcome.failureSummary,
                ...(code === undefined ? undefined : { code })
              },
              now
            )

            return stepSettlementFollowUpOf(attempt)
          }

          const baseSync = isBaseSync(attempt)
          const changeApply = isChangeApply(attempt)

          // The Runner runs no agent for a base sync whose merge needed none, nor for a change it applied cleanly or
          // found already there, so no Output is submitted.
          const ranNoAgent =
            (baseSync && (outcome.cleanSync !== undefined || outcome.unsettledSync !== undefined)) ||
            (changeApply && outcome.appliedChange !== undefined && appliedWithoutAgent(outcome.appliedChange))

          const submitted = sideAttempt
            ? yield* readExperimentSideAttemptOutputIn(tx, attempt.id)
            : (attempt.submittedOutputJson ?? (ranNoAgent ? {} : null))

          if (submitted === null) {
            yield* settleAgentStep(
              tx,
              attempt,
              { status: 'failed', reason: 'The agent finished without submitting its Output' },
              now
            )

            return stepSettlementFollowUpOf(attempt)
          }

          if (
            !sideAttempt &&
            outcome.boundary?.kind === 'change' &&
            outcome.boundary.changedPaths.length > 0 &&
            attempt.launchJson !== null
          )
            yield* tx
              .update(stepAttempts)
              .set({ launchJson: { ...attempt.launchJson, changedPaths: [...outcome.boundary.changedPaths] } })
              .where(eq(stepAttempts.id, attempt.id))

          yield* settleAgentStep(
            tx,
            attempt,
            {
              status: 'completed',
              output: baseSync
                ? withSyncReport(submitted, outcome)
                : changeApply
                  ? withApplyReport(submitted, outcome.appliedChange)
                  : submitted,
              // A dropped merge pushed nothing, so the next Step starts from the branch as the forge has it by then.
              ...(sideAttempt || outcome.revision === undefined || outcome.unsettledSync !== undefined
                ? undefined
                : { revision: outcome.revision }),
              ...(sideAttempt || outcome.boundary === undefined ? undefined : { boundary: outcome.boundary })
            },
            now
          )

          if (
            !sideAttempt &&
            outcome.revision !== undefined &&
            outcome.unsettledSync === undefined &&
            !isClassifierStep(attempt)
          ) {
            const [updatedRun] = yield* tx.select().from(runs).where(eq(runs.id, attempt.runId)).limit(1)

            if (updatedRun !== undefined)
              yield* triggerRunClassificationsIn(tx, updatedRun, {
                now,
                skipDiffInputs: true,
                resolveRedact: () => redactorForIn(tx, updatedRun.id),
                similar: similarService ?? taskSimilarIn(tx)
              })
          }

          return stepSettlementFollowUpOf(attempt)
        })
      )
      .pipe(
        Effect.tap(followUp =>
          followUp !== undefined && ('side' in followUp || 'guardrailRun' in followUp)
            ? runStepSettlementFollowUp(db, followUp)
            : Effect.void
        ),
        Effect.asVoid,
        noticed
      )
})

/**
 * A base sync's Output with only the Runner's catch-up report, merged target and head, never ones the agent wrote. A merge
 * the Runner made cleanly is already committed, so the Runner's account of it stands whatever the agent answered.
 */
const withSyncReport = (
  output: JsonValue,
  runner: {
    readonly catchUp?: CatchUp
    readonly syncedTarget?: string
    readonly cleanSync?: 'up_to_date' | 'merged'
    readonly unsettledSync?: UnsettledSync
    readonly revision?: string
  }
): JsonValue => {
  if (!RuntimeType.isJsonObject(output)) return output
  const { catchUp: _claimed, base: _claimedBase, head: _claimedHead, ...answered } = output

  const withoutAgent =
    runner.unsettledSync !== undefined
      ? { status: 'unsettled', files: [...runner.unsettledSync.files], reason: runner.unsettledSync.reason }
      : runner.cleanSync === undefined
        ? undefined
        : runner.cleanSync === 'up_to_date'
          ? { status: 'up_to_date' }
          : { status: 'merged', settled: [] }

  return {
    ...(withoutAgent ?? answered),
    ...(runner.catchUp === undefined ? undefined : { catchUp: runner.catchUp }),
    ...(runner.syncedTarget === undefined ? undefined : { base: runner.syncedTarget }),
    ...(runner.revision === undefined ? undefined : { head: runner.revision })
  }
}

const appliedWithoutAgent = (applied: RunnerAppliedChange) => applied.status === 'already' || applied.clean

/**
 * An `applyChange` Step's Output as the Runner reports it: what it committed, or that the branch had the change. With
 * no report the agent answered conflict, and its files and reason stand.
 */
const withApplyReport = (output: JsonValue, applied: RunnerAppliedChange | undefined): JsonValue => {
  if (applied === undefined || !RuntimeType.isJsonObject(output)) return output

  if (applied.status === 'already') return { status: 'already' }
  const settled = applied.clean ? [] : Array.isArray(output.settled) ? output.settled : []

  return { status: 'applied', revision: applied.revision, settled }
}

/**
 * The merge revision and recorded head of the merged ChangeRequest `changeRequestId`, which must be of the Run's Team
 * and repository: what the Runner of an `applyChange` Step applies.
 */
const changeToApply = (
  tx: Transaction,
  run: { readonly workspaceId: string; readonly teamId: string | null; readonly repoBindingId: string | null },
  step: string,
  request: { readonly changeRequestId: string; readonly revert?: boolean }
) =>
  Effect.gen(function* () {
    const [changeRequest] = yield* tx
      .select({
        repoBindingId: changeRequests.repoBindingId,
        status: changeRequests.status,
        mergeRevision: changeRequests.mergeRevision,
        providerMetadataJson: changeRequests.providerMetadataJson
      })
      .from(changeRequests)
      .where(
        and(
          eq(changeRequests.id, request.changeRequestId),
          eq(changeRequests.workspaceId, run.workspaceId),
          run.teamId === null ? isNull(changeRequests.teamId) : eq(changeRequests.teamId, run.teamId)
        )
      )
      .limit(1)

    const refused = (why: string) =>
      new ApplicationError(
        'step_refused',
        `Step "${step}" cannot apply ChangeRequest ${request.changeRequestId}: ${why}`
      )

    if (changeRequest === undefined) return yield* refused("it is not in this Run's Team")

    if (changeRequest.repoBindingId !== run.repoBindingId) return yield* refused("it is not of the Run's repository")

    if (changeRequest.status !== 'merged') return yield* refused('it is not merged')

    if (changeRequest.mergeRevision === null)
      return yield* refused('its forge has not said which revision it merged as yet')
    const head = changeRequest.providerMetadataJson.headCommitSha

    return {
      revision: changeRequest.mergeRevision,
      ...(head === undefined ? undefined : { head }),
      ...(request.revert === true ? { revert: true } : undefined)
    }
  })

/**
 * The last attempt of the round before, when `step` is launched to send a refused Output back. A round the control
 * plane may still retry refuses the next one, whose attempt numbers its retries would take.
 */
const earlierRound = (tx: Transaction, runId: string, step: string) =>
  Effect.gen(function* () {
    const [earlier] = yield* tx
      .select({
        attempt: stepAttempts.attempt,
        launchJson: stepAttempts.launchJson,
        choiceRecordJson: stepAttempts.choiceRecordJson,
        deadlineAt: stepAttempts.deadlineAt,
        submitted: runJournalDeferreds.exitJson
      })
      .from(stepAttempts)
      .leftJoin(
        runJournalDeferreds,
        and(eq(runJournalDeferreds.runId, stepAttempts.runId), eq(runJournalDeferreds.name, stepAttempts.deferredName))
      )
      .where(and(eq(stepAttempts.runId, runId), eq(stepAttempts.stepKey, step)))
      .orderBy(desc(stepAttempts.attempt))
      .limit(1)

    if (earlier === undefined) return undefined
    const { submitted, ...attempt } = earlier
    const exit = submitted === null ? Option.none() : yield* Effect.option(decodeJournalExit(submitted))

    if (Option.isNone(exit) || Exit.isFailure(exit.value))
      return yield* new ApplicationError(
        'step_refused',
        `Step "${step}" already has an attempt that submitted no Output, so no other round of it can start`
      )

    return attempt
  })

/** A launch on `choice`, clearing every field an earlier attempt's choice set that this one does not name. */
const withChoice = (launch: ProgramStepLaunch, choice: AgentChoice) => {
  const {
    harness: _harness,
    model: _model,
    effort: _effort,
    effortIgnored: _ignored,
    offDefault: _offDefault,
    skipped: _skipped,
    launchedChoice: _launched,
    firstPassedOver: _first,
    ranModel: _ranModel,
    harnessRan: _harnessRan,
    ranIn: _ranIn,
    wayIn: _wayIn,
    subscriptionsBlockedBy: _blockedBy,
    earlierLeases: _earlierLeases,
    ...kept
  } = launch

  const arm =
    kept.arm === undefined
      ? undefined
      : (() => {
          const { unavailableReason: _unavailable, ...rest } = kept.arm

          return rest
        })()

  return {
    ...kept,
    ...(arm === undefined ? undefined : { arm }),
    ...choiceLaunch(choice)
  }
}

const launchedOn = (
  launch: ProgramStepLaunch,
  { choice, skipped }: { readonly choice: AgentChoice; readonly skipped: readonly SkippedChoice[] },
  placed: ReturnType<typeof placedStepChoices>,
  defaultHarness: string | undefined
): ProgramStepLaunch => {
  const { place, firstPassedOver: first } = firstPassedOver(launch, placed, skipped)

  return {
    ...withChoice(launch, choice),
    ...(choice.harness === defaultHarness ? undefined : { offDefault: true }),
    ...(skipped.length === 0 ? undefined : { skipped }),
    launchedChoice: place,
    ...(first === undefined ? undefined : { firstPassedOver: first })
  }
}

/**
 * `launch` with how its Harness signs in to this Runner and the level that blocks subscription logins for it, whatever an
 * earlier lease of the attempt used.
 */
const signedInAs = (
  { wayIn: _earlier, subscriptionsBlockedBy: _blockedBy, ...launch }: ProgramStepLaunch,
  signIns: HarnessSupply['signIns'],
  subscriptionsBlockedBy: PolicyLevel | null
): ProgramStepLaunch => {
  const signIn = launch.harness === undefined ? undefined : signIns?.get(launch.harness)

  return {
    ...launch,
    ...(signIn === undefined || signIn === 'refused' ? undefined : { wayIn: signIn }),
    ...(subscriptionsBlockedBy === null ? undefined : { subscriptionsBlockedBy })
  }
}

/** `launch` as its Runner gets it: with no subscription token among its Secrets while those are blocked for it. */
const withoutBlockedSubscription = (launch: ProgramStepLaunch): ProgramStepLaunch =>
  launch.subscriptionsBlockedBy === undefined || launch.secrets === undefined
    ? launch
    : { ...launch, secrets: launch.secrets.filter(name => name !== claudeSubscriptionVariable) }

/** A new attempt's launch: its first choice until a Runner claims it, with only the Step's slow starts still counted. */
export const retryLaunch = (launch: ProgramStepLaunch | null) => (launch === null ? null : freshLaunch(launch))

const freshLaunch = (launch: ProgramStepLaunch): ProgramStepLaunch => {
  const {
    failedToStart: _failed,
    cannotServe: _refused,
    loginRestarts: _restarts,
    setupPromptRestarts: _promptRestarts,
    forgeRestarts: _forgeRestarts,
    harnessErrorRestarted: _errorRestarted,
    finishedWork: _finished,
    ...fresh
  } = withChoice(launch, firstChoice(launchChoices(launch)))

  return fresh
}

/**
 * What a retry and a send-back round keep: the choices it passes over, the free starts it has used and which choices
 * had their fresh start after an error state.
 */
const recoveryState = (launch: ProgramStepLaunch | null) => ({
  ...(launch?.failedToStart === undefined ? undefined : { failedToStart: launch.failedToStart }),
  ...(launch?.cannotServe === undefined ? undefined : { cannotServe: launch.cannotServe }),
  ...(launch?.loginRestarts === undefined ? undefined : { loginRestarts: launch.loginRestarts }),
  ...(launch?.setupPromptRestarts === undefined ? undefined : { setupPromptRestarts: launch.setupPromptRestarts }),
  ...(launch?.forgeRestarts === undefined ? undefined : { forgeRestarts: launch.forgeRestarts }),
  ...(launch?.slowStarts === undefined ? undefined : { slowStarts: launch.slowStarts }),
  ...(launch?.harnessErrorRestarted === undefined ? undefined : { harnessErrorRestarted: launch.harnessErrorRestarted })
})

const nextLaunch = (launch: ProgramStepLaunch | null) => {
  const next = retryLaunch(launch)

  return next === null ? next : { ...next, ...recoveryState(launch) }
}

/** The launch that passes over what `launch` ran on, and whether a choice is left to try. */
const passOver = (
  launch: ProgramStepLaunch | null,
  hold: Omit<HarnessHold, 'reason'> & { readonly reason: PassOverReason },
  held: HeldHarness | undefined,
  now: Date
) => {
  if (launch?.harness === undefined) return undefined
  const { reason } = hold
  const failed = { harness: launch.harness, model: launch.model ?? '' }
  const refused = { ...failed, ...(refusedOffDefault(launch, failed) ? { offDefault: true as const } : undefined) }
  const failedToStart = [...(launch.failedToStart ?? []), ...(reason === 'failed_to_start' ? [refused] : [])]
  const until = reason === 'out_of_quota' ? knownReset(hold, held, now) : undefined

  const cannotServe = [
    ...(launch.cannotServe ?? []).filter(each => each.harness !== failed.harness || each.model !== failed.model),
    ...(reason === 'failed_to_start'
      ? []
      : [{ ...refused, reason, ...(until === undefined ? undefined : { until: until.toISOString() }) }])
  ]

  const next = {
    ...freshLaunch(launch),
    ...(failedToStart.length === 0 ? undefined : { failedToStart }),
    ...(cannotServe.length === 0 ? undefined : { cannotServe })
  }

  return { failed, untried: hasUntriedChoice(next, now), launch: next }
}

/**
 * The model a session named as it may be stored: none when it is no bare model identifier, holds one of the Run's
 * Secrets, or Kitman cannot check it for them.
 */
const storedRanModel = (redactorFor: StoreContext['redactorFor'], runId: string, reported: string) => {
  const named = reportedModelName(reported)

  return named === undefined
    ? Effect.undefined
    : redactorFor(runId).pipe(
        Effect.match({ onFailure: () => undefined, onSuccess: redact => (redact(named) === named ? named : undefined) })
      )
}

/**
 * Adds what an attempt's Harness reported spending under `lease`, once per lease, even after the attempt settled: the
 * Work Unit keeps the lease it settled under. A report of none leaves earlier counts as they are.
 */
const recordTokens = (
  tx: Transaction,
  lease: ProgramLease,
  tokens: AttemptTokens | undefined,
  ranModel: string | undefined,
  redactorFor: StoreContext['redactorFor'],
  { harnessRan }: { readonly harnessRan: boolean } = { harnessRan: true }
) =>
  Effect.gen(function* () {
    if (tokens === undefined && ranModel === undefined) return

    // The attempt's row comes before its Work Unit in lock order.
    const [locked] = yield* tx
      .select({ runId: stepAttempts.runId })
      .from(stepAttempts)
      .where(eq(stepAttempts.id, lease.workUnitId))
      .for('update')

    const unit = yield* lockWorkUnit(tx, lease, 'agent_step')

    if (!holdsLease(unit, claimOf(lease))) return

    const model =
      ranModel === undefined || locked === undefined
        ? undefined
        : yield* storedRanModel(redactorFor, locked.runId, ranModel)

    let ranModelChanged = false

    if (model !== undefined) {
      const updatedModels = yield* tx
        .update(stepAttempts)
        .set({
          launchJson: sql`jsonb_set(${stepAttempts.launchJson}, '{ranModel}', to_jsonb(${model}::text))`
        })
        .where(
          and(
            eq(stepAttempts.id, lease.workUnitId),
            isNotNull(stepAttempts.launchJson),
            sql`${stepAttempts.launchJson}->>'ranModel' IS DISTINCT FROM ${model}::text`
          )
        )
        .returning({ id: stepAttempts.id })

      ranModelChanged = updatedModels.length > 0
    }

    // What a Runner reports spent comes only from a Harness that started, so it is the attempt's proof that its agent ran.
    if (harnessRan)
      yield* tx
        .update(stepAttempts)
        .set({ launchJson: sql`${stepAttempts.launchJson} || '{"harnessRan": true}'::jsonb` })
        .where(and(eq(stepAttempts.id, lease.workUnitId), isNotNull(stepAttempts.launchJson)))

    const refreshPriceSignalForLateRanModel = () =>
      Effect.gen(function* () {
        if (!ranModelChanged) return

        const [currentAttempt] = yield* tx
          .select()
          .from(stepAttempts)
          .where(eq(stepAttempts.id, lease.workUnitId))
          .limit(1)

        if (
          currentAttempt === undefined ||
          currentAttempt.completedAt === null ||
          currentAttempt.tokensReported !== true
        )
          return

        const now = yield* currentDate

        if (isExperimentSideAttempt(currentAttempt))
          yield* supersedeExperimentSideAttemptPriceSignalIn(tx, currentAttempt, now)
        else yield* supersedeAttemptTokenSignalsIn(tx, currentAttempt, now)
      })

    if (tokens === undefined) {
      yield* refreshPriceSignalForLateRanModel()

      return
    }

    const [updatedTokens] = yield* tx
      .update(stepAttempts)
      .set({
        tokensLease: lease.fencingToken,
        ...(tokens === 'none'
          ? { tokensReported: sql`COALESCE(${stepAttempts.tokensReported}, false)` }
          : {
              tokensReported: true,
              inputTokens: sql`COALESCE(${stepAttempts.inputTokens}, 0) + ${tokens.input}`,
              outputTokens: sql`COALESCE(${stepAttempts.outputTokens}, 0) + ${tokens.output}`,
              cachedTokens: sql`COALESCE(${stepAttempts.cachedTokens}, 0) + ${tokens.cached}`
            })
      })
      .where(
        and(
          eq(stepAttempts.id, lease.workUnitId),
          or(isNull(stepAttempts.tokensLease), sql`${stepAttempts.tokensLease} <> ${lease.fencingToken}`)
        )
      )
      .returning()

    if (updatedTokens !== undefined) {
      if (isExperimentSideAttempt(updatedTokens))
        yield* recordExperimentSideAttemptTokensIn(tx, updatedTokens, yield* currentDate)
      else if (updatedTokens.completedAt !== null)
        yield* supersedeAttemptTokenSignalsIn(tx, updatedTokens, yield* currentDate)
    } else {
      yield* refreshPriceSignalForLateRanModel()
    }
  })

/** A retry's own token columns, so it does not repeat what the attempt it copies spent. */
export const nothingSpent = {
  tokensReported: null,
  inputTokens: null,
  outputTokens: null,
  cachedTokens: null,
  tokensLease: null
}

/** Locks a program's StepAttempt and then its Work Unit, failing unless the attempt waits and `lease` still holds it. */
export const requireStepLease = (tx: Transaction, lease: ProgramLease) =>
  Effect.gen(function* () {
    const [attempt] = yield* tx
      .select()
      .from(stepAttempts)
      .where(eq(stepAttempts.id, lease.workUnitId))
      .for('update')
      .limit(1)

    if (attempt === undefined || attempt.deferredName === null)
      return yield* new ApplicationNotFoundError('StepAttempt not found')

    if (attempt.status !== 'waiting') return yield* staleLease()
    yield* requireLease(tx, lease, 'agent_step')

    return attempt
  })

/**
 * Gives back an agent Step whose Harness never started under the lease, undoing what the claim wrote: the steers it
 * took, and, where it was the attempt's first claim, its start, time budget, choice of Harness and brief.
 */
export const releaseUnstartedStep = (tx: Transaction, lease: ProgramLease) =>
  Effect.gen(function* () {
    const attempt = yield* requireStepLease(tx, lease)
    const unit = yield* releaseUnstartedLease(tx, lease, 'agent_step')
    // Never renewed, the lease still shows when it was granted.
    const claimedAt = unit.lastHeartbeatAt?.getTime()
    const launch = attempt.launchJson
    const budgetMillis = budgetAtClaim(launch)

    const budgeted =
      claimedAt !== undefined &&
      budgetMillis !== undefined &&
      attempt.deadlineAt?.getTime() === claimedAt + budgetMillis

    const firstClaim = claimedAt !== undefined && attempt.startedAt?.getTime() === claimedAt

    yield* tx
      .update(stepAttempts)
      .set({
        ...(budgeted ? { deadlineAt: null } : undefined),
        ...(firstClaim
          ? {
              startedAt: null,
              briefJson: null,
              launchJson: launch === null ? null : withChoice(launch, firstChoice(launchChoices(launch)))
            }
          : undefined),
        updatedAt: yield* currentDate
      })
      .where(eq(stepAttempts.id, attempt.id))
    yield* returnTakenSteers(tx, attempt.runId, { stepAttemptId: attempt.id, leaseId: lease.leaseId })

    return unit
  })

export const overdueAgentStepWhere = (now: Date) =>
  and(sql`${stepAttempts.status} = 'waiting'`, isNotNull(stepAttempts.deadlineAt), lte(stepAttempts.deadlineAt, now))

const settleOverrun = (tx: Transaction, attempt: StepAttempt, now: Date) =>
  Effect.flatMap(spentTime(tx, attempt, now), time =>
    settleAgentStep(
      tx,
      attempt,
      { status: 'failed', reason: overranReason(time), ...(time === undefined ? undefined : { time }) },
      now
    )
  )

export interface SideAutoStopTarget {
  readonly workspaceId: string
  readonly experimentId: string
}

export const sideAutoStopTargetOf = (attempt: {
  readonly workspaceId: string
  readonly launchJson: { readonly experimentSide?: { readonly experimentId: string } } | null
}): SideAutoStopTarget | undefined => {
  const experimentId = attempt.launchJson?.experimentSide?.experimentId

  return experimentId === undefined ? undefined : { workspaceId: attempt.workspaceId, experimentId }
}

export interface StepSettlementFollowUp {
  readonly side?: SideAutoStopTarget | undefined
  readonly guardrailRun?: LiveTrafficGuardrailTarget | undefined
}

const stepSettlementFollowUpOf = (attempt: {
  readonly workspaceId: string
  readonly runId: string
  readonly choiceRecordJson?: { readonly arm?: { readonly design?: string } } | null
  readonly launchJson: {
    readonly experimentSide?: { readonly experimentId: string }
    readonly arm?: { readonly design?: string }
  } | null
}): StepSettlementFollowUp | undefined => {
  const side = sideAutoStopTargetOf(attempt)
  const guardrailRun = liveTrafficGuardrailTargetOf(attempt)

  return side === undefined && guardrailRun === undefined ? undefined : { side, guardrailRun }
}

const runStepSettlementFollowUp = (
  db: Parameters<typeof evaluateGuardrailsForRun>[0],
  followUp: StepSettlementFollowUp | undefined
) =>
  followUp === undefined
    ? Effect.void
    : Effect.gen(function* () {
        if (followUp.side !== undefined) {
          yield* evaluateAutoStopForExperimentIds(db, followUp.side.workspaceId, [followUp.side.experimentId])
        }

        if (followUp.guardrailRun !== undefined) {
          yield* evaluateGuardrailsForRun(db, followUp.guardrailRun.workspaceId, followUp.guardrailRun.runId)
        }
      })

/** Fails each agent Step that ran past its time budget, ending its attempt so its Runner stops the agent. */
export const expireOverdueAgentSteps = (tx: Transaction, now: Date) =>
  Effect.gen(function* () {
    const overdue = yield* tx
      .select()
      .from(stepAttempts)
      .where(overdueAgentStepWhere(now))
      .orderBy(asc(stepAttempts.deadlineAt))
      .for('update', { skipLocked: true })
      .limit(100)

    const sideTargets: SideAutoStopTarget[] = []
    const guardrailRuns: LiveTrafficGuardrailTarget[] = []

    for (const attempt of overdue) {
      yield* settleOverrun(tx, attempt, now)
      const target = sideAutoStopTargetOf(attempt)

      if (target !== undefined) sideTargets.push(target)

      const guardrailTarget = liveTrafficGuardrailTargetOf(attempt)

      if (guardrailTarget !== undefined) guardrailRuns.push(guardrailTarget)
    }

    return { count: overdue.length, sideTargets, guardrailRuns }
  })

/** Locks the agent Steps whose leases lapsed, each followed by its Work Unit. */
export const lockExpiredAgentSteps = (tx: Transaction, now: Date, workspaceIds?: readonly string[]) =>
  workspaceIds !== undefined && workspaceIds.length === 0
    ? Effect.succeed([])
    : tx
        .select({ attempt: stepAttempts, unit: workUnits })
        .from(stepAttempts)
        .innerJoin(workUnits, eq(workUnits.id, stepAttempts.id))
        .where(
          and(
            sql`${workUnits.kind} = 'agent_step' AND ${workUnits.status} = 'active'`,
            lapsedLease(now),
            not(awaitsItsRunner(now)),
            workspaceIds === undefined ? undefined : inArray(workUnits.workspaceId, [...workspaceIds])
          )
        )
        .orderBy(asc(stepAttempts.id))
        .for('update', { skipLocked: true })
        .limit(100)

/** Forgets an Output from the workspace that was lost, as the checkpoint does not have it. Finished work is at its ref. */
const forgetLostOutput = (tx: Transaction, attempt: StepAttempt, now: Date) =>
  attempt.submittedOutputJson === null || attempt.launchJson?.finishedWork === true
    ? Effect.void
    : Effect.asVoid(
        tx
          .update(stepAttempts)
          .set({ submittedOutputJson: null, updatedAt: now })
          .where(eq(stepAttempts.id, attempt.id))
      )

/**
 * Records that the attempt's Environment was lost, for which the attempt goes on elsewhere, and gives why the Step should
 * end instead, when its losses say so.
 */
const environmentLost = (tx: Transaction, { attempt, unit }: LeasedAgentStep, now: Date) =>
  Effect.gen(function* () {
    if (unit.leaseOwnerId === null) return undefined

    yield* forgetLostOutput(tx, attempt, now)

    return yield* recordLoss(tx, lossOf({ attempt, unit }, unit.leaseOwnerId), now, lostEnvironment)
  })

const lossOf = ({ attempt, unit }: LeasedAgentStep, runnerId: string) => ({
  runnerId,
  workspaceId: unit.workspaceId,
  runId: attempt.runId,
  deferredName: attempt.deferredName ?? attempt.stepKey,
  workUnitId: unit.id
})

/**
 * An attempt whose lease ran out lost its Runner: it fails, and a new attempt of the Step starts from the same base
 * revision. A lost Runner uses none of the Step's attempts, but a Step that keeps losing its Runners fails.
 */
export const retryIfAbandoned = (tx: Transaction, { attempt, unit }: LeasedAgentStep, now: Date) =>
  Effect.gen(function* () {
    if (unit.leaseId === null) return { attempt, unit }

    const stopsItsRunners =
      unit.leaseOwnerId === null ? undefined : yield* recordLoss(tx, lossOf({ attempt, unit }, unit.leaseOwnerId), now)

    if (stopsItsRunners !== undefined) {
      yield* settleAgentStep(tx, attempt, { status: 'failed', reason: stopsItsRunners }, now)

      return undefined
    }

    return yield* startNextAttempt(tx, { attempt, unit }, failedRunner, now)
  })

/**
 * Fails the attempt without settling its Step, and starts the Step's next attempt from the same base revision; the
 * Step's deferred stays open for it.
 */
const startNextAttempt = (
  tx: Transaction,
  { attempt, unit }: LeasedAgentStep,
  failureSummary: string,
  now: Date,
  launchJson = nextLaunch(attempt.launchJson),
  notBefore?: Date
) =>
  Effect.gen(function* () {
    // Finished work held for a person stays finished: the next attempt pushes it, and completes with its Output.
    const finished = attempt.launchJson?.finishedWork === true

    const [failedAttempt] = yield* tx
      .update(stepAttempts)
      .set({ status: 'failed', failureSummary: safeFailureSummary(failureSummary), completedAt: now, updatedAt: now })
      .where(eq(stepAttempts.id, attempt.id))
      .returning()

    yield* emitAttemptEndedSignalsIn(
      tx,
      failedAttempt ?? {
        ...attempt,
        status: 'failed',
        failureSummary: safeFailureSummary(failureSummary),
        completedAt: now
      },
      now
    )
    yield* settleWorkUnit(tx, unit.id, 'failed', now)
    yield* failPendingSteers(tx, attempt.id)
    yield* lockRuns(tx, [attempt.runId])
    // The next attempt goes on from the work Kitman asks about, so that Question stays.
    yield* tx
      .update(questions)
      .set({ status: 'cancelled', resolvedAt: now, updatedAt: now })
      .where(and(eq(questions.stepAttemptId, attempt.id), eq(questions.status, 'open'), stepWaitsOnQuestion))
    yield* recordRunDisplays(tx, [attempt.runId], now)

    const retryAttempt = attempt.attempt + 1

    const baseRetryLaunch =
      finished && launchJson !== null ? { ...launchJson, finishedWork: true as const } : launchJson

    const retryLaunchJson =
      baseRetryLaunch === null || baseRetryLaunch.facts === undefined
        ? baseRetryLaunch
        : { ...baseRetryLaunch, facts: withStepAttemptFact(baseRetryLaunch.facts, retryAttempt) }

    const [retry] = yield* createAgentStepAttempt(
      tx,
      {
        ...attempt,
        id: createId(),
        attempt: retryAttempt,
        launchJson: retryLaunchJson,
        captureJson: attempt.captureJson === null ? null : requestedCapture(attempt.captureJson),
        ...nothingSpent,
        retryOfAttemptId: attempt.id,
        status: 'waiting',
        briefJson: null,
        outputRejections: 0,
        failureSummary: null,
        submittedOutputJson: finished ? attempt.submittedOutputJson : null,
        terminalIdempotencyKey: null,
        startedAt: null,
        completedAt: null,
        createdAt: now,
        updatedAt: now
      },
      freshChoiceRecord(attempt.choiceRecordJson)
    )

    if (retry === undefined) return undefined
    const reset = launchJson === null ? undefined : nextReset(launchJson, now)
    const wakeAt = reset === undefined || (notBefore !== undefined && notBefore > reset) ? notBefore : reset

    const [retryUnit] = yield* insertAgentStepUnit(tx, retry, {
      fencingToken: unit.fencingToken,
      wakeAt,
      outOfMemoryJson: unit.outOfMemoryJson
    })

    return retryUnit === undefined ? undefined : { attempt: retry, unit: retryUnit }
  })

/** How long a Harness is held when it reports no end, or an end in the past or implausibly far off. */
const defaultHoldMillis = 30 * 60_000

const longestHoldMillis = 8 * 24 * 60 * 60_000

const plausibleEnd = ({ until }: Pick<HarnessHold, 'until'>, now: Date) => {
  if (until === undefined) return undefined
  const end = toDate(until)

  return end > now && end.getTime() <= now.getTime() + longestHoldMillis ? end : undefined
}

const knownReset = (hold: Pick<HarnessHold, 'until'>, held: HeldHarness | undefined, now: Date) =>
  held === undefined
    ? plausibleEnd(hold, now)
    : held.quotaResetsAt !== null && held.quotaResetsAt > now
      ? held.quotaResetsAt
      : undefined

type HeldHarness = {
  readonly harness: string
  readonly model: string
  readonly wayIn: HarnessWayIn | null
  readonly reason: HarnessHoldReason
  readonly until: Date
  readonly quotaResetsAt: Date | null
}

/** Holds the harness and model `launch` ran on for this Runner; a hold already ending later is kept. */
/** Whether another agent Step that `harness` started with `model` holds a live lease on Runner `runnerId`, as a hold is scoped. */
const harnessLiveOn = (tx: Transaction, runnerId: string, harness: string, model: string, except: string, now: Date) =>
  tx
    .select({ id: workUnits.id })
    .from(workUnits)
    .innerJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))
    .where(
      and(
        eq(workUnits.leaseOwnerId, runnerId),
        sql`${workUnits.status} = 'active'`,
        isNotNull(workUnits.leaseId),
        gt(workUnits.leaseExpiresAt, now),
        isNotNull(stepAttempts.startedAt),
        sql`${workUnits.id} <> ${except}`,
        sql`${stepAttempts.launchJson}->>'harness' = ${harness}`,
        sql`coalesce(${stepAttempts.launchJson}->>'model', '') = ${model}`
      )
    )
    .limit(1)
    .pipe(Effect.map(rows => rows.length > 0))

export const holdHarness = (
  tx: Transaction,
  at: { readonly runnerId: string; readonly launch: ProgramStepLaunch | null; readonly attemptId?: string },
  hold: HarnessHold,
  now: Date
) =>
  Effect.gen(function* () {
    const harness = at.launch?.harness

    if (harness === undefined) return undefined
    const reported = plausibleEnd(hold, now)
    const until = reported ?? toDate(now.getTime() + defaultHoldMillis)
    const quotaResetsAt = hold.reason === 'out_of_quota' ? (reported ?? null) : null
    const model = at.launch?.model ?? ''

    // A refusal with no reset leaves a hold that knows its quota's alone, rather than outlast it.
    const end =
      hold.reason === 'out_of_quota' && reported === undefined
        ? sql`CASE WHEN ${gt(runnerHarnessHolds.quotaResetsAt, now)} THEN ${runnerHarnessHolds.until} ELSE excluded.until END`
        : sql`excluded.until`

    const [held] = yield* tx
      .insert(runnerHarnessHolds)
      .values({
        runnerId: at.runnerId,
        // The Runner's own Workspace: it may have run a Step of a Workspace its owner attached it to.
        workspaceId: sql`(SELECT ${runners.workspaceId} FROM ${runners} WHERE ${runners.id} = ${at.runnerId})`,
        harness,
        model,
        wayIn: at.launch?.wayIn ?? null,
        reason: hold.reason,
        until,
        quotaResetsAt,
        createdAt: now,
        updatedAt: now
      })
      .onConflictDoUpdate({
        target: [runnerHarnessHolds.runnerId, runnerHarnessHolds.harness, runnerHarnessHolds.model],
        set: {
          reason: sql`CASE WHEN ${end} > ${runnerHarnessHolds.until} THEN excluded.reason ELSE ${runnerHarnessHolds.reason} END`,
          until: sql`greatest(${end}, ${runnerHarnessHolds.until})`,
          quotaResetsAt: sql`greatest(excluded.quota_resets_at, ${runnerHarnessHolds.quotaResetsAt})`,
          // PK is (runner_id, harness, model), so concurrent active holds for different way_ins
          // conservatively widen way_in to NULL (holding both) with the latest end time.
          wayIn: sql`CASE
            WHEN ${lte(runnerHarnessHolds.until, now)} THEN excluded.way_in
            WHEN ${runnerHarnessHolds.wayIn} IS DISTINCT FROM excluded.way_in THEN NULL
            ELSE excluded.way_in
          END`,
          createdAt: sql`CASE WHEN ${lte(runnerHarnessHolds.until, now)} THEN excluded.created_at ELSE ${runnerHarnessHolds.createdAt} END`,
          updatedAt: now
        }
      })
      .returning()

    // Record only resets reported by the Harness itself; never the 30-minute stand-in or other hold reasons.
    if (held !== undefined && hold.reason === 'out_of_quota' && reported !== undefined && at.attemptId !== undefined) {
      const trimmedModel = model.trim()

      yield* tx
        .insert(harnessResetEvents)
        .values({
          id: createId(),
          runnerId: at.runnerId,
          workspaceId: held.workspaceId,
          harness,
          model: trimmedModel.length === 0 ? null : trimmedModel,
          reason: hold.reason,
          reportedResetAt: reported,
          reportedAt: now,
          attemptId: at.attemptId
        })
        .onConflictDoNothing()
    }

    if (held !== undefined) {
      const attached = yield* tx
        .select({ workspaceId: runnerWorkspaceAttachments.workspaceId })
        .from(runnerWorkspaceAttachments)
        .where(eq(runnerWorkspaceAttachments.runnerId, at.runnerId))

      const affectedWorkspaces = [...new Set([held.workspaceId, ...attached.map(row => row.workspaceId)])]

      yield* wakeStepsWaitingOnClassificationSweepIn(tx, now, affectedWorkspaces)
    }

    return held satisfies HeldHarness | undefined
  })

const holdReasons: Record<PassOverReason, string> = {
  out_of_quota: 'is out of quota',
  rate_limited: 'is rate limited',
  login_refused: 'had its login refused',
  failed_to_start: 'failed to start',
  harness_error: 'stopped in its error state'
}

const launchedName = ({ harness, model }: { readonly harness: string; readonly model: string }) =>
  `${harness}${model === '' ? '' : ` with model ${model}`}`

/** A StepAttempt's summary holds 4000 characters, so the Runner's part is clipped to fit. */
const clipped = (prefix: string, runnerSummary: string) => `${prefix}${runnerSummary}`.slice(0, 4000)

const maxLoginRestarts = 3

const maxSetupPromptRestarts = 2

export const maxForgeRestarts = 5

/** The wait before the fresh start that follows `restarts` others after a fetch that failed: twice as long each time. */
export const forgeRestartWait = (restarts: number) => 60_000 * 2 ** restarts

/** How a failure reads once `restarts` fresh starts did not get past a fetch that failed. */
export const unfetchedAgain = (restarts: number) =>
  `The Runner could not fetch the repository again after ${restarts} fresh starts: `

/**
 * How Kitman starts a Step again for `restart`, and how its failure reads once those fresh starts are used up. What
 * fresh starts did not get past after an error or a lost login is the Step's own, which passes the choice over.
 */
type RestartPlan = {
  /** The Harness left its sessions in their error state, so neither a fresh start nor a Retry resumes them. */
  readonly sessionsErrored: boolean
  readonly again?: {
    readonly prefix: string
    readonly launch: Partial<ProgramStepLaunch>
    readonly waitMillis?: number
  }
  readonly exhausted: {
    readonly prefix: string
    readonly hold: { readonly reason: 'harness_error' | 'login_refused'; readonly scope: 'step' } | undefined
    /** The error class the Step's failure carries as its code once restarting is spent. */
    readonly code?: 'ForgeUnreachable'
  }
}

const restartPlan = (restart: StepRestart, launch: ProgramStepLaunch | null): RestartPlan => {
  switch (restart.reason) {
    case 'harness_error': {
      const erroredOn = launchedChoice(launch)
      const restarted = launch?.harnessErrorRestarted ?? []
      const freshStartUsed = erroredOn !== undefined && restarted.some(sameChoice(erroredOn))

      return {
        sessionsErrored: true,
        ...(erroredOn === undefined || freshStartUsed
          ? undefined
          : {
              again: {
                prefix: 'The Harness stopped in its error state, so Kitman started the Step again: ',
                launch: { harnessErrorRestarted: [...restarted, erroredOn] }
              }
            }),
        exhausted: {
          prefix: freshStartUsed
            ? 'The Harness stopped in its error state again after a fresh start: '
            : 'The Harness stopped in its error state: ',
          hold: { reason: 'harness_error', scope: 'step' }
        }
      }
    }

    case 'setup_prompt': {
      const restarts = launch?.setupPromptRestarts ?? 0

      return {
        sessionsErrored: false,
        ...(restarts >= maxSetupPromptRestarts
          ? undefined
          : {
              again: {
                prefix:
                  'The Harness stopped at a prompt Kitman answers before launch, so Kitman started the Step again: ',
                launch: { setupPromptRestarts: restarts + 1 }
              }
            }),
        exhausted: {
          prefix: `The Harness stopped at a prompt Kitman answers before launch again after ${restarts} fresh starts: `,
          hold: undefined
        }
      }
    }

    case 'forge_unreachable': {
      const restarts = launch?.forgeRestarts ?? 0

      return {
        sessionsErrored: false,
        ...(restarts >= maxForgeRestarts
          ? undefined
          : {
              again: {
                prefix: 'The Runner could not fetch the repository, so Kitman started the Step again: ',
                launch: { forgeRestarts: restarts + 1 },
                waitMillis: forgeRestartWait(restarts)
              }
            }),
        exhausted: {
          prefix: unfetchedAgain(restarts),
          hold: undefined,
          code: 'ForgeUnreachable'
        }
      }
    }

    case 'login_revoked': {
      const restarts = launch?.loginRestarts ?? 0

      return {
        sessionsErrored: false,
        ...(restarts >= maxLoginRestarts
          ? undefined
          : {
              again: {
                prefix: 'The Harness lost its login while it ran, so Kitman started the Step again: ',
                launch: { loginRestarts: restarts + 1 }
              }
            }),
        exhausted: {
          prefix: `The Harness lost its login again after ${restarts} fresh starts: `,
          hold: { reason: 'login_refused', scope: 'step' }
        }
      }
    }
  }
}

/** The choice `launch` ran on; `model` is `''` for the Harness's own. */
const launchedChoice = (launch: ProgramStepLaunch | null) =>
  launch?.harness === undefined ? undefined : { harness: launch.harness, model: launch.model ?? '' }

const sameChoice =
  (choice: { readonly harness: string; readonly model: string }) =>
  (other: { readonly harness: string; readonly model: string }) =>
    other.harness === choice.harness && other.model === choice.model

const maxSlowStarts = 2

/** Why the Step's earlier attempts at other choices failed, latest first; a restart on the same choice is left out. */
const earlierFailures = (
  tx: Transaction,
  attempt: { runId: string; stepKey: string; attempt: number; launchJson: { harness?: string; model?: string } | null }
) =>
  Effect.map(
    tx
      .select({ failureSummary: stepAttempts.failureSummary, launchJson: stepAttempts.launchJson })
      .from(stepAttempts)
      .where(
        and(
          eq(stepAttempts.runId, attempt.runId),
          eq(stepAttempts.stepKey, attempt.stepKey),
          lte(stepAttempts.attempt, attempt.attempt - 1),
          isNotNull(stepAttempts.failureSummary)
        )
      )
      .orderBy(desc(stepAttempts.attempt)),
    rows =>
      rows.flatMap(row =>
        row.failureSummary === null ||
        (row.launchJson?.harness === attempt.launchJson?.harness && row.launchJson?.model === attempt.launchJson?.model)
          ? []
          : [row.failureSummary]
      )
  )

const heldSummary = (held: HeldHarness, runnerSummary: string) =>
  clipped(
    `${launchedName(held)} ${holdReasons[held.reason]}, so this Runner holds it until ${held.until.toISOString()}: `,
    runnerSummary
  )
