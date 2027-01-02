import {
  createId,
  decisionRecordedEvent,
  MaxMemoryContentLength,
  type DecisionChoice,
  type Question,
  type RecordedWriteBack
} from '@kitman/core'
import { redactCredentials } from '@kitman/core/redaction'
import { currentDate } from '@kitman/core/time'
import { decisions, missions, questions, runs, visions } from '@kitman/db'
import type { Notifications } from '@kitman/tasks/application'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { KitmanDbValue } from '../db'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { storeEventIn } from '../event.service'
import { intakeIn } from '../program-events'
import type { Transaction } from '../program-journal'
import { runEvent } from '../run-events'
import { questionFromRow } from '../run.service'
import type { TasteMemoryProposerValue } from '../taste-memory-proposer'
import { appendWriteBacksIn, type TasteMemoryDraft } from './decision-write-back'
import { drivingPmIn, runningRun } from './driving-pm'
import { choiceOf, hasOwningPmIn } from './question-decisions'
import { conversationForPm } from './question-thread'
import type { StoreContext } from './shared'

type DecisionRow = typeof decisions.$inferSelect

type QuestionRow = typeof questions.$inferSelect

type RunRow = typeof runs.$inferSelect

const clip = (text: string, max: number) => (text.length <= max ? text : text.slice(0, max))

const TaggedError = Schema.Struct({ _tag: Schema.String })

const errorCodeOf = (error: Error) => {
  if (error instanceof ApplicationError) return error.code

  const tagged = Schema.decodeUnknownOption(TaggedError)(error)

  return Option.isSome(tagged) ? tagged.value._tag : 'taste_memory_proposal_failed'
}

const errorMessageOf = (error: Error) => redactCredentials(error.message).slice(0, 500)

export type OverturnDecisionInput = {
  readonly decisionId: string
  readonly userId: string
  readonly isWorkspaceAdmin: boolean
  /** Checked by the API route when the original Question belongs to a Task. */
  readonly taskCanAnswer?: boolean | undefined
}

export type TasteOverturnToPropose = {
  readonly decisionId: string
  readonly workspaceId: string
  readonly scopeType: 'mission' | 'vision'
  readonly scopeId: string
  readonly runId: string
  readonly questionId: string
  readonly answeredByUserId: string
  readonly choice: DecisionChoice
}

export interface DecisionOverturnsStore {
  /**
   * Reopens a PM-chosen Decision in the owning PM's Run as a human-only overturn Question addressed to `userId`.
   * Refused unless `chosenBy` is `pm`, the Decision is `active`, `userId` could have answered the original Question,
   * and no overturn Question is already open for it.
   */
  readonly overturnDecision: (input: OverturnDecisionInput) => Effect.Effect<Question, Error>
}

const owningPmRunIn = (tx: Transaction, decision: DecisionRow): Effect.Effect<RunRow | undefined, Error> =>
  Effect.gen(function* () {
    const pmChosenRunId =
      decision.chosenByJson !== null && 'pm' in decision.chosenByJson ? decision.chosenByJson.pm.runId : undefined

    if (decision.scopeType === 'mission') {
      const driving = yield* drivingPmIn(tx, decision.scopeId, { lock: false })

      if (driving !== undefined) {
        const [child] = yield* tx.select().from(runs).where(eq(runs.id, driving.childRunId)).limit(1)

        if (runningRun(child)) return child
      }

      const [mission] = yield* tx
        .select({ pmRunId: missions.pmRunId })
        .from(missions)
        .where(eq(missions.id, decision.scopeId))
        .limit(1)

      if (mission?.pmRunId != null) {
        const [pm] = yield* tx.select().from(runs).where(eq(runs.id, mission.pmRunId)).limit(1)

        if (runningRun(pm)) return pm
      }
    } else if (decision.scopeType === 'vision') {
      const [vision] = yield* tx
        .select({ pmRunId: visions.pmRunId })
        .from(visions)
        .where(eq(visions.id, decision.scopeId))
        .limit(1)

      if (vision?.pmRunId != null) {
        const [pm] = yield* tx.select().from(runs).where(eq(runs.id, vision.pmRunId)).limit(1)

        if (runningRun(pm)) return pm
      }
    }

    if (pmChosenRunId === undefined) return undefined

    const [fallback] = yield* tx.select().from(runs).where(eq(runs.id, pmChosenRunId)).limit(1)

    return fallback
  })

const overturnQuestionValues = (
  decision: DecisionRow,
  original: QuestionRow,
  pmRun: RunRow,
  userId: string
): typeof questions.$inferInsert => {
  const id = createId()
  const stepKey = `overturn:${decision.id}`
  const pmOptionId = decision.choiceJson?.optionId ?? original.answerJson?.value ?? undefined

  const base: typeof questions.$inferInsert = {
    id,
    workspaceId: decision.workspaceId,
    teamId: original.teamId ?? pmRun.teamId,
    taskId: original.taskId,
    runId: pmRun.id,
    stepKey,
    waitId: `${stepKey}:${id}`,
    deferredName: null,
    stepAttemptId: null,
    settlesAsEvent: false,
    prompt: original.prompt,
    humanOnly: true,
    pmTurn: null,
    pmTurnLevel: null,
    pmTurnRunId: null,
    responderPolicyJson: {
      eligibleMemberIds: [userId],
      allowWorkspaceAdmins: false
    },
    overturnsJson: {
      decisionId: decision.id,
      ...(pmOptionId === undefined ? undefined : { optionId: pmOptionId })
    },
    ...(original.answerSchemaJson === null ? undefined : { answerSchemaJson: original.answerSchemaJson }),
    ...(original.draftedOptionsJson === null ? undefined : { draftedOptionsJson: original.draftedOptionsJson }),
    ...(original.pmMissionId === null ? undefined : { pmMissionId: original.pmMissionId }),
    ...(original.pmTargetDate === null ? undefined : { pmTargetDate: original.pmTargetDate })
  }

  if (original.contract === 'decision' && original.decisionRecommendationJson !== null) {
    return {
      ...base,
      contract: 'decision',
      decisionRecommendationJson: original.decisionRecommendationJson,
      ...(original.decisionOptionsJson === null ? undefined : { decisionOptionsJson: original.decisionOptionsJson }),
      ...(original.decisionBlocksJson === null ? undefined : { decisionBlocksJson: original.decisionBlocksJson }),
      ...((original.decisionKind ?? original.pmKind)
        ? { decisionKind: original.decisionKind ?? original.pmKind }
        : undefined),
      ...(original.holdsTaskIds === null ? undefined : { holdsTaskIds: original.holdsTaskIds }),
      ...(original.draftsJson === null ? undefined : { draftsJson: original.draftsJson }),
      ...(original.replyAgent === null ? undefined : { replyAgent: original.replyAgent })
    }
  }

  return {
    ...base,
    contract: 'legacy',
    options: original.options,
    optionDescriptionsJson: original.optionDescriptionsJson,
    recommended: original.recommended,
    recommendationReason: original.recommendationReason,
    informationOnly: original.informationOnly,
    freeText: original.freeText
  }
}

export const decisionOverturnsStore = ({ db }: StoreContext): DecisionOverturnsStore => ({
  overturnDecision: input =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const [decision] = yield* tx
          .select()
          .from(decisions)
          .where(eq(decisions.id, input.decisionId))
          .for('update')
          .limit(1)

        if (decision === undefined) return yield* new ApplicationNotFoundError('Decision not found')

        if (decision.chosenByJson === null || !('pm' in decision.chosenByJson))
          return yield* new ApplicationError('decision_not_pm', 'Only a Decision chosen by a PM can be overturned')

        if (decision.status === 'superseded')
          return yield* new ApplicationError('decision_superseded', 'This Decision has already been superseded')

        if (decision.status !== 'active')
          return yield* new ApplicationError('decision_not_active', 'Only an active Decision can be overturned')

        if (decision.questionId === null)
          return yield* new ApplicationNotFoundError('Original Question not found for this Decision')

        const [original] = yield* tx.select().from(questions).where(eq(questions.id, decision.questionId)).limit(1)

        if (original === undefined)
          return yield* new ApplicationNotFoundError('Original Question not found for this Decision')

        const policy = original.responderPolicyJson

        const policyAllows =
          policy.eligibleMemberIds.includes(input.userId) || (policy.allowWorkspaceAdmins && input.isWorkspaceAdmin)

        if (!policyAllows || input.taskCanAnswer === false)
          return yield* new ApplicationError(
            'question_responder_refused',
            'Only someone who could have answered this Question may overturn its Decision'
          )

        const [existing] = yield* tx
          .select({ id: questions.id })
          .from(questions)
          .where(and(eq(questions.status, 'open'), sql`${questions.overturnsJson}->>'decisionId' = ${decision.id}`))
          .limit(1)

        if (existing !== undefined)
          return yield* new ApplicationError(
            'decision_already_being_overturned',
            'This Decision is already being overturned'
          )

        const pmRun = yield* owningPmRunIn(tx, decision)

        if (pmRun === undefined)
          return yield* new ApplicationNotFoundError('No owning PM Run was found for this Decision')

        const [inserted] = yield* tx
          .insert(questions)
          .values(overturnQuestionValues(decision, original, pmRun, input.userId))
          .onConflictDoNothing()
          .returning()

        if (inserted === undefined)
          return yield* new ApplicationError(
            'decision_already_being_overturned',
            'This Decision is already being overturned'
          )

        return questionFromRow(inserted, input.userId)
      })
    )
})

/**
 * Records the outcome of settling an overturn Question inside the settling transaction.
 * - Choosing the PM's own option records no Decision and leaves the original Decision active.
 * - Choosing another option supersedes the original Decision, records a replacing person Decision,
 *   and emits `decision.recorded` when an owning PM is running.
 * Returns a taste proposal request when the overturned Decision has `kind: 'taste'`.
 */
export const recordOverturnDecisionIn = (
  tx: Transaction,
  input: {
    readonly question: QuestionRow
    readonly value: string
    readonly drafted?: { readonly label: string } | undefined
    readonly answeredByUserId?: string | undefined
    readonly now: Date
  }
): Effect.Effect<TasteOverturnToPropose | undefined, Error, Notifications> =>
  Effect.gen(function* () {
    const overturns = input.question.overturnsJson

    if (overturns === null) return undefined

    const answeredByUserId = input.answeredByUserId

    if (answeredByUserId === undefined)
      return yield* new ApplicationError('HumanOnly', 'Only a person may settle an overturn Question')

    const [original] = yield* tx
      .select()
      .from(decisions)
      .where(eq(decisions.id, overturns.decisionId))
      .for('update')
      .limit(1)

    if (original === undefined) return yield* new ApplicationNotFoundError('Overturned Decision not found')

    if (original.status === 'superseded')
      return yield* new ApplicationError('decision_superseded', 'This Decision has already been superseded')

    if (original.status !== 'active')
      return yield* new ApplicationError('decision_not_active', 'Only an active Decision can be overturned')

    const choice = choiceOf(input.question, input.value, input.drafted)
    const pmOptionId = overturns.optionId

    const chosePmOption =
      pmOptionId !== undefined
        ? input.value === pmOptionId
        : choice.label.trim() === (original.choiceJson?.label ?? original.decision).trim()

    if (chosePmOption) return undefined

    if (original.scopeType !== 'mission' && original.scopeType !== 'vision')
      return yield* new ApplicationError('decision_not_pm', 'Only a Mission or Vision PM Decision can be overturned')

    yield* tx.update(decisions).set({ status: 'superseded', updatedAt: input.now }).where(eq(decisions.id, original.id))

    const hasOwningPm = yield* hasOwningPmIn(tx, original.scopeType, original.scopeId)
    const newDecisionId = createId()

    yield* tx.insert(decisions).values({
      id: newDecisionId,
      workspaceId: original.workspaceId,
      scopeType: original.scopeType,
      scopeId: original.scopeId,
      title: original.title,
      status: 'active',
      decision: choice.label,
      rationale: 'Overturned the PM decision.',
      alternativesJson: [],
      consequencesJson: [],
      sourceProposalId: null,
      sourceTaskId: original.sourceTaskId,
      supersedesDecisionId: original.id,
      questionId: input.question.id,
      choiceJson: choice,
      chosenByJson: { person: answeredByUserId },
      kind: original.kind,
      precedentJson: null,
      writeBacksJson: [],
      noPm: !hasOwningPm,
      approvedByActorType: 'human',
      approvedByActorId: answeredByUserId,
      createdAt: input.now,
      updatedAt: input.now
    })

    if (hasOwningPm) {
      const [pmRun] = yield* tx.select().from(runs).where(eq(runs.id, input.question.runId)).limit(1)

      if (pmRun !== undefined) {
        const visionId =
          original.scopeType === 'mission'
            ? ((yield* tx
                .select({ visionId: missions.visionId })
                .from(missions)
                .where(eq(missions.id, original.scopeId))
                .limit(1))[0]?.visionId ?? null)
            : null

        const eventSubjects =
          original.scopeType === 'vision'
            ? { visionId: original.scopeId }
            : {
                missionId: original.scopeId,
                ...(visionId === null ? undefined : { visionId })
              }

        const event = runEvent(pmRun, {
          eventType: decisionRecordedEvent,
          at: input.now,
          occurrence: newDecisionId,
          subjects: eventSubjects,
          data: {
            decisionId: newDecisionId,
            scopeType: original.scopeType,
            scopeId: original.scopeId,
            questionId: input.question.id,
            ...eventSubjects
          }
        })

        yield* intakeIn(tx, yield* storeEventIn(tx, event))
      }
    }

    if (original.kind !== 'taste') return undefined

    return {
      decisionId: newDecisionId,
      workspaceId: original.workspaceId,
      scopeType: original.scopeType,
      scopeId: original.scopeId,
      runId: input.question.runId,
      questionId: input.question.id,
      answeredByUserId,
      choice
    }
  })

/**
 * Proposes a Taste Memory for a committed taste overturn, using the person's choice and the conversation's words,
 * and records the `taste_memory_proposed` write-back entry on the replacing Decision.
 */
export const proposeTasteOverturnMemory = (
  db: KitmanDbValue,
  proposer: TasteMemoryProposerValue | undefined,
  overturn: TasteOverturnToPropose | undefined
): Effect.Effect<void, Error> =>
  overturn === undefined || proposer === undefined
    ? Effect.void
    : Effect.gen(function* () {
        const conversation = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [question] = yield* tx.select().from(questions).where(eq(questions.id, overturn.questionId)).limit(1)

            return question === undefined ? [] : yield* conversationForPm(tx, question)
          })
        )

        const words = conversation.map(entry => entry.words.trim()).filter(text => text.length > 0)

        const raw = words.length === 0 ? overturn.choice.label : `${overturn.choice.label}\n\n${words.join('\n\n')}`

        const content = clip(redactCredentials(raw), MaxMemoryContentLength)

        const draft: TasteMemoryDraft = {
          runId: overturn.runId,
          workspaceId: overturn.workspaceId,
          actsFor: overturn.answeredByUserId,
          subject: overturn.scopeType === 'mission' ? { missionId: overturn.scopeId } : { visionId: overturn.scopeId },
          decisionId: overturn.decisionId,
          content
        }

        const at = yield* currentDate

        const entry: RecordedWriteBack = yield* proposer.propose(draft).pipe(
          Effect.map((result): RecordedWriteBack =>
            result.status === 'proposed'
              ? {
                  kind: 'taste_memory_proposed',
                  status: 'applied',
                  ids: [result.memoryId],
                  at: at.toISOString()
                }
              : {
                  kind: 'taste_memory_proposed',
                  status: 'refused',
                  ids: [],
                  code: 'already_proposed',
                  reason: 'The same Taste Memory is already proposed and waiting for review.',
                  at: at.toISOString()
                }
          ),
          Effect.catch(error =>
            Effect.succeed<RecordedWriteBack>({
              kind: 'taste_memory_proposed',
              status: 'refused',
              ids: [],
              code: errorCodeOf(error),
              reason: errorMessageOf(error),
              at: at.toISOString()
            })
          )
        )

        yield* db.transaction(tx => appendWriteBacksIn(tx, overturn.decisionId, [entry], at))
      })
