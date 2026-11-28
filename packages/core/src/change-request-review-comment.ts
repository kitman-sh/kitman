import * as Schema from 'effect/Schema'
import { ActorType, Id, Timestamp } from './common'
import { ChangeRequestReview } from './change-request-review'
import { RunSteerInput } from './loop'

const CommitSha = Schema.String.check(Schema.isPattern(new RegExp('^[a-fA-F0-9]{7,64}$', 'u')))

// Stored in a Postgres integer.
const LineNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(2_147_483_647))

/** `base` is the old version a diff line was deleted from, `head` the new one it was added to or kept in. */
export const ReviewCommentSide = Schema.Literals(['base', 'head'])

/** Where a comment sits: the file, side and lines of the diff at the head commit the reviewer read. */
const anchorFields = {
  path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  side: ReviewCommentSide,
  startLine: LineNumber,
  endLine: LineNumber,
  headCommitSha: CommitSha,
  /** A digest of the commented lines' text, so a later diff shows whether they changed without Kitman storing code. */
  linesDigest: Schema.optionalKey(Schema.String.check(Schema.isPattern(new RegExp('^[a-z0-9]{1,64}$', 'u'))))
}

export const ChangeRequestReviewCommentDraft = Schema.Struct({
  ...anchorFields,
  body: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000))
})

export const ReviewCommentStates = ['not_sent', 'queued', 'sent', 'not_delivered', 'resolved'] as const

/**
 * Where a comment stands: `not_sent` with a review that asked for no changes; `queued`, `sent` or `not_delivered` as
 * its note to a Run; `resolved` once a person says so. `pushed` is the first commit the Run that read the note pushed
 * after reading it, which a reader compares with the comment's lines to tell whether it addressed them; `settled`
 * says the Run the note went to pushes no more.
 */
export const ReviewCommentStatus = Schema.Struct({
  state: Schema.Literals(ReviewCommentStates),
  runId: Schema.optionalKey(Id),
  pushed: Schema.optionalKey(CommitSha),
  settled: Schema.optionalKey(Schema.Boolean),
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1000)))
})

export const ChangeRequestReviewComment = Schema.Struct({
  id: Id,
  changeRequestId: Id,
  reviewId: Id,
  ...anchorFields,
  body: Schema.String,
  authorActorType: Schema.optionalKey(ActorType),
  authorActorId: Schema.optionalKey(Id),
  status: ReviewCommentStatus,
  resolvedAt: Schema.optionalKey(Timestamp),
  createdAt: Timestamp
})

export const ChangeRequestReviewCommentList = Schema.Struct({
  items: Schema.Array(ChangeRequestReviewComment),
  /** Requests for changes, with comments or without, whose note reached no agent. */
  notDelivered: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ reviewId: Id, reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1000))) })
    )
  )
})

export const ReviewSubmissionOutcomes = ['commented', 'changes_requested', 'approved'] as const

/** A person's pending review, submitted at once: Comment, Request changes or Approve. */
export const ChangeRequestReviewSubmission = Schema.Struct({
  outcome: Schema.Literals(ReviewSubmissionOutcomes),
  /** The head the reviewer read, which every comment and an approval name. */
  headCommitSha: Schema.String.check(Schema.isPattern(new RegExp('^[a-fA-F0-9]{40,64}$', 'u'))),
  summary: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4000))),
  comments: Schema.Array(ChangeRequestReviewCommentDraft).check(Schema.isMaxLength(100)),
  /** As on `RunStart`, for the next Run a settled Run's changes start. */
  overrideBlockers: Schema.optionalKey(Schema.Boolean)
})

export const ChangeRequestReviewSubmitted = Schema.Struct({
  review: ChangeRequestReview,
  comments: Schema.Array(ChangeRequestReviewComment),
  /** Where Request changes sent its note; absent for Comment and Approve. */
  delivery: Schema.optionalKey(
    Schema.Struct({
      state: Schema.Literals(['queued', 'sent', 'not_delivered']),
      runId: Schema.optionalKey(Id),
      /** The Run is a new one started from the review, because no Run was working on the ChangeRequest. */
      started: Schema.optionalKey(Schema.Boolean),
      reason: Schema.optionalKey(Schema.String)
    })
  )
})

export const ReviewCommentResolve = Schema.Struct({ resolved: Schema.Boolean })

/** Sends a request for changes whose note reached no agent again; `overrideBlockers` as on `RunStart`. */
export const ReviewDeliveryRetry = Schema.Struct({ overrideBlockers: Schema.optionalKey(Schema.Boolean) })

export type ReviewCommentSide = (typeof ReviewCommentSide)['Type']

export type ChangeRequestReviewCommentDraft = (typeof ChangeRequestReviewCommentDraft)['Type']

export type ReviewCommentStatus = (typeof ReviewCommentStatus)['Type']

export type ChangeRequestReviewComment = (typeof ChangeRequestReviewComment)['Type']

export type ChangeRequestReviewCommentList = (typeof ChangeRequestReviewCommentList)['Type']

export type ChangeRequestReviewSubmission = (typeof ChangeRequestReviewSubmission)['Type']

export type ChangeRequestReviewSubmitted = (typeof ChangeRequestReviewSubmitted)['Type']

export type ReviewCommentResolve = (typeof ReviewCommentResolve)['Type']

export type ReviewDeliveryRetry = (typeof ReviewDeliveryRetry)['Type']

type NotedComment = Pick<
  ChangeRequestReviewComment,
  'id' | 'path' | 'side' | 'startLine' | 'endLine' | 'headCommitSha' | 'body'
>

/** Whether text can travel as a steer, whose text is bounded and refuses credentials and URL queries. */
export const isSteerText = Schema.is(RunSteerInput.fields.text)

const steerTextMax = 4000

const linesOf = (comment: NotedComment) =>
  comment.startLine === comment.endLine
    ? `line ${comment.startLine}`
    : `lines ${Math.min(comment.startLine, comment.endLine)}-${Math.max(comment.startLine, comment.endLine)}`

const commentEntry = (comment: NotedComment, index: number) =>
  [
    `${index + 1}. ${comment.path}, ${linesOf(comment)} of the ${comment.side === 'head' ? 'new' : 'old'} version, at ${comment.headCommitSha.slice(0, 7)} (comment ${comment.id})`,
    ...comment.body.split('\n').map(line => `   ${line}`)
  ].join('\n')

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff

/** Where to cut `text` at most `room` long: a line end, else other whitespace, else never inside a surrogate pair. */
const cutOf = (text: string, room: number) => {
  const lineEnd = text.lastIndexOf('\n', room)

  if (lineEnd > room / 2) return lineEnd
  const space = Math.max(text.lastIndexOf(' ', room), text.lastIndexOf('\t', room))

  if (space > room / 2) return space

  return isHighSurrogate(text.charCodeAt(room - 1)) ? room - 1 : room
}

/** Cuts a block longer than `room`, dropping the one whitespace character it cuts at. */
const piecesOf = (block: string, room: number): string[] => {
  const pieces: string[] = []
  let rest = block

  while (rest.length > room) {
    const cut = cutOf(rest, room)
    pieces.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^[\n \t]/u, '')
  }

  return [...pieces, rest]
}

const partLabel = (part: number, parts: number) => `(Part ${part} of ${parts} of this request for changes.)`

/**
 * The note Request changes sends a Run: every comment with its file, lines and head. A steer holds at most 4,000
 * characters, so a longer note comes in numbered parts, each a steer of its own, sent in order.
 */
export const reviewNote = (input: {
  readonly changeRequest: { readonly title: string; readonly url: string }
  readonly summary?: string
  readonly comments: readonly NotedComment[]
}): readonly string[] => {
  const count = input.comments.length
  const summary = input.summary?.trim()

  const inComments = count === 0 ? '' : `, in ${count} comment${count === 1 ? '' : 's'}`

  // The forge's title and URL can hold what a steer refuses, such as a URL with a query.
  const opening =
    [
      `A person requested changes on the ChangeRequest "${input.changeRequest.title}" (${input.changeRequest.url})${inComments}.`,
      `A person requested changes on the ChangeRequest at ${input.changeRequest.url}${inComments}.`
    ].find(isSteerText) ?? `A person requested changes on the ChangeRequest you work on${inComments}.`

  const blocks = [
    opening,
    ...(summary === undefined || summary.length === 0 ? [] : [summary]),
    ...(count === 0
      ? []
      : [
          'Fix each comment you agree with, and say why for each you do not. Each names the file, the lines and the head commit it was written on; the code may have moved since.'
        ]),
    ...input.comments.map(commentEntry)
  ]

  const whole = blocks.join('\n\n')

  if (whole.length <= steerTextMax) return [whole]

  const room = steerTextMax - partLabel(999, 999).length - 2
  const parts: string[] = []

  for (const piece of blocks.flatMap(block => piecesOf(block, room))) {
    const last = parts.at(-1)

    if (last !== undefined && last.length + 2 + piece.length <= room) parts[parts.length - 1] = `${last}\n\n${piece}`
    else parts.push(piece)
  }

  return parts.map((part, index) => `${partLabel(index + 1, parts.length)}\n\n${part}`)
}

/** A note's delivery to a Run, as its steers record it; `pushed` lists what that Run pushed after reading it. */
export type ReviewNoteDelivery =
  | { readonly state: 'queued'; readonly runId?: string }
  | { readonly state: 'failed'; readonly runId?: string; readonly reason?: string }
  | {
      readonly state: 'delivered'
      readonly runId?: string
      readonly pushed: readonly string[]
      readonly settled?: boolean
    }

export const reviewCommentStatus = (input: {
  readonly comment: { readonly headCommitSha: string; readonly resolvedAt?: string }
  readonly delivery?: ReviewNoteDelivery
}): ReviewCommentStatus => {
  const { comment, delivery } = input
  const runId = delivery?.runId === undefined ? undefined : { runId: delivery.runId }

  const pushed =
    delivery?.state === 'delivered'
      ? delivery.pushed.find(commit => commit.toLowerCase() !== comment.headCommitSha.toLowerCase())
      : undefined

  const fix = pushed === undefined ? undefined : { pushed }

  if (comment.resolvedAt !== undefined) return { state: 'resolved', ...runId, ...fix }

  if (delivery === undefined) return { state: 'not_sent' }

  if (delivery.state === 'failed')
    return {
      state: 'not_delivered',
      ...runId,
      ...(delivery.reason === undefined ? undefined : { reason: delivery.reason })
    }

  if (delivery.state === 'queued') return { state: 'queued', ...runId }

  return { state: 'sent', ...runId, ...fix, ...(delivery.settled === true ? { settled: true } : undefined) }
}
