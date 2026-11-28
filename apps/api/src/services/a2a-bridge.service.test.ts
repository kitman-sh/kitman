import { guard } from '@kitman/core/schema'
import {
  A2aAgentCard,
  A2aTask,
  A2aTaskStatusUpdateEvent,
  type Session,
  type Task,
  type TaskAsset,
  type TaskExecutionRecord,
  type TaskLink,
  type TaskThreadEntry
} from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { A2aBridgeService, A2aBridgeServiceLive } from './a2a-bridge.service'
import { taskFixture } from '../test/task-fixtures'

const delegatedActor: ActorContext = {
  actorType: 'delegated_agent',
  actorId: 'agent-1',
  delegatedByUserId: 'user-1',
  toolName: 'OpenCode',
  workspaceId: 'ws_1',
  activeWorkspaceId: 'ws_1'
}

const autonomousRunnerActor: ActorContext = {
  actorType: 'agent',
  actorId: 'agent-identity-1',
  agentId: 'agent-identity-1',
  runnerId: 'runner-1',
  workspaceId: 'ws_1',
  activeWorkspaceId: 'ws_1'
}

const cardValidator = guard(A2aAgentCard)

const taskValidator = guard(A2aTask)

const statusUpdateValidator = guard(A2aTaskStatusUpdateEvent)

function createService() {
  return Effect.runPromise(A2aBridgeService.pipe(Effect.provide(A2aBridgeServiceLive), Effect.provide(Context.empty())))
}

function serialized<ValueType>(value: ValueType) {
  return JSON.stringify(value).toLowerCase()
}

function expectNoPrivateDiscoveryLeak<CardType>(card: CardType) {
  const payload = serialized(card)

  expect(payload).not.toContain('team-1')
  expect(payload).not.toContain('task-1')
  expect(payload).not.toContain('secret launch')
  expect(payload).not.toContain('capnweb')
  expect(payload).not.toContain("cap'n")
  expect(payload).not.toContain('capn web')
}

const task = (overrides: Partial<Task> = {}): Task =>
  taskFixture({
    id: 'task-1',
    taskKey: 'KIT-1',
    workspaceId: 'ws_1',
    teamId: 'team-1',
    title: 'Secret Launch',
    description: 'Coordinate the private launch plan.',
    acceptanceCriteria: ['Protect private data'],
    labels: [],
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T01:00:00.000Z',
    ...overrides
  })

const session = (overrides: Partial<Session> = {}): Session => ({
  id: 'session-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  taskId: 'task-1',
  actorType: 'agent',
  actorId: 'agent-identity-1',
  agentIdentityId: 'agent-identity-1',
  agentName: 'Hermes',
  status: 'active',
  startedAt: '2026-06-01T00:05:00.000Z',
  createdAt: '2026-06-01T00:05:00.000Z',
  updatedAt: '2026-06-01T00:05:00.000Z',
  ...overrides
})

const threadEntry = (overrides: Partial<TaskThreadEntry> = {}): TaskThreadEntry => ({
  id: 'thread-1',
  workspaceId: 'ws_1',
  taskId: 'task-1',
  sessionId: 'session-1',
  kind: 'finding',
  content: 'Found a safe implementation path.',
  metadata: { rawLogs: 'DO NOT EXPOSE RAW LOGS' },
  actorType: 'agent',
  actorId: 'agent-identity-1',
  createdAt: '2026-06-01T00:10:00.000Z',
  ...overrides
})

const link = (overrides: Partial<TaskLink> = {}): TaskLink => ({
  id: 'link-1',
  workspaceId: 'ws_1',
  taskId: 'task-1',
  kind: 'change_request',
  url: 'https://git.example/merge-requests/1',
  title: 'Merge Request',
  provider: 'gitlab',
  externalId: '1',
  metadata: { rawDiff: 'DO NOT EXPOSE DIFF' },
  createdByActorType: 'agent',
  createdByActorId: 'agent-identity-1',
  createdAt: '2026-06-01T00:20:00.000Z',
  ...overrides
})

const asset = (overrides: Partial<TaskAsset> = {}): TaskAsset => ({
  id: 'asset-1',
  workspaceId: 'ws_1',
  taskId: 'task-1',
  sessionId: 'session-1',
  filename: 'handoff.md',
  contentType: 'text/markdown',
  byteSize: 1234,
  checksumSha256: 'a'.repeat(64),
  description: 'Handoff summary',
  status: 'available',
  createdByActorType: 'agent',
  createdByActorId: 'agent-identity-1',
  createdAt: '2026-06-01T00:25:00.000Z',
  updatedAt: '2026-06-01T00:30:00.000Z',
  ...overrides
})

const executionRecord = (overrides: Partial<TaskExecutionRecord> = {}): TaskExecutionRecord => ({
  taskId: 'task-1',
  items: [
    {
      id: 'step_attempt:attempt-1',
      taskId: 'task-1',
      occurredAt: '2026-06-01T00:35:00.000Z',
      kind: 'step_attempt',
      stepAttempt: {
        id: 'attempt-1',
        sessionId: 'session-1',
        runId: 'run-1',
        stepSnapshotId: 'step-snapshot-1',
        stepKey: 'deliver',
        sequence: 1,
        attempt: 1,
        status: 'running',
        inputManifest: { manifestVersion: 1, assembledAt: '2026-06-01T00:05:00.000Z', entries: [] },
        execution: { agent: { id: 'agent-1' }, runner: { id: 'runner-1' }, harness: 'herdr' },
        output: { summary: 'Opened a merge request.', refs: [] },
        reviewEvidence: [],
        createdAt: '2026-06-01T00:05:00.000Z',
        updatedAt: '2026-06-01T00:35:00.000Z'
      }
    }
  ],
  pageInfo: { limit: 20, hasNextPage: false },
  freshness: { generatedAt: '2026-06-01T00:35:00.000Z', isComplete: true, redactedEntryCount: 0 },
  ...overrides
})

describe('A2aBridgeServiceLive', () => {
  it.effect('builds a public minimal A2A v1 Agent Card for well-known discovery', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService())

      const card = yield* service.getPublicAgentCard({
        requestUrl: 'https://kitman.example/.well-known/agent-card.json'
      })

      expect(cardValidator(card)).toBe(true)
      expect(card).toMatchObject({
        name: 'Kitman',
        supportedInterfaces: [
          { url: 'https://kitman.example/v1/a2a', protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }
        ],
        capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: true },
        defaultInputModes: ['text/plain', 'application/json'],
        defaultOutputModes: ['text/plain', 'application/json'],
        securitySchemes: {
          kitmanBearer: {
            httpAuthSecurityScheme: { scheme: 'Bearer', bearerFormat: 'JWT' }
          }
        },
        securityRequirements: [{ schemes: { kitmanBearer: { list: [] } } }]
      })
      expect(card.skills.map(skill => skill.id)).toEqual(['kitman-task-coordination'])
      expectNoPrivateDiscoveryLeak(card)
    })
  )

  it.effect('builds an authenticated extended card without exposing Team or Task detail', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService())

      const card = yield* service.getExtendedAgentCard(autonomousRunnerActor, {
        requestUrl: 'https://kitman.example/v1/a2a/extendedAgentCard'
      })

      expect(cardValidator(card)).toBe(true)
      expect(card.skills.map(skill => skill.id)).toEqual([
        'kitman-task-coordination',
        'kitman-authorized-task-state',
        'kitman-loop-step-delivery'
      ])
      expect(card.skills.flatMap(skill => skill.tags)).toEqual(
        expect.arrayContaining(['step-attempts', 'sessions', 'artifacts'])
      )
      expectNoPrivateDiscoveryLeak(card)
    })
  )

  it.effect('keeps delegated and autonomous extended cards equally selective', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService())

      const delegatedCard = yield* service.getExtendedAgentCard(delegatedActor, {
        requestUrl: 'https://kitman.example/v1/a2a/extendedAgentCard'
      })

      expect(delegatedCard.skills.map(skill => skill.id)).toEqual([
        'kitman-task-coordination',
        'kitman-authorized-task-state',
        'kitman-loop-step-delivery'
      ])
      expectNoPrivateDiscoveryLeak(delegatedCard)
    })
  )

  it.effect('maps authorized Kitman work state into an A2A Task without raw logs or private internals', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService())

      const mapped = yield* service.mapTask({
        task: task(),
        session: session(),
        threadEntries: [
          threadEntry(),
          threadEntry({ id: 'thread-2', kind: 'file_reference', content: 'File available: handoff.md' })
        ],
        links: [link()],
        assets: [asset()],
        executionRecord: executionRecord()
      })

      expect(taskValidator(mapped)).toBe(true)
      expect(mapped).toMatchObject({
        id: 'task-1',
        contextId: 'session-1',
        status: {
          state: 'TASK_STATE_WORKING',
          message: { role: 'ROLE_AGENT', parts: [{ text: 'Step attempt status: running.' }] },
          timestamp: '2026-06-01T00:35:00.000Z'
        },
        metadata: {
          kitman: {
            title: 'Secret Launch',
            taskStatus: 'Backlog',
            sessionStatus: 'active',
            stepAttemptStatus: 'running',
            runId: 'run-1',
            stepKey: 'deliver'
          }
        }
      })
      expect(mapped.history?.map(message => message.messageId)).toEqual(['thread-1'])
      expect(mapped.artifacts?.map(artifact => artifact.artifactId)).toEqual([
        'link:link-1',
        'asset:asset-1',
        'step-attempt-output:attempt-1'
      ])
      const payload = serialized(mapped)
      expect(payload).not.toContain('team-1')
      expect(payload).not.toContain('ws_1')
      expect(payload).not.toContain('do not expose')
      expect(payload).not.toContain('rawlogs')
      expect(payload).not.toContain('rawdiff')
      expect(payload).not.toContain('token')
      expect(payload).not.toContain('downloadurl')
    })
  )

  it.effect('maps redacted Task state without title, history, artifacts, or dependency identities', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService())

      const mapped = yield* service.mapTask({
        disclosure: 'redacted',
        task: task(),
        threadEntries: [threadEntry()],
        links: [link()],
        assets: [asset()]
      })

      expect(taskValidator(mapped)).toBe(true)
      expect(mapped).toMatchObject({
        id: 'task-1',
        status: {
          state: 'TASK_STATE_SUBMITTED',
          message: { role: 'ROLE_AGENT', parts: [{ text: 'Task state: Backlog.' }] }
        },
        metadata: { kitman: { redacted: true, taskStatus: 'Backlog' } }
      })
      expect(mapped.history).toBeUndefined()
      expect(mapped.artifacts).toBeUndefined()
      expect(serialized(mapped)).not.toContain('secret launch')
      expect(serialized(mapped)).not.toContain('thread-1')
      expect(serialized(mapped)).not.toContain('link-1')
      expect(serialized(mapped)).not.toContain('asset-1')
      expect(serialized(mapped)).not.toContain('task-hidden')
    })
  )

  it.effect('maps StepAttempt status into A2A status update events without runtime metadata', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService())

      const update = yield* service.mapTaskStatusUpdate({
        task: task({ state: { id: 'team-1:In Progress', name: 'In Progress', category: 'started' } }),
        session: session(),
        executionRecord: executionRecord({
          items: executionRecord().items.map(entry =>
            entry.kind === 'step_attempt'
              ? {
                  ...entry,
                  stepAttempt: {
                    ...entry.stepAttempt,
                    status: 'completed',
                    updatedAt: '2026-06-01T00:40:00.000Z'
                  }
                }
              : entry
          )
        })
      })

      expect(statusUpdateValidator(update)).toBe(true)
      expect(update).toMatchObject({
        taskId: 'task-1',
        contextId: 'session-1',
        status: {
          state: 'TASK_STATE_COMPLETED',
          timestamp: '2026-06-01T00:40:00.000Z'
        },
        metadata: { kitman: { taskStatus: 'In Progress', stepAttemptStatus: 'completed', runId: 'run-1' } }
      })
      expect(serialized(update)).not.toContain('do not expose')
      expect(serialized(update)).not.toContain('rawlogs')
      expect(serialized(update)).not.toContain('token')
    })
  )
})
