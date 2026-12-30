import * as Schema from 'effect/Schema'
import { ActorType, Id, Timestamp } from './common'
import { PmQuestionKinds, type PmQuestionKind } from './decision-question'

export const DecisionStatuses = ['active', 'superseded', 'deprecated'] as const

export const DecisionScopeTypes = ['workspace', 'team', 'task', 'kit', 'mission', 'vision'] as const

export const DecisionChangeOperations = ['create', 'update', 'supersede', 'deprecate'] as const

export const PmAnswerKinds = ['routine', 'taste'] as const

export const PmAnswerKind = Schema.Literals(PmAnswerKinds)

export const DecisionKinds = [...PmQuestionKinds, 'routine'] as const

export const DecisionKind = Schema.Literals(DecisionKinds)

const _decisionKindsMatch: (typeof DecisionKinds)[number] extends PmQuestionKind | (typeof PmAnswerKind)['Type']
  ? true
  : never = true

void _decisionKindsMatch

export const MissionPrecedentParts = ['problem', 'promise', 'scope'] as const

export const MissionPrecedentPart = Schema.Literals(MissionPrecedentParts)

export const Precedent = Schema.Union([
  Schema.Struct({ decision: Id }),
  Schema.Struct({ tasteMemory: Id }),
  Schema.Struct({
    guide: Schema.Struct({
      repoBindingId: Id,
      path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
      section: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))
    })
  }),
  Schema.Struct({
    mission: Schema.Struct({
      missionId: Id,
      part: MissionPrecedentPart
    })
  })
])

export const PmLevels = ['mission', 'vision'] as const

export const PmLevel = Schema.Literals(PmLevels)

export const DecisionChoice = Schema.Struct({
  optionId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))),
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000))
})

export const DecisionChosenBy = Schema.Union([
  Schema.Struct({ person: Id }),
  Schema.Struct({
    pm: Schema.Struct({
      runId: Id,
      level: Schema.optionalKey(PmLevel)
    })
  }),
  Schema.Struct({ unanswered: Schema.Literal(true) }),
  Schema.Struct({ auto: Schema.Literal(true) })
])

export const WriteBack = Schema.Record(Schema.String, Schema.Json)

/** Whether settling this Question records a Decision automatically; `overturn` extends this to skip overturning Questions. */
export const recordsDecision = (question: { readonly id?: string; readonly overturns?: unknown }): boolean =>
  question.overturns == null

export const DecisionStatus = Schema.Literals(DecisionStatuses)

export const DecisionScopeType = Schema.Literals(DecisionScopeTypes)

const DecisionChangeOperation = Schema.Literals(DecisionChangeOperations)

export const DecisionContent = Schema.Struct({
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  decision: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  rationale: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  alternatives: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000))),
  consequences: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)))
})

export const Decision = Schema.Struct({
  id: Id,
  workspaceId: Id,
  scopeType: DecisionScopeType,
  scopeId: Id,
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  status: DecisionStatus,
  decision: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  rationale: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  alternatives: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000))),
  consequences: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000))),
  sourceProposalId: Schema.optionalKey(Id),
  sourceTaskId: Schema.optionalKey(Id),
  supersedesDecisionId: Schema.optionalKey(Id),
  replacesDecisionId: Schema.optionalKey(Id),
  questionId: Schema.optionalKey(Id),
  choice: Schema.optionalKey(DecisionChoice),
  chosenBy: Schema.optionalKey(DecisionChosenBy),
  kind: Schema.optionalKey(DecisionKind),
  precedent: Schema.optionalKey(Precedent),
  writeBacks: Schema.optionalKey(Schema.Array(WriteBack)),
  approvedByActorType: ActorType,
  approvedByActorId: Id,
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export const DecisionChange = Schema.Struct({
  operation: DecisionChangeOperation,
  decisionId: Schema.optionalKey(Id),
  expectedStatus: Schema.optionalKey(DecisionStatus),
  decision: Schema.optionalKey(DecisionContent)
})

export type DecisionStatus = (typeof DecisionStatus)['Type']

export type DecisionScopeType = (typeof DecisionScopeType)['Type']

type DecisionChangeOperation = (typeof DecisionChangeOperation)['Type']

export type PmAnswerKind = (typeof PmAnswerKind)['Type']

export type DecisionKind = (typeof DecisionKind)['Type']

export type MissionPrecedentPart = (typeof MissionPrecedentPart)['Type']

export type Precedent = (typeof Precedent)['Type']

export type PmLevel = (typeof PmLevel)['Type']

export type DecisionChoice = (typeof DecisionChoice)['Type']

export type DecisionChosenBy = (typeof DecisionChosenBy)['Type']

export type WriteBack = (typeof WriteBack)['Type']

export type DecisionContent = (typeof DecisionContent)['Type']

export type Decision = (typeof Decision)['Type']

export type DecisionChange = (typeof DecisionChange)['Type']
