import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { PmQuestionKind } from './decision-question'
import { DecisionRef } from './decision-ref'
import {
  DecisionChoice,
  DecisionChosenBy,
  DecisionKind,
  MissionPrecedentPart,
  PmLevel,
  RecordedWriteBack
} from './decision'
import { PendingQuestionAnswer, QuestionClosedReason, ReadQuestion } from './loop'
import { ProjectedStatusAction, RunProjectedStatus, TaskProjectedStatus } from './projected-status'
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

/** A Task referenced by id, key and title on a Decision Inbox item. */
export const DecisionInboxTaskRef = Schema.Struct({
  id: Id,
  key: Schema.String,
  title: Schema.String
})

export type DecisionInboxTaskRef = (typeof DecisionInboxTaskRef)['Type']

/** One Run in a person's In progress queue. */
export const DecisionInboxInProgressRow = Schema.Struct({
  runId: Id,
  loop: Schema.Struct({
    id: Schema.String,
    title: Schema.String
  }),
  status: RunProjectedStatus,
  /** Actions currently available on this Run (from its projected status). */
  actions: Schema.Array(ProjectedStatusAction),
  task: Schema.optionalKey(DecisionInboxTaskRef),
  mission: Schema.optionalKey(DecisionInboxMissionRef),
  /** Current Step by display name (ADR-0118). */
  currentStep: Schema.optionalKey(Schema.String)
})

export type DecisionInboxInProgressRow = (typeof DecisionInboxInProgressRow)['Type']

/** A person's In progress top-level Runs, ordered by projected `since` ascending (`null` last). */
export const DecisionInboxInProgress = Schema.Struct({
  items: Schema.Array(DecisionInboxInProgressRow)
})

export type DecisionInboxInProgress = (typeof DecisionInboxInProgress)['Type']

/** Optional filter for the Closed tab. */
export const DecisionInboxClosedFilters = ['pm', 'mine', 'no_longer_needed'] as const

export const DecisionInboxClosedFilter = Schema.Literals(DecisionInboxClosedFilters)

export type DecisionInboxClosedFilter = (typeof DecisionInboxClosedFilter)['Type']

/** A PM answer's precedent with resolved display names for referenced entities. */
export const DecisionInboxPrecedent = Schema.Union([
  Schema.Struct({
    decision: Id,
    title: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({
    tasteMemory: Id,
    content: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({
    guide: Schema.Struct({
      repoBindingId: Id,
      repoName: Schema.optionalKey(Schema.String),
      path: Schema.String,
      section: Schema.String
    })
  }),
  Schema.Struct({
    mission: Schema.Struct({
      missionId: Id,
      missionName: Schema.optionalKey(Schema.String),
      part: MissionPrecedentPart
    })
  })
])

export type DecisionInboxPrecedent = (typeof DecisionInboxPrecedent)['Type']

/** One row in a person's Closed decisions queue. */
export const DecisionInboxClosedRow = Schema.Struct({
  ref: DecisionRef.fields.ref,
  id: Id,
  /** Set when a settled Question logged a Decision record (used to call `overturnDecision`). */
  decisionId: Schema.optionalKey(Id),
  title: Schema.String,
  ask: Schema.String,
  mission: Schema.optionalKey(DecisionInboxMissionRef),
  kind: Schema.optionalKey(DecisionKind),
  status: Schema.String,
  settledAt: Timestamp,
  askedAt: Timestamp,
  askedBy: DecisionInboxAskedBy,
  chosenBy: Schema.optionalKey(DecisionChosenBy),
  choice: Schema.optionalKey(DecisionChoice),
  precedent: Schema.optionalKey(DecisionInboxPrecedent),
  writeBacks: Schema.Array(RecordedWriteBack),
  closedBecause: Schema.optionalKey(QuestionClosedReason),
  overturnable: Schema.Boolean
})

export type DecisionInboxClosedRow = (typeof DecisionInboxClosedRow)['Type']

/** A person's Closed decisions, newest first, with opaque cursor pagination. */
export const DecisionInboxClosed = Schema.Struct({
  items: Schema.Array(DecisionInboxClosedRow),
  nextCursor: Schema.optionalKey(Schema.String)
})

export type DecisionInboxClosed = (typeof DecisionInboxClosed)['Type']

/** Merged Task count for one Mission on a single day in the caught-up chart. */
export const DecisionInboxShippedMission = Schema.Struct({
  id: Id,
  name: Schema.String,
  merged: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

export type DecisionInboxShippedMission = (typeof DecisionInboxShippedMission)['Type']

/** One calendar day (`YYYY-MM-DD` in the viewer's time zone) in the caught-up chart. */
export const DecisionInboxShippedDay = Schema.Struct({
  date: Schema.String,
  missions: Schema.Array(DecisionInboxShippedMission),
  decided: Schema.Boolean
})

export type DecisionInboxShippedDay = (typeof DecisionInboxShippedDay)['Type']

/** Merged Tasks per day by Mission and whether the viewer decided that day, oldest day first. */
export const DecisionInboxShipped = Schema.Struct({
  days: Schema.Array(DecisionInboxShippedDay)
})

export type DecisionInboxShipped = (typeof DecisionInboxShipped)['Type']

/** Returns the first sentence of `text` with collapsed whitespace. */
export const firstSentence = (text: string): string => {
  const normalized = text.replace(/\s+/gu, ' ').trim()

  if (normalized.length === 0) return ''

  const match = normalized.match(/^.+?[.!?](?=\s|$)/u)

  return match === null ? normalized : match[0]
}
