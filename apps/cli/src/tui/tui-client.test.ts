import type {
  ContextPackResult,
  Memory,
  RepoBinding,
  Session,
  SessionUpdate,
  Task,
  TaskAsset,
  TaskDependencyView,
  TaskExecutionRecord,
  TaskLink,
  TaskThreadEntry,
  Run
} from '@kitman/core'
import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createTuiClient } from './tui-client'

const task: Task = {
  id: 'task-1',
  taskKey: 'KIT-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  number: 1,
  priority: 'none',
  creator: { type: 'human', id: 'user-1' },
  origin: { kind: 'manual' },
  revision: 1,
  title: 'Wire collaboration UI',
  state: { id: 'team-1:In Progress', name: 'In Progress', category: 'started' },
  projectedStatus: shownTaskStatus({ name: 'In Progress', category: 'started' }),
  acceptanceCriteria: [],
  labels: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

const threadEntry: TaskThreadEntry = {
  id: 'thread-entry-1',
  workspaceId: 'ws_1',
  taskId: 'task-1',
  kind: 'answer',
  replyToEntryId: 'question-1',
  content: 'Use the default branch.',
  metadata: {},
  actorType: 'human',
  actorId: 'user-1',
  createdAt: '2026-01-01T00:00:00.000Z'
}

const link: TaskLink = {
  id: 'link-1',
  workspaceId: 'ws_1',
  taskId: 'task-1',
  kind: 'merge_request',
  url: 'https://gitlab.example.com/project/merge_requests/1',
  metadata: {},
  createdByActorType: 'human',
  createdByActorId: 'user-1',
  createdAt: '2026-01-01T00:00:00.000Z'
}

const asset: TaskAsset = {
  id: 'asset-1',
  workspaceId: 'ws_1',
  taskId: 'task-1',
  filename: 'report.txt',
  contentType: 'text/plain',
  byteSize: 11,
  checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
  status: 'available',
  createdByActorType: 'human',
  createdByActorId: 'user-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

const session: Session = {
  id: 'session-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  taskId: 'task-1',
  actorType: 'human',
  actorId: 'user-1',
  status: 'active',
  startedAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

const sessionUpdate: SessionUpdate = {
  id: 'session-update-1',
  sessionId: 'session-1',
  taskId: 'task-1',
  kind: 'decision',
  content: 'Use visible SessionUpdate IDs.',
  metadata: {},
  createdAt: '2026-01-01T00:01:00.000Z'
}

const dependency: TaskDependencyView = {
  id: 'dependency-1',
  workspaceId: 'ws_1',
  dependentTask: {
    redacted: false,
    taskId: 'task-1',
    teamId: 'team-1',
    taskKey: 'KIT-1',
    title: 'Wire collaboration UI',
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
  reason: 'Needs dependency support.',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

const executionRecord: TaskExecutionRecord = {
  taskId: 'task-1',
  items: [
    {
      id: 'session:session-1',
      taskId: 'task-1',
      occurredAt: '2026-01-01T00:00:00.000Z',
      kind: 'session',
      session: {
        id: 'session-1',
        actorType: 'human',
        actorId: 'user-1',
        status: 'active',
        startedAt: '2026-01-01T00:00:00.000Z',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      }
    }
  ],
  pageInfo: { limit: 100, hasNextPage: false },
  freshness: { generatedAt: '2026-01-01T00:00:00.000Z', isComplete: true, redactedEntryCount: 0 }
}

const memory: Memory = {
  id: 'memory-1',
  workspaceId: 'ws_1',
  scopeType: 'task',
  scopeId: 'task-1',
  kind: 'rule',
  content: 'Use typed adapter methods.',
  status: 'accepted',
  confidence: 'high',
  createdByActorType: 'human',
  createdByActorId: 'user-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

const contextPack: ContextPackResult = {
  contextPackId: 'context-pack-1',
  mode: 'implementation',
  contentMarkdown: '# Context'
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
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

const _run: Run = {
  id: 'workflow-run-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  taskId: 'task-1',
  loopId: 'loop-1',
  resourceVersion: 1,
  status: 'running',
  trigger: {
    event: 'task_status_changed',
    eventId: 'event-1',
    subject: { kind: 'task', id: 'task-1' },
    occurredAt: '2026-01-01T00:00:00.000Z',
    metadata: {}
  },
  state: { stepStates: [], resultMetadata: {} },
  startedAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

describe('createTuiClient', () => {
  it.effect('wraps SDK collaboration methods without constructing raw routes', () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly method: string; readonly args: readonly unknown[] }> = []

      const client = createTuiClient({
        listTasks: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'listTasks', args })

            return { items: [task] }
          }),
        getTask: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'getTask', args })

            return task
          }),
        listTaskThreadEntries: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'listTaskThreadEntries', args })

            return { items: [threadEntry] }
          }),
        listTaskDependencies: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'listTaskDependencies', args })

            return { items: [dependency] }
          }),
        createTaskThreadEntry: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'createTaskThreadEntry', args })

            return threadEntry
          }),
        answerTaskQuestion: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'answerTaskQuestion', args })

            return threadEntry
          }),
        listTaskLinks: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'listTaskLinks', args })

            return { items: [link] }
          }),
        createTaskLink: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'createTaskLink', args })

            return link
          }),
        deleteTaskLink: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'deleteTaskLink', args })

            return { deleted: true as const }
          }),
        createTaskAssetUpload: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'createTaskAssetUpload', args })

            return {
              asset,
              upload: {
                method: 'PUT' as const,
                url: 'https://upload.example/presigned',
                expiresAt: '2026-01-01T00:15:00.000Z'
              }
            }
          }),
        listTaskAssets: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'listTaskAssets', args })

            return { items: [asset] }
          }),
        completeTaskAssetUpload: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'completeTaskAssetUpload', args })

            return { asset }
          }),
        getTaskAssetDownloadUrl: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'getTaskAssetDownloadUrl', args })

            return {
              download: {
                method: 'GET' as const,
                url: 'https://download.example/presigned',
                expiresAt: '2026-01-01T00:15:00.000Z'
              }
            }
          }),
        deleteTaskAsset: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'deleteTaskAsset', args })

            return { deleted: true as const }
          }),
        createSession: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'createSession', args })

            return session
          }),
        endSession: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'endSession', args })

            return { ...session, status: 'ended' as const }
          }),
        listSessions: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'listSessions', args })

            return { items: [session] }
          }),
        listSessionUpdates: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'listSessionUpdates', args })

            return { items: [sessionUpdate] }
          }),
        createContextPack: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'createContextPack', args })

            return contextPack
          }),
        getLatestContextPack: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'getLatestContextPack', args })

            return contextPack
          }),
        listMemories: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'listMemories', args })

            return { items: [memory] }
          }),
        listProposals: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'listProposals', args })

            return { items: [] }
          }),
        listDecisions: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'listDecisions', args })

            return { items: [] }
          }),
        getTaskExecutionRecord: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'getTaskExecutionRecord', args })

            return executionRecord
          }),
        listRepoBindings: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'listRepoBindings', args })

            return { items: [repoBinding] }
          }),
        createRepoBinding: (...args) =>
          Effect.sync(() => {
            calls.push({ method: 'createRepoBinding', args })

            return repoBinding
          })
      })

      yield* client.answerQuestion('task-1', 'question-1', 'Use the default branch.')
      yield* client.createLink('task-1', {
        kind: 'merge_request',
        url: 'https://gitlab.example.com/project/merge_requests/1'
      })
      yield* client.listThreadEntries('task-1', { limit: 25 })
      yield* client.listDependencies('task-1')
      yield* client.listAssets('task-1', { limit: 25 })
      yield* client.createAssetUpload('task-1', {
        filename: 'report.txt',
        contentType: 'text/plain',
        byteSize: 11,
        checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9'
      })
      yield* client.completeAssetUpload('asset-1')
      yield* client.getAssetDownloadUrl('asset-1')
      yield* client.deleteAsset('asset-1')
      yield* client.listSessionUpdates('session-1')
      yield* client.endSession('session-1', { summary: 'Stopped.' })
      yield* client.createContextPack('task-1', { mode: 'implementation' })
      yield* client.getLatestContextPack('task-1', { mode: 'implementation' })
      yield* client.listMemories('ws_1', { scopeType: 'task', scopeId: 'task-1', limit: 25 })
      yield* client.listProposals('team-1', { limit: 10 })
      yield* client.listDecisions('team', 'team-1', { status: 'active', limit: 10 })
      yield* client.getExecutionRecord('task-1')
      yield* client.listRepoBindings('team-1')
      yield* client.createRepoBinding('team-1', {
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: 'acme',
        name: 'platform',
        repositoryUrl: 'git@gitlab.com:acme/kitman/platform.git',
        defaultTargetBranch: 'master',
        credentialRefs: [{ kind: 'none' }]
      })

      expect(calls).toEqual([
        {
          method: 'answerTaskQuestion',
          args: ['task-1', { questionEntryId: 'question-1', content: 'Use the default branch.' }]
        },
        {
          method: 'createTaskLink',
          args: ['task-1', { kind: 'merge_request', url: 'https://gitlab.example.com/project/merge_requests/1' }]
        },
        { method: 'listTaskThreadEntries', args: ['task-1', { limit: 25 }] },
        { method: 'listTaskDependencies', args: ['task-1'] },
        { method: 'listTaskAssets', args: ['task-1', { limit: 25 }] },
        {
          method: 'createTaskAssetUpload',
          args: [
            'task-1',
            {
              filename: 'report.txt',
              contentType: 'text/plain',
              byteSize: 11,
              checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9'
            }
          ]
        },
        { method: 'completeTaskAssetUpload', args: ['asset-1'] },
        { method: 'getTaskAssetDownloadUrl', args: ['asset-1'] },
        { method: 'deleteTaskAsset', args: ['asset-1'] },
        { method: 'listSessionUpdates', args: ['session-1'] },
        { method: 'endSession', args: ['session-1', { summary: 'Stopped.' }] },
        { method: 'createContextPack', args: ['task-1', { mode: 'implementation' }] },
        { method: 'getLatestContextPack', args: ['task-1', { mode: 'implementation' }] },
        { method: 'listMemories', args: ['ws_1', { scopeType: 'task', scopeId: 'task-1', limit: 25 }] },
        { method: 'listProposals', args: ['team-1', { limit: 10 }] },
        { method: 'listDecisions', args: ['team', 'team-1', { status: 'active', limit: 10 }] },
        { method: 'getTaskExecutionRecord', args: ['task-1'] },
        { method: 'listRepoBindings', args: ['team-1'] },
        {
          method: 'createRepoBinding',
          args: [
            'team-1',
            {
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: 'acme',
              name: 'platform',
              repositoryUrl: 'git@gitlab.com:acme/kitman/platform.git',
              defaultTargetBranch: 'master',
              credentialRefs: [{ kind: 'none' }]
            }
          ]
        }
      ])
    })
  )
})
