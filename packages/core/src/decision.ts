import * as Schema from 'effect/Schema'
import { ActorType, Id, Timestamp } from './common'

export const DecisionStatuses = ['active', 'superseded', 'deprecated'] as const

const DecisionScopeTypes = ['workspace', 'team', 'task', 'kit'] as const

export const DecisionChangeOperations = ['create', 'update', 'supersede', 'deprecate'] as const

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

export type DecisionContent = (typeof DecisionContent)['Type']

export type Decision = (typeof Decision)['Type']

export type DecisionChange = (typeof DecisionChange)['Type']
