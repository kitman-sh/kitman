import type {
  ContextPackLatestOptions,
  ContextPackCreateInput,
  DecisionList,
  DecisionListOptions,
  MemoryList,
  MemoryListOptions,
  ProposalList,
  ProposalListOptions,
  RepoBindingList,
  SessionList,
  SessionUpdateList,
  TaskList,
  TaskListOptions,
  TaskAssetListOptions,
  TaskLinkDeleteResult,
  TaskThreadEntryListOptions
} from '@kitman-sh/sdk/effect'
import type { KitmanEffectClient, KitmanClientError } from '@kitman-sh/sdk/effect'
import type {
  Session,
  SessionCreate,
  SessionEnd,
  RepoBinding,
  RepoBindingCreate,
  Task,
  TaskAssetCompleteResponse,
  TaskAssetCreate,
  TaskAssetDeleteResponse,
  TaskAssetDownloadUrlResponse,
  TaskAssetList,
  TaskAssetUploadResponse,
  TaskDependencyList,
  TaskExecutionRecord,
  TaskLink,
  TaskLinkCreate,
  TaskLinkList,
  TaskThreadEntry,
  TaskThreadEntryCreate,
  TaskThreadEntryList
} from '@kitman/core'
import type { ContextPackResult } from '@kitman/core'
import type * as Effect from 'effect/Effect'

type TuiSdkClient = Pick<
  KitmanEffectClient,
  | 'listTasks'
  | 'getTask'
  | 'listTaskThreadEntries'
  | 'listTaskDependencies'
  | 'createTaskThreadEntry'
  | 'answerTaskQuestion'
  | 'listTaskLinks'
  | 'createTaskLink'
  | 'deleteTaskLink'
  | 'createTaskAssetUpload'
  | 'listTaskAssets'
  | 'completeTaskAssetUpload'
  | 'getTaskAssetDownloadUrl'
  | 'deleteTaskAsset'
  | 'createSession'
  | 'endSession'
  | 'listSessions'
  | 'listSessionUpdates'
  | 'createContextPack'
  | 'getLatestContextPack'
  | 'listMemories'
  | 'listProposals'
  | 'listDecisions'
  | 'getTaskExecutionRecord'
  | 'listRepoBindings'
  | 'createRepoBinding'
>

export type KitmanTuiClient = {
  readonly listTasks: (teamId: string, options?: TaskListOptions) => Effect.Effect<TaskList, KitmanClientError>
  readonly getTask: (taskId: string) => Effect.Effect<Task, KitmanClientError>
  readonly listThreadEntries: (
    taskId: string,
    options?: TaskThreadEntryListOptions
  ) => Effect.Effect<TaskThreadEntryList, KitmanClientError>
  readonly listDependencies: (taskId: string) => Effect.Effect<TaskDependencyList, KitmanClientError>
  readonly createThreadEntry: (
    taskId: string,
    input: TaskThreadEntryCreate
  ) => Effect.Effect<TaskThreadEntry, KitmanClientError>
  readonly answerQuestion: (
    taskId: string,
    questionEntryId: string,
    content: string
  ) => Effect.Effect<TaskThreadEntry, KitmanClientError>
  readonly listLinks: (taskId: string) => Effect.Effect<TaskLinkList, KitmanClientError>
  readonly createLink: (taskId: string, input: TaskLinkCreate) => Effect.Effect<TaskLink, KitmanClientError>
  readonly deleteLink: (linkId: string) => Effect.Effect<TaskLinkDeleteResult, KitmanClientError>
  readonly createAssetUpload: (
    taskId: string,
    input: TaskAssetCreate
  ) => Effect.Effect<TaskAssetUploadResponse, KitmanClientError>
  readonly listAssets: (
    taskId: string,
    options?: TaskAssetListOptions
  ) => Effect.Effect<TaskAssetList, KitmanClientError>
  readonly completeAssetUpload: (assetId: string) => Effect.Effect<TaskAssetCompleteResponse, KitmanClientError>
  readonly getAssetDownloadUrl: (assetId: string) => Effect.Effect<TaskAssetDownloadUrlResponse, KitmanClientError>
  readonly deleteAsset: (assetId: string) => Effect.Effect<TaskAssetDeleteResponse, KitmanClientError>
  readonly createSession: (taskId: string, input: SessionCreate) => Effect.Effect<Session, KitmanClientError>
  readonly endSession: (sessionId: string, input: SessionEnd) => Effect.Effect<Session, KitmanClientError>
  readonly listSessions: (taskId: string) => Effect.Effect<SessionList, KitmanClientError>
  readonly listSessionUpdates: (sessionId: string) => Effect.Effect<SessionUpdateList, KitmanClientError>
  readonly createContextPack: (
    taskId: string,
    input?: ContextPackCreateInput
  ) => Effect.Effect<ContextPackResult, KitmanClientError>
  readonly getLatestContextPack: (
    taskId: string,
    options?: ContextPackLatestOptions
  ) => Effect.Effect<ContextPackResult, KitmanClientError>
  readonly listMemories: (
    workspaceId: string,
    options?: MemoryListOptions
  ) => Effect.Effect<MemoryList, KitmanClientError>
  readonly listProposals: (
    teamId: string,
    options?: ProposalListOptions
  ) => Effect.Effect<ProposalList, KitmanClientError>
  readonly listDecisions: (
    scopeType: 'workspace' | 'team',
    scopeId: string,
    options?: DecisionListOptions
  ) => Effect.Effect<DecisionList, KitmanClientError>
  readonly getExecutionRecord: (taskId: string) => Effect.Effect<TaskExecutionRecord, KitmanClientError>
  readonly listRepoBindings: (teamId: string) => Effect.Effect<RepoBindingList, KitmanClientError>
  readonly createRepoBinding: (
    teamId: string,
    input: RepoBindingCreate
  ) => Effect.Effect<RepoBinding, KitmanClientError>
}

export function createTuiClient(client: TuiSdkClient): KitmanTuiClient {
  return {
    listTasks: (teamId, options = {}) => client.listTasks(teamId, options),
    getTask: taskId => client.getTask(taskId),
    listThreadEntries: (taskId, options = {}) => client.listTaskThreadEntries(taskId, options),
    listDependencies: taskId => client.listTaskDependencies(taskId),
    createThreadEntry: (taskId, input) => client.createTaskThreadEntry(taskId, input),
    answerQuestion: (taskId, questionEntryId, content) =>
      client.answerTaskQuestion(taskId, { questionEntryId, content }),
    listLinks: taskId => client.listTaskLinks(taskId),
    createLink: (taskId, input) => client.createTaskLink(taskId, input),
    deleteLink: linkId => client.deleteTaskLink(linkId),
    createAssetUpload: (taskId, input) => client.createTaskAssetUpload(taskId, input),
    listAssets: (taskId, options = {}) => client.listTaskAssets(taskId, options),
    completeAssetUpload: assetId => client.completeTaskAssetUpload(assetId),
    getAssetDownloadUrl: assetId => client.getTaskAssetDownloadUrl(assetId),
    deleteAsset: assetId => client.deleteTaskAsset(assetId),
    createSession: (taskId, input) => client.createSession(taskId, input),
    endSession: (sessionId, input) => client.endSession(sessionId, input),
    listSessions: taskId => client.listSessions(taskId),
    listSessionUpdates: sessionId => client.listSessionUpdates(sessionId),
    createContextPack: (taskId, input = {}) => client.createContextPack(taskId, input),
    getLatestContextPack: (taskId, options = {}) => client.getLatestContextPack(taskId, options),
    listMemories: (workspaceId, options = {}) => client.listMemories(workspaceId, options),
    listProposals: (teamId, options = {}) => client.listProposals(teamId, options),
    listDecisions: (scopeType, scopeId, options = {}) => client.listDecisions(scopeType, scopeId, options),
    getExecutionRecord: taskId => client.getTaskExecutionRecord(taskId),
    listRepoBindings: teamId => client.listRepoBindings(teamId),
    createRepoBinding: (teamId, input) => client.createRepoBinding(teamId, input)
  }
}
