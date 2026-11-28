import * as Schema from 'effect/Schema'
import { loopSafeTextMaxLength } from './loop'

/** The answer to a Plan's review Question that approves the revision it shows. */
export const PlanApproval = 'Approve plan'

/** The approval a Plan takes when nobody answers, so it can tell it from a person's. */
export const UnattendedPlanApproval = 'Approve plan, unattended'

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

const PlanReviewAnswer = Schema.fromJsonString(Schema.Struct({ planReview: PlanReview }))

const decodeAnswer = Schema.decodeUnknownOption(PlanReviewAnswer)

const encodeAnswer = Schema.encodeSync(PlanReviewAnswer)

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
  encodeAnswer({ planReview: { revision: review.revision, comments: review.comments.map(sent) } })

/** A review sent as an answer, in words, as a Run shows the answer; none for any other answer. */
export const planReviewSummary = (answer: string) => {
  const decoded = decodeAnswer(answer)

  if (decoded._tag === 'None') return undefined

  const { revision, comments } = decoded.value.planReview

  return `Requested changes to revision ${revision}: ${comments.length} comment${comments.length === 1 ? '' : 's'}`
}

export const isPlanApproval = (answer: string) =>
  [PlanApproval, UnattendedPlanApproval].some(approval => answer.trim().toLowerCase() === approval.toLowerCase())

/** A comment with its quote and line taken back from the place it names in the revision's Markdown. */
const placed = (comment: PlanReviewComment, markdown: string): PlanReviewComment => {
  const { from, to } = comment

  if (from === undefined || to === undefined || from >= to || to > markdown.length) {
    const { from: _from, to: _to, ...rest } = comment

    return rest
  }

  return { ...comment, quote: markdown.slice(from, to), line: lineAt(markdown, from) }
}

/**
 * A review Question's answer as the review it sends, each comment's quote read from `markdown`, the revision it
 * answers. Anything else, a review of another revision or one with no comments too, reads as words on the whole
 * revision.
 */
export const readPlanReview = (answer: string, revision: number, markdown: string): PlanReview => {
  const decoded = decodeAnswer(answer)

  if (
    decoded._tag === 'None' ||
    decoded.value.planReview.revision !== revision ||
    decoded.value.planReview.comments.length === 0
  )
    return { revision, comments: [{ id: 'words', body: answer.trim() }] }

  return { revision, comments: decoded.value.planReview.comments.map(comment => placed(comment, markdown)) }
}
