import {
  answerLabel,
  createId,
  recordsDecision,
  type DecisionChoice,
  type DecisionChosenBy,
  type DecisionKind
} from '@kitman/core'
import { redactCredentials } from '@kitman/core/redaction'
import { decisions, runs, type questions } from '@kitman/db'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from '../program-journal'
import { runSubjectsIn } from '../run-events'
import { questionFromRow } from '../run.service'

type QuestionRow = typeof questions.$inferSelect

const clip = (text: string, max: number) => (text.length <= max ? text : text.slice(0, max))

const choiceOf = (
  question: QuestionRow,
  value: string,
  drafted: { readonly label: string } | undefined
): DecisionChoice => {
  if (drafted !== undefined) return { label: clip(redactCredentials(drafted.label), 4000) }

  if (question.contract === 'decision') {
    const option = question.decisionOptionsJson?.find(candidate => candidate.id === value)

    if (option !== undefined) return { optionId: option.id, label: clip(redactCredentials(option.label), 4000) }

    return { label: clip(redactCredentials(value), 4000) }
  }

  return { label: clip(redactCredentials(answerLabel(questionFromRow(question), value)), 4000) }
}

export type SettleDecisionInput = {
  readonly question: QuestionRow
  readonly answered: QuestionRow
  readonly value: string
  readonly drafted?: { readonly label: string } | undefined
  readonly answeredByUserId?: string | undefined
  readonly byAgent?: true | undefined
  readonly byDefault?: true | undefined
  readonly byAuto?: true | undefined
  readonly settledBy?: 'unanswered' | undefined
  readonly answeredByAgent?: string | undefined
  readonly pmAgent: string
  readonly now: Date
}

type Chooser = {
  readonly chosenBy: DecisionChosenBy
  readonly rationale: string
  readonly approvedByActorType: 'human' | 'delegated_agent' | 'agent'
  readonly approvedByActorId: string
}

const chooserOf = (input: SettleDecisionInput): Chooser | undefined => {
  if (input.byAuto === true)
    return {
      chosenBy: { auto: true },
      rationale: 'Settled by full auto.',
      approvedByActorType: 'agent',
      approvedByActorId: 'auto'
    }

  if (input.settledBy === 'unanswered' || input.byDefault === true)
    return {
      chosenBy: { unanswered: true },
      rationale: input.settledBy === 'unanswered' ? 'Applied by the unanswered rule.' : 'Applied by default.',
      approvedByActorType: 'agent',
      approvedByActorId: input.settledBy === 'unanswered' ? 'unanswered' : 'default'
    }

  if (input.answeredByAgent === input.pmAgent) {
    const runId = input.answered.answeredByRunId ?? input.question.answeredByRunId

    if (runId === null) return undefined

    const level = input.question.pmTurnLevel === 'vision' ? 'vision' : 'mission'
    const reason = input.answered.pmReason ?? input.question.pmReason
    const rationale = reason !== null && reason.trim().length > 0 ? redactCredentials(reason) : 'Answered by the PM.'

    return {
      chosenBy: { pm: { runId, level } },
      rationale: clip(rationale, 4000),
      approvedByActorType: 'agent',
      approvedByActorId: runId
    }
  }

  if (input.answeredByUserId !== undefined)
    return {
      chosenBy: { person: input.answeredByUserId },
      rationale: 'Answered by a person.',
      approvedByActorType: input.byAgent === true ? 'delegated_agent' : 'human',
      approvedByActorId: input.answeredByUserId
    }

  return undefined
}

const kindOf = (question: QuestionRow, answered: QuestionRow): DecisionKind | undefined =>
  answered.pmAnswerJson?.kind ?? question.decisionKind ?? question.pmKind ?? undefined

/**
 * Records a settled Question of a Mission Run as an active Decision on its Mission in the settling transaction.
 * Skips Questions with `recordsDecision(question) === false` (e.g., overturns) and Runs with no Mission.
 */
export const recordDecisionForQuestionIn = (tx: Transaction, input: SettleDecisionInput) =>
  Effect.gen(function* () {
    if (!recordsDecision(input.question)) return

    const [asker] = yield* tx.select().from(runs).where(eq(runs.id, input.question.runId)).limit(1)

    if (asker === undefined) return

    const subjects = yield* runSubjectsIn(tx, asker)

    if (subjects.missionId === undefined) return

    const chooser = chooserOf(input)

    if (chooser === undefined) return

    const onVision =
      input.answeredByAgent === input.pmAgent &&
      input.question.pmTurnLevel === 'vision' &&
      subjects.visionId !== undefined

    const scopeType = onVision ? 'vision' : 'mission'
    const scopeId = onVision ? (subjects.visionId ?? subjects.missionId) : subjects.missionId

    const choice = choiceOf(input.question, input.value, input.drafted)
    const kind = kindOf(input.question, input.answered)
    const precedent = input.answered.pmAnswerJson?.precedent ?? null
    const sourceTaskId = input.question.taskId ?? asker.taskId ?? null

    yield* tx.insert(decisions).values({
      id: createId(),
      workspaceId: input.question.workspaceId,
      scopeType,
      scopeId,
      title: clip(redactCredentials(input.question.prompt), 240),
      status: 'active',
      decision: choice.label,
      rationale: chooser.rationale,
      alternativesJson: [],
      consequencesJson: [],
      sourceProposalId: null,
      sourceTaskId,
      supersedesDecisionId: null,
      questionId: input.question.id,
      choiceJson: choice,
      chosenByJson: chooser.chosenBy,
      kind: kind ?? null,
      precedentJson: precedent,
      writeBacksJson: [],
      approvedByActorType: chooser.approvedByActorType,
      approvedByActorId: chooser.approvedByActorId,
      createdAt: input.now,
      updatedAt: input.now
    })
  })
