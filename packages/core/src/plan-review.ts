import * as Schema from 'effect/Schema'
import { decodeJsonStringOption, encodeJsonStringSync } from './json'
import { loopSafeTextMaxLength } from './loop'
import { Answer, answerValue, type AnswerOf, type AnswerSchemaOf } from './question-answer'

/** The most a review sent as one Question answer can be. */
export const PlanReviewAnswerLimit = loopSafeTextMaxLength

/** The most of a quote an answer carries for a comment it cannot place in the plan's Markdown. */
export const PlanReviewQuoteLimit = 280

const Offset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * A reviewer's comment on a plan revision, or on the whole revision when it quotes nothing. `start`..`end` place
 * the quote in the revision's rendered text, `from`..`to` in its Markdown where it stands there as written
 * (`planQuotePlace`), and `line` on its Markdown.
 */
export const PlanReviewComment = Schema.Struct({
  id: Schema.String,
  body: Schema.String,
  quote: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  start: Schema.optionalKey(Offset),
  end: Schema.optionalKey(Offset),
  from: Schema.optionalKey(Offset),
  to: Schema.optionalKey(Offset)
})

export type PlanReviewComment = (typeof PlanReviewComment)['Type']

/** The comments a reviewer sent back on one plan revision, together. */
export const PlanReview = Schema.Struct({
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  comments: Schema.Array(PlanReviewComment)
})

export type PlanReview = (typeof PlanReview)['Type']

const AnswerOffset = Answer.optional(Answer.integer({ minimum: 0 }))

const NoteAnswer = Answer.struct({
  ticket: Answer.optional(Answer.string({ minLength: 1 })),
  note: Answer.string({ minLength: 1 }),
  id: Answer.optional(Answer.string()),
  quote: Answer.optional(Answer.string()),
  line: Answer.optional(Answer.integer({ minimum: 1 })),
  start: AnswerOffset,
  end: AnswerOffset,
  from: AnswerOffset,
  to: AnswerOffset
})

const notesOf = (revision: AnswerSchemaOf<number>, description: string) =>
  Answer.describe(
    Answer.struct({
      decision: Answer.literal('request_changes'),
      revision,
      notes: Answer.array(NoteAnswer, { minItems: 1 })
    }),
    description
  )

/**
 * The structured answer schema for requesting changes on plan revision `revision`: per-ticket or whole-plan notes,
 * separate from approval (which is the `approve` option id).
 */
export const planReviewNotes = (revision: number) =>
  notesOf(
    Answer.literal(revision),
    `{"decision":"request_changes","revision":${revision},"notes":[{"ticket":"<ticket key, optional>","note":"<what should change>"}]} with at least one note to request changes`
  )

const anyRevisionNotes = notesOf(Answer.integer({ minimum: 1 }), 'plan review change notes')

export type PlanReviewNote = AnswerOf<typeof NoteAnswer>

export type PlanReviewNotes = AnswerOf<ReturnType<typeof planReviewNotes>>

/** What the planner says it did about a review comment, by the comment's id. */
export const PlanAddressed = Schema.Struct({ comment: Schema.String, how: Schema.String })

export type PlanAddressed = (typeof PlanAddressed)['Type']

/** Why the planner did not act on a review comment, by the comment's id. */
export const PlanDeclined = Schema.Struct({ comment: Schema.String, why: Schema.String })

export type PlanDeclined = (typeof PlanDeclined)['Type']

const lineAt = (text: string, offset: number) => text.slice(0, offset).split('\n').length

const lineStart = (text: string, line: number) => {
  let offset = 0

  for (let at = 1; at < line; at++) {
    offset = text.indexOf('\n', offset) + 1

    if (offset === 0) return undefined
  }

  return offset
}

/**
 * Where a quote of the rendered plan stands as written in its Markdown, starting on `line`, the 1-based line the
 * selection starts on, so `readPlanReview` reads the same quote and line back; none when the Markdown does not hold
 * it as written there.
 */
export const planQuotePlace = (markdown: string, quote: string, line: number) => {
  const start = lineStart(markdown, line)
  const from = start === undefined || quote === '' ? -1 : markdown.indexOf(quote, start)

  return from < 0 || lineAt(markdown, from) !== line ? undefined : { from, to: from + quote.length }
}

const shortened = (quote: string) =>
  quote.length <= PlanReviewQuoteLimit ? quote : `${quote.slice(0, PlanReviewQuoteLimit - 1)}…`

/** The least of a comment the Loop needs: its place in the Markdown, or failing that a short quote and line. */
const sent = (comment: PlanReviewComment): PlanReviewComment => {
  const { id, body, quote, line, from, to } = comment

  if (from !== undefined && to !== undefined) return { id, body, from, to }

  return quote === undefined
    ? { id, body }
    : { id, body, quote: shortened(quote), ...(line === undefined ? undefined : { line }) }
}

/** The review as a legacy (pre-decision-schema) answer to the Plan's review Question. */
export const planReviewAnswer = (review: PlanReview) =>
  encodeJsonStringSync({ planReview: { revision: review.revision, comments: review.comments.map(sent) } })

/** The review as a structured `request_changes` answer for the Plan's decision-schema review Question. */
export const planReviewNotesAnswer = (review: PlanReview) =>
  encodeJsonStringSync({
    decision: 'request_changes',
    revision: review.revision,
    notes: review.comments.map(comment => {
      const compact = sent(comment)

      return {
        id: compact.id,
        note: compact.body,
        ...(compact.quote === undefined ? undefined : { quote: compact.quote }),
        ...(compact.line === undefined ? undefined : { line: compact.line }),
        ...(compact.from === undefined ? undefined : { from: compact.from }),
        ...(compact.to === undefined ? undefined : { to: compact.to })
      }
    })
  })

const LegacyReviewAnswer = Schema.Struct({ planReview: PlanReview })

const LegacyApprovalAnswer = Schema.Struct({ approve: Schema.Literal(true) })

/** A plan review decision, in words, as a Run shows the answer to a Plan's review Question; none for any other answer. */
export const planReviewSummary = (answer: string) => {
  if (answer === 'approve') return 'Approved the plan'

  // SAFETY: `answerValue` gives only a value the notes schema takes, which `PlanReviewNotes` types.
  const notes = answerValue(anyRevisionNotes, answer)?.value as PlanReviewNotes | undefined

  if (notes !== undefined)
    return `Requested changes to revision ${notes.revision}: ${notes.notes.length} note${notes.notes.length === 1 ? '' : 's'}`

  const parsed = decodeJsonStringOption(answer)

  if (parsed._tag === 'None') return undefined

  if (Schema.is(LegacyApprovalAnswer)(parsed.value)) return 'Approved the plan'

  if (Schema.is(LegacyReviewAnswer)(parsed.value) && parsed.value.planReview.comments.length > 0) {
    const { revision, comments } = parsed.value.planReview

    return `Requested changes to revision ${revision}: ${comments.length} comment${comments.length === 1 ? '' : 's'}`
  }

  return undefined
}

/** A comment with its quote and line taken back from the place it names in the revision's Markdown. */
const placed = (comment: PlanReviewComment, markdown: string): PlanReviewComment => {
  const { from, to } = comment

  if (from === undefined || to === undefined || from >= to || to > markdown.length) {
    const { from: _from, to: _to, ...rest } = comment

    return rest
  }

  return { ...comment, quote: markdown.slice(from, to), line: lineAt(markdown, from) }
}

/** The review a review Question's answer sends, each comment's quote and line read from `markdown`, its revision's. */
export const readPlanReview = (review: PlanReview, markdown: string): PlanReview => ({
  revision: review.revision,
  comments: review.comments.map(comment => placed(comment, markdown))
})
