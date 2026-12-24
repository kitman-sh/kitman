import * as Schema from 'effect/Schema'
import { Numeric, isWholeNumber } from './schema'
import { Id, Timestamp } from './common'
import {
  Run,
  QuestionStatus,
  StepAttempt,
  StepAttemptAgent,
  StepAttemptExecutionEnvironment,
  StepAttemptStatus,
  LoopStepOutput
} from './loop'
import { ActorType } from './common'
import { RunProjectedStatus } from './projected-status'
import { SessionStatus } from './session'
import { TaskAsset, TaskThreadEntryKind } from './task'

export const TaskExecutionRecordEntryKinds = [
  'session',
  'run',
  'step_attempt',
  'question',
  'task_thread_entry',
  'artefact',
  'task_action'
] as const

const TaskExecutionRecordEntryKind = Schema.Literals(TaskExecutionRecordEntryKinds)

const TaskExecutionRecordThreadEntryRef = Schema.Struct({
  id: Id,
  kind: TaskThreadEntryKind,
  createdAt: Timestamp
})

const TaskExecutionRecordArtefact = Schema.Struct({
  id: Id,
  filename: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  contentType: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  byteSize: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1)),
  status: TaskAsset.fields.status,
  createdAt: Timestamp,
  updatedAt: Timestamp
})

const TaskExecutionRecordSession = Schema.Struct({
  id: Id,
  actorType: ActorType,
  actorId: Id,
  agentIdentityId: Schema.optionalKey(Id),
  status: SessionStatus,
  startedAt: Timestamp,
  endedAt: Schema.optionalKey(Timestamp),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

const TaskExecutionRecordRun = Schema.Struct({
  id: Id,
  sessionId: Schema.optionalKey(Id),
  loopId: Run.fields.loopId,
  resourceVersion: Run.fields.resourceVersion,
  status: Run.fields.status,
  /** As the Run shows now, not when the entry was recorded; left out for a reader who may not read the Run. */
  projectedStatus: Schema.optionalKey(RunProjectedStatus),
  startedAt: Schema.optionalKey(Timestamp),
  completedAt: Schema.optionalKey(Timestamp),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

const TaskExecutionRecordStepAttemptExecution = Schema.Struct({
  agent: Schema.optionalKey(StepAttemptAgent),
  runner: Schema.optionalKey(
    Schema.Struct({
      id: Id
    })
  ),
  harness: Schema.optionalKey(StepAttemptExecutionEnvironment.fields.harness),
  model: Schema.optionalKey(StepAttemptExecutionEnvironment.fields.model)
})

const TaskExecutionRecordStepAttemptOutput = Schema.Struct({
  summary: LoopStepOutput.fields.summary,
  refs: LoopStepOutput.fields.refs,
  metadata: Schema.optionalKey(LoopStepOutput.fields.metadata)
})

export const TaskExecutionRecordStepAttempt = Schema.Struct({
  id: Id,
  sessionId: Schema.optionalKey(Id),
  runId: Id,
  stepSnapshotId: Schema.optionalKey(Id),
  stepKey: StepAttempt.fields.stepKey,
  sequence: StepAttempt.fields.sequence,
  attempt: StepAttempt.fields.attempt,
  retryOfAttemptId: Schema.optionalKey(Id),
  status: StepAttemptStatus,
  inputManifest: StepAttempt.fields.inputManifest,
  execution: TaskExecutionRecordStepAttemptExecution,
  output: Schema.optionalKey(TaskExecutionRecordStepAttemptOutput),
  failureSummary: Schema.optionalKey(StepAttempt.fields.failureSummary),
  reviewEvidence: StepAttempt.fields.reviewEvidence,
  startedAt: Schema.optionalKey(Timestamp),
  completedAt: Schema.optionalKey(Timestamp),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

const TaskExecutionRecordQuestion = Schema.Struct({
  id: Id,
  runId: Id,
  stepKey: StepAttempt.fields.stepKey,
  status: QuestionStatus,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  resolvedAt: Schema.optionalKey(Timestamp)
})

const TaskExecutionRecordTaskAction = Schema.Struct({
  id: Id,
  action: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  actorType: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  actorId: Id
})

/**
 * Stable, authorized references between a timeline entry and the canonical
 * execution evidence it describes. These are identifiers only: callers must
 * use the linked resource's own authorization boundary to inspect it.
 */
const TaskExecutionRecordLinks = Schema.Struct({
  sessionId: Schema.optionalKey(Id),
  runId: Schema.optionalKey(Id),
  stepAttemptId: Schema.optionalKey(Id),
  questionId: Schema.optionalKey(Id),
  taskThreadEntryId: Schema.optionalKey(Id),
  artefactId: Schema.optionalKey(Id),
  taskActionId: Schema.optionalKey(Id)
})

const TaskExecutionRecordEntryBase = {
  id: Id,
  taskId: Id,
  occurredAt: Timestamp,
  links: Schema.optionalKey(TaskExecutionRecordLinks)
}

export const TaskExecutionRecordEntry = Schema.Union([
  Schema.Struct({
    ...TaskExecutionRecordEntryBase,
    kind: Schema.Literal('session'),
    session: TaskExecutionRecordSession
  }),
  Schema.Struct({
    ...TaskExecutionRecordEntryBase,
    kind: Schema.Literal('run'),
    run: TaskExecutionRecordRun
  }),
  Schema.Struct({
    ...TaskExecutionRecordEntryBase,
    kind: Schema.Literal('step_attempt'),
    stepAttempt: TaskExecutionRecordStepAttempt
  }),
  Schema.Struct({
    ...TaskExecutionRecordEntryBase,
    kind: Schema.Literal('question'),
    question: TaskExecutionRecordQuestion
  }),
  Schema.Struct({
    ...TaskExecutionRecordEntryBase,
    kind: Schema.Literal('task_thread_entry'),
    threadEntry: TaskExecutionRecordThreadEntryRef
  }),
  Schema.Struct({
    ...TaskExecutionRecordEntryBase,
    kind: Schema.Literal('artefact'),
    artefact: TaskExecutionRecordArtefact
  }),
  Schema.Struct({
    ...TaskExecutionRecordEntryBase,
    kind: Schema.Literal('task_action'),
    taskAction: TaskExecutionRecordTaskAction
  })
])

const TaskExecutionRecordFreshness = Schema.Struct({
  generatedAt: Timestamp,
  isComplete: Schema.Boolean,
  redactedEntryCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

const TaskExecutionRecordPageInfo = Schema.Struct({
  limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)),
  hasNextPage: Schema.Boolean,
  nextCursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)))
})

export const TaskExecutionRecord = Schema.Struct({
  taskId: Id,
  items: Schema.Array(TaskExecutionRecordEntry),
  pageInfo: TaskExecutionRecordPageInfo,
  freshness: TaskExecutionRecordFreshness
})

export const TaskExecutionRecordQuery = Schema.Struct({
  limit: Schema.optionalKey(
    Numeric.check(isWholeNumber, Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))
  ),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)))
})

type TaskExecutionRecordEntryKind = (typeof TaskExecutionRecordEntryKind)['Type']

type TaskExecutionRecordThreadEntryRef = (typeof TaskExecutionRecordThreadEntryRef)['Type']

type TaskExecutionRecordArtefact = (typeof TaskExecutionRecordArtefact)['Type']

type TaskExecutionRecordSession = (typeof TaskExecutionRecordSession)['Type']

type TaskExecutionRecordRun = (typeof TaskExecutionRecordRun)['Type']

type TaskExecutionRecordStepAttemptExecution = (typeof TaskExecutionRecordStepAttemptExecution)['Type']

type TaskExecutionRecordStepAttemptOutput = (typeof TaskExecutionRecordStepAttemptOutput)['Type']

export type TaskExecutionRecordStepAttempt = (typeof TaskExecutionRecordStepAttempt)['Type']

type TaskExecutionRecordQuestion = (typeof TaskExecutionRecordQuestion)['Type']

type TaskExecutionRecordTaskAction = (typeof TaskExecutionRecordTaskAction)['Type']

type TaskExecutionRecordLinks = (typeof TaskExecutionRecordLinks)['Type']

export type TaskExecutionRecordEntry = (typeof TaskExecutionRecordEntry)['Type']

type TaskExecutionRecordFreshness = (typeof TaskExecutionRecordFreshness)['Type']

type TaskExecutionRecordPageInfo = (typeof TaskExecutionRecordPageInfo)['Type']

export type TaskExecutionRecord = (typeof TaskExecutionRecord)['Type']

export type TaskExecutionRecordQuery = (typeof TaskExecutionRecordQuery)['Type']
