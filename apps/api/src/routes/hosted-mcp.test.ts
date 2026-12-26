import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import { TestFailure } from '@kitman/core/test-failure'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { Task } from '@kitman/core'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import { McpServer } from '@modelcontextprotocol/server'
import { describe, expect, vi, it } from '@effect/vitest'
import { Elysia } from 'elysia'
import { AgentBindings } from '../auth/agent-actor'
import { createApp } from '../app'
import { createHostedMcpRoutes } from './hosted-mcp'
import type { ActorContext } from '../auth/actor-context'
import { canonicalActorIdentity } from '../auth/actor-context'
import type { AppConfigValue } from '../infra/config'
import { ForbiddenError, InternalError, toApiError } from '../http-error'
import {
  AgentToolService,
  type AgentToolDispatchOutput,
  type AgentToolServiceValue
} from '../services/agent-tool.service'
import { Notifications } from '@kitman/tasks/application'
import { Db } from '../infra/db'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { RunService } from '../services/run.service'
import { RunOperations, type RunOperationsValue } from '@kitman/application'
import {
  HostedMcpApprovalService,
  HostedMcpApprovalServiceLive,
  type HostedMcpApprovalCreateInput,
  type HostedMcpApprovalDecision,
  type HostedMcpApprovalRecord,
  type HostedMcpApprovalServiceValue
} from '../services/hosted-mcp-approval.service'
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

function requiredJsonObject<ValueType>(value: ValueType, label: string): JsonObject {
  const json = RuntimeType.toJsonValue(value)

  if (!RuntimeType.isJsonObject(json)) throw new Error(`Expected ${label} to be a JSON object`)

  return json
}

function requiredHostedMcpString<ValueType>(value: ValueType, label: string): string {
  if (!RuntimeType.isString(value) || value.length === 0) throw new Error(`Expected ${label} to be a non-empty string`)

  return value
}

function createTestApp<R>(
  context: Context.Context<R>,
  options: { readonly agentMode?: 'autonomous' | 'delegated'; readonly delegatedByUserId?: string } = {}
) {
  return createApp({
    context: Context.add(
      context,
      AgentBindings,
      AgentBindings.of({
        holdsRunner: () => Effect.succeed(true),
        find: () => Effect.succeed({ workspaceId: 'ws_1' })
      })
    ),
    config: testConfig,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: (input: { readonly headers: Headers }) =>
          Promise.resolve({
            user: { id: input.headers.get('x-user-id') ?? 'user_1' },
            session: { activeOrganizationId: 'ws_1' }
          }),
        getAgentSession: (input: { readonly headers: Headers }) =>
          Promise.resolve(
            input.headers.get('authorization') === null
              ? null
              : {
                  user: options.agentMode === 'delegated' ? { id: options.delegatedByUserId ?? 'user_1' } : undefined,
                  agent: {
                    id: 'agent-1',
                    mode: options.agentMode ?? 'autonomous',
                    name: 'opencode',
                    capabilityGrants: [{ capability: 'kitman_api', status: 'active' }]
                  }
                }
          )
      }
    } as never
  })
}

function createHostedMcpTestApp<R>(context: Context.Context<R>, now: () => number) {
  const run = Effect.runPromiseWith(context)

  return new Elysia()
    .derive(({ request }) => {
      const userId = request.headers.get('x-user-id') ?? 'user_1'

      return {
        actor: {
          actorType: 'human',
          actorId: userId,
          userId,
          credentialType: 'human_session',
          workspaceId: 'ws_1',
          activeWorkspaceId: 'ws_1'
        } satisfies ActorContext,
        run
      }
    })
    .group('/v1', app => app.use(createHostedMcpRoutes({ now })))
}

function fakeClock(startAt = 0) {
  let current = startAt

  return {
    now: () => current,
    advance: (milliseconds: number) => {
      current += milliseconds
    }
  }
}

function mcpRequest<MessageType>(
  message: MessageType,
  options: { readonly sessionId?: string; readonly userId?: string; readonly agentAuth?: boolean } = {}
) {
  const headers = new Headers({
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json'
  })

  if (options.sessionId !== undefined) headers.set('mcp-session-id', options.sessionId)

  if (options.userId !== undefined) headers.set('x-user-id', options.userId)

  if (options.agentAuth === true) headers.set('authorization', 'Bearer agent-token')

  return new Request('http://localhost/v1/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify(message)
  })
}

const hostedRun = { id: 'run-1', workspaceId: 'ws_1', teamId: 'team-1', status: 'running' }

function runWaitContext(input: {
  readonly hiddenTeamIds: ReadonlySet<string>
  readonly wait: (input: Parameters<RunOperationsValue['wait']>[0]) => Effect.Effect<unknown>
}) {
  return baseContext().pipe(
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member', hiddenTeamIds: input.hiddenTeamIds })
      })
    ),
    // SAFETY: test double; only the members this test exercises are provided.
    Context.add(RunService, RunService.of({ get: () => Effect.succeed(hostedRun) } as never)),
    // SAFETY: test double; only the members this test exercises are provided.
    Context.add(RunOperations, RunOperations.of({ wait: input.wait } as never))
  )
}

function waitRunRequest(options: { readonly sessionId?: string } = {}) {
  return mcpRequest(
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'wait_run', arguments: { run: 'run-1', until: 'finished' } }
    },
    options
  )
}

const taskValue = (overrides: Partial<Task> = {}): Task =>
  taskFixture({
    id: 'task-1',
    taskKey: 'KIT-1',
    workspaceId: 'ws_1',
    teamId: 'team-1',
    title: 'Hosted MCP',
    acceptanceCriteria: [],
    labels: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  })

/** The JSON-RPC response an MCP HTTP response carries, read from its SSE events or its JSON body. */
function readJson(response: Response) {
  return Effect.promise((): Promise<JsonValue> => {
    if (!(response.headers.get('content-type') ?? '').includes('text/event-stream'))
      return response.json().then(value => RuntimeType.toJsonValue(value))

    return response.text().then(
      text =>
        text
          .split('\n')
          .filter(line => line.startsWith('data:') && line.length > 'data:'.length)
          .map(line => decodeJsonStringSync(line.slice('data:'.length)))
          .findLast(message => RuntimeType.isJsonObject(message) && 'id' in message) ?? null
    )
  }).pipe(Effect.map(value => requiredJsonObject(value, 'MCP response')))
}

/** The JSON object held by the one text content of a Code Mode `execute` or `resume` result. */
function codeModeResult(result: JsonValue | undefined) {
  const content = requiredJsonObject(result, 'MCP result').content
  const [text, ...rest] = Array.isArray(content) ? content : []

  if (!RuntimeType.isJsonObject(text) || !RuntimeType.isString(text.text) || rest.length > 0)
    throw new TestFailure({ message: 'Expected one text content in the MCP result' })

  return requiredJsonObject(decodeJsonStringSync(text.text), 'Code Mode result')
}

function executionIdFromMcpResponse(response: Response) {
  return readJson(response).pipe(
    Effect.map(body => {
      return requiredHostedMcpString(codeModeResult(body.result).executionId, 'MCP execution ID')
    })
  )
}

function agentToolService(dispatch: AgentToolServiceValue['dispatch']) {
  return AgentToolService.of({ dispatch })
}

function baseContext(
  input: {
    readonly dispatch?: AgentToolServiceValue['dispatch']
    readonly approvalService?: HostedMcpApprovalServiceValue
  } = {}
) {
  return Context.empty().pipe(
    Context.add(
      AgentToolService,
      agentToolService(input.dispatch ?? (() => Effect.fail(new TestFailure({ message: 'not used' }))))
    ),
    Context.add(HostedMcpApprovalService, input.approvalService ?? createApprovalService())
  )
}

type MutableApproval = Omit<HostedMcpApprovalRecord, 'status' | 'decisionAction'> & {
  status: HostedMcpApprovalRecord['status']
  decisionAction?: 'accept' | 'reject'
}

function createApprovalService(options: { readonly authorizedUsers?: readonly string[] } = {}) {
  const authorizedUsers = new Set(options.authorizedUsers ?? ['user_1'])
  const records = new Map<string, MutableApproval>()

  const requireAuthorized = (actor: ActorContext) => {
    const userId = Match.value(actor).pipe(
      Match.when({ actorType: 'delegated_agent' }, delegated => delegated.delegatedByUserId),
      Match.when({ actorType: 'human' }, human => human.userId),
      Match.orElse(() => '')
    )

    if (!authorizedUsers.has(userId)) throw new ForbiddenError('Workspace owner/admin approval required')
  }

  const create = (input: HostedMcpApprovalCreateInput) =>
    Effect.try({
      try: () => {
        requireAuthorized(input.actor)
        records.set(input.executionId, {
          executionId: input.executionId,
          workspaceId: input.workspaceId,
          approvalActorKey: canonicalActorIdentity(input.actor),
          ownerDigest: input.ownerDigest,
          status: 'waiting_for_interaction',
          interaction: input.interaction,
          createdAt: input.createdAt,
          expiresAt: input.expiresAt
        })
      },
      catch: toApiError
    })

  const decide = (actor: ActorContext, executionId: string, action: 'accept' | 'reject') =>
    Effect.try({
      try: (): HostedMcpApprovalDecision => {
        requireAuthorized(actor)
        const record = records.get(executionId)

        if (record === undefined) throw new InternalError({ message: 'MCP approval not found' })

        if (record.status === 'settled') return { status: 'already_settled', executionId }

        if (record.decisionAction !== undefined) {
          return record.decisionAction === action
            ? {
                status: 'decision_recorded',
                executionId,
                action,
                approvalActorKey: record.approvalActorKey,
                replayed: true
              }
            : { status: 'idempotency_conflict', executionId }
        }

        record.decisionAction = action
        record.status = action === 'accept' ? 'accepted' : 'rejected'

        return {
          status: 'decision_recorded',
          executionId,
          action,
          approvalActorKey: record.approvalActorKey,
          replayed: false
        }
      },
      catch: toApiError
    })

  const resolveDecision = (actor: ActorContext, executionId: string) =>
    Effect.try({
      try: () => {
        const record = records.get(executionId)

        if (record === undefined || record.approvalActorKey !== canonicalActorIdentity(actor)) return undefined
        requireAuthorized(actor)

        return record.status === 'accepted' || record.status === 'rejected' ? record.decisionAction : undefined
      },
      catch: toApiError
    })

  const settle = (executionId: string) =>
    Effect.sync(() => {
      const record = records.get(executionId)

      if (record !== undefined) record.status = 'settled'
    })

  return {
    create,
    decide,
    resolveDecision,
    settle,
    expireDue: () => Effect.void
  } satisfies HostedMcpApprovalServiceValue
}

/** The live decide, where every person is a Workspace owner and any database access is recorded and fails. */
function liveDecide() {
  const databaseAccess: string[] = []

  const db = new Proxy(
    {},
    {
      get: (_target, key) => {
        databaseAccess.push(String(key))
        throw new Error('database used')
      }
    }
  )

  const service = Effect.runSync(
    HostedMcpApprovalService.pipe(
      Effect.provide(
        HostedMcpApprovalServiceLive.pipe(
          // SAFETY: test double; any member access is recorded and fails.
          Layer.provide(Layer.succeed(Db, db as never)),
          Layer.provide(
            Layer.succeed(
              WorkspaceAccessService,
              WorkspaceAccessService.of({ requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'owner' }) })
            )
          ),
          Layer.provide(
            Layer.succeed(
              Notifications,
              Notifications.of({
                notify: () => Effect.void,
                resolve: () => Effect.void,
                taskEvents: () => Effect.void,
                aboutTask: () => Effect.void,
                commented: () => Effect.void
              })
            )
          )
        )
      )
    )
  )

  return { decide: service.decide, databaseAccess }
}

const renameWorkspaceCall = (id: number) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: {
    name: 'execute',
    arguments: {
      code: "async ({ kitman }) => await kitman.workspaces.update({ workspaceId: 'ws_1', input: { name: 'Renamed Workspace' } })"
    }
  }
})

// Code Mode executions each boot a sandbox.
describe('Hosted MCP route', { timeout: 30_000 }, () => {
  it.effect('expires an idle session on the next access', () =>
    Effect.gen(function* () {
      const clock = fakeClock()
      const app = createHostedMcpTestApp(baseContext(), clock.now)
      const sessionId = yield* initializeHostedSession(app)

      clock.advance(60 * 60 * 1000)

      const response = yield* Effect.promise(() =>
        app.handle(mcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { sessionId }))
      )

      expect(response.status).toBe(404)
      expect(yield* readJson(response)).toMatchObject({ error: { code: -32001, message: 'Session not found' } })
    })
  )

  it.effect('refreshes a session timestamp on authorized access', () =>
    Effect.gen(function* () {
      const clock = fakeClock()
      const app = createHostedMcpTestApp(baseContext(), clock.now)
      const sessionId = yield* initializeHostedSession(app)

      clock.advance(60 * 60 * 1000 - 1)
      expect(
        (yield* Effect.promise(() =>
          app.handle(mcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { sessionId }))
        )).status
      ).toBe(200)

      clock.advance(60 * 60 * 1000 - 1)

      const response = yield* Effect.promise(() =>
        app.handle(mcpRequest({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }, { sessionId }))
      )

      expect(response.status).toBe(200)
    })
  )

  it.effect('does not expire an active session request', () =>
    Effect.gen(function* () {
      const clock = fakeClock()
      const started = Deferred.makeUnsafe<void>()
      const dispatchResult = Deferred.makeUnsafe<AgentToolDispatchOutput>()

      const app = createHostedMcpTestApp(
        baseContext({
          dispatch: () => Deferred.done(started, Exit.void).pipe(Effect.andThen(Deferred.await(dispatchResult)))
        }),
        clock.now
      )

      const sessionId = yield* initializeHostedSession(app)

      const activeRequest = app.handle(
        mcpRequest(
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'execute',
              arguments: { code: "async ({ kitman }) => await kitman.tasks.list({ teamId: 'team-1' })" }
            }
          },
          { sessionId }
        )
      )

      yield* Deferred.await(started)
      clock.advance(60 * 60 * 1000 + 1)

      const concurrentRequest = yield* Effect.promise(() =>
        app.handle(mcpRequest({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }, { sessionId }))
      )

      expect(concurrentRequest.status).toBe(200)

      yield* Deferred.succeed(dispatchResult, { items: [taskValue()] })
      expect((yield* Effect.promise(() => activeRequest)).status).toBe(200)
    })
  )

  it.live('counts concurrent session initialization reservations toward capacity', () =>
    Effect.gen(function* () {
      const clock = fakeClock()
      const app = createHostedMcpTestApp(baseContext(), clock.now)

      const initialize = (id: number) =>
        mcpRequest({
          jsonrpc: '2.0',
          id,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'vitest', version: '1.0.0' }
          }
        })

      const runPromise = Effect.runPromiseWith(yield* Effect.context<never>())
      const connectStarted = Deferred.makeUnsafe<void>()
      const connectGate = Deferred.makeUnsafe<void>()
      const connect: McpServer['connect'] = Object.getOwnPropertyDescriptor(McpServer.prototype, 'connect')?.value

      const connectSpy = vi.spyOn(McpServer.prototype, 'connect').mockImplementation(function (
        this: McpServer,
        transport
      ) {
        Deferred.doneUnsafe(connectStarted, Exit.void)

        return runPromise(Deferred.await(connectGate)).then(() => connect.call(this, transport))
      })

      yield* Effect.gen(function* () {
        const first = app.handle(initialize(0))
        yield* Deferred.await(connectStarted)
        const requests = [first, ...Array.from({ length: 256 }, (_, index) => app.handle(initialize(index + 1)))]
        yield* Effect.yieldNow
        yield* Deferred.succeed(connectGate, undefined)
        const responses = yield* Effect.promise(() => Promise.all(requests))

        expect(responses.filter(response => response.status === 200)).toHaveLength(256)
        expect(responses.filter(response => response.status === 429)).toHaveLength(1)
        expect(connectSpy).toHaveBeenCalledTimes(256)
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            Deferred.doneUnsafe(connectGate, Exit.void)
            connectSpy.mockRestore()
          })
        )
      )
    })
  )

  it.effect('rejects a new session at capacity without evicting an existing session', () =>
    Effect.gen(function* () {
      const clock = fakeClock()
      const app = createHostedMcpTestApp(baseContext(), clock.now)

      const initializeMessage = {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'vitest', version: '1.0.0' }
        }
      }

      const sessionIds: string[] = []

      for (let index = 0; index < 256; index += 1) {
        const response = yield* Effect.promise(() => app.handle(mcpRequest(initializeMessage)))
        expect(response.status).toBe(200)
        const sessionId = response.headers.get('mcp-session-id')

        if (sessionId === null) throw new Error('Hosted MCP initialization did not return a session id')
        sessionIds.push(sessionId)
      }

      const rejected = yield* Effect.promise(() => app.handle(mcpRequest(initializeMessage)))
      expect(rejected.status).toBe(429)
      expect(yield* readJson(rejected)).toMatchObject({ error: { code: -32002 } })

      const existingSessionId = sessionIds[0]

      if (existingSessionId === undefined) throw new Error('Hosted MCP capacity test did not create a session')

      const existing = yield* Effect.promise(() =>
        app.handle(
          mcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { sessionId: existingSessionId })
        )
      )

      expect(existing.status).toBe(200)

      clock.advance(60 * 60 * 1000)
      const recovered = yield* Effect.promise(() => app.handle(mcpRequest(initializeMessage)))
      expect(recovered.status).toBe(200)
    })
  )

  it.effect('ends the longest unused session of who holds the most when someone else needs one', () =>
    Effect.gen(function* () {
      const clock = fakeClock()
      const app = createHostedMcpTestApp(baseContext(), clock.now)

      const call = (userId: string, method: string, sessionId?: string) =>
        Effect.promise(() =>
          app.handle(
            mcpRequest(
              {
                jsonrpc: '2.0',
                id: 1,
                method,
                params: {
                  protocolVersion: '2025-06-18',
                  capabilities: {},
                  clientInfo: { name: 'vitest', version: '1.0.0' }
                }
              },
              { userId, ...(sessionId === undefined ? undefined : { sessionId }) }
            )
          )
        )

      const open = (userId: string) =>
        Effect.map(call(userId, 'initialize'), response => response.headers.get('mcp-session-id') ?? undefined)

      const early = yield* open('user_2')
      clock.advance(1)
      const busy: (string | undefined)[] = []

      for (let index = 0; index < 255; index += 1) {
        busy.push(yield* open('user_1'))
        clock.advance(1)
      }

      const late = yield* open('user_3')

      expect((yield* call('user_3', 'tools/list', late)).status).toBe(200)
      expect((yield* call('user_2', 'tools/list', early)).status).toBe(200)
      expect((yield* call('user_1', 'tools/list', busy[0])).status).toBe(404)
      expect((yield* call('user_1', 'tools/list', busy[1])).status).toBe(200)
      expect((yield* call('user_1', 'initialize')).status).toBe(429)
    })
  )

  it.effect('serves MCP initialization over Streamable HTTP', () =>
    Effect.gen(function* () {
      const app = yield* createTestApp(baseContext())

      const response = yield* Effect.promise(() =>
        app.handle(
          mcpRequest({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-06-18',
              capabilities: {},
              clientInfo: { name: 'vitest', version: '1.0.0' }
            }
          })
        )
      )

      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/event-stream')
      expect(response.headers.get('mcp-session-id')).toMatch(/\S+/)
      expect(yield* readJson(response)).toMatchObject({
        jsonrpc: '2.0',
        id: 1,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: {
            tools: { listChanged: true }
          },
          serverInfo: { name: 'kitman', version: '0.1.0' }
        }
      })
    })
  )

  it.effect('dispatches Code Mode operation calls through the authenticated ActorContext', () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly actor: ActorContext; readonly capability: string; readonly args: unknown }> = []

      const context = baseContext({
        dispatch: (actor, capability, args) =>
          Effect.sync(() => {
            calls.push({ actor, capability, args })

            return { items: [taskValue()] }
          })
      })

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(
          mcpRequest({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'execute',
              arguments: {
                code: "async ({ kitman }) => await kitman.tasks.list({ teamId: 'team-1' })",
                reason: 'List hosted Tasks through Code Mode'
              }
            }
          })
        )
      )

      expect(response.status).toBe(200)
      const listed = yield* readJson(response)

      expect(listed).toMatchObject({ jsonrpc: '2.0', id: 2 })
      expect(codeModeResult(listed.result)).toMatchObject({ status: 'completed', result: { ok: true } })
      expect(calls).toMatchObject([
        { capability: 'listTasks', args: { teamId: 'team-1' }, actor: { actorType: 'human', userId: 'user_1' } }
      ])
    })
  )

  it.effect('rejects Agent Auth credentials on hosted MCP so capability execution stays grant-gated', () =>
    Effect.gen(function* () {
      const app = yield* createTestApp(baseContext())

      const response = yield* Effect.promise(() =>
        app.handle(
          mcpRequest(
            {
              jsonrpc: '2.0',
              id: 2,
              method: 'tools/call',
              params: { name: 'execute', arguments: { code: 'async ({ operations }) => operations.length' } }
            },
            { agentAuth: true }
          )
        )
      )

      expect(response.status).toBe(403)
      expect(yield* readJson(response)).toMatchObject({
        error: { message: 'Hosted MCP requires a delegated human or human-authenticated Kitman session' }
      })
    })
  )

  it.effect('waits on a Run the actor may read in one wait_run call', () =>
    Effect.gen(function* () {
      const waits: unknown[] = []

      const app = createHostedMcpTestApp(
        runWaitContext({
          hiddenTeamIds: new Set(),
          wait: input =>
            Effect.sync(() => {
              waits.push(input)

              return { reason: waits.length < 2 ? 'timeout' : 'question', run: hostedRun, questions: [] }
            })
        }),
        fakeClock().now
      )

      const response = yield* Effect.promise(() => app.handle(waitRunRequest()))

      expect(yield* readJson(response)).toMatchObject({
        id: 2,
        result: { structuredContent: { reason: 'question', run: { id: 'run-1' } } }
      })
      expect(waits).toEqual([
        { runId: 'run-1', until: 'finished', timeoutMillis: 8_000 },
        { runId: 'run-1', until: 'finished', timeoutMillis: 8_000 }
      ])
    })
  )

  it.effect('refuses wait_run on a Run in a Team hidden from the actor', () =>
    Effect.gen(function* () {
      const waits: unknown[] = []

      const app = createHostedMcpTestApp(
        runWaitContext({
          hiddenTeamIds: new Set(['team-1']),
          wait: input => Effect.sync(() => void waits.push(input)).pipe(Effect.as({}))
        }),
        fakeClock().now
      )

      const response = yield* Effect.promise(() => app.handle(waitRunRequest()))

      expect(yield* readJson(response)).toMatchObject({ id: 2, result: { isError: true } })
      expect(waits).toEqual([])
    })
  )

  it.live(
    "keeps wait_run calls without progress metadata connected past Bun's idle timeout",
    () =>
      Effect.gen(function* () {
        const settlesAt = (yield* Clock.currentTimeMillis) + 12_000

        const app = createHostedMcpTestApp(
          runWaitContext({
            hiddenTeamIds: new Set(),
            wait: () =>
              Effect.sleep('500 millis').pipe(
                Effect.andThen(Clock.currentTimeMillis),
                Effect.map(now => ({
                  reason: now >= settlesAt ? 'completed' : 'timeout',
                  run: hostedRun,
                  questions: []
                }))
              )
          }),
          fakeClock().now
        )

        const server = yield* Effect.acquireRelease(
          Effect.sync(() => Bun.serve({ port: 0, fetch: request => app.handle(request) })),
          server => Effect.promise(() => server.stop(true))
        )

        const send = (request: Request) =>
          Effect.gen(function* () {
            const response = yield* HttpClient.execute(
              HttpClientRequest.post(new URL('/v1/mcp', server.url)).pipe(
                HttpClientRequest.setHeaders(Object.fromEntries(request.headers)),
                HttpClientRequest.bodyText(yield* Effect.promise(() => request.text()), 'application/json')
              )
            )

            return yield* Effect.fromOption(HttpClientResponse.toWeb(response)).pipe(
              Effect.mapError(() => new TestFailure({ message: 'Expected a web Response' }))
            )
          }).pipe(Effect.provide(FetchHttpClient.layer))

        const initialized = yield* send(
          mcpRequest({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-06-18',
              capabilities: {},
              clientInfo: { name: 'vitest', version: '1.0.0' }
            }
          })
        )

        const sessionId = initialized.headers.get('mcp-session-id')

        if (sessionId === null) return yield* new TestFailure({ message: 'Expected an MCP session id' })

        const [withoutSession, withSession] = yield* Effect.all(
          [
            send(waitRunRequest()).pipe(Effect.flatMap(readJson)),
            send(waitRunRequest({ sessionId })).pipe(Effect.flatMap(readJson))
          ],
          { concurrency: 'unbounded' }
        )

        expect(withoutSession).toMatchObject({ id: 2, result: { structuredContent: { reason: 'completed' } } })
        expect(withSession).toMatchObject({ id: 2, result: { structuredContent: { reason: 'completed' } } })
      }).pipe(Effect.scoped),
    { timeout: 30_000 }
  )

  it.effect('preserves Streamable HTTP request header validation', () =>
    Effect.gen(function* () {
      const app = yield* createTestApp(baseContext())

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/mcp', {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: encodeJsonStringSync({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
          })
        )
      )

      expect(response.status).toBe(406)
      expect(yield* readJson(response)).toMatchObject({
        jsonrpc: '2.0',
        id: null,
        error: { message: 'Not Acceptable: Client must accept both application/json and text/event-stream' }
      })
    })
  )

  it.effect('shares canonical pause state across hosted MCP transports and enforces session ownership', () =>
    Effect.gen(function* () {
      const app = yield* createTestApp(baseContext({ dispatch: () => Effect.succeed({ deleted: true }) }))

      const firstSession = yield* initializeHostedSession(app)
      const secondSession = yield* initializeHostedSession(app)

      const pausedResponse = yield* Effect.promise(() =>
        app.handle(
          mcpRequest(
            {
              jsonrpc: '2.0',
              id: 2,
              method: 'tools/call',
              params: {
                name: 'execute',
                arguments: { code: "async ({ kitman }) => await kitman.memories.deprecate({ memoryId: 'memory-1' })" }
              }
            },
            { sessionId: firstSession }
          )
        )
      )

      const executionId = yield* executionIdFromMcpResponse(pausedResponse)

      const forbidden = yield* Effect.promise(() =>
        app.handle(
          mcpRequest(
            {
              jsonrpc: '2.0',
              id: 3,
              method: 'tools/call',
              params: { name: 'resume', arguments: { executionId, action: 'accept' } }
            },
            { sessionId: secondSession }
          )
        )
      )

      expect(forbidden.status).toBe(200)
      expect(codeModeResult((yield* readJson(forbidden)).result)).toMatchObject({
        status: 'execution_forbidden',
        executionId
      })
    })
  )

  it.effect(
    'publishes a paused Workspace rename to the approval UI and resumes it when approved',
    () =>
      Effect.gen(function* () {
        const calls: Array<{ readonly operationName: string; readonly args: JsonObject }> = []

        const app = yield* createTestApp(
          baseContext({
            dispatch: (actor, operationName, args) =>
              Effect.sync(() => {
                calls.push({ operationName, args: requiredJsonObject(args, 'dispatch arguments') })

                // SAFETY: test double; only the members this test exercises are provided.
                return { id: 'ws_1', name: 'Renamed Workspace', slug: 'renamed-workspace' } as never
              })
          })
        )

        const sessionId = yield* initializeHostedSession(app)

        const paused = yield* Effect.promise(() =>
          app.handle(
            mcpRequest(
              {
                jsonrpc: '2.0',
                id: 2,
                method: 'tools/call',
                params: {
                  name: 'execute',
                  arguments: {
                    code: "async ({ kitman }) => await kitman.workspaces.update({ workspaceId: 'ws_1', input: { name: 'Renamed Workspace' } })"
                  }
                }
              },
              { sessionId }
            )
          )
        )

        const executionId = yield* executionIdFromMcpResponse(paused)

        const approvals = yield* Effect.promise(() =>
          app.handle(
            new Request('http://localhost/v1/mcp/approvals?workspaceId=ws_1', {
              headers: { 'x-user-id': 'user_1' }
            })
          )
        )

        expect(approvals.status).toBe(404)
        expect(encodeJsonStringSync(yield* Effect.promise(() => approvals.json()))).not.toContain('Renamed Workspace')

        const forbiddenApproval = yield* Effect.promise(() =>
          app.handle(
            new Request(`http://localhost/v1/mcp/approvals/${executionId}/approve`, {
              method: 'POST',
              headers: { 'x-user-id': 'user_2' }
            })
          )
        )

        expect(forbiddenApproval.status).toBe(403)
        expect(calls).toEqual([])

        const approved = yield* Effect.promise(() =>
          app.handle(
            new Request(`http://localhost/v1/mcp/approvals/${executionId}/approve`, {
              method: 'POST',
              headers: { 'x-user-id': 'user_1' }
            })
          )
        )

        expect(approved.status).toBe(200)
        yield* Effect.promise(() =>
          expect(approved.json()).resolves.toMatchObject({ status: 'completed', executionId })
        )

        const resumedByMcp = yield* Effect.promise(() =>
          app.handle(
            mcpRequest(
              {
                jsonrpc: '2.0',
                id: 4,
                method: 'tools/call',
                params: { name: 'resume', arguments: { executionId } }
              },
              { sessionId }
            )
          )
        )

        expect(codeModeResult((yield* readJson(resumedByMcp)).result)).toMatchObject({ status: 'completed' })
        expect(calls).toEqual([
          {
            operationName: 'updateWorkspace',
            args: { workspaceId: 'ws_1', input: { name: 'Renamed Workspace' } }
          }
        ])
      }),
    15_000
  )

  it.effect('rejecting a paused Workspace rename resumes the MCP operation with a rejection result', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const app = yield* createTestApp(
        baseContext({
          dispatch: (actor, operationName) =>
            Effect.sync(() => {
              calls.push(operationName)

              // SAFETY: test double; only the members this test exercises are provided.
              return { id: 'ws_1', name: 'Renamed Workspace' } as never
            })
        })
      )

      const sessionId = yield* initializeHostedSession(app)

      const paused = yield* Effect.promise(() =>
        app.handle(
          mcpRequest(
            {
              jsonrpc: '2.0',
              id: 2,
              method: 'tools/call',
              params: {
                name: 'execute',
                arguments: {
                  code: "async ({ kitman }) => await kitman.workspaces.update({ workspaceId: 'ws_1', input: { name: 'Renamed Workspace' } })"
                }
              }
            },
            { sessionId }
          )
        )
      )

      const executionId = yield* executionIdFromMcpResponse(paused)

      const rejected = yield* Effect.promise(() =>
        app.handle(
          new Request(`http://localhost/v1/mcp/approvals/${executionId}/reject`, {
            method: 'POST',
            headers: { 'x-user-id': 'user_1' }
          })
        )
      )

      expect(rejected.status).toBe(200)
      const rejection = yield* readJson(rejected)

      expect(rejection).toMatchObject({ status: 'completed', executionId })
      expect(codeModeResult(rejection.result)).toMatchObject({
        result: { ok: false, error: { code: 'execution_rejected' } }
      })
      expect(calls).toEqual([])
    })
  )

  it.effect('makes a delegated-agent Workspace pause visible and actionable to its delegating human', () =>
    Effect.gen(function* () {
      const calls: ActorContext[] = []

      const app = yield* createTestApp(
        baseContext({
          dispatch: actor =>
            Effect.sync(() => {
              calls.push(actor)

              // SAFETY: test double; only the members this test exercises are provided.
              return { id: 'ws_1', name: 'Renamed Workspace' } as never
            })
        }),
        { agentMode: 'delegated', delegatedByUserId: 'user_1' }
      )

      const sessionId = yield* initializeHostedSession(app, { agentAuth: true })

      const paused = yield* Effect.promise(() =>
        app.handle(
          mcpRequest(
            {
              jsonrpc: '2.0',
              id: 2,
              method: 'tools/call',
              params: {
                name: 'execute',
                arguments: {
                  code: "async ({ kitman }) => await kitman.workspaces.update({ workspaceId: 'ws_1', input: { name: 'Renamed Workspace' } })"
                }
              }
            },
            { sessionId, agentAuth: true }
          )
        )
      )

      const executionId = yield* executionIdFromMcpResponse(paused)

      const listed = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/mcp/approvals?workspaceId=ws_1', {
            headers: { 'x-user-id': 'user_1' }
          })
        )
      )

      expect(listed.status).toBe(404)

      const unauthorizedList = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/mcp/approvals?workspaceId=ws_1', {
            headers: { 'x-user-id': 'user_2' }
          })
        )
      )

      expect(unauthorizedList.status).toBe(404)

      const unauthorizedDecision = yield* Effect.promise(() =>
        app.handle(
          new Request(`http://localhost/v1/mcp/approvals/${executionId}/approve`, {
            method: 'POST',
            headers: { 'x-user-id': 'user_2' }
          })
        )
      )

      expect(unauthorizedDecision.status).toBe(403)
      expect(calls).toEqual([])

      const approved = yield* Effect.promise(() =>
        app.handle(
          new Request(`http://localhost/v1/mcp/approvals/${executionId}/approve`, {
            method: 'POST',
            headers: { 'x-user-id': 'user_1' }
          })
        )
      )

      expect(approved.status).toBe(200)
      yield* Effect.promise(() => expect(approved.json()).resolves.toMatchObject({ status: 'completed', executionId }))
      expect(calls).toMatchObject([{ actorType: 'delegated_agent', delegatedByUserId: 'user_1' }])
    })
  )

  it.effect(
    'shares approval discovery and decisions across independent API handlers',
    () =>
      Effect.gen(function* () {
        const approvalService = createApprovalService()
        const calls: ActorContext[] = []

        const appA = yield* createTestApp(
          baseContext({
            approvalService,
            dispatch: actor =>
              Effect.sync(() => {
                calls.push(actor)

                // SAFETY: test double; only the members this test exercises are provided.
                return { id: 'ws_1', name: 'Renamed Workspace' } as never
              })
          }),
          { agentMode: 'delegated', delegatedByUserId: 'user_1' }
        )

        const appB = yield* createTestApp(
          baseContext({
            approvalService,
            dispatch: () => Effect.fail(new TestFailure({ message: 'replica B must not dispatch' }))
          })
        )

        const sessionId = yield* initializeHostedSession(appA, { agentAuth: true })

        const paused = yield* Effect.promise(() =>
          appA.handle(
            mcpRequest(
              {
                jsonrpc: '2.0',
                id: 2,
                method: 'tools/call',
                params: {
                  name: 'execute',
                  arguments: {
                    code: "async ({ kitman }) => await kitman.workspaces.update({ workspaceId: 'ws_1', input: { name: 'Renamed Workspace' } })"
                  }
                }
              },
              { sessionId, agentAuth: true }
            )
          )
        )

        const executionId = yield* executionIdFromMcpResponse(paused)

        const listedByReplicaB = yield* Effect.promise(() =>
          appB.handle(
            new Request('http://localhost/v1/mcp/approvals?workspaceId=ws_1', {
              headers: { 'x-user-id': 'user_1' }
            })
          )
        )

        expect(listedByReplicaB.status).toBe(404)

        const decidedByReplicaB = yield* Effect.promise(() =>
          appB.handle(
            new Request(`http://localhost/v1/mcp/approvals/${executionId}/approve`, {
              method: 'POST',
              headers: { 'x-user-id': 'user_1' }
            })
          )
        )

        yield* Effect.promise(() =>
          expect(decidedByReplicaB.json()).resolves.toMatchObject({
            status: 'decision_recorded',
            executionId,
            action: 'accept'
          })
        )
        expect(calls).toEqual([])

        const resumedOnOwningHandler = yield* Effect.promise(() =>
          appA.handle(
            mcpRequest(
              {
                jsonrpc: '2.0',
                id: 3,
                method: 'tools/call',
                params: { name: 'resume', arguments: { executionId } }
              },
              { sessionId, agentAuth: true }
            )
          )
        )

        expect(codeModeResult((yield* readJson(resumedOnOwningHandler)).result)).toMatchObject({
          status: 'completed'
        })
        expect(calls).toMatchObject([{ actorType: 'delegated_agent', delegatedByUserId: 'user_1' }])

        const afterSettlement = yield* Effect.promise(() =>
          appB.handle(
            new Request('http://localhost/v1/mcp/approvals?workspaceId=ws_1', {
              headers: { 'x-user-id': 'user_1' }
            })
          )
        )

        expect(afterSettlement.status).toBe(404)
      }),
    15_000
  )

  it.effect('keeps approval discovery and the human decision durable across an API restart', () =>
    Effect.gen(function* () {
      const approvalService = createApprovalService()
      const calls: string[] = []

      const originalApp = yield* createTestApp(
        baseContext({
          approvalService,
          dispatch: () =>
            Effect.sync(() => {
              calls.push('dispatch')

              // SAFETY: test double; only the members this test exercises are provided.
              return { id: 'ws_1', name: 'Renamed Workspace' } as never
            })
        }),
        { agentMode: 'delegated', delegatedByUserId: 'user_1' }
      )

      const sessionId = yield* initializeHostedSession(originalApp, { agentAuth: true })

      const paused = yield* Effect.promise(() =>
        originalApp.handle(
          mcpRequest(
            {
              jsonrpc: '2.0',
              id: 2,
              method: 'tools/call',
              params: {
                name: 'execute',
                arguments: {
                  code: "async ({ kitman }) => await kitman.workspaces.update({ workspaceId: 'ws_1', input: { name: 'Renamed Workspace' } })"
                }
              }
            },
            { sessionId, agentAuth: true }
          )
        )
      )

      const executionId = yield* executionIdFromMcpResponse(paused)

      const restartedApp = yield* createTestApp(
        baseContext({
          approvalService,
          dispatch: () => Effect.fail(new TestFailure({ message: 'a restarted handler must not dispatch' }))
        }),
        { agentMode: 'delegated', delegatedByUserId: 'user_1' }
      )

      const visibleAfterRestart = yield* Effect.promise(() =>
        restartedApp.handle(
          new Request('http://localhost/v1/mcp/approvals?workspaceId=ws_1', {
            headers: { 'x-user-id': 'user_1' }
          })
        )
      )

      expect(visibleAfterRestart.status).toBe(404)

      const decidedAfterRestart = yield* Effect.promise(() =>
        restartedApp.handle(
          new Request(`http://localhost/v1/mcp/approvals/${executionId}/approve`, {
            method: 'POST',
            headers: { 'x-user-id': 'user_1' }
          })
        )
      )

      yield* Effect.promise(() =>
        expect(decidedAfterRestart.json()).resolves.toMatchObject({
          status: 'decision_recorded',
          executionId,
          action: 'accept'
        })
      )
      expect(calls).toEqual([])

      const oldSessionOnRestartedHandler = yield* Effect.promise(() =>
        restartedApp.handle(
          mcpRequest(
            {
              jsonrpc: '2.0',
              id: 3,
              method: 'tools/call',
              params: { name: 'resume', arguments: { executionId } }
            },
            { sessionId, agentAuth: true }
          )
        )
      )

      expect(oldSessionOnRestartedHandler.status).toBe(404)
    })
  )
  it.effect('refuses an approval decision from the delegated tool that paused it and from an autonomous agent', () =>
    Effect.gen(function* () {
      const stub = createApprovalService()
      const live = liveDecide()
      const calls: string[] = []

      const context = baseContext({
        approvalService: { ...stub, decide: live.decide },
        dispatch: () =>
          Effect.sync(() => {
            calls.push('dispatch')

            // SAFETY: test double; only the members this test exercises are provided.
            return { id: 'ws_1', name: 'Renamed Workspace' } as never
          })
      })

      const tool = yield* createTestApp(context, { agentMode: 'delegated', delegatedByUserId: 'user_1' })
      const autonomous = yield* createTestApp(context)
      const sessionId = yield* initializeHostedSession(tool, { agentAuth: true })

      const executionId = yield* executionIdFromMcpResponse(
        yield* Effect.promise(() => tool.handle(mcpRequest(renameWorkspaceCall(2), { sessionId, agentAuth: true })))
      )

      for (const app of [tool, autonomous]) {
        for (const decision of ['approve', 'reject']) {
          const response = yield* Effect.promise(() =>
            app.handle(
              new Request(`http://localhost/v1/mcp/approvals/${executionId}/${decision}`, {
                method: 'POST',
                headers: { authorization: 'Bearer agent-token' }
              })
            )
          )

          expect(response.status).toBe(403)
          yield* Effect.promise(() => expect(response.text()).resolves.toContain('A person decides this approval'))
        }
      }

      expect(live.databaseAccess).toEqual([])
      expect(
        yield* stub.resolveDecision(
          { actorType: 'human', actorId: 'user_1', userId: 'user_1', credentialType: 'human_session' },
          executionId
        )
      ).toBeUndefined()

      const resumed = yield* Effect.promise(() =>
        tool.handle(
          mcpRequest(
            { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'resume', arguments: { executionId } } },
            { sessionId, agentAuth: true }
          )
        )
      )

      expect(yield* readJson(resumed)).toMatchObject({
        result: { isError: true, content: [{ text: 'action must be accept, reject, or cancel.' }] }
      })
      expect(calls).toEqual([])
    })
  )

  it.effect('lets a person decide with a session or an OAuth token', () =>
    Effect.gen(function* () {
      for (const credentialType of ['human_session', 'human_oauth'] as const) {
        const live = liveDecide()

        const exit = yield* Effect.exit(
          live.decide(
            { actorType: 'human', actorId: 'user_1', userId: 'user_1', credentialType },
            'execution-1',
            'accept'
          )
        )

        expect(Exit.isFailure(exit) && Exit.hasDies(exit)).toBe(true)
        expect(live.databaseAccess).not.toEqual([])
      }
    })
  )
})

function initializeHostedSession(
  app: { handle: (request: Request) => Promise<Response> },
  options: { readonly agentAuth?: boolean } = {}
) {
  return Effect.gen(function* () {
    const response = yield* Effect.promise(() =>
      app.handle(
        mcpRequest(
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-06-18',
              capabilities: {},
              clientInfo: { name: 'vitest', version: '1.0.0' }
            }
          },
          options
        )
      )
    )

    const sessionId = response.headers.get('mcp-session-id')

    if (sessionId === null)
      return yield* new TestFailure({ message: 'Hosted MCP initialization did not return a session id' })

    return sessionId
  })
}
