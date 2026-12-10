import type { Transport } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import type * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Data from 'effect/Data'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Result from 'effect/Result'
import type { AgentAuthClientError } from './agent-auth-client'
import type { LoadedMcpConfig } from './config'
import { McpLiveBridgeError, startMcpLiveBridge, type McpLiveBridgeHandle } from './live-bridge'
import { createConverseMcpServer, createKitmanMcpServer, createStepMcpServer } from './server'
import type { ConverseToolsInput } from './converse-tools'
import { warmCodeModeGuest } from './code-mode-executor'
import type { StepToolsInput } from './step-tools'

export type McpStartupConfig = {
  readonly apiUrl: string
  readonly credentialName: string
  readonly workspaceId?: string
  readonly teamId?: string
}

export { loadMcpConfig, McpConfigError, type LoadedMcpConfig, type McpAgentCredential } from './config'

export {
  createAgentAuthBearerToken,
  executeAgentCapability,
  AgentAuthClientError,
  type AgentAuthClientCredential
} from './agent-auth-client'

export { createAgentAuthSignedFetch } from './sdk-auth-fetch'

export type { StepToolsInput } from './step-tools'

export type { ConverseToolsInput } from './converse-tools'

export { createSdkOperationDispatcher } from './sdk-operation-dispatcher'

export { formatMcpToolError, formatMcpToolSuccess, McpToolInputError } from './result'

export {
  createKitmanMcpHttpHandler,
  McpSseKeepAliveMillis,
  whenResponseEnds,
  type CreateKitmanMcpHttpHandlerOptions,
  type KitmanMcpHttpHandler
} from './http'

export { RunWaitMaxSeconds, type RunWaitRequest, type RunWaiter } from './run-wait-tool'

export {
  createCodeModeExecutionStore,
  DefaultCodeModePauseTtlMs,
  MaximumCodeModePauseTtlMs,
  DefaultCodeModeSettledReplayTtlMs,
  MaximumCodeModeSettledReplayTtlMs,
  type CodeModeExecutionAction,
  type CodeModeMcpExecutionStore,
  type CodeModeExecutionInteraction,
  type CodeModeExecutionInspection,
  type CodeModeExecutionOwner,
  type CodeModeExecutionPause,
  type CodeModeExecutionResumeResult,
  type CodeModeExecutionStore,
  type CreateCodeModeExecutionStoreOptions
} from './code-mode-lifecycle'

export {
  type CodeModeExecutionPauseHookInput,
  type CodeModeExecutionDecisionInput,
  type CodeModeExecutionSettledHookInput,
  type RegisterCodeModeToolsOptions
} from './code-mode'

export {
  McpLiveBridgeError,
  startMcpLiveBridge,
  liveWebSocketUrl,
  type McpLiveBridgeHandle,
  type McpLiveClient
} from './live-bridge'

export { McpPlatformLive, runMcpEffect, type McpPlatform } from './platform'

export { checkCodeMode, CodeModeExecutionError, disposeCodeModeGuests } from './code-mode-executor'

export type { CodeModeCapabilityExecutor, CodeModeOperationError } from './code-mode-host'

export {
  CodeModeOperationDescriptors,
  createAgentAuthCapabilityExecutor,
  createStepMcpServer,
  createConverseMcpServer,
  createKitmanMcpServer,
  type CreateKitmanMcpServerOptions,
  type RegisterKitmanToolsOptions,
  type ToolRegistrar
} from './server'

export const mcpPackageName = '@kitman/mcp'

export class McpServerStartError extends Data.TaggedError('McpServerStartError')<{ readonly message: string }> {}

export type McpServerLike = {
  readonly connect: (transport: Transport) => Effect.Effect<void, McpServerStartError>
  readonly close: Effect.Effect<void>
}

function mcpServerAdapter(server: ReturnType<typeof createKitmanMcpServer>): McpServerLike {
  return {
    connect: transport =>
      Effect.tryPromise({
        try: () => server.connect(transport),
        catch: error =>
          new McpServerStartError({
            message: error instanceof Error ? error.message : 'MCP transport failed to connect'
          })
      }),
    close: Effect.promise(() => server.close()).pipe(Effect.ignore)
  }
}

type SignalTarget = {
  readonly on: (event: 'SIGINT', handler: () => Promise<void>) => void
  readonly off: (event: 'SIGINT', handler: () => Promise<void>) => void
}

type DiagnosticStream = {
  readonly write: (chunk: string) => void
}

export type StartMcpServerOptions = {
  readonly exit?: (code: number) => void
  readonly liveRequired?: boolean
  readonly liveStartupTimeoutMs?: number
  readonly startLiveBridge?:
    | false
    | ((
        config: LoadedMcpConfig
      ) => Effect.Effect<McpLiveBridgeHandle, McpLiveBridgeError | AgentAuthClientError, SecureRandom.SecureRandom>)
  readonly server?: McpServerLike
  readonly signals?: SignalTarget
  readonly stderr?: DiagnosticStream
  readonly transport?: Transport
}

export type StartMcpServerHandle = {
  readonly close: Effect.Effect<void>
}

/** Serves an agent launched by a Runner its StepAttempt tools, which reach Kitman only with its step credential. */
export const startStepMcpServer = Effect.fn('startStepMcpServer')(function* (input: StepToolsInput) {
  const server = createStepMcpServer(input)

  yield* Effect.promise(() => server.connect(new StdioServerTransport()))
  process.stderr.write('Kitman MCP server running on stdio.\n')
})

/** Serves a converse session Code Mode and `submit_output`, which reach Kitman only with its converse credential. */
export const startConverseMcpServer = Effect.fn('startConverseMcpServer')(function* (input: ConverseToolsInput) {
  yield* warmCodeModeGuest
  const server = createConverseMcpServer(input)

  yield* Effect.promise(() => server.connect(new StdioServerTransport()))
  process.stderr.write('Kitman MCP server running on stdio.\n')
})

export const startMcpServer = Effect.fn('startMcpServer')(function* (
  config: LoadedMcpConfig,
  options: StartMcpServerOptions = {}
) {
  let liveBridge: McpLiveBridgeHandle | undefined
  // Teams reached while the live bridge is still starting; it subscribes them once up.
  let teamsBeforeLive: Set<string> | undefined = new Set()

  // The real server's first Code Mode execution finds its guest booted.
  if (options.server === undefined) yield* warmCodeModeGuest

  const server =
    options.server ??
    mcpServerAdapter(
      createKitmanMcpServer({
        config,
        onTeamAccess: teamId =>
          Effect.suspend(() => {
            teamsBeforeLive?.add(teamId)

            return liveBridge?.subscribeTeam(teamId).pipe(Effect.ignore) ?? Effect.void
          })
      })
    )

  const transport = options.transport ?? new StdioServerTransport()
  const signals = options.signals ?? process
  const stderr = options.stderr ?? process.stderr
  const exit = options.exit ?? ((code: number) => process.exit(code))
  let closed = false

  const closeLiveBridge = Effect.suspend(() => liveBridge?.close ?? Effect.void)

  const close = Effect.suspend(() => {
    if (closed) return Effect.void

    closed = true
    signals.off('SIGINT', onSigint)

    return Effect.all([server.close, closeLiveBridge], { concurrency: 'unbounded', discard: true })
  })

  const run = Effect.runPromiseWith(yield* Effect.context<never>())

  const onSigint = () => run(close).then(() => exit(0))

  signals.on('SIGINT', onSigint)
  // The client closing its end ends the session; a live bridge left open would keep the process alive.
  const onTransportClose = transport.onclose
  transport.onclose = () => {
    onTransportClose?.()
    void run(close)
  }

  const startLive = Effect.gen(function* () {
    const bridge = yield* maybeStartLiveBridge(config, options, stderr)
    const reached = teamsBeforeLive ?? new Set<string>()
    teamsBeforeLive = undefined

    if (bridge === undefined) return

    // The client may have gone while it started; its close found no bridge to close.
    if (closed) return yield* bridge.close
    liveBridge = bridge
    yield* Effect.forEach(reached, teamId => bridge.subscribeTeam(teamId).pipe(Effect.ignore), {
      discard: true
    })
  })

  // An optional bridge starts once the client is served, so initialize never waits on it; a required one first.
  yield* Effect.gen(function* () {
    if (options.liveRequired === true) yield* startLive
    yield* server.connect(transport)
    stderr.write('Kitman MCP server running on stdio.\n')

    if (options.liveRequired !== true) yield* startLive
  }).pipe(
    Effect.onError(() => Effect.sync(() => signals.off('SIGINT', onSigint)).pipe(Effect.andThen(closeLiveBridge)))
  )

  return { close } satisfies StartMcpServerHandle
})

const maybeStartLiveBridge = Effect.fnUntraced(function* (
  config: LoadedMcpConfig,
  options: StartMcpServerOptions,
  stderr: DiagnosticStream
) {
  if (options.startLiveBridge === false) return undefined

  const start = options.startLiveBridge ?? ((input: LoadedMcpConfig) => startMcpLiveBridge(input))
  const timeoutMs = options.liveStartupTimeoutMs ?? 2_000

  const started =
    options.liveRequired === true || !Number.isFinite(timeoutMs) || timeoutMs <= 0
      ? start(config)
      : start(config).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(timeoutMs),
            orElse: () =>
              Effect.fail(new McpLiveBridgeError({ message: `Live bridge startup timed out after ${timeoutMs}ms.` }))
          })
        )

  const bridge = yield* Effect.result(started)

  if (Result.isSuccess(bridge)) {
    stderr.write('Kitman MCP live bridge connected.\n')

    return bridge.success
  }

  if (options.liveRequired === true) return yield* bridge.failure

  stderr.write(`Kitman MCP live bridge unavailable; continuing without live updates: ${bridge.failure.message}\n`)

  return undefined
})

export function createMcpStartupConfig(input: McpStartupConfig): McpStartupConfig {
  return {
    apiUrl: input.apiUrl.replace(/\/+$/g, ''),
    credentialName: input.credentialName,
    ...(input.workspaceId === undefined ? undefined : { workspaceId: input.workspaceId }),
    ...(input.teamId === undefined ? undefined : { teamId: input.teamId })
  }
}
