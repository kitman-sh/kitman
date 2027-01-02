import { TestFailure } from '@kitman/core/test-failure'
import * as Cause from 'effect/Cause'
import {
  DefaultContextPackMode,
  type ContextPackGenerate,
  type ContextRelevanceFeedbackCreate,
  type ContextRelevanceFeedbackCreateResult,
  type ContextPackRetrievalInput,
  type ContextPackRetrievedContext,
  type ContextPackResult,
  type Memory,
  type MemoryListQuery,
  type MemoryPropose,
  type TeamReference,
  type RepoBinding,
  type RepoBindingCreate,
  type Session,
  type SessionEnd,
  type SessionUpdate,
  type SessionUpdateCreate,
  type Task,
  type TaskAsset,
  type TaskAssetCompleteResponse,
  type TaskAssetCreate,
  type TaskAssetDeleteResponse,
  type TaskAssetDownloadUrlResponse,
  type TaskAssetUploadResponse,
  type TaskDependencyList,
  type TaskLink,
  type TaskLinkCreate,
  type TaskExecutionRecord,
  type TaskThreadEntry,
  type TaskThreadEntryCreate,
  type Workspace
} from '@kitman/core'
import { TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, test, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError, InternalError, NotFoundError } from '../http-error'
import {
  AgentToolService,
  AgentToolServiceLive,
  InvalidAgentCapabilityArgumentsError,
  UnsupportedAgentCapabilityError,
  isAgentToolCapabilityName,
  validateAgentToolArguments
} from './agent-tool.service'
import { ContextPackService } from './context-pack.service'
import { ContextFeedbackService } from './context-feedback.service'
import { MemoryService } from './memory.service'
import { TeamService } from './team-context.service'
import { RepoBindingService } from './repo-binding.service'
import { SessionService } from './session.service'
import { TaskAssetService, type TaskAssetDeleteOptions } from './task-asset.service'
import { TaskLinkService } from './task-link.service'
import { TaskParticipationService } from './task-participation.service'
import { TaskService } from './task.service'
import { TaskThreadService } from './task-thread.service'
import { WorkspaceAccessService } from './workspace-access.service'
import { WorkspaceService } from './workspace.service'
import { TaskDependencyService } from './task-dependency.service'
import { TaskExecutionRecordService } from './task-execution-record.service'
import { KitmanFeedbackService } from './kitman-feedback.service'
import { taskFixture } from '../test/task-fixtures'

const actor: ActorContext = {
  actorType: 'delegated_agent',
  actorId: 'agent-1',
  delegatedByUserId: 'user-1',
  toolName: 'OpenCode',
  workspaceId: 'ws_1',
  activeWorkspaceId: 'ws_1'
}

const autonomousActor: ActorContext = {
  actorType: 'agent',
  actorId: 'agent-2',
  agentId: 'agent-2',
  workspaceId: 'ws_1',
  activeWorkspaceId: 'ws_1'
}

const task: Task = taskFixture({
  id: 'task-1',
  taskKey: 'KIT-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  title: 'Wire MCP get tool',
  acceptanceCriteria: [],
  labels: [],
  createdAt: '2026-05-17T00:00:00.000Z',
  updatedAt: '2026-05-17T00:00:00.000Z'
})

const team: TeamReference = { id: 'team-1', workspaceId: 'ws_1', name: 'Team One', key: 'ONE' }

const workspace: Workspace = {
  id: 'ws_1',
  name: 'Workspace One',
  slug: 'workspace-one',
  plan: 'free',
  createdAt: '2026-05-17T00:00:00.000Z',
  updatedAt: '2026-05-17T00:00:00.000Z'
}

const repoBinding: RepoBinding = {
  id: 'repo-binding-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  provider: 'gitlab',
  host: 'gitlab.com',
  owner: 'acme',
  name: 'acme',
  repositoryUrl: 'https://gitlab.com/acme/acme.git',
  defaultTargetBranch: 'main',
  credentialRefs: [{ kind: 'runner_secret', runnerSecretName: 'GITLAB_TOKEN', providerType: 'env' }],
  status: 'active',
  createdAt: '2026-05-17T00:00:00.000Z',
  updatedAt: '2026-05-17T00:00:00.000Z'
}

const contextPackResult: ContextPackResult = {
  contextPackId: 'context-pack-1',
  mode: 'implementation',
  contentMarkdown: '# Context Pack'
}

const retrievedContext: ContextPackRetrievedContext = {
  contextPackId: 'context-pack-1',
  ref: { kind: 'memory', id: 'memory-1', label: 'Use team vocabulary.' },
  contentMarkdown: '# Memory\n\nUse team vocabulary.',
  safety: { rawContentIncluded: false, notes: ['Sanitized fields only.'] }
}

const contextFeedbackResult: ContextRelevanceFeedbackCreateResult = {
  feedback: {
    id: 'context-feedback-1',
    workspaceId: 'ws_1',
    teamId: 'team-1',
    taskId: 'task-1',
    contextPackId: 'context-pack-1',
    kind: 'missing_context',
    content: 'Missing migration convention.',
    createdByActorType: 'delegated_agent',
    createdByActorId: 'agent-1',
    createdAt: '2026-05-17T00:00:00.000Z'
  }
}

const session: Session = {
  id: 'session-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  taskId: 'task-1',
  actorType: 'delegated_agent',
  actorId: 'agent-1',
  delegatedByUserId: 'user-1',
  agentName: 'OpenCode',
  status: 'active',
  startedAt: '2026-05-17T00:00:00.000Z',
  createdAt: '2026-05-17T00:00:00.000Z',
  updatedAt: '2026-05-17T00:00:00.000Z'
}

const sessionUpdate: SessionUpdate = {
  id: 'update-1',
  sessionId: 'session-1',
  taskId: 'task-1',
  kind: 'note',
  content: 'Starting work.',
  metadata: {},
  createdAt: '2026-05-17T00:00:00.000Z'
}

const threadEntry: TaskThreadEntry = {
  id: 'thread-entry-1',
  workspaceId: 'ws_1',
  taskId: 'task-1',
  sessionId: 'session-1',
  kind: 'note',
  content: 'Starting work.',
  metadata: {},
  actorType: 'delegated_agent',
  actorId: 'agent-1',
  delegatedByUserId: 'user-1',
  createdAt: '2026-05-17T00:00:00.000Z'
}

const taskLink: TaskLink = {
  id: 'link-1',
  workspaceId: 'ws_1',
  taskId: 'task-1',
  kind: 'merge_request',
  url: 'https://gitlab.example.com/project/merge_requests/1',
  title: 'Draft implementation MR',
  provider: 'gitlab',
  externalId: '1',
  metadata: {},
  createdByActorType: 'delegated_agent',
  createdByActorId: 'agent-1',
  createdAt: '2026-05-17T00:00:00.000Z'
}

const taskAsset: TaskAsset = {
  id: 'asset-1',
  workspaceId: 'ws_1',
  taskId: 'task-1',
  filename: 'report.txt',
  contentType: 'text/plain',
  byteSize: 11,
  checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
  status: 'pending',
  createdByActorType: 'delegated_agent',
  createdByActorId: 'agent-1',
  delegatedByUserId: 'user-1',
  createdAt: '2026-05-17T00:00:00.000Z',
  updatedAt: '2026-05-17T00:00:00.000Z'
}

const memory: Memory = {
  id: 'memory-1',
  workspaceId: 'ws_1',
  scopeType: 'team',
  scopeId: 'team-1',
  content: 'Use the team vocabulary.',
  status: 'proposed',
  confidence: 'high',
  sourceType: 'session',
  sourceId: 'session-1',
  createdByActorType: 'delegated_agent',
  createdByActorId: 'agent-1',
  createdAt: '2026-05-17T00:00:00.000Z',
  updatedAt: '2026-05-17T00:00:00.000Z'
}

const taskDependencyList: TaskDependencyList = {
  items: [
    {
      id: 'dependency-1',
      workspaceId: 'ws_1',
      dependentTask: {
        redacted: false,
        taskId: 'task-1',
        teamId: 'team-1',
        taskKey: 'KIT-1',
        title: 'Wire MCP get tool',
        state: { id: 'team-1:Todo', name: 'Todo', category: 'unstarted' }
      },
      blockingTask: {
        redacted: false,
        taskId: 'task-2',
        teamId: 'team-1',
        taskKey: 'KIT-2',
        title: 'Add dependency service',
        state: { id: 'team-1:In Review', name: 'In Review', category: 'started' }
      },
      reason: 'Needs dependency reads first.',
      createdAt: '2026-05-17T00:00:00.000Z',
      updatedAt: '2026-05-17T00:00:00.000Z'
    }
  ]
}

const taskExecutionRecord: TaskExecutionRecord = {
  taskId: 'task-1',
  items: [],
  pageInfo: { limit: 20, hasNextPage: false },
  freshness: { generatedAt: '2026-05-17T00:01:00.000Z', isComplete: true, redactedEntryCount: 0 }
}

type ContextPackGenerateCall = {
  readonly actor: ActorContext
  readonly taskId: string
  readonly input: ContextPackGenerate
}

type ContextPackGetCall = {
  readonly actor: ActorContext
  readonly contextPackId: string
}

type ContextPackLatestCall = {
  readonly actor: ActorContext
  readonly taskId: string
  readonly query?: { readonly mode?: ContextPackResult['mode'] }
}

type ContextPackRetrieveCall = {
  readonly actor: ActorContext
  readonly input: ContextPackRetrievalInput
}

type ContextFeedbackRecordCall = {
  readonly actor: ActorContext
  readonly input: ContextRelevanceFeedbackCreate
}

type TaskListCall = {
  readonly teamId: string
  readonly options?: {
    readonly limit?: number
    readonly cursor?: string
    readonly named?: string
    readonly containing?: string
  }
}

type TaskListOverride = (
  teamId: string,
  options: { readonly limit?: number; readonly cursor?: string } | undefined
) => Task[]

type SessionCreateCall = {
  readonly actor: ActorContext
  readonly taskId: string
  readonly input: { readonly summary?: string }
}

type SessionRecordUpdateCall = {
  readonly actor: ActorContext
  readonly sessionId: string
  readonly input: SessionUpdateCreate
}

type SessionEndCall = {
  readonly actor: ActorContext
  readonly sessionId: string
  readonly input: SessionEnd
}

type SessionListCall = {
  readonly actor: ActorContext
  readonly taskId: string
}

type SessionGetCall = {
  readonly actor: ActorContext
  readonly sessionId: string
}

type SessionListUpdatesCall = {
  readonly actor: ActorContext
  readonly sessionId: string
}

type TaskThreadCreateCall = {
  readonly actor: ActorContext
  readonly taskId: string
  readonly input: TaskThreadEntryCreate
}

type TaskThreadListCall = {
  readonly actor: ActorContext
  readonly taskId: string
  readonly options?: { readonly limit?: number; readonly cursor?: string }
}

type TaskLinkCreateCall = {
  readonly actor: ActorContext
  readonly taskId: string
  readonly input: TaskLinkCreate
}

type TaskAssetCreateUploadCall = {
  readonly actor: ActorContext
  readonly taskId: string
  readonly input: TaskAssetCreate
}

type TaskAssetCall = {
  readonly actor: ActorContext
  readonly assetId: string
  readonly options?: TaskAssetDeleteOptions
}

type TaskDependencyListCall = {
  readonly actor: ActorContext
  readonly taskId: string
}

type TaskExecutionRecordListCall = {
  readonly taskId: string
  readonly workspaceId: string
  readonly query: { readonly limit?: number; readonly cursor?: string }
}

type MemoryListCall = {
  readonly actor: ActorContext
  readonly workspaceId: string
  readonly query?: MemoryListQuery
}

type MemoryGetCall = {
  readonly actor: ActorContext
  readonly memoryId: string
}

type MemoryProposeCall = {
  readonly actor: ActorContext
  readonly workspaceId: string
  readonly input: MemoryPropose
}

type RepoBindingListCall = {
  readonly workspaceId: string
  readonly teamId?: string
  readonly reader?: TeamReaderValue | undefined
}

type RepoBindingCreateCall = {
  readonly workspaceId: string
  readonly input: RepoBindingCreate
  readonly may: { readonly changeSettings: boolean }
}

type WorkspaceAccessCall = {
  readonly method: 'requireWorkspaceMember'
  readonly actor: ActorContext
  readonly workspaceId: string
}

type WorkspaceListCall = {
  readonly actor: ActorContext
}

function createService(
  input: {
    readonly task?: Task
    readonly createdTask?: Task
    readonly updatedTask?: Task
    readonly tasks?: readonly Task[]
    readonly taskListOverride?: TaskListOverride
    /** Pages by cursor, for lookups that page on. */
    readonly taskPages?: Readonly<Record<string, { readonly items: Task[]; readonly nextCursor?: string }>>
    readonly taskListCalls?: TaskListCall[]
    readonly taskCreationReplay?: Task
    readonly team?: TeamReference
    readonly teams?: readonly TeamReference[]
    readonly teamGetNotFoundIds?: readonly string[]
    readonly contextPackResult?: ContextPackResult
    readonly retrievedContext?: ContextPackRetrievedContext
    readonly contextFeedbackResult?: ContextRelevanceFeedbackCreateResult
    readonly contextPackError?: Error
    readonly contextPackGenerateCalls?: ContextPackGenerateCall[]
    readonly contextPackGetCalls?: ContextPackGetCall[]
    readonly contextPackLatestCalls?: ContextPackLatestCall[]
    readonly contextPackRetrieveCalls?: ContextPackRetrieveCall[]
    readonly contextFeedbackRecordCalls?: ContextFeedbackRecordCall[]
    readonly feedbackCalls?: { readonly operation: string; readonly actor: ActorContext; readonly args: unknown }[]
    readonly session?: Session
    readonly endedSession?: Session
    readonly sessions?: readonly Session[]
    readonly sessionUpdate?: SessionUpdate
    readonly sessionUpdates?: readonly SessionUpdate[]
    readonly sessionListCalls?: SessionListCall[]
    readonly sessionGetCalls?: SessionGetCall[]
    readonly sessionListUpdatesCalls?: SessionListUpdatesCall[]
    readonly sessionCreateCalls?: SessionCreateCall[]
    readonly sessionRecordUpdateCalls?: SessionRecordUpdateCall[]
    readonly sessionEndCalls?: SessionEndCall[]
    readonly threadEntry?: TaskThreadEntry
    readonly taskThreadCreateCalls?: TaskThreadCreateCall[]
    readonly taskThreadListCalls?: TaskThreadListCall[]
    readonly taskLink?: TaskLink
    readonly taskLinkThreadEntryId?: string
    readonly taskLinkCreateCalls?: TaskLinkCreateCall[]
    readonly taskAssetUploadResponse?: TaskAssetUploadResponse
    readonly taskAssetCompleteResponse?: TaskAssetCompleteResponse
    readonly taskAssetDownloadUrlResponse?: TaskAssetDownloadUrlResponse
    readonly taskAssetDeleteResponse?: TaskAssetDeleteResponse
    readonly taskAssetCreateUploadCalls?: TaskAssetCreateUploadCall[]
    readonly taskAssetCompleteCalls?: TaskAssetCall[]
    readonly taskAssetDownloadUrlCalls?: TaskAssetCall[]
    readonly taskAssetDeleteCalls?: TaskAssetCall[]
    readonly taskDependencyList?: TaskDependencyList
    readonly taskDependencyListCalls?: TaskDependencyListCall[]
    readonly taskExecutionRecord?: TaskExecutionRecord
    readonly taskExecutionRecordListCalls?: TaskExecutionRecordListCall[]
    readonly taskExecutionRecordReaders?: (TeamReaderValue | undefined)[]
    readonly memory?: Memory
    readonly memories?: readonly Memory[]
    readonly memoryError?: Error
    readonly memoryListCalls?: MemoryListCall[]
    readonly memoryGetCalls?: MemoryGetCall[]
    readonly memoryProposeCalls?: MemoryProposeCall[]
    readonly memoryAlreadyProposed?: true
    readonly repoBindings?: readonly RepoBinding[]
    readonly repoBinding?: RepoBinding
    readonly repoBindingListCalls?: RepoBindingListCall[]
    readonly repoBindingCreateCalls?: RepoBindingCreateCall[]
    readonly workspaceAccessCalls?: WorkspaceAccessCall[]
    readonly workspaceListCalls?: WorkspaceListCall[]
    readonly workspaces?: readonly Workspace[]
    readonly workspaceRole?: string
    readonly member?: boolean
  } = {}
) {
  const teamItems = input.teams ?? (input.team === undefined ? [] : [input.team])

  const context = Context.empty().pipe(
    Context.add(
      TaskService,
      TaskService.of({
        list: (teamId, options) =>
          Effect.sync(() => {
            input.taskListCalls?.push({
              teamId,
              ...(options === undefined ? undefined : { options })
            })

            if (input.taskListOverride !== undefined) return { items: input.taskListOverride(teamId, options) }

            if (input.taskPages !== undefined) return input.taskPages[options?.cursor ?? 'first'] ?? { items: [] }

            return { items: [...(input.tasks ?? [])] }
          }),
        get: () =>
          input.task === undefined ? Effect.fail(new NotFoundError('Task not found')) : Effect.succeed(input.task)
      })
    ),
    Context.add(
      TeamService,
      TeamService.of({
        listDirectory: workspaceId => Effect.succeed(teamItems.filter(item => item.workspaceId === workspaceId)),
        get: (teamId, workspaceId) => {
          const matched = teamItems.find(
            item =>
              (item.id === teamId || (workspaceId !== undefined && item.key === teamId)) &&
              (workspaceId === undefined || item.workspaceId === workspaceId)
          )

          return matched === undefined || input.teamGetNotFoundIds?.includes(teamId)
            ? Effect.fail(new NotFoundError('Team not found'))
            : Effect.succeed(matched)
        }
      })
    ),
    Context.add(
      WorkspaceService,
      WorkspaceService.of({
        list: actualActor =>
          Effect.sync(() => {
            input.workspaceListCalls?.push({ actor: actualActor })

            return { items: [...(input.workspaces ?? [workspace])] }
          }),
        create: () => Effect.fail(new TestFailure({ message: 'not used' })),
        get: () => Effect.fail(new TestFailure({ message: 'not used' })),
        update: () => Effect.fail(new TestFailure({ message: 'not used' })),
        setActive: () => Effect.fail(new TestFailure({ message: 'not used' })),
        agentFeedback: () => Effect.fail(new TestFailure({ message: 'not used' })),
        setAgentFeedback: () => Effect.fail(new TestFailure({ message: 'not used' })),
        delete: () => Effect.fail(new TestFailure({ message: 'not used' }))
      })
    ),
    Context.add(
      ContextPackService,
      ContextPackService.of({
        generate: (actualActor, taskId, generateInput) =>
          Effect.gen(function* () {
            input.contextPackGenerateCalls?.push({ actor: actualActor, taskId, input: generateInput })

            if (input.contextPackError !== undefined) return yield* Effect.fail(input.contextPackError)

            return input.contextPackResult ?? contextPackResult
          }),
        get: (actualActor, contextPackId) =>
          Effect.gen(function* () {
            input.contextPackGetCalls?.push({ actor: actualActor, contextPackId })

            if (input.contextPackError !== undefined) return yield* Effect.fail(input.contextPackError)

            return input.contextPackResult ?? contextPackResult
          }),
        latest: (actualActor, taskId, query) =>
          Effect.gen(function* () {
            input.contextPackLatestCalls?.push({
              actor: actualActor,
              taskId,
              ...(query === undefined ? undefined : { query })
            })

            if (input.contextPackError !== undefined) return yield* Effect.fail(input.contextPackError)

            return input.contextPackResult ?? contextPackResult
          }),
        retrieve: (actualActor, retrieveInput) =>
          Effect.gen(function* () {
            input.contextPackRetrieveCalls?.push({ actor: actualActor, input: retrieveInput })

            if (input.contextPackError !== undefined) return yield* Effect.fail(input.contextPackError)

            return input.retrievedContext ?? retrievedContext
          }),
        invalidateTask: () => Effect.void
      })
    ),
    Context.add(
      KitmanFeedbackService,
      KitmanFeedbackService.of({
        preview: () => Effect.die('not used'),
        send: () => Effect.die('not used'),
        sendBug: () => Effect.die('not used'),
        intake: () => Effect.die('not used'),
        intakeStatus: () => Effect.die('not used'),
        taskFeedback: () => Effect.die('not used'),
        block: () => Effect.die('not used'),
        prepareBug: () => Effect.die('not used'),
        confirmQuestion: () => Effect.die('not used'),
        confirmedFiler: {
          configured: false,
          hosting: 'cloud',
          kitmanVersion: undefined,
          file: () => Effect.die('not used')
        },
        draftIdea: (actualActor, workspaceId, draft) =>
          Effect.sync(() => {
            input.feedbackCalls?.push({ operation: 'draftIdea', actor: actualActor, args: { workspaceId, draft } })

            return {
              id: 'draft-1',
              kind: 'idea' as const,
              text: draft.text,
              runId: draft.runId,
              createdAt: '2026-12-07T00:00:00.000Z'
            }
          }),
        drafts: () => Effect.die('not used'),
        editDraft: () => Effect.die('not used'),
        discardDraft: () => Effect.die('not used'),
        list: (actualActor, workspaceId, query) =>
          Effect.sync(() => {
            input.feedbackCalls?.push({ operation: 'list', actor: actualActor, args: { workspaceId, query } })

            return { items: [] }
          }),
        get: (actualActor, workspaceId, feedbackId) =>
          Effect.sync(() => {
            input.feedbackCalls?.push({ operation: 'get', actor: actualActor, args: { workspaceId, feedbackId } })

            return {
              id: feedbackId,
              kind: 'bug' as const,
              status: 'received' as const,
              createdAt: '2026-12-06T10:00:00.000Z'
            }
          }),
        resolve: (actualActor, taskId, resolveInput) =>
          Effect.sync(() => {
            input.feedbackCalls?.push({ operation: 'resolve', actor: actualActor, args: { taskId, resolveInput } })

            return { taskId, feedback: 1 }
          })
      })
    ),
    Context.add(
      ContextFeedbackService,
      ContextFeedbackService.of({
        record: (actualActor, recordInput) =>
          Effect.sync(() => {
            input.contextFeedbackRecordCalls?.push({ actor: actualActor, input: recordInput })

            return input.contextFeedbackResult ?? contextFeedbackResult
          })
      })
    ),
    Context.add(
      SessionService,
      SessionService.of({
        create: (actualActor, taskId, createInput) =>
          Effect.sync(() => {
            input.sessionCreateCalls?.push({ actor: actualActor, taskId, input: createInput })

            return input.session ?? session
          }),
        list: (actualActor, taskId) =>
          Effect.sync(() => {
            input.sessionListCalls?.push({ actor: actualActor, taskId })

            return { items: [...(input.sessions ?? [input.session ?? session])] }
          }),
        get: (actualActor, sessionId) =>
          Effect.sync(() => {
            input.sessionGetCalls?.push({ actor: actualActor, sessionId })

            return { ...(input.session ?? session), id: sessionId }
          }),
        listUpdates: (actualActor, sessionId) =>
          Effect.sync(() => {
            input.sessionListUpdatesCalls?.push({ actor: actualActor, sessionId })

            return { items: [...(input.sessionUpdates ?? [input.sessionUpdate ?? sessionUpdate])] }
          }),
        end: (actualActor, sessionId, endInput) =>
          Effect.sync(() => {
            input.sessionEndCalls?.push({ actor: actualActor, sessionId, input: endInput })

            return (
              input.endedSession ?? {
                ...(input.session ?? session),
                id: sessionId,
                status: 'ended',
                ...(endInput.summary === undefined ? undefined : { summary: endInput.summary }),
                endedAt: '2026-05-17T01:00:00.000Z'
              }
            )
          }),
        recordUpdate: (actualActor, sessionId, updateInput) =>
          Effect.sync(() => {
            input.sessionRecordUpdateCalls?.push({ actor: actualActor, sessionId, input: updateInput })

            return (
              input.sessionUpdate ?? {
                ...sessionUpdate,
                sessionId,
                kind: updateInput.kind,
                content: updateInput.content,
                metadata: updateInput.metadata ?? {}
              }
            )
          })
      })
    ),
    Context.add(
      MemoryService,
      MemoryService.of({
        list: (actualActor, workspaceId, query) =>
          Effect.gen(function* () {
            input.memoryListCalls?.push({
              actor: actualActor,
              workspaceId,
              ...(query === undefined ? undefined : { query })
            })

            if (input.memoryError !== undefined) return yield* Effect.fail(input.memoryError)

            return { items: [...(input.memories ?? [input.memory ?? memory])] }
          }),
        proposals: () => Effect.fail(new TestFailure({ message: 'not used' })),
        get: (actualActor, memoryId) =>
          Effect.gen(function* () {
            input.memoryGetCalls?.push({ actor: actualActor, memoryId })

            if (input.memoryError !== undefined) return yield* Effect.fail(input.memoryError)

            return { ...(input.memory ?? memory), id: memoryId }
          }),
        propose: (actualActor, workspaceId, proposeInput) =>
          Effect.gen(function* () {
            input.memoryProposeCalls?.push({ actor: actualActor, workspaceId, input: proposeInput })

            if (input.memoryError !== undefined) return yield* Effect.fail(input.memoryError)

            if (input.memoryAlreadyProposed) return { status: 'already_proposed' as const }

            return (
              input.memory ?? {
                ...memory,
                workspaceId,
                scopeType: proposeInput.scopeType ?? 'workspace',
                scopeId: proposeInput.scopeId ?? workspaceId,
                content: proposeInput.content,
                confidence: proposeInput.confidence ?? 'medium'
              }
            )
          }),
        edit: () => Effect.fail(new TestFailure({ message: 'not used' })),
        approve: () => Effect.fail(new TestFailure({ message: 'not used' })),
        reject: () => Effect.fail(new TestFailure({ message: 'not used' })),
        deprecate: () => Effect.fail(new TestFailure({ message: 'not used' })),
        withdraw: () => Effect.fail(new TestFailure({ message: 'not used' }))
      })
    ),
    Context.add(
      RepoBindingService,
      RepoBindingService.of({
        subscribeWebhooks: Effect.succeed({ subscribed: 0, failed: 0 }),
        list: (workspaceId, teamId) =>
          Effect.map(TeamReader, reader => {
            input.repoBindingListCalls?.push({
              workspaceId,
              ...(teamId === undefined ? undefined : { teamId, reader })
            })

            const items = [...(input.repoBindings ?? [input.repoBinding ?? repoBinding])].filter(
              item => item.workspaceId === workspaceId && (teamId === undefined || item.teamId === teamId)
            )

            return { items }
          }),
        create: (workspaceId, createInput, may) =>
          Effect.sync(() => {
            input.repoBindingCreateCalls?.push({ workspaceId, input: createInput, may })

            return (
              input.repoBinding ?? {
                ...repoBinding,
                workspaceId,
                ...createInput,
                credentialRefs: createInput.credentialRefs ?? [{ kind: 'none' as const }]
              }
            )
          }),
        getTeamSettings: () => Effect.fail(new TestFailure({ message: 'not used' })),
        updateTeamSettings: () => Effect.fail(new TestFailure({ message: 'not used' })),
        resolve: () => Effect.fail(new TestFailure({ message: 'not used' })),
        remove: () => Effect.fail(new TestFailure({ message: 'not used' })),
        declineSurfaceOffer: () => Effect.fail(new TestFailure({ message: 'not used' })),
        reofferSurface: () => Effect.fail(new TestFailure({ message: 'not used' })),
        webhook: () => Effect.fail(new TestFailure({ message: 'not used' })),
        listServed: () => Effect.fail(new TestFailure({ message: 'not used' })),
        listActive: workspaceId =>
          Effect.sync(() => {
            input.repoBindingListCalls?.push({ workspaceId })

            return [...(input.repoBindings ?? [input.repoBinding ?? repoBinding])].filter(
              item => item.workspaceId === workspaceId && item.status === 'active'
            )
          })
      })
    ),
    Context.add(
      TaskThreadService,
      TaskThreadService.of({
        create: (actualActor, taskId, threadInput) =>
          Effect.sync(() => {
            input.taskThreadCreateCalls?.push({ actor: actualActor, taskId, input: threadInput })

            return (
              input.threadEntry ?? {
                ...threadEntry,
                taskId,
                kind: threadInput.kind,
                content: threadInput.content,
                metadata: threadInput.metadata ?? {}
              }
            )
          }),
        list: (actualActor, taskId, options) =>
          Effect.sync(() => {
            input.taskThreadListCalls?.push({
              actor: actualActor,
              taskId,
              ...(options === undefined ? undefined : { options })
            })

            return { items: [input.threadEntry ?? threadEntry] }
          }),
        react: () => Effect.die('not used')
      })
    ),
    Context.add(
      TaskLinkService,
      TaskLinkService.of({
        create: (actualActor, taskId, linkInput) =>
          Effect.sync(() => {
            input.taskLinkCreateCalls?.push({ actor: actualActor, taskId, input: linkInput })

            return {
              link: input.taskLink ?? {
                ...taskLink,
                taskId,
                kind: linkInput.kind,
                url: linkInput.url,
                ...(linkInput.title === undefined ? undefined : { title: linkInput.title }),
                ...(linkInput.provider === undefined ? undefined : { provider: linkInput.provider }),
                ...(linkInput.externalId === undefined ? undefined : { externalId: linkInput.externalId }),
                metadata: linkInput.metadata ?? {}
              },
              threadEntryId: input.taskLinkThreadEntryId ?? 'thread-entry-link-1'
            }
          }),
        list: () => Effect.fail(new TestFailure({ message: 'not used' })),
        delete: () => Effect.fail(new TestFailure({ message: 'not used' }))
      })
    ),
    Context.add(
      TaskAssetService,
      TaskAssetService.of({
        createUpload: (actualActor, taskId, assetInput) =>
          Effect.sync(() => {
            input.taskAssetCreateUploadCalls?.push({ actor: actualActor, taskId, input: assetInput })

            return (
              input.taskAssetUploadResponse ?? {
                asset: taskAsset,
                upload: {
                  method: 'PUT',
                  url: 'https://upload.example/presigned',
                  expiresAt: '2026-05-17T00:15:00.000Z',
                  headers: { 'content-type': 'text/plain' }
                }
              }
            )
          }),
        list: () => Effect.fail(new TestFailure({ message: 'not used' })),
        complete: (actualActor, assetId) =>
          Effect.sync(() => {
            input.taskAssetCompleteCalls?.push({ actor: actualActor, assetId })

            return input.taskAssetCompleteResponse ?? { asset: { ...taskAsset, id: assetId, status: 'available' } }
          }),
        getDownloadUrl: (actualActor, assetId) =>
          Effect.sync(() => {
            input.taskAssetDownloadUrlCalls?.push({ actor: actualActor, assetId })

            return (
              input.taskAssetDownloadUrlResponse ?? {
                download: {
                  method: 'GET',
                  url: 'https://download.example/presigned',
                  expiresAt: '2026-05-17T00:15:00.000Z'
                }
              }
            )
          }),
        delete: (actualActor, assetId, deleteOptions) =>
          Effect.sync(() => {
            input.taskAssetDeleteCalls?.push({
              actor: actualActor,
              assetId,
              ...(deleteOptions === undefined ? undefined : { options: deleteOptions })
            })

            return input.taskAssetDeleteResponse ?? { deleted: true }
          })
      })
    ),
    Context.add(
      TaskDependencyService,
      TaskDependencyService.of({
        list: (actualActor, taskId) =>
          Effect.sync(() => {
            input.taskDependencyListCalls?.push({ actor: actualActor, taskId })

            return input.taskDependencyList ?? taskDependencyList
          })
      })
    ),
    Context.add(
      TaskParticipationService,
      TaskParticipationService.of({
        listMembers: () => Effect.fail(new TestFailure({ message: 'not used' })),
        addMember: () => Effect.fail(new TestFailure({ message: 'not used' })),
        removeMember: () => Effect.fail(new TestFailure({ message: 'not used' }))
      })
    ),
    Context.add(
      TaskExecutionRecordService,
      TaskExecutionRecordService.of({
        rebuild: () => Effect.void,
        list: request =>
          Effect.map(TeamReader, reader => {
            input.taskExecutionRecordListCalls?.push(request)
            input.taskExecutionRecordReaders?.push(reader)

            return input.taskExecutionRecord ?? taskExecutionRecord
          })
      })
    ),
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: (actualActor, workspaceId) =>
          Effect.suspend(() => {
            input.workspaceAccessCalls?.push({ method: 'requireWorkspaceMember', actor: actualActor, workspaceId })

            return input.member === false
              ? Effect.fail(new ForbiddenError('Workspace membership required'))
              : Effect.succeed(input.workspaceRole === undefined ? {} : { workspaceRole: input.workspaceRole })
          })
      })
    )
  )

  return Effect.runPromise(AgentToolService.pipe(Effect.provide(AgentToolServiceLive), Effect.provide(context)))
}

describe('AgentToolService capability contracts', () => {
  test('recognizes the approved Kitman capability names', () => {
    expect(isAgentToolCapabilityName('kitman_get_task')).toBe(true)
    expect(isAgentToolCapabilityName('kitman_list_repo_bindings')).toBe(true)
    expect(isAgentToolCapabilityName('kitman_delete_everything')).toBe(false)
    expect(isAgentToolCapabilityName('kitman_create_task')).toBe(false)
    expect(isAgentToolCapabilityName('kitman_update_task')).toBe(false)
  })

  test('validates known capability arguments against shared schemas', () => {
    expect(validateAgentToolArguments('kitman_get_task', { taskId: 'task-1' })).toEqual({ taskId: 'task-1' })
    expect(validateAgentToolArguments('kitman_get_task', { taskId: 'CBL-012', teamId: 'team-1' })).toEqual({
      taskId: 'CBL-012',
      teamId: 'team-1'
    })
    expect(
      validateAgentToolArguments('kitman_resolve_team_context', {
        workspaceId: 'ws_2',
        repoIdentity: { host: 'gitlab.com', owner: 'acme', name: 'acme' }
      })
    ).toEqual({ workspaceId: 'ws_2', repoIdentity: { host: 'gitlab.com', owner: 'acme', name: 'acme' } })
    expect(() => validateAgentToolArguments('kitman_get_task', {})).toThrow(InvalidAgentCapabilityArgumentsError)
    expect(() => validateAgentToolArguments('kitman_search_tasks', { limit: 51 })).toThrow(
      InvalidAgentCapabilityArgumentsError
    )
    expect(() =>
      validateAgentToolArguments('kitman_create_repo_binding', { teamId: 'team-1', provider: 'gitlab' })
    ).toThrow(InvalidAgentCapabilityArgumentsError)
  })
})

describe('AgentToolServiceLive', () => {
  it.effect('fails unsupported capability names with a stable application error', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService())

      expect(
        Cause.squash(yield* Effect.flip(Effect.sandbox(service.dispatch(actor, 'kitman_delete_everything', {}))))
      ).toMatchObject({
        code: 'unsupported_agent_capability',
        status: 400
      })
      expect(
        Cause.squash(yield* Effect.flip(Effect.sandbox(service.dispatch(actor, 'kitman_delete_everything', {}))))
      ).toBeInstanceOf(UnsupportedAgentCapabilityError)
    })
  )

  it.effect('validates arguments before dispatching known capabilities', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService())

      expect(
        Cause.squash(yield* Effect.flip(Effect.sandbox(service.dispatch(actor, 'kitman_get_task', {}))))
      ).toBeInstanceOf(InvalidAgentCapabilityArgumentsError)
    })
  )

  it.effect('resolves explicit Team context for delegated credentials without actor workspace metadata', () =>
    Effect.gen(function* () {
      const workspaceAccessCalls: WorkspaceAccessCall[] = []

      const actorWithoutWorkspace: ActorContext = {
        actorType: 'delegated_agent',
        actorId: 'agent-1',
        delegatedByUserId: 'user-1',
        toolName: 'OpenCode'
      }

      const service = yield* Effect.promise(() => createService({ team, workspaceAccessCalls }))

      expect(
        yield* service.dispatch(actorWithoutWorkspace, 'kitman_resolve_team_context', {
          teamId: 'team-1'
        })
      ).toEqual({
        workspaceId: 'ws_1',
        preferredTeamId: 'team-1',
        resolutionSource: 'explicit',
        warnings: [],
        candidates: [team]
      })
      expect(workspaceAccessCalls).toEqual([
        { method: 'requireWorkspaceMember', actor: actorWithoutWorkspace, workspaceId: 'ws_1' }
      ])
    })
  )

  it.effect('fetches a Task when the actor is a member of its Workspace', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService({ task, team }))

      expect(yield* service.dispatch(actor, 'kitman_get_task', { taskId: 'task-1' })).toEqual({
        task
      })
    })
  )

  it.effect('resolves Team context from a sanitized repo identity in the selected Workspace', () =>
    Effect.gen(function* () {
      const repoBindingListCalls: RepoBindingListCall[] = []
      const workspaceAccessCalls: WorkspaceAccessCall[] = []

      const service = yield* Effect.promise(() =>
        createService({
          team,
          repoBindingListCalls,
          workspaceAccessCalls
        })
      )

      expect(
        yield* service.dispatch(actor, 'kitman_resolve_team_context', {
          workspaceId: 'ws_1',
          repoIdentity: {
            host: 'gitlab.com',
            owner: 'acme',
            name: 'acme',
            normalizedUrl: 'https://gitlab.com/acme/acme.git'
          }
        })
      ).toEqual({
        workspaceId: 'ws_1',
        preferredTeamId: 'team-1',
        repoIdentity: {
          host: 'gitlab.com',
          owner: 'acme',
          name: 'acme',
          normalizedUrl: 'https://gitlab.com/acme/acme.git'
        },
        resolutionSource: 'repo_binding',
        warnings: [],
        candidates: [team]
      })
      expect(workspaceAccessCalls.map(call => ({ method: call.method, workspaceId: call.workspaceId }))).toEqual([
        { method: 'requireWorkspaceMember', workspaceId: 'ws_1' }
      ])
      expect(repoBindingListCalls).toEqual([{ workspaceId: 'ws_1' }])
    })
  )

  it.effect('resolves Team context from RepoBinding when an explicit Team default is stale', () =>
    Effect.gen(function* () {
      const staleTeamId = '019e8e7c-bb3e-70af-8229-8ea6acc5fd9d'
      const repoBindingListCalls: RepoBindingListCall[] = []

      const service = yield* Effect.promise(() =>
        createService({
          team,
          teamGetNotFoundIds: [staleTeamId],
          repoBindingListCalls
        })
      )

      expect(
        yield* service.dispatch(actor, 'kitman_resolve_team_context', {
          workspaceId: 'ws_1',
          teamId: staleTeamId,
          repoIdentity: {
            host: 'gitlab.com',
            owner: 'acme',
            name: 'acme',
            normalizedUrl: 'https://gitlab.com/acme/acme.git'
          }
        })
      ).toMatchObject({
        workspaceId: 'ws_1',
        preferredTeamId: 'team-1',
        resolutionSource: 'repo_binding',
        warnings: [`Explicit Team ${staleTeamId} was not found; resolved from repository RepoBinding instead.`],
        candidates: [expect.objectContaining({ id: 'team-1' })]
      })
      expect(repoBindingListCalls).toEqual([{ workspaceId: 'ws_1' }])
    })
  )

  it.effect('matches GitLab subgroup RepoBindings by full owner namespace', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          team,
          repoBinding: {
            ...repoBinding,
            owner: 'acme/kitman',
            name: 'platform',
            repositoryUrl: 'git@gitlab.com:acme/kitman/platform.git'
          }
        })
      )

      expect(
        yield* service.dispatch(actor, 'kitman_resolve_team_context', {
          workspaceId: 'ws_1',
          repoIdentity: {
            host: 'gitlab.com',
            owner: 'acme/kitman',
            name: 'platform',
            normalizedUrl: 'https://gitlab.com/acme/kitman/platform.git'
          }
        })
      ).toMatchObject({
        workspaceId: 'ws_1',
        preferredTeamId: 'team-1',
        resolutionSource: 'repo_binding',
        warnings: [],
        candidates: [expect.objectContaining({ id: 'team-1' })]
      })
    })
  )

  it.effect('ignores non-UUID explicit Team values when repo identity is present', () =>
    Effect.gen(function* () {
      const repoBindingListCalls: RepoBindingListCall[] = []

      const service = yield* Effect.promise(() =>
        createService({
          team,
          repoBindingListCalls
        })
      )

      expect(
        yield* service.dispatch(actor, 'kitman_resolve_team_context', {
          workspaceId: 'ws_1',
          teamId: 'team-one',
          repoIdentity: {
            host: 'gitlab.com',
            owner: 'acme',
            name: 'acme',
            normalizedUrl: 'https://gitlab.com/acme/acme.git'
          }
        })
      ).toMatchObject({
        workspaceId: 'ws_1',
        preferredTeamId: 'team-1',
        resolutionSource: 'repo_binding',
        warnings: [],
        candidates: [expect.objectContaining({ id: 'team-1' })]
      })
      expect(repoBindingListCalls).toEqual([{ workspaceId: 'ws_1' }])
    })
  )

  it.effect('resolves Team context from RepoBinding across actor Workspaces when no active Workspace is set', () =>
    Effect.gen(function* () {
      const actorWithoutWorkspace: ActorContext = {
        actorType: 'delegated_agent',
        actorId: 'agent-1',
        delegatedByUserId: 'user-1',
        toolName: 'OpenCode'
      }

      const repoBindingListCalls: RepoBindingListCall[] = []
      const workspaceAccessCalls: WorkspaceAccessCall[] = []
      const workspaceListCalls: WorkspaceListCall[] = []

      const teamInRepoWorkspace: TeamReference = {
        ...team,
        id: 'team-2',
        workspaceId: 'ws_2',
        name: 'Kitman Platform',
        key: 'KP'
      }

      const service = yield* Effect.promise(() =>
        createService({
          teams: [team, teamInRepoWorkspace],
          workspaces: [workspace, { ...workspace, id: 'ws_2', name: 'Workspace Two', slug: 'workspace-two' }],
          repoBindings: [
            {
              ...repoBinding,
              workspaceId: 'ws_2',
              teamId: 'team-2',
              owner: 'acme/kitman',
              name: 'platform',
              repositoryUrl: 'git@gitlab.com:acme/kitman/platform.git'
            }
          ],
          repoBindingListCalls,
          workspaceAccessCalls,
          workspaceListCalls
        })
      )

      expect(
        yield* service.dispatch(actorWithoutWorkspace, 'kitman_resolve_team_context', {
          repoIdentity: {
            host: 'gitlab.com',
            owner: 'acme/kitman',
            name: 'platform',
            normalizedUrl: 'https://gitlab.com/acme/kitman/platform.git'
          }
        })
      ).toMatchObject({
        workspaceId: 'ws_2',
        preferredTeamId: 'team-2',
        resolutionSource: 'repo_binding',
        warnings: [],
        candidates: [expect.objectContaining({ id: 'team-2', workspaceId: 'ws_2' })]
      })
      expect(workspaceListCalls).toEqual([{ actor: actorWithoutWorkspace }])
      expect(workspaceAccessCalls.map(call => ({ method: call.method, workspaceId: call.workspaceId }))).toEqual([
        { method: 'requireWorkspaceMember', workspaceId: 'ws_1' },
        { method: 'requireWorkspaceMember', workspaceId: 'ws_2' }
      ])
      expect(repoBindingListCalls).toEqual([{ workspaceId: 'ws_1' }, { workspaceId: 'ws_2' }])
    })
  )

  it.live.each(['__auto__', 'auto', 'unknown', 'current', ' ', '.', './platform', 'team-one'])(
    'ignores non-UUID generated-tool %s placeholder ids when resolving from RepoBinding',
    placeholderId =>
      Effect.gen(function* () {
        const service = yield* Effect.promise(() =>
          createService({
            team,
            repoBinding: {
              ...repoBinding,
              owner: 'acme/kitman',
              name: 'platform',
              repositoryUrl: 'git@gitlab.com:acme/kitman/platform.git'
            }
          })
        )

        expect(
          yield* service.dispatch(actor, 'kitman_resolve_team_context', {
            workspaceId: placeholderId,
            teamId: placeholderId,
            repoIdentity: {
              host: 'gitlab.com',
              owner: 'acme/kitman',
              name: 'platform',
              normalizedUrl: 'https://gitlab.com/acme/kitman/platform.git'
            }
          })
        ).toMatchObject({
          workspaceId: 'ws_1',
          preferredTeamId: 'team-1',
          resolutionSource: 'repo_binding',
          warnings: [],
          candidates: [expect.objectContaining({ id: 'team-1' })]
        })
      })
  )

  it.effect('matches RepoBindings when generated tools pass an SSH remote as normalizedUrl', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          team,
          repoBinding: {
            ...repoBinding,
            owner: 'acme/kitman',
            name: 'platform',
            repositoryUrl: 'https://gitlab.com/acme/kitman/platform.git'
          }
        })
      )

      expect(
        yield* service.dispatch(actor, 'kitman_resolve_team_context', {
          workspaceId: '__auto__',
          teamId: '__auto__',
          repoIdentity: {
            host: 'gitlab.com',
            owner: 'acme/kitman',
            name: 'platform',
            normalizedUrl: 'git@gitlab.com:acme/kitman/platform.git'
          }
        })
      ).toMatchObject({
        workspaceId: 'ws_1',
        preferredTeamId: 'team-1',
        resolutionSource: 'repo_binding',
        warnings: [],
        candidates: [expect.objectContaining({ id: 'team-1' })]
      })
    })
  )

  it.effect('resolves Team context in a non-active Workspace when explicitly requested', () =>
    Effect.gen(function* () {
      const workspaceAccessCalls: WorkspaceAccessCall[] = []
      const teamInOtherWorkspace = { ...team, workspaceId: 'ws_2' }

      const service = yield* Effect.promise(() =>
        createService({
          team: teamInOtherWorkspace,
          workspaceAccessCalls,
          workspaceRole: 'owner'
        })
      )

      expect(yield* service.dispatch(actor, 'kitman_resolve_team_context', { workspaceId: 'ws_2' })).toMatchObject({
        workspaceId: 'ws_2',
        resolutionSource: 'workspace',
        candidates: [expect.objectContaining({ workspaceId: 'ws_2' })]
      })
      expect(workspaceAccessCalls.map(call => call.workspaceId)).toEqual(['ws_2'])
    })
  )

  it.effect('fetches a Task by exact name inside the requested Team', () =>
    Effect.gen(function* () {
      const namedTask = { ...task, title: 'CBL-012' }
      const taskListCalls: TaskListCall[] = []

      const service = yield* Effect.promise(() => createService({ tasks: [namedTask], team, taskListCalls }))

      expect(yield* service.dispatch(actor, 'kitman_get_task', { taskId: 'CBL-012', teamId: 'team-1' })).toEqual({
        task: namedTask
      })
      expect(taskListCalls).toEqual([{ teamId: 'team-1', options: { limit: 100 } }])
    })
  )

  it.effect('fetches a Task by its Team key inside the requested Team', () =>
    Effect.gen(function* () {
      const keyedTask: Task = taskFixture({
        taskKey: 'CBL-12',
        title: 'Implement local MCP binding'
      })

      const service = yield* Effect.promise(() => createService({ tasks: [keyedTask], team }))

      expect(yield* service.dispatch(actor, 'kitman_get_task', { taskId: 'cbl-12', teamId: 'team-1' })).toEqual({
        task: keyedTask
      })
    })
  )

  it.effect('rejects ambiguous Task names inside a Team', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          tasks: [task, { ...task, id: 'task-2' }],
          team
        })
      )

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(service.dispatch(actor, 'kitman_get_task', { taskId: task.title, teamId: 'team-1' }))
          )
        )
      ).toMatchObject({ code: 'invalid_agent_capability_arguments', status: 400 })
    })
  )

  it.effect('finds a Task by exact name past the first page of its Team', () =>
    Effect.gen(function* () {
      const taskListCalls: TaskListCall[] = []
      const older = { ...task, id: 'task-old', title: 'Rotate the signing key', taskKey: 'CBL-3' }

      const service = yield* Effect.promise(() =>
        createService({
          team,
          taskListCalls,
          taskPages: { first: { items: [task], nextCursor: 'page-2' }, 'page-2': { items: [older] } }
        })
      )

      expect(
        yield* service.dispatch(actor, 'kitman_get_task', {
          taskId: 'rotate the signing key',
          teamId: 'team-1'
        })
      ).toMatchObject({ task: { id: 'task-old' } })
      expect(taskListCalls.map(call => call.options)).toEqual([
        { limit: 100 },
        { limit: 100, cursor: 'page-2', named: 'rotate the signing key' }
      ])
    })
  )

  it.effect('searches past the first page until enough Tasks match, then stops', () =>
    Effect.gen(function* () {
      const taskListCalls: TaskListCall[] = []
      const older = { ...task, id: 'task-old', title: 'Wire the old importer' }

      const service = yield* Effect.promise(() =>
        createService({
          team,
          taskListCalls,
          taskPages: {
            first: { items: [{ ...task, title: 'Build UI' }], nextCursor: 'page-2' },
            'page-2': { items: [older], nextCursor: 'page-3' },
            'page-3': { items: [{ ...task, id: 'task-older', title: 'Wire more' }] }
          }
        })
      )

      expect(
        yield* service.dispatch(actor, 'kitman_search_tasks', { teamId: 'team-1', query: 'wire', limit: 1 })
      ).toMatchObject({ items: [{ id: 'task-old' }] })
      expect(taskListCalls.map(call => call.options)).toEqual([
        { limit: 100 },
        { limit: 100, cursor: 'page-2', containing: 'wire' }
      ])
    })
  )

  it.effect('suggests similar Tasks when exact team-scoped name lookup misses', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          tasks: [{ ...task, title: 'Implement CBL-012 local MCP lookup', taskKey: 'CBL-12' }],
          team
        })
      )

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(service.dispatch(actor, 'kitman_get_task', { taskId: 'CBL 12', teamId: 'team-1' }))
          )
        )
      ).toMatchObject({
        code: 'invalid_agent_capability_arguments',
        status: 400,
        message: expect.stringContaining('similar Tasks: CBL-12: Implement CBL-012 local MCP lookup (task-1)')
      })
    })
  )

  it.effect('fetches a Task when the actor is a Workspace owner', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService({ task, team, workspaceRole: 'owner' }))

      expect(yield* service.dispatch(actor, 'kitman_get_task', { taskId: 'task-1' })).toEqual({
        task
      })
    })
  )

  it.effect('refuses Tasks outside the actor Workspace', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService({ task, team, member: false }))

      expect(
        Cause.squash(
          yield* Effect.flip(Effect.sandbox(service.dispatch(actor, 'kitman_get_task', { taskId: 'task-1' })))
        )
      ).toMatchObject({ code: 'forbidden', status: 403 })
    })
  )

  it.effect('generates a fresh ContextPack with the default implementation mode', () =>
    Effect.gen(function* () {
      const contextPackGenerateCalls: ContextPackGenerateCall[] = []
      const service = yield* Effect.promise(() => createService({ contextPackGenerateCalls }))

      expect(yield* service.dispatch(actor, 'kitman_get_context_pack', { taskId: 'task-1' })).toEqual(contextPackResult)
      expect(contextPackGenerateCalls).toEqual([{ actor, taskId: 'task-1', input: { mode: DefaultContextPackMode } }])
    })
  )

  it.effect('passes explicit ContextPack mode through to generation', () =>
    Effect.gen(function* () {
      const contextPackGenerateCalls: ContextPackGenerateCall[] = []

      const service = yield* Effect.promise(() =>
        createService({
          contextPackResult: { ...contextPackResult, mode: 'debugging' },
          contextPackGenerateCalls
        })
      )

      expect(
        yield* service.dispatch(actor, 'kitman_get_context_pack', { taskId: 'task-1', mode: 'debugging' })
      ).toEqual({ ...contextPackResult, mode: 'debugging' })
      expect(contextPackGenerateCalls).toEqual([{ actor, taskId: 'task-1', input: { mode: 'debugging' } }])
    })
  )

  it.effect('lets ContextPackService authorization errors define generation failure', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({ contextPackError: new NotFoundError('Task not found') })
      )

      expect(
        Cause.squash(
          yield* Effect.flip(Effect.sandbox(service.dispatch(actor, 'kitman_get_context_pack', { taskId: 'task-1' })))
        )
      ).toMatchObject({ code: 'not_found', status: 404 })
    })
  )

  it.effect('searches accessible Workspace Tasks when no Team is provided', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService({ team, tasks: [task] }))

      expect(yield* service.dispatch(actor, 'kitman_search_tasks', { query: 'wire' })).toMatchObject({
        items: [task],
        resolvedScope: { kind: 'workspace', workspaceId: 'ws_1' },
        resolutionSource: 'workspace'
      })
    })
  )

  it.effect('searches authorized Team Tasks by query and limit', () =>
    Effect.gen(function* () {
      const taskListCalls: TaskListCall[] = []
      const matchingTitle = { ...task, id: 'task-1', title: 'Wire API search' }

      const matchingDescription = {
        ...task,
        id: 'task-2',
        title: 'Different title',
        description: 'Contains API details.'
      }

      const nonMatching = { ...task, id: 'task-3', title: 'Build UI' }

      const service = yield* Effect.promise(() =>
        createService({
          team,
          tasks: [matchingTitle, matchingDescription, nonMatching],
          taskListCalls
        })
      )

      expect(
        yield* service.dispatch(actor, 'kitman_search_tasks', {
          teamId: 'team-1',
          query: 'api',
          limit: 1
        })
      ).toEqual({
        items: [matchingTitle],
        resolvedScope: { kind: 'team', teamId: 'team-1' },
        resolutionSource: 'explicit',
        resolutionWarnings: []
      })
      expect(matchingTitle).toEqual(expect.objectContaining({ id: 'task-1', workspaceId: 'ws_1', teamId: 'team-1' }))
      expect(taskListCalls).toEqual([{ teamId: 'team-1', options: { limit: 100 } }])
    })
  )

  it.effect('searches an explicit Team without requiring actor Workspace context', () =>
    Effect.gen(function* () {
      const taskListCalls: TaskListCall[] = []

      const service = yield* Effect.promise(() => createService({ team, tasks: [task], taskListCalls }))

      const actorWithoutWorkspace: ActorContext = {
        actorType: 'delegated_agent',
        actorId: 'agent-1',
        delegatedByUserId: 'user-1',
        toolName: 'OpenCode'
      }

      expect(
        yield* service.dispatch(actorWithoutWorkspace, 'kitman_search_tasks', {
          teamId: 'team-1',
          query: 'wire'
        })
      ).toMatchObject({
        items: [task],
        resolvedScope: { kind: 'team', teamId: 'team-1' },
        resolutionSource: 'explicit'
      })
      expect(taskListCalls).toEqual([{ teamId: 'team-1', options: { limit: 100 } }])
    })
  )

  it.effect('lists Task dependencies through the read-only capability', () =>
    Effect.gen(function* () {
      const taskDependencyListCalls: TaskDependencyListCall[] = []
      const service = yield* Effect.promise(() => createService({ taskDependencyListCalls }))

      expect(yield* service.dispatch(actor, 'kitman_list_task_dependencies', { taskId: 'task-1' })).toEqual(
        taskDependencyList
      )
      expect(taskDependencyListCalls).toEqual([{ actor, taskId: 'task-1' }])
    })
  )

  it.effect('lists Task thread entries through the read-only capability', () =>
    Effect.gen(function* () {
      const taskThreadListCalls: Array<{
        actor: ActorContext
        taskId: string
        options?: { limit?: number; cursor?: string }
      }> = []

      const service = yield* Effect.promise(() =>
        createService({
          taskThreadListCalls,
          threadEntry: { ...threadEntry, id: 'thread-entry-2', content: 'Latest update.' }
        })
      )

      expect(
        yield* service.dispatch(actor, 'kitman_list_task_thread_entries', {
          taskId: 'task-1',
          limit: 25,
          cursor: 'cursor-1'
        })
      ).toEqual({ items: [{ ...threadEntry, id: 'thread-entry-2', content: 'Latest update.' }] })
      expect(taskThreadListCalls).toEqual([{ actor, taskId: 'task-1', options: { limit: 25, cursor: 'cursor-1' } }])
    })
  )

  it.effect('reads Sessions and SessionUpdates through read-only capabilities', () =>
    Effect.gen(function* () {
      const sessionListCalls: SessionListCall[] = []
      const sessionGetCalls: SessionGetCall[] = []
      const sessionListUpdatesCalls: SessionListUpdatesCall[] = []

      const service = yield* Effect.promise(() =>
        createService({ sessionListCalls, sessionGetCalls, sessionListUpdatesCalls })
      )

      expect(yield* service.dispatch(actor, 'kitman_list_task_sessions', { taskId: 'task-1' })).toEqual({
        items: [session]
      })
      expect(yield* service.dispatch(actor, 'kitman_get_session', { sessionId: 'session-1' })).toEqual({ session })
      expect(yield* service.dispatch(actor, 'kitman_list_session_updates', { sessionId: 'session-1' })).toEqual({
        items: [sessionUpdate]
      })
      expect(sessionListCalls).toEqual([{ actor, taskId: 'task-1' }])
      expect(sessionGetCalls).toEqual([{ actor, sessionId: 'session-1' }])
      expect(sessionListUpdatesCalls).toEqual([{ actor, sessionId: 'session-1' }])
    })
  )

  it.effect('reads stored ContextPacks without generating a new snapshot', () =>
    Effect.gen(function* () {
      const contextPackGetCalls: Array<{ actor: ActorContext; contextPackId: string }> = []

      const contextPackLatestCalls: Array<{
        actor: ActorContext
        taskId: string
        query?: { mode?: typeof contextPackResult.mode }
      }> = []

      const service = yield* Effect.promise(() => createService({ contextPackGetCalls, contextPackLatestCalls }))

      expect(
        yield* service.dispatch(actor, 'kitman_get_context_pack_snapshot', { contextPackId: 'context-pack-1' })
      ).toEqual(contextPackResult)
      expect(
        yield* service.dispatch(actor, 'kitman_get_latest_context_pack', { taskId: 'task-1', mode: 'review' })
      ).toEqual(contextPackResult)
      expect(contextPackGetCalls).toEqual([{ actor, contextPackId: 'context-pack-1' }])
      expect(contextPackLatestCalls).toEqual([{ actor, taskId: 'task-1', query: { mode: 'review' } }])
    })
  )

  it.effect('retrieves authorized ContextPack retrieval references through the read-only capability', () =>
    Effect.gen(function* () {
      const contextPackRetrieveCalls: ContextPackRetrieveCall[] = []
      const service = yield* Effect.promise(() => createService({ contextPackRetrieveCalls }))

      const input: ContextPackRetrievalInput = {
        contextPackId: 'context-pack-1',
        ref: { kind: 'memory', id: 'memory-1', label: 'Use team vocabulary.' }
      }

      expect(yield* service.dispatch(actor, 'kitman_get_context_pack_retrieval_ref', input)).toEqual(retrievedContext)
      expect(contextPackRetrieveCalls).toEqual([{ actor, input }])
    })
  )

  it.effect("routes hosted Code Mode's Kitman Feedback operations to the Feedback service as the caller", () =>
    Effect.gen(function* () {
      const feedbackCalls: { readonly operation: string; readonly actor: ActorContext; readonly args: unknown }[] = []
      const service = yield* Effect.promise(() => createService({ feedbackCalls }))

      yield* service.dispatch(actor, 'listFeedback', { workspaceId: 'ws-1', options: { limit: 10 } })
      yield* service.dispatch(actor, 'getFeedback', { workspaceId: 'ws-1', feedbackId: 'fb-1' })
      expect(
        yield* service.dispatch(actor, 'resolveFeedback', { taskId: 'task-1', input: { resolution: 'Fixed' } })
      ).toEqual({ taskId: 'task-1', feedback: 1 })
      expect(feedbackCalls).toEqual([
        { operation: 'list', actor, args: { workspaceId: 'ws-1', query: { limit: 10 } } },
        { operation: 'get', actor, args: { workspaceId: 'ws-1', feedbackId: 'fb-1' } },
        { operation: 'resolve', actor, args: { taskId: 'task-1', resolveInput: { resolution: 'Fixed' } } }
      ])

      for (const args of [
        { taskId: 'task-1', input: { resolution: '' } },
        { taskId: 'task-1', input: {}, extra: 1 }
      ])
        expect(
          Cause.squash(yield* Effect.flip(Effect.sandbox(service.dispatch(actor, 'resolveFeedback', args))))
        ).toBeInstanceOf(InvalidAgentCapabilityArgumentsError)
      expect(feedbackCalls).toHaveLength(3)
    })
  )

  it.effect('records Context relevance feedback through the agent capability', () =>
    Effect.gen(function* () {
      const contextFeedbackRecordCalls: ContextFeedbackRecordCall[] = []
      const service = yield* Effect.promise(() => createService({ contextFeedbackRecordCalls }))

      const input: ContextRelevanceFeedbackCreate = {
        contextPackId: 'context-pack-1',
        kind: 'missing_context',
        content: 'Missing migration convention.'
      }

      expect(yield* service.dispatch(actor, 'kitman_record_context_relevance_feedback', input)).toEqual(
        contextFeedbackResult
      )
      expect(contextFeedbackRecordCalls).toEqual([{ actor, input }])
    })
  )

  it.effect('reads canonical task execution records through a read-only capability', () =>
    Effect.gen(function* () {
      const taskExecutionRecordListCalls: TaskExecutionRecordListCall[] = []

      const service = yield* Effect.promise(() => createService({ team, task, taskExecutionRecordListCalls }))

      expect(
        yield* service.dispatch(actor, 'kitman_get_task_execution_record', { taskId: 'task-1', limit: 10 })
      ).toEqual(taskExecutionRecord)
      expect(taskExecutionRecordListCalls).toEqual([{ taskId: 'task-1', workspaceId: 'ws_1', query: { limit: 10 } }])
    })
  )

  it.effect("reads a delegated agent's capability for its person, and an autonomous agent's for nobody", () =>
    Effect.gen(function* () {
      const taskExecutionRecordReaders: (TeamReaderValue | undefined)[] = []
      const service = yield* Effect.promise(() => createService({ team, task, taskExecutionRecordReaders }))

      for (const reading of [actor, autonomousActor])
        yield* service.dispatch(reading, 'kitman_get_task_execution_record', { taskId: 'task-1' })

      expect(taskExecutionRecordReaders).toEqual([{ person: 'user-1' }, { person: undefined }])
    })
  )

  it.effect('reads Memory through read-only capabilities in the actor Workspace by default', () =>
    Effect.gen(function* () {
      const memoryListCalls: MemoryListCall[] = []
      const memoryGetCalls: MemoryGetCall[] = []
      const service = yield* Effect.promise(() => createService({ memoryListCalls, memoryGetCalls }))

      expect(
        yield* service.dispatch(actor, 'kitman_list_memories', {
          status: 'accepted',
          scopeType: 'team',
          scopeId: 'team-1',
          limit: 20
        })
      ).toEqual({ items: [memory] })
      expect(yield* service.dispatch(actor, 'kitman_get_memory', { memoryId: 'memory-1' })).toEqual({ memory })
      expect(memoryListCalls).toEqual([
        {
          actor,
          workspaceId: 'ws_1',
          query: { status: 'accepted', scopeType: 'team', scopeId: 'team-1', limit: 20 }
        }
      ])
      expect(memoryGetCalls).toEqual([{ actor, memoryId: 'memory-1' }])
    })
  )

  it.effect("lists and creates a Team's RepoBindings through agent capabilities", () =>
    Effect.gen(function* () {
      const repoBindingListCalls: RepoBindingListCall[] = []
      const repoBindingCreateCalls: RepoBindingCreateCall[] = []
      const workspaceAccessCalls: WorkspaceAccessCall[] = []

      const service = yield* Effect.promise(() =>
        createService({
          team,
          repoBindingListCalls,
          repoBindingCreateCalls,
          workspaceAccessCalls
        })
      )

      const createInput = {
        teamId: 'team-1',
        provider: 'gitlab' as const,
        host: 'gitlab.com',
        owner: 'acme',
        name: 'acme',
        repositoryUrl: 'https://gitlab.com/acme/acme.git',
        defaultTargetBranch: 'main',
        credentialRefs: [
          { kind: 'runner_secret' as const, runnerSecretName: 'GITLAB_TOKEN', providerType: 'env' as const }
        ]
      }

      expect(yield* service.dispatch(actor, 'kitman_list_repo_bindings', { teamId: 'team-1' })).toEqual({
        items: [repoBinding]
      })
      expect(yield* service.dispatch(actor, 'kitman_create_repo_binding', createInput)).toEqual({
        repoBinding: { ...repoBinding, ...createInput }
      })
      expect(repoBindingListCalls).toEqual([{ workspaceId: 'ws_1', teamId: 'team-1', reader: { person: 'user-1' } }])
      expect(repoBindingCreateCalls).toEqual([
        {
          workspaceId: 'ws_1',
          input: {
            teamId: 'team-1',
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: 'acme',
            name: 'acme',
            repositoryUrl: 'https://gitlab.com/acme/acme.git',
            defaultTargetBranch: 'main',
            credentialRefs: [{ kind: 'runner_secret', runnerSecretName: 'GITLAB_TOKEN', providerType: 'env' }]
          },
          may: { changeSettings: false }
        }
      ])
      expect(new Set(workspaceAccessCalls.map(call => call.method))).toEqual(new Set(['requireWorkspaceMember']))
    })
  )

  it.effect('denies task search outside the Team Workspace', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService({ team, tasks: [task], member: false }))

      expect(
        Cause.squash(
          yield* Effect.flip(Effect.sandbox(service.dispatch(actor, 'kitman_search_tasks', { teamId: 'team-1' })))
        )
      ).toMatchObject({ code: 'forbidden', status: 403 })
    })
  )

  it.effect('records SessionUpdates on an existing Session', () =>
    Effect.gen(function* () {
      const sessionRecordUpdateCalls: SessionRecordUpdateCall[] = []
      const service = yield* Effect.promise(() => createService({ sessionRecordUpdateCalls }))

      expect(
        yield* service.dispatch(actor, 'kitman_record_session_update', {
          taskId: 'task-1',
          sessionId: 'session-1',
          kind: 'finding',
          content: 'Found the route boundary.',
          metadata: { file: 'routes/tasks.ts' }
        })
      ).toEqual({ sessionId: 'session-1', sessionUpdateId: 'update-1', kind: 'finding' })
      expect(sessionRecordUpdateCalls).toEqual([
        {
          actor,
          sessionId: 'session-1',
          input: { kind: 'finding', content: 'Found the route boundary.', metadata: { file: 'routes/tasks.ts' } }
        }
      ])
    })
  )

  it.effect('creates a Session before recording updates when sessionId is omitted', () =>
    Effect.gen(function* () {
      const sessionCreateCalls: SessionCreateCall[] = []
      const sessionRecordUpdateCalls: SessionRecordUpdateCall[] = []
      const service = yield* Effect.promise(() => createService({ sessionCreateCalls, sessionRecordUpdateCalls }))

      expect(
        yield* service.dispatch(actor, 'kitman_record_session_update', {
          taskId: 'task-1',
          kind: 'note',
          content: 'Starting work.'
        })
      ).toEqual({ sessionId: 'session-1', sessionUpdateId: 'update-1', kind: 'note' })
      expect(sessionCreateCalls).toEqual([{ actor, taskId: 'task-1', input: {} }])
      expect(sessionRecordUpdateCalls).toEqual([
        { actor, sessionId: 'session-1', input: { kind: 'note', content: 'Starting work.' } }
      ])
    })
  )

  it.effect('records Task thread entries visible to humans and agents', () =>
    Effect.gen(function* () {
      const taskThreadCreateCalls: TaskThreadCreateCall[] = []

      const service = yield* Effect.promise(() =>
        createService({
          threadEntry: { ...threadEntry, id: 'thread-entry-2', kind: 'finding', content: 'Found the route boundary.' },
          taskThreadCreateCalls
        })
      )

      expect(
        yield* service.dispatch(actor, 'kitman_record_task_thread_entry', {
          taskId: 'task-1',
          kind: 'finding',
          content: 'Found the route boundary.',
          replyToEntryId: 'thread-entry-1',
          sessionId: 'session-1',
          metadata: { file: 'routes/tasks.ts' }
        })
      ).toEqual({ threadEntryId: 'thread-entry-2', kind: 'finding' })
      expect(taskThreadCreateCalls).toEqual([
        {
          actor,
          taskId: 'task-1',
          input: {
            kind: 'finding',
            content: 'Found the route boundary.',
            replyToEntryId: 'thread-entry-1',
            sessionId: 'session-1',
            metadata: { file: 'routes/tasks.ts' }
          }
        }
      ])
    })
  )

  it.effect('posts Task questions as question thread entries', () =>
    Effect.gen(function* () {
      const taskThreadCreateCalls: TaskThreadCreateCall[] = []

      const service = yield* Effect.promise(() =>
        createService({
          threadEntry: {
            ...threadEntry,
            id: 'thread-entry-question-1',
            kind: 'question',
            content: 'Which branch should I target?'
          },
          taskThreadCreateCalls
        })
      )

      expect(
        yield* service.dispatch(actor, 'kitman_post_task_question', {
          taskId: 'task-1',
          sessionId: 'session-1',
          content: 'Which branch should I target?',
          metadata: { urgency: 'before_mr' }
        })
      ).toEqual({ threadEntryId: 'thread-entry-question-1', kind: 'question' })
      expect(taskThreadCreateCalls).toEqual([
        {
          actor,
          taskId: 'task-1',
          input: {
            kind: 'question',
            sessionId: 'session-1',
            content: 'Which branch should I target?',
            metadata: { urgency: 'before_mr' }
          }
        }
      ])
    })
  )

  it.effect('records decisions as decision SessionUpdates with rationale metadata', () =>
    Effect.gen(function* () {
      const sessionRecordUpdateCalls: SessionRecordUpdateCall[] = []
      const service = yield* Effect.promise(() => createService({ sessionRecordUpdateCalls }))

      expect(
        yield* service.dispatch(actor, 'kitman_record_decision', {
          taskId: 'task-1',
          sessionId: 'session-1',
          content: 'Use the auth-side executor bridge.',
          rationale: 'Avoids a BetterAuthLive service cycle.'
        })
      ).toEqual({ sessionId: 'session-1', sessionUpdateId: 'update-1', kind: 'decision' })
      expect(sessionRecordUpdateCalls).toEqual([
        {
          actor,
          sessionId: 'session-1',
          input: {
            kind: 'decision',
            content: 'Use the auth-side executor bridge.',
            metadata: { rationale: 'Avoids a BetterAuthLive service cycle.' }
          }
        }
      ])
    })
  )

  it.effect('records blockers as blocker SessionUpdates and auto-creates Sessions', () =>
    Effect.gen(function* () {
      const sessionCreateCalls: SessionCreateCall[] = []
      const sessionRecordUpdateCalls: SessionRecordUpdateCall[] = []
      const service = yield* Effect.promise(() => createService({ sessionCreateCalls, sessionRecordUpdateCalls }))

      expect(
        yield* service.dispatch(actor, 'kitman_record_blocker', {
          taskId: 'task-1',
          content: 'Waiting on Agent Auth grant approval.',
          severity: 'high'
        })
      ).toEqual({ sessionId: 'session-1', sessionUpdateId: 'update-1', kind: 'blocker' })
      expect(sessionCreateCalls).toEqual([{ actor, taskId: 'task-1', input: {} }])
      expect(sessionRecordUpdateCalls).toEqual([
        {
          actor,
          sessionId: 'session-1',
          input: {
            kind: 'blocker',
            content: 'Waiting on Agent Auth grant approval.',
            metadata: { severity: 'high' }
          }
        }
      ])
    })
  )

  it.effect('links Task delivery artifacts and reports the created thread entry', () =>
    Effect.gen(function* () {
      const taskLinkCreateCalls: TaskLinkCreateCall[] = []
      const service = yield* Effect.promise(() => createService({ taskLinkCreateCalls }))

      expect(
        yield* service.dispatch(actor, 'kitman_link_task_artifact', {
          taskId: 'task-1',
          kind: 'merge_request',
          url: 'https://gitlab.example.com/project/merge_requests/1',
          title: 'Draft implementation MR',
          provider: 'gitlab',
          externalId: '1',
          metadata: { source: 'agent' }
        })
      ).toEqual({ linkId: 'link-1', threadEntryId: 'thread-entry-link-1' })
      expect(taskLinkCreateCalls).toEqual([
        {
          actor,
          taskId: 'task-1',
          input: {
            kind: 'merge_request',
            url: 'https://gitlab.example.com/project/merge_requests/1',
            title: 'Draft implementation MR',
            provider: 'gitlab',
            externalId: '1',
            metadata: { source: 'agent' }
          }
        }
      ])
    })
  )

  it.effect('creates Task asset uploads through the narrow agent capability', () =>
    Effect.gen(function* () {
      const taskAssetCreateUploadCalls: TaskAssetCreateUploadCall[] = []
      const service = yield* Effect.promise(() => createService({ taskAssetCreateUploadCalls }))

      expect(
        yield* service.dispatch(actor, 'kitman_create_task_asset_upload', {
          taskId: 'task-1',
          filename: 'report.txt',
          contentType: 'text/plain',
          byteSize: 11,
          checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
          sessionId: 'session-1',
          description: 'Test fixture'
        })
      ).toEqual({
        asset: taskAsset,
        upload: {
          method: 'PUT',
          url: 'https://upload.example/presigned',
          expiresAt: '2026-05-17T00:15:00.000Z',
          headers: { 'content-type': 'text/plain' }
        }
      })
      expect(taskAssetCreateUploadCalls).toEqual([
        {
          actor,
          taskId: 'task-1',
          input: {
            filename: 'report.txt',
            contentType: 'text/plain',
            byteSize: 11,
            checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
            sessionId: 'session-1',
            description: 'Test fixture'
          }
        }
      ])
    })
  )

  it.effect('completes Task asset uploads through the agent capability', () =>
    Effect.gen(function* () {
      const taskAssetCompleteCalls: TaskAssetCall[] = []
      const service = yield* Effect.promise(() => createService({ taskAssetCompleteCalls }))

      expect(yield* service.dispatch(actor, 'kitman_complete_task_asset_upload', { assetId: 'asset-1' })).toEqual({
        asset: { ...taskAsset, status: 'available' }
      })
      expect(taskAssetCompleteCalls).toEqual([{ actor, assetId: 'asset-1' }])
    })
  )

  it.effect('gets short-lived Task asset download URLs through the agent capability', () =>
    Effect.gen(function* () {
      const taskAssetDownloadUrlCalls: TaskAssetCall[] = []
      const service = yield* Effect.promise(() => createService({ taskAssetDownloadUrlCalls }))

      expect(yield* service.dispatch(actor, 'kitman_get_task_asset_download_url', { assetId: 'asset-1' })).toEqual({
        download: {
          method: 'GET',
          url: 'https://download.example/presigned',
          expiresAt: '2026-05-17T00:15:00.000Z'
        }
      })
      expect(taskAssetDownloadUrlCalls).toEqual([{ actor, assetId: 'asset-1' }])
    })
  )

  it.effect('uses creator-only delete for the Task asset agent capability', () =>
    Effect.gen(function* () {
      const taskAssetDeleteCalls: TaskAssetCall[] = []
      const service = yield* Effect.promise(() => createService({ taskAssetDeleteCalls }))

      expect(yield* service.dispatch(actor, 'kitman_delete_task_asset', { assetId: 'asset-1' })).toEqual({
        deleted: true
      })
      expect(taskAssetDeleteCalls).toEqual([{ actor, assetId: 'asset-1', options: { requireCreatedByActor: true } }])
    })
  )

  it.effect('proposes Memory in the actor Workspace and maps session source metadata', () =>
    Effect.gen(function* () {
      const memoryProposeCalls: MemoryProposeCall[] = []
      const service = yield* Effect.promise(() => createService({ memoryProposeCalls }))

      expect(
        yield* service.dispatch(actor, 'kitman_propose_memory', {
          scopeType: 'team',
          scopeId: 'team-1',
          content: 'Use the team vocabulary.',
          confidence: 'high',
          source: { taskId: 'task-1', sessionId: 'session-1' }
        })
      ).toEqual({ memoryId: 'memory-1', status: 'proposed' })
      expect(memoryProposeCalls).toEqual([
        {
          actor,
          workspaceId: 'ws_1',
          input: {
            scopeType: 'team',
            scopeId: 'team-1',
            content: 'Use the team vocabulary.',
            confidence: 'high',
            sourceType: 'session',
            sourceId: 'session-1'
          }
        }
      ])
    })
  )

  it.effect('answers already_proposed with no Memory id when an open proposal says the same', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService({ memoryAlreadyProposed: true }))

      expect(
        yield* service.dispatch(actor, 'kitman_propose_memory', {
          scopeType: 'mission',
          scopeId: 'mission-1',
          content: 'Ship behind a flag.'
        })
      ).toEqual({ status: 'already_proposed' })
    })
  )

  it.effect('lets MemoryService authorization errors define proposal failure', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService({ memoryError: new NotFoundError('Team not found') }))

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.dispatch(actor, 'kitman_propose_memory', {
                scopeType: 'team',
                scopeId: 'team-1',
                content: 'Use the team vocabulary.'
              })
            )
          )
        )
      ).toMatchObject({ code: 'not_found', status: 404 })
    })
  )

  it.effect('generates a handoff SessionUpdate and ends an existing Session', () =>
    Effect.gen(function* () {
      const sessionRecordUpdateCalls: SessionRecordUpdateCall[] = []
      const sessionEndCalls: SessionEndCall[] = []
      const service = yield* Effect.promise(() => createService({ sessionRecordUpdateCalls, sessionEndCalls }))

      const result = yield* service.dispatch(actor, 'kitman_generate_handoff', {
        taskId: 'task-1',
        sessionId: 'session-1',
        target: 'human',
        summary: 'Implemented the read tools.',
        nextSteps: ['Wire MCP stdio server'],
        openQuestions: ['Do we need rate limits?']
      })

      expect(result).toMatchObject({ sessionId: 'session-1', sessionUpdateId: 'update-1', ended: true })
      expect('handoffMarkdown' in result).toBe(true)

      if (!('handoffMarkdown' in result)) throw new InternalError({ message: 'Expected handoffMarkdown' })
      expect(result.handoffMarkdown).toContain('Implemented the read tools.')
      expect(result.handoffMarkdown).toContain('Wire MCP stdio server')
      expect(result.handoffMarkdown).toContain('Do we need rate limits?')
      expect(sessionRecordUpdateCalls).toEqual([
        {
          actor,
          sessionId: 'session-1',
          input: {
            kind: 'handoff',
            content: result.handoffMarkdown,
            metadata: {
              target: 'human',
              summary: 'Implemented the read tools.',
              nextSteps: ['Wire MCP stdio server'],
              openQuestions: ['Do we need rate limits?']
            }
          }
        }
      ])
      expect(sessionEndCalls).toEqual([
        { actor, sessionId: 'session-1', input: { summary: 'Implemented the read tools.' } }
      ])
    })
  )

  it.effect('creates a Session before generating a handoff when sessionId is omitted', () =>
    Effect.gen(function* () {
      const sessionCreateCalls: SessionCreateCall[] = []
      const sessionRecordUpdateCalls: SessionRecordUpdateCall[] = []
      const sessionEndCalls: SessionEndCall[] = []

      const service = yield* Effect.promise(() =>
        createService({ sessionCreateCalls, sessionRecordUpdateCalls, sessionEndCalls })
      )

      expect(
        yield* service.dispatch(actor, 'kitman_generate_handoff', {
          taskId: 'task-1',
          summary: 'Ready for the next worker.'
        })
      ).toMatchObject({ sessionId: 'session-1', sessionUpdateId: 'update-1', ended: true })
      expect(sessionCreateCalls).toEqual([{ actor, taskId: 'task-1', input: {} }])
      expect(sessionRecordUpdateCalls[0]).toMatchObject({ actor, sessionId: 'session-1', input: { kind: 'handoff' } })
      expect(sessionEndCalls).toEqual([
        { actor, sessionId: 'session-1', input: { summary: 'Ready for the next worker.' } }
      ])
    })
  )

  it.effect('delegated Agent tools authorize through the delegating actor context', () =>
    Effect.gen(function* () {
      const workspaceAccessCalls: WorkspaceAccessCall[] = []

      const service = yield* Effect.promise(() => createService({ task, team, workspaceAccessCalls }))

      expect(yield* service.dispatch(actor, 'kitman_get_task', { taskId: 'task-1' })).toEqual({
        task
      })
      expect(workspaceAccessCalls).toEqual([{ method: 'requireWorkspaceMember', actor, workspaceId: 'ws_1' }])
    })
  )

  it.effect('autonomous Agents in the Workspace can read its Tasks', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService({ task, team }))

      expect(yield* service.dispatch(autonomousActor, 'kitman_get_task', { taskId: 'task-1' })).toEqual({ task })
    })
  )

  it.effect('autonomous Agents outside the Workspace cannot read its Tasks', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService({ task, team, member: false }))

      expect(
        Cause.squash(
          yield* Effect.flip(Effect.sandbox(service.dispatch(autonomousActor, 'kitman_get_task', { taskId: 'task-1' })))
        )
      ).toMatchObject({ code: 'forbidden', status: 403 })
    })
  )
})
