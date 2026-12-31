import * as Schema from 'effect/Schema'
import { ActorType, Id, Timestamp } from './common'
import { PmQuestionKinds, type PmQuestionKind } from './decision-question'
import type { WorkDomain } from './model-routing'

/** Local mirror of `WorkDomains` to avoid a cycle through `model-routing -> loop-layers -> proposal -> decision`. */
const WriteBackDomains = ['frontend', 'design', 'backend', 'devops', 'performance', 'general'] as const

const WriteBackDomain = Schema.Literals(WriteBackDomains)

const _writeBackDomainMatches: (typeof WriteBackDomain)['Type'] extends WorkDomain
  ? WorkDomain extends (typeof WriteBackDomain)['Type']
    ? true
    : never
  : never = true

void _writeBackDomainMatches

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

export const WriteBackKinds = ['mission', 'vision', 'task_replanned', 'task_filed', 'taste_memory_proposed'] as const

export const WriteBackKind = Schema.Literals(WriteBackKinds)

/** A Mission's in/out scope statements, stored on the Mission when written back or inherited from its Proposal. */
export const MissionScope = Schema.Struct({
  in: Schema.Array(Schema.String),
  out: Schema.Array(Schema.String)
})

/** One write-back proposed by the owning PM after a person's Decision settles. */
export const WriteBackItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('mission'),
    /** Only used when a Vision PM targets a specific Mission for `problem`; `promise` and `scope` still require a Decision on that Mission. */
    missionId: Schema.optionalKey(Id),
    problem: Schema.optionalKey(Schema.String),
    scope: Schema.optionalKey(MissionScope),
    promise: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({
    kind: Schema.Literal('vision'),
    description: Schema.String
  }),
  Schema.Struct({
    kind: Schema.Literal('task_replanned'),
    taskId: Id,
    description: Schema.optionalKey(Schema.String),
    acceptanceCriteria: Schema.optionalKey(Schema.Array(Schema.String)),
    toBacklog: Schema.optionalKey(Schema.Boolean)
  }),
  Schema.Struct({
    kind: Schema.Literal('task_filed'),
    /** Only used when a Vision PM chooses which Mission's Backlog receives the Task. */
    missionId: Schema.optionalKey(Id),
    title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
    promise: Schema.String.check(Schema.isMinLength(1)),
    outOfScope: Schema.Array(Schema.String),
    acceptanceCriteria: Schema.Array(Schema.String),
    domain: WriteBackDomain
  }),
  Schema.Struct({
    kind: Schema.Literal('taste_memory_proposed'),
    content: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000))
  })
])

/** One write-back attempt recorded on a Decision: applied with touched ids, or refused with why. */
export const RecordedWriteBack = Schema.Struct({
  kind: WriteBackKind,
  status: Schema.Literals(['applied', 'refused']),
  ids: Schema.Array(Schema.String),
  fields: Schema.optionalKey(Schema.Array(Schema.String)),
  code: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  at: Timestamp
})

export const WriteBack = RecordedWriteBack

/** Marks an overturn Question: the PM Decision it reopens, and the PM's chosen option id (when offered). */
export const QuestionOverturns = Schema.Struct({
  decisionId: Id,
  optionId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)))
})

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
  /** Set when no owning PM was running to write back a person's Decision. */
  noPm: Schema.optionalKey(Schema.Literal(true)),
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

export type WriteBackKind = (typeof WriteBackKind)['Type']

export type MissionScope = (typeof MissionScope)['Type']

export type WriteBackItem = (typeof WriteBackItem)['Type']

export type RecordedWriteBack = (typeof RecordedWriteBack)['Type']

export type WriteBack = (typeof WriteBack)['Type']

export type QuestionOverturns = (typeof QuestionOverturns)['Type']

export type DecisionContent = (typeof DecisionContent)['Type']

export type Decision = (typeof Decision)['Type']

export type DecisionChange = (typeof DecisionChange)['Type']
