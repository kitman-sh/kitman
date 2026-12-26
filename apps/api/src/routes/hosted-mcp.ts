import * as Schema from 'effect/Schema'
import { standard } from '@kitman/core/schema'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  createCodeModeExecutionStore,
  createKitmanMcpServer,
  type CodeModeCapabilityExecutor,
  type CodeModeExecutionPauseHookInput,
  type CodeModeExecutionDecisionInput,
  type CodeModeExecutionSettledHookInput,
  type CodeModeMcpExecutionStore,
  McpPlatformLive,
  McpSseKeepAliveMillis,
  type RunWaiter,
  whenResponseEnds
} from '@kitman/mcp'
import { RunOperations } from '@kitman/application'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server'
import type * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Arr from 'effect/Array'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import { canonicalActorIdentity, type ActorContext } from '../auth/actor-context'
import { BadRequestError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { AgentToolService } from '../services/agent-tool.service'
import { RunService } from '../services/run.service'
import type { WorkspaceAccessService } from '../services/workspace-access.service'
import { requireRunAccess } from './loops'
import {
  hostedMcpApprovalWorkspaceId,
  HostedMcpApprovalService,
  type HostedMcpApprovalDecision
} from '../services/hosted-mcp-approval.service'

type HostedMcpRequirements =
  | AgentToolService
  | HostedMcpApprovalService
  | RunService
  | RunOperations
  | WorkspaceAccessService

type HostedMcpServices = Context.Context<HostedMcpRequirements>

type HostedMcpRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<HostedMcpRequirements>
}

const parseHostedMcpRouteContext = createAuthenticatedRouteContextParser<HostedMcpRouteContext>()

type HostedMcpEntry = {
  lastUsedAt: number
  inFlight: number
  readonly close: () => Promise<void>
}

type HostedMcpSession = HostedMcpEntry & {
  readonly actorKey: string
  /** Who holds it, whichever Workspace it is for. */
  readonly holder: string
  readonly transport: WebStandardStreamableHTTPServerTransport
}

type HostedMcpRouteOptions = {
  readonly now?: () => number
}

const HOSTED_MCP_MAX_ENTRIES = 256

const HOSTED_MCP_IDLE_AGE_MS = 60 * 60 * 1000

const HOSTED_MCP_CAPACITY_ERROR_CODE = -32002

const HOSTED_MCP_CAPACITY_ERROR_MESSAGE = 'Hosted MCP capacity reached'

export function createHostedMcpRoutes(options: HostedMcpRouteOptions = {}) {
  const now = options.now ?? Date.now
  const sessions = new Map<string, HostedMcpSession>()
  let pendingSessionCreations = 0
  const executionStore: CodeModeMcpExecutionStore = createCodeModeExecutionStore()

  return new Elysia({ tags: ['MCP'] })
    .post(
      '/mcp/approvals/:executionId/approve',
      ({ params, set, ...context }) => {
        const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
        const { actor, run } = parseHostedMcpRouteContext(actorCandidate, runCandidate)

        return run(
          decideHostedMcpApproval(executionStore, actor, params.executionId, 'accept').pipe(
            Effect.map(outcome => hostedMcpApprovalDecision(outcome, set))
          )
        )
      },
      { params: standard(Schema.Struct({ executionId: Schema.String.check(Schema.isMinLength(1)) })) }
    )
    .post(
      '/mcp/approvals/:executionId/reject',
      ({ params, set, ...context }) => {
        const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
        const { actor, run } = parseHostedMcpRouteContext(actorCandidate, runCandidate)

        return run(
          decideHostedMcpApproval(executionStore, actor, params.executionId, 'reject').pipe(
            Effect.map(outcome => hostedMcpApprovalDecision(outcome, set))
          )
        )
      },
      { params: standard(Schema.Struct({ executionId: Schema.String.check(Schema.isMinLength(1)) })) }
    )
    .all(
      '/mcp',
      ({ request, ...context }) => {
        const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
        const { actor, run } = parseHostedMcpRouteContext(actorCandidate, runCandidate)

        if (actor.credentialType === 'agent_auth' && actor.actorType !== 'delegated_agent')
          return mcpJsonError(
            403,
            -32000,
            'Hosted MCP requires a delegated human or human-authenticated Kitman session'
          )
        const sessionId = request.headers.get('mcp-session-id') ?? undefined

        if (sessionId !== undefined) {
          cleanupIdleEntries(sessions, now())

          return run(handleSessionRequest(sessions, sessionId, actor, request, now))
        }

        return run(
          Effect.gen(function* () {
            const services = yield* Effect.context<HostedMcpRequirements>()

            if (yield* isInitializationRequest(request)) {
              cleanupIdleEntries(sessions, now())

              if (sessions.size + pendingSessionCreations >= HOSTED_MCP_MAX_ENTRIES && !makeRoom(sessions, actor))
                return mcpCapacityError()

              pendingSessionCreations += 1

              return yield* createSessionRequest(sessions, actor, services, request, executionStore, now).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    pendingSessionCreations -= 1
                  })
                )
              )
            }

            // Stateless transports serve one request each; paused executions live in the shared execution store.
            const handler = yield* createNonSessionHandler(actor, services, executionStore)

            return yield* Effect.promise(() => handler.transport.handleRequest(request)).pipe(
              Effect.map(response => whenResponseEnds(response, handler.closeAfterResponse)),
              Effect.onError(() => handler.close)
            )
          })
        )
      },
      // The MCP transport reads the body itself; Elysia parsing it first would leave the request empty for it.
      { parse: 'none' }
    )
}

function cleanupIdleEntries<T extends HostedMcpEntry>(entries: Map<string, T>, currentTime: number) {
  for (const [key, entry] of entries) {
    if (entry.inFlight !== 0 || currentTime - entry.lastUsedAt < HOSTED_MCP_IDLE_AGE_MS) continue

    entries.delete(key)
    void entry.close().catch(() => {})
  }
}

const sessionHolder = (actor: ActorContext) => `${actor.actorType}:${actor.actorId}`

/**
 * Ends one session of whoever holds the most, so that no one keeps the others out: one not in use before one in use, then
 * the longest unused. Nobody's session ends for someone who holds as many.
 */
function makeRoom(sessions: Map<string, HostedMcpSession>, actor: ActorContext) {
  const held = Arr.groupBy(sessions, ([, session]) => session.holder)
  const own = held[sessionHolder(actor)]?.length ?? 0

  const most = Object.values(held).reduce<readonly [string, HostedMcpSession][]>(
    (left, right) => (right.length > left.length ? right : left),
    []
  )

  if (most.length <= own + 1) return false

  const [ended] = most.toSorted(
    ([, left], [, right]) => Math.sign(left.inFlight) - Math.sign(right.inFlight) || left.lastUsedAt - right.lastUsedAt
  )

  if (ended === undefined) return false

  const [id, session] = ended
  sessions.delete(id)
  void session.close().catch(() => {})

  return true
}

function mcpCapacityError() {
  return mcpJsonError(429, HOSTED_MCP_CAPACITY_ERROR_CODE, HOSTED_MCP_CAPACITY_ERROR_MESSAGE)
}

/** Closes the MCP server and transport once; later calls share the first close. */
function closeOnce(closeAll: () => Promise<readonly void[]>) {
  let closing: Promise<void> | undefined

  return () => {
    closing ??= closeAll().then(() => undefined)

    return closing
  }
}

function createNonSessionHandler(
  actor: ActorContext,
  services: HostedMcpServices,
  executionStore: CodeModeMcpExecutionStore
) {
  const server = createKitmanMcpServer({
    executeCapability: executeCapability(actor, services),
    waitRun: waitRun(actor, services),
    executionStore,
    executionOwner: mcpExecutionOwner(actor, actorSessionKey(actor)),
    ...hostedMcpLifecycleHooks(actor, services)
  })

  // SSE responses carry a tool's progress notifications to the client mid-call.
  const transport = new WebStandardStreamableHTTPServerTransport({ keepAliveMs: McpSseKeepAliveMillis })
  const closeServer = closeOnce(() => Promise.all([server.close(), transport.close()]))
  const close = Effect.ignore(Effect.tryPromise(closeServer))

  return Effect.promise(() => server.connect(transport)).pipe(
    Effect.onError(() => close),
    Effect.as({ transport, close, closeAfterResponse: () => closeServer().catch(() => undefined) })
  )
}

function executeCapability(actor: ActorContext, services: HostedMcpServices): CodeModeCapabilityExecutor {
  return (capability, args) =>
    Effect.gen(function* () {
      const service = yield* AgentToolService
      const output = yield* service.dispatch(actor, capability, args)

      return yield* Effect.try(() => RuntimeType.toJsonValue(output))
    }).pipe(Effect.provide(services))
}

function waitRun(actor: ActorContext, services: HostedMcpServices): RunWaiter {
  return request =>
    Effect.gen(function* () {
      yield* requireRunAccess(actor, yield* (yield* RunService).get(request.runId))

      const waited = yield* (yield* RunOperations).wait({
        runId: request.runId,
        until: request.until,
        timeoutMillis: request.timeoutSeconds * 1_000
      })

      return yield* Effect.try(() => RuntimeType.toJsonValue(waited))
    }).pipe(Effect.provide(services))
}

function createSessionRequest(
  sessions: Map<string, HostedMcpSession>,
  actor: ActorContext,
  services: HostedMcpServices,
  request: Request,
  executionStore: CodeModeMcpExecutionStore,
  now: () => number
) {
  return Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom.pipe(Effect.provide(McpPlatformLive))
    const generatedSessionId = yield* random.uuidV4()
    let sessionId: string | undefined
    let sessionEntry: HostedMcpSession | undefined

    const server = createKitmanMcpServer({
      executeCapability: executeCapability(actor, services),
      waitRun: waitRun(actor, services),
      executionStore,
      executionOwner: () => mcpExecutionOwner(actor, sessionId ?? actorSessionKey(actor)),
      ...hostedMcpLifecycleHooks(actor, services)
    })

    const close = closeOnce(() => {
      if (sessionId !== undefined) sessions.delete(sessionId)

      return Promise.all([server.close(), transport.close()])
    })

    const transport = new WebStandardStreamableHTTPServerTransport({
      keepAliveMs: McpSseKeepAliveMillis,
      sessionIdGenerator: () => generatedSessionId,
      onsessioninitialized: id => {
        sessionId = id
        sessionEntry = {
          actorKey: actorSessionKey(actor),
          holder: sessionHolder(actor),
          transport,
          lastUsedAt: now(),
          inFlight: 1,
          close
        }
        sessions.set(id, sessionEntry)
      },
      onsessionclosed: id => sessions.get(id)?.close()
    })

    return yield* Effect.promise(() => server.connect(transport)).pipe(
      Effect.andThen(Effect.promise(() => transport.handleRequest(request))),
      Effect.tap(response => (sessionId === undefined && !response.ok ? Effect.promise(close) : Effect.void)),
      Effect.onError(() => Effect.ignore(Effect.tryPromise(close))),
      Effect.ensuring(
        Effect.sync(() => {
          if (sessionEntry === undefined) return

          sessionEntry.inFlight -= 1
          sessionEntry.lastUsedAt = now()
        })
      )
    )
  })
}

function handleSessionRequest(
  sessions: Map<string, HostedMcpSession>,
  sessionId: string,
  actor: ActorContext,
  request: Request,
  now: () => number
) {
  const session = sessions.get(sessionId)

  if (session === undefined) return Effect.succeed(mcpJsonError(404, -32001, 'Session not found'))

  if (session.actorKey !== actorSessionKey(actor))
    return Effect.succeed(mcpJsonError(403, -32000, 'MCP session is not owned by the authenticated actor'))

  const release = () => {
    session.inFlight -= 1
    session.lastUsedAt = now()
  }

  // A streamed response stays in flight until its body ends, so idle cleanup cannot close a long tool call.
  return Effect.sync(() => {
    session.lastUsedAt = now()
    session.inFlight += 1
  }).pipe(
    Effect.andThen(Effect.promise(() => session.transport.handleRequest(request))),
    Effect.map(response => whenResponseEnds(response, () => Promise.resolve(release()))),
    Effect.onError(() => Effect.sync(release))
  )
}

function isInitializationRequest(request: Request) {
  if (request.method !== 'POST') return Effect.succeed(false)

  return Effect.tryPromise(() => request.clone().json()).pipe(
    Effect.map(hasInitializeMessage),
    Effect.orElseSucceed(() => false)
  )
}

function hasInitializeMessage<ValueType>(value: ValueType): boolean {
  if (Array.isArray(value)) return value.some(hasInitializeMessage)

  if (!RuntimeType.isObject(value) || value === null) return false

  return Object.getOwnPropertyDescriptor(value, 'method')?.value === 'initialize'
}

function actorSessionKey(actor: ActorContext) {
  return [actor.actorType, actor.actorId, actor.workspaceId ?? '', actor.activeWorkspaceId ?? ''].join(':')
}

function mcpExecutionOwner(actor: ActorContext, sessionId: string) {
  return {
    sessionId,
    actorDigest: actorSessionKey(actor),
    approvalActorDigest: canonicalActorIdentity(actor),
    ...(actor.actorType === 'delegated_agent' ? { delegatedToolIdentity: actor.toolName } : undefined)
  }
}

function hostedMcpLifecycleHooks(actor: ActorContext, services: HostedMcpServices) {
  return {
    onExecutionPaused: (input: CodeModeExecutionPauseHookInput) =>
      Effect.gen(function* () {
        const workspaceId = hostedMcpApprovalWorkspaceId(actor, input.pause.interaction)

        if (workspaceId === undefined)
          return yield* new BadRequestError('Hosted MCP approvals require a Workspace context')

        const service = yield* HostedMcpApprovalService

        yield* service.create({
          actor,
          executionId: input.pause.executionId,
          workspaceId,
          ownerDigest: input.owner.actorDigest,
          interaction: input.pause.interaction,
          createdAt: input.pause.createdAt,
          expiresAt: input.pause.expiresAt
        })
      }).pipe(Effect.provide(services)),
    resolveExecutionDecision: (input: CodeModeExecutionDecisionInput) =>
      HostedMcpApprovalService.pipe(
        Effect.flatMap(service => service.resolveDecision(actor, input.executionId)),
        Effect.provide(services)
      ),
    onExecutionSettled: (input: CodeModeExecutionSettledHookInput) =>
      HostedMcpApprovalService.pipe(
        Effect.flatMap(service => service.settle(input.executionId)),
        Effect.provide(services)
      )
  }
}

function decideHostedMcpApproval(
  executionStore: CodeModeMcpExecutionStore,
  actor: ActorContext,
  executionId: string,
  action: 'accept' | 'reject'
) {
  return Effect.gen(function* () {
    const service = yield* HostedMcpApprovalService
    const recorded = yield* service.decide(actor, executionId, action)

    if (recorded.status !== 'decision_recorded') return recorded

    const local = yield* executionStore
      .resumeForActor({ actorDigest: recorded.approvalActorKey, executionId, action })
      .pipe(Effect.provide(McpPlatformLive))

    if (local.status !== 'settled') return recorded

    yield* service.settle(executionId)

    return local
  })
}

function hostedMcpApprovalDecision(
  outcome: HostedMcpApprovalDecision | Effect.Success<ReturnType<CodeModeMcpExecutionStore['resumeForActor']>>,
  set: { status?: number | string }
) {
  if (
    outcome.status === 'execution_not_found' ||
    outcome.status === 'execution_expired' ||
    outcome.status === 'execution_unavailable'
  )
    set.status = 404

  if (outcome.status === 'execution_forbidden') set.status = 403

  if (outcome.status === 'idempotency_conflict') set.status = 409

  if (outcome.status === 'settled') {
    return {
      status: 'completed' as const,
      executionId: outcome.executionId,
      replayed: outcome.replayed,
      result: outcome.result
    }
  }

  return outcome
}

function mcpJsonError(status: number, code: number, message: string) {
  return Response.json(
    {
      jsonrpc: '2.0',
      error: { code, message },
      id: null
    },
    {
      status,
      headers: { 'content-type': 'application/json' }
    }
  )
}
