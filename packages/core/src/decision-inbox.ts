import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { PmQuestionKind } from './decision-question'
import { DecisionRef } from './decision-ref'
import { PmLevel } from './decision'
import { PendingQuestionAnswer, ReadQuestion } from './loop'
import { TaskProjectedStatus } from './projected-status'
import { ProposalDecisionView, ProposalMessagePage } from './proposal-decision'
import { QuestionMessagePage } from './question-thread'

/** A Mission referenced by id and name on a Decision Inbox item. */
export const DecisionInboxMissionRef = Schema.Struct({
  id: Id,
  name: Schema.String
})

export type DecisionInboxMissionRef = (typeof DecisionInboxMissionRef)['Type']

/** Who asked the decision: the asking Run, its Loop, and/or the Agent that asked. */
export const DecisionInboxAskedBy = Schema.Struct({
  runId: Schema.optionalKey(Id),
  loop: Schema.optionalKey(Schema.String),
  agent: Schema.optionalKey(Schema.String)
})

export type DecisionInboxAskedBy = (typeof DecisionInboxAskedBy)['Type']

/** One PM hand-on reason shown on a Needs you decision. */
export const DecisionInboxHandedOn = Schema.Struct({
  level: PmLevel,
  kind: PmQuestionKind,
  reason: Schema.String
})

export type DecisionInboxHandedOn = (typeof DecisionInboxHandedOn)['Type']

/** One row in a person's Needs you queue. */
export const DecisionInboxRow = Schema.Struct({
  ref: DecisionRef.fields.ref,
  id: Id,
  title: Schema.String,
  /** The question's first sentence. */
  ask: Schema.String,
  mission: Schema.optionalKey(DecisionInboxMissionRef),
  kind: Schema.optionalKey(PmQuestionKind),
  heldCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  askedAt: Timestamp,
  askedBy: DecisionInboxAskedBy,
  handedOn: Schema.optionalKey(Schema.Array(DecisionInboxHandedOn))
})

export type DecisionInboxRow = (typeof DecisionInboxRow)['Type']

/** One segment of the held-work meter in the Needs you header. */
export const DecisionInboxSegment = Schema.Struct({
  id: Id,
  heldCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  missionId: Schema.optionalKey(Id)
})

export type DecisionInboxSegment = (typeof DecisionInboxSegment)['Type']

/** Header metrics for the Needs you queue. */
export const DecisionInboxHeader = Schema.Struct({
  heldTotal: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  segments: Schema.Array(DecisionInboxSegment),
  pmAnsweredSince: Schema.Struct({
    count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    since: Timestamp
  })
})

export type DecisionInboxHeader = (typeof DecisionInboxHeader)['Type']

/** A person's Needs you queue, ranked by `heldCount` descending then `askedAt` ascending. */
export const DecisionInboxNeedsYou = Schema.Struct({
  header: DecisionInboxHeader,
  items: Schema.Array(DecisionInboxRow),
  nextCursor: Schema.optionalKey(Schema.String)
})

export type DecisionInboxNeedsYou = (typeof DecisionInboxNeedsYou)['Type']

/** An open Task held by a decision, with its projected status. */
export const DecisionInboxHeldTask = Schema.Struct({
  id: Id,
  key: Schema.String,
  title: Schema.String,
  status: TaskProjectedStatus
})

export type DecisionInboxHeldTask = (typeof DecisionInboxHeldTask)['Type']

const commonDetailFields = {
  id: Id,
  title: Schema.String,
  ask: Schema.String,
  mission: Schema.optionalKey(DecisionInboxMissionRef),
  kind: Schema.optionalKey(PmQuestionKind),
  askedAt: Timestamp,
  askedBy: DecisionInboxAskedBy,
  acceptsDrafts: Schema.Boolean,
  askerWriting: Schema.Boolean,
  handedOn: Schema.optionalKey(Schema.Array(DecisionInboxHandedOn)),
  /** Shown ONLY to the viewer who placed the pending undoable answer. */
  pendingAnswer: Schema.optionalKey(PendingQuestionAnswer),
  heldCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  heldTasks: Schema.Array(DecisionInboxHeldTask)
}

/** One decision read in full for the Decision Inbox. */
export const DecisionInboxDecision = Schema.Union([
  Schema.Struct({
    ref: Schema.Literal('question'),
    ...commonDetailFields,
    question: ReadQuestion,
    messages: QuestionMessagePage
  }),
  Schema.Struct({
    ref: Schema.Literal('proposal'),
    ...commonDetailFields,
    acceptsDrafts: Schema.Literal(false),
    proposal: ProposalDecisionView,
    messages: ProposalMessagePage
  })
])

export type DecisionInboxDecision = (typeof DecisionInboxDecision)['Type']

/** Exact Needs you count for the viewer (for rail badge and desktop app). */
export const DecisionInboxCount = Schema.Struct({
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

export type DecisionInboxCount = (typeof DecisionInboxCount)['Type']

/** Returns the first sentence of `text` with collapsed whitespace. */
export const firstSentence = (text: string): string => {
  const normalized = text.replace(/\s+/gu, ' ').trim()

  if (normalized.length === 0) return ''

  const match = normalized.match(/^.+?[.!?](?=\s|$)/u)

  return match === null ? normalized : match[0]
}
