import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import { TestFailure } from '@kitman/core/test-failure'
import type {
  A2aAgentCard,
  A2aTask,
  A2aTaskStatusUpdateEvent,
  TeamReference,
  Session,
  Task,
  TaskAsset,
  TaskExecutionRecord,
  TaskLink,
  TaskThreadEntryCreate,
  TaskThreadEntry
} from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError } from '../http-error'
import type { AppConfigValue } from '../infra/config'
import {
  A2aBridgeService,
  type A2aTaskMappingInput,
  type A2aTaskStatusUpdateMappingInput
} from '../services/a2a-bridge.service'
import { TeamService } from '../services/team-context.service'
import { SessionService } from '../services/session.service'
import { TaskAssetService } from '../services/task-asset.service'
import { TaskExecutionRecordService } from '../services/task-execution-record.service'
import { TaskLinkService } from '../services/task-link.service'
import { TaskService } from '../services/task.service'
import { TaskThreadService } from '../services/task-thread.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { taskFixture } from '../test/task-fixtures'

const testConfig: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

const card = (overrides: Partial<A2aAgentCard> = {}): A2aAgentCard => ({
  name: 'Kitman',
  description: 'Task-centered coordination for authorized human and agent work.',
  supportedInterfaces: [{ url: 'http://localhost/v1/a2a', protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }],
  provider: { organization: 'Kitman', url: 'http://localhost' },
  version: '1.0.0',
  capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: true },
  defaultInputModes: ['text/plain', 'application/json'],
  defaultOutputModes: ['text/plain', 'application/json'],
  securitySchemes: {
    kitmanBearer: { httpAuthSecurityScheme: { scheme: 'Bearer', bearerFormat: 'JWT' } }
  },
  securityRequirements: [{ schemes: { kitmanBearer: { list: [] } } }],
  skills: [
    {
      id: 'kitman-task-coordination',
      name: 'Kitman Task Coordination',
      description: 'Coordinate authorized Kitman task-centered agent work through A2A-compatible operations.',
      tags: ['kitman', 'tasks']
    }
  ],
  ...overrides
})

const timestamp = '2026-01-01T00:00:00.000Z'

const taskItem = (overrides: Partial<Task> = {}): Task =>
  taskFixture({
    id: 'task-1',
    taskKey: 'KIT-1',
    workspaceId: 'ws_1',
    teamId: 'team-1',
    title: 'Coordinate A2A route smoke',
    description: 'Private implementation details.',
    acceptanceCriteria: ['A2A clients can observe task state.'],
    labels: [],
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides
  })

const teamItem = (overrides: Partial<TeamReference> = {}): TeamReference => ({
  id: 'team-1',
  workspaceId: 'ws_1',
  name: 'Kitman',
  key: 'KIT',
  ...overrides
})

const sessionItem = (overrides: Partial<Session> = {}): Session => ({
  id: 'session-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  taskId: 'task-1',
  actorType: 'human',
  actorId: 'user_1',
  actorName: 'user_1',
  status: 'active',
  startedAt: timestamp,
  createdAt: timestamp,
  updatedAt: timestamp,
  ...overrides
})

const threadEntryItem = (overrides: Partial<TaskThreadEntry> = {}): TaskThreadEntry => ({
  id: 'entry-1',
  workspaceId: 'ws_1',
  taskId: 'task-1',
  sessionId: 'session-1',
  kind: 'note',
  content: 'Current implementation note.',
  metadata: {},
  actorType: 'human',
  actorId: 'user_1',
  createdAt: timestamp,
  ...overrides
})

const executionRecordItem = (overrides: Partial<TaskExecutionRecord> = {}): TaskExecutionRecord => ({
  taskId: 'task-1',
  items: [
    {
      id: 'step_attempt:attempt-1',
      taskId: 'task-1',
      occurredAt: timestamp,
      kind: 'step_attempt',
      stepAttempt: {
        id: 'attempt-1',
        sessionId: 'session-1',
        runId: 'run-1',
        stepSnapshotId: 'step-snapshot-1',
        stepKey: 'execute',
        sequence: 0,
        attempt: 1,
        status: 'running',
        inputManifest: { manifestVersion: 1, assembledAt: timestamp, entries: [] },
        execution: { agent: { id: 'agent-1' }, runner: { id: 'runner-1' }, harness: 'local_tui' },
        reviewEvidence: [],
        createdAt: timestamp,
        updatedAt: timestamp
      }
    }
  ],
  pageInfo: { limit: 20, hasNextPage: false },
  freshness: { generatedAt: timestamp, isComplete: true, redactedEntryCount: 0 },
  ...overrides
})

const mappedTask = (overrides: Partial<A2aTask> = {}): A2aTask => ({
  id: 'task-1',
  contextId: 'session-1',
  status: {
    state: 'TASK_STATE_WORKING',
    timestamp,
    message: {
      messageId: `status:task-1:${timestamp}`,
      contextId: 'session-1',
      taskId: 'task-1',
      role: 'ROLE_AGENT',
      parts: [{ text: 'Task state: Backlog.', mediaType: 'text/plain' }]
    }
  },
  metadata: { kitman: { title: 'Coordinate A2A route smoke' } },
  ...overrides
})

const mappedStatusUpdate = (overrides: Partial<A2aTaskStatusUpdateEvent> = {}): A2aTaskStatusUpdateEvent => ({
  taskId: 'task-1',
  contextId: 'session-1',
  status: {
    state: 'TASK_STATE_WORKING',
    timestamp,
    message: {
      messageId: `status:task-1:${timestamp}`,
      contextId: 'session-1',
      taskId: 'task-1',
      role: 'ROLE_AGENT',
      parts: [{ text: 'Task state: Backlog.', mediaType: 'text/plain' }]
    }
  },
  metadata: { kitman: { taskStatus: 'Backlog' } },
  ...overrides
})

function auth() {
  return {
    handler: () => new Response('auth'),
    api: {
      getSession: () => Promise.resolve({ user: { id: 'user_1' }, session: { activeOrganizationId: 'ws_1' } }),
      getAgentSession: () => Promise.resolve(null)
    }
  }
}

function createTestApp<R>(context: Context.Context<R>) {
  // SAFETY: test double; only the members this test exercises are provided.
  return createApp({ context, config: testConfig, auth: auth() as never })
}

function createA2aRouteContext(
  options: {
    readonly task?: Task
    readonly team?: TeamReference
    readonly sessions?: readonly Session[]
    readonly threadEntries?: readonly TaskThreadEntry[]
    readonly links?: readonly TaskLink[]
    readonly assets?: readonly TaskAsset[]
    readonly executionRecord?: TaskExecutionRecord
    readonly mapTask?: (input: A2aTaskMappingInput) => Effect.Effect<A2aTask, Error>
    readonly mapTaskStatusUpdate?: (
      input: A2aTaskStatusUpdateMappingInput
    ) => Effect.Effect<A2aTaskStatusUpdateEvent, Error>
    readonly onThreadCreate?: (input: {
      readonly actor: ActorContext
      readonly taskId: string
      readonly content: string
      readonly metadata?: TaskThreadEntryCreate['metadata']
    }) => void
  } = {}
) {
  const item = options.task ?? taskItem()
  const team = options.team ?? teamItem()

  return Context.empty().pipe(
    Context.add(
      A2aBridgeService,
      A2aBridgeService.of({
        getPublicAgentCard: () => Effect.fail(new TestFailure({ message: 'not used' })),
        getExtendedAgentCard: () => Effect.fail(new TestFailure({ message: 'not used' })),
        mapTask: options.mapTask ?? (() => Effect.succeed(mappedTask())),
        mapTaskStatusUpdate: options.mapTaskStatusUpdate ?? (() => Effect.succeed(mappedStatusUpdate()))
      })
    ),
    Context.add(
      TaskService,
      TaskService.of({
        list: () => Effect.fail(new TestFailure({ message: 'not used' })),
        get: () => Effect.succeed(item)
      })
    ),
    Context.add(
      TeamService,
      TeamService.of({
        listDirectory: () => Effect.fail(new TestFailure({ message: 'not used' })),
        get: () => Effect.succeed(team)
      })
    ),
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member' })
      })
    ),
    Context.add(
      SessionService,
      SessionService.of({
        create: () => Effect.fail(new TestFailure({ message: 'not used' })),
        list: () => Effect.succeed({ items: [...(options.sessions ?? [sessionItem()])] }),
        get: () => Effect.fail(new TestFailure({ message: 'not used' })),
        listUpdates: () => Effect.fail(new TestFailure({ message: 'not used' })),
        end: () => Effect.fail(new TestFailure({ message: 'not used' })),
        recordUpdate: () => Effect.fail(new TestFailure({ message: 'not used' }))
      })
    ),
    Context.add(
      TaskThreadService,
      TaskThreadService.of({
        create: (actor, taskId, input) =>
          Effect.sync(() => {
            options.onThreadCreate?.({
              actor,
              taskId,
              content: input.content,
              ...(input.metadata === undefined ? undefined : { metadata: input.metadata })
            })

            return threadEntryItem({
              taskId,
              kind: input.kind,
              content: input.content,
              metadata: input.metadata ?? {}
            })
          }),
        list: () => Effect.succeed({ items: [...(options.threadEntries ?? [threadEntryItem()])] }),
        react: () => Effect.die('not used')
      })
    ),
    Context.add(
      TaskLinkService,
      TaskLinkService.of({
        create: () => Effect.fail(new TestFailure({ message: 'not used' })),
        list: () => Effect.succeed({ items: [...(options.links ?? [])] }),
        delete: () => Effect.fail(new TestFailure({ message: 'not used' }))
      })
    ),
    Context.add(
      TaskAssetService,
      TaskAssetService.of({
        createUpload: () => Effect.fail(new TestFailure({ message: 'not used' })),
        list: () => Effect.succeed({ items: [...(options.assets ?? [])] }),
        complete: () => Effect.fail(new TestFailure({ message: 'not used' })),
        getDownloadUrl: () => Effect.fail(new TestFailure({ message: 'not used' })),
        delete: () => Effect.fail(new TestFailure({ message: 'not used' }))
      })
    ),
    Context.add(
      TaskExecutionRecordService,
      TaskExecutionRecordService.of({
        rebuild: () => Effect.void,
        list: () => Effect.succeed(options.executionRecord ?? executionRecordItem())
      })
    )
  )
}

function sseEvents(response: Response) {
  return Effect.gen(function* () {
    const text = yield* Effect.promise(() => response.text())

    return text
      .split('\n\n')
      .filter(event => event.length > 0)
      .map(event => {
        const data = event.split('\n').find(line => line.startsWith('data: '))

        if (data === undefined) throw new Error(`Missing SSE data line in: ${event}`)

        return JSON.parse(data.slice('data: '.length))
      })
  })
}

describe('A2A routes', () => {
  it.effect('serves the public Agent Card at the standard well-known discovery path without auth', () =>
    Effect.gen(function* () {
      let receivedUrl: string | undefined

      const context = Context.empty().pipe(
        Context.add(
          A2aBridgeService,
          A2aBridgeService.of({
            getPublicAgentCard: input => {
              receivedUrl = input.requestUrl

              return Effect.succeed(card())
            },
            getExtendedAgentCard: () => Effect.fail(new TestFailure({ message: 'not used' })),
            mapTask: () => Effect.fail(new TestFailure({ message: 'not used' })),
            mapTaskStatusUpdate: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/.well-known/agent-card.json'))
      )

      expect(response.status).toBe(200)
      expect(receivedUrl).toBe('http://localhost/.well-known/agent-card.json')
      yield* Effect.promise(() => expect(response.json()).resolves.toEqual(card()))
    })
  )

  it.effect('serves the authenticated extended Agent Card through the A2A HTTP binding path', () =>
    Effect.gen(function* () {
      let receivedActorType: string | undefined
      let receivedUrl: string | undefined

      const context = Context.empty().pipe(
        Context.add(
          A2aBridgeService,
          A2aBridgeService.of({
            getPublicAgentCard: () => Effect.fail(new TestFailure({ message: 'not used' })),
            getExtendedAgentCard: (actor, input) => {
              receivedActorType = actor.actorType
              receivedUrl = input.requestUrl

              return Effect.succeed(
                card({
                  skills: [
                    ...card().skills,
                    {
                      id: 'kitman-loop-step-delivery',
                      name: 'Loop Step Delivery Reporting',
                      description: 'Report authorized StepAttempt delivery outcomes.',
                      tags: ['step-attempts']
                    }
                  ]
                })
              )
            },
            mapTask: () => Effect.fail(new TestFailure({ message: 'not used' })),
            mapTaskStatusUpdate: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/a2a/extendedAgentCard')))

      expect(response.status).toBe(200)
      expect(receivedActorType).toBe('human')
      expect(receivedUrl).toBe('http://localhost/v1/a2a/extendedAgentCard')
      // SAFETY: test double; only the members this test exercises are provided.
      const body = (yield* Effect.promise(() => response.json())) as A2aAgentCard
      expect(body.skills.map(skill => skill.id)).toContain('kitman-loop-step-delivery')
    })
  )

  it.effect('retrieves authorized Task state through the A2A task endpoint', () =>
    Effect.gen(function* () {
      let mappedInput: A2aTaskMappingInput | undefined

      const context = createA2aRouteContext({
        mapTask: input =>
          Effect.sync(() => {
            mappedInput = input

            return mappedTask()
          })
      })

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/a2a/tasks/task-1?historyLength=1'))
      )

      expect(response.status).toBe(200)
      yield* Effect.promise(() => expect(response.json()).resolves.toEqual(mappedTask()))
      expect(mappedInput).toMatchObject({
        disclosure: 'authorized',
        task: { id: 'task-1' },
        session: { id: 'session-1' },
        threadEntries: [{ id: 'entry-1' }],
        links: [],
        assets: [],
        executionRecord: { taskId: 'task-1', items: [{ id: 'step_attempt:attempt-1' }] }
      })
    })
  )

  it.effect('rejects A2A task historyLength values above the API limit', () =>
    Effect.gen(function* () {
      const context = createA2aRouteContext()
      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/a2a/tasks/task-1?historyLength=101'))
      )

      expect(response.status).toBe(400)
    })
  )

  it.effect('accepts the maximum A2A historyLength value', () =>
    Effect.gen(function* () {
      const context = createA2aRouteContext()
      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/a2a/tasks/task-1?historyLength=100'))
      )

      expect(response.status).toBe(200)
    })
  )

  it.effect('sends a Task-level A2A message as a Kitman thread entry and returns the mapped Task', () =>
    Effect.gen(function* () {
      const threadCreates: Array<{
        readonly taskId: string
        readonly content: string
        readonly metadata?: TaskThreadEntryCreate['metadata']
      }> = []

      const context = createA2aRouteContext({
        onThreadCreate: ({ taskId, content, metadata }) =>
          threadCreates.push({
            taskId,
            content,
            ...(metadata === undefined ? undefined : { metadata })
          })
      })

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/a2a/message:send', {
            method: 'POST',
            headers: { 'content-type': 'application/a2a+json' },
            body: encodeJsonStringSync({
              message: {
                messageId: 'msg-1',
                taskId: 'task-1',
                contextId: 'session-1',
                role: 'ROLE_USER',
                parts: [{ text: 'Please record this A2A update.', mediaType: 'text/plain' }],
                metadata: { ignoredSecretLikeClientMetadata: 'do-not-persist' }
              },
              configuration: { historyLength: 1 }
            })
          })
        )
      )

      expect(response.status).toBe(200)
      yield* Effect.promise(() => expect(response.json()).resolves.toEqual({ task: mappedTask() }))
      expect(threadCreates).toEqual([
        {
          taskId: 'task-1',
          content: 'Please record this A2A update.',
          metadata: { a2a: { messageId: 'msg-1', contextId: 'session-1' } }
        }
      ])
    })
  )

  it.effect('streams the Task-bound send first path as A2A SSE task and status update events', () =>
    Effect.gen(function* () {
      const context = createA2aRouteContext()
      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/a2a/message:stream', {
            method: 'POST',
            headers: { 'content-type': 'application/a2a+json' },
            body: encodeJsonStringSync({
              message: {
                messageId: 'msg-1',
                taskId: 'task-1',
                role: 'ROLE_USER',
                parts: [{ text: 'Stream this update.' }]
              }
            })
          })
        )
      )

      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/event-stream')
      expect(yield* sseEvents(response)).toEqual([{ task: mappedTask() }, { statusUpdate: mappedStatusUpdate() }])
    })
  )

  it.effect('subscribes to Task status updates as A2A SSE task and status update events', () =>
    Effect.gen(function* () {
      let statusInput: A2aTaskStatusUpdateMappingInput | undefined

      const context = createA2aRouteContext({
        mapTaskStatusUpdate: input =>
          Effect.sync(() => {
            statusInput = input

            return mappedStatusUpdate()
          })
      })

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/a2a/tasks/task-1:subscribe', { method: 'POST' }))
      )

      expect(response.status).toBe(200)
      expect(yield* sseEvents(response)).toEqual([{ task: mappedTask() }, { statusUpdate: mappedStatusUpdate() }])
      expect(statusInput).toMatchObject({
        task: { id: 'task-1' },
        session: { id: 'session-1' },
        executionRecord: { taskId: 'task-1', items: [{ id: 'step_attempt:attempt-1' }] }
      })
    })
  )

  it.effect("does not expose Task content outside the actor's Workspace", () =>
    Effect.gen(function* () {
      let mapCalled = false

      const context = createA2aRouteContext({
        task: taskItem({ title: 'Secret private roadmap' }),
        mapTask: () =>
          Effect.sync(() => {
            mapCalled = true

            return mappedTask()
          })
      }).pipe(
        Context.add(
          WorkspaceAccessService,
          WorkspaceAccessService.of({
            requireWorkspaceMember: () => Effect.fail(new ForbiddenError('Workspace membership required'))
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/a2a/tasks/task-1')))
      const body = yield* Effect.promise(() => response.text())

      expect(response.status).toBe(404)
      expect(body).not.toContain('Secret private roadmap')
      expect(mapCalled).toBe(false)
      expect(decodeJsonStringSync(body)).toEqual({ error: { code: 'not_found', message: 'Task not found' } })
    })
  )
})
