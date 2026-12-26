import { changeRequestReference, createId, type Question } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { agents, changeRequestReviews, changeRequests, members, organizations, questions, runs } from '@kitman/db'
import { Notifications } from '@kitman/tasks/application'
import { TaskId } from '@kitman/tasks/domain'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import {
  approvalDecision,
  approvalReview,
  approveOption,
  requestChangesOption,
  requestedChanges
} from './approval-decision'
import { checksAtHeadIn } from './change-request-checks'
import * as ChangeRequestTasks from './change-request-tasks'
import { changeRequestReadyIn } from './change-request-ready'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { storeEventIn } from './event.service'
import { kitmanApprovalIngress } from './kitman-approval'
import { pmQuestionRecipientIn, runHiddenFromIn } from './pm-questions'
import { intakeIn } from './program-events'
import type { Transaction } from './program-journal'
import { decisionColumns } from './program-run/decision-questions'
import { lockRuns, recordRunDisplays } from './run-display-record'
import { runQuestionAskedIn } from './run-events'
import { workspaceDecisionLimits } from './workspace-preferences'

type RunRow = typeof runs.$inferSelect

type ChangeRequestRow = typeof changeRequests.$inferSelect

type QuestionRow = typeof questions.$inferSelect

const fullCommitSha = /^[a-f0-9]{40,64}$/

/** The review a Question's answer records, one per Question, so a retried answer records it once. */
const questionReviewId = (questionId: string) => `question:${questionId}`

/** Whether the person opened the ChangeRequest, themselves or through their own delegated tool, which the approval path refuses. */
const openedByIn = (
  tx: Pick<Transaction, 'select'>,
  personId: string,
  changeRequest: Pick<ChangeRequestRow, 'createdByActorType' | 'createdByActorId'>
) =>
  Effect.gen(function* () {
    if (changeRequest.createdByActorId === personId) return true

    if (changeRequest.createdByActorType !== 'delegated_agent') return false

    const [ownTool] = yield* tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, changeRequest.createdByActorId), eq(agents.userId, personId)))
      .limit(1)

    return ownTool !== undefined
  })

/** Why the person may not approve the ChangeRequest for the Run; undefined when they may. */
const approvalRefusalIn = (tx: Transaction, run: RunRow, changeRequest: ChangeRequestRow, personId: string) =>
  Effect.gen(function* () {
    if (yield* openedByIn(tx, personId, changeRequest)) return 'You cannot approve a ChangeRequest you opened'

    const hidden = yield* runHiddenFromIn(tx, run, personId)

    return hidden === undefined ? undefined : `You cannot approve it for Run ${run.id}: ${hidden}`
  })

/**
 * Opens a human-only Question on a Run the PM started, in place of a bare `review_ready`, asking the first of the PM's
 * recipients who may approve the ChangeRequest its wait names; undefined when Kitman does not know that ChangeRequest.
 */
export const openApprovalQuestionIn = (
  tx: Transaction,
  run: RunRow,
  wait: { readonly deferredName: string; readonly changeRequestId: string; readonly head?: string }
) =>
  Effect.gen(function* () {
    const [changeRequest] = yield* tx
      .select()
      .from(changeRequests)
      .where(and(eq(changeRequests.id, wait.changeRequestId), eq(changeRequests.workspaceId, run.workspaceId)))
      .limit(1)

    if (changeRequest === undefined) return undefined

    const addressee = yield* pmQuestionRecipientIn(tx, run, {
      eligible: person =>
        Effect.map(approvalRefusalIn(tx, run, changeRequest, person), refusal => refusal === undefined)
    })

    const deferredName = `approval/${wait.deferredName}`
    const now = yield* currentDate
    const head = (wait.head ?? changeRequest.providerMetadataJson.headCommitSha)?.toLowerCase()
    const at = head === undefined ? '' : ` at ${head.slice(0, 8)}`

    const [workspace] = yield* tx
      .select({ metadata: organizations.metadata })
      .from(organizations)
      .where(eq(organizations.id, run.workspaceId))
      .limit(1)

    const decision = approvalDecision(
      {
        changeRequestId: changeRequest.id,
        reference: changeRequestReference({ provider: changeRequest.provider, number: changeRequest.externalId }),
        ...(head === undefined ? undefined : { head }),
        checks: head === undefined ? [] : yield* checksAtHeadIn(tx, run, changeRequest, head)
      },
      workspaceDecisionLimits(workspace?.metadata)
    )

    const opened = yield* tx
      .insert(questions)
      .values({
        id: createId(),
        workspaceId: run.workspaceId,
        teamId: run.teamId,
        runId: run.id,
        stepKey: wait.deferredName,
        waitId: `${run.id}:${deferredName}`,
        prompt: `Approve ${changeRequest.title}${at}?`,
        deferredName,
        ...decisionColumns(decision),
        answerSchemaJson: requestedChanges,
        humanOnly: true,
        approvesChangeRequestId: changeRequest.id,
        approvesHeadCommitSha: head ?? null,
        responderPolicyJson: {
          eligibleMemberIds: addressee === undefined ? [] : [addressee],
          allowWorkspaceAdmins: true
        }
      })
      .onConflictDoNothing()
      .returning()

    const [question] = opened
    yield* recordRunDisplays(tx, [run.id], now)

    if (question !== undefined)
      yield* runQuestionAskedIn(tx, run, { id: question.id, name: question.stepKey, humanOnly: true, at: now })

    return {
      waitId: `${run.id}:${deferredName}`,
      stepKey: wait.deferredName,
      changeRequestId: changeRequest.id,
      ...(addressee === undefined ? undefined : { addressee })
    }
  })

export const isWorkspaceAdminIn = (tx: Transaction, workspaceId: string, personId: string) =>
  Effect.map(
    tx
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.organizationId, workspaceId), eq(members.userId, personId)))
      .limit(1),
    ([membership]) => membership?.role === 'owner' || membership?.role === 'admin'
  )

/**
 * Records the review a person's answer to an approval Question makes, as approving or requesting changes on the
 * ChangeRequest's page does, after the checks that path makes: they may answer it, did not open it, and can see the Run.
 */
export const reviewThroughQuestionIn = (
  tx: Transaction,
  question: QuestionRow & { readonly approvesChangeRequestId: string },
  answer: { readonly value: string; readonly answeredByUserId?: string | undefined }
) =>
  Effect.gen(function* () {
    const person = answer.answeredByUserId

    if (person === undefined)
      return yield* new ApplicationError('HumanOnly', 'Only a person may approve a ChangeRequest through its Question')

    const [run] = yield* tx.select().from(runs).where(eq(runs.id, question.runId)).limit(1)

    const [changeRequest] = yield* tx
      .select()
      .from(changeRequests)
      .where(eq(changeRequests.id, question.approvesChangeRequestId))
      .limit(1)

    if (run === undefined || changeRequest === undefined)
      return yield* new ApplicationNotFoundError('ChangeRequest not found')

    const policy = question.responderPolicyJson

    const responds =
      policy.eligibleMemberIds.includes(person) ||
      (policy.allowWorkspaceAdmins && (yield* isWorkspaceAdminIn(tx, run.workspaceId, person)))

    if (!responds)
      return yield* new ApplicationError(
        'question_responder_refused',
        'Only the person this approval is addressed to, or a Workspace admin, may answer it'
      )

    const refusal = yield* approvalRefusalIn(tx, run, changeRequest, person)

    if (refusal !== undefined) return yield* new ApplicationError('approval_refused', refusal)

    const review = approvalReview(answer.value)

    if (review === undefined)
      return yield* new ApplicationError(
        'answer_not_accepted',
        `Answer ${approveOption}, or ${requestChangesOption} with what to change`
      )

    const approves = review.outcome === 'approved'
    const head = question.approvesHeadCommitSha
    const current = changeRequest.providerMetadataJson.headCommitSha?.toLowerCase()

    if (approves && (head === null || !fullCommitSha.test(head)))
      return yield* new ApplicationError('approval_refused', 'This Question names no full head commit to approve')

    if (approves && head !== current)
      return yield* new ApplicationError(
        'approval_refused',
        `The ChangeRequest has moved past ${head?.slice(0, 8)}, the head this Question asks about; review its new head on its page`
      )

    const now = yield* currentDate

    const [recorded] = yield* tx
      .insert(changeRequestReviews)
      .values({
        id: questionReviewId(question.id),
        workspaceId: changeRequest.workspaceId,
        teamId: changeRequest.teamId,
        changeRequestId: changeRequest.id,
        reviewerActorType: 'human',
        reviewerActorId: person,
        outcome: review.outcome,
        headCommitSha: approves ? head : (current ?? null),
        summary:
          review.outcome === 'approved'
            ? 'Approved through its Question.'
            : (review.summary ?? 'Requested changes through its Question.'),
        providerActionRefsJson: [],
        createdAt: now,
        updatedAt: now
      })
      .onConflictDoNothing()
      .returning({ id: changeRequestReviews.id })

    if (recorded === undefined) return

    for (const taskId of yield* ChangeRequestTasks.tasksOf(tx, changeRequest.id))
      yield* (yield* Notifications).aboutTask({
        taskId: TaskId.make(taskId),
        kind: 'change_request_update',
        cause: `review:${recorded.id}`,
        payload: { cause: review.outcome },
        actor: { type: 'human', id: person }
      })
  })

/**
 * Sends the `change_request.approval` Event of an approval a person gave through its Question, as the page's approval
 * does, so the Run waiting on it resumes. Kitman stores the Event once per review, so sending it again is harmless.
 */
export const announceQuestionApprovalIn = (tx: Transaction, question: Question) =>
  Effect.gen(function* () {
    const person = question.answer?.answeredByUserId

    if (question.changeRequestId === undefined || question.answer?.value !== approveOption || person === undefined)
      return

    const reviewId = questionReviewId(question.id)

    const [review] = yield* tx
      .select({ head: changeRequestReviews.headCommitSha, teamId: changeRequestReviews.teamId })
      .from(changeRequestReviews)
      .where(and(eq(changeRequestReviews.id, reviewId), eq(changeRequestReviews.outcome, 'approved')))
      .limit(1)

    if (review?.head == null) return

    const ingress = kitmanApprovalIngress({
      workspaceId: question.workspaceId,
      ...(review.teamId === null ? undefined : { teamId: review.teamId }),
      changeRequestId: question.changeRequestId,
      reviewId,
      head: review.head,
      actor: { actorType: 'human', actorId: person },
      now: yield* currentDate
    })

    const event = yield* storeEventIn(tx, ingress.event)
    yield* intakeIn(tx, event)

    const ready = yield* changeRequestReadyIn(tx, event)

    if (ready !== undefined) yield* intakeIn(tx, yield* storeEventIn(tx, ready))
  })

/**
 * Settles the open approval Questions of a ChangeRequest that someone approved or requested changes on elsewhere, on
 * its page or its forge, as answered elsewhere; the Runs those Questions held hear nothing from it.
 */
export const settleApprovalQuestionsIn = (
  tx: Transaction,
  settled: {
    readonly changeRequestId: string
    readonly outcome: 'approved' | 'changes_requested'
    readonly byUserId?: string
    /** What made it, unique to it, such as the review's id. */
    readonly cause: string
  }
) =>
  Effect.gen(function* () {
    const now = yield* currentDate
    const settles = and(eq(questions.approvesChangeRequestId, settled.changeRequestId), eq(questions.status, 'open'))
    const asking = yield* tx.select({ runId: questions.runId }).from(questions).where(settles)

    if (asking.length === 0) return

    yield* lockRuns(
      tx,
      asking.map(({ runId }) => runId)
    )

    const answered = yield* tx
      .update(questions)
      .set({
        status: 'answered',
        resolutionOutcome: 'answered_elsewhere',
        answerJson: {
          value: settled.outcome === 'approved' ? approveOption : requestChangesOption,
          ...(settled.byUserId === undefined ? undefined : { answeredByUserId: settled.byUserId }),
          answeredAt: now.toISOString(),
          idempotencyKey: `elsewhere:${settled.cause}`
        },
        resolvedAt: now,
        updatedAt: now
      })
      .where(settles)
      .returning({ runId: questions.runId, waitId: questions.waitId })

    yield* recordRunDisplays(tx, [...new Set(answered.map(({ runId }) => runId))], now)

    for (const { runId, waitId } of answered)
      yield* (yield* Notifications).resolve({
        subject: { kind: 'run', id: runId },
        kinds: ['question_waiting'],
        cause: waitId
      })
  })
