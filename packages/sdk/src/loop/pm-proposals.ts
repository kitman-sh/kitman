import { proposalRepliedEvent } from '@kitman/core/event-reads'
import { MissionProposalDiff } from '@kitman/core/proposal'
import {
  VisionRecordMeasure,
  VisionRecordMission,
  VisionRecordProposal,
  VisionRecordTotals
} from '@kitman/core/vision-record'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { defineStep } from './host-step'

export { proposalRepliedEvent }

export { VisionRecordKinds, type VisionRecordKind } from '@kitman/core/vision-record'

export const GroundsMeasure = VisionRecordMeasure

export const GroundsMission = VisionRecordMission

/** An open mission Proposal for the Vision; `ours` when its Vision's PM filed it, so this PM may revise or withdraw it. */
export const GroundsProposal = VisionRecordProposal

/** What a PM shapes its Vision from: the Vision, its measures, Missions, open mission Proposals and the Teams to plan them. */
export const ProposalGrounds = Schema.Struct({
  vision: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    status: Schema.String,
    /** What its owner wrote about where it should go. */
    description: Schema.optionalKey(Schema.String),
    /** The description is only the start of a longer one. */
    descriptionCut: Schema.optionalKey(Schema.Literal(true)),
    /** When it last became active. */
    activeSince: Schema.optionalKey(Schema.String)
  }),
  measures: Schema.Array(GroundsMeasure),
  missions: Schema.Array(GroundsMission),
  proposals: Schema.Array(GroundsProposal),
  /** The Teams its PM may name to plan a Mission it proposes: those the PM Run's Delivery Owner can read. */
  teams: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  /** What `vision_record` holds for its agent to read, counted. */
  record: Schema.optionalKey(VisionRecordTotals),
  /** When the last shape its PM recorded read its grounds, any PM Run of it; none on its first shape. */
  since: Schema.optionalKey(Schema.String),
  /** When this read was; `recordProposalRound` takes it once the shape is done. */
  at: Schema.String
})

export type ProposalGrounds = typeof ProposalGrounds.Type

export const ProposalGroundsStep = defineStep({
  id: 'proposalGrounds',
  kind: 'proposal_grounds',
  capability: undefined,
  request: Schema.Struct({ visionId: Schema.String }),
  result: ProposalGrounds,
  double: ({ visionId }) =>
    Effect.succeed({
      vision: { id: visionId, name: visionId, status: 'planned' },
      measures: [],
      missions: [],
      proposals: [],
      teams: [],
      at: '1970-01-01T00:00:00.000Z'
    })
})

export const RecordProposalRoundStep = defineStep({
  id: 'recordProposalRound',
  kind: 'record_proposal_round',
  capability: undefined,
  request: Schema.Struct({ visionId: Schema.String, at: Schema.String }),
  result: Schema.Struct({ recorded: Schema.Boolean }),
  double: () => Effect.succeed({ recorded: true })
})

/** The mission Proposal a PM filed or revised, and its revision now. */
export const ProposedMission = Schema.Struct({
  proposalId: Schema.String,
  revision: Schema.Int,
  /** An open Proposal of its Vision's PM had the same name, so it was revised instead. */
  revised: Schema.Boolean
})

export type ProposedMission = typeof ProposedMission.Type

export const ProposeMissionStep = defineStep({
  id: 'proposeMission',
  kind: 'propose_mission',
  capability: undefined,
  request: Schema.Struct({ visionId: Schema.String, mission: MissionProposalDiff }),
  result: ProposedMission,
  double: ({ mission }) => Effect.succeed({ proposalId: `proposal:${mission.name}`, revision: 1, revised: false })
})

export const ReviseMissionProposalStep = defineStep({
  id: 'reviseMissionProposal',
  kind: 'revise_mission_proposal',
  capability: undefined,
  request: Schema.Struct({ visionId: Schema.String, proposalId: Schema.String, mission: MissionProposalDiff }),
  result: ProposedMission,
  double: ({ proposalId }) => Effect.succeed({ proposalId, revision: 2, revised: true })
})

export const WithdrawMissionProposalStep = defineStep({
  id: 'withdrawMissionProposal',
  kind: 'withdraw_mission_proposal',
  capability: undefined,
  request: Schema.Struct({
    visionId: Schema.String,
    proposalId: Schema.String,
    reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000))
  }),
  result: Schema.Struct({ proposalId: Schema.String, withdrawn: Schema.Boolean }),
  double: ({ proposalId }) => Effect.succeed({ proposalId, withdrawn: true })
})

export const ProposalCommentEntry = Schema.Struct({
  id: Schema.String,
  author: Schema.Literals(['person', 'asker']),
  words: Schema.String,
  createdAt: Schema.String
})

export type ProposalCommentEntry = typeof ProposalCommentEntry.Type

export const ProposalComments = Schema.Struct({
  proposalId: Schema.String,
  comments: Schema.Array(ProposalCommentEntry)
})

export type ProposalComments = typeof ProposalComments.Type

export const ProposalCommentsStep = defineStep({
  id: 'proposalComments',
  kind: 'proposal_comments',
  capability: undefined,
  request: Schema.Struct({ proposalId: Schema.String }),
  result: ProposalComments,
  double: ({ proposalId }) => Effect.succeed({ proposalId, comments: [] })
})

export const ReplyToProposalStep = defineStep({
  id: 'replyToProposal',
  kind: 'reply_to_proposal',
  capability: undefined,
  request: Schema.Struct({
    proposalId: Schema.String,
    words: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000))
  }),
  result: Schema.Struct({ commentId: Schema.String, proposalId: Schema.String }),
  double: ({ proposalId }, step) => Effect.succeed({ commentId: `comment:${step}`, proposalId })
})

/**
 * Reads what the Vision's PM shapes from: `since` is when the last shape its PM recorded read it. Only the Vision's
 * current PM Run may, while its Delivery Owner is in the Workspace and can see the Vision; any other fails with
 * `not_the_pm`.
 */
export const proposalGrounds = (name: string, visionId: string) => ProposalGroundsStep.step(name, { visionId })

/**
 * Records a finished shape of the active Vision, whose grounds were read `at`, as the `since` of its next shape; a
 * shape that fails records nothing, so the next one reads its window too. Only the Vision's current PM Run may.
 */
export const recordProposalRound = (name: string, visionId: string, at: string) =>
  RecordProposalRoundStep.step(name, { visionId, at })

/**
 * Files a mission Proposal for the Vision as its PM, or revises the open one its PM filed with the same name. Only the
 * Vision's current PM Run may; any other fails with `not_the_pm`.
 */
export const proposeMission = (name: string, visionId: string, mission: MissionProposalDiff) =>
  ProposeMissionStep.step(name, { visionId, mission })

/**
 * Revises an open mission Proposal its Vision's PM filed, whichever PM Run filed it. One a person, or another Vision's
 * PM, filed fails with `NotYourProposal`.
 */
export const reviseMissionProposal = (
  name: string,
  visionId: string,
  proposalId: string,
  mission: MissionProposalDiff
) => ReviseMissionProposalStep.step(name, { visionId, proposalId, mission })

/** Withdraws an open mission Proposal its Vision's PM filed, with `reason`; the same authority as revising it. */
export const withdrawMissionProposal = (name: string, visionId: string, proposalId: string, reason: string) =>
  WithdrawMissionProposalStep.step(name, { visionId, proposalId, reason })

/** Reads the comments on an open mission Proposal this Run authored, oldest first; another Run's fails with `NotYourProposal`. */
export const proposalComments = (name: string, proposalId: string) => ProposalCommentsStep.step(name, { proposalId })

/** Posts a comment authored by this Run's PM on an open mission Proposal it authored; another Run's fails with `NotYourProposal` and a decided one with `proposal_not_open`. */
export const replyToProposal = (name: string, proposalId: string, words: string) =>
  ReplyToProposalStep.step(name, { proposalId, words })
