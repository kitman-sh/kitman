import { canonicalJson, createId } from '@kitman/core'
import { AgentBugPayload, feedbackPayloadText, FeedbackRefused } from '@kitman/core/kitman-feedback'
import { currentDate } from '@kitman/core/time'
import { feedbackDrafts, questions, runs } from '@kitman/db'
import {
  missionReadByEveryReaderOfRun,
  teamReadByEveryReaderOfRun,
  visionReadByEveryReaderOfRun
} from '@kitman/db/team-reader'
import { and, eq, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { ApplicationError, ApplicationNotFoundError, refuseClosed } from './errors'
import { notify } from './notifications'
import { runHiddenFromIn } from './pm-questions'
import type { Transaction } from './program-journal'
import { runQuestionAskedIn } from './run-events'
import type { ConfirmedFeedbackFilerValue } from './confirmed-feedback-filer'

type RunRow = typeof runs.$inferSelect

type QuestionRow = typeof questions.$inferSelect

export const sendOption = 'Send'

export const dontSendOption = "Don't send"

export const feedbackConfirmKind = 'feedback_confirm'

/** One submission per draft, so a retried filing finds the first. */
const submissionOf = (draftId: string) => `feedback-confirm:${draftId}`

const isBugPayload = Schema.is(AgentBugPayload)

const isFeedbackRefused = Schema.is(FeedbackRefused)

const refused = (reason: string) => new ApplicationError('feedback_confirm_refused', reason)

/** The Runs a prepared bug's evidence names. */
const evidenceRunIds = (payload: AgentBugPayload) => [
  ...new Set(payload.evidence.failures.map(failure => failure.runId))
]

const settledStatuses: readonly string[] = ['completed', 'failed', 'canceled', 'expired']

/** Why a reader of the preparing Run might not read evidence Run `evidence`; undefined when every reader may. */
const evidenceHiddenFromReadersOfIn = (tx: Transaction, preparing: RunRow, evidence: RunRow) =>
  Effect.gen(function* () {
    if (evidence.workspaceId !== preparing.workspaceId) return 'it is not in this Workspace'

    const checks: [SQL, string][] = [
      [teamReadByEveryReaderOfRun(sql`${evidence.teamId}::text`, preparing.id), 'its Team is private']
    ]

    // A Run with no Task is as private as its Run Context's Mission and Vision.
    if (evidence.taskId === null) {
      const mission = evidence.contextJson?.mission?.id
      const vision = evidence.contextJson?.vision?.id

      if (mission !== undefined)
        checks.push([missionReadByEveryReaderOfRun(mission, preparing.id), 'its Mission is private'])

      if (vision !== undefined)
        checks.push([visionReadByEveryReaderOfRun(vision, preparing.id), 'its Vision is private'])
    }

    for (const [check, why] of checks) {
      const { rows } = yield* tx.execute<{ seen: boolean }>(sql`SELECT ${check} AS seen`)

      if (rows[0]?.seen !== true) return why
    }

    return undefined
  })

/** What a PM's confirm Question advises, about its Mission. */
export type PmConfirmAdvice = {
  readonly missionId: string
  readonly recommendation: typeof sendOption | typeof dontSendOption
  readonly reason: string
}

/** Every reader of the preparing Run sees the payload, so each evidence Run must be one they all may read. */
export const openFeedbackConfirmQuestionIn = (
  tx: Transaction,
  runId: string,
  draft: { readonly id: string; readonly payload: AgentBugPayload },
  to: string,
  pm?: PmConfirmAdvice
) =>
  Effect.gen(function* () {
    // Locked as settling the Run locks it, so no Question opens on a Run that has canceled its open ones.
    const [run] = yield* tx.select().from(runs).where(eq(runs.id, runId)).for('no key update').limit(1)

    if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')

    yield* refuseClosed(run)

    if (settledStatuses.includes(run.status))
      return yield* new ApplicationError('run_settled', `Run ${run.id} has ${run.status}, so it asks nobody`)

    for (const runId of evidenceRunIds(draft.payload)) {
      const [evidenceRun] = yield* tx.select().from(runs).where(eq(runs.id, runId)).limit(1)

      const hidden =
        evidenceRun === undefined ? 'it does not exist' : yield* evidenceHiddenFromReadersOfIn(tx, run, evidenceRun)

      if (hidden !== undefined)
        return yield* new ApplicationError(
          'feedback_evidence_private',
          `Evidence Run ${runId} cannot be shown on Run ${run.id}, which others may read: ${hidden}`
        )
    }

    const hidden = yield* runHiddenFromIn(tx, run, to)

    if (hidden !== undefined)
      return yield* new ApplicationError(
        'question_addressee_refused',
        `The Question cannot be addressed to ${to}, who cannot see Run ${run.id}: ${hidden}`
      )

    const deferredName = `${feedbackConfirmKind}/${draft.id}`
    const waitId = `${run.id}:${deferredName}`
    const now = yield* currentDate

    const opened = yield* tx
      .insert(questions)
      .values({
        id: createId(),
        workspaceId: run.workspaceId,
        teamId: run.teamId,
        runId: run.id,
        stepKey: feedbackConfirmKind,
        waitId,
        prompt: `Send this Kitman bug as your own Feedback? It carries exactly:\n\n${feedbackPayloadText(draft.payload)}`,
        deferredName,
        options: [sendOption, dontSendOption],
        optionDescriptionsJson: {
          [sendOption]: 'Kitman sends exactly this payload once, as your Feedback',
          [dontSendOption]: 'Nothing is sent; the prepared bug stays, marked declined'
        },
        humanOnly: true,
        settlesAsEvent: true,
        confirmsFeedbackDraftId: draft.id,
        confirmsFeedbackPayload: draft.payload,
        responderPolicyJson: { eligibleMemberIds: [to], allowWorkspaceAdmins: false },
        ...(pm === undefined
          ? undefined
          : {
              recommended: pm.recommendation,
              recommendationReason: pm.reason,
              pmKind: 'irreversible' as const,
              pmRecommendation: pm.recommendation,
              pmReason: pm.reason,
              askedByRunId: run.id,
              pmMissionId: pm.missionId
            })
      })
      .onConflictDoNothing()
      .returning()

    const [question] =
      opened.length > 0 ? opened : yield* tx.select().from(questions).where(eq(questions.waitId, waitId)).limit(1)

    if (question === undefined) return yield* new ApplicationNotFoundError('Question not found')

    const asksTheSame =
      question.confirmsFeedbackDraftId === draft.id &&
      question.responderPolicyJson.eligibleMemberIds.length === 1 &&
      question.responderPolicyJson.eligibleMemberIds[0] === to

    if (!asksTheSame)
      return yield* new ApplicationError(
        'feedback_confirm_pending',
        'Another Question already asks about sending this bug, so this one is not opened'
      )

    if (opened.length > 0) {
      yield* runQuestionAskedIn(tx, run, { id: question.id, name: question.stepKey, humanOnly: true, at: now })
      yield* notify(tx, { run, kind: 'question_waiting', cause: waitId, shown: question.stepKey, addressee: to })
    }

    return question
  })

/** Returns the id of the Feedback a `Send` filed, or undefined for `Don't send`. */
export const confirmThroughQuestionIn = (
  tx: Transaction,
  question: QuestionRow & { readonly confirmsFeedbackDraftId: string },
  answer: { readonly value: string; readonly answeredByUserId?: string | undefined },
  filer: ConfirmedFeedbackFilerValue | undefined
) =>
  Effect.gen(function* () {
    const person = answer.answeredByUserId

    if (person === undefined)
      return yield* new ApplicationError('HumanOnly', 'Only a person may send Kitman Feedback through its Question')

    if (!question.responderPolicyJson.eligibleMemberIds.includes(person))
      return yield* new ApplicationError(
        'question_responder_refused',
        'Only the person this Question is addressed to may answer it'
      )

    const [draft] = yield* tx
      .select()
      .from(feedbackDrafts)
      .where(
        and(
          eq(feedbackDrafts.id, question.confirmsFeedbackDraftId),
          eq(feedbackDrafts.workspaceId, question.workspaceId),
          eq(feedbackDrafts.kind, 'bug')
        )
      )
      .for('update')
      .limit(1)

    if (draft === undefined) return yield* refused('The prepared bug this Question would send no longer exists')

    if (answer.value !== sendOption) {
      yield* tx
        .update(feedbackDrafts)
        .set({ declinedAt: yield* currentDate })
        .where(eq(feedbackDrafts.id, draft.id))

      return undefined
    }

    if (draft.sentFeedbackId !== null) return draft.sentFeedbackId

    const payload = draft.payload
    const shown = question.confirmsFeedbackPayload

    const changed = refused('The prepared bug changed after this Question showed it, so it is not sent')

    const unchanged = yield* Effect.try({
      try: () => canonicalJson(payload) === canonicalJson(shown),
      catch: () => changed
    })

    if (!unchanged || !isBugPayload(payload)) return yield* changed

    for (const runId of evidenceRunIds(payload)) {
      const [evidenceRun] = yield* tx.select().from(runs).where(eq(runs.id, runId)).limit(1)

      if (evidenceRun === undefined || evidenceRun.workspaceId !== question.workspaceId)
        return yield* refused(`Evidence Run ${runId} is not in this Workspace, so the bug is not sent`)

      const hidden = yield* runHiddenFromIn(tx, evidenceRun, person)

      if (hidden !== undefined)
        return yield* refused(`You may not read evidence Run ${runId}, so the bug is not sent as yours: ${hidden}`)
    }

    if (filer?.configured !== true)
      return yield* new ApplicationError(
        'feedback_sending_off',
        'This control plane neither files nor forwards Kitman Feedback, so nothing was sent'
      )

    // The filer's writes join this transaction, so the Feedback commits with the answer or not at all.
    const filed = yield* filer
      .file({
        id: createId(),
        submissionId: submissionOf(draft.id),
        workspaceId: question.workspaceId,
        sender: { type: 'person', id: person },
        payload
      })
      .pipe(
        // Any other failure stays as it is: its text can hold SQL, and a deadlock's transaction is rerun.
        Effect.mapError(error =>
          isFeedbackRefused(error) ? refused(`The bug could not be sent: ${error.message}`) : error
        )
      )

    yield* tx.update(feedbackDrafts).set({ sentFeedbackId: filed.id }).where(eq(feedbackDrafts.id, draft.id))

    return filed.id
  })
