import { parseConstraint } from '@kitman/oversight'
import {
  actorEntities,
  actorOfRunEvent,
  agentChoices,
  CommandResult,
  commandTextLimit,
  createId,
  decodeJournalExit,
  deployCommandName,
  DeployOutcome,
  deployScriptStatus,
  changeRequestNumbersIn,
  inferLaunch,
  isPhaseEnd,
  isPhaseRecord,
  isRunEventType,
  isRunTicketsPart,
  launchInputSchema,
  redactCredentialText,
  runMiniGraph,
  tokensSpent,
  tokenTotal,
  withStepAttemptFact,
  type ActorType,
  type AgentChoice,
  type Memory,
  type MyTeams,
  type ReviewQueue,
  type InferredLaunch,
  type LatestLoopRuns,
  type LatestTaskRuns,
  type LaunchCandidates,
  type LaunchChangeRequest,
  type LaunchOutcome,
  pastChangeRequestReferences,
  type ProjectedRun,
  type Question,
  type Run,
  type RunActionSummary,
  RunActorRef,
  type GraphlessRunList,
  type RunDeployFailure,
  type RunList,
  type RunContext,
  type RunProjectedStatus,
  type RunResourceRef,
  type RunSandbox,
  type RunRecovery,
  type RunSteerSent,
  type RunStatuses,
  type RunShow,
  type RunStart,
  type RunStarted,
  type RunStartPreview,
  type RunWaitResult,
  type RunWaitUntil,
  type TaskRuns
} from '@kitman/core'
import { storableText } from '@kitman/core/json'
import { agentRoundOf, refusedRoundOf } from '@kitman/core/agent-round'
import { stepFailureMessage, programErrorClass } from '@kitman/core/program-failure'
import { effectUnconfirmed, JournalStepFailed } from '@kitman/core/run-journal'
import { unconfirmedStepOf } from '@kitman/core/unconfirmed-clock'
import { waitingOnFrom } from '@kitman/core/waiting-on'
import { undeliverableFeedbackKind } from './undeliverable-feedback-questions'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { currentDate, toDate } from '@kitman/core/time'
import {
  changeRequests,
  changeRequestTasks,
  externalEffects,
  missions,
  questions,
  repoBindings,
  resourceClaims,
  runArtifacts,
  runClaimWaits,
  runClosures,
  runEvents,
  runJournalActivities,
  runJournalClocks,
  runJournalDeferreds,
  runs,
  runVerifications,
  stepAttempts,
  tasks,
  taskTypes,
  teamDeliverySettings,
  visions,
  workUnits
} from '@kitman/db'
import { entityRefsOf } from '@kitman/db/entity-refs'
import { openBlockers } from '@kitman/db/task-blockers'
import {
  readableMission,
  readableRun,
  readableTeam,
  readableVision,
  TeamReader,
  type TeamReaderValue
} from '@kitman/db/team-reader'
import { and, asc, desc, eq, exists, gt, inArray, isNotNull, isNull, ne, notInArray, or, sql } from 'drizzle-orm'
import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import { AdmissionsHeld, refuseResumeIn } from './admission-hold'
import { readMyTeams } from './my-teams'
import { readReviewQueue } from './review-queue'
import {
  devLoop,
  kitPins,
  requireDeployedLoop,
  resolveChildLoop,
  resolveProgramAgent,
  resolveProgramLoop,
  runManifest,
  runManifests,
  type LoopScope
} from './loop-catalog'
import { KitmanDb, type KitmanDbValue } from './db'
import { isBranchSync } from './branch-sync-records'
import { buildResumedIn } from './catalog-measures'
import { linked } from './change-request-tasks'
import { ApplicationError, ApplicationNotFoundError, refuseClosed } from './errors'
import {
  insertAgentStepUnit,
  insertOrchestration,
  startedChildPrefix,
  stepNode,
  type Transaction
} from './program-journal'
import { recoverIn } from './run-idle'
import { conversationOperations, type ConversationOperations } from './run-conversations'
import { isJudgement } from './oversight'
import { isExperimentSideAttempt } from './experiment-side-attempts'
import { isClassifierStep } from './program-run/classifier-step'
import { nothingSpent, retryLaunch } from './program-run/agent-steps'
import { createAgentStepAttempt, freshChoiceRecord } from './program-run/choice-record'
import { withFullBudget } from './program-run/step-budget'
import {
  ancestryOf,
  refuseSandboxNotByPerson,
  manifestOf as declarationsOf,
  lockBuildTask,
  refuseSecondBuild,
  repoBindingFor,
  roleOf,
  usualRepoBinding
} from './program-run/admission'
import { moveHeldBackIn } from './program-run/pm-loop-upgrade'
import { repoBindingUnreachable } from './runner-eligibility'
import { defaultedFields } from './input-defaults'
import {
  holdForBlockers,
  programDigest,
  ProgramRunStore,
  failedTestsField,
  notRunFields,
  skippedRerunField,
  verificationChecksBatch,
  worksOnRepository
} from './program-run.store'
import {
  launchedAttemptColumns,
  launchedColumns,
  questionsBelow,
  readableQuestions,
  runDisplays,
  runProjectedStatuses,
  runsBelow,
  slotWaitsOf,
  stepFallback,
  stepsOf,
  unsettledBelow,
  classifierAttemptColumns,
  unstartedJudgeColumns
} from './run-displays'
import { activitySucceeded, readRunGraph, runGraphsOf, stoppedByFirst, succeeded } from './run-graph'
import { heldTasks, readQuestion, readQuestions } from './held-tasks'
import { listRuns, type RunListInput } from './run-list'
import { lockedUnsettled, pauseIn, unpauseIn } from './run-pause'
import { recordRunDisplays } from './run-display-record'
import { retakePmIn } from './pm'
import { childRunsOf, type ChildRun } from './program-run/child-runs'
import { lockParent } from './program-run/shared'
import { runHeaderOf } from './run-header'
import { questionFromRow, runFromRow } from './run.service'
import { sendOption } from './feedback-confirm-questions'
import { sendSteer, steersOf, wakeSteeredWaits } from './steering'
import { reviewRecipient, type ReviewRecipient } from './review-recipient'
import {
  Notifications,
  TaskCommands,
  TaskKeys,
  TaskQueries,
  TeamDirectory,
  type TaskCreate
} from '@kitman/tasks/application'
import { buildLoopId, TaskId, TaskTypeId, TeamId, UserId, type Task, type TaskNotFound } from '@kitman/tasks/domain'
import { notifyIfNoRunner, resolveRun } from './notifications'

type RunStatus = (typeof RunStatuses)[number]

type Actor = { readonly actorType: ActorType; readonly actorId: string }

/** Checks the caller may act in a Team, or on a Question; the API route supplies it. */
type Authorize<A> = (target: A) => Effect.Effect<void, Error>

export interface RunOperationsValue {
  /** Infers the launch from its context, makes the Task, and admits the Run. */
  readonly start: (
    input: RunStart & {
      readonly actor: Actor
      readonly requestedByUserId: string
      readonly authorize: Authorize<string>
      /** The ChangeRequestReview whose requested changes the Run makes. */
      readonly review?: string
      /** Its Input was carried from a Run it was not all given to by a person. */
      readonly inputNotTheirs?: boolean
    }
  ) => Effect.Effect<RunStarted, Error>
  /** Hands a Task to a Loop: the start above, refused while the Task has an agent. */
  readonly assign: (input: {
    readonly workspaceId: string
    readonly task: string
    readonly loop: string
    readonly input?: NonNullable<RunStart['input']>
    readonly context?: NonNullable<RunStart['context']>
    readonly overrideBlockers?: boolean
    readonly actor: Actor
    readonly requestedByUserId: string
    readonly authorize: Authorize<string>
    /** The ChangeRequestReview whose requested changes the Run makes. */
    readonly review?: string
  }) => Effect.Effect<RunStarted, Error>
  readonly reviewRecipient: (changeRequestId: string) => Effect.Effect<ReviewRecipient, Error>
  /** Fails as the start would on a Task's open blockers, for a caller that has something to record first. */
  readonly checkHold: (input: {
    readonly workspaceId: string
    readonly taskId: string
    readonly requestedByUserId: string
    readonly overrideBlockers?: boolean | undefined
  }) => Effect.Effect<void, Error>
  /** Creates a Task and hands it to `loop`, as `assign` does; a refused start leaves the Task and says why. */
  readonly createTask: (input: {
    readonly workspaceId: string
    readonly task: typeof TaskCreate.Type
    readonly loop: string
    readonly overrideBlockers?: boolean
    readonly actor: Actor
    readonly requestedByUserId: string
    readonly authorize: Authorize<string>
  }) => Effect.Effect<
    {
      readonly task: Task
      readonly started?: RunStarted
      readonly refused?: { readonly code: string; readonly reason: string }
    },
    Error
  >
  /** Refuses a Loop that neither the Workspace nor any of its Teams has deployed. */
  readonly requireDeployedLoop: (input: {
    readonly workspaceId: string
    readonly loop: string
  }) => Effect.Effect<void, ApplicationError>
  /** What a start would infer, for a form to fill in before starting. */
  readonly preview: (
    input: RunStart & { readonly authorize: Authorize<string>; readonly requestedByUserId?: string }
  ) => Effect.Effect<RunStartPreview, Error>
  /** Each Loop a new Run can start, newest bundle per Loop. */
  readonly show: (runId: string) => Effect.Effect<RunShow, Error>
  /** A Run already read, with what it waits on and its projected status. */
  readonly projected: (run: Run) => Effect.Effect<ProjectedRun, Error>
  /** The projected status of each of these Runs the reader may read, by its id. */
  readonly projectedStatuses: (
    runIds: readonly string[]
  ) => Effect.Effect<ReadonlyMap<string, RunProjectedStatus>, Error>
  /** The Workspace's top-level Runs, newest first; `task` is its id or any key it has had. */
  readonly list: (
    input: Omit<RunListInput, 'taskId'> & { readonly task?: string }
  ) => Effect.Effect<RunList | GraphlessRunList, Error>
  /** Returns once the Run needs someone or settles, or when `timeoutMillis` passes. */
  readonly wait: (input: {
    readonly runId: string
    readonly until: RunWaitUntil
    readonly timeoutMillis: number
  }) => Effect.Effect<RunWaitResult, Error>
  /** Answers the Run's only open Question, or the one `question` names. */
  readonly answer: (input: {
    readonly runId: string
    readonly value: string
    readonly question?: string
    readonly answeredByUserId: string
    /** An agent acting for that person gave it, which a human-only Question refuses. */
    readonly byAgent?: true
    readonly idempotencyKey: string
    readonly authorize: Authorize<Question>
  }) => Effect.Effect<Question, Error>
  /** Sends a note to the Run's live agent Session, or queues it for the Run's next agent Step. */
  readonly steer: (input: {
    readonly runId: string
    readonly stepAttemptId?: string
    readonly text: string
    readonly sender: RunActorRef
    readonly idempotencyKey: string
  }) => Effect.Effect<RunSteerSent, Error>
  /**
   * Sends a note in parts, all or none, for the agent Steps that write the Run's branch: a live Session's, else the
   * next of the Run or of a Run below it on that branch. Part `n` has idempotency key `${idempotencyKey}:${n}`.
   */
  readonly steerBranchWriters: (input: {
    readonly runId: string
    readonly stepAttemptId?: string
    readonly parts: readonly string[]
    readonly sender: RunActorRef
    readonly idempotencyKey: string
  }) => Effect.Effect<readonly RunSteerSent[], Error>
  /**
   * Holds an unsettled Run and the unsettled Runs below it: Runners are offered none of their Work Units until it
   * resumes. Nothing is canceled, so a live agent Session finishes its Step and the journal stays as it is.
   */
  readonly pause: (runId: string, actor: RunActorRef) => Effect.Effect<Run, Error>
  /**
   * Continues a paused Run where it was held, or a stopped or failed Run on its pinned digest, retrying its unfinished
   * Steps; `steer` is a note the next Step's agent reads first.
   */
  readonly resume: (
    runId: string,
    steer?: { readonly text: string; readonly sender: RunActorRef; readonly idempotencyKey: string },
    actor?: RunActorRef
  ) => Effect.Effect<Run, Error>
  /** The open `converse` Step the person who started a Run attaches a session to, under a fenced lease. */
  readonly converse: ConversationOperations
  /**
   * Drives a Run Kitman reported idle again from its last checkpoint, journaling `reason`. A Run occupied since the
   * report is `not_idle` and left as it is; a paused, failed or finished Run is refused, as resume or retry fits it.
   */
  readonly recover: (input: {
    readonly runId: string
    readonly reason: string
    readonly actor: RunActorRef
    /** Fails unless the caller may resume the Run. */
    readonly authorize: Authorize<Run>
  }) => Effect.Effect<RunRecovery, Error>
  readonly actions: (runId: string) => Effect.Effect<readonly RunActionSummary[], Error>
  /** A Run's Child Runs with their status, oldest first. */
  readonly children: (runId: string) => Effect.Effect<readonly ChildRun[], Error>
  readonly action: (input: {
    readonly runId: string
    readonly actionId: string
    readonly actor: Actor
    readonly requestedByUserId: string
    readonly overrideBlockers?: boolean | undefined
    /** Starts an offered Build though its Task has an unsettled Build, which the offer returns as `reused` otherwise. */
    readonly fresh?: boolean | undefined
  }) => Effect.Effect<{ readonly action: string; readonly run: Run; readonly reused?: boolean }, Error>
  /** The Runs of the Task an id or any key names, newest first. */
  readonly forTask: (input: { readonly workspaceId: string; readonly task: string }) => Effect.Effect<TaskRuns, Error>
  readonly latestForTasks: (input: {
    readonly workspaceId: string
    readonly taskIds: readonly string[]
  }) => Effect.Effect<LatestTaskRuns, Error>
  /** The newest top-level Run of each of `loops`, in `teamId` when it names one. */
  readonly latestForLoops: (input: {
    readonly workspaceId: string
    readonly loops: readonly string[]
    readonly teamId?: string
  }) => Effect.Effect<LatestLoopRuns, Error>
  /** The Inbox's My Teams view: the person's Teams' Tasks and the Runs with no Task, optionally in one Team. */
  readonly myTeams: (input: {
    readonly workspaceId: string
    readonly userId: string
    readonly teamId?: string
  }) => Effect.Effect<MyTeams, Error>
  /** What waits on the person across their Teams, with the proposed Memory they may review, oldest first. */
  readonly reviewQueue: (input: {
    readonly workspaceId: string
    readonly userId: string
    /** Whether the person owns or administers the Workspace. */
    readonly workspaceAdmin: boolean
    readonly memories: readonly Memory[]
  }) => Effect.Effect<ReviewQueue, Error>
}

export class RunOperations extends Context.Service<RunOperations, RunOperationsValue>()('RunOperations') {}

type Manifest = {
  readonly id?: string
  readonly title?: string
  readonly input: JsonObject
  readonly outcome?: LaunchOutcome
  readonly offers: readonly {
    readonly id: string
    readonly title: string
    readonly loop: string
    readonly from?: string
  }[]
  /** A `write` checkout, or a capability that needs a RepoBinding or a ChangeRequest. */
  readonly worksOnRepository: boolean
  /** Whether its agent Steps run in a checkout, which a Runner clones. */
  readonly checksOut: boolean
  /** Whether that checkout is `write`. */
  readonly writes: boolean
  /** The Agents it runs. */
  readonly agents: readonly string[]
  /** It declares its own goal, which launch words replace. */
  readonly declaresGoal: boolean
}

const outcomes: readonly string[] = ['feature', 'bug', 'refactor', 'investigation', 'docs', 'migration', 'performance']

/** An offer's action, with the object built from the Output that it gives its Loop, when it has one. */
type OfferedAction = RunActionSummary & { readonly kind: 'offer'; readonly built: JsonObject | undefined }

/**
 * The actions a settled Run's offers make. One with `from` shows only when the Output has that field: an object is one
 * action, and an array of objects one action per object, `<id>:<n>` from 1, titled by its own `title` when it has one.
 */
const offeredActions = (offers: Manifest['offers'], output: JsonValue | null) =>
  offers.flatMap(({ from, ...offer }): readonly OfferedAction[] => {
    if (from === undefined) return [{ ...offer, kind: 'offer' as const, built: undefined }]
    const value = RuntimeType.isJsonObject(output) ? output[from] : undefined

    if (RuntimeType.isJsonObject(value)) return [{ ...offer, kind: 'offer' as const, built: value }]

    if (!Array.isArray(value)) return []

    return value.flatMap((built, index) =>
      RuntimeType.isJsonObject(built)
        ? [
            {
              ...offer,
              id: `${offer.id}:${index + 1}`,
              title: RuntimeType.isString(built.title) ? built.title : offer.title,
              kind: 'offer' as const,
              built
            }
          ]
        : []
    )
  })

const manifestOf = (json: JsonValue): Manifest => {
  const manifest = RuntimeType.isJsonObject(json) ? json : {}
  const outcome = manifest.outcome
  const offers = Array.isArray(manifest.offers) ? manifest.offers : []

  return {
    ...(RuntimeType.isString(manifest.id) ? { id: manifest.id } : undefined),
    ...(RuntimeType.isString(manifest.title) ? { title: manifest.title } : undefined),
    input: RuntimeType.isJsonObject(manifest.input) ? manifest.input : {},
    ...(RuntimeType.isString(outcome) && outcomes.includes(outcome)
      ? // SAFETY: checked against the Outcomes just above.
        { outcome: outcome as LaunchOutcome }
      : undefined),
    offers: offers.flatMap(offer =>
      RuntimeType.isJsonObject(offer) &&
      RuntimeType.isString(offer.id) &&
      RuntimeType.isString(offer.title) &&
      RuntimeType.isString(offer.loop)
        ? [
            {
              id: offer.id,
              title: offer.title,
              loop: offer.loop,
              ...(RuntimeType.isString(offer.from) ? { from: offer.from } : undefined)
            }
          ]
        : []
    ),
    worksOnRepository: worksOnRepository(json),
    checksOut: declarationsOf(json).checkout !== 'none',
    writes: declarationsOf(json).checkout === 'write',
    agents: RuntimeType.isJsonObject(manifest.agents)
      ? [...new Set(Object.values(manifest.agents).filter(RuntimeType.isString))]
      : [],
    declaresGoal: RuntimeType.isJsonObject(manifest.intent)
  }
}

const isRunActorRef = Schema.is(RunActorRef)

const settled: readonly RunStatus[] = ['completed', 'failed', 'canceled']

const unsettled: RunStatus[] = ['pending', 'running', 'blocked']

const resumable: readonly RunStatus[] = ['failed', 'canceled']

/** A Task's title from launch words: their first non-blank line, cut to fit. */
const titleOf = (words: string) => (words.split('\n').find(line => line.trim() !== '') ?? words).trim().slice(0, 240)

const inputMissing = (loop: string, missing: readonly string[], message?: string) =>
  new ApplicationError(
    'launch_input_missing',
    [`Loop "${loop}" is missing input: ${missing.join(', ')}`, ...(message === undefined ? [] : [message])].join('. ')
  )

const chooseChangeRequest = (taskKey: string, choices: readonly LaunchChangeRequest[]) =>
  `${taskKey} has ${choices.length} open ChangeRequests, so give changeRequestId as one of: ${choices
    .map(choice => `${choice.id} "${choice.title}" (${choice.url})`)
    .join(', ')}`

/** The Run's family: its top Run and every Run called beneath it, which share its branch by design. */
const familyOf = (tx: Transaction, run: typeof runs.$inferSelect) =>
  Effect.gen(function* () {
    let top = run

    while (top.parentRunId !== null) {
      const [parent] = yield* tx.select().from(runs).where(eq(runs.id, top.parentRunId)).limit(1)

      if (parent === undefined) break
      top = parent
    }

    const family = new Set([top.id])

    for (let generation = [top.id]; generation.length > 0;) {
      const children = yield* tx.select({ id: runs.id }).from(runs).where(inArray(runs.parentRunId, generation))

      generation = children.map(child => child.id).filter(id => !family.has(id))

      for (const id of generation) family.add(id)
    }

    return family
  })

/** The Run outside its family that owns the Run's branch now: one working on it, or one that took it over since. */
const branchTakenBy = (tx: Transaction, run: typeof runs.$inferSelect) =>
  Effect.gen(function* () {
    if (run.branch === null) return undefined

    // Admission locks the same ChangeRequest row, so a resume and a continuing admission take turns.
    yield* tx
      .select({ id: changeRequests.id })
      .from(changeRequests)
      .where(
        and(
          eq(changeRequests.sourceBranch, run.branch),
          run.repoBindingId === null ? undefined : eq(changeRequests.repoBindingId, run.repoBindingId)
        )
      )
      .for('update')

    const family = yield* familyOf(tx, run)

    const reader = yield* TeamReader
    const syncs = RuntimeType.isJsonObject(run.inputJson) && run.inputJson.syncsBranch === true

    const [owner] = yield* tx
      .select({ id: runs.id, readable: sql<boolean>`${readableRun(reader) ?? sql`true`}` })
      .from(runs)
      .where(
        and(
          eq(runs.branch, run.branch),
          run.repoBindingId === null ? undefined : eq(runs.repoBindingId, run.repoBindingId),
          notInArray(runs.id, [...family]),
          // A Run syncing a kept branch stands beside the others there, and gives way only to another that syncs it.
          sql`${isBranchSync} = ${syncs}`,
          or(inArray(runs.status, unsettled), gt(runs.createdAt, run.createdAt))
        )
      )
      .orderBy(desc(runs.createdAt))
      .limit(1)

    return owner
  })

/** Whether the Run's Loop, as its Kit version declares it, writes its Task's branch. */
const writesTaskBranch = (tx: Transaction, run: typeof runs.$inferSelect) =>
  Effect.map(runManifests(tx, [run]), manifestOfRun => {
    const declared = manifestOfRun(run)

    return declared !== undefined && declarationsOf(declared).checkout === 'write'
  })

/**
 * Refuses to resume a Run onto a branch another Run now owns. Its retried write Steps would otherwise push over the
 * newer Run's commits.
 */
const refuseTakenBranch = (tx: Transaction, run: typeof runs.$inferSelect) =>
  Effect.gen(function* () {
    const owner = yield* branchTakenBy(tx, run)

    if (owner !== undefined)
      return yield* new ApplicationError(
        'task_branch_busy',
        !owner.readable
          ? 'Another Run has taken this branch'
          : `Run ${owner.id} has worked on the branch ${run.branch} since; continue from it instead of resuming this Run`
      )
  })

/**
 * Whether the Run's branch is on the forge: a Step of it pushed its head there, or it continued a branch already there.
 * Its head is otherwise the revision it was asked to start from, or none.
 */
const pushedBranch = (
  run: typeof runs.$inferSelect
): run is typeof runs.$inferSelect & { branch: string; headRevision: string } =>
  run.branch !== null &&
  run.headRevision !== null &&
  run.headRevision !== (RuntimeType.isJsonObject(run.inputJson) ? run.inputJson.revision : undefined) &&
  startedOn(run) === undefined

/** The earlier Run's branch a Run was given and started from, while its head is still that branch's on the forge. */
const startedOn = (run: typeof runs.$inferSelect) =>
  run.headRevision?.startsWith('origin/') === true && run.headRevision !== `origin/${run.branch}`
    ? run.headRevision.slice('origin/'.length)
    : undefined

/** The branch a Run started from: an earlier Run's it was given, else its base branch. */
const startBranchOf = (run: typeof runs.$inferSelect) => startedOn(run) ?? run.baseBranch

/**
 * The Step kinds whose forge write goes through the external-effect ledger, by the ledger's operation family. The
 * ledger looks a write up before it makes it again, so a failed one is safe to run again on resume.
 */
const ledgeredActivities: ReadonlyMap<string, string> = new Map([
  ['change_request', 'change_request'],
  ['comment', 'post_comment'],
  ['merge_change_request', 'merge_change_request'],
  ['dequeue_change_request', 'dequeue_change_request'],
  ['release', 'publish_release']
])

const decodeStepFailed = Schema.decodeUnknownOption(JournalStepFailed)

const decodeCommandResult = Schema.decodeUnknownOption(CommandResult)

const decodeDeployOutcome = Schema.decodeUnknownOption(DeployOutcome)

const failedDeployTail = (raw: string) => storableText(redactCredentialText(raw).slice(-commandTextLimit))

type CompletedDeployRow = Pick<
  typeof runVerifications.$inferSelect,
  'id' | 'step' | 'commandJson' | 'deployJson' | 'resultJson' | 'completedAt' | 'createdAt'
>

/** The redacted output tails of completed `deploy` verifications whose command failed, in completion order. */
export const failedDeploysOf = (verified: readonly CompletedDeployRow[]): readonly RunDeployFailure[] =>
  verified.flatMap(verification => {
    const recordedAt = (verification.completedAt ?? verification.createdAt).toISOString()

    if (verification.commandJson?.run === deployCommandName) {
      const result = Option.getOrUndefined(decodeCommandResult(verification.resultJson))

      if (result?.status !== 'exited' || result.exitCode === 0) return []
      const status = deployScriptStatus(result.exitCode, `${result.outputTail}\n${result.lastLine}`)
      const failureStatus = status === 'deployed' || status === 'published' ? 'failed' : status

      return [
        {
          id: verification.id,
          step: verification.step,
          status: failureStatus,
          exitCode: result.exitCode,
          outputTail: failedDeployTail(result.outputTail || result.lastLine),
          ...(result.logFileId === undefined ? undefined : { logFileId: result.logFileId }),
          recordedAt
        }
      ]
    }

    if (verification.deployJson !== null) {
      const result = Option.getOrUndefined(decodeDeployOutcome(verification.resultJson))

      if (
        result === undefined ||
        (result.status !== 'failed' &&
          result.status !== 'rolled_back' &&
          result.status !== 'rollback_failed' &&
          result.status !== 'export_failed')
      )
        return []

      return [
        {
          id: verification.id,
          step: verification.step,
          status: result.status,
          ...(result.exitCode === undefined ? undefined : { exitCode: result.exitCode }),
          outputTail: failedDeployTail(result.outputTail ?? result.detail),
          recordedAt
        }
      ]
    }

    return []
  })

type JournaledActivity = Pick<typeof runJournalActivities.$inferSelect, 'name' | 'createdAt'>

const stepOf = (activity: string) => activity.slice(activity.indexOf('/') + 1)

/**
 * The Steps of `unanswered` that a resumed Run asks the forge again: those that ended it, or that no `kept` entry
 * follows. Any other the Loop caught, so what it recorded since belongs to the path that failure led to.
 */
const askedAgain = (
  unanswered: readonly JournaledActivity[],
  kept: readonly JournaledActivity[],
  failureSummary: string | null
) => {
  const lastKept = Math.max(...kept.map(activity => activity.createdAt.getTime()))

  return unanswered.filter(
    activity =>
      activity.createdAt.getTime() >= lastKept ||
      failureSummary?.includes(stepFailureMessage(stepOf(activity.name), '')) === true
  )
}

/** Whether a journaled Step failed because the forge confirmed nothing in all its waits. */
const wentUnconfirmed = (exit: JsonValue) =>
  Effect.map(
    Effect.option(decodeJournalExit(exit)),
    decoded =>
      Option.isSome(decoded) &&
      Exit.isFailure(decoded.value) &&
      Option.exists(decodeStepFailed(Cause.squash(decoded.value.cause)), failed => failed.code === effectUnconfirmed)
  )

/** Forgets the waits these Steps spent on the forge, so each has them all again. */
const renewForgeWaits = (tx: Transaction, runId: string, steps: ReadonlySet<string>) =>
  Effect.gen(function* () {
    if (steps.size === 0) return

    const clocks = yield* tx
      .select({ name: runJournalClocks.name, deferredName: runJournalClocks.deferredName })
      .from(runJournalClocks)
      .where(eq(runJournalClocks.runId, runId))

    const spent = clocks.filter(clock => {
      const step = unconfirmedStepOf(clock.name)

      return step !== undefined && steps.has(step)
    })

    if (spent.length === 0) return

    yield* tx.delete(runJournalClocks).where(
      and(
        eq(runJournalClocks.runId, runId),
        inArray(
          runJournalClocks.name,
          spent.map(clock => clock.name)
        )
      )
    )
    yield* tx.delete(runJournalDeferreds).where(
      and(
        eq(runJournalDeferreds.runId, runId),
        inArray(
          runJournalDeferreds.name,
          spent.map(clock => clock.deferredName)
        )
      )
    )
  })

const day = 24 * 60 * 60 * 1000

/**
 * The ledger keeps one write per Run and Step, to be made within a day of the first try; a resumed Run's unmade writes
 * get that window again from now, so a person who fixed the cause by hand later still has the write made.
 */
export const renewEffectWindows = (
  tx: Pick<Transaction, 'update'>,
  runId: string,
  operationFamily: string,
  steps: readonly string[],
  now: Date
) =>
  tx
    .update(externalEffects)
    .set({
      executeBy: toDate(now.getTime() + day),
      reconcileBy: toDate(now.getTime() + 7 * day),
      manualBy: toDate(now.getTime() + 30 * day),
      updatedAt: now
    })
    .where(
      and(
        eq(externalEffects.runId, runId),
        eq(externalEffects.operationFamily, operationFamily),
        inArray(externalEffects.stepKey, [...steps]),
        ne(externalEffects.state, 'confirmed_applied')
      )
    )

/** The journal Activity a defined Step's visit records its outcome in. */
const visitOutcome = 'step/'

/** A let-go's deferred: the Loop's own, or the one a Step's end sends for each claim it ends. */
const isLetGo = (name: string) => name.startsWith('let_go/') || name.startsWith('claim_end/')

/** Activities a Step launches with; the timeline shows the Step itself. */
const stepLaunch = /^(agent_work(#\d+)?|output_invalid|ask|call|wait_for)\//

/** The Run whose `retryRun` resumes a Run, and why. */
export type RunRetry = {
  readonly byRunId: string
  readonly reason: string
  /** The failed attempt it retries: refused once the Run is on another, or no longer failed. */
  readonly failedAttempt?: number
}

/** Whether a failed journal Exit failed with `KitOutdated` directly or as a `StepFailed` with code `KitOutdated`. */
const KitOutdatedExit = Schema.TaggedStruct('Failure', {
  cause: Schema.Array(Schema.Json)
})

const KitOutdatedReason = Schema.TaggedStruct('Fail', {
  error: Schema.Struct({ _tag: Schema.String, code: Schema.optionalKey(Schema.Unknown) })
})

const isKitOutdatedExit = (exit: JsonValue) =>
  Option.match(Schema.decodeUnknownOption(KitOutdatedExit)(exit), {
    onNone: () => false,
    onSome: ({ cause }) =>
      cause.some(reason => {
        if (!Schema.is(KitOutdatedReason)(reason)) return false
        const { code } = reason.error

        return (
          Predicate.isTagged(reason.error, 'KitOutdated') ||
          (Predicate.isTagged(reason.error, 'StepFailed') && code === 'KitOutdated')
        )
      })
  })

/** Whether `run` failed because a pre-protocol-7 Kit bundle called the retired `PutQuestion` RPC. */
const isKitOutdatedFailure = (
  run: Pick<typeof runs.$inferSelect, 'status' | 'failureSummary'>,
  activities: readonly Pick<typeof runJournalActivities.$inferSelect, 'exitJson'>[],
  journal: readonly Pick<typeof runJournalDeferreds.$inferSelect, 'exitJson'>[]
) =>
  run.status === 'failed' &&
  (programErrorClass(run.failureSummary ?? '') === 'KitOutdated' ||
    activities.some(entry => isKitOutdatedExit(entry.exitJson)) ||
    journal.some(entry => isKitOutdatedExit(entry.exitJson)))

/**
 * Puts a stopped or failed Run back to running: its failed or stopped agent Steps get a new attempt from the same
 * base, one whose Output was refused has its last round done again, its stopped Questions open again, its stopped Child
 * Runs resume, a failed forge write looks its result up again, and a Step the forge never answered asks it again unless
 * the Loop carried on without the answer. Finished Steps keep their journal.
 */
export const resumeIn = (tx: Transaction, runId: string, retry?: RunRetry) => resumeRunIn(tx, runId, { retry })

/** Resumes a Run; one resumed as `below` another is a Child Run that Run's resume continues. */
const resumeRunIn = (
  tx: Transaction,
  runId: string,
  { retry, below = false }: { readonly retry?: RunRetry | undefined; readonly below?: boolean }
): Effect.Effect<typeof runs.$inferSelect, Error, Notifications> =>
  Effect.gen(function* () {
    if (!below) {
      const [child] = yield* tx.select({ parentRunId: runs.parentRunId }).from(runs).where(eq(runs.id, runId)).limit(1)

      yield* lockParent(tx, child?.parentRunId ?? null)
    }

    // Before the Run, as "Row lock order" says.
    const failedVerifications = yield* tx
      .select({
        id: runVerifications.id,
        deferredName: runVerifications.deferredName,
        runsOnce: sql<boolean>`(${runVerifications.commandJson} is not null and ${runVerifications.heldWorkJson} is null) or ${runVerifications.deployJson} is not null`
      })
      .from(runVerifications)
      .innerJoin(workUnits, eq(workUnits.id, runVerifications.id))
      .where(and(eq(runVerifications.runId, runId), inArray(runVerifications.status, ['failed', 'canceled'])))
      .orderBy(asc(runVerifications.id))
      .for('update')

    const [run] = yield* tx.select().from(runs).where(eq(runs.id, runId)).for('no key update').limit(1)

    if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')

    if (programDigest(run) === null)
      return yield* new ApplicationError('not_a_program_run', 'Only a program Run resumes this way')
    yield* refuseClosed(run)

    if (!resumable.includes(run.status))
      return yield* new ApplicationError('run_not_resumable', `A ${run.status} Run cannot be resumed`)

    if (run.notResumableReason !== null) return yield* new ApplicationError('run_not_resumable', run.notResumableReason)

    if (retry?.failedAttempt !== undefined && (run.status !== 'failed' || run.attempt !== retry.failedAttempt))
      return yield* new ApplicationError(
        'run_not_resumable',
        `Its attempt ${retry.failedAttempt} is no longer the one that failed: the Run is ${run.status} on attempt ${run.attempt}`
      )
    yield* refuseTakenBranch(tx, run)

    if (!below && run.loopId === buildLoopId && run.taskId !== null && (yield* writesTaskBranch(tx, run)))
      yield* refuseSecondBuild(tx, yield* lockBuildTask(tx, run.taskId), yield* ancestryOf(tx, run))
    yield* retakePmIn(tx, run)
    const now = yield* currentDate

    const resolved = new Set<string>()

    const journal = yield* tx.select().from(runJournalDeferreds).where(eq(runJournalDeferreds.runId, runId))

    for (const entry of journal) if (yield* succeeded(entry.exitJson)) resolved.add(entry.name)

    // A claim is the Run's while it holds the resource: one it still holds is no longer kept, and one another Run
    // took over, or that is free, is claimed again on replay, with each let-go that ended it run again after.
    const reclaimed: string[] = []
    const reclaimedClaims = new Set<string>()
    const granted: string[] = []

    for (const entry of journal) {
      if (!entry.name.startsWith('claim/') || !resolved.has(entry.name)) continue
      const exit = yield* Effect.option(decodeJournalExit(entry.exitJson))
      const result = Option.isSome(exit) && Exit.isSuccess(exit.value) ? exit.value.value : undefined

      if (!RuntimeType.isJsonObject(result) || result.status !== 'granted' || !RuntimeType.isString(result.resource))
        continue
      granted.push(entry.name)

      const held = yield* tx
        .update(resourceClaims)
        .set({ keptAt: null, keptReason: null })
        .where(
          and(
            eq(resourceClaims.workspaceId, run.workspaceId),
            eq(resourceClaims.resource, result.resource),
            eq(resourceClaims.runId, runId)
          )
        )
        .returning({ resource: resourceClaims.resource })

      if (held.length > 0) continue

      resolved.delete(entry.name)
      reclaimedClaims.add(entry.name)
    }

    const letGos = journal.filter(entry => resolved.has(entry.name) && isLetGo(entry.name))
    const ended = new Set(letGos.flatMap(entry => entry.ends ?? []))

    // A let-go from before they named what they ended does not say which resource it freed, so the replay claims and
    // lets go all over again, in order; a claim on what the Run still holds is granted again at once.
    const legacy = reclaimedClaims.size > 0 && letGos.some(entry => entry.ends === null)

    if (legacy)
      for (const name of granted) {
        resolved.delete(name)
        reclaimedClaims.add(name)
      }

    for (const entry of letGos)
      if (entry.ends === null ? legacy : entry.ends.some(claim => reclaimedClaims.has(claim))) {
        resolved.delete(entry.name)
        reclaimed.push(entry.name)

        for (const claim of entry.ends ?? []) ended.delete(claim)
      }

    const activities = yield* tx
      .select({
        name: runJournalActivities.name,
        exitJson: runJournalActivities.exitJson,
        createdAt: runJournalActivities.createdAt
      })
      .from(runJournalActivities)
      .where(eq(runJournalActivities.runId, runId))

    const outdatedRetry = isKitOutdatedFailure(run, activities, journal)

    const currentKit = outdatedRetry
      ? yield* resolveProgramLoop(tx, {
          workspaceId: run.workspaceId,
          teamId: run.teamId ?? undefined,
          loop: run.loopId
        })
      : undefined

    if (outdatedRetry) {
      if (currentKit === undefined)
        return yield* new ApplicationError(
          'run_not_resumable',
          `Loop "${run.loopId}" has no current version to retry on`
        )

      if (currentKit.entry.digest !== run.kitBundleDigest) {
        const heldBack = yield* moveHeldBackIn(tx, run, currentKit.entry)

        if (heldBack !== undefined) return yield* new ApplicationError('run_not_resumable', heldBack)
      }
    }

    // So is one asked for with no answer: the Run's queue places went as it settled.
    const queued = yield* tx
      .select({ name: runClaimWaits.deferredName })
      .from(runClaimWaits)
      .where(and(eq(runClaimWaits.runId, runId), isNull(runClaimWaits.settledAt)))

    const answerable = new Set(
      [...journal.filter(entry => resolved.has(entry.name)), ...queued].map(entry => entry.name)
    )

    for (const activity of activities)
      if (
        activity.name.startsWith('claim/') &&
        !answerable.has(activity.name) &&
        !ended.has(activity.name) &&
        (yield* succeeded(activity.exitJson))
      )
        reclaimedClaims.add(activity.name)

    if (reclaimedClaims.size > 0)
      yield* tx
        .delete(runClaimWaits)
        .where(and(eq(runClaimWaits.runId, runId), inArray(runClaimWaits.deferredName, [...reclaimedClaims])))

    reclaimed.push(...reclaimedClaims)

    const stopped = new Set((yield* Effect.forEach(journal, stoppedByFirst)).flat())

    const attempts = yield* tx
      .select({ attempt: stepAttempts, fencingToken: workUnits.fencingToken })
      .from(stepAttempts)
      .leftJoin(workUnits, eq(workUnits.id, stepAttempts.id))
      .where(and(eq(stepAttempts.runId, runId), isNotNull(stepAttempts.deferredName)))
      .orderBy(asc(stepAttempts.attempt))

    const lastRounds = new Map(
      attempts.flatMap(({ attempt }) =>
        attempt.deferredName === null ? [] : [[stepNode(attempt.deferredName), attempt.deferredName] as const]
      )
    )

    // A refused Output leaves its round resolved; only the last round decides how the Step ended.
    const refusedRounds = new Set(
      activities.flatMap(({ name }) => {
        const round = refusedRoundOf(name)

        return round !== undefined && lastRounds.get(stepNode(round)) === round ? [round] : []
      })
    )

    for (const round of refusedRounds) resolved.delete(round)

    // A launch a `first` stopped stays stopped: its entry lost, and the replay never asks for it again.
    const unfinished = (deferredName: string | null): deferredName is string =>
      deferredName !== null && !resolved.has(deferredName) && !stopped.has(deferredName)

    const retried: string[] = [...reclaimed]

    const latest = new Map(attempts.map(leased => [leased.attempt.deferredName, leased]))

    for (const { attempt, fencingToken } of latest.values()) {
      if (
        (attempt.status !== 'failed' && attempt.status !== 'canceled') ||
        !unfinished(attempt.deferredName) ||
        isJudgement(attempt) ||
        isClassifierStep(attempt) ||
        isExperimentSideAttempt(attempt)
      )
        continue
      retried.push(attempt.deferredName)

      const freshBudget = refusedRounds.has(attempt.deferredName)
      const retryAttempt = attempt.attempt + 1

      const baseRetryLaunch = freshBudget
        ? withFullBudget(retryLaunch(attempt.launchJson), now)
        : retryLaunch(attempt.launchJson)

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
          ...nothingSpent,
          retryOfAttemptId: attempt.id,
          status: 'waiting',
          briefJson: null,
          // The refused round finished: its work is the Run's head, and its time budget ran its course.
          ...(freshBudget ? { baseRevision: run.headRevision ?? attempt.baseRevision, deadlineAt: null } : undefined),
          outputRejections: 0,
          failureSummary: null,
          submittedOutputJson: null,
          revision: null,
          terminalIdempotencyKey: null,
          startedAt: null,
          completedAt: null,
          createdAt: now,
          updatedAt: now
        },
        freshChoiceRecord(attempt.choiceRecordJson)
      )

      if (retry !== undefined) yield* insertAgentStepUnit(tx, retry, { fencingToken })
    }

    // A failed verification is offered to a Runner again under its own id, which its Step looks it up by.
    const offeredAgain: string[] = []

    for (const verification of failedVerifications) {
      if (!unfinished(verification.deferredName)) continue

      // A command or deploy runs once for its Step name, so its failure is replayed; its host may be fixed since. A
      // command whose finished work is held is only pushed again.
      if (verification.runsOnce) {
        yield* tx
          .update(workUnits)
          .set({ hostCause: null, hostRunnerId: null })
          .where(eq(workUnits.id, verification.id))
        continue
      }

      retried.push(verification.deferredName)
      offeredAgain.push(verification.id)

      yield* tx
        .update(runVerifications)
        .set({
          status: 'waiting',
          rerunFailed: true,
          attempt: sql`${runVerifications.attempt} + 1`,
          resumedAt: now,
          failureSummary: null,
          resultJson: null,
          ranIn: null,
          completedAt: null,
          updatedAt: now
        })
        .where(eq(runVerifications.id, verification.id))
      yield* tx
        .update(workUnits)
        .set({
          status: 'active',
          leaseOwnerId: null,
          leaseRunnerReplicaId: null,
          leaseId: null,
          fencingToken: null,
          capacitySlot: null,
          leaseExpiresAt: null,
          lastHeartbeatAt: null,
          claimIdempotencyKey: null,
          leaseAttempt: 0,
          consecutiveCrashes: 0,
          settledAt: null,
          hostCause: null,
          hostRunnerId: null,
          updatedAt: now
        })
        .where(eq(workUnits.id, verification.id))
    }

    const reopened = yield* tx
      .update(questions)
      .set({
        status: 'open',
        closedBecause: null,
        pendingAnswerJson: null,
        pendingAnswerSettlesAt: null,
        resolvedAt: null,
        reopenedAt: now,
        updatedAt: now
      })
      .where(
        and(
          eq(questions.runId, runId),
          eq(questions.status, 'no_longer_needed'),
          eq(questions.closedBecause, 'run_ended'),
          isNotNull(questions.deferredName),
          isNull(questions.networkHost),
          ne(questions.stepKey, undeliverableFeedbackKind),
          or(isNull(questions.heldVerificationId), inArray(questions.heldVerificationId, offeredAgain)),
          stopped.size === 0 ? undefined : notInArray(questions.deferredName, [...stopped])
        )
      )
      .returning({ deferredName: questions.deferredName })

    retried.push(...reopened.flatMap(question => (question.deferredName === null ? [] : [question.deferredName])))

    const children = yield* tx
      .select()
      .from(runs)
      .where(and(eq(runs.parentRunId, runId), inArray(runs.status, resumable)))

    for (const child of children) {
      const deferredName = child.parentDeferredName

      // A started child that settled told its parent so with `run.settled`; the parent starts another if it wants one.
      if (!unfinished(deferredName) || deferredName.startsWith(startedChildPrefix)) continue

      // A child whose branch another Run took over, such as a retry of a failed Build, stays as it ended: the parent
      // replays its outcome rather than refusing to resume.
      if ((yield* branchTakenBy(tx, child)) !== undefined) continue
      yield* resumeRunIn(tx, child.id, { below: true })
      retried.push(deferredName)
    }

    if (retried.length > 0)
      yield* tx
        .delete(runJournalDeferreds)
        .where(and(eq(runJournalDeferreds.runId, runId), inArray(runJournalDeferreds.name, retried)))

    const retriedRounds = new Map(
      retried.flatMap(name => {
        const round = agentRoundOf(name)

        return round === undefined ? [] : [[round.step, round.round] as const]
      })
    )

    /** Whether it launched a round past the one retried, which may not be needed now: none of them has an attempt. */
    const launchedPast = (name: string) => {
      const launched = agentRoundOf(name)

      return launched !== undefined && launched.round > (retriedRounds.get(launched.step) ?? launched.round)
    }

    const rerun = [...reclaimed]
    const rewritten = new Map<string, string[]>()
    const renewed = new Set<string>()
    const unanswered: JournaledActivity[] = []

    for (const activity of activities) {
      // A defined Step's visit outcome is written again on replay, from the Steps that ran in it this time.
      if (activity.name.startsWith(visitOutcome)) {
        rerun.push(activity.name)
        continue
      }

      // A phase that failed goes on where the Run does, and its end is written again then.
      if (isPhaseEnd(activity.name) && !(yield* activitySucceeded(activity.name, activity.exitJson))) {
        rerun.push(activity.name)
        continue
      }

      if (outdatedRetry && isKitOutdatedExit(activity.exitJson)) {
        rerun.push(activity.name)
        continue
      }

      const refused = refusedRoundOf(activity.name)

      if ((refused !== undefined && retried.includes(refused)) || launchedPast(activity.name)) {
        rerun.push(activity.name)
        continue
      }

      // A forge write that failed runs again: the forge may be back, or a person may have fixed the cause since.
      const slash = activity.name.indexOf('/')
      const family = slash < 0 ? undefined : ledgeredActivities.get(activity.name.slice(0, slash))
      const unconfirmed = yield* wentUnconfirmed(activity.exitJson)

      if (family === undefined) {
        if (unconfirmed) unanswered.push(activity)
        continue
      }

      if (yield* succeeded(activity.exitJson)) continue
      const step = stepOf(activity.name)
      rerun.push(activity.name)
      rewritten.set(family, [...(rewritten.get(family) ?? []), step])

      if (unconfirmed) renewed.add(step)
    }

    const dropped = new Set([...rerun, ...unanswered.map(activity => activity.name)])
    const kept = activities.filter(activity => !dropped.has(activity.name) && !isLetGo(activity.name))

    for (const { name } of askedAgain(unanswered, kept, run.failureSummary)) {
      rerun.push(name)
      renewed.add(stepOf(name))
    }

    for (const [family, steps] of rewritten) yield* renewEffectWindows(tx, runId, family, steps, now)
    yield* renewForgeWaits(tx, runId, renewed)

    // A reclaimed claim's launch too, so the replay asks for the resource again.
    if (rerun.length > 0)
      yield* tx
        .delete(runJournalActivities)
        .where(and(eq(runJournalActivities.runId, runId), inArray(runJournalActivities.name, rerun)))

    if (outdatedRetry) {
      const outdatedDeferreds = journal.filter(entry => isKitOutdatedExit(entry.exitJson)).map(entry => entry.name)

      if (outdatedDeferreds.length > 0)
        yield* tx
          .delete(runJournalDeferreds)
          .where(and(eq(runJournalDeferreds.runId, runId), inArray(runJournalDeferreds.name, outdatedDeferreds)))
    }

    const updatedKit =
      currentKit === undefined
        ? undefined
        : {
            kitBundleDigest: currentKit.entry.digest,
            kitVersionId: currentKit.entry.kitVersion.id,
            kitPinsJson: yield* kitPins(tx, { workspaceId: run.workspaceId, teamId: run.teamId ?? undefined }),
            loopLayer: currentKit.layer,
            loopVersion: declarationsOf(currentKit.entry.manifest).version ?? null,
            role: roleOf(currentKit.entry.manifest, run.loopId) ?? null,
            grantedCapabilities: [...declarationsOf(currentKit.entry.manifest).capabilities]
          }

    const [resumed] = yield* tx
      .update(runs)
      .set({
        status: 'running',
        failureSummary: null,
        outputJson: null,
        completedAt: null,
        resumeRequested: false,
        pausedAt: null,
        pausedByJson: null,
        attempt: run.attempt + 1,
        retriedByRunId: retry?.byRunId ?? null,
        retryReason: retry?.reason ?? null,
        ...updatedKit,
        updatedAt: now
      })
      .where(eq(runs.id, runId))
      .returning()

    if (resumed === undefined) return yield* new ApplicationNotFoundError('Run not found')
    yield* buildResumedIn(tx, resumed, now)
    yield* insertOrchestration(tx, resumed, now, { retried: true })
    // A parent whose own resume continues this Child Run records itself once it is running again.
    yield* recordRunDisplays(tx, below || run.parentRunId === null ? [runId] : [run.parentRunId, runId], now)
    yield* resolveRun(runId, ['run_failed'])
    yield* notifyIfNoRunner(tx, resumed, now)

    return resumed
  })

type Reader = KitmanDbValue | Transaction

type KeyResolver = (workspaceId: string, key: string) => Effect.Effect<{ readonly taskId: string }, TaskNotFound>

type LaunchScope = LoopScope & {
  readonly loop: string
  /** Set for a rerun of a Child Run of this Run, which resolves as that child did. */
  readonly parentRunId?: string
}

/** The manifest of the version a Loop resolves to where it would run. */
const loopManifest = (db: Reader, { parentRunId, ...where }: LaunchScope) =>
  Effect.gen(function* () {
    const resolved =
      parentRunId === undefined
        ? yield* resolveProgramLoop(db, where)
        : yield* resolveChildLoop(db, { ...where, parentRunId })

    if (resolved === undefined)
      return yield* new ApplicationError('loop_not_published', `Loop "${where.loop}" is not published`)

    return manifestOf(resolved.entry.manifest)
  })

const launchCandidates = (db: Reader, workspaceId: string, words?: string) =>
  Effect.gen(function* () {
    const bindings = yield* db
      .select()
      .from(repoBindings)
      .where(and(eq(repoBindings.workspaceId, workspaceId), eq(repoBindings.status, 'active')))

    const open =
      bindings.length === 0
        ? []
        : yield* db
            .select({
              id: changeRequests.id,
              repoBindingId: changeRequests.repoBindingId,
              externalId: changeRequests.externalId,
              sourceBranch: changeRequests.sourceBranch
            })
            .from(changeRequests)
            .where(
              and(
                inArray(
                  changeRequests.repoBindingId,
                  bindings.map(binding => binding.id)
                ),
                inArray(changeRequests.status, ['draft', 'open'])
              )
            )

    const numbers = [...new Set(changeRequestNumbersIn(words))]

    const merged =
      bindings.length === 0 || numbers.length === 0
        ? []
        : yield* db
            .select({
              id: changeRequests.id,
              repoBindingId: changeRequests.repoBindingId,
              externalId: changeRequests.externalId
            })
            .from(changeRequests)
            .where(
              and(
                inArray(
                  changeRequests.repoBindingId,
                  bindings.map(binding => binding.id)
                ),
                eq(changeRequests.status, 'merged'),
                inArray(changeRequests.externalId, numbers)
              )
            )

    return {
      mergedChangeRequests: merged.map(changeRequest => ({
        id: changeRequest.id,
        repoBindingId: changeRequest.repoBindingId,
        number: Number(changeRequest.externalId)
      })),
      repositories: bindings.map(binding => ({
        repoBindingId: binding.id,
        teamId: binding.teamId,
        repositoryUrl: binding.repositoryUrl ?? `https://${binding.host}/${binding.owner}/${binding.name}`
      })),
      changeRequests: open.map(changeRequest => ({
        id: changeRequest.id,
        repoBindingId: changeRequest.repoBindingId,
        sourceBranch: changeRequest.sourceBranch,
        ...(/^\d+$/.test(changeRequest.externalId) ? { number: Number(changeRequest.externalId) } : undefined)
      }))
    }
  })

/** The candidates, with the ChangeRequests the words name as `!N` whatever their status, as a revert names a merged one. */
const withNamedChangeRequests = (db: Reader, found: LaunchCandidates, words: string | undefined) =>
  Effect.gen(function* () {
    const numbers = changeRequestNumbersIn(words)
    const bindings = found.repositories.map(repository => repository.repoBindingId)

    if (numbers.length === 0 || bindings.length === 0) return found

    const named = yield* db
      .select({
        id: changeRequests.id,
        repoBindingId: changeRequests.repoBindingId,
        externalId: changeRequests.externalId
      })
      .from(changeRequests)
      .where(and(inArray(changeRequests.repoBindingId, bindings), inArray(changeRequests.externalId, numbers)))

    const known = new Set(found.changeRequests.map(changeRequest => changeRequest.id))

    return {
      ...found,
      changeRequests: [
        ...found.changeRequests,
        ...named.flatMap(changeRequest =>
          known.has(changeRequest.id) || changeRequest.repoBindingId === null
            ? []
            : [
                {
                  id: changeRequest.id,
                  repoBindingId: changeRequest.repoBindingId,
                  number: Number(changeRequest.externalId)
                }
              ]
        )
      ]
    }
  })

/** A revert's launch is for no Task: words past the ChangeRequest they name are its reason, when it takes one. */
const revertingLaunch = (launch: InferredLaunch, words: string | undefined): InferredLaunch => {
  const { task: _task, ...forNoTask } = launch
  const reason = pastChangeRequestReferences(words)

  return reason === '' || 'reason' in launch.input ? forNoTask : { ...forNoTask, input: { ...launch.input, reason } }
}

/** The Task an id, or any key it has had, names in the Workspace, with its Type's Outcome and default Loop. */
const taskWithType = (db: Reader, resolveKey: KeyResolver, workspaceId: string, ref: string) =>
  Effect.gen(function* () {
    const known = yield* Effect.option(resolveKey(workspaceId, ref))
    const taskId = Option.isSome(known) ? known.value.taskId : ref

    const [task] = yield* db
      .select({
        id: tasks.id,
        taskKey: tasks.taskKey,
        teamId: tasks.teamId,
        repoBindingId: tasks.repoBindingId,
        outcome: taskTypes.outcome,
        defaultLoop: taskTypes.defaultLoop
      })
      .from(tasks)
      .innerJoin(taskTypes, eq(taskTypes.id, tasks.typeId))
      .where(
        and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId), readableTeam(tasks.teamId, yield* TeamReader))
      )
      .limit(1)

    return task
  })

/**
 * The Task's open ChangeRequests on active repositories in the Run's Team, which its effects can act on, oldest first.
 */
const openChangeRequestsOf = (db: Reader, taskId: string, teamId: string | undefined) =>
  db
    .select({
      id: changeRequests.id,
      title: changeRequests.title,
      url: changeRequests.url,
      repoBindingId: changeRequests.repoBindingId
    })
    .from(changeRequests)
    .innerJoin(
      changeRequestTasks,
      and(eq(changeRequestTasks.changeRequestId, changeRequests.id), eq(changeRequestTasks.taskId, taskId), linked)
    )
    .innerJoin(repoBindings, and(eq(repoBindings.id, changeRequests.repoBindingId), eq(repoBindings.status, 'active')))
    .where(
      and(
        eq(changeRequests.status, 'open'),
        teamId === undefined ? isNull(changeRequests.teamId) : eq(changeRequests.teamId, teamId)
      )
    )
    .orderBy(asc(changeRequests.createdAt), asc(changeRequests.id))

/** The one Task a ChangeRequest delivers, when it is in the launch's Team or no Team's. */
const onlyTaskOf = (db: Reader, workspaceId: string, changeRequestId: string, teamId: string | undefined) =>
  db
    .select({ id: tasks.id, taskKey: tasks.taskKey, teamId: tasks.teamId })
    .from(changeRequestTasks)
    .innerJoin(tasks, and(eq(tasks.id, changeRequestTasks.taskId), eq(tasks.workspaceId, workspaceId)))
    .where(and(eq(changeRequestTasks.changeRequestId, changeRequestId), linked))
    .pipe(
      Effect.map(rows => {
        const [only] = rows

        return rows.length === 1 && only !== undefined && (only.teamId === null || only.teamId === teamId)
          ? only
          : undefined
      })
    )

/** The Loop's manifest, or none when a Type's default Loop no longer resolves. */
const typeLoopManifest = (db: Reader, where: LoopScope & { readonly loop: string }) =>
  loopManifest(db, where).pipe(
    Effect.asSome,
    Effect.catchIf(
      error => error instanceof ApplicationError && error.code === 'loop_not_published',
      () => Effect.succeed(Option.none<Manifest>())
    )
  )

const hasDefaultRepository = (db: Reader, teamId: string) =>
  db
    .select({ id: repoBindings.id })
    .from(teamDeliverySettings)
    .innerJoin(
      repoBindings,
      and(eq(repoBindings.id, teamDeliverySettings.defaultRepoBindingId), eq(repoBindings.status, 'active'))
    )
    .where(eq(teamDeliverySettings.teamId, teamId))
    .limit(1)
    .pipe(Effect.map(rows => rows.length > 0))

/** The Harness choices of the Agents a Loop runs; a Loop that names none runs on any Harness. */
const choicesOf = (db: Reader, scope: LoopScope, agents: readonly string[]) =>
  agents.length === 0
    ? Effect.succeed<readonly AgentChoice[]>([{}])
    : Effect.map(
        Effect.forEach(agents, agent =>
          resolveProgramAgent(db, { ...scope, agent }).pipe(
            Effect.catchIf(
              error => error instanceof ApplicationError && error.code === 'agent_unresolved',
              // The Run's Step refuses it, naming the Agent.
              () => Effect.undefined
            )
          )
        ),
        resolved => resolved.flatMap(found => agentChoices(found?.agent))
      )

/** The RepoBinding admission would work in, when every eligible Runner online reports it probed it and did not reach it. */
const unreachableRepository = (
  db: Reader,
  input: {
    readonly workspaceId: string
    readonly teamId: string | undefined
    readonly pinnedVersionId: string | undefined
    readonly agents: readonly string[]
    readonly taskId: string | undefined
    readonly input: JsonObject
    readonly requestedByUserId: string | undefined
  }
) =>
  Effect.gen(function* () {
    const binding = yield* repoBindingFor(db, input).pipe(
      Effect.catchIf(
        error => error instanceof ApplicationError && error.code === 'repo_binding_not_found',
        // Admission refuses it, naming the RepoBinding.
        () => Effect.undefined
      )
    )

    if (binding === undefined) return undefined

    const unreachable = yield* repoBindingUnreachable(db, {
      workspaceId: input.workspaceId,
      teamId: input.teamId ?? null,
      requestedByUserId: input.requestedByUserId,
      repoBindingId: binding.id,
      kitVersionId: input.pinnedVersionId,
      choices: yield* choicesOf(
        db,
        { workspaceId: input.workspaceId, teamId: input.teamId, pinnedVersionId: input.pinnedVersionId },
        input.agents
      ),
      now: yield* currentDate
    })

    return unreachable
      ? {
          repoBindingId: binding.id,
          message: `RepoBinding ${binding.owner}/${binding.name} (${binding.id}) is unreachable: every eligible Runner online probed ${binding.host} and could not reach it. Connect the forge to Kitman or give a Runner git access to it, or work in another repository. Runners probe it again within a minute, so start again after that`
        }
      : undefined
  })

/**
 * What a launch would start, and what it is missing. The Run's Team comes from the request's context or its `teamId`,
 * the repository its context names, or the Task's Team. A Loop that works on a repository misses one when none resolves as admission
 * would resolve it.
 */
export const planLaunch = (
  db: Reader,
  resolveKey: KeyResolver,
  input: RunStart & { readonly requestedByUserId?: string }
) =>
  Effect.gen(function* () {
    const context = {
      ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
      ...input.context,
      ...(input.words === undefined ? undefined : { words: input.words }),
      ...(input.plainWords === true ? { plainWords: true } : undefined)
    }

    const found = yield* launchCandidates(db, input.workspaceId, input.words)
    // SAFETY: the route parsed the Input from JSON.
    const given = input.input === undefined ? undefined : { given: input.input as JsonObject }
    const where = inferLaunch({ context, loop: { input: {} }, candidates: found, ...given })

    const inputTask = given?.given.taskId
    const ref = input.task ?? (input.loop === buildLoopId && RuntimeType.isString(inputTask) ? inputTask : undefined)

    const named =
      ref === undefined
        ? undefined
        : yield* taskWithType(db, resolveKey, input.workspaceId, ref).pipe(
            Effect.filterOrFail(
              task => task !== undefined,
              () => new ApplicationNotFoundError('Task not found')
            )
          )

    const keyed =
      named ??
      (where.task?.kind === 'tracker'
        ? yield* taskWithType(db, resolveKey, input.workspaceId, where.task.key)
        : undefined)

    const loop = input.loop ?? named?.defaultLoop ?? undefined

    const teamId =
      loop === buildLoopId && keyed !== undefined
        ? (keyed.teamId ?? undefined)
        : (where.teamId ?? keyed?.teamId ?? undefined)

    const scope = { workspaceId: input.workspaceId, teamId }

    const resolved =
      loop === undefined
        ? Option.none<Manifest>()
        : input.devVersionId !== undefined
          ? Option.some(
              manifestOf(
                (yield* devLoop(db, {
                  workspaceId: input.workspaceId,
                  versionId: input.devVersionId,
                  loop,
                  userId: input.requestedByUserId ?? ''
                })).manifest
              )
            )
          : input.loop === undefined
            ? yield* typeLoopManifest(db, { ...scope, loop })
            : Option.some(yield* loopManifest(db, { ...scope, loop }))

    const manifest = Option.getOrElse(resolved, (): Manifest => ({
      input: {},
      offers: [],
      worksOnRepository: false,
      checksOut: false,
      writes: false,
      agents: [],
      declaresGoal: false
    }))

    const outcome = manifest.outcome ?? keyed?.outcome ?? undefined
    const fields = launchInputSchema(manifest.input).properties
    const reverting = 'reverts' in fields

    if (reverting && named !== undefined)
      return yield* new ApplicationError(
        'invalid_input',
        `Loop "${loop}" takes a merged ChangeRequest's change back out for no Task: start it with the ChangeRequest, not ${named.taskKey}`
      )

    // Authorizing the launch's Team says nothing about a Task in another Team.
    const taskChangeRequests =
      !reverting && keyed !== undefined && (keyed.teamId === null || keyed.teamId === teamId)
        ? yield* openChangeRequestsOf(db, keyed.id, teamId)
        : []

    const inferred: InferredLaunch = inferLaunch({
      context,
      loop: {
        input: manifest.input,
        writes: manifest.writes,
        ...(outcome === undefined ? undefined : { outcome })
      },
      candidates: reverting ? yield* withNamedChangeRequests(db, found, input.words) : found,
      taskChangeRequests,
      ...given
    })

    const launch = reverting ? revertingLaunch(inferred, 'reason' in fields ? input.words : undefined) : inferred

    // Admission works in the repository of the ChangeRequest the Input names, and each choice has one.
    const changeRequestId = launch.input.changeRequestId

    const ofChangeRequest =
      found.changeRequests.find(candidate => candidate.id === changeRequestId) ??
      taskChangeRequests.find(choice => choice.id === changeRequestId)

    if (
      ofChangeRequest !== undefined &&
      launch.repoBindingId !== undefined &&
      ofChangeRequest.repoBindingId !== launch.repoBindingId
    )
      return yield* new ApplicationError(
        'change_request_repository_mismatch',
        `ChangeRequest ${ofChangeRequest.id} is on RepoBinding ${ofChangeRequest.repoBindingId}, not on RepoBinding ${launch.repoBindingId} the launch names`
      )

    const ofItsChangeRequest =
      !reverting && named === undefined && launch.task === undefined && RuntimeType.isString(changeRequestId)
        ? yield* onlyTaskOf(db, input.workspaceId, changeRequestId, teamId)
        : undefined

    const task = named ?? ofItsChangeRequest

    const unnamed =
      manifest.worksOnRepository &&
      launch.repoBindingId === undefined &&
      ofChangeRequest === undefined &&
      launch.changeRequestChoices === undefined &&
      keyed?.repoBindingId == null &&
      (teamId === undefined || !(yield* hasDefaultRepository(db, teamId)))

    const usual = unnamed
      ? yield* usualRepoBinding(db, { workspaceId: input.workspaceId, teamId, taskId: keyed?.id })
      : undefined

    const worksOn = task ?? keyed
    // Admission moves the Run to its Task's Team and takes that Team's Input Defaults.
    const defaultsTeamId = worksOn === undefined ? teamId : (worksOn.teamId ?? undefined)

    const defaulted =
      loop === undefined
        ? new Set<string>()
        : yield* defaultedFields(db, {
            workspaceId: input.workspaceId,
            teamId: defaultsTeamId,
            taskId: worksOn?.id,
            loop,
            schema: manifest.input,
            input: launch.input,
            requestedByUserId: input.requestedByUserId
          })

    const missing = [
      ...(Option.isNone(resolved) ? ['loop'] : []),
      ...(unnamed && usual === undefined ? ['repository'] : []),
      ...launch.missing.filter(field => (task === undefined || field !== 'taskId') && !defaulted.has(field))
    ]

    const unreachable =
      manifest.checksOut && missing.length === 0
        ? yield* unreachableRepository(db, {
            workspaceId: input.workspaceId,
            teamId,
            pinnedVersionId: input.devVersionId,
            agents: manifest.agents,
            taskId: task?.id ?? keyed?.id,
            input: launch.input,
            requestedByUserId: input.requestedByUserId
          })
        : undefined

    return {
      loop,
      manifest,
      launch,
      ...(usual === undefined ? undefined : { usualRepoBindingId: usual.id }),
      ...(unreachable === undefined ? undefined : { unreachable }),
      teamId,
      ...(task === undefined ? undefined : { task: { id: task.id, taskKey: task.taskKey } }),
      ...(launch.changeRequestChoices === undefined
        ? undefined
        : { message: chooseChangeRequest(keyed?.taskKey ?? 'The Task', launch.changeRequestChoices) }),
      missing
    }
  })

/** At most one re-read per this many milliseconds while a Run wait waits. */
const RunWaitReadGapMillis = 500

/**
 * Wakes a Run wait when a Run in a Workspace may have changed. A wait takes `mark` before it reads, so a change between
 * its read and `changedSince` is not missed. The default only spaces re-reads; the API wakes on live events.
 */
export const RunChangeSignal = Context.Reference<{
  readonly mark: Effect.Effect<number>
  readonly changedSince: (workspaceId: string, mark: number) => Effect.Effect<void>
}>('kitman/application/RunChangeSignal', {
  defaultValue: () => ({ mark: Effect.succeed(0), changedSince: () => Effect.void })
})

export const RunOperationsLive = Layer.effect(
  RunOperations,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const store = yield* ProgramRunStore
    const taskCommands = yield* TaskCommands
    const taskKeys = yield* TaskKeys
    const taskQueries = yield* TaskQueries
    const teams = yield* TeamDirectory
    const noticed = Effect.provideService(Notifications, yield* Notifications)
    const runChanges = yield* RunChangeSignal

    /** Every read of `db` and `store` in `reads` sees what its first one saw, and so the access checked there. */
    const readingOneSnapshot = <A, E, R>(reads: Effect.Effect<A, E, R>) =>
      db.transaction(() => reads, { isolationLevel: 'repeatable read', accessMode: 'read only' })

    const projectedRun = (run: Run) =>
      Effect.gen(function* () {
        const waiting = run.loopDigest === undefined ? undefined : [...(yield* store.waiting(run.id))]
        const read = waiting === undefined ? run : { ...run, waiting }
        const shownOf = yield* runDisplays(db, store, [read], yield* currentDate)

        return { ...read, projectedStatus: shownOf(read).projectedStatus }
      })

    const runRow = (runId: string, reader?: TeamReaderValue) =>
      Effect.gen(function* () {
        const [run] = yield* db
          .select()
          .from(runs)
          .where(and(eq(runs.id, runId), readableRun(reader)))
          .limit(1)

        if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')

        return run
      })

    /**
     * The branch an unpushed Run started from, skipping back past branches that are earlier Runs' branches none of
     * them pushed: a retry of a Run that never pushed was given that Run's branch.
     */
    const pushedBaseOf = (run: typeof runs.$inferSelect) =>
      Effect.gen(function* () {
        const seen = new Set([run.id])

        for (let base = startBranchOf(run); base !== null;) {
          const earlier = yield* db
            .select()
            .from(runs)
            .where(
              and(
                eq(runs.branch, base),
                sql`NOT ${isBranchSync}`,
                run.repoBindingId === null ? undefined : eq(runs.repoBindingId, run.repoBindingId),
                notInArray(runs.id, [...seen])
              )
            )
            .orderBy(desc(runs.createdAt))

          const [latest] = earlier

          if (latest === undefined || earlier.some(pushedBranch)) return base

          for (const { id } of earlier) seen.add(id)
          base = startBranchOf(latest)
        }

        return null
      })

    /** A Run's manifest, or the manifest of the version a Loop resolves to where it would run. */
    const manifestFor = (where: { readonly run: typeof runs.$inferSelect } | LaunchScope) =>
      Effect.gen(function* () {
        if (!('run' in where)) return yield* loopManifest(db, where)
        const manifest = yield* runManifest(db, where.run)

        if (manifest === undefined)
          return yield* new ApplicationError('loop_not_published', 'The Run’s Loop bundle is gone')

        return manifestOf(manifest)
      })

    const openQuestions = (runId: string) =>
      db
        .select()
        .from(questions)
        .where(
          and(
            eq(questions.runId, runId),
            eq(questions.status, 'open'),
            or(isNotNull(questions.deferredName), isNotNull(questions.stepAttemptId))
          )
        )
        .orderBy(asc(questions.createdAt))

    const feedbackConfirmsAnsweredBy = (runId: string, personId: string) =>
      db
        .select()
        .from(questions)
        .where(
          and(
            eq(questions.runId, runId),
            ne(questions.status, 'open'),
            isNotNull(questions.confirmsFeedbackDraftId),
            sql`${questions.answerJson}->>'answeredByUserId' = ${personId}`
          )
        )
        .orderBy(desc(questions.createdAt))

    const taskFor = (input: {
      readonly workspaceId: string
      readonly key?: string
      readonly words?: string
      readonly teamId?: string | undefined
      /** Gives a new Task this Type, else the first with the Outcome. */
      readonly typeId?: string | undefined
      readonly outcome?: LaunchOutcome | undefined
      readonly runId: string
      readonly actor: Actor
      readonly requestedByUserId: string
    }) =>
      Effect.gen(function* () {
        const known =
          input.key === undefined ? Option.none() : yield* Effect.option(taskKeys.resolve(input.workspaceId, input.key))

        if (Option.isSome(known)) return { id: known.value.taskId, taskKey: known.value.key }

        if (input.words === undefined) return undefined

        const teamId = yield* taskCommands.chooseTeam({
          workspaceId: input.workspaceId,
          ...(input.teamId === undefined ? undefined : { requested: TeamId.make(input.teamId) }),
          person: UserId.make(input.requestedByUserId)
        })

        const task = yield* taskCommands.create({
          workspaceId: input.workspaceId,
          teamId,
          ...(input.typeId === undefined ? undefined : { typeId: TaskTypeId.make(input.typeId) }),
          ...(input.outcome === undefined ? undefined : { outcome: input.outcome }),
          title: titleOf(input.words),
          description: input.words,
          origin: { kind: 'launch', runId: input.runId },
          actor: { type: input.actor.actorType === 'human' ? 'human' : 'agent', id: input.actor.actorId },
          cause: { kind: 'person', userId: input.requestedByUserId },
          launching: true
        })

        return { id: task.id, taskKey: task.key }
      }).pipe(
        Effect.catchTags({
          TeamNotFound: () => Effect.fail(new ApplicationError('team_not_found', 'The Team is not in this Workspace')),
          RepositoryNotFound: () =>
            Effect.fail(new ApplicationError('not_found', 'The repository is not in this Workspace')),
          StateNotInTeam: Effect.die,
          MemberNotInWorkspace: Effect.die,
          TaskTypeNotFound: () =>
            Effect.fail(new ApplicationError('not_found', 'The Task Type is not in this Workspace'))
        })
      )

    const admit = (input: {
      readonly workspaceId: string
      readonly teamId?: string | undefined
      readonly loop: string
      readonly input: JsonObject
      readonly taskId?: string
      readonly missionId?: string | undefined
      readonly visionId?: string | undefined
      readonly purpose?: string | undefined
      readonly runId?: string
      readonly actor: Actor
      readonly requestedByUserId: string
      readonly devVersionId?: string | undefined
      readonly launchWords?: string
      readonly constraints?: readonly string[]
      readonly subject?: RunResourceRef
      readonly fresh?: boolean
      readonly overrideBlockers?: boolean | undefined
      readonly retries?: string
      readonly buildExcept?: readonly string[]
      readonly inputNotTheirs?: boolean
      readonly releaseNowByHuman?: boolean
      readonly sandbox?: RunSandbox | undefined
    }) =>
      store.admit({
        workspaceId: input.workspaceId,
        ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
        loop: input.loop,
        input: input.input,
        actor: input.actor,
        requestedByUserId: input.requestedByUserId,
        ...(input.taskId === undefined ? undefined : { taskId: input.taskId }),
        ...(input.missionId === undefined ? undefined : { missionId: input.missionId }),
        ...(input.visionId === undefined ? undefined : { visionId: input.visionId }),
        ...(input.purpose === undefined ? undefined : { purpose: input.purpose }),
        ...(input.runId === undefined ? undefined : { runId: input.runId }),
        ...(input.devVersionId === undefined ? undefined : { devVersionId: input.devVersionId }),
        ...(input.launchWords === undefined ? undefined : { launchWords: input.launchWords }),
        ...(input.constraints === undefined ? undefined : { constraints: input.constraints }),
        ...(input.subject === undefined ? undefined : { subject: input.subject }),
        ...(input.fresh === true ? { fresh: true } : undefined),
        ...(input.overrideBlockers === true ? { overrideBlockers: true } : undefined),
        ...(input.buildExcept === undefined ? undefined : { buildExcept: input.buildExcept }),
        ...(input.retries === undefined ? undefined : { retries: input.retries }),
        ...(input.inputNotTheirs === true ? { inputNotTheirs: true } : undefined),
        ...(input.releaseNowByHuman === true ? { releaseNowByHuman: true } : undefined),
        ...(input.sandbox === undefined ? undefined : { sandbox: input.sandbox })
      })

    /** The Task an id, or any key it has had, names in the Workspace, with its Type's Outcome and default Loop. */
    const findTask = (workspaceId: string, ref: string) => taskWithType(db, taskKeys.resolve, workspaceId, ref)

    const namedTask = (workspaceId: string, ref: string) =>
      findTask(workspaceId, ref).pipe(
        Effect.filterOrFail(
          task => task !== undefined,
          () => new ApplicationNotFoundError('Task not found')
        )
      )

    const plan = (input: RunStart & { readonly requestedByUserId?: string }) => planLaunch(db, taskKeys.resolve, input)

    const inferredOf = (launch: InferredLaunch, usualRepoBindingId: string | undefined) => {
      const repoBindingId = launch.repoBindingId ?? usualRepoBindingId

      return {
        ...(repoBindingId === undefined ? undefined : { repoBindingId }),
        ...(launch.branch === undefined ? undefined : { branch: launch.branch }),
        ...(launch.changeRequestId === undefined ? undefined : { changeRequestId: launch.changeRequestId }),
        trackerKeys: [...launch.trackerKeys],
        ...(launch.outcome === undefined ? undefined : { outcome: launch.outcome })
      }
    }

    const pause: RunOperationsValue['pause'] = (runId, actor) =>
      db.transaction(tx => pauseIn(tx, runId, actor)).pipe(noticed, Effect.map(runFromRow))

    const resume: RunOperationsValue['resume'] = (runId, steer, actor) =>
      db
        .transaction(tx =>
          Effect.gen(function* () {
            const [held] = yield* tx.select().from(runs).where(eq(runs.id, runId)).limit(1)

            const resumed =
              held !== undefined && held.pausedAt !== null && unsettled.includes(held.status)
                ? yield* unpauseIn(tx, yield* lockedUnsettled(tx, runId, 'resumed'), actor ?? steer?.sender)
                : yield* Effect.andThen(refuseResumeIn(tx), resumeIn(tx, runId))

            // Queued for the Run, so the retried Step's agent gets it as it starts.
            if (steer !== undefined) yield* sendSteer(tx, { runId, ...steer, now: resumed.updatedAt })

            return resumed
          })
        )
        .pipe(
          Effect.tap(() => (steer === undefined ? Effect.void : wakeSteeredWaits(db, runId))),
          Effect.map(runFromRow),
          noticed
        )

    const recover: RunOperationsValue['recover'] = input =>
      Effect.gen(function* () {
        yield* input.authorize(runFromRow(yield* runRow(input.runId)))

        const recovery = yield* db
          .transaction(tx => recoverIn(tx, input.runId, input.reason, input.actor))
          .pipe(noticed)

        return { outcome: recovery.outcome, run: runFromRow(recovery.run) }
      })

    const actions = (runId: string) =>
      Effect.gen(function* () {
        const run = yield* runRow(runId)

        if (programDigest(run) === null) return []
        const manifest = yield* manifestFor({ run })

        const control: RunActionSummary[] = [
          ...(run.status === 'running' ? [{ id: 'stop', kind: 'stop' as const, title: 'Stop the Run' }] : []),
          ...(unsettled.includes(run.status) && run.latestClosureJson === null
            ? [
                run.pausedAt === null
                  ? { id: 'pause', kind: 'pause' as const, title: 'Pause the Run' }
                  : { id: 'resume', kind: 'resume' as const, title: 'Resume the Run' }
              ]
            : []),
          ...(resumable.includes(run.status) && run.latestClosureJson === null && run.notResumableReason === null
            ? [{ id: 'resume', kind: 'resume' as const, title: 'Resume the Run' }]
            : [])
        ]

        return [
          ...control,
          ...(settled.includes(run.status)
            ? offeredActions(manifest.offers, run.outputJson).map(({ built: _built, ...offer }) => offer)
            : [])
        ]
      })

    const newestUnsettledOn = (taskId: string, loop?: string) =>
      db
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.taskId, taskId),
            isNull(runs.parentRunId),
            inArray(runs.status, unsettled),
            loop === undefined ? undefined : eq(runs.loopId, loop)
          )
        )
        .orderBy(desc(runs.createdAt), desc(runs.id))
        .limit(1)
        .pipe(Effect.map(([found]) => found))

    /** Takes the Task's row lock, so two starts on it cannot both miss the other's Run. */
    const lockTask = (taskId: string) =>
      db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for('no key update')

    /** Whether the requester may read the Run: a Task moved out of a private Team leaves its Runs there. */
    const readableBy = (runId: string, requestedByUserId: string) =>
      db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.id, runId), readableRun({ person: requestedByUserId })))
        .limit(1)
        .pipe(Effect.map(([readable]) => readable !== undefined))

    /**
     * The Task's unsettled Build a manual Build start returns instead of a second, unless the start asks `fresh`; it
     * refuses a requester who cannot read that Build, saying what `instead` that route can do.
     */
    const reusedBuild = (taskId: string, requested: { readonly requestedByUserId: string; readonly instead: string }) =>
      Effect.gen(function* () {
        const going = yield* newestUnsettledOn(taskId, buildLoopId)

        if (going === undefined) return undefined

        if (!(yield* readableBy(going.id, requested.requestedByUserId)))
          return yield* new ApplicationError(
            'task_agent_active',
            `This Task already has a Build going in a Team you cannot see. ${requested.instead}`
          )

        return going
      })

    /** What the reused Run started with, not what the start that found it asked for. */
    const inferredOfRun = (run: typeof runs.$inferSelect, task: { readonly taskKey: string }) => {
      const changeRequestId = RuntimeType.isJsonObject(run.inputJson) ? run.inputJson['changeRequestId'] : undefined

      return {
        ...(run.repoBindingId === null ? undefined : { repoBindingId: run.repoBindingId }),
        ...(run.branch === null ? undefined : { branch: run.branch }),
        ...(RuntimeType.isString(changeRequestId) ? { changeRequestId } : undefined),
        trackerKeys: [task.taskKey]
      }
    }

    /** Refuses a Task's second agent, naming it only to a requester who may read it. */
    const refuseSecondAgent = (
      task: { readonly taskKey: string },
      working: { readonly id: string; readonly loopId: string; readonly status: string } | undefined,
      requestedByUserId: string
    ) =>
      Effect.gen(function* () {
        if (working === undefined) return

        if (!(yield* readableBy(working.id, requestedByUserId)))
          return yield* new ApplicationError(
            'task_agent_active',
            `${task.taskKey} already has an agent in a Team you cannot see. It must stop before another Loop is assigned.`
          )

        return yield* new ApplicationError(
          'task_agent_active',
          `${task.taskKey} already has an agent: Run ${working.id} of ${working.loopId} is ${working.status}. Stop it before assigning another Loop.`
        )
      })

    /**
     * The Mission, else the Vision, a Run with no Task is started for: the one named, else the Loop Input's missionId,
     * as Plan in file mode takes it. A Run with a Task works for its Task's Mission instead.
     */
    const launchSubject = (
      input: { readonly missionId?: string | undefined; readonly visionId?: string | undefined },
      planned: { readonly task: unknown; readonly launch: { readonly input: JsonObject; readonly task?: unknown } }
    ) => {
      const fromInput = planned.launch.input['missionId']
      const missionId = input.missionId ?? (RuntimeType.isString(fromInput) ? fromInput : undefined)

      if (planned.task !== undefined || planned.launch.task !== undefined)
        return { missionId: undefined, visionId: undefined }

      return missionId === undefined ? { missionId, visionId: input.visionId } : { missionId, visionId: undefined }
    }

    /** The Mission, else the Vision, a Run with no Task was started for. */
    const subjectOf = (context: RunContext | null) =>
      context?.mission === undefined ? { visionId: context?.vision?.id } : { missionId: context.mission.id }

    /** A Run started for a Mission or Vision needs a requester who can see it. */
    const requireSubjectSeen = (input: {
      readonly workspaceId: string
      readonly missionId?: string | undefined
      readonly visionId?: string | undefined
      readonly requestedByUserId: string
    }) =>
      Effect.gen(function* () {
        const reader = { person: input.requestedByUserId }

        if (input.missionId !== undefined) {
          const [seen] = yield* db
            .select({ id: missions.id })
            .from(missions)
            .where(
              and(
                eq(missions.id, input.missionId),
                eq(missions.workspaceId, input.workspaceId),
                readableMission(missions.id, reader)
              )
            )
            .limit(1)

          if (seen === undefined) return yield* new ApplicationNotFoundError('Mission not found')
        }

        if (input.visionId !== undefined) {
          const [seen] = yield* db
            .select({ id: visions.id })
            .from(visions)
            .where(
              and(
                eq(visions.id, input.visionId),
                eq(visions.workspaceId, input.workspaceId),
                readableVision(visions.id, reader)
              )
            )
            .limit(1)

          if (seen === undefined) return yield* new ApplicationNotFoundError('Vision not found')
        }
      })

    /** Only a person, or an agent acting for one, can start past open blockers, whatever else asks. */
    const refuseOverride = (input: { readonly actor: Actor; readonly overrideBlockers?: boolean | undefined }) =>
      input.overrideBlockers !== true ||
      input.actor.actorType === 'human' ||
      input.actor.actorType === 'delegated_agent'
        ? Effect.void
        : Effect.fail(new ApplicationError('forbidden', 'Only a person or their delegated agent can override blockers'))

    /**
     * Starts a Run. A Build returns the Task's unsettled top-level Build as `reused` instead, unless `fresh` asks for a
     * new one or a review asks for its changes; `alone` refuses it while the Task has any other unsettled top-level Run.
     */
    const start = (
      input: RunStart & {
        readonly actor: Actor
        readonly requestedByUserId: string
        readonly authorize: Authorize<string>
        readonly review?: string
        readonly inputNotTheirs?: boolean
      },
      alone: boolean
    ) =>
      Effect.gen(function* () {
        yield* refuseOverride(input)
        yield* refuseSandboxNotByPerson(input)

        const {
          loop,
          manifest,
          launch,
          teamId,
          task: named,
          missing,
          message,
          usualRepoBindingId,
          unreachable
        } = yield* plan(input)

        if (teamId !== undefined) yield* input.authorize(teamId)

        const subject = launchSubject(input, { task: named, launch })

        yield* requireSubjectSeen({ ...input, missionId: subject.missionId, visionId: subject.visionId })

        if (loop === undefined || missing.length > 0) return yield* inputMissing(loop ?? 'none', missing, message)

        if (unreachable !== undefined)
          return yield* new ApplicationError('repo_binding_unreachable', unreachable.message)
        yield* Effect.forEach(input.constraints ?? [], spelled => Effect.fromResult(parseConstraint(spelled)))

        const runId = createId()
        const schema = launchInputSchema(manifest.input)
        const wantsTask = 'taskId' in schema.properties

        return yield* db.transaction(() =>
          Effect.gen(function* () {
            const task =
              named ??
              (launch.task === undefined
                ? undefined
                : yield* taskFor({
                    workspaceId: input.workspaceId,
                    teamId: input.teamId ?? teamId,
                    ...(launch.task.kind === 'tracker' ? { key: launch.task.key } : undefined),
                    ...(input.words === undefined ? undefined : { words: input.words }),
                    typeId: input.taskTypeId,
                    outcome: launch.outcome,
                    runId,
                    actor: input.actor,
                    requestedByUserId: input.requestedByUserId
                  }))

            if (schema.required.includes('taskId') && task === undefined && !('taskId' in launch.input))
              return yield* inputMissing(loop, ['taskId'])

            if (task !== undefined) yield* lockTask(task.id)

            // A review's requested changes need a Run started for that review.
            const reused =
              task !== undefined &&
              loop === buildLoopId &&
              input.fresh !== true &&
              input.devVersionId === undefined &&
              input.review === undefined
                ? yield* reusedBuild(task.id, {
                    requestedByUserId: input.requestedByUserId,
                    instead: alone ? 'It must stop before another starts.' : 'Ask fresh to start another.'
                  })
                : undefined

            if (task !== undefined && reused !== undefined) {
              if (input.sandbox !== undefined && reused.sandbox !== input.sandbox)
                return yield* new ApplicationError(
                  'task_run_unsettled',
                  `${task.taskKey} already has Run ${reused.id}, which was not started in \`${input.sandbox}\`; ask fresh to start another, or stop it first`
                )

              return { run: runFromRow(reused), reused: true, task, inferred: inferredOfRun(reused, task) }
            }

            if (alone && task !== undefined)
              yield* refuseSecondAgent(task, yield* newestUnsettledOn(task.id), input.requestedByUserId)

            const run = yield* admit({
              workspaceId: input.workspaceId,
              teamId,
              loop,
              ...(!alone && loop === buildLoopId ? { buildExcept: [] } : undefined),
              input:
                wantsTask && task !== undefined
                  ? loop === buildLoopId
                    ? { ...launch.input, taskId: task.id }
                    : { taskId: task.id, ...launch.input }
                  : launch.input,
              ...(task === undefined ? undefined : { taskId: task.id }),
              ...subject,
              purpose: input.purpose,
              runId,
              actor: input.actor,
              requestedByUserId: input.requestedByUserId,
              devVersionId: input.devVersionId,
              // Words that name a tracker key leave the goal to that Task, unless the Loop declares its own goal.
              ...(input.words === undefined || (launch.task?.kind === 'tracker' && !manifest.declaresGoal)
                ? undefined
                : { launchWords: input.words }),
              ...(input.constraints === undefined ? undefined : { constraints: input.constraints }),
              ...(input.fresh === true ? { fresh: true } : undefined),
              overrideBlockers: input.overrideBlockers,
              sandbox: input.sandbox,
              ...(input.inputNotTheirs === true ? { inputNotTheirs: true } : undefined),
              ...(input.review === undefined
                ? undefined
                : { subject: { kind: 'change_request_review', id: input.review } })
            })

            return {
              run,
              ...(task === undefined ? undefined : { task }),
              inferred: inferredOf(launch, usualRepoBindingId)
            }
          })
        )
      })

    return RunOperations.of({
      children: runId =>
        Effect.gen(function* () {
          const run = yield* runRow(runId, yield* TeamReader)

          return yield* childRunsOf(db, run.id)
        }),
      forTask: input =>
        Effect.gen(function* () {
          const reader = yield* TeamReader
          const task = yield* namedTask(input.workspaceId, input.task)

          const rows = yield* db
            .select()
            .from(runs)
            .where(and(eq(runs.taskId, task.id), isNull(runs.parentRunId), readableRun(reader)))
            .orderBy(desc(runs.createdAt), desc(runs.id))
            .limit(20)

          const runIds = rows.map(row => row.id)

          const [asked, made, verified, changes] =
            runIds.length === 0
              ? [[], [], [], []]
              : yield* Effect.all(
                  [
                    Effect.flatMap(readableQuestions(db, runIds), open => readQuestions(db, open, reader)),
                    db
                      .select({
                        id: runArtifacts.id,
                        runId: runArtifacts.runId,
                        kind: runArtifacts.kind,
                        title: runArtifacts.title
                      })
                      .from(runArtifacts)
                      .where(inArray(runArtifacts.runId, runIds))
                      .orderBy(asc(runArtifacts.createdAt)),
                    db
                      .select({ runId: runVerifications.runId })
                      .from(runVerifications)
                      .where(inArray(runVerifications.runId, runIds)),
                    db
                      .select({
                        id: changeRequests.id,
                        taskId: changeRequestTasks.taskId,
                        title: changeRequests.title,
                        url: changeRequests.url,
                        status: changeRequests.status
                      })
                      .from(changeRequests)
                      .innerJoin(
                        changeRequestTasks,
                        and(
                          eq(changeRequestTasks.changeRequestId, changeRequests.id),
                          eq(changeRequestTasks.taskId, task.id),
                          linked
                        )
                      )
                      .where(readableTeam(changeRequests.teamId, reader))
                      .orderBy(desc(changeRequests.createdAt))
                  ],
                  { concurrency: 'unbounded' }
                )

          const now = yield* currentDate
          const manifestOfRun = yield* runManifests(db, rows)
          const shownOf = yield* runDisplays(db, store, rows.map(runFromRow), now)
          const graphOf = yield* runGraphsOf(db, store, rows, now)

          const items = rows.map(row => {
            const declared = manifestOfRun(row)
            const loop = declared === undefined ? undefined : manifestOf(declared)
            const run = runFromRow(row)

            return {
              run,
              ...shownOf(run),
              miniGraph: runMiniGraph(graphOf(row.id)),
              loop: {
                id: loop?.id ?? row.loopId,
                title: loop?.title ?? row.loopId,
                ...(loop?.outcome === undefined ? undefined : { outcome: loop.outcome })
              },
              questions: asked.filter(question => question.runId === row.id),
              artifacts: made
                .filter(artifact => artifact.runId === row.id)
                .map(({ id, kind, title }) => ({ id, kind, title })),
              evidence: verified.filter(verification => verification.runId === row.id).length
            }
          })

          return {
            items,
            changeRequests: changes
          }
        }).pipe(readingOneSnapshot),
      latestForTasks: input =>
        Effect.gen(function* () {
          if (input.taskIds.length === 0) return { items: [] }
          const reader = yield* TeamReader
          // A Task moved into a private Team keeps its earlier Runs in the Team they ran in.
          const readableTask = readableTeam(tasks.teamId, reader)

          const ofReadableTask =
            readableTask === undefined
              ? undefined
              : exists(
                  db
                    .select({ id: tasks.id })
                    .from(tasks)
                    .where(and(eq(tasks.id, runs.taskId), readableTask))
                )

          const rows = yield* db
            .selectDistinctOn([runs.taskId])
            .from(runs)
            .where(
              and(
                eq(runs.workspaceId, input.workspaceId),
                inArray(runs.taskId, input.taskIds),
                isNull(runs.parentRunId),
                readableRun(reader),
                ofReadableTask
              )
            )
            .orderBy(runs.taskId, desc(runs.createdAt), desc(runs.id))

          const working = yield* db
            .selectDistinctOn([runs.taskId])
            .from(runs)
            .where(
              and(
                eq(runs.workspaceId, input.workspaceId),
                inArray(runs.taskId, input.taskIds),
                isNull(runs.parentRunId),
                inArray(runs.status, unsettled),
                readableRun(reader),
                ofReadableTask
              )
            )
            .orderBy(runs.taskId, desc(runs.createdAt), desc(runs.id))

          const latest = rows.map(runFromRow)
          const agents = new Map(working.map(row => [row.taskId, row]))
          const shown = [...latest, ...working.filter(row => !rows.some(other => other.id === row.id)).map(runFromRow)]
          const shownOf = yield* runDisplays(db, store, shown, yield* currentDate)
          const manifestOfRun = yield* runManifests(db, working)

          const agentOf = (row: typeof runs.$inferSelect) => {
            const declared = manifestOfRun(row)
            const loop = declared === undefined ? undefined : manifestOf(declared)

            return {
              runId: row.id,
              loop: { id: loop?.id ?? row.loopId, title: loop?.title ?? row.loopId },
              ...shownOf(runFromRow(row))
            }
          }

          return {
            items: latest.flatMap(run => {
              if (run.taskId === undefined) return []

              const agent = agents.get(run.taskId)

              return [
                {
                  taskId: run.taskId,
                  runId: run.id,
                  status: run.status,
                  ...shownOf(run),
                  ...(agent === undefined ? undefined : { agent: agentOf(agent) })
                }
              ]
            })
          }
        }).pipe(readingOneSnapshot),
      latestForLoops: input =>
        Effect.gen(function* () {
          if (input.loops.length === 0) return { items: [] }

          const rows = yield* db
            .selectDistinctOn([runs.loopId], {
              loopId: runs.loopId,
              runId: runs.id,
              createdAt: runs.createdAt,
              startedAt: runs.startedAt
            })
            .from(runs)
            .where(
              and(
                eq(runs.workspaceId, input.workspaceId),
                inArray(runs.loopId, input.loops),
                isNull(runs.parentRunId),
                readableRun(yield* TeamReader),
                input.teamId === undefined ? undefined : eq(runs.teamId, input.teamId)
              )
            )
            .orderBy(runs.loopId, desc(runs.createdAt), desc(runs.id))

          return {
            items: rows.map(row => ({
              loopId: row.loopId,
              runId: row.runId,
              createdAt: row.createdAt.toISOString(),
              ...(row.startedAt === null ? undefined : { startedAt: row.startedAt.toISOString() })
            }))
          }
        }).pipe(readingOneSnapshot),
      preview: input =>
        Effect.gen(function* () {
          const { loop, manifest, launch, teamId, task, missing, message, usualRepoBindingId, unreachable } =
            yield* plan(input)

          if (teamId !== undefined) yield* input.authorize(teamId)

          const subject = launchSubject(input, { task, launch })

          if (input.requestedByUserId !== undefined)
            yield* requireSubjectSeen({
              workspaceId: input.workspaceId,
              requestedByUserId: input.requestedByUserId,
              ...subject
            })

          const open = task === undefined ? [] : yield* openBlockers(db, [task.id], { person: input.requestedByUserId })

          return {
            loop: {
              id: manifest.id ?? loop ?? '',
              title: manifest.title ?? loop ?? 'No Loop',
              ...(manifest.outcome === undefined ? undefined : { outcome: manifest.outcome })
            },
            inputSchema: manifest.input,
            input: launch.input,
            missing,
            ...(message === undefined ? undefined : { message }),
            ...(open.length === 0 ? undefined : { waitingOn: waitingOnFrom(open) }),
            ...(unreachable === undefined ? undefined : { unreachable }),
            ...(teamId === undefined ? undefined : { teamId }),
            inferred: inferredOf(launch, usualRepoBindingId)
          }
        }),
      start: input => start(input, false),
      assign: input => start(input, true),
      checkHold: input => db.transaction(tx => Effect.asVoid(holdForBlockers(tx, input))),
      requireDeployedLoop: input =>
        requireDeployedLoop(db, input).pipe(Effect.catchTag('EffectDrizzleQueryError', Effect.die)),
      createTask: input =>
        Effect.gen(function* () {
          const task = yield* taskCommands.create({
            ...input.task,
            workspaceId: input.workspaceId,
            origin: { kind: 'manual' },
            actor: { type: input.actor.actorType === 'human' ? 'human' : 'agent', id: input.actor.actorId },
            cause: { kind: 'person', userId: input.requestedByUserId },
            launching: true
          })

          return yield* start({ ...input, task: task.id }, true).pipe(
            Effect.map(started => ({ task, started })),
            Effect.catch(error =>
              Effect.succeed({
                task,
                refused: {
                  code:
                    error instanceof ApplicationError
                      ? error.code
                      : Schema.is(AdmissionsHeld)(error)
                        ? error._tag
                        : 'start_refused',
                  reason: error.message
                }
              })
            )
          )
        }),
      projected: run => projectedRun(run).pipe(readingOneSnapshot),
      projectedStatuses: runIds =>
        Effect.flatMap(currentDate, now => runProjectedStatuses(db, store, runIds, now)).pipe(readingOneSnapshot),
      show: runId =>
        Effect.gen(function* () {
          const reader = yield* TeamReader
          const run = yield* runRow(runId, reader)
          const waiting = programDigest(run) === null ? [] : [...(yield* store.waiting(runId))]

          const {
            attempts,
            asked,
            children,
            unsettled,
            below,
            descendants,
            journaled,
            verified,
            stalls,
            closures,
            events,
            artifacts,
            steers,
            shownOf,
            slotWaitOf,
            graph,
            header
          } = yield* Effect.all(
            {
              attempts: db
                .select({
                  ...launchedColumns,
                  ...launchedAttemptColumns,
                  ...unstartedJudgeColumns,
                  ...classifierAttemptColumns
                })
                .from(stepAttempts)
                .where(and(eq(stepAttempts.runId, runId), isNotNull(stepAttempts.deferredName)))
                .orderBy(asc(stepAttempts.createdAt), asc(stepAttempts.attempt)),
              asked: db.select().from(questions).where(eq(questions.runId, runId)).orderBy(asc(questions.createdAt)),
              children: db
                .select({
                  id: runs.id,
                  deferredName: runs.parentDeferredName,
                  status: runs.status,
                  createdAt: runs.createdAt
                })
                .from(runs)
                .where(and(eq(runs.parentRunId, runId), readableRun(reader)))
                .orderBy(asc(runs.createdAt)),
              unsettled: unsettledBelow(db, [runId]),
              below: questionsBelow(db, [runId]),
              descendants: runsBelow(db, runId),
              journaled: db
                .select()
                .from(runJournalActivities)
                .where(eq(runJournalActivities.runId, runId))
                .orderBy(asc(runJournalActivities.createdAt)),
              verified: db
                .select()
                .from(runVerifications)
                .where(and(eq(runVerifications.runId, runId), eq(runVerifications.status, 'completed')))
                .orderBy(asc(runVerifications.completedAt)),
              stalls: db
                .select({ step: runVerifications.step, stalls: runVerifications.stallsJson })
                .from(runVerifications)
                .where(and(eq(runVerifications.runId, runId), sql`${runVerifications.stallsJson} <> '[]'::jsonb`)),
              closures: db
                .select()
                .from(runClosures)
                .where(eq(runClosures.runId, runId))
                .orderBy(desc(runClosures.createdAt), desc(runClosures.id)),
              events: db
                .select({
                  id: runEvents.id,
                  type: runEvents.type,
                  actorJson: runEvents.actorJson,
                  occurredAt: runEvents.occurredAt
                })
                .from(runEvents)
                .where(eq(runEvents.rootRunId, runId))
                .orderBy(asc(runEvents.occurredAt)),
              artifacts: store.lineageArtifacts(runId, reader),
              steers: steersOf(db, runId),
              shownOf: Effect.flatMap(currentDate, now =>
                runDisplays(db, store, [{ ...runFromRow(run), waiting }], now)
              ),
              slotWaitOf: Effect.flatMap(currentDate, now => slotWaitsOf(db, store, [runId], now)),
              graph: Effect.flatMap(currentDate, now => readRunGraph(db, store, run, now)),
              header: runHeaderOf(db, run)
            },
            { concurrency: 8 }
          )

          const activities = yield* Effect.forEach(
            journaled.filter(({ name }) => !stepLaunch.test(name) && !isRunTicketsPart(name) && !isPhaseRecord(name)),
            activity =>
              Effect.map(activitySucceeded(activity.name, activity.exitJson), ok => ({
                name: activity.name,
                attempt: activity.attempt,
                status: ok ? ('succeeded' as const) : ('failed' as const),
                recordedAt: activity.createdAt.toISOString()
              }))
          )

          const withTrees = verified.filter(
            (v): v is typeof v & { readonly treeFingerprint: string } => v.treeFingerprint !== null
          )

          const checksByVerification = yield* verificationChecksBatch(
            db,
            withTrees.map(verification => ({
              ...verification,
              headTree: verification.treeFingerprint,
              baselineTree: verification.baselineTreeFingerprint ?? undefined
            }))
          )

          const evidence = verified.map(verification =>
            verification.treeFingerprint === null
              ? []
              : (checksByVerification.get(verification.id) ?? []).flatMap(({ head, preExisting, notRun }) =>
                  head === undefined
                    ? []
                    : [
                        {
                          id: head.id,
                          step: verification.step,
                          name: head.name,
                          command: head.command,
                          status: head.status,
                          preExisting,
                          revision: head.revision,
                          tree: head.treeFingerprint,
                          durationMs: head.durationMs,
                          outputTail: head.outputTail,
                          ...(head.fileIds.length === 0 || !verified.some(ofRun => ofRun.id === head.verificationId)
                            ? undefined
                            : { fileIds: head.fileIds }),
                          ...failedTestsField(head),
                          ...notRunFields(notRun),
                          ...skippedRerunField(head, notRun),
                          recordedAt: head.createdAt.toISOString()
                        }
                      ]
                )
          )

          const askedBelow = below.get(runId) ?? []

          const held = yield* heldTasks(
            db,
            [...asked.map(question => question.id), ...askedBelow.map(({ question }) => question.id)],
            reader
          )

          const shown = {
            run: runFromRow(run),
            steps: stepsOf(attempts, stepFallback),
            questions: asked.map(question => readQuestion(questionFromRow(question, reader?.person), held)),
            children: children.map(child => ({
              runId: child.id,
              name: (child.deferredName ?? '').replace(/^call\//, ''),
              status: child.status,
              createdAt: child.createdAt.toISOString(),
              unsettled: unsettled.get(child.id)
            })),
            waiting
          }

          const runTokens = tokensSpent(shown.steps.map(step => step.tokens))
          const tokensWithChildRuns = tokenTotal([runTokens, descendants.tokens])

          const stalledChecks = stalls
            .flatMap(verification => verification.stalls.map(stall => ({ step: verification.step, ...stall })))
            .toSorted((left, right) => Date.parse(left.stalledAt) - Date.parse(right.stalledAt))

          const failedDeploys = failedDeploysOf(verified)

          const asksBelow = askedBelow.map(({ name, question }) => ({ name, question: readQuestion(question, held) }))
          const slotWait = slotWaitOf(runId)

          const recorded = events.map(({ id, type, actorJson, occurredAt }) => ({
            id,
            type: isRunEventType(type) ? type : ('unknown' as const),
            ...(isRunActorRef(actorJson) ? { actor: actorJson } : undefined),
            occurredAt: occurredAt.toISOString()
          }))

          const actedBy = ({ actor }: (typeof recorded)[number]) =>
            actorEntities(actor === undefined ? undefined : actorOfRunEvent(actor))

          const refsOf = yield* entityRefsOf(db, recorded.flatMap(actedBy), { workspaceId: run.workspaceId, reader })

          return {
            ...shown,
            questionsBelow: asksBelow,
            queuedBelow: [...slotWait.queuedChildren.values()].flat(),
            runsBelow: descendants.runs,
            header,
            ...shownOf({ ...shown.run, waiting }),
            graph,
            activities,
            artifacts: artifacts.filter(artifact => artifact.runId === runId),
            findings: artifacts.filter(artifact => artifact.kind === 'review-findings'),
            events: recorded.map(event => ({ ...event, refs: refsOf(actedBy(event)) })),
            evidence: evidence.flat(),
            ...(stalledChecks.length === 0 ? undefined : { stalledChecks }),
            ...(failedDeploys.length === 0 ? undefined : { failedDeploys }),
            steers: [...steers],
            ...(runTokens === undefined ? undefined : { tokens: runTokens }),
            ...(tokensWithChildRuns === undefined ? undefined : { tokensWithChildRuns }),
            closures: closures.map(closure => ({
              kind: closure.kind,
              ...(closure.reason === null ? undefined : { reason: closure.reason }),
              closedByUserId: closure.closedByUserId,
              closedAt: closure.createdAt.toISOString()
            }))
          }
        }).pipe(
          readingOneSnapshot,
          Effect.flatMap(({ graph, ...shown }) => Effect.map(graph(), graph => ({ ...shown, graph })))
        ),
      steer: input =>
        Effect.flatMap(currentDate, now => db.transaction(tx => sendSteer(tx, { ...input, now }))).pipe(
          Effect.tap(() => wakeSteeredWaits(db, input.runId))
        ),
      steerBranchWriters: ({ parts, idempotencyKey, ...input }) =>
        Effect.flatMap(currentDate, now =>
          db.transaction(tx =>
            Effect.forEach(parts, (text, index) =>
              sendSteer(tx, {
                ...input,
                text,
                idempotencyKey: `${idempotencyKey}:${index + 1}`,
                branchWriters: true,
                now
              })
            )
          )
        ),
      reviewRecipient: changeRequestId =>
        Effect.gen(function* () {
          const recipient = yield* reviewRecipient(db, changeRequestId, yield* currentDate)

          if (recipient.kind !== 'settled') return recipient
          const { writer } = recipient

          const manifest = yield* typeLoopManifest(db, {
            workspaceId: writer.workspaceId,
            ...(writer.teamId === undefined ? undefined : { teamId: writer.teamId }),
            loop: writer.loopId
          })

          if (Option.isNone(manifest))
            return {
              kind: 'none',
              reason: `The ${writer.loopId} Loop that wrote this ChangeRequest no longer resolves, so no Run can be started on it`
            } satisfies ReviewRecipient

          return 'changeRequestId' in launchInputSchema(manifest.value.input).properties
            ? recipient
            : ({
                kind: 'none',
                reason: `The ${writer.loopId} Loop that wrote this ChangeRequest cannot work on an open ChangeRequest, so no Run can be started on it`
              } satisfies ReviewRecipient)
        }),
      list: ({ task: ref, ...input }) =>
        Effect.gen(function* () {
          const task = ref === undefined ? undefined : yield* findTask(input.workspaceId, ref)

          if (ref !== undefined && task === undefined) return { items: [] }

          return yield* listRuns(
            db,
            store,
            { ...input, ...(task === undefined ? undefined : { taskId: task.id }) },
            yield* currentDate
          )
        }).pipe(readingOneSnapshot),
      wait: input =>
        Effect.gen(function* () {
          const deadline = (yield* currentDate).getTime() + input.timeoutMillis

          while (true) {
            const mark = yield* runChanges.mark
            const readAt = (yield* currentDate).getTime()
            const timedOut = readAt >= deadline

            const { run, waited } = yield* Effect.gen(function* () {
              const run = yield* runRow(input.runId)
              const reader = yield* TeamReader

              const open = (yield* openQuestions(input.runId)).map(question =>
                questionFromRow(question, reader?.person)
              )

              const reason = ((): RunWaitResult['reason'] | undefined => {
                if (input.until === 'attention' && open.length > 0) return 'question'

                switch (run.status) {
                  case 'completed':
                    return 'completed'
                  case 'failed':
                  case 'expired':
                    return 'failed'
                  case 'canceled':
                    return 'stopped'
                  default:
                    return timedOut ? 'timeout' : undefined
                }
              })()

              return {
                run,
                waited:
                  reason === undefined
                    ? undefined
                    : {
                        reason,
                        run: yield* projectedRun(runFromRow(run)),
                        questions: yield* readQuestions(db, open, yield* TeamReader)
                      }
              }
            }).pipe(readingOneSnapshot)

            if (waited !== undefined) return waited
            const remaining = Math.max(0, deadline - (yield* currentDate).getTime())

            // Only program Runs (those with a bundle) publish live events on change; others are re-read on the gap alone.
            if (run.kitBundleDigest !== null)
              yield* Effect.timeoutOption(runChanges.changedSince(run.workspaceId, mark), remaining)
            const sinceRead = (yield* currentDate).getTime() - readAt
            yield* Effect.sleep(Math.min(remaining, Math.max(0, RunWaitReadGapMillis - sinceRead)))
          }
        }),
      answer: input =>
        Effect.gen(function* () {
          const run = yield* runRow(input.runId)
          const open = yield* openQuestions(input.runId)

          const named = (question: typeof questions.$inferSelect) =>
            question.id === input.question || question.stepKey === input.question

          const matching = input.question === undefined ? open : open.filter(named)

          // Read after the open ones, so a Question settled between the two reads is still found here.
          const confirmed = (yield* feedbackConfirmsAnsweredBy(input.runId, input.answeredByUserId)).filter(
            question => input.question === undefined || named(question)
          )

          // A retry settles no Question opened since; a repeated Send returns its Feedback, even once the Run is closed.
          const replayed =
            confirmed.find(question => question.answerJson?.idempotencyKey === input.idempotencyKey) ??
            (matching.length === 0 && input.value === sendOption
              ? confirmed.find(question => question.answerJson?.value === sendOption)
              : undefined)

          if (replayed !== undefined) {
            const question = questionFromRow(replayed)
            yield* input.authorize(question)

            return yield* store.answerQuestion({
              questionId: question.id,
              value: input.value,
              answeredByUserId: input.answeredByUserId,
              idempotencyKey: input.idempotencyKey
            })
          }

          yield* refuseClosed(run)

          if (matching.length === 0)
            return yield* new ApplicationError(
              'question_not_open',
              input.question === undefined
                ? 'The Run has no open Question'
                : `The Run has no open Question named "${input.question}"`
            )

          if (matching.length > 1 || matching[0] === undefined)
            return yield* new ApplicationError(
              'question_name_required',
              `Several Questions are open; name one by id: ${matching.map(question => `${question.id} (${question.stepKey})`).join(', ')}`
            )
          const question = questionFromRow(matching[0])
          yield* input.authorize(question)

          return yield* store.answerQuestion({
            questionId: question.id,
            value: input.value,
            answeredByUserId: input.answeredByUserId,
            ...(input.byAgent === true ? { byAgent: true } : undefined),
            idempotencyKey: input.idempotencyKey
          })
        }),
      pause,
      resume,
      recover,
      converse: conversationOperations(db, noticed),
      actions,
      myTeams: input =>
        Effect.gen(function* () {
          const teamIds =
            input.teamId === undefined
              ? yield* teams.teamsOf(input.workspaceId, UserId.make(input.userId))
              : [input.teamId]

          return yield* readMyTeams(db, store, {
            workspaceId: input.workspaceId,
            teamIds,
            teamless: input.teamId === undefined,
            userId: input.userId,
            now: yield* currentDate
          })
        }),
      reviewQueue: input =>
        Effect.gen(function* () {
          const teamIds = yield* teams.teamsOf(input.workspaceId, UserId.make(input.userId))

          return yield* readReviewQueue(db, store, {
            workspaceId: input.workspaceId,
            userId: input.userId,
            teamIds,
            teamless: true,
            workspaceAdmin: input.workspaceAdmin,
            memories: input.memories,
            peopleAmong: userIds =>
              teams.peopleAmong(
                input.workspaceId,
                userIds.map(userId => UserId.make(userId))
              ),
            taskStatuses: taskIds =>
              taskQueries.projectedStatuses({
                workspaceId: input.workspaceId,
                taskIds: taskIds.map(taskId => TaskId.make(taskId))
              })
          })
        }),
      action: input =>
        Effect.gen(function* () {
          const action = (yield* actions(input.runId)).find(candidate => candidate.id === input.actionId)

          if (action === undefined)
            return yield* new ApplicationError(
              'action_not_offered',
              `"${input.actionId}" is not an action this Run offers now`
            )

          switch (action.kind) {
            case 'stop':
              yield* store.stop(input.runId, undefined, input.requestedByUserId)

              return { action: action.id, run: runFromRow(yield* runRow(input.runId)) }
            case 'pause':
              return { action: action.id, run: yield* pause(input.runId, input.actor) }
            case 'resume':
              return { action: action.id, run: yield* resume(input.runId, undefined, input.actor) }
            case 'offer': {
              yield* refuseOverride(input)
              const from = yield* runRow(input.runId)

              // The offered Run starts in its Task's current Team, which may no longer be this Run's.
              const task = from.taskId === null ? undefined : yield* namedTask(from.workspaceId, from.taskId)
              const loop = action.loop ?? action.id
              const teamId = (loop === buildLoopId && task !== undefined ? task.teamId : from.teamId) ?? undefined
              const rerun = loop === from.loopId

              const manifest = yield* manifestFor({
                loop,
                workspaceId: from.workspaceId,
                teamId,
                ...(rerun && from.parentRunId !== null ? { parentRunId: from.parentRunId } : undefined)
              })

              const declared = launchInputSchema(manifest.input).properties

              // A field this Run took from an Input Default is the offered Run's to resolve, not its own Input.
              const defaultedHere = new Set(
                (from.inputSourcesJson ?? []).flatMap(source => (source.layer === 'run' ? [] : [source.field]))
              )

              const carried = RuntimeType.isJsonObject(from.inputJson)
                ? Object.fromEntries(Object.entries(from.inputJson).filter(([field]) => !defaultedHere.has(field)))
                : {}

              const built = offeredActions((yield* manifestFor({ run: from })).offers, from.outputJson).find(
                offer => offer.id === action.id
              )?.built

              const pushed = pushedBranch(from)
              const branch = pushed ? from.branch : yield* pushedBaseOf(from)

              const launch = inferLaunch({
                context: {
                  ...(teamId === undefined ? undefined : { teamId }),
                  ...(branch === null ? undefined : { branch })
                },
                loop: {
                  input: manifest.input,
                  writes: manifest.writes,
                  ...(manifest.outcome === undefined ? undefined : { outcome: manifest.outcome })
                },
                candidates: { repositories: [], changeRequests: [] },
                given: {
                  ...Object.fromEntries(
                    Object.entries(carried).filter(([field]) => field in declared && field !== 'branch')
                  ),
                  ...(from.taskId !== null && 'taskId' in declared ? { taskId: from.taskId } : undefined),
                  ...(from.repoBindingId !== null && 'repoBindingId' in declared
                    ? { repoBindingId: from.repoBindingId }
                    : undefined),
                  // The offered Loop starts where this Run left off: on its branch, at its head, or where this Run
                  // started when it never pushed its branch.
                  ...(branch !== null && 'branch' in declared ? { branch } : undefined),
                  ...(pushed && 'revision' in declared ? { revision: from.headRevision } : undefined),
                  ...(built === undefined
                    ? undefined
                    : Object.fromEntries(Object.entries(built).filter(([field]) => field in declared)))
                }
              })

              const defaulted = yield* defaultedFields(db, {
                workspaceId: from.workspaceId,
                teamId,
                taskId: from.taskId ?? undefined,
                loop,
                schema: manifest.input,
                input: launch.input,
                requestedByUserId: input.requestedByUserId
              })

              const missing = launch.missing.filter(
                field => (field !== 'taskId' || from.taskId === null) && !defaulted.has(field)
              )

              if (missing.length > 0) return yield* inputMissing(loop, missing)

              const taskId = from.taskId

              // A Child Run's rerun is its parent's to take, not a second top-level Build.
              const reuses =
                taskId !== null && loop === buildLoopId && from.parentRunId === null && input.fresh !== true

              // Without its Mission, a rerun would be held to none of the Mission's rules, such as its delivery grant.
              const subject =
                rerun && taskId === null && from.parentRunId === null ? subjectOf(from.contextJson) : undefined

              if (subject !== undefined)
                yield* requireSubjectSeen({
                  workspaceId: from.workspaceId,
                  requestedByUserId: input.requestedByUserId,
                  ...subject
                })

              return yield* db.transaction(() =>
                Effect.gen(function* () {
                  if (taskId !== null) yield* lockTask(taskId)

                  const reused = reuses
                    ? yield* reusedBuild(taskId, {
                        requestedByUserId: input.requestedByUserId,
                        instead: 'Take it fresh to start another.'
                      })
                    : undefined

                  if (reused !== undefined) return { action: action.id, run: runFromRow(reused), reused: true }

                  return {
                    action: action.id,
                    run: yield* admit({
                      ...(loop === buildLoopId ? { buildExcept: rerun ? yield* ancestryOf(db, from) : [] } : undefined),
                      workspaceId: from.workspaceId,
                      teamId,
                      loop,
                      input: launch.input,
                      ...(taskId === null ? undefined : { taskId }),
                      ...subject,
                      actor: input.actor,
                      requestedByUserId: input.requestedByUserId,
                      overrideBlockers: input.overrideBlockers,
                      inputNotTheirs:
                        built !== undefined || !RuntimeType.isString(from.triggerJson.metadata?.['inputGivenBy']),
                      releaseNowByHuman:
                        rerun &&
                        built === undefined &&
                        input.actor.actorType === 'human' &&
                        from.triggerJson.metadata?.['releaseNowByHuman'] === true,
                      // A rerun of a failed Child Run is its parent's Child Run when that parent awaits it with `childRetried`.
                      ...(rerun ? { retries: from.id } : undefined)
                    })
                  }
                })
              )
            }
          }
        })
    })
  })
)
