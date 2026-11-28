import * as Schema from 'effect/Schema'
import { AuditEvent } from './audit'
import { Id, Timestamp } from './common'
import { ContextPackResult } from './context-pack'
import { StepAttempt } from './loop'
import { Session } from './session'
import { Task, TaskAsset, TaskDependencyView, TaskLink, TaskMember, TaskThreadEntry } from './task'

export const TaskDetailSnapshot = Schema.Struct({
  source: Schema.Literal('http_snapshot'),
  collection: Schema.Literal('task_detail'),
  scope: Schema.Struct({
    kind: Schema.Literal('task'),
    workspaceId: Id,
    teamId: Schema.optionalKey(Id),
    taskId: Id
  }),
  capturedAt: Timestamp,
  consistency: Schema.Literal('lower_bound'),
  lowerBound: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  isComplete: Schema.Boolean,
  windows: Schema.Struct({
    threadEntries: Schema.Struct({
      limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      returned: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      isComplete: Schema.Boolean
    }),
    links: Schema.Struct({
      limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      returned: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      isComplete: Schema.Boolean
    }),
    assets: Schema.Struct({
      limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      returned: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      isComplete: Schema.Boolean
    }),
    auditEvents: Schema.Struct({
      limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      returned: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      isComplete: Schema.Boolean
    }),
    dependencies: Schema.Struct({
      limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      returned: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      isComplete: Schema.Boolean
    }),
    stepAttempts: Schema.Struct({
      limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      returned: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      isComplete: Schema.Boolean
    }),
    sessions: Schema.Struct({
      limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      returned: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      isComplete: Schema.Boolean
    }),
    members: Schema.Struct({
      limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      returned: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      isComplete: Schema.Boolean
    })
  })
})

export type TaskDetailSnapshot = (typeof TaskDetailSnapshot)['Type']

export const TaskDetailAggregate = Schema.Struct({
  task: Task,
  dependencies: Schema.Array(TaskDependencyView),
  threadEntries: Schema.Array(TaskThreadEntry),
  links: Schema.Array(TaskLink),
  assets: Schema.Array(TaskAsset),
  stepAttempts: Schema.Array(StepAttempt),
  sessions: Schema.Array(Session),
  members: Schema.Array(TaskMember),
  contextPack: Schema.Union([ContextPackResult, Schema.Null]),
  auditEvents: Schema.Array(AuditEvent),
  snapshot: Schema.optionalKey(TaskDetailSnapshot)
})

export type TaskDetailAggregate = (typeof TaskDetailAggregate)['Type']
