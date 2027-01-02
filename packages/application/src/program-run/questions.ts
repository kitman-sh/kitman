import {
  answerLabel,
  answerProblem,
  answerWords,
  createId,
  decisionAnswerProblem,
  decodeAnswerSchema,
  questionOptionsProblem,
  questionTextProblem,
  type AnswerSchema,
  type AnswerSchemaJson,
  type DecisionDeclaration,
  type EarlierAnswer,
  KitOutdated,
  type PmAnswerKind,
  type PmLevel,
  type Precedent,
  journalSuccess,
  kindsAPersonSettles,
  questionChoices,
  storableNeedsDecision,
  type Question,
  type QuestionAdvice,
  type QuestionAnswer,
  type QuestionBlock,
  type QuestionEvidence,
  type ReleaseTrigger
} from '@kitman/core'
import { needsDecisionCode, type QuestionsPolicy } from '@kitman/core/needs-decision'
import { isPrerelease, newerKitmanVersion } from '@kitman/core/release-channel'
import { redactCredentials } from '@kitman/core/redaction'
import * as RuntimeType from '@kitman/core/runtime-type'
import { pmInterruptionOf } from '@kitman/core/pm-interruption'
import { targetDateAnswered } from '@kitman/core/target-date-answer'
import { currentDate, toDate } from '@kitman/core/time'
import {
  changeRequests,
  kits,
  kitVersions,
  missions,
  npmKitVersions,
  questions,
  repoBindings,
  runs,
  stepAttempts,
  tasks,
  visions,
  workUnits
} from '@kitman/db'
import { readableVision, teamReadByEveryReaderOfRun } from '@kitman/db/team-reader'
import { RunnerRpcProtocolVersion } from '@kitman/live/rpc/runner'
import type { Notifications } from '@kitman/tasks/application'
import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { ApplicationError, ApplicationNotFoundError, refuseClosed } from '../errors'
import { lockEventWaits, lockLeasedEventWaits } from '../event-waits'
import { notify, resolveRun } from '../notifications'
import { offerResume, resolveDeferred, type Transaction } from '../program-journal'
import { resolveReleaseTriggerIn } from '../release-trigger'
import { recordRunDisplays } from '../run-display-record'
import { questionFromRow, questionRow } from '../run.service'
import { readUndoWindowSecondsIn } from '../user-preferences'
import { isPmRunIn, pmQuestionRecipientIn, runHiddenFromIn } from '../pm-questions'
import { questionSettledIn, runQuestionAskedIn, runSubjectsIn } from '../run-events'
import { teamDelivery } from '../team-delivery'
import { type DeliverySettings, deliverySettingsIn } from '../delivery-settings'
import { type DeliveryGrantRow, completedScopeForRunIn, liveDeliveryGrantIn } from '../mission-delivery-grant'
import { announceQuestionApprovalIn, reviewThroughQuestionIn } from '../approval-questions'
import { approveDeployThroughQuestionIn } from '../deploy-approvals'
import { confirmThroughQuestionIn, sendOption } from '../feedback-confirm-questions'
import {
  answerUndeliverableFeedbackIn,
  isUndeliverableFeedbackDeferred,
  parseUndeliverableFeedbackDeferred,
  undeliverableFeedbackKind
} from '../undeliverable-feedback-questions'
import { allowThroughQuestionIn } from '../network-host-questions'
import type { ConfirmedFeedbackFilerValue } from '../confirmed-feedback-filer'
import { drivingPmIn, runningRun } from './driving-pm'
import { humanOnlyClass } from './human-only'
import {
  checkedDecisionIn,
  decisionColumns,
  decisionOptionIds,
  draftedAnswerOf,
  dueUnansweredOption,
  unansweredColumns
} from './decision-questions'
import { announceQuestionWritingIn, conversationForPm, type ConversationForPm } from './question-thread'
import { readerOf, visibleMissions } from './missions'
import { requireMissionPm } from './park-task'
import { lockVerification, refuseWaitingDeploy } from './verifications'
import { startBudgetClock } from './step-budget'
import { planTasksStore } from './plan-tasks'
import { endedPmTurn, endLapsedPmTurnsIn, lapsingPmTurnWhere, noticeAfterPmTurnIn, pmTurnLimitMillis } from './pm-turn'
import { pmReadsQuestionIn } from './pm-turn-reopen'
import { type ProgramLease, type StoreContext, requireGranted, requireRunLease, rootRunOf } from './shared'
import { closeOpenQuestionsIn, closeQuestionsIn } from './close-questions'
import { recordDecisionForQuestionIn } from './question-decisions'
import { proposeTasteOverturnMemory, recordOverturnDecisionIn, type TasteOverturnToPropose } from './decision-overturns'
import {
  acceptedTasteMemoriesIn,
  activeMissionDecisionsIn,
  activeVisionDecisionsIn,
  baseBranchGuidesIn,
  checkPmAnswerIn,
  missionPrecedentPartsIn,
  missionRepoBindingIdsIn
} from './pm-answer-check'

export interface QuestionsStore {
  /** Idempotent per Run and deferred, since a replay may put the same Question again. */
  readonly putQuestion: (
    lease: ProgramLease,
    question: QuestionAdvice & {
      readonly step: string
      readonly prompt: string
      readonly options?: readonly string[]
      /** The schema a structured answer is checked against. */
      readonly answerSchema?: AnswerSchemaJson
      /** Only a person may answer it; Kitman also holds an approval to a person whether declared or not. */
      readonly humanOnly?: boolean
      /** Taken at once when the Run is unattended, else when nobody answers within `timeoutMillis`. */
      readonly default?: string
      /** Taken at once, with nobody asked, when the Run's Team delivers in full auto. */
      readonly auto?: string
      /** Taken at once, with nobody asked, when the Run's Team delivers in full auto and nobody attends the Run. */
      readonly unattendedAuto?: string
      /** What its answer relies on, kept on the Question and recorded with the answer when full auto takes it. */
      readonly evidence?: QuestionEvidence
      readonly timeoutMillis?: number
      readonly deferredName: string
      /** The Run may ask nobody: refused with NeedsDecision before any Question is stored, answered or shown. */
      readonly questions?: QuestionsPolicy
      /** The one person, who must be able to see the Run, who is told of it and may answer it, besides admins. */
      readonly to?: string
      /** A PM's Question, asked only from a PM's own Run; without `to`, it goes to the PM's recipient. */
      readonly pm?: PmQuestionInput
      /** `openQuestion`'s: settling it records `question.settled` instead of resolving a deferred. */
      readonly settlesAsEvent?: true
      /**
       * Asks in the decision schema, which then holds its options, recommendation, answer schema and full-auto options:
       * none of the old contract's fields may be set beside it.
       */
      readonly decision?: DecisionDeclaration
    }
  ) => Effect.Effect<Question, Error>
  readonly answerQuestion: (input: {
    readonly questionId: string
    readonly value: string
    readonly answeredByUserId: string
    /** An agent acting for that person gave it, which a human-only Question refuses. */
    readonly byAgent?: true
    readonly idempotencyKey: string
    /** Hold the answer for the person's undo window before settling it; only used from the Inbox. */
    readonly undoable?: boolean
  }) => Effect.Effect<Question, Error>
  /**
   * Cancels the person's pending undoable answer before its `settlesAt`. Refused with `AnswerSettled` once its undo
   * window has passed or the answer has settled. If an unanswered rule fell due while pending, applies it at once.
   */
  readonly undoAnswer: (input: {
    readonly questionId: string
    readonly userId: string
  }) => Effect.Effect<Question, Error>
  /**
   * Withdraws a Question the Run opened with `openQuestion`, recording its `question.settled` as `no_longer_needed` with
   * `withdrawn` and taking it out of its addressee's Inbox; `withdrawn` is false when it had settled first.
   */
  readonly withdrawQuestion: (
    lease: ProgramLease,
    question: { readonly questionId: string }
  ) => Effect.Effect<{ readonly questionId: string; readonly withdrawn: boolean }, Error>
  /**
   * Closes the Run's own open Question by its `ask` or `openQuestion` name with `closedBecause: 'withdrawn'`.
   * A Question of another Run is refused.
   */
  readonly withdrawQuestionByName: (
    lease: ProgramLease,
    question: { readonly name: string }
  ) => Effect.Effect<{ readonly name: string; readonly withdrawn: boolean }, Error>
  /**
   * Refuses a pre-protocol-7 bundle's legacy `PutQuestion` ask with `KitOutdated`, naming the published release of that
   * Kit built for protocol `>= RunnerRpcProtocolVersion` when one exists.
   */
  readonly refuseOutdatedQuestion: (lease: ProgramLease, protocolVersion?: number) => Effect.Effect<never, Error>
  /**
   * Opens a Question as `putQuestion` does, journaled by `step`, whose settling records `question.settled` for the
   * Run to read rather than resuming it.
   */
  readonly openQuestion: (
    lease: ProgramLease,
    step: string,
    question: Omit<
      Parameters<QuestionsStore['putQuestion']>[1],
      'step' | 'deferredName' | 'settlesAsEvent' | 'answerSchema'
    >
  ) => Effect.Effect<{ readonly questionId: string; readonly runId: string }, Error>
  /**
   * The Mission's PM answers a work Run's Question on its turn, with its reason, from the Mission's current PM Run or
   * pm-mission Child Run; recorded as the PM's, by that Run.
   */
  readonly pmAnswer: (
    lease: ProgramLease,
    answer: {
      readonly questionId: string
      readonly value: string
      readonly reason: string
      readonly kind: PmAnswerKind
      readonly precedent: Precedent
    }
  ) => Effect.Effect<Question, Error>
  /**
   * The Mission's PM hands a work Run's Question on to the first person who can see its Run, else that Run's Delivery
   * Owner, with its kind, recommendation and reason, ending its turn and telling them.
   */
  readonly handOn: (lease: ProgramLease, handOff: PmHandOff) => Effect.Effect<Question, Error>
  /** The Mission's PM ends its turn on a work Run's Question with no decision; it goes to whom it would have without a PM. */
  readonly passTurn: (
    lease: ProgramLease,
    pass: { readonly questionId: string; readonly reason: string }
  ) => Effect.Effect<Question, Error>
  /**
   * The person an answered PM interruption, a Question a PM asked or handed on, was put to rates whether it was theirs
   * to decide: its addressee, or who answered one a PM's agent asked from its Step. They can change it.
   */
  readonly rateQuestion: (rating: {
    readonly questionId: string
    readonly userId: string
    readonly mine: boolean
  }) => Effect.Effect<Question, Error>
  /**
   * What the Mission's PM decides a work Run's Question from, on its turn: the Question, its Run's Steps and Task, and
   * the Mission's Promise. The same authority and refusals as `pmAnswer`.
   */
  readonly pmQuestionGrounds: (
    lease: ProgramLease,
    of: { readonly questionId: string }
  ) => Effect.Effect<PmQuestionGrounds, Error>
  /**
   * Applies each open decision's unanswered rule whose time has passed, ends each PM turn held past its limit, telling
   * the addressee, then answers each open Question whose default is due with that default; how many it settled.
   */
  readonly answerDueDefaults: (now?: Date) => Effect.Effect<number, Error>
  /**
   * Every answered Question of the Run's lineage, its Child Runs included, an agent's or a program's, oldest first; only
   * those of Runs everyone reading this Run, or a Run above it, may read.
   */
  readonly lineageAnswers: (runId: string) => Effect.Effect<readonly EarlierAnswer[], Error>
}

export type PmQuestionGrounds = {
  readonly question: {
    readonly id: string
    readonly prompt: string
    readonly options?: readonly string[]
    readonly optionDetails?: readonly { readonly id: string; readonly label: string; readonly consequence: string }[]
    readonly answerSchema?: AnswerSchemaJson
    readonly recommended?: string
    readonly recommendationReason?: string
    readonly blocks?: readonly QuestionBlock[]
    /** What people and the asker wrote on it so far, oldest first; left out before anyone has. */
    readonly conversation?: ConversationForPm
  }
  readonly run: {
    readonly id: string
    readonly loop: string
    /** It deploys an earlier tag on purpose. */
    readonly rollback?: true
    readonly steps: readonly { readonly name: string; readonly status: string; readonly failure?: string }[]
  }
  readonly task?: {
    readonly id: string
    readonly key: string
    readonly title: string
    readonly promise?: string
    readonly description?: string
    readonly acceptanceCriteria: readonly string[]
  }
  readonly changeRequest?: {
    readonly id: string
    readonly sourceBranch: string
    readonly targetBranch: string
    readonly defaultBranch: string
  }
  readonly mission: {
    readonly id: string
    readonly name: string
    readonly problem?: string
    readonly promise?: string
    readonly scope?: { readonly in: readonly string[]; readonly out: readonly string[] }
    readonly releaseTrigger?: ReleaseTrigger
    readonly targetBranch?: string
  }
  readonly decisions?: readonly {
    readonly id: string
    readonly title: string
    readonly decision: string
    readonly kind?: string
  }[]
  readonly vision?: {
    readonly id: string
    readonly name: string
    readonly description?: string
  }
  readonly visionDecisions?: readonly {
    readonly id: string
    readonly title: string
    readonly decision: string
    readonly kind?: string
  }[]
  readonly handedOn?: readonly {
    readonly level: PmLevel
    readonly kind: NonNullable<Question['pm']>['kind']
    readonly recommendation: string
    readonly reason: string
  }[]
  readonly tasteMemories?: readonly {
    readonly id: string
    readonly content: string
    readonly scopeType: string
    readonly scopeId: string
  }[]
  readonly guides?: readonly { readonly repoBindingId: string; readonly surface: string; readonly path: string }[]
  readonly deliverySettings?: readonly DeliverySettings[]
  /** The Mission's delivery grant that holds as the PM reads it. */
  readonly deliveryGrant?: {
    readonly id: string
    readonly ceiling: DeliveryGrantRow['ceiling']
    readonly deployTargets: readonly string[]
    readonly grantedBy: string
    readonly expiresAt?: string
  }
}

const groundsGrant = (grant: DeliveryGrantRow): NonNullable<PmQuestionGrounds['deliveryGrant']> => ({
  id: grant.id,
  ceiling: grant.ceiling,
  deployTargets: grant.deployTargetsJson,
  grantedBy: grant.grantedByUserId,
  ...(grant.expiresAt === null ? undefined : { expiresAt: grant.expiresAt.toISOString() })
})

/** The ChangeRequest a Run's Input names, as a Conductor's does. */
const changeRequestInput = Schema.decodeUnknownOption(Schema.Struct({ changeRequestId: Schema.String }))

const isRollback = Schema.is(Schema.Struct({ rollback: Schema.Literal(true) }))

/** The most of a Step's failure the PM's grounds carry. */
const groundsFailureChars = 500

/** How a PM hands a work Run's Question on to a person. */
export type PmHandOff = {
  readonly questionId: string
  readonly kind: NonNullable<Question['pm']>['kind']
  readonly recommendation: string
  readonly reason: string
}

/** What a PM's Question declares: its kind, recommendation and reason, and the Mission of that PM's it is about. */
export type PmQuestionInput = {
  readonly kind: NonNullable<Question['pm']>['kind']
  readonly recommendation: string
  readonly reason: string
  readonly missionId?: string
  /** The target date of that Mission it is about; with `mayMove` a later date answers it too, besides its options. */
  readonly deadline?: { readonly targetDate: string; readonly mayMove: boolean }
}

/** Refuses a Mission the Run's Delivery Owner cannot see, or that the Run is not the PM of. */
const requireOwnMission = (tx: Transaction, run: typeof runs.$inferSelect, missionId: string) =>
  Effect.gen(function* () {
    const reader = yield* readerOf(tx, run)

    const [mission] = reader.member
      ? yield* visibleMissions(tx, run.workspaceId, reader.person, eq(missions.id, missionId))
      : []

    if (mission === undefined) return yield* new ApplicationNotFoundError(`Mission ${missionId} not found`)

    yield* requireMissionPm(tx, run.id, missionId, 'asks a Question about it')
  })

/** Who a Question goes to and may answer it: its `to`, or a PM's recipient; undefined for the Run's requester. */
const addresseeOf = (
  tx: Transaction,
  run: typeof runs.$inferSelect,
  question: { readonly to?: string; readonly pm?: PmQuestionInput }
) =>
  Effect.gen(function* () {
    if (question.pm !== undefined && !(yield* isPmRunIn(tx, run)))
      return yield* new ApplicationError(
        'pm_question_not_from_pm_run',
        "A PM's Question is asked from the PM's own pm or pm-mission Run, never from a work Run"
      )

    if (question.pm !== undefined && question.to !== undefined)
      return yield* new ApplicationError(
        'pm_question_addressed',
        "A PM's Question goes to the first of the Mission's lead, the Vision's owner and the Delivery Owner who can see its Run; leave to unset"
      )

    if (question.to !== undefined) {
      const hidden = yield* runHiddenFromIn(tx, run, question.to)

      if (hidden !== undefined)
        return yield* new ApplicationError(
          'question_addressee_refused',
          `The Question cannot be addressed to ${question.to}, who cannot see Run ${run.id}: ${hidden}`
        )

      return question.to
    }

    if (question.pm === undefined) return undefined

    if (question.pm.missionId !== undefined) yield* requireOwnMission(tx, run, question.pm.missionId)

    return yield* pmQuestionRecipientIn(
      tx,
      run,
      question.pm.missionId === undefined ? {} : { missionId: question.pm.missionId }
    )
  })

/**
 * Takes the Workspace's Event waits lock before the lease's Run when that Run's Questions record `run.question_asked`
 * or `question.settled`, in delivery's order, so the PM's Runs it then locks come after it, as they do when an Event
 * wakes them.
 */
export const lockMissionEventWaitsIn = (tx: Transaction, lease: ProgramLease, settlesAsEvent = false) =>
  Effect.gen(function* () {
    const [leased] = yield* tx
      .select({ run: runs })
      .from(workUnits)
      .innerJoin(runs, eq(runs.id, workUnits.runId))
      .where(eq(workUnits.id, lease.workUnitId))
      .limit(1)

    if (leased === undefined) return

    if (settlesAsEvent) {
      yield* lockEventWaits(tx, leased.run.workspaceId)

      return
    }

    const subjects = yield* runSubjectsIn(tx, leased.run)

    if (subjects.missionId !== undefined || subjects.visionId !== undefined)
      yield* lockEventWaits(tx, leased.run.workspaceId)
  })

/**
 * The running PM Run that may get the first turn on a Question just opened in a work Run, locked FOR SHARE before the
 * Question's `run.question_asked` can wake its pm-mission Child Run, so the parent is locked before its Child. Undefined
 * for a human-only Question, the PM's own, and one in a Mission no running PM drives.
 */
const pmOfQuestionIn = (tx: Transaction, run: typeof runs.$inferSelect, question: typeof questions.$inferSelect) =>
  Effect.gen(function* () {
    if (question.humanOnly || (yield* isPmRunIn(tx, run))) return undefined

    const subjects = yield* runSubjectsIn(tx, run)

    if (subjects.missionId === undefined) return undefined

    const driving = yield* drivingPmIn(tx, subjects.missionId, { lock: true })

    return driving === undefined ? undefined : { ...driving, subjects }
  })

/**
 * The pm-mission Child Run that gets the first turn on the Question, locked FOR SHARE after its PM Run, so a pause or
 * settle that ends the PM's turns waits for the Question, or the Question sees the PM stopped. Undefined when the Child
 * Run is not running, or the PM Run's Delivery Owner may not read the Question as `nextEvents` reads
 * `run.question_asked`.
 */
const pmTurnHolderIn = (
  tx: Transaction,
  run: typeof runs.$inferSelect,
  question: typeof questions.$inferSelect,
  { pm, childRunId, subjects }: NonNullable<Effect.Success<ReturnType<typeof pmOfQuestionIn>>>
) =>
  Effect.gen(function* () {
    const [child] = yield* tx.select().from(runs).where(eq(runs.id, childRunId)).for('share').limit(1)

    if (!runningRun(child) || child.parentRunId !== pm.id) return undefined

    return (yield* pmReadsQuestionIn(tx, pm, run, question.id, subjects)) ? child.id : undefined
  })

/**
 * Announces a newly stored open Question: records `run.question_asked`, opens the Mission PM's first turn on it when
 * eligible (locking the PM Run FOR SHARE before the Event and its pm-mission Child Run FOR SHARE after), and notifies
 * the addressee immediately only when no PM turn opened.
 */
export const announceQuestionWithPmTurnIn = (
  tx: Transaction,
  run: typeof runs.$inferSelect,
  stored: typeof questions.$inferSelect,
  now: Date,
  addressee?: string
) =>
  Effect.gen(function* () {
    const pm = yield* pmOfQuestionIn(tx, run, stored)

    yield* runQuestionAskedIn(tx, run, {
      id: stored.id,
      name: stored.stepKey,
      humanOnly: stored.humanOnly,
      at: now
    })

    const turnHolder = pm === undefined ? undefined : yield* pmTurnHolderIn(tx, run, stored, pm)

    const asked =
      turnHolder === undefined
        ? stored
        : { ...stored, pmTurn: 'open' as const, pmTurnLevel: 'mission' as const, pmTurnRunId: turnHolder }

    if (turnHolder !== undefined)
      yield* tx
        .update(questions)
        .set({ pmTurn: 'open', pmTurnLevel: 'mission', pmTurnRunId: turnHolder })
        .where(eq(questions.id, stored.id))

    // While the PM has the first turn, nobody is told: the turn's end tells them.
    if (asked.pmTurn !== 'open')
      yield* notify(tx, {
        run,
        kind: 'question_waiting',
        cause: stored.waitId,
        shown: stored.stepKey,
        ...(addressee === undefined ? undefined : { addressee }),
        ...(stored.networkHost === null ? undefined : { requestedHost: stored.networkHost })
      })

    return asked
  })

/**
 * The open Question a PM decides on its turn, locked unless `lock` is false, refused unless the lease's Run is the current PM Run or pm-mission
 * Child Run of the Mission its Run works for, and unless it is not human-only and the PM's turn on it is open.
 */
const requirePmTurnIn = (tx: Transaction, lease: ProgramLease, questionId: string, lock = true) =>
  Effect.gen(function* () {
    const [named] = yield* tx
      .select({ runId: questions.runId, callerRunId: runs.id })
      .from(questions)
      .innerJoin(runs, eq(runs.workspaceId, questions.workspaceId))
      .innerJoin(workUnits, eq(workUnits.runId, runs.id))
      .where(and(eq(questions.id, questionId), eq(workUnits.id, lease.workUnitId)))
      .limit(1)

    if (named === undefined) {
      yield* requireRunLease(tx, lease)

      return yield* new ApplicationNotFoundError('Question not found')
    }

    const [askingParent] = yield* tx
      .select({ parentRunId: runs.parentRunId })
      .from(runs)
      .where(eq(runs.id, named.runId))
      .limit(1)

    const askingQuery = tx.select().from(runs).where(eq(runs.id, named.runId)).limit(1)
    const lockAsking = lock ? askingQuery.for('no key update') : askingQuery

    // A Child Run's parent before it; otherwise the asking Run before the PM's, as opening a Question takes them.
    const callerFirst = askingParent?.parentRunId === named.callerRunId
    const callerLeased = callerFirst ? yield* requireRunLease(tx, lease) : undefined
    const [asking] = yield* lockAsking
    const subjects = asking === undefined ? undefined : yield* runSubjectsIn(tx, asking)
    const missionId = subjects?.missionId

    const [mission] =
      missionId === undefined
        ? []
        : yield* tx
            .select({ pmRunId: missions.pmRunId, pmChildRunId: missions.pmChildRunId, visionPmRunId: visions.pmRunId })
            .from(missions)
            .leftJoin(visions, eq(visions.id, missions.visionId))
            .where(eq(missions.id, missionId))
            .limit(1)

    // Lock the Vision PM Run FOR SHARE before its pm-mission Child Run, matching announceQuestionWithPmTurnIn.
    const visionPmRunId = mission?.visionPmRunId ?? null

    const [visionPmRun] =
      visionPmRunId === null
        ? []
        : yield* lock && !callerFirst && visionPmRunId !== named.callerRunId
            ? tx.select().from(runs).where(eq(runs.id, visionPmRunId)).limit(1).for('share')
            : tx.select().from(runs).where(eq(runs.id, visionPmRunId)).limit(1)

    const { run: caller } = callerLeased ?? (yield* requireRunLease(tx, lease))
    const questionQuery = tx.select().from(questions).where(eq(questions.id, questionId)).limit(1)
    const [question] = yield* lock ? questionQuery.for('update') : questionQuery

    if (asking === undefined || question === undefined) return yield* new ApplicationNotFoundError('Question not found')

    const pmRuns =
      question.pmTurnLevel === 'vision'
        ? mission?.visionPmRunId != null && question.pmTurnRunId === mission.visionPmRunId
          ? [mission.visionPmRunId]
          : []
        : mission === undefined
          ? []
          : [mission.pmChildRunId, mission.visionPmRunId ?? mission.pmRunId]

    if (!pmRuns.includes(caller.id))
      return yield* new ApplicationError(
        'not_the_pm',
        question.pmTurnLevel === 'vision'
          ? "Only the Vision's PM may decide this Question on its turn, and this Run is not it"
          : "Only the PM of the Mission this Question's Run works for may decide it, and this Run is not it"
      )

    if (question.status !== 'open')
      return yield* new ApplicationError(
        'question_not_open',
        `Question is already settled (${question.status}), so this changes nothing`
      )

    if (question.humanOnly)
      return yield* new ApplicationError(humanOnlyCode, 'Only a person may answer this Question: no agent can')

    if (question.pmTurn !== 'open')
      return yield* new ApplicationError(
        'pm_turn_not_open',
        `${pmTurnEndedBecause(question)}, so it is a person's to answer`
      )

    return { caller, asking, question, missionId, subjects, visionPmRun }
  })

/** Why the PM no longer has, or never had, its turn on a Question. */
const pmTurnEndedBecause = (question: typeof questions.$inferSelect) => {
  if (question.pmTurn === null) return 'The PM had no turn on this Question: it went to a person when it was asked'

  if (question.pmTurnLapsedAt !== null)
    return `The PM's turn on this Question lapsed at ${question.pmTurnLapsedAt.toISOString()}, ${pmTurnLimitMillis / 60_000} minutes after the PM read it`

  if (question.handedOnByRunId !== null)
    return question.pmReason === null
      ? "The PM's turn on this Question ended as the PM handed it on"
      : `The PM's turn on this Question ended as the PM handed it on: ${redactCredentials(question.pmReason)}`

  if (question.pmReason !== null) return `The PM's turn on this Question ended: ${redactCredentials(question.pmReason)}`

  return "The PM's turn on this Question has ended"
}

const refuseBlankReason = (reason: string) =>
  reason.trim() === ''
    ? Effect.fail(new ApplicationError('pm_reason_required', "A PM's decision on a Question says why: set its reason"))
    : Effect.void

/** The shortest wait before a default is taken, so a person is told before it happens. */
export const minimumDefaultWaitMillis = 60_000

/** The agent a PM's answer is recorded as given by. */
const pmAgent = 'pm'

/** The agent an answer is recorded as given by when a person's own agent gave it for them. */
const delegatedAgent = 'delegated'

type Answer = {
  readonly value: string
  readonly answeredByAgent?: string
  readonly idempotencyKey: string
  readonly answeredByUserId?: string
  readonly byDefault?: true
  readonly byAuto?: true
  readonly settledBy?: 'unanswered'
  readonly byAgent?: true
  readonly evidence?: QuestionEvidence
  /** Internal: set only when the durable clock settles an already-recorded pending answer. */
  readonly settlingPending?: true
}

const byDefault = (question: { readonly id: string; readonly defaultValue: string }): Answer => ({
  value: question.defaultValue,
  idempotencyKey: `default:${question.id}`,
  byDefault: true
})

/**
 * Whether a person started the Run, or the Run it is a Child of or was started by: a Schedule or an Event attends to
 * nothing.
 */
export const attended = (tx: Pick<Transaction, 'select'>, run: typeof runs.$inferSelect) =>
  Effect.gen(function* () {
    let current = run

    for (let depth = 0; depth < 32; depth++) {
      const starterId = current.parentRunId ?? current.startedByRunId

      if (starterId === null) break
      const [starter] = yield* tx.select().from(runs).where(eq(runs.id, starterId)).limit(1)

      if (starter === undefined) break
      current = starter
    }

    return current.triggerJson.event === 'manual.requested'
  })

/** When a Question's default is taken: at once when nobody attends its Run, else after `timeoutMillis`, or never. */
export const defaultDueAt = (
  tx: Transaction,
  run: typeof runs.$inferSelect,
  now: Date,
  timeoutMillis: number | undefined
) =>
  Effect.map(attended(tx, run), isAttended =>
    isAttended
      ? timeoutMillis === undefined
        ? undefined
        : toDate(now.getTime() + Math.max(timeoutMillis, minimumDefaultWaitMillis))
      : now
  )

/** Whether the Run's Team delivers in full auto. */
export const fullAuto = (tx: Pick<Transaction, 'select'>, run: typeof runs.$inferSelect) =>
  run.teamId === null
    ? Effect.succeed(false)
    : Effect.map(
        teamDelivery(tx, { teamId: run.teamId, workspaceId: run.workspaceId }),
        delivery => delivery === 'auto'
      )

/** The answer a full-auto Team has the Loop take at once, if any: `unattendedAuto` only while nobody attends the Run. */
const fullAutoAnswer = (
  tx: Transaction,
  run: typeof runs.$inferSelect,
  question: { readonly auto?: string; readonly unattendedAuto?: string }
) =>
  Effect.gen(function* () {
    if (question.auto === undefined && question.unattendedAuto === undefined) return undefined

    if (!(yield* fullAuto(tx, run))) return undefined

    if (question.auto !== undefined) return question.auto

    return (yield* attended(tx, run)) ? undefined : question.unattendedAuto
  })

/** Takes a just-put Question's default when it is already due, rather than tell anyone; undefined when it is not. */
export const takeDueDefault = (tx: Transaction, stored: typeof questions.$inferSelect, now: Date) =>
  stored.status === 'open' &&
  !stored.humanOnly &&
  stored.defaultValue !== null &&
  stored.defaultAt !== null &&
  stored.defaultAt <= now
    ? answerIn(tx, stored.id, byDefault({ id: stored.id, defaultValue: stored.defaultValue }))
    : Effect.undefined

/** Settles a Question with the answer full auto takes at once, asking nobody. */
export const takeByAuto = (tx: Transaction, questionId: string, value: string, evidence?: QuestionEvidence) =>
  answerIn(tx, questionId, {
    value,
    idempotencyKey: `auto:${questionId}`,
    byAuto: true,
    ...(evidence === undefined ? undefined : { evidence })
  })

/** Refuses a Question of a Step that may ask nobody, naming the decision it needed. */
export const needsDecision = (decision: string) =>
  Effect.fail(new ApplicationError(needsDecisionCode, storableNeedsDecision(decision)))

const declarationRefused = (problem: string) => new ApplicationError('question_declaration_invalid', problem)

/** Why a Question's options or option descriptions cannot be asked under the Output credential rule. */
const questionPutOptionsProblem = (
  options: readonly string[] | undefined,
  optionDescriptions: Readonly<Record<string, string>> | undefined
): string | undefined => {
  const optionSet = new Set(options)

  const optionsRefusal =
    options === undefined
      ? undefined
      : questionOptionsProblem(
          options.map(value => {
            const description =
              optionDescriptions !== undefined && Object.hasOwn(optionDescriptions, value)
                ? optionDescriptions[value]
                : undefined

            return description === undefined ? value : { value, description }
          })
        )

  if (optionsRefusal !== undefined) return optionsRefusal

  if (optionDescriptions === undefined) return undefined

  const extraFindings = Object.entries(optionDescriptions).flatMap(([value, description], index) => {
    if (optionSet.has(value)) return []

    const keyProblem = questionTextProblem(value, `optionDescriptions[${index}].option`)
    const descriptionProblem = questionTextProblem(description, `optionDescriptions[${index}].description`)

    return [keyProblem, descriptionProblem].filter(problem => problem !== undefined)
  })

  return extraFindings.length === 0 ? undefined : extraFindings.slice(0, 5).join('; ')
}

/** Why a Question's declared default or full-auto answers cannot be stored or taken as answers. */
const questionDeclaredAnswersProblem = (question: {
  readonly default?: string
  readonly auto?: string
  readonly unattendedAuto?: string
}): string | undefined => {
  const declared = [
    ['default', question.default],
    ['full-auto answer', question.auto],
    ['unattended full-auto answer', question.unattendedAuto]
  ] as const

  for (const [what, answer] of declared) {
    if (answer === undefined) continue

    const problem = questionTextProblem(answer, what)

    if (problem !== undefined) return `The ${what} is refused: ${problem}`
  }

  return undefined
}

/** Why a structured Question's own answers, its recommendation, default and full-auto answers, cannot be taken. */
const declaredAnswerProblem = (
  schema: AnswerSchema,
  question: {
    readonly recommended?: string
    readonly default?: string
    readonly auto?: string
    readonly unattendedAuto?: string
  }
) => {
  const declared = [
    ['recommended answer', question.recommended],
    ['default', question.default],
    ['full-auto answer', question.auto],
    ['unattended full-auto answer', question.unattendedAuto]
  ] as const

  for (const [what, answer] of declared) {
    if (answer === undefined) continue

    const problem = answerProblem(schema, answer)

    if (problem !== undefined) return `The ${what} is refused: ${problem}`
  }

  return undefined
}

/** The old contract's fields, none of which a decision-schema Question sets. */
const legacyFields = [
  'options',
  'optionDescriptions',
  'recommended',
  'recommendationReason',
  'informationOnly',
  'answerSchema',
  'default',
  'timeoutMillis',
  'auto',
  'unattendedAuto',
  'evidence'
] as const

/** Refuses a decision-schema Question that also sets a field of the old contract: a Question is in one or the other. */
const refuseMixedContracts = (question: Parameters<QuestionsStore['putQuestion']>[1]) => {
  const mixed = legacyFields.filter(field => question[field] !== undefined)

  return mixed.length === 0
    ? Effect.void
    : Effect.fail(
        new ApplicationError(
          'question_contracts_mixed',
          `A Question in the decision schema sets none of the old contract's fields, and this one sets ${mixed.join(', ')}`
        )
      )
}

/** A decision's answer schema, which `readDecision` already checked. */
export const decodedSchema = (declared: AnswerSchemaJson) => {
  const read = decodeAnswerSchema(declared)

  return 'schema' in read ? read.schema : undefined
}

/** The full-auto answers of a Question: a decision's stored option ids, or the old contract's declared labels. */
const fullAutoOf = (
  stored: typeof questions.$inferSelect,
  question: { readonly auto?: string; readonly unattendedAuto?: string }
) =>
  stored.contract === 'decision'
    ? {
        ...(stored.autoOption === null ? undefined : { auto: stored.autoOption }),
        ...(stored.unattendedAutoOption === null ? undefined : { unattendedAuto: stored.unattendedAutoOption })
      }
    : question

/** The schema a structured Question declares, refused before anything is stored when Kitman cannot check it exactly. */
const declaredSchema = (question: Parameters<QuestionsStore['putQuestion']>[1]) =>
  Effect.gen(function* () {
    if (question.answerSchema === undefined) return undefined

    const read = decodeAnswerSchema(question.answerSchema)

    if ('problem' in read) return yield* declarationRefused(read.problem)

    if (question.options !== undefined)
      return yield* declarationRefused('A Question takes options or a structured answer, not both')

    const problem = declaredAnswerProblem(read.schema, question)

    return problem === undefined ? read.schema : yield* declarationRefused(problem)
  })

/** The most Questions one sweep settles by their unanswered rules; the next takes the rest. */
const unansweredBatch = 100

/** Applies each open decision's unanswered rule due by `now`, each in its own transaction; how many it settled. */
const applyDueUnansweredRules = ({ db, noticed }: Pick<StoreContext, 'db' | 'noticed'>, now: Date) =>
  Effect.gen(function* () {
    const due = yield* db
      .select({ id: questions.id })
      .from(questions)
      .innerJoin(runs, eq(runs.id, questions.runId))
      .where(
        and(
          sql`${questions.status} = 'open'`,
          isNull(questions.pendingAnswerSettlesAt),
          eq(questions.humanOnly, false),
          lte(questions.unansweredAt, now),
          isNull(runs.latestClosureJson)
        )
      )
      .orderBy(asc(questions.unansweredAt), asc(questions.id))
      .limit(unansweredBatch)

    const applied = yield* Effect.forEach(due, ({ id }) =>
      db
        .transaction(tx => applyUnansweredRuleIn(tx, id, now))
        .pipe(
          noticed,
          // Tried again on the next sweep; the other Questions still settle.
          Effect.catch(error =>
            Effect.as(Effect.logWarning('question_unanswered_rule_not_applied', { questionId: id, error }), false)
          )
        )
    )

    return applied.filter(Boolean).length
  })

/** Settles each open Question whose pending undoable answer is due by `now`; how many it settled. */
const settleDuePendingAnswers = (storeContext: StoreContext, now: Date) =>
  Effect.gen(function* () {
    const { db, noticed, feedbackFiler, tasteMemoryProposer, taskCommands, redactorForIn } = storeContext

    const due = yield* db
      .select({ id: questions.id })
      .from(questions)
      .innerJoin(runs, eq(runs.id, questions.runId))
      .where(
        and(
          sql`${questions.status} = 'open'`,
          lte(questions.pendingAnswerSettlesAt, now),
          or(isNull(runs.latestClosureJson), isNotNull(questions.overturnsJson))
        )
      )
      .orderBy(asc(questions.pendingAnswerSettlesAt), asc(questions.id))
      .limit(unansweredBatch)

    let settled = 0

    for (const { id } of due) {
      const outcome = yield* db
        .transaction(tx => settlePendingAnswerIn(tx, id, now, feedbackFiler, taskCommands, redactorForIn))
        .pipe(
          noticed,
          Effect.catchIf(
            error => error instanceof ApplicationError,
            error =>
              Effect.gen(function* () {
                yield* Effect.logWarning('question_pending_answer_not_settled', { questionId: id, error })
                yield* db
                  .update(questions)
                  .set({ pendingAnswerJson: null, pendingAnswerSettlesAt: null, updatedAt: now })
                  .where(and(eq(questions.id, id), eq(questions.status, 'open')))

                return undefined
              })
          ),
          // Tried again on the next sweep; the other Questions still settle.
          Effect.catch(error =>
            Effect.as(Effect.logWarning('question_pending_answer_settle_failed', { questionId: id, error }), undefined)
          )
        )

      if (outcome === undefined) continue

      const answered = outcome.question

      yield* proposeTasteOverturnMemory(db, tasteMemoryProposer, outcome.tasteOverturn).pipe(
        Effect.catch(error => Effect.logWarning('taste_overturn_memory_failed', { questionId: id, error }))
      )

      yield* db.transaction(tx => announceQuestionApprovalIn(tx, answered)).pipe(noticed)

      if (answered.split !== undefined) yield* planTasksStore(storeContext).fileApprovedSplit(answered.id)

      settled++
    }

    return settled
  })

export const questionsStore = ({
  db,
  noticed,
  feedbackFiler,
  tasteMemoryProposer,
  taskCommands,
  ...context
}: StoreContext): QuestionsStore => ({
  putQuestion: (lease, question) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          yield* lockMissionEventWaitsIn(tx, lease, question.settlesAsEvent === true)
          const run = yield* requireGranted(tx, lease, 'ask')

          if (question.questions === 'refuse') return yield* needsDecision(question.prompt)

          if (isUndeliverableFeedbackDeferred(question.deferredName))
            return yield* new ApplicationError(
              'reserved_deferred_name',
              `The deferred name prefix "${undeliverableFeedbackKind}/" is reserved for Kitman`
            )

          const storedAs = and(eq(questions.runId, run.id), eq(questions.deferredName, question.deferredName))
          const [replayed] = yield* tx.select().from(questions).where(storedAs).limit(1)

          if (replayed?.contract === 'decision') return questionFromRow(replayed)

          const requestedBy = run.triggerJson.metadata.requestedByUserId
          const now = yield* currentDate

          if (question.decision !== undefined) yield* refuseMixedContracts(question)

          if (question.decision === undefined) {
            const optionsRefusal = questionPutOptionsProblem(question.options, question.optionDescriptions)

            if (optionsRefusal !== undefined) return yield* declarationRefused(optionsRefusal)

            const declaredAnswerRefusal = questionDeclaredAnswersProblem(question)

            if (declaredAnswerRefusal !== undefined) return yield* declarationRefused(declaredAnswerRefusal)
          }

          if (
            question.default !== undefined &&
            question.options !== undefined &&
            !question.options.includes(question.default)
          )
            return yield* new ApplicationError(
              'default_not_offered',
              `The default "${question.default}" is not one of the options: ${question.options.join(', ')}`
            )

          if (
            question.recommended !== undefined &&
            question.options !== undefined &&
            !question.options.includes(question.recommended)
          )
            return yield* new ApplicationError(
              'recommendation_not_offered',
              `The recommended answer "${question.recommended}" is not one of the options: ${question.options.join(', ')}`
            )

          const offeredAuto = [question.auto, question.unattendedAuto].find(
            answer => answer !== undefined && question.options !== undefined && !question.options.includes(answer)
          )

          if (offeredAuto !== undefined)
            return yield* new ApplicationError(
              'auto_not_offered',
              `The full-auto answer "${offeredAuto}" is not one of the options: ${question.options?.join(', ')}`
            )

          const answerSchema = yield* declaredSchema(question)

          const addressee = yield* addresseeOf(tx, run, question)

          const classed = humanOnlyClass({
            // The answer may move the Mission's target date, on a person's authority alone.
            declared: question.humanOnly === true || question.pm?.deadline?.mayMove === true
          })

          const decision =
            question.decision === undefined || replayed !== undefined
              ? undefined
              : yield* checkedDecisionIn(tx, run, question.decision, {
                  now,
                  humanOnly: classed.humanOnly,
                  ...(question.pm === undefined ? undefined : { pmKind: question.pm.kind })
                })

          const decisionSchema = decision?.answerSchema === undefined ? undefined : decodedSchema(decision.answerSchema)

          // Only a person settles a human-only Question, so its default is never offered.
          const fallback = classed.humanOnly ? undefined : question.default

          const defaultAt =
            fallback === undefined ? undefined : yield* defaultDueAt(tx, run, now, question.timeoutMillis)

          const opened =
            replayed !== undefined
              ? []
              : yield* tx
                  .insert(questions)
                  .values({
                    id: createId(),
                    workspaceId: run.workspaceId,
                    teamId: run.teamId,
                    runId: run.id,
                    stepKey: question.step,
                    waitId: `${run.id}:${question.deferredName}`,
                    prompt: question.prompt,
                    deferredName: question.deferredName,
                    options: question.options === undefined ? null : [...question.options],
                    freeText:
                      (decision === undefined && question.options === undefined && answerSchema === undefined) ||
                      question.pm?.deadline?.mayMove === true,
                    ...(answerSchema === undefined ? undefined : { answerSchemaJson: answerSchema }),
                    ...(decisionSchema === undefined ? undefined : { answerSchemaJson: decisionSchema }),
                    ...(decision === undefined ? undefined : decisionColumns(decision)),
                    ...questionRow(question),
                    ...(question.evidence === undefined ? undefined : { evidenceJson: question.evidence }),
                    humanOnly: classed.humanOnly,
                    ...(fallback === undefined ? undefined : { defaultValue: fallback }),
                    ...(defaultAt === undefined ? undefined : { defaultAt }),
                    responderPolicyJson: {
                      eligibleMemberIds:
                        addressee !== undefined ? [addressee] : RuntimeType.isString(requestedBy) ? [requestedBy] : [],
                      allowWorkspaceAdmins: true
                    },
                    ...(question.settlesAsEvent === true ? { settlesAsEvent: true } : undefined),
                    ...(question.pm === undefined
                      ? undefined
                      : {
                          pmKind: question.pm.kind,
                          pmRecommendation: question.pm.recommendation,
                          pmReason: question.pm.reason,
                          askedByRunId: run.id,
                          ...(question.pm.missionId === undefined ? undefined : { pmMissionId: question.pm.missionId }),
                          ...(question.pm.deadline === undefined
                            ? undefined
                            : { pmTargetDate: question.pm.deadline.targetDate })
                        })
                  })
                  .onConflictDoNothing()
                  .returning({ id: questions.id })

          const [stored] = yield* tx.select().from(questions).where(storedAs).limit(1)

          if (stored === undefined) return yield* new ApplicationNotFoundError('Question not found')

          if (opened.length === 0 && stored.contract === 'decision') return questionFromRow(stored)

          // A full-auto Team has handed this decision to the Loop: its answer is taken now, asking nobody.
          const auto =
            stored.status === 'open' && !stored.humanOnly
              ? yield* fullAutoAnswer(tx, run, fullAutoOf(stored, question))
              : undefined

          if (auto !== undefined) return yield* takeByAuto(tx, stored.id, auto, question.evidence)

          const taken = yield* takeDueDefault(tx, stored, now)

          if (taken !== undefined) return taken

          yield* recordRunDisplays(tx, [run.id], now)

          if (opened.length > 0)
            return questionFromRow(yield* announceQuestionWithPmTurnIn(tx, run, stored, now, addressee))

          // While the PM has the first turn, nobody is told: the turn's end tells them.
          if (stored.pmTurn !== 'open')
            yield* notify(tx, {
              run,
              kind: 'question_waiting',
              cause: stored.waitId,
              shown: stored.stepKey,
              ...(addressee === undefined ? undefined : { addressee })
            })

          return questionFromRow(stored)
        })
      )
      .pipe(noticed),
  withdrawQuestion: (lease, { questionId }) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          yield* lockLeasedEventWaits(tx, lease.workUnitId)
          const { run } = yield* requireRunLease(tx, lease)

          const [asked] = yield* tx
            .select({ waitId: questions.waitId })
            .from(questions)
            .where(and(eq(questions.id, questionId), eq(questions.runId, run.id), eq(questions.settlesAsEvent, true)))
            .limit(1)

          if (asked === undefined) return yield* new ApplicationNotFoundError(`Question ${questionId} not found`)

          const closed = yield* closeQuestionsIn(tx, run, yield* currentDate, 'withdrawn', eq(questions.id, questionId))

          return { questionId, withdrawn: closed.length > 0 }
        })
      )
      .pipe(noticed),
  withdrawQuestionByName: (lease, { name }) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          yield* lockLeasedEventWaits(tx, lease.workUnitId)
          const { run } = yield* requireRunLease(tx, lease)

          const [asked] = yield* tx
            .select({ id: questions.id })
            .from(questions)
            .where(
              and(
                eq(questions.runId, run.id),
                inArray(questions.deferredName, [`ask/${name}`, `open_question/${name}`])
              )
            )
            .limit(1)

          if (asked === undefined) return yield* new ApplicationNotFoundError(`Question "${name}" not found`)

          const closed = yield* closeQuestionsIn(tx, run, yield* currentDate, 'withdrawn', eq(questions.id, asked.id))

          return { name, withdrawn: closed.length > 0 }
        })
      )
      .pipe(noticed),
  refuseOutdatedQuestion: (lease, protocolVersion) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireRunLease(tx, lease)

        const [pinned] =
          run.kitVersionId === null
            ? []
            : yield* tx
                .select({
                  protocolVersion: kitVersions.protocolVersion,
                  npmName: kitVersions.npmName,
                  kitName: kits.name
                })
                .from(kitVersions)
                .leftJoin(kits, eq(kits.id, kitVersions.kitId))
                .where(eq(kitVersions.id, run.kitVersionId))
                .limit(1)

        const lookupName = pinned?.npmName ?? pinned?.kitName ?? null
        const kit = lookupName ?? 'this Kit'
        const builtWith = pinned?.protocolVersion ?? protocolVersion ?? 0

        const published =
          lookupName === null
            ? []
            : yield* tx
                .select({ version: npmKitVersions.version })
                .from(npmKitVersions)
                .where(
                  and(
                    eq(npmKitVersions.name, lookupName),
                    gte(npmKitVersions.protocolVersion, RunnerRpcProtocolVersion)
                  )
                )

        const stable = published.filter(({ version }) => !isPrerelease(version))
        const candidates = stable.length > 0 ? stable : published

        const updateTo = candidates.reduce<string | null>(
          (best, { version }) => (best === null || newerKitmanVersion(version, best) ? version : best),
          null
        )

        return yield* new KitOutdated({ kit, builtWith, updateTo })
      })
    ),
  openQuestion: (lease, step, { timeoutMillis, ...question }) =>
    Effect.map(
      questionsStore({ db, noticed, feedbackFiler, tasteMemoryProposer, taskCommands, ...context }).putQuestion(lease, {
        ...question,
        step,
        deferredName: `open_question/${step}`,
        ...(timeoutMillis === undefined ? undefined : { timeoutMillis }),
        settlesAsEvent: true
      }),
      opened => ({ questionId: opened.id, runId: opened.runId })
    ),
  answerQuestion: input =>
    Effect.gen(function* () {
      const answer: Answer = {
        value: input.value,
        answeredByUserId: input.answeredByUserId,
        ...(input.byAgent === true ? { byAgent: true } : undefined),
        idempotencyKey: input.idempotencyKey
      }

      const result = yield* db
        .transaction(tx =>
          Effect.gen(function* () {
            if (input.undoable === true && input.byAgent !== true) {
              const locked = yield* lockToSettleIn(tx, input.questionId)

              if (locked === undefined) return yield* new ApplicationNotFoundError('Question not found')

              const { question, run } = locked

              if (question.deferredName === null && question.stepAttemptId === null && question.overturnsJson === null)
                return yield* new ApplicationError('not_a_program_question', 'Question was not put by a program')

              if (run !== undefined && question.overturnsJson === null) yield* refuseClosed(run)

              if (question.pendingAnswerJson !== null) {
                if (
                  question.pendingAnswerJson.idempotencyKey === input.idempotencyKey &&
                  question.pendingAnswerJson.answeredByUserId === input.answeredByUserId
                )
                  return { question: questionFromRow(question, input.answeredByUserId), settled: false as const }

                return yield* new ApplicationError(
                  'question_answer_pending',
                  'An answer to this Question is already pending and awaiting its undo window'
                )
              }

              if (question.status !== 'open') {
                const outcome = yield* settleLockedWithOverturnIn(tx, locked, answer, feedbackFiler)

                return { ...outcome, settled: true as const }
              }

              yield* validateAnswerForQuestion(question, answer)

              const undoWindowSeconds = yield* readUndoWindowSecondsIn(tx, input.answeredByUserId)

              if (undoWindowSeconds > 0) {
                const now = yield* currentDate
                const settlesAt = toDate(now.getTime() + undoWindowSeconds * 1_000)

                const pending = {
                  value: input.value,
                  answeredByUserId: input.answeredByUserId,
                  answeredAt: now.toISOString(),
                  settlesAt: settlesAt.toISOString(),
                  idempotencyKey: input.idempotencyKey
                }

                const [held] = yield* tx
                  .update(questions)
                  .set({
                    pendingAnswerJson: pending,
                    pendingAnswerSettlesAt: settlesAt,
                    updatedAt: now
                  })
                  .where(
                    and(
                      eq(questions.id, question.id),
                      eq(questions.status, 'open'),
                      isNull(questions.pendingAnswerSettlesAt)
                    )
                  )
                  .returning()

                if (held === undefined)
                  return yield* new ApplicationError(
                    'question_answer_pending',
                    'An answer to this Question is already pending and awaiting its undo window'
                  )

                return { question: questionFromRow(held, input.answeredByUserId), settled: false as const }
              }

              const outcome = yield* settleLockedWithOverturnIn(
                tx,
                locked,
                answer,
                feedbackFiler,
                taskCommands,
                context.redactorForIn
              )

              return { ...outcome, settled: true as const }
            }

            const outcome = yield* answerWithOverturnIn(
              tx,
              input.questionId,
              answer,
              feedbackFiler,
              taskCommands,
              context.redactorForIn
            )

            return { ...outcome, settled: true as const }
          })
        )
        .pipe(noticed)

      if (!result.settled) return result.question

      const answered = result.question

      yield* proposeTasteOverturnMemory(db, tasteMemoryProposer, result.tasteOverturn)

      // Its own transaction, after the answer's, in the order an Event's delivery takes its locks.
      yield* db.transaction(tx => announceQuestionApprovalIn(tx, answered)).pipe(noticed)

      // After the answer commits, so a retry with its idempotency key files what a failure here left unfiled.
      if (answered.split !== undefined)
        yield* planTasksStore({
          db,
          noticed,
          feedbackFiler,
          tasteMemoryProposer,
          taskCommands,
          ...context
        }).fileApprovedSplit(answered.id)

      return answered
    }),
  undoAnswer: ({ questionId, userId }) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const locked = yield* lockToSettleIn(tx, questionId)

          if (locked === undefined) return yield* new ApplicationNotFoundError('Question not found')

          const { question } = locked
          const now = yield* currentDate

          if (question.pendingAnswerJson !== null && question.pendingAnswerSettlesAt !== null) {
            if (question.pendingAnswerJson.answeredByUserId !== userId)
              return yield* new ApplicationError(
                'not_pending_answer_owner',
                'Only the person who gave the pending answer may undo it'
              )

            if (now.getTime() >= question.pendingAnswerSettlesAt.getTime())
              return yield* new ApplicationError(
                'AnswerSettled',
                'The undo window has passed and this answer has settled'
              )

            const [cleared] = yield* tx
              .update(questions)
              .set({
                pendingAnswerJson: null,
                pendingAnswerSettlesAt: null,
                updatedAt: now
              })
              .where(and(eq(questions.id, question.id), eq(questions.status, 'open')))
              .returning()

            if (cleared === undefined) return yield* new ApplicationNotFoundError('Question not found')

            // If an unanswered rule fell due while the answer was pending, apply it at once.
            const dueOption = dueUnansweredOption(cleared, now)

            if (dueOption !== undefined)
              return yield* settleLockedIn(
                tx,
                { ...locked, question: cleared },
                {
                  value: dueOption,
                  idempotencyKey: `unanswered:${cleared.id}`,
                  settledBy: 'unanswered'
                }
              )

            return questionFromRow(cleared, userId)
          }

          if (question.status === 'answered')
            return yield* new ApplicationError('AnswerSettled', 'This answer has already settled and cannot be undone')

          if (question.status !== 'open')
            return yield* new ApplicationError('question_not_open', `Question is already settled (${question.status})`)

          return yield* new ApplicationError('no_pending_answer', 'There is no pending answer to undo')
        })
      )
      .pipe(noticed),
  pmAnswer: (lease, { questionId, value, reason, kind, precedent }) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          yield* refuseBlankReason(reason)
          // Settling an openQuestion's Question records question.settled, which takes the Event waits lock.
          yield* lockLeasedEventWaits(tx, lease.workUnitId)
          const { caller, asking, question, missionId } = yield* requirePmTurnIn(tx, lease, questionId)

          yield* checkPmAnswerIn(tx, { caller, asking, question, missionId, kind, precedent })

          yield* tx
            .update(questions)
            .set({
              answeredByRunId: caller.id,
              pmReason: reason,
              pmAnswerJson: { answeredByRunId: caller.id, reason, kind, precedent }
            })
            .where(eq(questions.id, questionId))

          return yield* answerIn(tx, questionId, {
            value,
            idempotencyKey: `pm:${questionId}`,
            answeredByAgent: pmAgent
          })
        })
      )
      .pipe(noticed),
  handOn: (lease, { questionId, kind, recommendation, reason }) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          yield* refuseBlankReason(reason)

          if (recommendation.trim() === '')
            return yield* new ApplicationError(
              'pm_recommendation_required',
              'A PM hands a Question on with the answer it recommends: set its recommendation'
            )

          // Handing on to the Vision PM records run.question_asked, which takes the Event waits lock.
          yield* lockLeasedEventWaits(tx, lease.workUnitId)

          const { caller, asking, question, missionId, subjects, visionPmRun } = yield* requirePmTurnIn(
            tx,
            lease,
            questionId
          )

          const level: PmLevel = question.pmTurnLevel === 'vision' ? 'vision' : 'mission'

          const handedOnJson = [
            ...(question.handedOnJson ?? []),
            { level, kind, recommendation, reason, runId: caller.id }
          ]

          const toVision =
            level === 'mission' &&
            subjects?.visionId !== undefined &&
            runningRun(visionPmRun) &&
            (yield* pmReadsQuestionIn(tx, visionPmRun, asking, question.id, subjects))
              ? visionPmRun
              : undefined

          const now = yield* currentDate

          if (toVision !== undefined) {
            const [handedOn] = yield* tx
              .update(questions)
              .set({
                pmTurn: 'open',
                pmTurnLevel: 'vision',
                pmTurnRunId: toVision.id,
                pmTurnReadAt: null,
                pmTurnEndedAt: null,
                pmTurnLapsedAt: null,
                pmKind: kind,
                pmRecommendation: recommendation,
                pmReason: reason,
                // A kind only a person settles never settles itself, as when it opens with one.
                ...(kindsAPersonSettles.includes(kind) && question.unansweredAt !== null
                  ? unansweredColumns({ waits: true })
                  : undefined),
                handedOnByRunId: caller.id,
                handedOnJson,
                updatedAt: now
              })
              .where(and(eq(questions.id, questionId), eq(questions.status, 'open'), eq(questions.pmTurn, 'open')))
              .returning()

            if (handedOn === undefined) return yield* new ApplicationNotFoundError('Question not found')

            yield* runQuestionAskedIn(tx, asking, {
              id: handedOn.id,
              name: handedOn.stepKey,
              humanOnly: handedOn.humanOnly,
              at: now,
              handedOnTo: 'vision'
            })

            return questionFromRow(handedOn)
          }

          const addressee = yield* pmQuestionRecipientIn(tx, asking, missionId === undefined ? {} : { missionId })

          const [handedOn] = yield* tx
            .update(questions)
            .set({
              ...endedPmTurn(now),
              pmKind: kind,
              pmRecommendation: recommendation,
              pmReason: reason,
              // A kind only a person settles never settles itself, as when it opens with one.
              ...(kindsAPersonSettles.includes(kind) && question.unansweredAt !== null
                ? unansweredColumns({ waits: true })
                : undefined),
              handedOnByRunId: caller.id,
              handedOnJson,
              responderPolicyJson: {
                ...question.responderPolicyJson,
                eligibleMemberIds: [
                  ...new Set([
                    ...(addressee === undefined ? [] : [addressee]),
                    ...question.responderPolicyJson.eligibleMemberIds
                  ])
                ],
                allowWorkspaceAdmins: true
              },
              updatedAt: now
            })
            .where(and(eq(questions.id, questionId), eq(questions.status, 'open'), eq(questions.pmTurn, 'open')))
            .returning()

          if (handedOn === undefined) return yield* new ApplicationNotFoundError('Question not found')

          yield* notify(tx, {
            run: asking,
            kind: 'question_waiting',
            cause: handedOn.waitId,
            shown: handedOn.stepKey,
            ...(addressee === undefined ? undefined : { addressee })
          })

          return questionFromRow(handedOn)
        })
      )
      .pipe(noticed),
  passTurn: (lease, { questionId, reason }) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          yield* refuseBlankReason(reason)
          yield* requirePmTurnIn(tx, lease, questionId)
          const now = yield* currentDate

          const [passed] = yield* tx
            .update(questions)
            .set({ ...endedPmTurn(now), pmReason: reason, updatedAt: now })
            .where(and(eq(questions.id, questionId), eq(questions.status, 'open'), eq(questions.pmTurn, 'open')))
            .returning()

          if (passed === undefined) return yield* new ApplicationNotFoundError('Question not found')
          yield* noticeAfterPmTurnIn(tx, passed, reason)

          return questionFromRow(passed)
        })
      )
      .pipe(noticed),
  rateQuestion: ({ questionId, userId, mine }) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const [question] = yield* tx.select().from(questions).where(eq(questions.id, questionId)).limit(1)

          if (question === undefined) return yield* new ApplicationNotFoundError('Question not found')

          const interruption = pmInterruptionOf(questionFromRow(question))

          if (interruption === undefined)
            return yield* new ApplicationError(
              'question_not_pm_interruption',
              'Only a Question a PM asked or handed on is rated'
            )

          if (question.status !== 'answered')
            return yield* new ApplicationError('question_not_answered', 'A PM interruption is rated once answered')

          if (interruption.raterId !== userId)
            return yield* new ApplicationError(
              'question_rating_not_addressee',
              "Only the person a PM interruption was addressed to, or who answered one a PM's agent asked, rates it"
            )

          const [rated] = yield* tx
            .update(questions)
            .set({ pmRatedMine: mine })
            .where(eq(questions.id, questionId))
            .returning()

          if (rated === undefined) return yield* new ApplicationNotFoundError('Question not found')

          return questionFromRow(rated)
        })
      )
      .pipe(noticed),
  pmQuestionGrounds: (lease, { questionId }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { caller, asking, question, missionId } = yield* requirePmTurnIn(tx, lease, questionId, false)

        const [mission] =
          missionId === undefined
            ? []
            : yield* tx
                .select({
                  id: missions.id,
                  name: missions.name,
                  promise: missions.promise,
                  workspaceId: missions.workspaceId,
                  targetBranch: missions.targetBranch
                })
                .from(missions)
                .where(eq(missions.id, missionId))
                .limit(1)

        if (mission === undefined) return yield* new ApplicationNotFoundError('Mission not found')

        const { trigger: releaseTrigger } = yield* resolveReleaseTriggerIn(tx, {
          workspaceId: mission.workspaceId,
          teamId: asking.teamId ?? undefined,
          projectId: mission.id
        })

        const changeRequestId = Option.getOrUndefined(changeRequestInput(asking.inputJson))?.changeRequestId

        const [changeRequest] =
          changeRequestId !== undefined
            ? yield* tx
                .select({
                  id: changeRequests.id,
                  sourceBranch: changeRequests.sourceBranch,
                  targetBranch: changeRequests.targetBranch,
                  defaultBranch: repoBindings.defaultTargetBranch
                })
                .from(changeRequests)
                .innerJoin(repoBindings, eq(repoBindings.id, changeRequests.repoBindingId))
                .where(
                  and(
                    eq(changeRequests.id, changeRequestId),
                    eq(changeRequests.workspaceId, asking.workspaceId),
                    asking.teamId === null ? isNull(changeRequests.teamId) : eq(changeRequests.teamId, asking.teamId),
                    asking.repoBindingId === null ? undefined : eq(changeRequests.repoBindingId, asking.repoBindingId)
                  )
                )
                .limit(1)
            : []

        const taskId = question.taskId ?? asking.taskId
        const [task] = taskId === null ? [] : yield* tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1)

        const attempts = yield* tx
          .selectDistinctOn([stepAttempts.stepKey], {
            name: stepAttempts.stepKey,
            status: stepAttempts.status,
            failure: stepAttempts.failureSummary,
            sequence: stepAttempts.sequence
          })
          .from(stepAttempts)
          .where(eq(stepAttempts.runId, asking.id))
          .orderBy(stepAttempts.stepKey, sql`${stepAttempts.attempt} desc`)

        const asked = questionFromRow(question)
        const { decision, answerSchema } = asked
        const { options, recommended, suggestion, reason } = questionChoices(asked)
        const recommendedAnswer = recommended?.answer ?? suggestion
        const conversation = yield* conversationForPm(tx, question)

        const completedScope = yield* completedScopeForRunIn(tx, asking)

        const grant = yield* liveDeliveryGrantIn(tx, {
          workspaceId: mission.workspaceId,
          missionId: mission.id,
          now: yield* currentDate,
          lock: false,
          completedScope
        })

        const readerInfo = yield* readerOf(tx, caller)
        const person = { person: readerInfo.person }
        const parts = yield* missionPrecedentPartsIn(tx, mission.workspaceId, mission.id)

        const missionDecisions = readerInfo.member
          ? yield* activeMissionDecisionsIn(tx, mission.workspaceId, mission.id, person)
          : []

        const visionId = parts?.visionId ?? null

        const [vision] =
          visionId !== null && readerInfo.member
            ? yield* tx
                .select({
                  id: visions.id,
                  name: visions.name,
                  description: visions.description
                })
                .from(visions)
                .where(
                  and(
                    eq(visions.id, visionId),
                    eq(visions.workspaceId, mission.workspaceId),
                    readableVision(visions.id, person)
                  )
                )
                .limit(1)
            : []

        const visionDecisions =
          vision !== undefined && readerInfo.member
            ? yield* activeVisionDecisionsIn(tx, mission.workspaceId, vision.id, person)
            : []

        const handedOn =
          question.handedOnJson !== null && question.handedOnJson.length > 0
            ? question.handedOnJson.map(({ level, kind, recommendation, reason }) => ({
                level,
                kind,
                recommendation: redactCredentials(recommendation),
                reason: redactCredentials(reason)
              }))
            : question.handedOnByRunId !== null &&
                question.pmKind !== null &&
                question.pmRecommendation !== null &&
                question.pmReason !== null
              ? [
                  {
                    level: 'mission' as const,
                    kind: question.pmKind,
                    recommendation: redactCredentials(question.pmRecommendation),
                    reason: redactCredentials(question.pmReason)
                  }
                ]
              : []

        const tasteMemories = readerInfo.member
          ? yield* acceptedTasteMemoriesIn(tx, mission.workspaceId, mission.id, visionId, person)
          : []

        const repoIds = yield* missionRepoBindingIdsIn(tx, {
          workspaceId: mission.workspaceId,
          missionId: mission.id,
          branch: mission.targetBranch,
          extraRepoBindingId: asking.repoBindingId
        })

        const guides = yield* baseBranchGuidesIn(tx, repoIds)

        return {
          question: {
            id: question.id,
            prompt: asked.prompt,
            ...(options.length === 0 ? undefined : { options: options.map(option => option.answer) }),
            ...(decision?.options === undefined
              ? undefined
              : { optionDetails: decision.options.map(({ id, label, consequence }) => ({ id, label, consequence })) }),
            ...(answerSchema === undefined ? undefined : { answerSchema }),
            ...(recommendedAnswer === undefined ? undefined : { recommended: recommendedAnswer }),
            ...(reason === undefined ? undefined : { recommendationReason: reason }),
            ...(decision?.blocks === undefined ? undefined : { blocks: decision.blocks }),
            ...(conversation.length === 0 ? undefined : { conversation })
          },
          run: {
            id: asking.id,
            loop: asking.loopId,
            ...(isRollback(asking.inputJson) ? { rollback: true as const } : undefined),
            steps: attempts
              .toSorted((a, b) => a.sequence - b.sequence)
              .map(({ name, status, failure }) => ({
                name,
                status,
                ...(failure === null
                  ? undefined
                  : { failure: redactCredentials(failure).slice(0, groundsFailureChars) })
              }))
          },
          ...(task === undefined
            ? undefined
            : {
                task: {
                  id: task.id,
                  key: task.taskKey,
                  title: task.title,
                  ...(task.promise === null ? undefined : { promise: task.promise }),
                  ...(task.description === null ? undefined : { description: task.description }),
                  acceptanceCriteria: task.acceptanceCriteriaJson
                }
              }),
          ...(changeRequest === undefined ? undefined : { changeRequest }),
          mission: {
            id: mission.id,
            name: mission.name,
            ...(parts?.problem === undefined ? undefined : { problem: parts.problem }),
            ...(mission.promise === null ? undefined : { promise: mission.promise }),
            ...(parts?.scope === undefined ? undefined : { scope: parts.scope }),
            releaseTrigger,
            ...(mission.targetBranch === null ? undefined : { targetBranch: mission.targetBranch })
          },
          ...(missionDecisions.length === 0 ? undefined : { decisions: missionDecisions }),
          ...(vision === undefined
            ? undefined
            : {
                vision: {
                  id: vision.id,
                  name: vision.name,
                  ...(vision.description === null || vision.description.trim().length === 0
                    ? undefined
                    : { description: vision.description })
                }
              }),
          ...(visionDecisions.length === 0 ? undefined : { visionDecisions }),
          ...(handedOn.length === 0 ? undefined : { handedOn }),
          ...(tasteMemories.length === 0 ? undefined : { tasteMemories }),
          ...(guides.length === 0 ? undefined : { guides }),
          deliverySettings: yield* deliverySettingsIn(tx, asking, mission.id),
          ...(grant === undefined ? undefined : { deliveryGrant: groundsGrant(grant) })
        }
      })
    ),
  answerDueDefaults: candidateNow =>
    Effect.gen(function* () {
      const now = candidateNow ?? (yield* currentDate)

      // Pending answers due by `now` settle BEFORE unanswered rules or defaults, so a due rule waits for them.
      const settledPending = yield* settleDuePendingAnswers(
        { db, noticed, feedbackFiler, tasteMemoryProposer, taskCommands, ...context },
        now
      )

      // Before the lapsed turns end, so nobody is told of a Question its rule is about to settle.
      const applied = yield* applyDueUnansweredRules({ db, noticed }, now)

      const [lapsing] = yield* db.select({ id: questions.id }).from(questions).where(lapsingPmTurnWhere(now)).limit(1)

      if (lapsing !== undefined) {
        yield* db
          .transaction(tx => endLapsedPmTurnsIn(tx, now))
          .pipe(
            noticed,
            // Tried again on the next tick; the defaults below still go.
            Effect.catch(error => Effect.logWarning('pm_turn_lapse_failed', { error }))
          )
      }

      const due = yield* db
        .select({ id: questions.id, defaultValue: questions.defaultValue })
        .from(questions)
        .where(
          and(
            sql`${questions.status} = 'open'`,
            isNull(questions.pendingAnswerSettlesAt),
            eq(questions.humanOnly, false),
            or(isNotNull(questions.deferredName), isNotNull(questions.stepAttemptId)),
            isNotNull(questions.defaultValue),
            lte(questions.defaultAt, now)
          )
        )
        .orderBy(asc(questions.defaultAt))
        .limit(100)

      let answered = settledPending + applied

      for (const question of due) {
        if (question.defaultValue === null) continue
        const defaultValue = question.defaultValue

        const took = yield* db
          .transaction(tx => answerIn(tx, question.id, byDefault({ id: question.id, defaultValue })))
          .pipe(
            noticed,
            Effect.as(true),
            // A closed Run or an answer that landed first: stop offering this default.
            Effect.catchIf(
              error => error instanceof ApplicationError,
              () =>
                db
                  .update(questions)
                  .set({ defaultAt: null })
                  .where(and(eq(questions.id, question.id), eq(questions.status, 'open')))
                  .pipe(Effect.as(false))
            ),
            // Anything else, such as a deadlock, is tried again on the next tick.
            Effect.catch(error =>
              Effect.as(Effect.logWarning('question_default_not_taken', { questionId: question.id, error }), false)
            )
          )

        if (took) answered++
      }

      return answered
    }),
  lineageAnswers: runId =>
    Effect.gen(function* () {
      const [run] = yield* db.select().from(runs).where(eq(runs.id, runId)).limit(1)

      if (run === undefined) return []
      const root = yield* db.transaction(tx => rootRunOf(tx, run))

      const lineage = sql`(with recursive lineage(id) as (select ${root}::text union all select ${runs.id} from ${runs} join lineage on ${runs.parentRunId} = lineage.id) select id from lineage)`

      const rows = yield* db
        .select()
        .from(questions)
        .where(
          and(
            inArray(questions.runId, lineage),
            isNotNull(questions.answerJson),
            or(
              eq(questions.runId, runId),
              sql`EXISTS (SELECT 1 FROM ${runs} AS asker WHERE asker.id = ${questions.runId} AND ${teamReadByEveryReaderOfRun(sql`asker.team_id`, runId)})`
            )
          )
        )
        .orderBy(asc(questions.createdAt), asc(questions.id))

      return rows.flatMap(row => {
        const question = questionFromRow(row)
        const { prompt, answer } = question
        const options = questionChoices(question).options.map(option => option.label)

        return answer === undefined
          ? []
          : [
              {
                prompt,
                ...(options.length === 0 ? undefined : { options }),
                answer: redactCredentials(
                  answer.drafted === undefined ? answerLabel(question, answer.value) : answerWords(answer)
                ),
                ...(answer.drafted === undefined &&
                row.options !== null &&
                takesWords(row) &&
                !row.options.includes(answer.value)
                  ? { inWords: true as const }
                  : undefined),
                ...(takenUnanswered(answer) ? { byDefault: true as const } : undefined)
              }
            ]
      })
    })
})

/** Alias kept for existing callers that close a settled Run's open Questions with `run_ended`. */
export const cancelOpenQuestionsIn = (tx: Transaction, run: typeof runs.$inferSelect, now: Date) =>
  closeOpenQuestionsIn(tx, run, now, 'run_ended')

/** The code Kitman refuses an answer to a human-only Question with, when anyone but a person gave it. */
export const humanOnlyCode = 'HumanOnly'

/** Whether nobody gave the answer: the Question's default, full auto or its unanswered rule did. */
const takenUnanswered = (answer: Pick<QuestionAnswer, 'byDefault' | 'byAuto' | 'settledBy'>) =>
  answer.byDefault === true || answer.byAuto === true || answer.settledBy === 'unanswered'

/** Who gave a structured answer, which its Loop reads with it. */
const takenBy = (answer: Answer) =>
  answer.byAuto === true
    ? 'auto'
    : answer.byDefault === true
      ? 'default'
      : answer.settledBy !== undefined
        ? answer.settledBy
        : answer.answeredByAgent === pmAgent
          ? 'pm'
          : 'person'

type QuestionRow = typeof questions.$inferSelect

/** Asks the rater of an answered PM interruption whether it was theirs to decide. */
const askForRatingIn = (tx: Transaction, question: QuestionRow) =>
  Effect.gen(function* () {
    const addressee = pmInterruptionOf(questionFromRow(question))?.raterId

    if (addressee === undefined) return

    const [run] = yield* tx.select().from(runs).where(eq(runs.id, question.runId)).limit(1)

    if (run === undefined) return

    yield* notify(tx, { run, kind: 'question_rating', cause: question.waitId, shown: question.stepKey, addressee })
  })

/** Whether it takes any words beside its options; a deadline Question's `freeText` takes only a later target date. */
const takesWords = (question: QuestionRow) => question.freeText && question.pmTargetDate === null

const takesTargetDate = (question: QuestionRow) => question.pmTargetDate !== null && question.freeText

/** Whether an answer beside a deadline Question's options names a later target date, which it takes too. */
const movesTargetDate = (question: QuestionRow, answer: string) => {
  const targetDate = targetDateAnswered(answer)

  return (
    takesTargetDate(question) &&
    targetDate !== undefined &&
    question.pmTargetDate !== null &&
    targetDate > question.pmTargetDate
  )
}

/** Locks the Question to settle it, and its Run, in the order every settling takes them. */
const lockToSettleIn = (tx: Transaction, questionId: string) =>
  Effect.gen(function* () {
    const [asked] = yield* tx
      .select({
        runId: questions.runId,
        workspaceId: questions.workspaceId,
        settlesAsEvent: questions.settlesAsEvent,
        approvesDeployId: questions.approvesDeployId,
        humanOnly: questions.humanOnly,
        stepAttemptId: questions.stepAttemptId,
        refusedPush: questions.refusedPush,
        overturnsJson: questions.overturnsJson
      })
      .from(questions)
      .where(eq(questions.id, questionId))
      .limit(1)

    const stopsClockOf = asked?.humanOnly === true && asked.refusedPush !== 'working' ? asked.stepAttemptId : null

    // Settling an openQuestion Question records question.settled, and settling an overturn Question may record
    // decision.recorded; both take Event waits before the Run.
    if (asked !== undefined && (asked.settlesAsEvent || asked.overturnsJson !== null))
      yield* lockEventWaits(tx, asked.workspaceId)

    // A deploy a refusal ends is locked before its Run, the order a claim takes them in.
    if (asked !== undefined && asked.approvesDeployId !== null) yield* lockVerification(tx, asked.approvesDeployId)

    // The attempt before its Run, the order settling it takes them in.
    if (stopsClockOf !== null)
      yield* tx
        .select({ id: stepAttempts.id })
        .from(stepAttempts)
        .where(eq(stepAttempts.id, stopsClockOf))
        .for('update')

    // The Run before its Question, the order stopping the Run takes them in.
    const [run] =
      asked === undefined
        ? []
        : yield* tx
            .select({ latestClosureJson: runs.latestClosureJson })
            .from(runs)
            .where(eq(runs.id, asked.runId))
            .for('no key update')
            .limit(1)

    const [question] = yield* tx.select().from(questions).where(eq(questions.id, questionId)).for('update').limit(1)

    return question === undefined ? undefined : { question, run, stopsClockOf }
  })

type LockedToSettle = NonNullable<Effect.Success<ReturnType<typeof lockToSettleIn>>>

/** Answers the Question, resolving its deferred and offering its Run again. */
const answerWithOverturnIn = (
  tx: Transaction,
  questionId: string,
  answer: Answer,
  feedbackFiler?: ConfirmedFeedbackFilerValue,
  taskCommands?: StoreContext['taskCommands'],
  redactorForIn?: StoreContext['redactorForIn']
) =>
  Effect.gen(function* () {
    const locked = yield* lockToSettleIn(tx, questionId)

    return locked === undefined
      ? yield* new ApplicationNotFoundError('Question not found')
      : yield* settleLockedWithOverturnIn(tx, locked, answer, feedbackFiler, taskCommands, redactorForIn)
  })

const answerIn = (
  tx: Transaction,
  questionId: string,
  answer: Answer,
  feedbackFiler?: ConfirmedFeedbackFilerValue,
  taskCommands?: StoreContext['taskCommands'],
  redactorForIn?: StoreContext['redactorForIn']
) =>
  Effect.map(
    answerWithOverturnIn(tx, questionId, answer, feedbackFiler, taskCommands, redactorForIn),
    outcome => outcome.question
  )

/**
 * Settles the Question with the option its unanswered rule applies, once it holds the Question's lock and still finds
 * it due; false when another worker, an answer or a hand-on came first.
 */
const applyUnansweredRuleIn = (tx: Transaction, questionId: string, now: Date) =>
  Effect.gen(function* () {
    const locked = yield* lockToSettleIn(tx, questionId)
    const option = locked === undefined ? undefined : dueUnansweredOption(locked.question, now)

    if (locked === undefined || option === undefined) return false

    yield* settleLockedIn(tx, locked, {
      value: option,
      idempotencyKey: `unanswered:${questionId}`,
      settledBy: 'unanswered'
    })

    return true
  })

/**
 * Settles a Question's pending undoable answer once `now >= settlesAt`, while holding the Question's lock;
 * undefined when it is already closed, undone, settled, or not yet due.
 */
const settlePendingAnswerIn = (
  tx: Transaction,
  questionId: string,
  now: Date,
  feedbackFiler?: ConfirmedFeedbackFilerValue,
  taskCommands?: StoreContext['taskCommands'],
  redactorForIn?: StoreContext['redactorForIn']
) =>
  Effect.gen(function* () {
    const locked = yield* lockToSettleIn(tx, questionId)

    if (
      locked === undefined ||
      locked.question.status !== 'open' ||
      locked.question.pendingAnswerJson === null ||
      locked.question.pendingAnswerSettlesAt === null ||
      locked.question.pendingAnswerSettlesAt > now
    )
      return undefined

    const pending = locked.question.pendingAnswerJson

    return yield* settleLockedWithOverturnIn(
      tx,
      locked,
      {
        value: pending.value,
        answeredByUserId: pending.answeredByUserId,
        idempotencyKey: pending.idempotencyKey,
        settlingPending: true
      },
      feedbackFiler,
      taskCommands,
      redactorForIn
    )
  })

/** Validates an answer against an open Question's contract, options and schema; returns any drafted option. */
const validateAnswerForQuestion = (question: QuestionRow, answer: Answer) =>
  Effect.gen(function* () {
    if (question.humanOnly && (answer.byAgent === true || takenUnanswered(answer)))
      return yield* new ApplicationError(
        humanOnlyCode,
        'Only a person may answer this Question: no agent, default, full auto or unanswered rule can'
      )

    if (question.pmTurn !== null && answer.byAgent === true)
      return yield* new ApplicationError(
        'pm_turn_open',
        "Only the Mission's PM may answer this Question as an agent: once its turn ends, a person answers it"
      )

    const drafted = draftedAnswerOf(question, answer.value)

    if (question.contract === 'decision' && drafted === undefined) {
      const optionIds = decisionOptionIds(question)

      const problem = decisionAnswerProblem(
        {
          optionIds,
          ...(question.answerSchemaJson === null ? undefined : { answerSchema: question.answerSchemaJson })
        },
        answer.value
      )

      if (problem !== undefined) return yield* new ApplicationError('answer_not_accepted', problem)

      if (question.pmTargetDate !== null && !optionIds.includes(answer.value)) {
        const targetDate = targetDateAnswered(answer.value)

        if (targetDate === undefined || targetDate <= question.pmTargetDate)
          return yield* new ApplicationError(
            'answer_not_accepted',
            `A new target date must be a valid calendar day after ${question.pmTargetDate}, as YYYY-MM-DD`
          )
      }
    }

    if (
      question.options !== null &&
      drafted === undefined &&
      !question.options.includes(answer.value) &&
      !takesWords(question) &&
      !movesTargetDate(question, answer.value)
    ) {
      const offered = [...question.options, ...(question.draftedOptionsJson ?? []).map(option => option.id)]

      return yield* new ApplicationError(
        'answer_not_offered',
        `Answer must be one of: ${offered.join(', ')}${
          takesTargetDate(question) ? `; or a new target date after ${question.pmTargetDate}, as YYYY-MM-DD` : ''
        }`
      )
    }

    const unsafe = questionTextProblem(answer.value, 'answer')

    if (unsafe !== undefined) return yield* new ApplicationError('answer_not_accepted', `Answer refused: ${unsafe}`)

    const undecoded =
      question.answerSchemaJson === null || question.contract === 'decision' || drafted !== undefined
        ? undefined
        : answerProblem(question.answerSchemaJson, answer.value)

    if (undecoded !== undefined) return yield* new ApplicationError('answer_not_accepted', undecoded)

    return drafted
  })

const settleLockedWithOverturnIn = (
  tx: Transaction,
  { question, run, stopsClockOf }: LockedToSettle,
  answer: Answer,
  feedbackFiler?: ConfirmedFeedbackFilerValue,
  taskCommands?: StoreContext['taskCommands'],
  redactorForIn?: StoreContext['redactorForIn']
): Effect.Effect<
  { readonly question: Question; readonly tasteOverturn?: TasteOverturnToPropose | undefined },
  Error,
  Notifications
> =>
  Effect.gen(function* () {
    if (question.deferredName === null && question.stepAttemptId === null && question.overturnsJson === null)
      return yield* new ApplicationError('not_a_program_question', 'Question was not put by a program')

    // Sending a confirmed bug again returns the Feedback it was sent as, and sends nothing more.
    if (
      question.status !== 'open' &&
      question.confirmsFeedbackDraftId !== null &&
      answer.value === sendOption &&
      question.answerJson?.value === sendOption &&
      question.answerJson.answeredByUserId === answer.answeredByUserId
    )
      return { question: questionFromRow(question) }

    if (run !== undefined && question.overturnsJson === null) yield* refuseClosed(run)

    if (question.status !== 'open') {
      if (question.answerJson?.idempotencyKey === answer.idempotencyKey) return { question: questionFromRow(question) }

      if (question.answerJson?.byDefault === true)
        return yield* new ApplicationError(
          'question_not_open',
          `The Run already took this Question's default, "${question.answerJson.value}", so this answer changes nothing`
        )

      if (question.answerJson?.byAuto === true)
        return yield* new ApplicationError(
          'question_not_open',
          `Full auto already took this Question's answer, "${question.answerJson.value}", so this answer changes nothing`
        )

      if (question.answerJson?.settledBy === 'unanswered')
        return yield* new ApplicationError(
          'question_not_open',
          `Nobody answered this decision in time, so its unanswered rule applied "${question.answerJson.value}", and this answer changes nothing`
        )

      return yield* new ApplicationError('question_not_open', 'Question is already answered')
    }

    if (answer.settlingPending !== true && question.pendingAnswerJson !== null) {
      if (
        question.pendingAnswerJson.idempotencyKey === answer.idempotencyKey &&
        question.pendingAnswerJson.answeredByUserId === answer.answeredByUserId
      )
        return { question: questionFromRow(question, answer.answeredByUserId) }

      return yield* new ApplicationError(
        'question_answer_pending',
        'An answer to this Question is already pending and awaiting its undo window'
      )
    }

    const drafted = yield* validateAnswerForQuestion(question, answer)

    const approves = question.approvesChangeRequestId
    const deploys = question.approvesDeployId

    // An approval Question resumes nothing itself: its Run waits on the approval Event, or on the deploy. So does one
    // about held work: its Run waits on the verification that pushes it. Nothing waits on one about a host or an overturn.
    const resumes =
      question.deferredName !== null &&
      !question.settlesAsEvent &&
      approves === null &&
      deploys === null &&
      question.heldVerificationId === null &&
      question.networkHost === null &&
      question.overturnsJson === null

    if (approves !== null)
      yield* reviewThroughQuestionIn(tx, { ...question, approvesChangeRequestId: approves }, answer)

    const refusedDeploy =
      deploys === null
        ? undefined
        : yield* approveDeployThroughQuestionIn(tx, { ...question, approvesDeployId: deploys }, answer)

    const confirms = question.confirmsFeedbackDraftId

    const feedbackId =
      confirms === null
        ? undefined
        : yield* confirmThroughQuestionIn(tx, { ...question, confirmsFeedbackDraftId: confirms }, answer, feedbackFiler)

    const undeliverable =
      question.stepKey === undeliverableFeedbackKind && question.deferredName !== null
        ? parseUndeliverableFeedbackDeferred(question.deferredName)
        : undefined

    if (undeliverable !== undefined) {
      if (taskCommands === undefined)
        return yield* new ApplicationError(
          'task_commands_unavailable',
          'Task commands are required to answer an undeliverable Feedback Question'
        )

      yield* answerUndeliverableFeedbackIn(tx, question, undeliverable, answer, taskCommands)
    }

    const now = yield* currentDate

    const networkHostProposal =
      question.networkHost === null
        ? undefined
        : yield* allowThroughQuestionIn(tx, { ...question, networkHost: question.networkHost }, answer, now, {
            ...(redactorForIn === undefined ? undefined : { redactorForIn })
          })

    const answeringAgent = answer.answeredByAgent ?? (answer.byAgent === true ? delegatedAgent : undefined)

    if (question.deferredName !== null && resumes)
      yield* resolveDeferred(
        tx,
        question.runId,
        question.deferredName,
        journalSuccess(
          drafted !== undefined
            ? { drafted }
            : question.answerSchemaJson === null
              ? answer.value
              : { answer: answer.value, by: takenBy(answer) }
        )
      )

    const [answered] = yield* tx
      .update(questions)
      .set({
        status: 'answered',
        pendingAnswerJson: null,
        pendingAnswerSettlesAt: null,
        answerJson: {
          value: answer.value,
          ...(drafted === undefined ? undefined : { drafted }),
          ...(answer.answeredByUserId === undefined ? undefined : { answeredByUserId: answer.answeredByUserId }),
          ...(answer.byDefault === undefined ? undefined : { byDefault: true }),
          ...(answer.byAuto === undefined ? undefined : { byAuto: true }),
          ...(answer.settledBy === undefined ? undefined : { settledBy: answer.settledBy }),
          ...(answeringAgent === undefined ? undefined : { answeredByAgent: answeringAgent }),
          ...(answer.evidence === undefined ? undefined : { evidence: answer.evidence }),
          ...(feedbackId === undefined ? undefined : { feedbackId }),
          answeredAt: now.toISOString(),
          idempotencyKey: answer.idempotencyKey
        },
        ...(networkHostProposal === undefined ? undefined : { networkHostProposalJson: networkHostProposal }),
        ...(question.pmTurn === 'open' ? endedPmTurn(now) : undefined),
        askerWriting: false,
        replyTurnLeaseId: null,
        replyTurnSequence: null,
        replyTurnReplied: false,
        resolvedAt: now,
        updatedAt: now
      })
      .where(and(eq(questions.id, question.id), eq(questions.status, 'open')))
      .returning()

    if (answered === undefined) return yield* new ApplicationNotFoundError('Question not found')

    yield* recordDecisionForQuestionIn(tx, {
      question,
      answered,
      value: answer.value,
      drafted,
      answeredByUserId: answer.answeredByUserId,
      byAgent: answer.byAgent,
      byDefault: answer.byDefault,
      byAuto: answer.byAuto,
      settledBy: answer.settledBy,
      answeredByAgent: answer.answeredByAgent,
      pmAgent,
      now
    })

    const tasteOverturn =
      question.overturnsJson === null
        ? undefined
        : yield* recordOverturnDecisionIn(tx, {
            question,
            value: answer.value,
            drafted,
            answeredByUserId: answer.answeredByUserId,
            now
          })

    if (question.askerWriting) yield* announceQuestionWritingIn(tx, answered, 'ended')
    yield* recordRunDisplays(tx, [question.runId], now)

    if (stopsClockOf !== null) yield* startBudgetClock(tx, stopsClockOf, now, { answered: true })
    yield* resolveRun(question.runId, ['question_waiting'], question.waitId)
    yield* askForRatingIn(tx, answered)

    if (refusedDeploy !== undefined) yield* refuseWaitingDeploy(tx, refusedDeploy, now)

    // An agent's Question is read back by its agent, not resumed; `openQuestion`'s Loop reads its Event.
    if (question.settlesAsEvent) {
      const [asker] = yield* tx.select().from(runs).where(eq(runs.id, question.runId)).limit(1)

      if (asker !== undefined)
        yield* questionSettledIn(
          tx,
          asker,
          { id: question.id, name: question.stepKey, at: now, missionId: question.pmMissionId },
          {
            status: takenUnanswered(answer) ? 'defaulted' : 'answered',
            answer: answer.value,
            ...(drafted === undefined ? undefined : { drafted }),
            by: takenBy(answer),
            ...(feedbackId === undefined ? undefined : { feedbackId })
          }
        )
    } else if (resumes) yield* offerResume(tx, question.runId, now)

    return { question: questionFromRow(answered), tasteOverturn }
  })

const settleLockedIn = (
  tx: Transaction,
  locked: LockedToSettle,
  answer: Answer,
  feedbackFiler?: ConfirmedFeedbackFilerValue
) => Effect.map(settleLockedWithOverturnIn(tx, locked, answer, feedbackFiler), outcome => outcome.question)
