import { OptionDraft } from '@kitman/core/decision-question'
import { AskerWritingState, DecisionRef } from '@kitman/core/decision-ref'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { testRunEvents } from './child-runs'
import { defineStep } from './host-step'
import { StepFailed } from './steps'

export {
  fallbackReplyWords,
  formatReplyPrompt,
  renderBlockAsText,
  ReplyOutput,
  ReplyOutputWithDraft,
  type ReplyConversationEntry,
  type ReplyTaskContext
} from './question-reply-prompt'

export const AskerReplyRequest = Schema.Struct({
  questionId: Schema.String,
  words: Schema.String,
  draft: Schema.optionalKey(OptionDraft),
  idempotencyKey: Schema.String
})

export const AskerReplyResult = Schema.Struct({
  messageId: Schema.String,
  draftedOptionId: Schema.optionalKey(Schema.String)
})

/** Stores an asker reply on a Question this Run asked; only `ask` takes it. */
export const AskerReplyStep = defineStep({
  id: 'askerReply',
  kind: 'asker_reply',
  capability: undefined,
  request: AskerReplyRequest,
  result: AskerReplyResult,
  doubleEachRun: shared => (request, step) =>
    Effect.gen(function* () {
      const test = shared(testRunEvents)
      const existing = test.askerRepliesByKey.get(`${request.questionId}:${request.idempotencyKey}`)

      if (existing !== undefined) return existing

      const ask = [...test.asks.values()].find(entry => entry.questionId === request.questionId)
      const questionStep = ask?.step ?? step
      const questionOpen = ask === undefined ? true : !ask.settled

      let draftedOptionId: string | undefined

      if (request.draft !== undefined) {
        if (ask !== undefined && ask.drafts === undefined)
          return yield* new StepFailed({
            step,
            code: 'drafts_not_accepted',
            reason:
              'The Question accepts no drafted option: code asked it without declaring drafts, so it could not act on one'
          })

        if (ask !== undefined) {
          const taken = new Set([...ask.optionIds, ...ask.draftedOptions.map(option => option.id)])

          let place = ask.draftedOptions.length + 1

          while (taken.has(`draft-${place}`)) place++

          draftedOptionId = `draft-${place}`
          ask.draftedOptions.push({ id: draftedOptionId, ...request.draft })
        } else {
          draftedOptionId = 'draft-1'
        }
      }

      const messageId = `test-reply:${request.idempotencyKey}`

      test.questionMessages.push({
        questionId: request.questionId,
        step: questionStep,
        author: 'asker',
        words: request.words,
        ...(draftedOptionId === undefined ? undefined : { draftedOptionId }),
        questionOpen
      })

      const result = {
        messageId,
        ...(draftedOptionId === undefined ? undefined : { draftedOptionId })
      }

      test.askerRepliesByKey.set(`${request.questionId}:${request.idempotencyKey}`, result)

      return result
    })
})

export const AskerWritingRequest = Schema.Struct({
  decision: DecisionRef,
  state: AskerWritingState
})

/** Records live `decision.asker_writing` state for a Question this Run asked; only `ask` takes it. */
export const AskerWritingStep = defineStep({
  id: 'askerWriting',
  kind: 'asker_writing',
  capability: undefined,
  request: AskerWritingRequest,
  result: Schema.Struct({}),
  doubleEachRun: shared => (request, step) =>
    Effect.sync(() => {
      const test = shared(testRunEvents)

      test.askerWriting.push({ decision: request.decision, state: request.state, step })

      if (request.decision.ref === 'question') {
        const ask = [...test.asks.values()].find(entry => entry.questionId === request.decision.id)

        if (ask !== undefined) ask.askerWriting = request.state === 'started'
      }

      return {}
    })
})
