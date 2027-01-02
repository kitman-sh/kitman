import * as Schema from 'effect/Schema'
import { ActorType, Id, Timestamp } from './common'
import { WorkDomain } from './model-routing'
import { TaskProjectedStatus } from './projected-status'
import { TaskKey } from './task-key'

export const TaskStateCategories = [
  'triage',
  'backlog',
  'unstarted',
  'started',
  'completed',
  'canceled',
  'duplicate'
] as const

export const TaskPriorities = ['none', 'urgent', 'high', 'medium', 'low'] as const

export const MaxPlannedPaths = 100

/** Why `path` is not a valid literal repository-relative file path, or `undefined` when it is. */
export const plannedPathProblem = (path: string): string | undefined => {
  if (path.length === 0) return 'Planned path must not be empty'

  if (path.startsWith('/')) return `Planned path "${path}" must be repository-relative, not absolute`

  if (path.endsWith('/')) return `Planned path "${path}" must be a file path, not a directory (no trailing "/")`

  if (path.split('/').includes('..')) return `Planned path "${path}" must not contain a ".." segment`

  if (/[*?[\]{}]/.test(path))
    return `Planned path "${path}" must be a literal file path with no glob characters (* ? [ ] { })`

  return undefined
}

/** A single literal repository-relative file path a ticket expects to change or create. */
export const PlannedPath = Schema.String.check(
  Schema.makeFilter(path => plannedPathProblem(path) ?? true, {
    expected: 'a literal repository-relative file path'
  })
)

export type PlannedPath = (typeof PlannedPath)['Type']

/**
 * Literal repository-relative file paths a plan ticket expects to change or create.
 * At most 100; no absolute paths, `..` segments, trailing `/`, or glob characters (`* ? [ ] { }`).
 */
export const PlannedPaths = Schema.Array(PlannedPath).check(Schema.isMaxLength(MaxPlannedPaths))

export type PlannedPaths = (typeof PlannedPaths)['Type']

export const TaskOrigin = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('manual') }),
  Schema.Struct({
    kind: Schema.Literal('plan_ticket'),
    runId: Schema.String,
    ticketKey: Schema.String,
    /** Plan review passed the ticket, or a person approved it; left out when neither did. */
    planReviewed: Schema.optionalKey(Schema.Boolean)
  }),
  Schema.Struct({ kind: Schema.Literal('launch'), runId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('event'), eventId: Schema.String }),
  /** A Bug Task an alert's investigation made; its repeats find it by fingerprint. */
  Schema.Struct({ kind: Schema.Literal('alert'), fingerprint: Schema.String }),
  /** A follow-up a Run filed for its source Task; one is open at a time per source Task and digest of kind and subject. */
  Schema.Struct({
    kind: Schema.Literal('follow_up'),
    runId: Schema.String,
    sourceTaskId: Schema.String,
    followUpKind: Schema.String,
    digest: Schema.String,
    /** A split-off Task's accepted set: the source Task's criteria it was filed with, never edited. */
    split: Schema.optionalKey(Schema.Struct({ criteria: Schema.Array(Schema.String) }))
  }),
  Schema.Struct({
    kind: Schema.Literal('migrated'),
    previousKeys: Schema.Array(Schema.String),
    formerSourceKind: Schema.String,
    formerSourceUrl: Schema.optionalKey(Schema.String)
  })
])

export const TaskState = Schema.Struct({ id: Id, name: Schema.String, category: Schema.Literals(TaskStateCategories) })

/** A piece of work in a Team, keyed `TEAMKEY-number`. */
export const Task = Schema.Struct({
  id: Id,
  taskKey: TaskKey,
  workspaceId: Id,
  teamId: Id,
  number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  repoBindingId: Schema.optionalKey(Id),
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  description: Schema.optionalKey(Schema.String),
  acceptanceCriteria: Schema.Array(Schema.String),
  promise: Schema.optionalKey(Schema.String),
  outOfScope: Schema.optionalKey(Schema.Array(Schema.String)),
  plannedPaths: Schema.optionalKey(PlannedPaths),
  domain: Schema.optionalKey(WorkDomain),
  state: TaskState,
  projectedStatus: TaskProjectedStatus,
  priority: Schema.Literals(TaskPriorities),
  assigneeId: Schema.optionalKey(Id),
  creator: Schema.Struct({ type: Schema.Literals(['human', 'agent', 'system']), id: Schema.String }),
  origin: TaskOrigin,
  parentId: Schema.optionalKey(Id),
  labels: Schema.Array(Schema.String),
  startedAt: Schema.optionalKey(Timestamp),
  completedAt: Schema.optionalKey(Timestamp),
  canceledAt: Schema.optionalKey(Timestamp),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export const TaskList = Schema.Struct({ items: Schema.Array(Task), nextCursor: Schema.optionalKey(Schema.String) })

/**
 * A member is a person participating in a Task. It deliberately does not
 * identify an execution persona: Agents belong to Loop steps, not Tasks.
 */
export const TaskMemberRoles = ['participant', 'watcher', 'decision_maker'] as const

export const TaskMemberRole = Schema.Literals(TaskMemberRoles)

export const TaskMemberCapabilities = ['read', 'comment', 'answer_question', 'review', 'manage_members'] as const

export const TaskMemberCapability = Schema.Literals(TaskMemberCapabilities)

export const TaskMember = Schema.Struct({
  id: Id,
  taskId: Id,
  workspaceId: Id,
  userId: Id,
  role: TaskMemberRole,
  capabilities: Schema.Array(TaskMemberCapability).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(5),
    Schema.isUnique()
  ),
  createdByActorType: ActorType,
  createdByActorId: Id,
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export const TaskMemberCreate = Schema.Struct({
  userId: Id,
  role: TaskMemberRole,
  capabilities: Schema.Array(TaskMemberCapability).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(5),
    Schema.isUnique()
  )
})

export const TaskMemberList = Schema.Struct({ items: Schema.Array(TaskMember) })

export const TaskMemberDeleteResponse = Schema.Struct({ id: Id })

/** Build order between Tasks, written from tracker blocking relations and from a plan ticket's blockers. */
export const TaskDependency = Schema.Struct({
  id: Id,
  workspaceId: Id,
  teamId: Id,
  taskId: Id,
  blockingTeamId: Id,
  blockingTaskId: Id,
  reason: Schema.optionalKey(Schema.String),
  createdByActorType: ActorType,
  createdByActorId: Id,
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export const TaskDependencyTaskSummary = Schema.Struct({
  redacted: Schema.Literal(false),
  taskId: Id,
  teamId: Schema.optionalKey(Id),
  taskKey: TaskKey,
  title: Schema.String.check(Schema.isMinLength(1)),
  state: TaskState
})

export const TaskDependencyRedactedTask = Schema.Struct({
  redacted: Schema.Literal(true),
  taskId: Schema.optionalKey(Id),
  teamId: Schema.optionalKey(Id)
})

export const TaskDependencyTaskReference = Schema.Union([TaskDependencyTaskSummary, TaskDependencyRedactedTask])

export const TaskDependencyView = Schema.Struct({
  id: Id,
  workspaceId: Id,
  dependentTask: TaskDependencyTaskReference,
  blockingTask: TaskDependencyTaskReference,
  reason: Schema.optionalKey(Schema.String),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export const TaskDependencyList = Schema.Struct({ items: Schema.Array(TaskDependencyView) })

export const TaskThreadEntryKind = Schema.Union([
  Schema.Literal('note'),
  Schema.Literal('question'),
  Schema.Literal('answer'),
  Schema.Literal('decision'),
  Schema.Literal('blocker'),
  Schema.Literal('finding'),
  Schema.Literal('handoff'),
  Schema.Literal('test_result'),
  Schema.Literal('file_reference'),
  Schema.Literal('status_change'),
  Schema.Literal('assignment_change'),
  Schema.Literal('link'),
  Schema.Literal('change_request_review')
])

export const TaskThreadEntrySessionSummary = Schema.Struct({
  id: Id,
  actorType: ActorType,
  agentIdentityId: Schema.optionalKey(Id),
  agentName: Schema.optionalKey(Schema.String),
  runtimeProfile: Schema.optionalKey(Schema.String),
  modelProvider: Schema.optionalKey(Schema.String),
  modelName: Schema.optionalKey(Schema.String),
  modelId: Schema.optionalKey(Schema.String),
  startedAt: Timestamp
})

export const TaskThreadReactions = [
  'thumbs_up',
  'thumbs_down',
  'heart',
  'laugh',
  'hooray',
  'confused',
  'eyes',
  'rocket'
] as const

export const TaskThreadReaction = Schema.Literals(TaskThreadReactions)

export const TaskThreadEntryReaction = Schema.Struct({
  reaction: TaskThreadReaction,
  /** Who reacted, earliest first; one each. */
  actors: Schema.Array(Schema.Struct({ actorType: ActorType, actorId: Id }))
})

/** Adds or removes the actor's own reaction. */
export const TaskThreadReactionSet = Schema.Struct({ reaction: TaskThreadReaction, reacted: Schema.Boolean })

export const TaskThreadEntry = Schema.Struct({
  id: Id,
  workspaceId: Id,
  taskId: Id,
  sessionId: Schema.optionalKey(Id),
  sourceSession: Schema.optionalKey(TaskThreadEntrySessionSummary),
  replyToEntryId: Schema.optionalKey(Id),
  kind: TaskThreadEntryKind,
  content: Schema.String.check(Schema.isMinLength(1)),
  metadata: Schema.Record(Schema.String, Schema.Unknown),
  actorType: ActorType,
  actorId: Id,
  delegatedByUserId: Schema.optionalKey(Id),
  createdAt: Timestamp,
  /** Left out while nobody has reacted. */
  reactions: Schema.optionalKey(Schema.Array(TaskThreadEntryReaction))
})

export const TaskThreadEntryCreate = Schema.Struct({
  kind: TaskThreadEntryKind,
  content: Schema.String.check(Schema.isMinLength(1)),
  replyToEntryId: Schema.optionalKey(Id),
  sessionId: Schema.optionalKey(Id),
  metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
})

export const TaskThreadEntryList = Schema.Struct({
  items: Schema.Array(TaskThreadEntry),
  nextCursor: Schema.optionalKey(Schema.String)
})

export const TaskLink = Schema.Struct({
  id: Id,
  workspaceId: Id,
  taskId: Id,
  kind: Schema.String.check(Schema.isMinLength(1)),
  url: Schema.String.check(Schema.isMinLength(1)),
  title: Schema.optionalKey(Schema.String),
  provider: Schema.optionalKey(Schema.String),
  externalId: Schema.optionalKey(Schema.String),
  metadata: Schema.Record(Schema.String, Schema.Unknown),
  createdByActorType: ActorType,
  createdByActorId: Id,
  createdAt: Timestamp
})

export const TaskLinkCreate = Schema.Struct({
  kind: Schema.String.check(Schema.isMinLength(1)),
  url: Schema.String.check(Schema.isMinLength(1)),
  title: Schema.optionalKey(Schema.String),
  provider: Schema.optionalKey(Schema.String),
  externalId: Schema.optionalKey(Schema.String),
  metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
})

export const TaskLinkList = Schema.Struct({ items: Schema.Array(TaskLink) })

export const TaskAssetStatuses = ['pending', 'available', 'deleted'] as const

const TaskAssetStatus = Schema.Literals(TaskAssetStatuses)

export const TaskAsset = Schema.Struct({
  id: Id,
  workspaceId: Id,
  taskId: Id,
  sessionId: Schema.optionalKey(Id),
  filename: Schema.String.check(Schema.isMinLength(1)),
  contentType: Schema.String.check(Schema.isMinLength(1)),
  byteSize: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1)),
  checksumSha256: Schema.String.check(Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u'))),
  description: Schema.optionalKey(Schema.String),
  status: TaskAssetStatus,
  createdByActorType: ActorType,
  createdByActorId: Id,
  delegatedByUserId: Schema.optionalKey(Id),
  deletedAt: Schema.optionalKey(Timestamp),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export const TaskAssetCreate = Schema.Struct({
  filename: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  contentType: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  byteSize: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1)),
  checksumSha256: Schema.String.check(Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u'))),
  sessionId: Schema.optionalKey(Id),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000)))
})

const TaskAssetUrl = Schema.Struct({
  method: Schema.Union([Schema.Literal('PUT'), Schema.Literal('GET')]),
  url: Schema.String.check(Schema.isMinLength(1)),
  expiresAt: Timestamp,
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
})

export const TaskAssetUploadResponse = Schema.Struct({
  asset: TaskAsset,
  upload: TaskAssetUrl
})

export const TaskAssetDownloadUrlResponse = Schema.Struct({
  download: TaskAssetUrl
})

export const TaskAssetCompleteResponse = Schema.Struct({ asset: TaskAsset })

export const TaskAssetDeleteResponse = Schema.Struct({ deleted: Schema.Literal(true) })

export const TaskAssetList = Schema.Struct({
  items: Schema.Array(TaskAsset),
  nextCursor: Schema.optionalKey(Schema.String)
})

export type Task = (typeof Task)['Type']

export type TaskMemberRole = (typeof TaskMemberRole)['Type']

export type TaskMemberCapability = (typeof TaskMemberCapability)['Type']

export type TaskMember = (typeof TaskMember)['Type']

export type TaskMemberCreate = (typeof TaskMemberCreate)['Type']

export type TaskMemberList = (typeof TaskMemberList)['Type']

export type TaskMemberDeleteResponse = (typeof TaskMemberDeleteResponse)['Type']

export type TaskList = (typeof TaskList)['Type']

export type TaskDependency = (typeof TaskDependency)['Type']

export type TaskDependencyTaskSummary = (typeof TaskDependencyTaskSummary)['Type']

export type TaskDependencyRedactedTask = (typeof TaskDependencyRedactedTask)['Type']

export type TaskDependencyTaskReference = (typeof TaskDependencyTaskReference)['Type']

export type TaskDependencyView = (typeof TaskDependencyView)['Type']

export type TaskDependencyList = (typeof TaskDependencyList)['Type']

export type TaskThreadEntryKind = (typeof TaskThreadEntryKind)['Type']

export type TaskThreadEntrySessionSummary = (typeof TaskThreadEntrySessionSummary)['Type']

export type TaskThreadEntry = (typeof TaskThreadEntry)['Type']

export type TaskThreadEntryCreate = (typeof TaskThreadEntryCreate)['Type']

export type TaskThreadReaction = (typeof TaskThreadReaction)['Type']

export type TaskThreadEntryReaction = (typeof TaskThreadEntryReaction)['Type']

export type TaskThreadReactionSet = (typeof TaskThreadReactionSet)['Type']

export type TaskThreadEntryList = (typeof TaskThreadEntryList)['Type']

export type TaskLink = (typeof TaskLink)['Type']

export type TaskLinkCreate = (typeof TaskLinkCreate)['Type']

export type TaskLinkList = (typeof TaskLinkList)['Type']

type TaskAssetStatus = (typeof TaskAssetStatus)['Type']

export type TaskAsset = (typeof TaskAsset)['Type']

export type TaskAssetCreate = (typeof TaskAssetCreate)['Type']

export type TaskAssetUploadResponse = (typeof TaskAssetUploadResponse)['Type']

export type TaskAssetDownloadUrlResponse = (typeof TaskAssetDownloadUrlResponse)['Type']

export type TaskAssetCompleteResponse = (typeof TaskAssetCompleteResponse)['Type']

export type TaskAssetDeleteResponse = (typeof TaskAssetDeleteResponse)['Type']

export type TaskAssetList = (typeof TaskAssetList)['Type']

export type TaskOrigin = (typeof TaskOrigin)['Type']

export type TaskState = (typeof TaskState)['Type']

export type TaskStateCategory = (typeof TaskStateCategories)[number]

export type TaskPriority = (typeof TaskPriorities)[number]
