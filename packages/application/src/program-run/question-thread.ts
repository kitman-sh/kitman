import {
  createId,
  draftLimitRefusal,
  keepsHarnessSession,
  LiveEventTypes,
  type AskerReplyCreate,
  type AskerWritingState,
  type DecisionRef,
  type DraftedAnswer,
  type DraftedOption,
  type LiveEventPayload,
  type OptionDraft,
  type QuestionMessage,
  type QuestionMessageAuthor,
  type QuestionMessagePage,
  type StepQuestionReply
} from '@kitman/core'
import { redactCredentials } from '@kitman/core/redaction'
import { currentDate } from '@kitman/core/time'
import {
  liveEventFanoutChannel,
  liveEvents,
  liveEventsCommitLock,
  organizations,
  proposals,
  questionMessages,
  questions,
  runs,
  stepAttempts
} from '@kitman/db'
import { beforeCommit } from '@kitman/db/pg'
import { and, asc, count, desc, eq, gt, isNotNull, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Equal from 'effect/Equal'
import type { KitmanDbValue } from '../db'
import { ApplicationError, ApplicationNotFoundError, refuseClosed } from '../errors'
import { lockEventWaits } from '../event-waits'
import type { Transaction } from '../program-journal'
import { questionRepliedIn } from '../run-events'
import { workspaceDecisionLimits } from '../workspace-preferences'
import { acceptsDrafts, draftedAnswerOf, refuseRecordsIn } from './decision-questions'
import { type ProgramLease, requireRunLease, type StoreContext } from './shared'

type QuestionRow = typeof questions.$inferSelect

type MessageRow = typeof questionMessages.$inferSelect

export interface QuestionThreadStore {
  /** A person's reply on an open Question, recorded with the `question.replied` its asking Run reads. */
  readonly replyToQuestion: (reply: {
    readonly questionId: string
    readonly userId: string
    readonly words: string
    readonly idempotencyKey: string
  }) => Effect.Effect<QuestionMessage, Error>
  /** A page of a Question's conversation, oldest first, after the message `cursor` names. */
  readonly questionMessages: (
    questionId: string,
    page: { readonly cursor?: string; readonly limit?: number }
  ) => Effect.Effect<QuestionMessagePage, Error>
  /** Records whether the asker of a Question or Proposal is writing, and tells the decision's live subscribers. */
  readonly recordAskerWriting: (decision: DecisionRef, state: AskerWritingState) => Effect.Effect<void, Error>
  /** Records an asker reply from a leased program Run on one of its own Questions. */
  readonly askerReply: (
    lease: ProgramLease,
    input: { readonly step: string; readonly questionId: string; readonly reply: AskerReplyCreate }
  ) => Effect.Effect<QuestionMessage, Error>
  /** Records `decision.asker_writing` from a leased program Run on one of its own Questions or Proposals. */
  readonly recordRunAskerWriting: (
    lease: ProgramLease,
    decision: DecisionRef,
    state: AskerWritingState
  ) => Effect.Effect<void, Error>
}

const defaultPageSize = 50

/** The most characters of a conversation the PM's grounds carry; its latest messages are kept. */
const groundsConversationChars = 40_000

const groundsConversationMessages = 100

const authorOf = (row: MessageRow): QuestionMessageAuthor =>
  row.runId === null || row.stepKey === null
    ? { kind: 'person', userId: row.userId ?? '' }
    : { kind: 'asker', runId: row.runId, stepKey: row.stepKey }

const messageFromRow = (row: MessageRow): QuestionMessage => ({
  id: row.id,
  questionId: row.questionId,
  author: authorOf(row),
  words: redactCredentials(row.words),
  ...(row.draftedOptionId === null ? undefined : { draftedOptionId: row.draftedOptionId }),
  createdAt: row.createdAt.toISOString()
})

const authorColumns = (author: QuestionMessageAuthor) =>
  author.kind === 'person' ? { userId: author.userId } : { runId: author.runId, stepKey: author.stepKey }

/** Tells the subscribers of a decision's own live scope; no other scope delivers it. */
const announceIn = (
  tx: Transaction,
  decision: DecisionRef,
  owner: { readonly workspaceId: string; readonly teamId: string | null },
  event: { readonly type: string; readonly data: LiveEventPayload }
) =>
  beforeCommit(
    Effect.gen(function* () {
      yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${liveEventsCommitLock}, 0))`)

      const announced = tx
        .insert(liveEvents)
        .values({
          id: createId(),
          workspaceId: owner.workspaceId,
          ...(owner.teamId === null ? undefined : { teamId: owner.teamId }),
          decisionRef: decision.ref,
          decisionId: decision.id,
          type: event.type,
          source: 'kitman.decision',
          subject: `${decision.ref}:${decision.id}`,
          dataJson: event.data,
          invalidationKeys: [`${decision.ref}:${decision.id}`]
        })
        .returning({ id: liveEvents.id })

      yield* tx.execute(
        sql`with announced as ${announced}
            select pg_notify(${liveEventFanoutChannel}, json_build_object('eventId', announced.id, 'workspaceId', ${owner.workspaceId}::text)::text)
            from announced`
      )
    }).pipe(Effect.orDie)
  )

const payloadBase = (owner: { readonly workspaceId: string; readonly teamId: string | null }) => ({
  workspaceId: owner.workspaceId,
  ...(owner.teamId === null ? undefined : { teamId: owner.teamId })
})

/** Tells the subscribers of a decision's own live scope that a message joined its conversation. */
export const announceDecisionMessageIn = (
  tx: Transaction,
  decision: DecisionRef,
  owner: { readonly workspaceId: string; readonly teamId: string | null },
  messageId: string
) =>
  announceIn(tx, decision, owner, {
    type: LiveEventTypes.DecisionMessageCreated,
    data: {
      kind: 'decision_message',
      operation: 'message_created',
      ...payloadBase(owner),
      decision,
      messageId
    }
  })

const draftOf = (question: QuestionRow, message: MessageRow): OptionDraft | undefined => {
  const option = question.draftedOptionsJson?.find(({ id }) => id === message.draftedOptionId)

  if (option === undefined) return undefined

  const { id: _, drafted: __, action: ___, ...draft } = option

  return draft
}

/** The message an earlier send of the same reply recorded, if one did; refused when its key was used for another. */
const sentBeforeIn = (
  tx: Transaction,
  question: QuestionRow,
  reply: {
    readonly author: QuestionMessageAuthor
    readonly words: string
    readonly draft?: OptionDraft
    readonly idempotencyKey: string
  }
) =>
  Effect.gen(function* () {
    const [sent] = yield* tx
      .select()
      .from(questionMessages)
      .where(
        and(eq(questionMessages.questionId, question.id), eq(questionMessages.idempotencyKey, reply.idempotencyKey))
      )
      .limit(1)

    if (sent === undefined) return undefined

    const { userId = null, runId = null, stepKey = null } = authorColumns(reply.author)

    if (
      sent.userId !== userId ||
      sent.runId !== runId ||
      sent.stepKey !== stepKey ||
      sent.words !== reply.words ||
      !Equal.equals(draftOf(question, sent), reply.draft)
    )
      return yield* new ApplicationError('idempotency_conflict', 'Another reply already used this idempotency key')

    return messageFromRow(sent)
  })

const recordMessageIn = (
  tx: Transaction,
  question: QuestionRow,
  message: {
    readonly id: string
    readonly author: QuestionMessageAuthor
    readonly words: string
    readonly idempotencyKey: string
    readonly draftedOptionId?: string
    readonly at: Date
  }
) =>
  Effect.gen(function* () {
    const { author, at, ...columns } = message

    const [{ messages } = { messages: 0 }] = yield* tx
      .select({ messages: count() })
      .from(questionMessages)
      .where(eq(questionMessages.questionId, question.id))

    const [stored] = yield* tx
      .insert(questionMessages)
      .values({
        ...columns,
        ...authorColumns(author),
        questionId: question.id,
        sequence: messages + 1,
        createdAt: at
      })
      .returning()

    if (stored === undefined) return yield* new ApplicationNotFoundError('Question not found')

    const decision: DecisionRef = { ref: 'question', id: question.id }

    yield* announceDecisionMessageIn(tx, decision, question, stored.id)

    return messageFromRow(stored)
  })

const refuseSettled = (question: QuestionRow) =>
  question.status === 'open'
    ? Effect.void
    : Effect.fail(new ApplicationError('question_not_open', 'The Question is closed, so its conversation is too'))

/** The message stored when a reply turn ends without calling `reply_to_question`. */
export const noReplyWords = 'The agent ended its turn without giving a reply.'

/** Wakes Runners in `workspaceId` to claim newly available work (e.g. a queued reply turn). */
export const notifyWorkAvailable = (tx: Transaction, workspaceId: string) =>
  tx.execute(
    sql`SELECT pg_notify('kitman_work_signal_fanout', json_build_object('workspaceId', ${workspaceId}::text)::text)`
  )

const replyToQuestionIn = (tx: Transaction, input: Parameters<QuestionThreadStore['replyToQuestion']>[0]) =>
  Effect.gen(function* () {
    const [asked] = yield* tx
      .select({ runId: questions.runId, workspaceId: questions.workspaceId })
      .from(questions)
      .where(eq(questions.id, input.questionId))
      .limit(1)

    if (asked === undefined) return yield* new ApplicationNotFoundError('Question not found')

    // Event waits, the Run, then its Question: the order settling a Question takes them in.
    yield* lockEventWaits(tx, asked.workspaceId)
    const [run] = yield* tx.select().from(runs).where(eq(runs.id, asked.runId)).for('no key update').limit(1)
    const [question] = yield* tx.select().from(questions).where(eq(questions.id, input.questionId)).for('update')

    if (run === undefined || question === undefined) return yield* new ApplicationNotFoundError('Question not found')

    const reply = {
      author: { kind: 'person' as const, userId: input.userId },
      words: input.words,
      idempotencyKey: input.idempotencyKey
    }

    const sent = yield* sentBeforeIn(tx, question, reply)

    if (sent !== undefined) return sent
    yield* refuseClosed(run)
    yield* refuseSettled(question)

    const at = yield* currentDate
    const message = yield* recordMessageIn(tx, question, { id: createId(), ...reply, at })

    yield* questionRepliedIn(
      tx,
      run,
      { id: question.id, name: question.stepKey, at, missionId: question.pmMissionId },
      { messageId: message.id, words: message.words, userId: input.userId }
    )

    if (question.stepAttemptId !== null && question.refusedPush === null) {
      const [attempt] = yield* tx
        .select({ harness: sql<string | null>`${stepAttempts.launchJson}->>'harness'` })
        .from(stepAttempts)
        .where(eq(stepAttempts.id, question.stepAttemptId))
        .limit(1)

      if (attempt?.harness !== null && attempt?.harness !== undefined && keepsHarnessSession(attempt.harness))
        yield* notifyWorkAvailable(tx, question.workspaceId)
    }

    return message
  })

/** The next id no option of the Question holds; never JSON text, so no answer schema takes it for a structured answer. */
const draftedOptionId = (question: QuestionRow) => {
  const taken = new Set([
    ...(question.options ?? []),
    ...(question.decisionOptionsJson ?? []).map(option => option.id),
    ...(question.draftedOptionsJson ?? []).map(option => option.id)
  ])

  let place = (question.draftedOptionsJson ?? []).length + 1

  while (taken.has(`draft-${place}`)) place++

  return `draft-${place}`
}

const draftOptionIn = (
  tx: Transaction,
  run: typeof runs.$inferSelect,
  question: QuestionRow,
  draft: OptionDraft,
  fromMessageId: string
) =>
  Effect.gen(function* () {
    if (!acceptsDrafts(question))
      return yield* new ApplicationError(
        'drafts_not_accepted',
        'The Question accepts no drafted option: code asked it without declaring drafts, so it could not act on one'
      )

    const [workspace] = yield* tx
      .select({ metadata: organizations.metadata })
      .from(organizations)
      .where(eq(organizations.id, question.workspaceId))
      .limit(1)

    const drafted = question.draftedOptionsJson ?? []
    const declared = (question.decisionOptionsJson ?? question.options ?? []).length

    const refusal = draftLimitRefusal(
      draft,
      declared + drafted.length + 1,
      workspaceDecisionLimits(workspace?.metadata)
    )

    if (refusal !== undefined) return yield* new ApplicationError(refusal.rule, refusal.problem)

    const option: DraftedOption = { id: draftedOptionId(question), ...draft, drafted: { fromMessageId } }

    yield* refuseRecordsIn(tx, run, { options: [option] })
    yield* tx
      .update(questions)
      .set({ draftedOptionsJson: [...drafted, option], updatedAt: yield* currentDate })
      .where(eq(questions.id, question.id))

    return option.id
  })

export const askerReplyIn = (
  tx: Transaction,
  step: { readonly runId: string; readonly stepKey: string },
  questionId: string,
  { words, draft, idempotencyKey }: AskerReplyCreate
) =>
  Effect.gen(function* () {
    const [run] = yield* tx.select().from(runs).where(eq(runs.id, step.runId)).for('no key update').limit(1)

    const [question] = yield* tx
      .select()
      .from(questions)
      .where(and(eq(questions.id, questionId), eq(questions.runId, step.runId)))
      .for('update')
      .limit(1)

    if (run === undefined || question === undefined) return yield* new ApplicationNotFoundError('Question not found')

    const reply = { author: { kind: 'asker' as const, ...step }, words, idempotencyKey }
    const sent = yield* sentBeforeIn(tx, question, { ...reply, ...(draft === undefined ? undefined : { draft }) })

    if (sent !== undefined) return sent
    yield* refuseClosed(run)
    yield* refuseSettled(question)

    const id = createId()
    const optionId = draft === undefined ? undefined : yield* draftOptionIn(tx, run, question, draft, id)

    const stored = yield* recordMessageIn(tx, question, {
      id,
      ...reply,
      ...(optionId === undefined ? undefined : { draftedOptionId: optionId }),
      at: yield* currentDate
    })

    if (question.replyTurnLeaseId !== null && question.stepKey === step.stepKey)
      yield* tx
        .update(questions)
        .set({ replyTurnReplied: true, updatedAt: sql`${questions.updatedAt}` })
        .where(eq(questions.id, question.id))

    return stored
  })

const replyFromRow = (question: QuestionRow, message: MessageRow): StepQuestionReply => ({
  questionId: question.id,
  messageId: message.id,
  prompt: redactCredentials(question.prompt),
  words: redactCredentials(message.words),
  ...(acceptsDrafts(question) ? { acceptsDrafts: true } : undefined)
})

/** Emits `decision.asker_writing` for a decision without touching its `updatedAt`. */
const announceWritingIn = (
  tx: Transaction,
  decision: DecisionRef,
  owner: { readonly workspaceId: string; readonly teamId: string | null },
  state: AskerWritingState
) =>
  announceIn(tx, decision, owner, {
    type: LiveEventTypes.DecisionAskerWriting,
    data: { kind: 'decision_asker_writing', operation: 'changed', ...payloadBase(owner), decision, state }
  })

/** Emits `decision.asker_writing` for a Question without touching its `updatedAt`. */
export const announceQuestionWritingIn = (
  tx: Transaction,
  owner: { readonly id: string; readonly workspaceId: string; readonly teamId: string | null },
  state: AskerWritingState
) => announceWritingIn(tx, { ref: 'question', id: owner.id }, owner, state)

/**
 * Starts a reply turn for the oldest unhandled person reply on an open agent-asked Question of `attempt`, locking the
 * Question row and emitting `decision.asker_writing` (`started`) once per turn lease. Must be called after `attempt`
 * and its Work Unit are locked (`step_attempts` -> `questions` lock order).
 */
export const startReplyTurnIn = (
  tx: Transaction,
  attempt: {
    readonly id: string
    readonly startedAt: Date | null
    readonly launchJson: { readonly harness?: string } | null
  },
  leaseId: string
): Effect.Effect<StepQuestionReply | undefined, Error> =>
  Effect.gen(function* () {
    const harness = attempt.launchJson?.harness

    if (attempt.startedAt === null || harness === undefined || !keepsHarnessSession(harness)) return undefined

    const [question] = yield* tx
      .select()
      .from(questions)
      .where(
        and(
          eq(questions.stepAttemptId, attempt.id),
          eq(questions.status, 'open'),
          sql`${questions.refusedPush} IS NULL`,
          sql`EXISTS (
            SELECT 1 FROM ${questionMessages}
            WHERE ${questionMessages.questionId} = ${questions.id}
              AND ${questionMessages.userId} IS NOT NULL
              AND ${questionMessages.sequence} > ${questions.replyHandledSequence}
          )`
        )
      )
      .orderBy(asc(questions.createdAt), asc(questions.id))
      .for('update')
      .limit(1)

    if (question === undefined) return undefined

    const [message] = yield* tx
      .select()
      .from(questionMessages)
      .where(
        and(
          eq(questionMessages.questionId, question.id),
          sql`${questionMessages.userId} IS NOT NULL`,
          gt(questionMessages.sequence, question.replyHandledSequence)
        )
      )
      .orderBy(asc(questionMessages.sequence))
      .limit(1)

    if (message === undefined) return undefined

    // Reclaiming the same held lease returns the same turn without emitting a duplicate `started`.
    if (question.replyTurnLeaseId === leaseId) return replyFromRow(question, message)

    yield* tx
      .update(questions)
      .set({
        replyTurnLeaseId: leaseId,
        replyTurnSequence: message.sequence,
        replyTurnReplied: false,
        askerWriting: true,
        updatedAt: sql`${questions.updatedAt}`
      })
      .where(eq(questions.id, question.id))

    yield* announceQuestionWritingIn(tx, question, 'started')

    return replyFromRow(question, message)
  })

/**
 * Ends the active reply turn owned by `leaseId` (if any): records a fallback asker reply when the turn ended without
 * `reply_to_question` and the Question is still open, advances `replyHandledSequence`, emits `decision.asker_writing`
 * (`ended`), and wakes Runners if another reply is queued or the Question closed during the turn.
 */
export const endReplyTurnIn = (
  tx: Transaction,
  attempt: { readonly id: string; readonly runId: string; readonly stepKey: string; readonly workspaceId: string },
  leaseId: string,
  now: Date,
  options?: { readonly recordMissingReply?: boolean }
) =>
  Effect.gen(function* () {
    const [question] = yield* tx
      .select()
      .from(questions)
      .where(and(eq(questions.stepAttemptId, attempt.id), eq(questions.replyTurnLeaseId, leaseId)))
      .for('update')
      .limit(1)

    if (question === undefined) return false

    if (options?.recordMissingReply !== false && !question.replyTurnReplied && question.status === 'open')
      yield* recordMessageIn(tx, question, {
        id: createId(),
        author: { kind: 'asker', runId: attempt.runId, stepKey: attempt.stepKey },
        words: noReplyWords,
        idempotencyKey: `no-reply:${question.id}:${leaseId}`,
        at: now
      })

    const nextHandled =
      question.replyTurnSequence === null
        ? question.replyHandledSequence
        : Math.max(question.replyHandledSequence, question.replyTurnSequence)

    yield* tx
      .update(questions)
      .set({
        replyHandledSequence: nextHandled,
        replyTurnLeaseId: null,
        replyTurnSequence: null,
        replyTurnReplied: false,
        askerWriting: false,
        updatedAt: sql`${questions.updatedAt}`
      })
      .where(eq(questions.id, question.id))

    yield* announceQuestionWritingIn(tx, question, 'ended')

    if (question.status !== 'open') yield* notifyWorkAvailable(tx, attempt.workspaceId)
    else {
      const [more] = yield* tx
        .select({ id: questionMessages.id })
        .from(questionMessages)
        .where(
          and(
            eq(questionMessages.questionId, question.id),
            sql`${questionMessages.userId} IS NOT NULL`,
            gt(questionMessages.sequence, nextHandled)
          )
        )
        .limit(1)

      if (more !== undefined) yield* notifyWorkAvailable(tx, attempt.workspaceId)
    }

    return true
  })

export type ConversationForPm = readonly {
  readonly by: 'person' | 'asker'
  readonly words: string
  /** The option the message drafted, answered by its id. */
  readonly drafted?: DraftedAnswer
}[]

/** The latest of a Question's conversation, oldest first, for the PM that decides it. */
export const conversationForPm = (
  db: Pick<Transaction, 'select'>,
  question: Pick<QuestionRow, 'id' | 'draftedOptionsJson'>
) =>
  Effect.gen(function* () {
    const latest = yield* db
      .select()
      .from(questionMessages)
      .where(eq(questionMessages.questionId, question.id))
      .orderBy(desc(questionMessages.sequence))
      .limit(groundsConversationMessages)

    const kept: ConversationForPm[number][] = []
    let room = groundsConversationChars

    for (const row of latest) {
      const { author, words } = messageFromRow(row)
      const drafted = row.draftedOptionId === null ? undefined : draftedAnswerOf(question, row.draftedOptionId)
      room -= words.length + (drafted === undefined ? 0 : drafted.label.length + drafted.consequence.length)

      if (room < 0) break
      kept.push({
        by: author.kind,
        words,
        ...(drafted === undefined ? undefined : { drafted })
      })
    }

    return kept.toReversed()
  })

const recordAskerWritingIn = (tx: Transaction, decision: DecisionRef, state: AskerWritingState) =>
  Effect.gen(function* () {
    const table = decision.ref === 'question' ? questions : proposals

    const [owner] = yield* tx
      .update(table)
      // Writing changes nothing of the decision itself, so its last change stays as it was.
      .set({ askerWriting: state === 'started', updatedAt: sql`${table.updatedAt}` })
      .where(eq(table.id, decision.id))
      .returning({ workspaceId: table.workspaceId, teamId: table.teamId })

    if (owner === undefined)
      return yield* new ApplicationNotFoundError(`${decision.ref === 'question' ? 'Question' : 'Proposal'} not found`)

    yield* announceWritingIn(tx, decision, owner, state)
  })

const pageCursor = /^[1-9]\d{0,8}$/

const messagesOf = (
  db: KitmanDbValue,
  questionId: string,
  { cursor, limit = defaultPageSize }: Parameters<QuestionThreadStore['questionMessages']>[1]
) =>
  Effect.gen(function* () {
    if (cursor !== undefined && !pageCursor.test(cursor))
      return yield* new ApplicationError('validation_failed', 'The cursor is not one a page of messages returned')

    const rows = yield* db
      .select()
      .from(questionMessages)
      .where(
        and(
          eq(questionMessages.questionId, questionId),
          cursor === undefined ? undefined : gt(questionMessages.sequence, Number(cursor))
        )
      )
      .orderBy(asc(questionMessages.sequence))
      .limit(limit + 1)

    const page = rows.slice(0, limit)
    const last = rows.length > limit ? page.at(-1) : undefined

    return {
      items: page.map(messageFromRow),
      ...(last === undefined ? undefined : { nextCursor: String(last.sequence) })
    }
  })

export const questionThreadStore = ({ db, noticed }: StoreContext): QuestionThreadStore => ({
  replyToQuestion: reply => db.transaction(tx => replyToQuestionIn(tx, reply)).pipe(noticed),
  questionMessages: (questionId, page) => messagesOf(db, questionId, page),
  recordAskerWriting: (decision, state) => db.transaction(tx => recordAskerWritingIn(tx, decision, state)),
  askerReply: (lease, { step, questionId, reply }) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const { run } = yield* requireRunLease(tx, lease)

          return yield* askerReplyIn(tx, { runId: run.id, stepKey: step }, questionId, reply)
        })
      )
      .pipe(noticed),
  recordRunAskerWriting: (lease, decision, state) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireRunLease(tx, lease)

        if (decision.ref === 'proposal') {
          const [existing] = yield* tx
            .select({
              id: proposals.id,
              workspaceId: proposals.workspaceId,
              teamId: proposals.teamId,
              status: proposals.status
            })
            .from(proposals)
            .where(
              and(
                eq(proposals.id, decision.id),
                eq(proposals.workspaceId, run.workspaceId),
                eq(proposals.proposedByActorId, `run:${run.id}`),
                isNotNull(proposals.pmVisionId)
              )
            )
            .for('update')
            .limit(1)

          if (existing === undefined) return yield* new ApplicationNotFoundError('Proposal not found')

          // A late or retried `started` after the Proposal was decided must never leave it stuck writing.
          if (state === 'started' && existing.status !== 'proposed' && existing.status !== 'in_review') return

          yield* tx
            .update(proposals)
            .set({ askerWriting: state === 'started', updatedAt: sql`${proposals.updatedAt}` })
            .where(eq(proposals.id, existing.id))

          yield* announceWritingIn(tx, decision, existing, state)

          return
        }

        const [existing] = yield* tx
          .select({
            id: questions.id,
            workspaceId: questions.workspaceId,
            teamId: questions.teamId,
            status: questions.status
          })
          .from(questions)
          .where(and(eq(questions.id, decision.id), eq(questions.runId, run.id)))
          .for('update')
          .limit(1)

        if (existing === undefined) return yield* new ApplicationNotFoundError('Question not found')

        // A late or retried `started` after the Question settled or closed must never leave it stuck writing.
        if (state === 'started' && existing.status !== 'open') return

        yield* tx
          .update(questions)
          .set({ askerWriting: state === 'started', updatedAt: sql`${questions.updatedAt}` })
          .where(eq(questions.id, existing.id))

        yield* announceQuestionWritingIn(tx, existing, state)
      })
    )
})
