import * as Schema from 'effect/Schema'
import { guard } from './schema'
import type { JsonValue } from './runtime-type'
import { RunnerOwnership } from './runner'
import { ActorType, Id, Timestamp } from './common'
import { AskerWritingState, DecisionRef } from './decision-ref'
import { scanDurableSurface, type DurableSurfaceScanOptions } from './redaction'

const LiveScopeKind = Schema.Union([
  Schema.Literal('workspace'),
  Schema.Literal('team'),
  Schema.Literal('task'),
  Schema.Literal('session'),
  Schema.Literal('step_attempt'),
  Schema.Literal('memory'),
  Schema.Literal('context_pack'),
  Schema.Literal('user'),
  Schema.Literal('decision')
])

const WorkspaceLiveScope = Schema.Struct({
  kind: Schema.Literal('workspace'),
  workspaceId: Id
})

/** A Team's Tasks, Runs and work context; whoever can see the Team may subscribe. */
const TeamLiveScope = Schema.Struct({
  kind: Schema.Literal('team'),
  workspaceId: Id,
  teamId: Id
})

const TaskLiveScope = Schema.Struct({
  kind: Schema.Literal('task'),
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  taskId: Id
})

const SessionLiveScope = Schema.Struct({
  kind: Schema.Literal('session'),
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  taskId: Id,
  sessionId: Id
})

const StepAttemptLiveScope = Schema.Struct({
  kind: Schema.Literal('step_attempt'),
  workspaceId: Id,
  stepAttemptId: Id
})

const MemoryLiveScope = Schema.Struct({
  kind: Schema.Literal('memory'),
  workspaceId: Id,
  memoryId: Id,
  teamId: Schema.optionalKey(Id),
  taskId: Schema.optionalKey(Id)
})

const ContextPackLiveScope = Schema.Struct({
  kind: Schema.Literal('context_pack'),
  workspaceId: Id,
  contextPackId: Id,
  teamId: Schema.optionalKey(Id),
  taskId: Schema.optionalKey(Id)
})

/** A person's own events, such as their Notifications; only that person may subscribe. */
const UserLiveScope = Schema.Struct({
  kind: Schema.Literal('user'),
  workspaceId: Id,
  userId: Id
})

/** One decision's conversation; whoever may see the decision may subscribe. */
const DecisionLiveScope = Schema.Struct({
  kind: Schema.Literal('decision'),
  workspaceId: Id,
  decision: DecisionRef
})

export const LiveScope = Schema.Union([
  WorkspaceLiveScope,
  TeamLiveScope,
  TaskLiveScope,
  SessionLiveScope,
  StepAttemptLiveScope,
  MemoryLiveScope,
  ContextPackLiveScope,
  UserLiveScope,
  DecisionLiveScope
])

/** A cursor is an opaque server-owned value. Clients may store and echo it, but must not decode it. */
export const LiveCursor = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))

export const LiveMaxSerializedBytes = 64 * 1024

const LiveFrameSequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1_000_000_000))

const LiveEntityVersion = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))

const LiveClientMutationId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(128),
  Schema.isPattern(new RegExp('^[A-Za-z0-9._:-]+$', 'u'))
)

const LiveEventOperation = Schema.Union([
  Schema.Literal('created'),
  Schema.Literal('updated'),
  Schema.Literal('deleted'),
  Schema.Literal('status_changed'),
  Schema.Literal('assignment_changed'),
  Schema.Literal('moved'),
  Schema.Literal('heartbeat'),
  Schema.Literal('access_changed'),
  Schema.Literal('resolved'),
  Schema.Literal('approved'),
  Schema.Literal('rejected'),
  Schema.Literal('completed'),
  Schema.Literal('claimed'),
  Schema.Literal('failed'),
  Schema.Literal('invalidated'),
  Schema.Literal('opened'),
  Schema.Literal('closed'),
  Schema.Literal('changed'),
  Schema.Literal('promoted'),
  Schema.Literal('waived'),
  Schema.Literal('available'),
  Schema.Literal('removed'),
  Schema.Literal('lease_changed'),
  Schema.Literal('step_changed'),
  Schema.Literal('message_created'),
  Schema.Literal('acknowledged')
])

/** The read keys an event makes stale, such as `task:<id>` (ADR-0056). */
const LiveInvalidationKeys = Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300))).check(
  Schema.isMaxLength(20)
)

const LiveSafeStatus = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))

const LiveSafeName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))

const LiveSafeReason = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))

const LiveSafeSummary = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(LiveMaxSerializedBytes))

const LiveChangedFields = Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))).check(
  Schema.isMaxLength(40)
)

const LivePayloadBase = {
  operation: LiveEventOperation,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  entityVersion: Schema.optionalKey(LiveEntityVersion),
  clientMutationId: Schema.optionalKey(LiveClientMutationId)
}

export const LivePayloadKinds = [
  'task',
  'task_dependency',
  'task_detail',
  'session',
  'step_attempt',
  'run_event',
  'run_message',
  'run_result',
  'loop',
  'run',
  'run_file',
  'loop_change',
  'approval',
  'runner',
  'runner_replica',
  'work_unit',
  'selector',
  'access',
  'notification',
  'task_types',
  'task_delivery',
  'task_settings',
  'decision_asker_writing',
  'decision_message',
  'decision_inbox',
  'pairing',
  'change_request'
] as const

const LivePayloadKind = Schema.Literals(LivePayloadKinds)

const TaskLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('task'),
  ...LivePayloadBase,
  taskId: Id,
  title: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))),
  status: Schema.optionalKey(LiveSafeStatus),
  fromStatus: Schema.optionalKey(LiveSafeStatus),
  toStatus: Schema.optionalKey(LiveSafeStatus),
  from: Schema.optionalKey(LiveSafeStatus),
  to: Schema.optionalKey(LiveSafeStatus),
  changedFields: Schema.optionalKey(LiveChangedFields)
})

const TaskDependencyLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('task_dependency'),
  ...LivePayloadBase,
  dependencyId: Id,
  dependentTaskId: Id,
  blockingTaskId: Schema.optionalKey(Id),
  reason: Schema.optionalKey(LiveSafeReason),
  redacted: Schema.optionalKey(Schema.Boolean)
})

const TaskDetailLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('task_detail'),
  ...LivePayloadBase,
  taskId: Schema.optionalKey(Id),
  detailKind: Schema.Union([
    Schema.Literal('relation'),
    Schema.Literal('thread_entry'),
    Schema.Literal('link'),
    Schema.Literal('asset'),
    Schema.Literal('memory'),
    Schema.Literal('context_pack')
  ]),
  detailId: Id,
  detailOperation: Schema.Union([
    Schema.Literal('created'),
    Schema.Literal('updated'),
    Schema.Literal('deleted'),
    Schema.Literal('available'),
    Schema.Literal('invalidated')
  ]),
  summary: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)))
})

const SessionLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('session'),
  ...LivePayloadBase,
  sessionId: Id,
  taskId: Schema.optionalKey(Id),
  status: Schema.optionalKey(LiveSafeStatus),
  summary: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)))
})

const StepAttemptLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('step_attempt'),
  ...LivePayloadBase,
  stepAttemptId: Id,
  taskId: Schema.optionalKey(Id),
  sessionId: Schema.optionalKey(Id),
  status: Schema.optionalKey(LiveSafeStatus),
  runtimeKind: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
  commandId: Schema.optionalKey(Id)
})

const RunEventLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('run_event'),
  ...LivePayloadBase,
  runEventId: Id,
  stepAttemptId: Schema.optionalKey(Id),
  runId: Schema.optionalKey(Id),
  eventKind: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  status: Schema.optionalKey(LiveSafeStatus),
  sequence: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  summary: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)))
})

export const RunMessageLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('run_message'),
  ...LivePayloadBase,
  runMessageId: Id,
  senderRunId: Id,
  recipientRunId: Schema.optionalKey(Id),
  runId: Schema.optionalKey(Id),
  messageKind: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  sequence: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  summary: Schema.optionalKey(LiveSafeSummary)
})

export const RunResultLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('run_result'),
  ...LivePayloadBase,
  runResultId: Id,
  runId: Schema.optionalKey(Id),
  stepAttemptId: Schema.optionalKey(Id),
  outcome: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  summary: Schema.optionalKey(LiveSafeSummary),
  evidenceCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100)))
})

const LoopLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('loop'),
  ...LivePayloadBase,
  loopId: Id,
  name: Schema.optionalKey(LiveSafeName),
  status: Schema.optionalKey(LiveSafeStatus),
  version: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)))
})

const RunLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('run'),
  ...LivePayloadBase,
  runId: Id,
  loopId: Schema.optionalKey(Id),
  status: Schema.optionalKey(LiveSafeStatus),
  stepKey: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))),
  stepAttemptId: Schema.optionalKey(Id),
  sequence: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
})

/** A Run File's status; its name, key and bytes stay in its read. */
const RunFileLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('run_file'),
  ...LivePayloadBase,
  runId: Id,
  runFileId: Id,
  status: Schema.Literals(['uploading', 'available', 'refused', 'rejected', 'removed'])
})

const LoopChangeLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('loop_change'),
  ...LivePayloadBase,
  loopChangeId: Id,
  loopId: Schema.optionalKey(Id),
  status: Schema.optionalKey(LiveSafeStatus),
  changeKind: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
  version: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)))
})

const ApprovalLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('approval'),
  ...LivePayloadBase,
  approvalId: Id,
  subjectId: Schema.optionalKey(Id),
  status: Schema.optionalKey(
    Schema.Union([Schema.Literal('pending'), Schema.Literal('approved'), Schema.Literal('rejected')])
  ),
  decision: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)))
})

const RunnerLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('runner'),
  ...LivePayloadBase,
  runnerId: Id,
  status: Schema.optionalKey(LiveSafeStatus),
  health: Schema.optionalKey(
    Schema.Union([
      Schema.Literal('healthy'),
      Schema.Literal('degraded'),
      Schema.Literal('unhealthy'),
      Schema.Literal('unknown')
    ])
  ),
  ownership: Schema.optionalKey(RunnerOwnership),
  capacity: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  summary: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)))
})

const RunnerReplicaLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('runner_replica'),
  ...LivePayloadBase,
  runnerReplicaId: Id,
  runnerId: Id,
  status: Schema.optionalKey(LiveSafeStatus),
  health: Schema.optionalKey(
    Schema.Union([
      Schema.Literal('healthy'),
      Schema.Literal('degraded'),
      Schema.Literal('unhealthy'),
      Schema.Literal('unknown')
    ])
  ),
  capacity: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
})

const WorkUnitLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('work_unit'),
  ...LivePayloadBase,
  workUnitId: Id,
  workflowRunId: Schema.optionalKey(Id),
  leaseId: Schema.optionalKey(Id),
  stepKey: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))),
  fenceState: Schema.optionalKey(
    Schema.Union([
      Schema.Literal('valid'),
      Schema.Literal('stale'),
      Schema.Literal('released'),
      Schema.Literal('unknown')
    ])
  ),
  fenceVersion: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
  runnerId: Schema.optionalKey(Id),
  runnerReplicaId: Schema.optionalKey(Id),
  status: Schema.optionalKey(LiveSafeStatus),
  leaseState: Schema.optionalKey(
    Schema.Union([
      Schema.Literal('unclaimed'),
      Schema.Literal('leased'),
      Schema.Literal('expired'),
      Schema.Literal('released')
    ])
  ),
  attempt: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
})

const SelectorLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('selector'),
  ...LivePayloadBase,
  selectorKind: Schema.Union([Schema.Literal('workspace'), Schema.Literal('team')]),
  selectedId: Schema.optionalKey(Id),
  authorized: Schema.Boolean,
  reason: Schema.optionalKey(LiveSafeReason)
})

const NotificationLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('notification'),
  ...LivePayloadBase,
  notificationId: Id,
  notificationKind: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))
})

const AccessLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('access'),
  ...LivePayloadBase,
  subjectKind: Schema.Union([
    Schema.Literal('workspace'),
    Schema.Literal('team'),
    Schema.Literal('task'),
    Schema.Literal('runner')
  ]),
  subjectId: Id,
  access: Schema.Union([Schema.Literal('granted'), Schema.Literal('revoked')]),
  reason: Schema.optionalKey(LiveSafeReason)
})

const TaskTypesLiveEventPayload = Schema.Struct({ kind: Schema.Literal('task_types'), ...LivePayloadBase })

const TaskDeliveryLiveEventPayload = Schema.Struct({ kind: Schema.Literal('task_delivery'), ...LivePayloadBase })

export const TaskSettingsResources = ['teams', 'labels', 'triage_rules', 'projects', 'visions', 'saved_views'] as const

const TaskSettingsLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('task_settings'),
  ...LivePayloadBase,
  resource: Schema.Literals(TaskSettingsResources)
})

const DecisionAskerWritingLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('decision_asker_writing'),
  ...LivePayloadBase,
  decision: DecisionRef,
  state: AskerWritingState
})

/** A message joined a decision's conversation; its words stay in its read. */
const DecisionMessageLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('decision_message'),
  ...LivePayloadBase,
  decision: DecisionRef,
  messageId: Id
})

/** A person's Needs you queue or count changed; details are read from `decisionInbox`. */
const DecisionInboxLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('decision_inbox'),
  ...LivePayloadBase,
  count: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
})

/** A joining machine reported how far it is; the report stays in the Pairing Code's status. */
const PairingLiveEventPayload = Schema.Struct({ kind: Schema.Literal('pairing'), ...LivePayloadBase, pairingId: Id })

/** Names the ChangeRequest that changed; what it says now is read through the API. */
const ChangeRequestLiveEventPayload = Schema.Struct({
  kind: Schema.Literal('change_request'),
  ...LivePayloadBase,
  changeRequestId: Id
})

export const LiveEventPayload = Schema.Union([
  TaskLiveEventPayload,
  TaskDependencyLiveEventPayload,
  TaskDetailLiveEventPayload,
  SessionLiveEventPayload,
  StepAttemptLiveEventPayload,
  RunEventLiveEventPayload,
  RunMessageLiveEventPayload,
  RunResultLiveEventPayload,
  LoopLiveEventPayload,
  RunLiveEventPayload,
  RunFileLiveEventPayload,
  LoopChangeLiveEventPayload,
  ApprovalLiveEventPayload,
  RunnerLiveEventPayload,
  RunnerReplicaLiveEventPayload,
  WorkUnitLiveEventPayload,
  SelectorLiveEventPayload,
  AccessLiveEventPayload,
  NotificationLiveEventPayload,
  TaskTypesLiveEventPayload,
  TaskDeliveryLiveEventPayload,
  TaskSettingsLiveEventPayload,
  DecisionAskerWritingLiveEventPayload,
  DecisionMessageLiveEventPayload,
  DecisionInboxLiveEventPayload,
  PairingLiveEventPayload,
  ChangeRequestLiveEventPayload
])

/**
 * Existing TUI/MCP events predate the discriminated payload contract. Preserve their
 * object-shaped wire data here; validateLiveEvent is the single persistence boundary that applies
 * recursive redaction and the serialized-size cap. New web producers must use LiveEventPayload.
 */
export const LiveEventData = Schema.JsonObject

export const LiveEvent = Schema.Struct({
  id: Id,
  specversion: Schema.Literal('1.0'),
  type: Schema.String.check(Schema.isMinLength(1)),
  source: Schema.String.check(Schema.isMinLength(1)),
  subject: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  time: Timestamp,
  datacontenttype: Schema.Literal('application/json'),
  workspaceid: Id,
  teamid: Schema.optionalKey(Id),
  taskid: Schema.optionalKey(Id),
  sessionid: Schema.optionalKey(Id),
  loopstepattemptid: Schema.optionalKey(Id),
  agentidentityid: Schema.optionalKey(Id),
  memoryid: Schema.optionalKey(Id),
  contextpackid: Schema.optionalKey(Id),
  actorid: Schema.optionalKey(Id),
  actortype: Schema.optionalKey(ActorType),
  cursor: Schema.optionalKey(LiveCursor),
  entityVersion: Schema.optionalKey(LiveEntityVersion),
  clientMutationId: Schema.optionalKey(LiveClientMutationId),
  keys: Schema.optionalKey(LiveInvalidationKeys),
  data: Schema.Union([LiveEventPayload, LiveEventData])
})

export const LiveEventTypes = {
  TaskCreated: 'dev.kitman.task.created.v1',
  TaskUpdated: 'dev.kitman.task.updated.v1',
  TaskStatusChanged: 'dev.kitman.task.status.changed.v1',
  TaskMemberChanged: 'dev.kitman.task.member.changed.v1',
  TaskDependencyCreated: 'dev.kitman.task.dependency.created.v1',
  TaskThreadEntryCreated: 'dev.kitman.task.thread_entry.created.v1',
  TaskThreadReactionChanged: 'dev.kitman.task.thread_entry.reaction.changed.v1',
  TaskQuestionPosted: 'dev.kitman.task.question.posted.v1',
  TaskAnswerPosted: 'dev.kitman.task.answer.posted.v1',
  SessionCreated: 'dev.kitman.session.created.v1',
  SessionUpdateCreated: 'dev.kitman.session.update.created.v1',
  SessionEnded: 'dev.kitman.session.ended.v1',
  RunEventCreated: 'dev.kitman.run_event.created.v1',
  RunMessageCreated: 'dev.kitman.run_message.created.v1',
  RunResultRecorded: 'dev.kitman.run_result.recorded.v1',
  RunnerCreated: 'dev.kitman.runner.created.v1',
  RunnerUpdated: 'dev.kitman.runner.updated.v1',
  RunnerStatusChanged: 'dev.kitman.runner.status.changed.v1',
  RunnerHeartbeatRecorded: 'dev.kitman.runner.heartbeat.recorded.v1',
  RunnerReplicaCreated: 'dev.kitman.runner_replica.created.v1',
  RunnerReplicaUpdated: 'dev.kitman.runner_replica.updated.v1',
  RunnerReplicaStatusChanged: 'dev.kitman.runner_replica.status.changed.v1',
  RunnerWorkUnitCreated: 'dev.kitman.runner.work_unit.created.v1',
  RunnerWorkUnitLeaseChanged: 'dev.kitman.runner.work_unit.lease.changed.v1',
  SelectorChanged: 'dev.kitman.selector.changed.v1',
  AccessChanged: 'dev.kitman.access.changed.v1',
  RunnerReplicaHeartbeatRecorded: 'dev.kitman.runner.replica.heartbeat.recorded.v1',
  RunnerWorkUnitStatusChanged: 'dev.kitman.runner.work_unit.status.changed.v1',
  RunnerWorkUnitHeartbeatRecorded: 'dev.kitman.runner.work_unit.heartbeat.recorded.v1',
  MemoryProposed: 'dev.kitman.memory.proposed.v1',
  MemoryAccepted: 'dev.kitman.memory.accepted.v1',
  MemoryRejected: 'dev.kitman.memory.rejected.v1',
  MemoryDeprecated: 'dev.kitman.memory.deprecated.v1',
  ContextPackCreated: 'dev.kitman.context_pack.created.v1',
  ContextPackInvalidated: 'dev.kitman.context_pack.invalidated.v1',
  LoopCreated: 'dev.kitman.loop.created.v1',
  LoopUpdated: 'dev.kitman.loop.updated.v1',
  LoopStatusChanged: 'dev.kitman.loop.status.changed.v1',
  RunCreated: 'dev.kitman.run.created.v1',
  RunStatusChanged: 'dev.kitman.run.status.changed.v1',
  RunStepChanged: 'dev.kitman.run.step.changed.v1',
  RunSessionUpdateCreated: 'dev.kitman.run.session_update.created.v1',
  RunTranscriptAppended: 'dev.kitman.run.transcript.appended.v1',
  RunFileChanged: 'dev.kitman.run.file.changed.v1',
  LoopChangeCreated: 'dev.kitman.loop_change.created.v1',
  LoopChangeUpdated: 'dev.kitman.loop_change.updated.v1',
  ApprovalRequested: 'dev.kitman.approval.requested.v1',
  ApprovalResolved: 'dev.kitman.approval.resolved.v1',
  TaskAssetCreated: 'dev.kitman.task.asset.created.v1',
  TaskAssetAvailable: 'dev.kitman.task.asset.available.v1',
  TaskAssetDeleted: 'dev.kitman.task.asset.deleted.v1',
  TaskLinkCreated: 'dev.kitman.task.link.created.v1',
  TaskLinkDeleted: 'dev.kitman.task.link.deleted.v1',
  ChangeRequestCreated: 'dev.kitman.change_request.created.v1',
  ChangeRequestOpened: 'dev.kitman.change_request.opened.v1',
  ChangeRequestUpdated: 'dev.kitman.change_request.updated.v1',
  ChangeRequestReadyForReview: 'dev.kitman.change_request.ready_for_review.v1',
  ChangeRequestReviewSubmitted: 'dev.kitman.change_request.review.submitted.v1',
  ChangeRequestChecksChanged: 'dev.kitman.change_request.checks.changed.v1',
  ChangeRequestMerged: 'dev.kitman.change_request.merged.v1',
  ChangeRequestReviewRecorded: 'dev.kitman.change_request.review.recorded.v1',
  McpBridgeResourceUpdated: 'dev.kitman.bridge.mcp.resource.updated.v1',
  McpBridgeToolCalled: 'dev.kitman.bridge.mcp.tool.called.v1',
  A2aBridgeTaskStatusUpdated: 'dev.kitman.bridge.a2a.task_status.updated.v1',
  A2aBridgeArtifactUpdated: 'dev.kitman.bridge.a2a.artifact.updated.v1',
  NotificationCreated: 'dev.kitman.notification.created.v1',
  NotificationUpdated: 'dev.kitman.notification.updated.v1',
  TaskTypesChanged: 'dev.kitman.task_types.changed.v1',
  TaskDeliveryChanged: 'dev.kitman.task_delivery.changed.v1',
  TaskSettingsChanged: 'dev.kitman.task_settings.changed.v1',
  DecisionAskerWriting: 'dev.kitman.decision.asker_writing.v1',
  DecisionMessageCreated: 'dev.kitman.decision.message.created.v1',
  DecisionInboxChanged: 'dev.kitman.decision_inbox.changed.v1',
  PairingReported: 'dev.kitman.pairing.reported.v1'
} as const

const LiveWebEventCommon = {
  id: Id,
  specversion: Schema.Literal('1.0'),
  source: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  subject: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))),
  time: Timestamp,
  datacontenttype: Schema.Literal('application/json'),
  workspaceid: Id,
  teamid: Schema.optionalKey(Id),
  taskid: Schema.optionalKey(Id),
  sessionid: Schema.optionalKey(Id),
  loopstepattemptid: Schema.optionalKey(Id),
  agentidentityid: Schema.optionalKey(Id),
  memoryid: Schema.optionalKey(Id),
  contextpackid: Schema.optionalKey(Id),
  actorid: Schema.optionalKey(Id),
  actortype: Schema.optionalKey(ActorType),
  cursor: LiveCursor,
  entityVersion: Schema.optionalKey(LiveEntityVersion),
  clientMutationId: Schema.optionalKey(LiveClientMutationId),
  keys: Schema.optionalKey(LiveInvalidationKeys)
}

function liveWebEvent<Data extends Schema.Top>(type: string, data: Data) {
  return Schema.Struct({ ...LiveWebEventCommon, type: Schema.Literal(type), data })
}

const taskWebEventTypes = [
  LiveEventTypes.TaskCreated,
  LiveEventTypes.TaskUpdated,
  LiveEventTypes.TaskStatusChanged,
  LiveEventTypes.TaskMemberChanged
]

const taskDependencyWebEventTypes = [LiveEventTypes.TaskDependencyCreated]

const taskDetailWebEventTypes = [
  LiveEventTypes.TaskThreadEntryCreated,
  LiveEventTypes.TaskThreadReactionChanged,
  LiveEventTypes.TaskQuestionPosted,
  LiveEventTypes.TaskAnswerPosted,
  LiveEventTypes.TaskAssetCreated,
  LiveEventTypes.TaskAssetAvailable,
  LiveEventTypes.TaskAssetDeleted,
  LiveEventTypes.TaskLinkCreated,
  LiveEventTypes.TaskLinkDeleted,
  LiveEventTypes.MemoryProposed,
  LiveEventTypes.MemoryAccepted,
  LiveEventTypes.MemoryRejected,
  LiveEventTypes.MemoryDeprecated,
  LiveEventTypes.ContextPackCreated,
  LiveEventTypes.ContextPackInvalidated
]

const sessionWebEventTypes = [
  LiveEventTypes.SessionCreated,
  LiveEventTypes.SessionUpdateCreated,
  LiveEventTypes.SessionEnded
]

const runEventWebEventTypes = [LiveEventTypes.RunEventCreated]

const runMessageWebEventTypes = [LiveEventTypes.RunMessageCreated]

const runResultWebEventTypes = [LiveEventTypes.RunResultRecorded]

const loopWebEventTypes = [LiveEventTypes.LoopCreated, LiveEventTypes.LoopUpdated, LiveEventTypes.LoopStatusChanged]

const runWebEventTypes = [LiveEventTypes.RunCreated, LiveEventTypes.RunStatusChanged]

const stepAttemptWebEventTypes = [LiveEventTypes.RunStepChanged]

const loopChangeWebEventTypes = [LiveEventTypes.LoopChangeCreated, LiveEventTypes.LoopChangeUpdated]

const approvalWebEventTypes = [LiveEventTypes.ApprovalRequested, LiveEventTypes.ApprovalResolved]

const runnerWebEventTypes = [
  LiveEventTypes.RunnerCreated,
  LiveEventTypes.RunnerUpdated,
  LiveEventTypes.RunnerStatusChanged,
  LiveEventTypes.RunnerHeartbeatRecorded
]

const runnerReplicaWebEventTypes = [
  LiveEventTypes.RunnerReplicaCreated,
  LiveEventTypes.RunnerReplicaUpdated,
  LiveEventTypes.RunnerReplicaStatusChanged,
  LiveEventTypes.RunnerReplicaHeartbeatRecorded
]

const workUnitWebEventTypes = [
  LiveEventTypes.RunnerWorkUnitCreated,
  LiveEventTypes.RunnerWorkUnitLeaseChanged,
  LiveEventTypes.RunnerWorkUnitStatusChanged,
  LiveEventTypes.RunnerWorkUnitHeartbeatRecorded
]

const changeRequestWebEventTypes = [
  LiveEventTypes.ChangeRequestCreated,
  LiveEventTypes.ChangeRequestOpened,
  LiveEventTypes.ChangeRequestUpdated,
  LiveEventTypes.ChangeRequestReadyForReview,
  LiveEventTypes.ChangeRequestReviewSubmitted,
  LiveEventTypes.ChangeRequestChecksChanged,
  LiveEventTypes.ChangeRequestMerged,
  LiveEventTypes.ChangeRequestReviewRecorded
]

export const LiveWebEvent = Schema.Union([
  ...taskWebEventTypes.map(type => liveWebEvent(type, TaskLiveEventPayload)),
  ...taskDependencyWebEventTypes.map(type => liveWebEvent(type, TaskDependencyLiveEventPayload)),
  ...taskDetailWebEventTypes.map(type => liveWebEvent(type, TaskDetailLiveEventPayload)),
  ...sessionWebEventTypes.map(type => liveWebEvent(type, SessionLiveEventPayload)),
  ...runEventWebEventTypes.map(type => liveWebEvent(type, RunEventLiveEventPayload)),
  ...runMessageWebEventTypes.map(type => liveWebEvent(type, RunMessageLiveEventPayload)),
  ...runResultWebEventTypes.map(type => liveWebEvent(type, RunResultLiveEventPayload)),
  ...loopWebEventTypes.map(type => liveWebEvent(type, LoopLiveEventPayload)),
  ...runWebEventTypes.map(type => liveWebEvent(type, RunLiveEventPayload)),
  liveWebEvent(LiveEventTypes.RunStepChanged, RunLiveEventPayload),
  liveWebEvent(LiveEventTypes.RunSessionUpdateCreated, RunLiveEventPayload),
  liveWebEvent(LiveEventTypes.RunTranscriptAppended, RunLiveEventPayload),
  liveWebEvent(LiveEventTypes.RunFileChanged, RunFileLiveEventPayload),
  ...stepAttemptWebEventTypes.map(type => liveWebEvent(type, StepAttemptLiveEventPayload)),
  ...loopChangeWebEventTypes.map(type => liveWebEvent(type, LoopChangeLiveEventPayload)),
  ...approvalWebEventTypes.map(type => liveWebEvent(type, ApprovalLiveEventPayload)),
  ...runnerWebEventTypes.map(type => liveWebEvent(type, RunnerLiveEventPayload)),
  ...runnerReplicaWebEventTypes.map(type => liveWebEvent(type, RunnerReplicaLiveEventPayload)),
  ...workUnitWebEventTypes.map(type => liveWebEvent(type, WorkUnitLiveEventPayload)),
  liveWebEvent(LiveEventTypes.SelectorChanged, SelectorLiveEventPayload),
  liveWebEvent(LiveEventTypes.AccessChanged, AccessLiveEventPayload),
  liveWebEvent(LiveEventTypes.NotificationCreated, NotificationLiveEventPayload),
  liveWebEvent(LiveEventTypes.NotificationUpdated, NotificationLiveEventPayload),
  liveWebEvent(LiveEventTypes.TaskTypesChanged, TaskTypesLiveEventPayload),
  liveWebEvent(LiveEventTypes.TaskDeliveryChanged, TaskDeliveryLiveEventPayload),
  liveWebEvent(LiveEventTypes.TaskSettingsChanged, TaskSettingsLiveEventPayload),
  liveWebEvent(LiveEventTypes.DecisionAskerWriting, DecisionAskerWritingLiveEventPayload),
  liveWebEvent(LiveEventTypes.DecisionMessageCreated, DecisionMessageLiveEventPayload),
  liveWebEvent(LiveEventTypes.DecisionInboxChanged, DecisionInboxLiveEventPayload),
  liveWebEvent(LiveEventTypes.PairingReported, PairingLiveEventPayload),
  ...changeRequestWebEventTypes.map(type => liveWebEvent(type, ChangeRequestLiveEventPayload))
])

export const LiveMutationOutcome = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal('committed'),
    clientMutationId: LiveClientMutationId,
    cursor: LiveCursor,
    entityVersion: Schema.optionalKey(LiveEntityVersion),
    event: Schema.optionalKey(LiveWebEvent)
  }),
  Schema.Struct({
    outcome: Schema.Literal('already_applied'),
    clientMutationId: LiveClientMutationId,
    cursor: LiveCursor,
    entityVersion: Schema.optionalKey(LiveEntityVersion),
    event: Schema.optionalKey(LiveWebEvent)
  }),
  Schema.Struct({
    outcome: Schema.Literal('rejected'),
    clientMutationId: LiveClientMutationId,
    reasonCode: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
    message: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)))
  }),
  Schema.Struct({
    outcome: Schema.Literal('conflicted'),
    clientMutationId: LiveClientMutationId,
    reasonCode: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
    currentCursor: Schema.optionalKey(LiveCursor),
    currentEntityVersion: Schema.optionalKey(LiveEntityVersion),
    message: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)))
  })
])

const LiveMutationOutcomeKinds = ['committed', 'rejected', 'conflicted', 'already_applied'] as const

const LiveMutationOutcomeKind = Schema.Literals(LiveMutationOutcomeKinds)

const LiveFrameKinds = ['replay_event', 'replay_complete', 'live_event', 'live_watermark'] as const

const LiveFrameKind = Schema.Literals(LiveFrameKinds)

const LiveSubscriptionRecoveryReasons = [
  'queue_overflow',
  'delivery_failed',
  'authorization_changed',
  'server_error'
] as const

export const LiveSubscriptionRecoveryReason = Schema.Literals(LiveSubscriptionRecoveryReasons)

export const LiveSubscriptionStatus = Schema.Union([
  Schema.Struct({ state: Schema.Literal('active') }),
  Schema.Struct({
    state: Schema.Literal('recovery_required'),
    reason: LiveSubscriptionRecoveryReason
  })
])

const LiveFrameBase = {
  subscriptionId: Id,
  sequence: LiveFrameSequence
}

/** The scan passed over an event `LiveWebEvent` does not know, so the subscriber reads what it shows again. */
const LiveReadAgain = Schema.optionalKey(Schema.Literal(true))

export const LiveFrame = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('replay_event'), ...LiveFrameBase, event: LiveWebEvent }),
  Schema.Struct({
    kind: Schema.Literal('replay_complete'),
    ...LiveFrameBase,
    scannedThrough: LiveCursor,
    readAgain: LiveReadAgain
  }),
  Schema.Struct({ kind: Schema.Literal('live_event'), ...LiveFrameBase, event: LiveWebEvent }),
  Schema.Struct({
    kind: Schema.Literal('live_watermark'),
    ...LiveFrameBase,
    scannedThrough: LiveCursor,
    readAgain: LiveReadAgain
  })
])

export const LiveLegacySubscribeInput = Schema.StructWithRest(
  Schema.Struct({
    scope: LiveScope,
    fromEventId: Schema.optionalKey(Id),
    limit: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(500))),
    afterCursor: Schema.optionalKey(Schema.Never)
  }),
  [Schema.Record(Schema.String, Schema.Unknown)]
)

export const LiveCursorSubscribeInput = Schema.Struct({
  scope: LiveScope,
  afterCursor: Schema.optionalKey(LiveCursor),
  fromEventId: Schema.optionalKey(Schema.Never),
  limit: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(500)))
})

export const LiveSubscribeInput = LiveLegacySubscribeInput

export const LiveWebSubscribeInput = LiveCursorSubscribeInput

export const LiveAnySubscribeInput = Schema.Union([LiveLegacySubscribeInput, LiveWebSubscribeInput])

export const LiveSubscribeResult = Schema.Struct({
  subscriptionId: Id,
  events: Schema.Array(LiveEvent)
})

const LiveWebSubscribeResult = Schema.Struct({
  subscriptionId: Id,
  frames: Schema.Array(LiveFrame).check(Schema.isMaxLength(1000)),
  scannedThrough: LiveCursor
})

export const LiveLegacyReplayInput = Schema.StructWithRest(
  Schema.Struct({
    scope: LiveScope,
    afterEventId: Schema.optionalKey(Id),
    limit: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1000))),
    afterCursor: Schema.optionalKey(Schema.Never)
  }),
  [Schema.Record(Schema.String, Schema.Unknown)]
)

export const LiveCursorReplayInput = Schema.Struct({
  scope: LiveScope,
  afterCursor: Schema.optionalKey(LiveCursor),
  afterEventId: Schema.optionalKey(Schema.Never),
  limit: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1000)))
})

export const LiveReplayInput = LiveLegacyReplayInput

export const LiveWebReplayInput = LiveCursorReplayInput

export const LiveAnyReplayInput = Schema.Union([LiveLegacyReplayInput, LiveWebReplayInput])

const LiveReplayResult = Schema.Struct({
  events: Schema.Array(LiveWebEvent).check(Schema.isMaxLength(1000)),
  scannedThrough: LiveCursor,
  hasMore: Schema.Boolean,
  readAgain: LiveReadAgain
})

export const LiveWebReplayResult = LiveReplayResult

export const LiveLegacyAckInput = Schema.StructWithRest(
  Schema.Struct({
    scope: LiveScope,
    subscriptionId: Schema.optionalKey(Id),
    eventId: Id,
    cursor: Schema.optionalKey(Schema.Never),
    frameSequence: Schema.optionalKey(Schema.Never)
  }),
  [Schema.Record(Schema.String, Schema.Unknown)]
)

export const LiveCursorAckInput = Schema.Struct({
  scope: LiveScope,
  subscriptionId: Id,
  cursor: LiveCursor,
  frameSequence: LiveFrameSequence,
  eventId: Schema.optionalKey(Schema.Never)
})

export const LiveAckInput = LiveLegacyAckInput

export const LiveWebAckInput = LiveCursorAckInput

export const LiveAnyAckInput = Schema.Union([LiveLegacyAckInput, LiveWebAckInput])

export const LiveAckResult = Schema.Struct({
  eventId: Id,
  subscriptionId: Schema.optionalKey(Id),
  acknowledged: Schema.Literal(true),
  acknowledgedAt: Timestamp
})

export const LiveWebAckResult = Schema.Struct({
  subscriptionId: Id,
  cursor: LiveCursor,
  frameSequence: LiveFrameSequence,
  acknowledged: Schema.Literal(true),
  acknowledgedAt: Timestamp
})

export const KitmanLiveClientKind = Schema.Union([
  Schema.Literal('tui'),
  Schema.Literal('mcp_bridge'),
  Schema.Literal('remote_runtime'),
  Schema.Literal('a2a_bridge'),
  Schema.Literal('web')
])

export const LivePresenceStates = [
  'online',
  'viewing_board',
  'viewing_task',
  'editing',
  'dragging',
  'composing'
] as const

export const LivePresenceState = Schema.Literals(LivePresenceStates)

const LivePresenceSurface = Schema.Union([
  Schema.Literal('board'),
  Schema.Literal('tasks'),
  Schema.Literal('task_detail'),
  Schema.Literal('runs'),
  Schema.Literal('loops'),
  Schema.Literal('runners'),
  Schema.Literal('operations')
])

const LivePresenceMode = Schema.Union([
  Schema.Literal('board'),
  Schema.Literal('list'),
  Schema.Literal('detail'),
  Schema.Literal('timeline')
])

const LivePresenceSubjectKind = Schema.Union([
  Schema.Literal('task'),
  Schema.Literal('session'),
  Schema.Literal('step_attempt'),
  Schema.Literal('run')
])

const LivePresenceSafeKey = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(80),
  Schema.isPattern(new RegExp('^[A-Za-z][A-Za-z0-9_.:-]*$', 'u'))
)

const LivePresenceOnlineMetadata = Schema.Struct({
  mode: Schema.optionalKey(LivePresenceMode),
  surface: Schema.optionalKey(LivePresenceSurface)
})

const LivePresenceBoardMetadata = Schema.Struct({
  mode: Schema.optionalKey(Schema.Literal('board')),
  surface: Schema.optionalKey(LivePresenceSurface),
  columnKey: Schema.optionalKey(LivePresenceSafeKey)
})

const LivePresenceTaskMetadata = Schema.Struct({
  mode: Schema.optionalKey(Schema.Literal('detail')),
  surface: Schema.optionalKey(LivePresenceSurface),
  subjectKind: Schema.optionalKey(LivePresenceSubjectKind)
})

const LivePresenceEditingMetadata = Schema.Struct({
  field: Schema.optionalKey(LivePresenceSafeKey),
  mode: Schema.optionalKey(LivePresenceMode),
  surface: Schema.optionalKey(LivePresenceSurface)
})

const LivePresenceDraggingMetadata = Schema.Struct({
  columnKey: Schema.optionalKey(LivePresenceSafeKey),
  mode: Schema.optionalKey(Schema.Literal('board')),
  surface: Schema.optionalKey(LivePresenceSurface)
})

const LivePresenceComposingMetadata = Schema.Struct({
  mode: Schema.optionalKey(LivePresenceMode),
  surface: Schema.optionalKey(LivePresenceSurface)
})

const LivePresenceMetadata = Schema.Union([
  LivePresenceOnlineMetadata,
  LivePresenceBoardMetadata,
  LivePresenceTaskMetadata,
  LivePresenceEditingMetadata,
  LivePresenceDraggingMetadata,
  LivePresenceComposingMetadata
])

const LivePresencePayloadBase = { scope: LiveScope, subjectId: Schema.optionalKey(Id) }

function livePresencePayload<Data extends Schema.Top>(state: string, metadata: Data) {
  return Schema.Struct({
    state: Schema.Literal(state),
    ...LivePresencePayloadBase,
    metadata: Schema.optionalKey(metadata)
  })
}

export const LivePresencePayload = Schema.Union([
  livePresencePayload('online', LivePresenceOnlineMetadata),
  livePresencePayload('viewing_board', LivePresenceBoardMetadata),
  livePresencePayload('viewing_task', LivePresenceTaskMetadata),
  livePresencePayload('editing', LivePresenceEditingMetadata),
  livePresencePayload('dragging', LivePresenceDraggingMetadata),
  livePresencePayload('composing', LivePresenceComposingMetadata)
])

function livePresencePublishInput<Data extends Schema.Top>(state: string, metadata: Data) {
  return Schema.Struct({
    scope: LiveScope,
    state: Schema.Literal(state),
    subjectId: Schema.optionalKey(Id),
    metadata: Schema.optionalKey(metadata),
    ttlSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(5), Schema.isLessThanOrEqualTo(120)))
  })
}

export const LivePresencePublishInput = Schema.Union([
  livePresencePublishInput('online', LivePresenceOnlineMetadata),
  livePresencePublishInput('viewing_board', LivePresenceBoardMetadata),
  livePresencePublishInput('viewing_task', LivePresenceTaskMetadata),
  livePresencePublishInput('editing', LivePresenceEditingMetadata),
  livePresencePublishInput('dragging', LivePresenceDraggingMetadata),
  livePresencePublishInput('composing', LivePresenceComposingMetadata)
])

export const LivePresenceSubscribeInput = Schema.Struct({ scope: LiveScope })

const LivePresenceEntryBase = {
  id: Id,
  workspaceId: Id,
  scope: LiveScope,
  subjectId: Schema.optionalKey(Id),
  actorId: Id,
  actorType: ActorType,
  clientKind: KitmanLiveClientKind,
  clientInstanceId: Schema.optionalKey(Id),
  updatedAt: Timestamp,
  expiresAt: Timestamp
}

function livePresenceEntry<Data extends Schema.Top>(state: string, metadata: Data) {
  return Schema.Struct({ ...LivePresenceEntryBase, state: Schema.Literal(state), metadata })
}

export const LivePresenceEntry = Schema.Union([
  livePresenceEntry('online', LivePresenceOnlineMetadata),
  livePresenceEntry('viewing_board', LivePresenceBoardMetadata),
  livePresenceEntry('viewing_task', LivePresenceTaskMetadata),
  livePresenceEntry('editing', LivePresenceEditingMetadata),
  livePresenceEntry('dragging', LivePresenceDraggingMetadata),
  livePresenceEntry('composing', LivePresenceComposingMetadata)
])

export const LivePresenceMessage = Schema.Struct({
  type: Schema.Union([Schema.Literal('upsert'), Schema.Literal('remove')]),
  entry: LivePresenceEntry
})

export const LivePresenceSubscribeResult = Schema.Struct({
  subscriptionId: Id,
  entries: Schema.Array(LivePresenceEntry).check(Schema.isMaxLength(500))
})

export const LiveTokenPrefix = 'kitman_live_'

export const LiveAuthenticateInput = Schema.Struct({
  token: Schema.String.check(Schema.isMinLength(1)),
  workspaceId: Schema.optionalKey(Id),
  clientKind: KitmanLiveClientKind,
  clientInstanceId: Schema.optionalKey(Id)
})

export const LiveTokenCreate = Schema.Struct({
  workspaceId: Id,
  clientInstanceId: Schema.optionalKey(Id)
})

export const LiveTokenCreateResult = Schema.Struct({
  token: Schema.String.check(Schema.isMinLength(1)),
  workspaceId: Id,
  clientKind: Schema.Literal('web'),
  clientInstanceId: Id,
  expiresAt: Timestamp
})

export const LivePing = Schema.Struct({
  sentAt: Timestamp
})

const McpBridgeCallContentType = Schema.Union([
  Schema.Literal('text'),
  Schema.Literal('image'),
  Schema.Literal('audio'),
  Schema.Literal('resource')
])

const McpBridgeCallContent = Schema.Struct({
  type: McpBridgeCallContentType,
  text: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(Schema.String),
  mimeType: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  uri: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

export const McpBridgeCallInput = Schema.Struct({
  toolName: Schema.String.check(Schema.isMinLength(1)),
  arguments: Schema.Record(Schema.String.check(Schema.isMinLength(1)), Schema.Unknown),
  stepAttemptId: Schema.optionalKey(Id),
  sessionId: Schema.optionalKey(Id)
})

export const McpBridgeCallResult = Schema.Struct({
  content: Schema.Array(McpBridgeCallContent),
  structuredContent: Schema.optionalKey(Schema.Unknown),
  isError: Schema.optionalKey(Schema.Boolean)
})

export function findForbiddenLiveEventDataPath<ValueType>(
  value: ValueType,
  path = 'data',
  options: DurableSurfaceScanOptions = {}
): string | undefined {
  return scanDurableSurface(value, path, options).findings[0]?.path
}

function serializedLiveBoundarySize<ValueType>(value: ValueType) {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/** Legacy boundary helper: preserve the wire shape, but enforce redaction and the size cap. */
export function validateLiveEvent<ValueType>(value: ValueType): value is ValueType & LiveEvent {
  if (!guard(LiveEvent)(value)) return false

  return (
    serializedLiveBoundarySize(value) <= LiveMaxSerializedBytes &&
    findForbiddenLiveEventDataPath(value.data, 'data', { allowCanonicalIds: true }) === undefined
  )
}

export function validateLiveEventPayload<ValueType>(
  value: ValueType
): value is ValueType & (typeof LiveEventPayload)['Type'] {
  return (
    guard(LiveEventPayload)(value) &&
    serializedLiveBoundarySize(value) <= LiveMaxSerializedBytes &&
    findForbiddenLiveEventDataPath(value, 'data', { allowCanonicalIds: true }) === undefined
  )
}

export function validateLiveWebEvent<ValueType>(value: ValueType): value is ValueType & (typeof LiveWebEvent)['Type'] {
  return (
    guard(LiveWebEvent)(value) &&
    serializedLiveBoundarySize(value) <= LiveMaxSerializedBytes &&
    // SAFETY: LiveWebEvent requires `data`; its static type is too deep for TypeScript to narrow here.
    validateLiveEventPayload((value as { readonly data: unknown }).data)
  )
}

export function validateLiveWebFrame<ValueType>(value: ValueType): value is ValueType & (typeof LiveFrame)['Type'] {
  if (!guard(LiveFrame)(value) || serializedLiveBoundarySize(value) > LiveMaxSerializedBytes) return false

  if (value.kind === 'replay_event' || value.kind === 'live_event') return validateLiveWebEvent(value.event)

  return true
}

export function validateLivePresenceMessage<ValueType>(
  value: ValueType
): value is ValueType & (typeof LivePresenceMessage)['Type'] {
  return guard(LivePresenceMessage)(value) && serializedLiveBoundarySize(value) <= LiveMaxSerializedBytes
}

export function validateLivePresenceSubscribeResult<ValueType>(
  value: ValueType
): value is ValueType & (typeof LivePresenceSubscribeResult)['Type'] {
  return guard(LivePresenceSubscribeResult)(value) && serializedLiveBoundarySize(value) <= LiveMaxSerializedBytes
}

type LiveScopeKind = (typeof LiveScopeKind)['Type']

export type LiveScope = (typeof LiveScope)['Type']

export type LiveCursor = (typeof LiveCursor)['Type']

type LiveFrameSequence = (typeof LiveFrameSequence)['Type']

type LiveEntityVersion = (typeof LiveEntityVersion)['Type']

type LiveClientMutationId = (typeof LiveClientMutationId)['Type']

type LivePayloadKind = (typeof LivePayloadKind)['Type']

type LiveMutationOutcomeKind = (typeof LiveMutationOutcomeKind)['Type']

type LiveFrameKind = (typeof LiveFrameKind)['Type']

export type LiveSubscriptionRecoveryReason = (typeof LiveSubscriptionRecoveryReason)['Type']

export type LiveSubscriptionStatus = (typeof LiveSubscriptionStatus)['Type']

/** Compatibility type for legacy event payloads; strict web payloads use LiveEventPayload. */
export type LiveEventData = { readonly [key: string]: JsonValue }

export type LiveEventPayload = (typeof LiveEventPayload)['Type']

type TaskLiveEventPayload = (typeof TaskLiveEventPayload)['Type']

type TaskDependencyLiveEventPayload = (typeof TaskDependencyLiveEventPayload)['Type']

type TaskDetailLiveEventPayload = (typeof TaskDetailLiveEventPayload)['Type']

type SessionLiveEventPayload = (typeof SessionLiveEventPayload)['Type']

type StepAttemptLiveEventPayload = (typeof StepAttemptLiveEventPayload)['Type']

type RunEventLiveEventPayload = (typeof RunEventLiveEventPayload)['Type']

export type RunMessageLiveEventPayload = (typeof RunMessageLiveEventPayload)['Type']

export type RunResultLiveEventPayload = (typeof RunResultLiveEventPayload)['Type']

type LoopLiveEventPayload = (typeof LoopLiveEventPayload)['Type']

type RunLiveEventPayload = (typeof RunLiveEventPayload)['Type']

type LoopChangeLiveEventPayload = (typeof LoopChangeLiveEventPayload)['Type']

type ApprovalLiveEventPayload = (typeof ApprovalLiveEventPayload)['Type']

type RunnerLiveEventPayload = (typeof RunnerLiveEventPayload)['Type']

type RunnerReplicaLiveEventPayload = (typeof RunnerReplicaLiveEventPayload)['Type']

type WorkUnitLiveEventPayload = (typeof WorkUnitLiveEventPayload)['Type']

type SelectorLiveEventPayload = (typeof SelectorLiveEventPayload)['Type']

type AccessLiveEventPayload = (typeof AccessLiveEventPayload)['Type']

export type LiveEvent = Omit<(typeof LiveEvent)['Type'], 'data'> & {
  readonly data: LiveEventData
}

export type LiveWebEvent = (typeof LiveWebEvent)['Type']

export type LiveFrame = (typeof LiveFrame)['Type']

export type LiveMutationOutcome = (typeof LiveMutationOutcome)['Type']

export type LiveLegacySubscribeInput = {
  readonly scope: LiveScope
  readonly fromEventId?: string
  readonly limit?: number
}

export type LiveCursorSubscribeInput = {
  readonly scope: LiveScope
  readonly afterCursor?: LiveCursor
  readonly limit?: number
}

export type LiveSubscribeInput = LiveLegacySubscribeInput

export type LiveWebSubscribeInput = LiveCursorSubscribeInput

export type LiveAnySubscribeInput = LiveLegacySubscribeInput | LiveWebSubscribeInput

export type LiveSubscribeResult = (typeof LiveSubscribeResult)['Type']

type LiveWebSubscribeResult = (typeof LiveWebSubscribeResult)['Type']

export type LiveLegacyReplayInput = {
  readonly scope: LiveScope
  readonly afterEventId?: string
  readonly limit?: number
}

export type LiveCursorReplayInput = {
  readonly scope: LiveScope
  readonly afterCursor?: LiveCursor
  readonly limit?: number
}

export type LiveReplayInput = LiveLegacyReplayInput

export type LiveWebReplayInput = LiveCursorReplayInput

export type LiveAnyReplayInput = LiveLegacyReplayInput | LiveWebReplayInput

type LiveReplayResult = (typeof LiveReplayResult)['Type']

export type LiveWebReplayResult = (typeof LiveWebReplayResult)['Type']

export type LiveLegacyAckInput = {
  readonly scope: LiveScope
  readonly subscriptionId?: string
  readonly eventId: string
}

export type LiveCursorAckInput = {
  readonly scope: LiveScope
  readonly subscriptionId: string
  readonly cursor: LiveCursor
  readonly frameSequence: LiveFrameSequence
}

export type LiveAckInput = LiveLegacyAckInput

export type LiveWebAckInput = LiveCursorAckInput

export type LiveAnyAckInput = LiveLegacyAckInput | LiveWebAckInput

export type LiveAckResult = (typeof LiveAckResult)['Type']

export type LiveWebAckResult = (typeof LiveWebAckResult)['Type']

export type LivePresenceState = (typeof LivePresenceState)['Type']

type LivePresenceMetadata = (typeof LivePresenceMetadata)['Type']

export type LivePresencePayload = (typeof LivePresencePayload)['Type']

export type LivePresencePublishInput = (typeof LivePresencePublishInput)['Type']

export type LivePresenceSubscribeInput = (typeof LivePresenceSubscribeInput)['Type']

export type LivePresenceEntry = (typeof LivePresenceEntry)['Type']

export type LivePresenceMessage = (typeof LivePresenceMessage)['Type']

export type LivePresenceSubscribeResult = (typeof LivePresenceSubscribeResult)['Type']

export type KitmanLiveClientKind = (typeof KitmanLiveClientKind)['Type']

export type LiveAuthenticateInput = (typeof LiveAuthenticateInput)['Type']

export type LiveTokenCreate = (typeof LiveTokenCreate)['Type']

export type LiveTokenCreateResult = (typeof LiveTokenCreateResult)['Type']

export type LivePing = (typeof LivePing)['Type']

type McpBridgeCallContentType = (typeof McpBridgeCallContentType)['Type']

type McpBridgeCallContent = (typeof McpBridgeCallContent)['Type']

export type McpBridgeCallInput = (typeof McpBridgeCallInput)['Type']

export type McpBridgeCallResult = (typeof McpBridgeCallResult)['Type']
