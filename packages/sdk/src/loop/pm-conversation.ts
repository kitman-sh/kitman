import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { ActionEntry } from './action'
import { defineStep } from './host-step'
import { GroundsMeasure, GroundsProposal } from './pm-proposals'

/** Accepted Memory about the subject: its standing orders. */
export const ConversationMemory = Schema.Struct({ id: Schema.String, content: Schema.String })

/**
 * The PM that drives the subject as its starter may see it: off, or the Run that drives it and the first page of its
 * actions, newest first, as `pm show` gives them.
 */
export const ConversationPm = Schema.Struct({
  state: Schema.Literals(['off', 'running', 'paused']),
  runId: Schema.optionalKey(Schema.String),
  /** `fact` as it was journaled, so a kind this SDK does not know still reads. */
  actions: Schema.Array(Schema.Struct({ ...ActionEntry.fields, fact: Schema.optionalKey(Schema.Json) }))
})

export type ConversationPm = typeof ConversationPm.Type

export const VisionConversation = Schema.TaggedStruct('Vision', {
  vision: Schema.Struct({ id: Schema.String, name: Schema.String, status: Schema.String }),
  measures: Schema.Array(GroundsMeasure),
  memories: Schema.Array(ConversationMemory),
  pm: ConversationPm,
  proposals: Schema.Array(GroundsProposal)
})

export const MissionConversation = Schema.TaggedStruct('Mission', {
  mission: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    status: Schema.String,
    promise: Schema.optionalKey(Schema.String)
  }),
  /** The Vision it serves, hidden when its starter may not see it; none for a standalone Mission. */
  vision: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({ id: Schema.String, name: Schema.String }),
      Schema.Struct({ hidden: Schema.Literal(true) })
    ])
  ),
  tasks: Schema.Array(Schema.Struct({ key: Schema.String, title: Schema.String, state: Schema.String })),
  memories: Schema.Array(ConversationMemory),
  /** Its Vision's PM, with its Child Run's actions for it, or its own PM when standalone. */
  pm: ConversationPm
})

/** What a conversation with a Vision's or Mission's PM starts from. */
export const PmConversationGrounds = Schema.Union([VisionConversation, MissionConversation])

export type PmConversationGrounds = typeof PmConversationGrounds.Type

export const PmConversationSubject = Schema.Union([
  Schema.Struct({ visionId: Schema.String }),
  Schema.Struct({ missionId: Schema.String })
])

export type PmConversationSubject = typeof PmConversationSubject.Type

export const PmConversationGroundsStep = defineStep({
  id: 'pmConversationGrounds',
  kind: 'pm_conversation_grounds',
  capability: undefined,
  request: PmConversationSubject,
  result: PmConversationGrounds,
  double: subject =>
    Effect.succeed(
      'visionId' in subject
        ? {
            _tag: 'Vision' as const,
            vision: { id: subject.visionId, name: subject.visionId, status: 'active' },
            measures: [],
            memories: [],
            pm: { state: 'off' as const, actions: [] },
            proposals: []
          }
        : {
            _tag: 'Mission' as const,
            mission: { id: subject.missionId, name: subject.missionId, status: 'active' },
            tasks: [],
            memories: [],
            pm: { state: 'off' as const, actions: [] }
          }
    )
})

/**
 * Reads what a conversation with the PM of a Vision or a Mission starts from, as the Run's Delivery Owner may see it;
 * a subject they cannot see fails with not_found.
 */
export const pmConversationGrounds = (name: string, subject: PmConversationSubject) =>
  PmConversationGroundsStep.step(name, subject)
