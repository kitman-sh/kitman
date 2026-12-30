import * as Schema from 'effect/Schema'
import { ActorType, Id, Timestamp } from './common'
import {
  DecisionOption,
  DecisionOptionId,
  QuestionBlock,
  tableCellMaxLength,
  type TableBlock as TableBlockSchema
} from './decision-question'
import { DecisionRef } from './decision-ref'
import { PersonsDecision } from './persons-decision'
import { Proposal, ProposalSafeString, type ProposalRevision } from './proposal'
import { Answer, AnswerSchemaJson } from './question-answer'
import type { JsonValue } from './runtime-type'

export const noRecommendationGiven = 'No recommendation given'

export const ProposalDecisionAction = Schema.Literals(['accept', 'reject'])

export type ProposalDecisionAction = (typeof ProposalDecisionAction)['Type']

export const MissionDraftDecisionAction = Schema.Literals(['approve', 'edit', 'discard'])

export type MissionDraftDecisionAction = (typeof MissionDraftDecisionAction)['Type']

/** A Proposal's or draft's recommendation: its author's, or none with `informationOnly: false`. */
export const ProposalDecisionRecommendation = Schema.Union([
  Schema.Struct({ option: DecisionOptionId, why: Schema.String }),
  Schema.Struct({ value: Schema.Json, why: Schema.String }),
  Schema.Struct({ informationOnly: Schema.Literal(false), why: Schema.String })
])

export type ProposalDecisionRecommendation = (typeof ProposalDecisionRecommendation)['Type']

/** A Proposal or Mission Update draft read as a decision for a person to act on. */
export const ProposalDecisionView = Schema.Struct({
  ref: DecisionRef,
  question: Schema.String,
  options: Schema.Array(DecisionOption),
  answerSchema: AnswerSchemaJson,
  recommendation: ProposalDecisionRecommendation,
  blocks: Schema.Array(QuestionBlock),
  acceptsDrafts: Schema.Literal(false),
  askerWriting: Schema.Boolean,
  canDecide: Schema.optionalKey(Schema.Boolean),
  status: Schema.optionalKey(Schema.String)
})

export type ProposalDecisionView = (typeof ProposalDecisionView)['Type']

export const ProposalDecisionInput = Schema.Struct({
  ...PersonsDecision.fields,
  decision: ProposalDecisionAction,
  revisionId: Schema.optionalKey(Id),
  teamId: Schema.optionalKey(Id),
  reason: Schema.optionalKey(ProposalSafeString)
})

export type ProposalDecisionInput = (typeof ProposalDecisionInput)['Type']

export const ProposalDecisionResult = Schema.Struct({
  proposal: Proposal,
  decision: ProposalDecisionAction,
  revisionId: Id,
  missionId: Schema.optionalKey(Id),
  applicationId: Schema.optionalKey(Id),
  reason: Schema.optionalKey(ProposalSafeString)
})

export type ProposalDecisionResult = (typeof ProposalDecisionResult)['Type']

export const ProposalMessageAuthor = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('person'), userId: Id }),
  Schema.Struct({ kind: Schema.Literal('asker'), runId: Id, visionId: Schema.optionalKey(Id) }),
  Schema.Struct({ kind: Schema.Literal('actor'), actorType: ActorType, actorId: Id })
])

export type ProposalMessageAuthor = (typeof ProposalMessageAuthor)['Type']

export const ProposalMessage = Schema.Struct({
  id: Id,
  proposalId: Id,
  revisionId: Schema.optionalKey(Id),
  author: ProposalMessageAuthor,
  words: Schema.String,
  createdAt: Timestamp
})

export type ProposalMessage = (typeof ProposalMessage)['Type']

export const ProposalMessagePage = Schema.Struct({
  items: Schema.Array(ProposalMessage),
  nextCursor: Schema.optionalKey(Schema.String)
})

export type ProposalMessagePage = (typeof ProposalMessagePage)['Type']

export const ProposalReplyCreate = Schema.Struct({
  words: ProposalSafeString.check(Schema.isPattern(new RegExp('\\S', 'u'))),
  revisionId: Schema.optionalKey(Id)
})

export type ProposalReplyCreate = (typeof ProposalReplyCreate)['Type']

export type ProposalRecommendationInput =
  | { readonly option: ProposalDecisionAction | MissionDraftDecisionAction; readonly why: string }
  | { readonly value: JsonValue; readonly why: string }

export type ProposalDecisionViewer = {
  readonly userId?: string
  readonly canDecide?: boolean
}

export type ProposalDecisionProposalInput = {
  readonly kind?: 'proposal'
  readonly proposal: Proposal
  readonly revision?: ProposalRevision
  readonly recommendation?: ProposalRecommendationInput
  /** The Vision's name for a mission Proposal's question ("Accept Mission <name> for <Vision>?"). */
  readonly visionName?: string
  /** Display names for Vision measures referenced by `mission.measureIds`. */
  readonly measureNames?: Readonly<Record<string, string>>
  /** Latest `decision.asker_writing` state recorded for the Proposal's decision ref. */
  readonly askerWriting?: boolean
}

export type MissionDraftDrafter =
  | { readonly kind: 'person'; readonly userId: string }
  | { readonly kind: 'agent'; readonly agent: string; readonly runId?: string }

export type MissionDraftDecisionData = {
  readonly id: string
  readonly projectId: string
  readonly health: 'on_track' | 'at_risk' | 'off_track'
  readonly note: string
  readonly draftedBy: MissionDraftDrafter
  readonly writtenFrom?: { readonly runs: number; readonly taskChanges: number; readonly since?: string }
  readonly draftedAt?: string
}

export type ProposalDecisionDraftInput = {
  readonly kind: 'mission_draft'
  readonly draft: MissionDraftDecisionData
  readonly missionName?: string
  readonly recommendation?: ProposalRecommendationInput
  readonly askerWriting?: boolean
}

export type ProposalDecisionSource = ProposalDecisionProposalInput | ProposalDecisionDraftInput

const rejectAnswerSchema = Answer.describe(
  Answer.struct({
    decision: Answer.literal('reject'),
    reason: Answer.string({ minLength: 1, maxLength: 4000 })
  }),
  'Reject with a reason'
)

const editDraftAnswerSchema = Answer.describe(
  Answer.struct({
    decision: Answer.literal('edit'),
    note: Answer.string({ minLength: 1, maxLength: 10000 }),
    health: Answer.optional(
      Answer.union(Answer.literal('on_track'), Answer.literal('at_risk'), Answer.literal('off_track'))
    )
  }),
  'Edit the draft note before posting'
)

const cell = (value: string) =>
  value.length <= tableCellMaxLength ? value : `${value.slice(0, tableCellMaxLength - 1)}…`

type TableBlock = (typeof TableBlockSchema)['Type']

const tableBlock = (columns: readonly string[], rows: readonly (readonly string[])[]): TableBlock => ({
  kind: 'table',
  columns: columns.map(cell),
  rows: rows.map(row => row.map(cell))
})

const recommendationOf = (recommendation?: ProposalRecommendationInput): ProposalDecisionRecommendation =>
  recommendation ?? { informationOnly: false, why: noRecommendationGiven }

const proposalQuestion = (proposal: Proposal, input: ProposalDecisionProposalInput) => {
  if (proposal.target.type === 'memory') return 'Accept this Memory?'

  if (proposal.target.type === 'mission') {
    const name = input.revision?.payload.mission?.name ?? proposal.title
    const visionName = input.visionName?.trim()

    return visionName !== undefined && visionName !== ''
      ? `Accept Mission ${name} for ${visionName}?`
      : `Accept Mission ${name}?`
  }

  return `Accept ${proposal.title}?`
}

const proposalOptions = (proposal: Proposal): readonly DecisionOption[] => {
  if (proposal.target.type === 'memory')
    return [
      {
        id: 'accept',
        label: 'Accept',
        consequence: 'Accepts this Memory so it is saved for future work.',
        action: 'Accept'
      },
      {
        id: 'reject',
        label: 'Reject',
        consequence: 'Rejects this Memory Proposal and records your reason.',
        action: 'Reject'
      }
    ]

  if (proposal.target.type === 'mission')
    return [
      {
        id: 'accept',
        label: 'Accept',
        consequence: 'Accepts and creates this planned Mission under the Vision.',
        action: 'Accept'
      },
      {
        id: 'reject',
        label: 'Reject',
        consequence: 'Rejects this mission Proposal and records your reason.',
        action: 'Reject'
      }
    ]

  return [
    {
      id: 'accept',
      label: 'Accept',
      consequence: 'Approves and applies this Proposal.',
      action: 'Accept'
    },
    {
      id: 'reject',
      label: 'Reject',
      consequence: 'Rejects this Proposal and records your reason.',
      action: 'Reject'
    }
  ]
}

const proposalBlocks = (input: ProposalDecisionProposalInput): readonly TableBlock[] => {
  const { proposal, revision } = input
  const blocks: TableBlock[] = []
  const mission = revision?.payload.mission
  const sections = revision?.renderedDiff.sections ?? []

  if (sections.length > 0) {
    blocks.push(
      tableBlock(
        ['Field', 'Before', 'After', 'Risk'],
        sections.map(section => [section.title, section.beforeSummary ?? '', section.afterSummary ?? '', section.risk])
      )
    )
  } else if (mission !== undefined) {
    const rows: string[][] = [
      ['Name', '', mission.name, proposal.riskLevel],
      ['Promise', '', mission.promise, proposal.riskLevel],
      ['Rank', '', String(mission.rank), proposal.riskLevel],
      ['Team', '', mission.teamId, proposal.riskLevel]
    ]

    if (mission.targetDate !== undefined) rows.push(['Target date', '', mission.targetDate, proposal.riskLevel])

    blocks.push(tableBlock(['Field', 'Before', 'After', 'Risk'], rows))
  } else {
    const after = revision?.renderedDiff.summary ?? proposal.summary

    blocks.push(
      tableBlock(
        ['Field', 'Before', 'After', 'Risk'],
        [[revision?.renderedDiff.title ?? proposal.title, '', after, proposal.riskLevel]]
      )
    )
  }

  if (proposal.target.type === 'mission' && mission !== undefined) {
    const scopeRows: string[][] = [
      ...mission.scope.in.map(item => ['In', item]),
      ...mission.scope.out.map(item => ['Out', item])
    ]

    if (scopeRows.length > 0) blocks.push(tableBlock(['Scope', 'Item'], scopeRows))

    blocks.push(tableBlock(['Section', 'Detail'], [['Rationale', mission.rationale]]))

    if (mission.measureIds.length > 0) {
      blocks.push(
        tableBlock(
          ['Measure', 'Id'],
          mission.measureIds.map(id => [input.measureNames?.[id] ?? id, id])
        )
      )
    }
  }

  return blocks
}

const draftBlocks = (draft: MissionDraftDecisionData): readonly TableBlock[] => {
  const draftedBy = draft.draftedBy.kind === 'agent' ? draft.draftedBy.agent : draft.draftedBy.userId

  const rows: string[][] = [
    ['Health', draft.health],
    ['Note', draft.note],
    ['Drafted by', draftedBy]
  ]

  if (draft.writtenFrom !== undefined) {
    rows.push(['Written from', `${draft.writtenFrom.runs} runs, ${draft.writtenFrom.taskChanges} task changes`])
  }

  return [tableBlock(['Field', 'Value'], rows)]
}

/** Composes a Proposal or Mission Update draft waiting on a person into the decision schema. */
export const proposalDecision = (
  input: ProposalDecisionSource,
  viewer?: ProposalDecisionViewer
): ProposalDecisionView => {
  const shared = {
    acceptsDrafts: false as const,
    askerWriting: input.askerWriting ?? false,
    ...(viewer?.canDecide === undefined ? undefined : { canDecide: viewer.canDecide })
  }

  if (input.kind === 'mission_draft') {
    const name = input.missionName?.trim()

    return {
      ref: { ref: 'proposal', id: input.draft.id },
      question: name !== undefined && name !== '' ? `Post this update for ${name}?` : 'Post this Mission update?',
      options: [
        { id: 'approve', label: 'Approve', consequence: 'Posts this draft update as written.', action: 'Approve' },
        { id: 'edit', label: 'Edit', consequence: 'Posts this update with your edited note.', action: 'Edit' },
        {
          id: 'discard',
          label: 'Discard',
          consequence: 'Discards this draft without posting an update.',
          action: 'Discard'
        }
      ],
      answerSchema: editDraftAnswerSchema,
      recommendation: recommendationOf(input.recommendation),
      blocks: draftBlocks(input.draft),
      ...shared
    }
  }

  const { proposal } = input

  return {
    ref: { ref: 'proposal', id: proposal.id },
    question: proposalQuestion(proposal, input),
    options: proposalOptions(proposal),
    answerSchema: rejectAnswerSchema,
    recommendation: recommendationOf(input.recommendation),
    blocks: proposalBlocks(input),
    status: proposal.status,
    ...shared
  }
}
