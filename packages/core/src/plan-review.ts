import * as Schema from 'effect/Schema'
import { encodeJsonStringSync } from './json'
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

const CommentAnswer = Answer.struct({
  id: Answer.string(),
  body: Answer.string(),
  quote: Answer.optional(Answer.string()),
  line: Answer.optional(Answer.integer({ minimum: 1 })),
  start: AnswerOffset,
  end: AnswerOffset,
  from: AnswerOffset,
  to: AnswerOffset
})

const decisionOf = (revision: AnswerSchemaOf<number>, description: string) =>
  Answer.describe(
    Answer.union(
      Answer.struct({ approve: Answer.literal(true) }),
      Answer.struct({
        planReview: Answer.struct({ revision, comments: Answer.array(CommentAnswer, { minItems: 1 }) })
      })
    ),
    description
  )

/**
 * The answer schema of the review Question of plan revision `revision`: an approval, or a review of that revision
 * requesting changes, never both.
 */
export const planReviewDecision = (revision: number) =>
  decisionOf(
    Answer.literal(revision),
    `{"approve":true} to approve the plan, or {"planReview":{"revision":${revision},"comments":[{"id":"<any id>","body":"<what should change>"}]}} with at least one comment to request changes`
  )

const anyRevisionDecision = decisionOf(Answer.integer({ minimum: 1 }), 'a plan review decision')

export type PlanReviewDecision = AnswerOf<ReturnType<typeof planReviewDecision>>

/** The approval of the revision the review Question shows. */
export const PlanApproval = { approve: true } as const satisfies PlanReviewDecision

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

/** A decision as the answer to the Plan's review Question. */
export const planDecisionAnswer = (decision: PlanReviewDecision) => encodeJsonStringSync(decision)

/** The decision an answer to a Plan's review Question holds, of `revision` when given; none for any other answer. */
export const readPlanDecision = (answer: string, revision?: number): PlanReviewDecision | undefined =>
  // SAFETY: `answerValue` gives only a value the decision's schema takes, which `PlanReviewDecision` types.
  answerValue(revision === undefined ? anyRevisionDecision : planReviewDecision(revision), answer)?.value as
    | PlanReviewDecision
    | undefined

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

/** The review as the answer to the Plan's review Question. */
export const planReviewAnswer = (review: PlanReview) =>
  encodeJsonStringSync({ planReview: { revision: review.revision, comments: review.comments.map(sent) } })

/** A plan review decision, in words, as a Run shows the answer to a Plan's review Question; none for any other answer. */
export const planReviewSummary = (answer: string) => {
  const decision = readPlanDecision(answer)

  if (decision === undefined) return undefined

  if ('approve' in decision) return 'Approved the plan'

  const { revision, comments } = decision.planReview

  return `Requested changes to revision ${revision}: ${comments.length} comment${comments.length === 1 ? '' : 's'}`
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
