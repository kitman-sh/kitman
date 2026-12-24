import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { DecisionOptionId, OptionDraft } from './decision-question'
import { LoopSafeText } from './loop'

const Words = LoopSafeText.check(Schema.isPattern(new RegExp('\\S', 'u')))

const IdempotencyKey = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))

/** Who wrote a message of a Question's conversation: a person, or the Step of the Run that asked. */
export const QuestionMessageAuthor = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('person'), userId: Id }),
  Schema.Struct({ kind: Schema.Literal('asker'), runId: Id, stepKey: Schema.String })
])

export type QuestionMessageAuthor = (typeof QuestionMessageAuthor)['Type']

export const QuestionMessage = Schema.Struct({
  id: Id,
  questionId: Id,
  author: QuestionMessageAuthor,
  words: Schema.String,
  /** The option the message drafted. */
  draftedOptionId: Schema.optionalKey(DecisionOptionId),
  createdAt: Timestamp
})

export type QuestionMessage = (typeof QuestionMessage)['Type']

export const QuestionMessagePage = Schema.Struct({
  items: Schema.Array(QuestionMessage),
  nextCursor: Schema.optionalKey(Schema.String)
})

export type QuestionMessagePage = (typeof QuestionMessagePage)['Type']

export const QuestionReplyCreate = Schema.Struct({ words: Words, idempotencyKey: IdempotencyKey })

export type QuestionReplyCreate = (typeof QuestionReplyCreate)['Type']

/** The asker's reply, with an option it drafts when the Question accepts drafts. */
export const AskerReplyCreate = Schema.Struct({
  words: Words,
  draft: Schema.optionalKey(OptionDraft),
  idempotencyKey: IdempotencyKey
})

export type AskerReplyCreate = (typeof AskerReplyCreate)['Type']
