import * as Schema from 'effect/Schema'
import { Id } from './common'
import { ContextRelevanceFeedbackCreate, ContextRelevanceFeedbackCreateResult } from './context-feedback'
import {
  ContextPackMode,
  ContextPackResult,
  ContextPackRetrievalInput,
  ContextPackRetrievedContext
} from './context-pack'
import {
  MaxMemoryListLimit,
  Memory,
  MemoryConfidence,
  MemoryKind,
  MemoryList,
  MemoryScope,
  MemoryStatus
} from './memory'
import { TeamReference, TeamReferenceList } from './team-context'
import {
  RepoBinding,
  RepoBindingCredentialRef,
  RepoBindingList,
  RepoBindingPathPrefixPattern,
  RepoBindingProvider
} from './repo-binding'
import { Session, SessionList, SessionUpdateKind, SessionUpdateList } from './session'
import { TaskExecutionRecord } from './task-execution-record'
import {
  Task,
  TaskAssetCompleteResponse,
  TaskAssetDeleteResponse,
  TaskAssetDownloadUrlResponse,
  TaskAssetUploadResponse,
  TaskDependencyList,
  TaskMember,
  TaskMemberCreate,
  TaskThreadEntryList,
  TaskThreadEntryKind
} from './task'

const MaxTaskThreadEntryListLimit = 100

const SessionUpdateCapabilityOutput = Schema.Struct({
  sessionId: Id,
  sessionUpdateId: Id,
  kind: SessionUpdateKind
})

const ThreadEntryCapabilityOutput = Schema.Struct({
  threadEntryId: Id,
  kind: TaskThreadEntryKind
})

const GitRemoteIdentity = Schema.Struct({
  host: Schema.String.check(Schema.isMinLength(1)),
  owner: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.String.check(Schema.isMinLength(1)),
  normalizedUrl: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

const TeamContextResolutionInput = Schema.Struct({
  workspaceId: Schema.optionalKey(Id),
  teamId: Schema.optionalKey(Id),
  repoIdentity: Schema.optionalKey(GitRemoteIdentity)
})

const TeamContextResolution = Schema.Struct({
  workspaceId: Schema.optionalKey(Id),
  preferredTeamId: Schema.optionalKey(Id),
  repoIdentity: Schema.optionalKey(GitRemoteIdentity),
  resolutionSource: Schema.Union([
    Schema.Literal('explicit'),
    Schema.Literal('preferred_team'),
    Schema.Literal('repo_binding'),
    Schema.Literal('workspace'),
    Schema.Literal('unresolved')
  ]),
  warnings: Schema.Array(Schema.String),
  candidates: Schema.Array(TeamReference)
})

const TaskSearchOutput = Schema.Struct({
  items: Schema.Array(Task),
  resolvedScope: Schema.optionalKey(
    Schema.Struct({
      kind: Schema.Union([Schema.Literal('team'), Schema.Literal('workspace')]),
      workspaceId: Schema.optionalKey(Id),
      teamId: Schema.optionalKey(Id)
    })
  ),
  resolutionSource: Schema.optionalKey(Schema.String),
  resolutionWarnings: Schema.optionalKey(Schema.Array(Schema.String))
})

const MemoryReadOutput = Schema.Struct({
  memory: Memory
})

const RepoBindingCreateCapabilityInput = Schema.Struct({
  workspaceId: Schema.optionalKey(Id),
  teamId: Schema.optionalKey(Id),
  provider: RepoBindingProvider,
  host: Schema.String.check(Schema.isMinLength(1)),
  owner: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.String.check(Schema.isMinLength(1)),
  repositoryUrl: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  pathPrefix: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isPattern(new RegExp(RepoBindingPathPrefixPattern, 'u')))
  ),
  defaultTargetBranch: Schema.String.check(Schema.isMinLength(1)),
  expectedBranch: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  expectedCommitSha: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  credentialRefs: Schema.optionalKey(Schema.Array(RepoBindingCredentialRef))
})

const SessionReadOutput = Schema.Struct({
  session: Session
})

export const KitmanAgentCapabilities = [
  {
    name: 'kitman_resolve_team_context',
    description:
      'Inspect the current Kitman Workspace and preferred Team context without mutating local or cloud state.',
    input: TeamContextResolutionInput,
    output: TeamContextResolution,
    defaults: { teamIdFromActiveTeam: true },
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: 'kitman_list_accessible_teams',
    description: 'List Teams in the current Workspace that the Actor can already access for Task workflows.',
    input: Schema.Struct({ workspaceId: Schema.optionalKey(Id) }),
    output: TeamReferenceList,
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: 'kitman_get_task',
    description:
      'Fetch a Kitman Task by id, or by exact task title/source key when one accessible Team match can be resolved.',
    input: Schema.Struct({ taskId: Id, teamId: Schema.optionalKey(Id) }),
    output: Schema.Struct({ task: Task }),
    defaults: { teamIdFromActiveTeam: true },
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: 'kitman_search_tasks',
    description:
      'Search Tasks by text or key, team, state name or category (status), and limit. Returns full Task records including id, taskKey, workspaceId, and teamId so agents can safely chain follow-up actions.',
    input: Schema.Struct({
      query: Schema.optionalKey(Schema.String),
      teamId: Schema.optionalKey(Id),
      status: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
      limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(50)))
    }),
    output: TaskSearchOutput,
    defaults: { teamIdFromActiveTeam: true },
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: 'kitman_list_task_dependencies',
    description: 'List TaskDependency edges for a Task with Team privacy redaction.',
    input: Schema.Struct({ taskId: Id }),
    output: TaskDependencyList,
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: 'kitman_list_repo_bindings',
    description:
      "List the Workspace's non-secret RepoBindings, or only one Team's, used to decide local claim and remote Runner runtime readiness.",
    input: Schema.Struct({ workspaceId: Schema.optionalKey(Id), teamId: Schema.optionalKey(Id) }),
    output: RepoBindingList,
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: 'kitman_create_repo_binding',
    description:
      'Create a non-secret RepoBinding owned by the Workspace, or by a Team when teamId names one. Store only repository identity, expected revision context, and credential references; never raw tokens, source snapshots, or private keys.',
    input: RepoBindingCreateCapabilityInput,
    output: Schema.Struct({ repoBinding: RepoBinding }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  },
  {
    name: 'kitman_list_task_members',
    description: 'List the explicit human members participating in a Task.',
    input: Schema.Struct({ taskId: Id }),
    output: Schema.Struct({ items: Schema.Array(TaskMember) }),
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: 'kitman_add_task_member',
    description: 'Add or update an explicit human member of a Task.',
    input: Schema.Struct({
      taskId: Id,
      member: TaskMemberCreate
    }),
    output: Schema.Struct({ member: TaskMember }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  },
  {
    name: 'kitman_remove_task_member',
    description: 'Remove an explicit human member from a Task.',
    input: Schema.Struct({
      taskId: Id,
      memberId: Id
    }),
    output: Schema.Struct({ id: Id }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  },
  {
    name: 'kitman_list_task_thread_entries',
    description: 'List Task thread entries visible to the calling actor.',
    input: Schema.Struct({
      taskId: Id,
      limit: Schema.optionalKey(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MaxTaskThreadEntryListLimit))
      ),
      cursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
    }),
    output: TaskThreadEntryList,
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: 'kitman_list_task_sessions',
    description:
      'List Sessions attached to a Task, including session IDs needed for SessionUpdate, blocker, and handoff tools.',
    input: Schema.Struct({ taskId: Id }),
    output: SessionList,
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: 'kitman_get_session',
    description: 'Read one Session by id.',
    input: Schema.Struct({ sessionId: Id }),
    output: SessionReadOutput,
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: 'kitman_list_session_updates',
    description:
      'List structured updates recorded in a Session, including update IDs and handoff/blocker/decision content.',
    input: Schema.Struct({ sessionId: Id }),
    output: SessionUpdateList,
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: 'kitman_get_context_pack_snapshot',
    description: 'Read an existing immutable ContextPack snapshot by id.',
    input: Schema.Struct({ contextPackId: Id }),
    output: ContextPackResult,
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: 'kitman_get_latest_context_pack',
    description: 'Read the latest stored ContextPack for a Task and mode without generating a new snapshot.',
    input: Schema.Struct({ taskId: Id, mode: Schema.optionalKey(ContextPackMode) }),
    output: ContextPackResult,
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: 'kitman_get_context_pack_retrieval_ref',
    description:
      'Fetch authorized deeper context for a ContextPack retrieval reference without exposing raw unsafe content by default.',
    input: ContextPackRetrievalInput,
    output: ContextPackRetrievedContext,
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: 'kitman_record_context_relevance_feedback',
    description:
      'Record missing, irrelevant, stale, or useful ContextPack feedback and optionally create a durable Proposal candidate.',
    input: ContextRelevanceFeedbackCreate,
    output: ContextRelevanceFeedbackCreateResult,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  },
  {
    name: 'kitman_get_task_execution_record',
    description: 'Read the authorized, paginated execution record rooted in Runs and StepAttempts for a Task.',
    input: Schema.Struct({
      taskId: Id,
      limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
      cursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)))
    }),
    output: TaskExecutionRecord,
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: 'kitman_list_memories',
    description: 'List Memory visible to the calling actor.',
    input: Schema.Struct({
      workspaceId: Schema.optionalKey(Id),
      status: Schema.optionalKey(MemoryStatus),
      kind: Schema.optionalKey(MemoryKind),
      scopeType: Schema.optionalKey(MemoryScope),
      scopeId: Schema.optionalKey(Id),
      limit: Schema.optionalKey(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MaxMemoryListLimit))
      )
    }),
    output: MemoryList,
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: 'kitman_get_memory',
    description: 'Read one Memory by id if visible to the calling actor.',
    input: Schema.Struct({ memoryId: Id }),
    output: MemoryReadOutput,
    annotations: { readOnlyHint: true, idempotentHint: true }
  },
  {
    name: 'kitman_get_context_pack',
    description: 'Generate a fresh Kitman ContextPack for a Task.',
    input: Schema.Struct({ taskId: Id, mode: Schema.optionalKey(ContextPackMode) }),
    output: ContextPackResult,
    annotations: { readOnlyHint: false, idempotentHint: false }
  },
  {
    name: 'kitman_record_session_update',
    description: 'Record a structured session update.',
    input: Schema.Struct({
      taskId: Id,
      sessionId: Schema.optionalKey(Id),
      kind: SessionUpdateKind,
      content: Schema.String.check(Schema.isMinLength(1)),
      metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
    }),
    output: SessionUpdateCapabilityOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  },
  {
    name: 'kitman_record_task_thread_entry',
    description: 'Record a typed Task thread entry visible to humans and agents.',
    input: Schema.Struct({
      taskId: Id,
      kind: TaskThreadEntryKind,
      content: Schema.String.check(Schema.isMinLength(1)),
      replyToEntryId: Schema.optionalKey(Id),
      sessionId: Schema.optionalKey(Id),
      metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
    }),
    output: ThreadEntryCapabilityOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  },
  {
    name: 'kitman_post_task_question',
    description: 'Post a question to the Task thread for a human to answer.',
    input: Schema.Struct({
      taskId: Id,
      sessionId: Schema.optionalKey(Id),
      content: Schema.String.check(Schema.isMinLength(1)),
      metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
    }),
    output: ThreadEntryCapabilityOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  },
  {
    name: 'kitman_record_decision',
    description: 'Record an explicit decision for a Task session.',
    input: Schema.Struct({
      taskId: Id,
      sessionId: Schema.optionalKey(Id),
      content: Schema.String.check(Schema.isMinLength(1)),
      rationale: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
    }),
    output: SessionUpdateCapabilityOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  },
  {
    name: 'kitman_record_blocker',
    description: 'Record a blocker for a Task session.',
    input: Schema.Struct({
      taskId: Id,
      sessionId: Schema.optionalKey(Id),
      content: Schema.String.check(Schema.isMinLength(1)),
      severity: Schema.optionalKey(
        Schema.Union([Schema.Literal('low'), Schema.Literal('medium'), Schema.Literal('high')])
      )
    }),
    output: SessionUpdateCapabilityOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  },
  {
    name: 'kitman_link_task_artifact',
    description: 'Link a delivery artifact such as a merge request to a Task.',
    input: Schema.Struct({
      taskId: Id,
      kind: Schema.String.check(Schema.isMinLength(1)),
      url: Schema.String.check(Schema.isMinLength(1)),
      title: Schema.optionalKey(Schema.String),
      provider: Schema.optionalKey(Schema.String),
      externalId: Schema.optionalKey(Schema.String),
      metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
    }),
    output: Schema.Struct({ linkId: Id, threadEntryId: Id }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  },
  {
    name: 'kitman_create_task_asset_upload',
    description: 'Create a Task asset upload and return a short-lived direct upload URL.',
    input: Schema.Struct({
      taskId: Id,
      filename: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
      contentType: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
      byteSize: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1)),
      checksumSha256: Schema.String.check(Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u'))),
      sessionId: Schema.optionalKey(Id),
      description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000)))
    }),
    output: TaskAssetUploadResponse,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  },
  {
    name: 'kitman_complete_task_asset_upload',
    description: 'Complete a pending Task asset upload after server-side object verification.',
    input: Schema.Struct({ assetId: Id }),
    output: TaskAssetCompleteResponse,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  },
  {
    name: 'kitman_get_task_asset_download_url',
    description: 'Get a short-lived download URL for an available Task asset.',
    input: Schema.Struct({ assetId: Id }),
    output: TaskAssetDownloadUrlResponse,
    annotations: { readOnlyHint: true, idempotentHint: false }
  },
  {
    name: 'kitman_delete_task_asset',
    description: 'Delete a Task asset created by the calling agent actor.',
    input: Schema.Struct({ assetId: Id }),
    output: TaskAssetDeleteResponse,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
  },
  {
    name: 'kitman_propose_memory',
    description: 'Propose durable memory for human approval.',
    input: Schema.Struct({
      scopeType: MemoryScope,
      scopeId: Id,
      kind: Schema.optionalKey(MemoryKind),
      content: Schema.String.check(Schema.isMinLength(1)),
      confidence: Schema.optionalKey(MemoryConfidence),
      source: Schema.optionalKey(
        Schema.Struct({
          taskId: Schema.optionalKey(Id),
          sessionId: Schema.optionalKey(Id)
        })
      )
    }),
    output: Schema.Struct({
      /** Absent when an open proposal already says the same. */
      memoryId: Schema.optionalKey(Id),
      status: Schema.Literals(['proposed', 'already_proposed'])
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  },
  {
    name: 'kitman_generate_handoff',
    description: 'Generate a handoff summary and end the Task session.',
    input: Schema.Struct({
      taskId: Id,
      sessionId: Schema.optionalKey(Id),
      target: Schema.optionalKey(Schema.Union([Schema.Literal('human'), Schema.Literal('agent')])),
      summary: Schema.String.check(Schema.isMinLength(1)),
      nextSteps: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1)))),
      openQuestions: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1))))
    }),
    output: Schema.Struct({
      sessionId: Id,
      sessionUpdateId: Id,
      ended: Schema.Boolean,
      handoffMarkdown: Schema.String.check(Schema.isMinLength(1))
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  }
] as const

export const KitmanAgentCapabilityNames = Object.freeze(KitmanAgentCapabilities.map(capability => capability.name))

export type KitmanAgentCapabilityName = (typeof KitmanAgentCapabilityNames)[number]
