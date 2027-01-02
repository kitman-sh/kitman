import { runSubjectsIn } from './run-events'
import { encodeJsonStringSync } from '@kitman/core/json'
import { needsDecisionCode } from '@kitman/core/needs-decision'
import { redactCredentials } from '@kitman/core/redaction'
import {
  acceptsDrafts,
  checkedDecisionIn,
  decisionColumns,
  decisionFromRow,
  draftedOptionsFromRow
} from './program-run/decision-questions'
import { currentDate } from '@kitman/core/time'
import {
  type AskerReplyCreate,
  createId,
  type LiveEventPayload,
  LiveEventTypes,
  type NetworkHostRequest,
  type NetworkHostRequested,
  type QuestionMessage,
  type Run,
  type Question,
  type ReadQuestion,
  type QuestionAdvice,
  type QuestionRecommendation,
  questionAdvice,
  questionOptionsProblem,
  recommendationProblem,
  recommendedDefault,
  runFileReferences,
  splitBlock,
  splitDecisionProblem,
  splitQuestionOptions,
  splitCriteriaProblem,
  splitEntriesProblem,
  trimmedSplitEntries,
  type QuestionSplit,
  type SplitEntry,
  stepDecision,
  type StepDecisionAsk,
  stepDecisionLeftToAuto,
  unansweredQuestionReason,
  stepCredentialMatches,
  validateAgentOutput,
  type StepAttempt,
  type StepAttemptSessionUpdateList,
  type StepBrief,
  type StepFailedCheck,
  type StepOutputSubmissionResult,
  type SkippedChoice,
  safeFailureSummary,
  storableNeedsDecision,
  shownAnswerSchema,
  type VisionRecordPage,
  type VisionRecordQuery,
  type StepSessionUpdate
} from '@kitman/core'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  liveEventFanoutChannel,
  liveEvents,
  liveEventsCommitLock,
  questions,
  runFiles,
  runs,
  stepAttemptRefusals,
  stepAttempts,
  tasks,
  teams,
  workSessionUpdates,
  workUnits
} from '@kitman/db'
import { cursorInstantOf } from '@kitman/db/cursor-instant'
import { beforeCommit } from '@kitman/db/pg'
import { experimentSideAttempt } from '@kitman/db/runs-below'
import { readableRun, TeamReader } from '@kitman/db/team-reader'
import { and, asc, desc, eq, getTableColumns, inArray, isNull, not, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { KitmanDb } from './db'
import { lockEventWaits } from './event-waits'
import { resolveRun } from './notifications'
import { readQuestions } from './held-tasks'
import { decodeInstantCursor, encodeInstantCursor } from './instant-cursor'
import { isJudgement } from './oversight'
import { enqueueLiveExperimentSideAttempts } from './experiment-paired'
import {
  hasExperimentSideAttemptOutputIn,
  isExperimentSideAttempt,
  lockExperimentOfSideAttemptIn,
  recordExperimentSideAttemptOutputIn
} from './experiment-side-attempts'
import { evaluateAutoStopForExperimentIds } from './experiment-verdicts'
import { isClassifierStep } from './program-run/classifier-step'
import { requestNetworkHostIn } from './network-host-requests'
import type { RunFileScope } from './run-file.store'
import { settleAgentStep, type Transaction } from './program-journal'
import { lockRuns, recordRunDisplays } from './run-display-record'
import { tellOfFoundLogin } from './runner-people'
import { humanOnlyClass } from './program-run/human-only'
import { announceQuestionWritingIn, askerReplyIn } from './program-run/question-thread'
import { startBudgetClock, stopBudgetClock } from './program-run/step-budget'
import { endedPmTurnIfOpen, pmTurnLapseReason } from './program-run/pm-turn'
import { isPmRunIn } from './pm-questions'
import { stepWaitsOnQuestion } from './program-run/refused-push'
import {
  announceQuestionWithPmTurnIn,
  attended,
  decodedSchema,
  defaultDueAt,
  fullAuto,
  takeByAuto,
  takeDueDefault
} from './program-run/questions'
import { uncheckedFailureSummary } from './program-run/shared'
import { leaseHolderServes } from './runner-eligibility'
import { SecretStore } from './secret.store'
import { stepFailedCheck, stepFailedChecks, type StepFailedCheckOutput } from './step-checks'
import { readVisionRecord } from './vision-record'
import type { ReadableAs } from './vision-record-pages'
import { Notifications } from '@kitman/tasks/application'
import { withoutStrayDoneWhen } from '@kitman/oversight'

type LegacyStepQuestion = QuestionRecommendation & {
  readonly prompt: string
  /** The person may answer in words beside the options. */
  readonly freeText?: boolean
  readonly split?: readonly SplitEntry[]
  /** Only a person may answer it; Kitman also holds a split, or an ask after a refusal, to a person. */
  readonly humanOnly?: boolean
}

/** What an agent asks: in the decision schema, or in the old shape until ask-cutover deletes it. */
export type StepQuestion = StepDecisionAsk | LegacyStepQuestion

interface StepCredentialInput {
  readonly attemptId: string
  readonly credential: string
  readonly secret: string
}

export interface RunServiceValue {
  readonly get: (runId: string) => Effect.Effect<Run, Error>
  readonly getStepAttempt: (attemptId: string) => Effect.Effect<StepAttempt, Error>
  readonly getQuestion: (questionId: string, viewerUserId?: string) => Effect.Effect<Question, Error>
  readonly listRunQuestions?: (runId: string) => Effect.Effect<readonly ReadQuestion[], Error>
  readonly listTaskQuestions: (taskId: string, limit: number) => Effect.Effect<readonly ReadQuestion[], Error>
  readonly listStepAttempts: (runId: string) => Effect.Effect<readonly StepAttempt[], Error>
  /** The SessionUpdates one of the Run's StepAttempts recorded, oldest first. */
  readonly listStepSessionUpdates: (input: {
    readonly runId: string
    readonly stepAttemptId: string
    readonly limit?: number
    readonly cursor?: string
  }) => Effect.Effect<StepAttemptSessionUpdateList, Error>
  /** `brief: false` leaves out each attempt's brief, for views that show attempts but not what their agents were told. */
  readonly listTaskStepAttempts: (
    taskId: string,
    limit: number,
    options?: { readonly brief: boolean }
  ) => Effect.Effect<readonly StepAttempt[], Error>
  /** Stores the brief a StepAttempt launches with; the first brief recorded is kept. */
  readonly recordStepBrief?: (input: {
    readonly attemptId: string
    readonly brief: StepBrief
  }) => Effect.Effect<StepBrief, Error>
  readonly stepBrief?: (input: StepCredentialInput) => Effect.Effect<StepBrief, Error>
  readonly submitStepOutput?: (
    input: StepCredentialInput & { readonly output: JsonObject }
  ) => Effect.Effect<StepOutputSubmissionResult, Error>
  /** A program agent Step's SessionUpdate, which a retry of the Step gets as handoff. */
  readonly recordStepSessionUpdate?: (input: StepCredentialInput & StepSessionUpdate) => Effect.Effect<void, Error>
  /** An agent's Question from its StepAttempt, put on the Run for a human to answer. */
  readonly askFromStep?: (input: StepCredentialInput & StepQuestion) => Effect.Effect<Question, Error>
  /** The asker's reply in a Question's conversation, from a Step of the Run that asked it. */
  readonly askerReply?: (
    input: StepCredentialInput & { readonly questionId: string; readonly reply: AskerReplyCreate }
  ) => Effect.Effect<QuestionMessage, Error>
  /** Asks a person to let the agent's Environment reach a host, answering at once; the Step works on. */
  readonly requestNetworkHost?: (
    input: StepCredentialInput & NetworkHostRequest
  ) => Effect.Effect<NetworkHostRequested, Error>
  /**
   * Records on the StepAttempt an operation the Kitman API refused it as needing a person or a wider grant, so a
   * Question it asks afterwards is human-only.
   */
  readonly recordStepRefusal?: (
    input: StepCredentialInput & { readonly operation: string }
  ) => Effect.Effect<void, Error>
  /** The scope the StepAttempt's agent keeps Run Files under, and its Step. */
  readonly stepFileScope?: (
    input: StepCredentialInput & { readonly write?: boolean }
  ) => Effect.Effect<RunFileScope & { readonly step: string; readonly teamId?: string | null }, Error>
  readonly stepFailedChecks?: (input: StepCredentialInput) => Effect.Effect<readonly StepFailedCheck[], Error>
  readonly stepFailedCheck?: (
    input: StepCredentialInput & { readonly evidenceId: string }
  ) => Effect.Effect<StepFailedCheckOutput & { readonly workspaceId: string }, Error>
  /** What a Vision's PM ranks Missions by, for the agent of the Vision's current PM Run. */
  readonly stepVisionRecord?: (
    input: StepCredentialInput & { readonly query: VisionRecordQuery; readonly readableAs: ReadableAs }
  ) => Effect.Effect<VisionRecordPage, Error>
  /** A Question the StepAttempt asked, with its answer once there is one. */
  readonly stepQuestion?: (
    input: StepCredentialInput & { readonly questionId: string }
  ) => Effect.Effect<Question, Error>
  /** Withdraws an open Question this StepAttempt asked; a Question of another Run or StepAttempt is refused. */
  readonly withdrawStepQuestion?: (
    input: StepCredentialInput & { readonly questionId: string }
  ) => Effect.Effect<Question, Error>
}

export class RunService extends Context.Service<RunService, RunServiceValue>()('RunService') {}

export function runFromRow(row: typeof runs.$inferSelect): Run {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ...(row.teamId === null ? undefined : { teamId: row.teamId }),
    ...(row.taskId === null ? undefined : { taskId: row.taskId }),
    ...(row.sessionId === null ? undefined : { sessionId: row.sessionId }),
    loopId: row.loopId,
    ...(row.role === null ? undefined : { role: row.role }),
    ...(row.kitVersionId === null ? undefined : { kitVersionId: row.kitVersionId }),
    resourceVersion: row.resourceVersion,
    status: row.status,
    trigger: row.triggerJson,
    state: row.stateJson,
    ...(row.kitBundleDigest === null ? undefined : { loopDigest: row.kitBundleDigest }),
    ...(row.loopLayer === null ? undefined : { loopLayer: row.loopLayer }),
    ...(row.loopVersion === null ? undefined : { loopVersion: row.loopVersion }),
    ...(row.continuesRunId === null ? undefined : { continuesRunId: row.continuesRunId }),
    ...(row.parentRunId === null ? undefined : { parentRunId: row.parentRunId }),
    ...(row.startedByRunId === null ? undefined : { startedByRunId: row.startedByRunId }),
    ...(row.purpose === null ? undefined : { purpose: row.purpose }),
    ...(row.sandbox === null ? undefined : { sandbox: row.sandbox }),
    attempt: row.attempt,
    ...(row.retriedByRunId === null
      ? undefined
      : { retriedBy: { runId: row.retriedByRunId, reason: row.retryReason ?? '' } }),
    ...(row.outputJson === null ? undefined : { output: row.outputJson }),
    ...(row.failureSummary === null ? undefined : { failureSummary: safeFailureSummary(row.failureSummary) }),
    ...(row.latestClosureJson === null ? undefined : { closure: row.latestClosureJson }),
    ...(row.alignmentJson === null ? undefined : { alignment: row.alignmentJson }),
    ...(row.pausedAt === null ? undefined : { pausedAt: row.pausedAt.toISOString() }),
    ...(row.pausedByJson === null ? undefined : { pausedBy: row.pausedByJson }),
    ...(row.startedAt === null ? undefined : { startedAt: row.startedAt.toISOString() }),
    ...(row.completedAt === null ? undefined : { completedAt: row.completedAt.toISOString() }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

const {
  briefJson,
  launchJson: _launch,
  captureJson: _capture,
  submittedOutputJson: _submittedOutput,
  ...summaryColumns
} = getTableColumns(stepAttempts)

/**
 * A Step Attempt's columns, less the brief, launch, capture and submitted Output that can each run to many KB, with the lease of
 * its Work Unit: the query left-joins `work_units` on the attempt's id.
 */
export const stepAttemptSummaryColumns = {
  ...summaryColumns,
  leaseOwnerId: workUnits.leaseOwnerId,
  leaseRunnerReplicaId: workUnits.leaseRunnerReplicaId,
  leaseId: workUnits.leaseId,
  fencingToken: workUnits.fencingToken,
  capacitySlot: workUnits.capacitySlot,
  leaseExpiresAt: workUnits.leaseExpiresAt,
  lastHeartbeatAt: workUnits.lastHeartbeatAt,
  claimIdempotencyKey: workUnits.claimIdempotencyKey
}

const stepAttemptColumns = {
  ...stepAttemptSummaryColumns,
  briefJson,
  skippedChoices: sql<readonly SkippedChoice[] | null>`${stepAttempts.launchJson}->'skipped'`
}

type StepAttemptRow = Omit<
  typeof stepAttempts.$inferSelect,
  'briefJson' | 'launchJson' | 'captureJson' | 'submittedOutputJson'
> & {
  readonly leaseOwnerId: string | null
  readonly leaseRunnerReplicaId: string | null
  readonly leaseId: string | null
  readonly fencingToken: string | null
  readonly capacitySlot: string | null
  readonly leaseExpiresAt: Date | null
  readonly lastHeartbeatAt: Date | null
  readonly claimIdempotencyKey: string | null
  readonly briefJson?: StepBrief | null
  readonly skippedChoices?: readonly SkippedChoice[] | null
}

export function stepAttemptFromRow(row: StepAttemptRow): StepAttempt {
  const lease =
    row.leaseOwnerId === null || row.leaseId === null || row.fencingToken === null || row.leaseExpiresAt === null
      ? undefined
      : {
          ownerId: row.leaseOwnerId,
          ...(row.leaseRunnerReplicaId === null ? undefined : { runnerReplicaId: row.leaseRunnerReplicaId }),
          leaseId: row.leaseId,
          fencingToken: row.fencingToken,
          ...(row.capacitySlot === null ? undefined : { capacitySlot: row.capacitySlot }),
          expiresAt: row.leaseExpiresAt.toISOString(),
          ...(row.lastHeartbeatAt === null ? undefined : { lastHeartbeatAt: row.lastHeartbeatAt.toISOString() })
        }

  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ...(row.teamId === null ? undefined : { teamId: row.teamId }),
    ...(row.taskId === null ? undefined : { taskId: row.taskId }),
    ...(row.sessionId === null ? undefined : { sessionId: row.sessionId }),
    runId: row.runId,
    stepKey: row.stepKey,
    sequence: row.sequence,
    required: row.required,
    attempt: row.attempt,
    ...(row.retryOfAttemptId === null ? undefined : { retryOfAttemptId: row.retryOfAttemptId }),
    status: row.status,
    inputManifest: row.inputManifestJson,
    execution: row.executionJson,
    ...(row.outputJson === undefined || row.outputJson === null ? undefined : { output: row.outputJson }),
    ...(row.briefJson === undefined || row.briefJson === null ? undefined : { brief: row.briefJson }),
    ...(row.failureSummary === null ? undefined : { failureSummary: safeFailureSummary(row.failureSummary) }),
    reviewEvidence: row.reviewEvidenceJson,
    ...(row.skippedChoices === undefined || row.skippedChoices === null
      ? undefined
      : { skippedChoices: row.skippedChoices }),
    ...(lease === undefined ? undefined : { lease }),
    ...(row.claimIdempotencyKey === null ? undefined : { claimIdempotencyKey: row.claimIdempotencyKey }),
    ...(row.terminalIdempotencyKey === null ? undefined : { terminalIdempotencyKey: row.terminalIdempotencyKey }),
    ...(row.startedAt === null ? undefined : { startedAt: row.startedAt.toISOString() }),
    ...(row.completedAt === null ? undefined : { completedAt: row.completedAt.toISOString() }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

export const questionRow = (question: QuestionAdvice) => {
  const advice = questionAdvice(question)

  return {
    ...(advice.optionDescriptions === undefined
      ? undefined
      : { optionDescriptionsJson: { ...advice.optionDescriptions } }),
    ...(advice.recommended === undefined ? undefined : { recommended: advice.recommended }),
    ...(advice.recommendationReason === undefined ? undefined : { recommendationReason: advice.recommendationReason }),
    ...(advice.informationOnly === true ? { informationOnly: true } : undefined)
  }
}

export function questionFromRow(row: typeof questions.$inferSelect, viewerUserId?: string): Question {
  const decision = decisionFromRow(row)
  const draftedOptions = draftedOptionsFromRow(row)

  const pendingAnswer =
    row.status === 'open' &&
    row.pendingAnswerJson !== null &&
    viewerUserId !== undefined &&
    row.pendingAnswerJson.answeredByUserId === viewerUserId
      ? row.pendingAnswerJson
      : undefined

  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ...(row.teamId === null ? undefined : { teamId: row.teamId }),
    ...(row.taskId === null ? undefined : { taskId: row.taskId }),
    runId: row.runId,
    stepKey: row.stepKey,
    waitId: row.waitId,
    ...(row.taskThreadEntryId === null ? undefined : { taskThreadEntryId: row.taskThreadEntryId }),
    prompt: redactCredentials(row.prompt),
    ...(row.options === null ? undefined : { options: row.options.map(option => redactCredentials(option)) }),
    ...(row.contract === 'decision' || (row.deferredName === null && row.stepAttemptId === null)
      ? undefined
      : { freeText: row.freeText }),
    ...(row.answerSchemaJson === null ? undefined : { answerSchema: shownAnswerSchema(row.answerSchemaJson) }),
    ...(row.optionDescriptionsJson === null
      ? undefined
      : {
          optionDescriptions: Object.fromEntries(
            Object.entries(row.optionDescriptionsJson).map(([option, description]) => [
              redactCredentials(option),
              redactCredentials(description)
            ])
          )
        }),
    ...(row.recommended === null ? undefined : { recommended: redactCredentials(row.recommended) }),
    ...(row.recommendationReason === null
      ? undefined
      : { recommendationReason: redactCredentials(row.recommendationReason) }),
    ...(row.informationOnly ? { informationOnly: true } : undefined),
    ...(row.splitJson === null
      ? undefined
      : {
          split: row.splitJson
        }),
    ...(row.deployFilesQuestionJson === null ? undefined : { deployFiles: row.deployFilesQuestionJson }),
    ...(row.networkHost === null
      ? undefined
      : {
          networkHost: {
            host: row.networkHost,
            ...(row.networkHostReason === null ? undefined : { reason: redactCredentials(row.networkHostReason) })
          }
        }),
    ...(row.networkHostProposalJson === null ? undefined : { networkHostProposal: row.networkHostProposalJson }),
    ...(row.humanOnly ? { humanOnly: true } : undefined),
    ...(row.refusedOperation === null ? undefined : { refusedOperation: row.refusedOperation }),
    responderPolicy: row.responderPolicyJson,
    ...(row.pmKind === null ||
    row.pmRecommendation === null ||
    row.pmReason === null ||
    (row.askedByRunId === null && row.handedOnByRunId === null)
      ? undefined
      : {
          pm: {
            kind: row.pmKind,
            recommendation: redactCredentials(row.pmRecommendation),
            reason: redactCredentials(row.pmReason),
            ...(row.askedByRunId === null ? undefined : { askedByRunId: row.askedByRunId }),
            ...(row.handedOnByRunId === null ? undefined : { handedOnByRunId: row.handedOnByRunId }),
            ...(row.pmRatedMine === null ? undefined : { mine: row.pmRatedMine })
          }
        }),
    ...(row.stepAttemptId === null || row.askedByRunId === null
      ? undefined
      : {
          askedByPm: {
            runId: row.askedByRunId,
            ...(row.pmRatedMine === null ? undefined : { mine: row.pmRatedMine })
          }
        }),
    ...(row.pmTurn === null
      ? undefined
      : {
          pmTurn:
            row.pmTurn === 'open' ? { level: row.pmTurnLevel ?? 'mission', state: 'open' as const } : ('ended' as const)
        }),
    ...(row.handedOnJson !== null && row.handedOnJson.length > 0
      ? {
          handedOn: row.handedOnJson.map(({ level, kind, reason }) => ({
            level,
            kind,
            reason: redactCredentials(reason)
          }))
        }
      : row.handedOnByRunId !== null && row.pmKind !== null && row.pmReason !== null
        ? {
            handedOn: [{ level: 'mission' as const, kind: row.pmKind, reason: redactCredentials(row.pmReason) }]
          }
        : undefined),
    ...(row.pmAnswerJson !== null
      ? {
          pmAnswer: {
            answeredByRunId: row.pmAnswerJson.answeredByRunId,
            reason: redactCredentials(row.pmAnswerJson.reason),
            kind: row.pmAnswerJson.kind,
            precedent: row.pmAnswerJson.precedent
          }
        }
      : row.answeredByRunId === null || row.pmReason === null
        ? undefined
        : { pmAnswer: { answeredByRunId: row.answeredByRunId, reason: redactCredentials(row.pmReason) } }),
    ...(row.pmTurn === 'ended' &&
    row.answeredByRunId === null &&
    (row.handedOnByRunId === null || row.pmTurnLapsedAt !== null) &&
    row.askedByRunId === null &&
    (row.pmReason !== null || row.pmTurnLapsedAt !== null)
      ? {
          pmPassed: {
            reason: redactCredentials(row.pmReason ?? pmTurnLapseReason()),
            ...(row.pmTurnLapsedAt === null ? undefined : { lapsedAt: row.pmTurnLapsedAt.toISOString() })
          }
        }
      : undefined),
    ...(row.approvesChangeRequestId === null ? undefined : { changeRequestId: row.approvesChangeRequestId }),
    ...(row.overturnsJson === null ? undefined : { overturns: row.overturnsJson }),
    ...(decision === undefined ? undefined : { decision }),
    ...(draftedOptions === undefined ? undefined : { draftedOptions }),
    acceptsDrafts: acceptsDrafts(row),
    askerWriting: row.status === 'open' && row.askerWriting,
    ...(row.confirmsFeedbackDraftId === null
      ? undefined
      : { feedbackConfirm: { draftId: row.confirmsFeedbackDraftId, payload: row.confirmsFeedbackPayload } }),
    status: row.status,
    ...(row.closedBecause === null ? undefined : { closedBecause: row.closedBecause }),
    ...(pendingAnswer === undefined ? undefined : { pendingAnswer }),
    ...(row.defaultValue === null ? undefined : { default: row.defaultValue }),
    ...(row.defaultAt === null ? undefined : { defaultAt: row.defaultAt.toISOString() }),
    ...(row.answerJson === null ? undefined : { answer: row.answerJson }),
    ...(row.resolutionOutcome === null ? undefined : { resolutionOutcome: row.resolutionOutcome }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.resolvedAt === null ? undefined : { resolvedAt: row.resolvedAt.toISOString() })
  }
}

const refusedOutputQuestion = (refusal: string): Omit<LegacyStepQuestion, 'split'> => ({
  prompt: `Kitman refused the agent's Output twice, so its Step waits for you instead of failing. ${refusal} Tell the agent how to correct it; your answer gives it another submission and one repair.`,
  recommended: 'Correct the fields the refusal names and submit again.',
  recommendationReason:
    'The refusal names each field, the rule it broke and where, without the value, which is enough to correct it; prose or a placeholder that looks like a credential is the usual cause.'
})

export const RunServiceLive = Layer.effect(
  RunService,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const secretStore = Option.getOrUndefined(yield* Effect.serviceOption(SecretStore))
    const noticed = Effect.provideService(Notifications, yield* Notifications)

    /** Text without the Run's Secret values; text Kitman cannot check is withheld. */
    const withoutSecretsOf = (runId: string, reason: string) =>
      secretStore === undefined
        ? Effect.succeed(reason)
        : secretStore
            .redactor(runId)
            .pipe(Effect.match({ onFailure: () => uncheckedFailureSummary, onSuccess: redact => redact(reason) }))

    const get = (runId: string) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .select()
          .from(runs)
          .where(and(eq(runs.id, runId), readableRun(yield* TeamReader)))
          .limit(1)

        if (row === undefined) return yield* new ApplicationNotFoundError('Run not found')

        return runFromRow(row)
      })

    const getStepAttempt = (attemptId: string) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .select(stepAttemptColumns)
          .from(stepAttempts)
          .leftJoin(workUnits, eq(workUnits.id, stepAttempts.id))
          .where(eq(stepAttempts.id, attemptId))
          .limit(1)

        if (row === undefined) return yield* new ApplicationNotFoundError('StepAttempt not found')

        return stepAttemptFromRow(row)
      })

    const credentialedAttempt = (input: StepCredentialInput) =>
      Effect.gen(function* () {
        const [leased] = yield* db
          .select({ attempt: stepAttempts, leaseId: workUnits.leaseId, fencingToken: workUnits.fencingToken })
          .from(stepAttempts)
          .innerJoin(workUnits, eq(workUnits.id, stepAttempts.id))
          .where(and(eq(stepAttempts.id, input.attemptId), leaseHolderServes(workUnits)))
          .limit(1)

        if (leased === undefined || leased.leaseId === null || leased.fencingToken === null)
          return yield* new ApplicationError('forbidden', 'The credential does not belong to this StepAttempt')

        const current = { leaseId: leased.leaseId, fencingToken: leased.fencingToken }

        // The agent of a Step its Runner took again uses an earlier lease's credential until that Runner follows it.
        const usable = [current, ...(leased.attempt.launchJson?.earlierLeases ?? [])]

        if (
          !usable.some(lease =>
            stepCredentialMatches(input.secret, input.credential, { stepAttemptId: leased.attempt.id, ...lease })
          )
        )
          return yield* new ApplicationError('forbidden', 'The credential does not belong to this StepAttempt')

        return { ...leased.attempt, ...current }
      })

    const runningAttempt = (input: StepCredentialInput) =>
      Effect.filterOrFail(
        credentialedAttempt(input),
        row => row.deferredName !== null && row.status === 'waiting',
        () => new ApplicationError('stale_lease', 'StepAttempt is no longer running')
      )

    /** The Task of the Run or of the nearest Run above it. */
    const runTaskId = (tx: Transaction, run: typeof runs.$inferSelect) =>
      Effect.gen(function* () {
        let current = run

        for (let depth = 0; current.taskId === null && current.parentRunId !== null && depth < 32; depth++) {
          const [parent] = yield* tx.select().from(runs).where(eq(runs.id, current.parentRunId)).limit(1)

          if (parent === undefined) break
          current = parent
        }

        return current.taskId ?? undefined
      })

    const splitRefused = (problem: string) =>
      new ApplicationError('question_split_invalid', `Question not asked. ${problem}`)

    /** The split as the Question records it, for the Task of the Run or of the Runs above it. */
    const proposedSplit = (tx: Transaction, run: typeof runs.$inferSelect, entries: readonly SplitEntry[]) =>
      Effect.gen(function* () {
        const taskId = yield* runTaskId(tx, run)

        if (taskId === undefined)
          return yield* splitRefused('This Run has no Task, so there is nothing to split: ask without `split`.')

        return { taskId, entries: trimmedSplitEntries(entries) } satisfies QuestionSplit
      })

    /** Refuses a split its Task does not allow, holding the Task and its Team until the Question is committed. */
    const confirmSplit = (tx: Transaction, run: typeof runs.$inferSelect, split: QuestionSplit) =>
      Effect.gen(function* () {
        const [task] = yield* tx
          .select({ criteria: tasks.acceptanceCriteriaJson, visibility: teams.visibility })
          .from(tasks)
          .innerJoin(teams, eq(teams.id, tasks.teamId))
          .where(and(eq(tasks.id, split.taskId), eq(tasks.workspaceId, run.workspaceId)))
          .for('share', { of: [tasks, teams] })
          .limit(1)

        if (task === undefined) return yield* splitRefused("The Run's Task is not found: ask without `split`.")

        if (task.visibility !== 'workspace')
          return yield* splitRefused(
            "The Run's Task is in a private Team, and a Task of a private Team cannot be split from a Run: ask without `split`."
          )

        const problem = splitCriteriaProblem(split.entries, task.criteria)

        if (problem !== undefined) return yield* splitRefused(problem)
      })

    /** What an agent's Question in the old shape stores, and the answer it takes when nobody gives one. */
    const legacyForm = (
      tx: Transaction,
      run: typeof runs.$inferSelect,
      input: LegacyStepQuestion,
      personOnly: boolean,
      now: Date
    ) =>
      Effect.gen(function* () {
        const offered = input.options === undefined ? undefined : splitQuestionOptions(input.options)
        const unattendedAnswer = personOnly ? undefined : recommendedDefault(input.recommended)
        const defaultAt = unattendedAnswer === undefined ? undefined : yield* defaultDueAt(tx, run, now, undefined)

        return {
          prompt: input.prompt,
          waits: personOnly,
          unattendedAnswer,
          defaultAt,
          columns: {
            options: offered === undefined ? null : offered.options,
            freeText: offered === undefined || input.freeText === true,
            ...questionRow({ ...input, ...offered }),
            ...(unattendedAnswer === undefined ? undefined : { defaultValue: unattendedAnswer }),
            ...(defaultAt === undefined ? undefined : { defaultAt })
          }
        }
      })

    /** As `legacyForm`, for one in the decision schema, checked as a Loop's is. */
    const decisionForm = (
      tx: Transaction,
      run: typeof runs.$inferSelect,
      input: StepDecisionAsk,
      personOnly: boolean,
      now: Date
    ) =>
      Effect.gen(function* () {
        const decision = yield* checkedDecisionIn(tx, run, stepDecision(input, personOnly), {
          now,
          humanOnly: personOnly
        })

        const answerSchema = decision.answerSchema === undefined ? undefined : decodedSchema(decision.answerSchema)

        // Added past the Workspace's limits, which bound what the agent wrote.
        const blocks =
          input.split === undefined
            ? decision.blocks
            : [...(decision.blocks ?? []), splitBlock(trimmedSplitEntries(input.split))]

        const recommendation = decision.recommendation

        return {
          prompt: input.question,
          waits: !stepDecisionLeftToAuto(input, personOnly),
          unattendedAnswer:
            decision.unattendedAuto ??
            ('value' in recommendation ? recommendedDefault(encodeJsonStringSync(recommendation.value)) : undefined),
          defaultAt: undefined,
          columns: {
            ...decisionColumns({ ...decision, ...(blocks === undefined ? undefined : { blocks }) }),
            ...(answerSchema === undefined ? undefined : { answerSchemaJson: answerSchema })
          }
        }
      })

    /**
     * Puts an agent's Question on its Run; in an unattended full-auto Run, one with no default to take ends its Step.
     * One that `waitsForPerson` takes no default and ends nothing: it waits until a person answers, in any Run.
     */
    const putStepQuestion = (
      tx: Transaction,
      run: typeof runs.$inferSelect,
      row: Pick<typeof stepAttempts.$inferSelect, 'id' | 'stepKey'>,
      input: StepQuestion,
      asked: { readonly id: string; readonly waitId: string },
      now: Date,
      waitsForPerson = false
    ) =>
      Effect.gen(function* () {
        const requestedBy = run.triggerJson.metadata.requestedByUserId

        const refusals = yield* tx
          .select({ operation: stepAttemptRefusals.operation })
          .from(stepAttemptRefusals)
          .where(eq(stepAttemptRefusals.stepAttemptId, row.id))
          .orderBy(asc(stepAttemptRefusals.refusedAt), asc(stepAttemptRefusals.operation))

        const classed = humanOnlyClass({
          declared: input.humanOnly,
          split: input.split,
          refusedOperations: refusals.map(refusal => refusal.operation)
        })

        const personOnly = waitsForPerson || classed.humanOnly

        const form = yield* 'question' in input
          ? decisionForm(tx, run, input, personOnly, now)
          : legacyForm(tx, run, input, personOnly, now)

        const nobodyAnswers = !form.waits && (yield* fullAuto(tx, run)) && !(yield* attended(tx, run))
        // Nobody answers an unattended full-auto Run, so a Question with no answer to take ends its Step.
        const endsStep = nobodyAnswers && form.unattendedAnswer === undefined

        // The attempt before its Run, the order settling it takes them in.
        const [attempt] = yield* tx
          .select()
          .from(stepAttempts)
          .where(eq(stepAttempts.id, row.id))
          .for('update')
          .limit(1)

        if (attempt?.status !== 'waiting')
          return yield* new ApplicationError('stale_lease', 'StepAttempt is no longer running')

        if (endsStep) {
          // Before the reason is clipped to fit, so a clipped Secret value still matches.
          const reason = unansweredQuestionReason(yield* withoutSecretsOf(run.id, form.prompt))

          yield* settleAgentStep(tx, attempt, { status: 'failed', reason }, now)
        } else {
          // Lock the asking Run before its Questions and any PM Runs, in Row lock order.
          yield* tx.select({ id: runs.id }).from(runs).where(eq(runs.id, run.id)).for('no key update').limit(1)
        }

        const split = input.split === undefined ? undefined : yield* proposedSplit(tx, run, input.split)

        const reachesPerson = !nobodyAnswers && (form.defaultAt === undefined || form.defaultAt > now)
        // One that `waitsForPerson` is Kitman's own, not the PM's.
        const interruptsForPm = reachesPerson && !waitsForPerson && (yield* isPmRunIn(tx, run))

        // An attempt waits on one Question: asking again, as after a lost reply, replaces the one still open.
        if (!endsStep)
          yield* tx
            .update(questions)
            .set({
              status: 'no_longer_needed',
              closedBecause: 'withdrawn',
              pendingAnswerJson: null,
              pendingAnswerSettlesAt: null,
              // A replacement that counts is the one interruption; otherwise the person asked stays counted.
              ...(interruptsForPm ? { askedByRunId: null } : undefined),
              ...endedPmTurnIfOpen(now),
              resolvedAt: now,
              updatedAt: now
            })
            .where(and(eq(questions.stepAttemptId, row.id), eq(questions.status, 'open'), stepWaitsOnQuestion))

        const [stored] = yield* tx
          .insert(questions)
          .values({
            ...asked,
            workspaceId: run.workspaceId,
            teamId: run.teamId,
            runId: run.id,
            stepKey: row.stepKey,
            prompt: form.prompt,
            stepAttemptId: row.id,
            ...form.columns,
            humanOnly: classed.humanOnly,
            ...(classed.refusedOperation === undefined ? undefined : { refusedOperation: classed.refusedOperation }),
            ...(split === undefined ? undefined : { splitJson: split }),
            ...(endsStep
              ? {
                  status: 'no_longer_needed' as const,
                  closedBecause: 'withdrawn' as const,
                  createdAt: now,
                  resolvedAt: now
                }
              : undefined),
            ...(interruptsForPm ? { askedByRunId: run.id } : undefined),
            responderPolicyJson: {
              eligibleMemberIds: RuntimeType.isString(requestedBy) ? [requestedBy] : [],
              allowWorkspaceAdmins: true
            }
          })
          .returning()

        if (stored === undefined) return yield* new ApplicationNotFoundError('Question not found')

        if (endsStep) return questionFromRow(stored)

        // This Question replaced any that had stopped the clock.
        yield* stored.humanOnly
          ? stopBudgetClock(tx, attempt, now)
          : startBudgetClock(tx, attempt.id, now, { answered: false })

        const taken =
          stored.contract === 'decision' && nobodyAnswers && form.unattendedAnswer !== undefined
            ? yield* takeByAuto(tx, stored.id, form.unattendedAnswer)
            : yield* takeDueDefault(tx, stored, now)

        yield* recordRunDisplays(tx, [run.id], now)

        const askedRow = taken === undefined ? yield* announceQuestionWithPmTurnIn(tx, run, stored, now) : undefined

        // Last, as the Task's row comes after the Run's rows that taking a default locks.
        if (split !== undefined) yield* confirmSplit(tx, run, split)

        return taken ?? questionFromRow(askedRow ?? stored)
      })

    /**
     * A program Step's Output resolves the Step. A write checkout's Output waits for the Runner to push the work and
     * complete the Step with the revision.
     */
    const submitProgramOutput = (
      submitted: { readonly id: string; readonly fencingToken: string },
      output: JsonObject,
      validation: ReturnType<typeof validateAgentOutput>
    ) =>
      Effect.gen(function* () {
        const outcome = yield* db.transaction(tx =>
          Effect.gen(function* () {
            if (!validation.ok) {
              const [owning] = yield* tx
                .select({ run: runs })
                .from(stepAttempts)
                .innerJoin(runs, eq(runs.id, stepAttempts.runId))
                .where(eq(stepAttempts.id, submitted.id))
                .limit(1)

              if (owning !== undefined) {
                const subjects = yield* runSubjectsIn(tx, owning.run)

                if (subjects.missionId !== undefined || subjects.visionId !== undefined)
                  yield* lockEventWaits(tx, owning.run.workspaceId)
              }
            }

            // Lock a side attempt's Experiment before step_attempts/work_units to match stopExperiment's lock order.
            yield* lockExperimentOfSideAttemptIn(tx, submitted.id)

            const [locked] = yield* tx
              .select({ row: stepAttempts, fencingToken: workUnits.fencingToken })
              .from(stepAttempts)
              .innerJoin(workUnits, eq(workUnits.id, stepAttempts.id))
              .where(eq(stepAttempts.id, submitted.id))
              .for('update')
              .limit(1)

            const row = locked?.row
            const sideAttempt = row !== undefined && isExperimentSideAttempt(row)

            const alreadySubmitted =
              row !== undefined &&
              (sideAttempt ? yield* hasExperimentSideAttemptOutputIn(tx, row.id) : row.submittedOutputJson !== null)

            if (
              row === undefined ||
              row.status !== 'waiting' ||
              locked?.fencingToken !== submitted.fencingToken ||
              alreadySubmitted
            )
              return yield* new ApplicationError('stale_lease', 'StepAttempt is no longer running')
            const now = yield* currentDate

            // An agent that submits an Output ran, whatever its Runner later reports.
            if (row.launchJson !== null)
              yield* tx
                .update(stepAttempts)
                .set({ launchJson: sql`${stepAttempts.launchJson} || '{"harnessRan": true}'::jsonb` })
                .where(eq(stepAttempts.id, row.id))

            const sideExperimentId = row.launchJson?.experimentSide?.experimentId

            if (validation.ok) {
              if (sideAttempt) {
                // Store Output on the Experiment only; never on stepAttempts.submittedOutputJson or runs.outputJson.
                yield* recordExperimentSideAttemptOutputIn(tx, row.id, output, now)

                let autoStop: { readonly workspaceId: string; readonly experimentId: string } | undefined

                if (row.checkout !== 'write') {
                  yield* settleAgentStep(tx, row, { status: 'completed', output }, now)

                  if (sideExperimentId !== undefined)
                    autoStop = { workspaceId: row.workspaceId, experimentId: sideExperimentId }
                }

                return { response: { status: 'accepted' } as const, autoStop }
              }

              if (row.checkout === 'write') {
                yield* tx
                  .update(stepAttempts)
                  .set({ submittedOutputJson: output, updatedAt: now })
                  .where(eq(stepAttempts.id, row.id))
                yield* lockRuns(tx, [row.runId])
                // The Output answers a refusal's Question the agent did not wait on.
                yield* tx
                  .update(questions)
                  .set({
                    status: 'no_longer_needed',
                    closedBecause: 'withdrawn',
                    pendingAnswerJson: null,
                    pendingAnswerSettlesAt: null,
                    ...endedPmTurnIfOpen(now),
                    resolvedAt: now,
                    updatedAt: now
                  })
                  .where(and(eq(questions.stepAttemptId, row.id), eq(questions.status, 'open')))
                yield* recordRunDisplays(tx, [row.runId], now)
                yield* startBudgetClock(tx, row.id, now, { answered: false })
              } else yield* settleAgentStep(tx, row, { status: 'completed', output }, now)

              return { response: { status: 'accepted' } as const, autoStop: undefined }
            }

            if (isExperimentSideAttempt(row)) {
              if (row.outputRejections < 1) {
                yield* tx
                  .update(stepAttempts)
                  .set({ outputRejections: row.outputRejections + 1, updatedAt: now })
                  .where(eq(stepAttempts.id, row.id))

                return {
                  response: { status: 'rejected', message: validation.message, submissionsLeft: 1 } as const,
                  autoStop: undefined
                }
              }

              yield* settleAgentStep(
                tx,
                row,
                { status: 'failed', reason: `Invalid Output: ${validation.message}` },
                now
              )

              return {
                response: { status: 'failed', message: validation.message } as const,
                autoStop:
                  sideExperimentId === undefined
                    ? undefined
                    : { workspaceId: row.workspaceId, experimentId: sideExperimentId }
              }
            }

            if (isClassifierStep(row)) {
              yield* settleAgentStep(
                tx,
                row,
                {
                  status: 'failed',
                  reason: `Invalid Output: ${validation.message}`,
                  rawOutput: output
                },
                now
              )

              return { response: { status: 'failed', message: validation.message } as const, autoStop: undefined }
            }

            if (row.outputRejections < 1) {
              yield* tx
                .update(stepAttempts)
                .set({ outputRejections: row.outputRejections + 1, updatedAt: now })
                .where(eq(stepAttempts.id, row.id))

              return {
                response: { status: 'rejected', message: validation.message, submissionsLeft: 1 } as const,
                autoStop: undefined
              }
            }

            // A refusal after the repair waits on a person once, in any Run, so a false positive does not fail the Run.
            const waitId = `${row.id}:output-refused`
            const asksNobody = row.launchJson?.questions === 'refuse'

            const [parkedBefore] = asksNobody
              ? []
              : yield* tx.select({ id: questions.id }).from(questions).where(eq(questions.waitId, waitId))

            const [run] =
              asksNobody || parkedBefore !== undefined
                ? []
                : yield* tx.select().from(runs).where(eq(runs.id, row.runId)).for('no key update')

            if (run !== undefined) {
              yield* tx
                .update(stepAttempts)
                .set({ outputRejections: 0, updatedAt: now })
                .where(eq(stepAttempts.id, row.id))

              const question = yield* putStepQuestion(
                tx,
                run,
                row,
                refusedOutputQuestion(validation.message),
                { id: createId(), waitId },
                now,
                true
              )

              return {
                response: { status: 'parked', message: validation.message, question } as const,
                autoStop: undefined
              }
            }

            yield* settleAgentStep(
              tx,
              row,
              { status: 'failed', reason: `Invalid Output after one repair: ${validation.message}` },
              now
            )

            return { response: { status: 'failed', message: validation.message } as const, autoStop: undefined }
          })
        )

        if (outcome.autoStop !== undefined) {
          yield* evaluateAutoStopForExperimentIds(db, outcome.autoStop.workspaceId, [outcome.autoStop.experimentId])
        }

        return outcome.response
      })

    /** Tells the Run's live subscribers which StepAttempt has new progress; the update's content stays in its read. */
    const announceSessionUpdate = (row: typeof stepAttempts.$inferSelect, createdAt: Date) =>
      beforeCommit(
        Effect.gen(function* () {
          yield* db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${liveEventsCommitLock}, 0))`)

          const id = createId()

          const announced = db.insert(liveEvents).values({
            id,
            workspaceId: row.workspaceId,
            ...(row.teamId === null ? undefined : { teamId: row.teamId }),
            ...(row.taskId === null ? undefined : { taskId: row.taskId }),
            stepAttemptId: row.id,
            type: LiveEventTypes.RunSessionUpdateCreated,
            source: 'kitman.program_run',
            subject: `run:${row.runId}`,
            dataJson: {
              kind: 'run',
              operation: 'created',
              workspaceId: row.workspaceId,
              ...(row.teamId === null ? undefined : { teamId: row.teamId }),
              runId: row.runId,
              stepAttemptId: row.id,
              stepKey: row.stepKey
            } satisfies LiveEventPayload,
            createdAt
          })

          yield* db.execute(
            sql`with announced as ${announced} select pg_notify(${liveEventFanoutChannel}, ${encodeJsonStringSync({ eventId: id, workspaceId: row.workspaceId })})`
          )
        }).pipe(Effect.orDie)
      )

    const requiredBrief = (row: typeof stepAttempts.$inferSelect) =>
      row.briefJson === null
        ? Effect.fail(new ApplicationError('step_brief_missing', 'StepAttempt has no brief'))
        : Effect.succeed(row.briefJson)

    const getQuestion = (questionId: string, viewerUserId?: string) =>
      Effect.gen(function* () {
        const [row] = yield* db.select().from(questions).where(eq(questions.id, questionId)).limit(1)

        if (row === undefined) return yield* new ApplicationNotFoundError('Question not found')

        return questionFromRow(row, viewerUserId)
      })

    return RunService.of({
      get,
      getStepAttempt,
      getQuestion,
      listRunQuestions: runId =>
        Effect.gen(function* () {
          const reader = yield* TeamReader

          const rows = yield* db
            .select()
            .from(questions)
            .where(eq(questions.runId, runId))
            .orderBy(desc(questions.updatedAt), desc(questions.id))

          return yield* readQuestions(
            db,
            rows.map(row => questionFromRow(row, reader?.person)),
            reader
          )
        }),
      listTaskQuestions: (taskId, limit) =>
        Effect.gen(function* () {
          const reader = yield* TeamReader

          const rows = yield* db
            .select()
            .from(questions)
            .where(eq(questions.taskId, taskId))
            .orderBy(desc(questions.updatedAt), desc(questions.id))
            .limit(limit)

          return yield* readQuestions(
            db,
            rows.map(row => questionFromRow(row, reader?.person)),
            reader
          )
        }),
      listStepAttempts: runId =>
        Effect.gen(function* () {
          const rows = yield* db
            .select(stepAttemptColumns)
            .from(stepAttempts)
            .leftJoin(workUnits, eq(workUnits.id, stepAttempts.id))
            .where(and(eq(stepAttempts.runId, runId), not(experimentSideAttempt)))
            .orderBy(desc(stepAttempts.sequence), desc(stepAttempts.attempt))

          return rows.map(stepAttemptFromRow)
        }),
      listStepSessionUpdates: input =>
        Effect.gen(function* () {
          const limit = input.limit ?? 50
          const after = input.cursor === undefined ? undefined : yield* decodeInstantCursor(input.cursor)

          const [attempt] = yield* db
            .select({ id: stepAttempts.id })
            .from(stepAttempts)
            .where(and(eq(stepAttempts.id, input.stepAttemptId), eq(stepAttempts.runId, input.runId)))
            .limit(1)

          if (attempt === undefined) return yield* new ApplicationNotFoundError('StepAttempt not found')

          const rows = yield* db
            .select({
              id: workSessionUpdates.id,
              kind: workSessionUpdates.kind,
              content: workSessionUpdates.content,
              createdAt: workSessionUpdates.createdAt,
              cursorAt: cursorInstantOf(workSessionUpdates.createdAt)
            })
            .from(workSessionUpdates)
            .where(
              and(
                eq(workSessionUpdates.stepAttemptId, attempt.id),
                after === undefined
                  ? undefined
                  : sql`(${workSessionUpdates.createdAt}, ${workSessionUpdates.id}) > (${after.createdAt}::timestamp, ${after.id})`
              )
            )
            .orderBy(asc(workSessionUpdates.createdAt), asc(workSessionUpdates.id))
            .limit(limit + 1)

          const page = rows.slice(0, limit)
          const last = page.at(-1)

          return {
            items: page.map(update => ({
              id: update.id,
              kind: update.kind,
              content: update.content,
              createdAt: update.createdAt.toISOString()
            })),
            ...(rows.length > limit && last !== undefined ? { next: encodeInstantCursor(last) } : undefined)
          }
        }),
      listTaskStepAttempts: (taskId, limit, options) =>
        Effect.gen(function* () {
          const rows = yield* db
            .select(options?.brief === false ? stepAttemptSummaryColumns : stepAttemptColumns)
            .from(stepAttempts)
            .leftJoin(workUnits, eq(workUnits.id, stepAttempts.id))
            .where(and(eq(stepAttempts.taskId, taskId), not(experimentSideAttempt)))
            .orderBy(desc(stepAttempts.updatedAt), desc(stepAttempts.id))
            .limit(limit)

          return rows.map(stepAttemptFromRow)
        }),
      recordStepBrief: input =>
        Effect.gen(function* () {
          yield* db
            .update(stepAttempts)
            .set({ briefJson: input.brief })
            .where(and(eq(stepAttempts.id, input.attemptId), isNull(stepAttempts.briefJson)))
          const [row] = yield* db.select().from(stepAttempts).where(eq(stepAttempts.id, input.attemptId)).limit(1)

          if (row?.briefJson === undefined || row.briefJson === null)
            return yield* new ApplicationNotFoundError('StepAttempt not found')

          const liveArm = row.launchJson?.arm

          if (
            !isExperimentSideAttempt(row) &&
            liveArm !== undefined &&
            (liveArm.design === 'paired' || liveArm.design === 'shadow')
          ) {
            yield* enqueueLiveExperimentSideAttempts(db, {
              stepAttemptId: row.id
            }).pipe(
              Effect.catch(error =>
                Effect.logWarning('experiment_paired.enqueue_after_brief_failed', {
                  stepAttemptId: row.id,
                  experimentId: liveArm.experimentId,
                  error: error instanceof Error ? error.message : String(error)
                })
              )
            )
          }

          return row.briefJson
        }),
      stepBrief: input => Effect.map(credentialedAttempt(input), row => requiredBrief(row)).pipe(Effect.flatten),
      stepFileScope: input =>
        Effect.gen(function* () {
          const row = yield* credentialedAttempt(input)

          if (input.write === true && isExperimentSideAttempt(row))
            return yield* new ApplicationError(
              'capability_denied',
              'An Experiment side attempt has a read-only Kitman grant and cannot write Run Files'
            )

          return {
            workspaceId: row.workspaceId,
            teamId: row.teamId,
            runId: row.runId,
            step: row.stepKey,
            stepAttempt: { stepAttemptId: row.id, leaseId: row.leaseId, fencingToken: row.fencingToken }
          }
        }),
      stepFailedChecks: input => Effect.flatMap(runningAttempt(input), row => stepFailedChecks(db, row.runId)),
      stepFailedCheck: input =>
        Effect.gen(function* () {
          const row = yield* runningAttempt(input)

          return { ...(yield* stepFailedCheck(db, row, input.evidenceId)), workspaceId: row.workspaceId }
        }),
      stepVisionRecord: input =>
        Effect.flatMap(runningAttempt(input), row =>
          readVisionRecord(db, row.runId, input.query, input.readableAs)
        ).pipe(noticed),
      askFromStep: input =>
        Effect.gen(function* () {
          const row = yield* runningAttempt(input)

          if (isExperimentSideAttempt(row))
            return yield* new ApplicationError(
              'capability_denied',
              'An Experiment side attempt has a read-only Kitman grant and cannot ask Questions'
            )

          if (row.launchJson?.questions === 'refuse') {
            const reason = storableNeedsDecision('question' in input ? input.question : input.prompt)
            const now = yield* currentDate

            yield* db.transaction(tx =>
              Effect.gen(function* () {
                const [attempt] = yield* tx
                  .select()
                  .from(stepAttempts)
                  .where(and(eq(stepAttempts.id, row.id), eq(stepAttempts.status, 'waiting')))
                  .for('update')

                if (attempt !== undefined) yield* settleAgentStep(tx, attempt, { status: 'failed', reason }, now)
              })
            )

            return yield* new ApplicationError(needsDecisionCode, reason)
          }

          const optionsRefusal =
            'question' in input || input.options === undefined ? undefined : questionOptionsProblem(input.options)

          if (optionsRefusal !== undefined)
            return yield* new ApplicationError('question_declaration_invalid', `Question not asked. ${optionsRefusal}`)

          const refused = 'question' in input ? undefined : recommendationProblem(input)

          if (refused !== undefined)
            return yield* new ApplicationError('question_needs_recommendation', `Question not asked. ${refused}`)

          const splitRefusal =
            input.split === undefined
              ? undefined
              : 'question' in input
                ? splitDecisionProblem(input.split, input)
                : splitEntriesProblem(input.split, input.options, input.freeText)

          if (splitRefusal !== undefined)
            return yield* new ApplicationError('question_split_invalid', `Question not asked. ${splitRefusal}`)

          const [run] = yield* db.select().from(runs).where(eq(runs.id, row.runId)).limit(1)

          if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')
          const id = createId()
          const now = yield* currentDate

          return yield* db.transaction(tx =>
            Effect.gen(function* () {
              const subjects = yield* runSubjectsIn(tx, run)

              if (subjects.missionId !== undefined || subjects.visionId !== undefined)
                yield* lockEventWaits(tx, run.workspaceId)

              return yield* putStepQuestion(tx, run, row, input, { id, waitId: `${row.id}:${id}` }, now)
            })
          )
        }).pipe(noticed),
      askerReply: ({ questionId, reply, ...input }) =>
        Effect.gen(function* () {
          const { runId, stepKey } = yield* runningAttempt(input)
          const redact = secretStore === undefined ? undefined : yield* secretStore.redactor(runId)

          const shown =
            redact === undefined
              ? reply
              : {
                  ...reply,
                  words: redact(reply.words),
                  ...(reply.draft === undefined ? undefined : { draft: redact(reply.draft) })
                }

          return yield* db.transaction(tx => askerReplyIn(tx, { runId, stepKey }, questionId, shown))
        }),
      requestNetworkHost: ({ host, reason, ...credentialed }) =>
        Effect.gen(function* () {
          const row = yield* runningAttempt(credentialed)

          if (isExperimentSideAttempt(row))
            return yield* new ApplicationError(
              'capability_denied',
              'An Experiment side attempt has a read-only Kitman grant and cannot request network hosts'
            )
          const request = { host, reason: yield* withoutSecretsOf(row.runId, reason) }
          const now = yield* currentDate

          return yield* db.transaction(tx => requestNetworkHostIn(tx, row, request, now))
        }).pipe(noticed),
      recordStepRefusal: input =>
        Effect.gen(function* () {
          const row = yield* credentialedAttempt(input)

          yield* db
            .insert(stepAttemptRefusals)
            .values({ stepAttemptId: row.id, operation: input.operation })
            .onConflictDoNothing()
        }),
      stepQuestion: input =>
        Effect.gen(function* () {
          const row = yield* credentialedAttempt(input)

          const [question] = yield* db
            .select()
            .from(questions)
            .where(and(eq(questions.id, input.questionId), eq(questions.stepAttemptId, row.id)))
            .limit(1)

          if (question === undefined) return yield* new ApplicationNotFoundError('Question not found')

          return questionFromRow(question)
        }),
      withdrawStepQuestion: input =>
        Effect.gen(function* () {
          const row = yield* runningAttempt(input)

          return yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [asked] = yield* tx
                .select({
                  id: questions.id,
                  runId: questions.runId,
                  stepAttemptId: questions.stepAttemptId,
                  humanOnly: questions.humanOnly,
                  refusedPush: questions.refusedPush
                })
                .from(questions)
                .where(
                  and(
                    eq(questions.id, input.questionId),
                    eq(questions.runId, row.runId),
                    eq(questions.stepAttemptId, row.id)
                  )
                )
                .limit(1)

              if (asked === undefined) return yield* new ApplicationNotFoundError('Question not found')

              const stopsClock = asked.humanOnly && asked.refusedPush !== 'working'

              if (stopsClock)
                yield* tx
                  .select({ id: stepAttempts.id })
                  .from(stepAttempts)
                  .where(eq(stepAttempts.id, row.id))
                  .for('update')

              yield* tx.select({ id: runs.id }).from(runs).where(eq(runs.id, row.runId)).for('no key update').limit(1)

              const [question] = yield* tx
                .select()
                .from(questions)
                .where(eq(questions.id, asked.id))
                .for('update')
                .limit(1)

              if (question === undefined) return yield* new ApplicationNotFoundError('Question not found')

              if (question.status !== 'open') return questionFromRow(question)

              const now = yield* currentDate

              const [closed] = yield* tx
                .update(questions)
                .set({
                  status: 'no_longer_needed',
                  closedBecause: 'withdrawn',
                  pendingAnswerJson: null,
                  pendingAnswerSettlesAt: null,
                  ...endedPmTurnIfOpen(now),
                  askerWriting: false,
                  replyTurnLeaseId: null,
                  replyTurnSequence: null,
                  replyTurnReplied: false,
                  resolvedAt: now,
                  updatedAt: now
                })
                .where(and(eq(questions.id, question.id), eq(questions.status, 'open')))
                .returning()

              if (closed === undefined) return yield* new ApplicationNotFoundError('Question not found')

              if (question.askerWriting) yield* announceQuestionWritingIn(tx, closed, 'ended')

              yield* recordRunDisplays(tx, [row.runId], now)

              if (stopsClock) yield* startBudgetClock(tx, row.id, now, { answered: false })
              yield* resolveRun(row.runId, ['question_waiting'], closed.waitId)

              return questionFromRow(closed)
            })
          )
        }).pipe(noticed),
      recordStepSessionUpdate: input =>
        Effect.gen(function* () {
          const row = yield* runningAttempt(input)

          if (isExperimentSideAttempt(row))
            return yield* new ApplicationError(
              'capability_denied',
              'An Experiment side attempt has a read-only Kitman grant and cannot write session updates'
            )

          yield* db.transaction(tx =>
            Effect.gen(function* () {
              const createdAt = yield* currentDate

              yield* tx.insert(workSessionUpdates).values({
                id: createId(),
                stepAttemptId: row.id,
                kind: input.kind,
                content: input.content,
                createdAt
              })

              if (input.loginFound === true) yield* noticed(tellOfFoundLogin(tx, row))

              yield* announceSessionUpdate(row, createdAt)
            })
          )
        }),
      submitStepOutput: input =>
        Effect.gen(function* () {
          const row = yield* runningAttempt(input)
          const brief = yield* requiredBrief(row)
          const output = isJudgement(row) ? withoutStrayDoneWhen(brief.outputSchema, input.output) : input.output
          const cited = runFileReferences(brief.outputSchema, output).map(reference => reference.id)

          const files =
            cited.length === 0
              ? []
              : yield* db
                  .select({
                    id: runFiles.id,
                    runId: runFiles.runId,
                    status: runFiles.status,
                    purpose: runFiles.purpose
                  })
                  .from(runFiles)
                  .where(and(eq(runFiles.workspaceId, row.workspaceId), inArray(runFiles.id, cited)))

          const redact = secretStore === undefined ? undefined : yield* secretStore.redactor(row.runId)

          return yield* submitProgramOutput(
            row,
            redact === undefined ? output : redact(output),
            validateAgentOutput(brief.outputSchema, output, { runId: row.runId, files })
          )
        }).pipe(noticed)
    })
  })
)
