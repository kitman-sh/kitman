import { getProcessTelemetry, layerProcessTelemetryExport } from '@kitman/core'
import { kitmanConfig } from '@kitman/core/config-provider'
import { BranchSyncs, type KitmanDb, ReleaseRecords, RunDiffStats, type ScheduleHost } from '@kitman/application'
import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Cause from 'effect/Cause'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import { FetchHttpClient, HttpClient } from 'effect/http'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import type * as LogLevel from 'effect/LogLevel'
import * as Option from 'effect/Option'
import * as References from 'effect/References'
import * as Schedule from 'effect/Schedule'
import { BetterAuthService } from './auth/auth'
import { createApp, maxRequestBodySize } from './app'
// After ./app: imported first, the compiled binary evaluates zod out of order and fails to start.
import { checkCodeMode } from '@kitman/mcp'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import { CurrentWork, namingWork, watchMainThread } from './main-thread-watch'
import { drainServer } from './server-drain'
import { AssetStorageService } from './services/asset-storage.service'
import type { RunnerService } from './services/runner.service'
import type { DelegatedToolCredentialService } from './services/delegated-tool-credential.service'
import type { AgentToolService } from './services/agent-tool.service'
import type { ApprovalQueueService } from './services/approval-queue.service'
import type { ContextPackService } from './services/context-pack.service'
import { ChangeRequestService } from './services/change-request.service'
import { ForgeTokens } from './services/forge-tokens.service'
import { RepoBindingService } from './services/repo-binding.service'
import { RepoTokens } from './services/repo-tokens.service'
import type { CredentialEncryptionService } from './services/credential-encryption.service'
import type { DataLifecycleService } from './services/data-lifecycle.service'
import type { LiveEventService } from './services/live-event.service'
import type { MemoryService } from './services/memory.service'
import type { HostedMcpApprovalService } from './services/hosted-mcp-approval.service'
import type { TeamService } from './services/team-context.service'
import type { SessionService } from './services/session.service'
import type { TaskAssetService } from './services/task-asset.service'
import type { TaskDependencyService } from './services/task-dependency.service'
import type { TaskExecutionRecordService } from './services/task-execution-record.service'
import type { TaskLinkService } from './services/task-link.service'
import type { MarketplaceService } from './services/marketplace.service'
import type { TaskThreadService } from './services/task-thread.service'
import type { TaskService } from './services/task.service'
import type { WorkspaceAccessService } from './services/workspace-access.service'
import type { WorkspaceService } from './services/workspace.service'
import type { RunService } from './services/run.service'
import type { DeliveryOperationService } from './services/delivery-operation.service'

type ApiRuntimeServices =
  | AppConfig
  | AssetStorageService
  | BetterAuthService
  | RunnerService
  | DelegatedToolCredentialService
  | AgentToolService
  | ApprovalQueueService
  | ChangeRequestService
  | ContextPackService
  | CredentialEncryptionService
  | DataLifecycleService
  | LiveEventService
  | MemoryService
  | HostedMcpApprovalService
  | TeamService
  | SessionService
  | TaskAssetService
  | TaskDependencyService
  | TaskExecutionRecordService
  | TaskLinkService
  | TaskThreadService
  | MarketplaceService
  | TaskService
  | WorkspaceAccessService
  | WorkspaceService
  | RunService
  | DeliveryOperationService
  | ScheduleHost
  | BranchSyncs
  | RunDiffStats
  | ReleaseRecords
  | RepoBindingService
  | ForgeTokens
  | RepoTokens
  | KitmanDb

/** Telemetry is logs-only in development and opt-out there via KITMAN_API_TELEMETRY. */
const apiTelemetryEnabled = Effect.gen(function* () {
  const nodeEnv = yield* Config.String('NODE_ENV').pipe(Config.option)
  const telemetry = yield* Config.Boolean('KITMAN_API_TELEMETRY').pipe(Config.withDefault(true))

  return Option.getOrUndefined(nodeEnv) === 'development' && telemetry
})

function configureApiTelemetry(enabled: boolean) {
  const apiTelemetry = getProcessTelemetry('kitman-api')

  // Production emits no telemetry until a deliberately sampled exporter is configured; trace headers and metrics stay off.
  apiTelemetry.setSpanRecordingEnabled(false)
  apiTelemetry.setMetricsEnabled(false)
  apiTelemetry.setTracePropagationEnabled(false)
  apiTelemetry.setLogRecordingEnabled(enabled)
}

const errorType = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)

  return error instanceof Error ? error.name : 'unknown'
}

/** How long a stopping API waits for its requests in flight, inside Docker's 10 s grace before it kills the process. */
const drainTimeout = '5 seconds'

const serve = Effect.gen(function* () {
  const config = yield* AppConfig
  const { auth } = yield* BetterAuthService
  const context = yield* Effect.context<ApiRuntimeServices>()
  const changeRequests = yield* ChangeRequestService
  const storage = yield* AssetStorageService
  const app = yield* createApp({ context, config, auth })

  yield* watchMainThread()

  // Drained on shutdown, before the layers close the pool the requests in flight use.
  yield* Effect.acquireRelease(
    Effect.sync(
      () => app.listen({ port: config.port, maxRequestBodySize: maxRequestBodySize(storage), idleTimeout: 120 }).server
    ),
    server =>
      server === null
        ? Effect.void
        : Effect.logInfo('api.shutting_down').pipe(
            Effect.andThen(drainServer(server, drainTimeout)),
            Effect.andThen(Effect.logInfo('api.stopped'))
          )
  )
  yield* Effect.logInfo('api.listening').pipe(Effect.annotateLogs({ port: config.port }))

  yield* changeRequests.reconcileDue.pipe(
    Effect.tap(result =>
      result.failed > 0
        ? Effect.logError('change_request.reconciliation_partial_failure').pipe(
            Effect.annotateLogs({ refreshed: result.refreshed, failed: result.failed })
          )
        : Effect.void
    ),
    Effect.catchCause(cause =>
      Effect.logError('change_request.reconciliation_failed').pipe(
        Effect.annotateLogs({ error_type: errorType(cause) })
      )
    ),
    Effect.repeat(Schedule.spaced('60 seconds')),
    Effect.provideService(CurrentWork, 'change request reconciliation'),
    // Scoped: it stops with serve, before the layers close the pool it uses.
    Effect.forkScoped
  )

  // What each Release contains is read from its forge once it is recorded, retried with backoff while the forge refuses.
  yield* (yield* ReleaseRecords).readPending.pipe(
    Effect.catchCause(cause =>
      Effect.logError('release.contents_read_failed').pipe(Effect.annotateLogs({ error_type: errorType(cause) }))
    ),
    Effect.repeat(Schedule.spaced('60 seconds')),
    Effect.provideService(CurrentWork, 'reading what Releases contain'),
    Effect.forkScoped
  )

  yield* (yield* BranchSyncs).syncDue.pipe(
    Effect.catchCause(cause =>
      Effect.logError('branch_sync.sweep_failed').pipe(Effect.annotateLogs({ error_type: errorType(cause) }))
    ),
    Effect.repeat(Schedule.spaced('60 seconds')),
    Effect.provideService(CurrentWork, 'syncing integration branches'),
    Effect.forkScoped
  )

  yield* (yield* RunDiffStats).processPending.pipe(
    Effect.catchCause(cause =>
      Effect.logError('run_diff_stat.sweep_failed').pipe(Effect.annotateLogs({ error_type: errorType(cause) }))
    ),
    Effect.repeat(Schedule.spaced('30 seconds')),
    Effect.provideService(CurrentWork, 'recording Run diff stats'),
    Effect.forkScoped
  )

  // GitLab hooks Kitman made before they sent Release events are given them, retried while a forge refuses.
  yield* (yield* RepoBindingService).subscribeWebhooks.pipe(
    Effect.catchCause(cause =>
      Effect.logError('repo_binding.webhook_subscribe_failed').pipe(
        Effect.annotateLogs({ error_type: errorType(cause) })
      )
    ),
    Effect.repeat(Schedule.spaced('1 hour')),
    Effect.provideService(CurrentWork, 'subscribing GitLab webhooks'),
    Effect.forkScoped
  )

  yield* (yield* ForgeTokens).announceDue.pipe(
    Effect.catchCause(cause =>
      Effect.logError('forge_token.notice_failed').pipe(Effect.annotateLogs({ error_type: errorType(cause) }))
    ),
    Effect.repeat(Schedule.spaced('5 minutes')),
    Effect.provideService(CurrentWork, 'forge token notices'),
    Effect.forkScoped
  )

  yield* (yield* RepoTokens).forgetUnused.pipe(
    Effect.catchCause(cause =>
      Effect.logError('repo_token.forget_failed').pipe(Effect.annotateLogs({ error_type: errorType(cause) }))
    ),
    Effect.repeat(Schedule.spaced('5 minutes')),
    Effect.provideService(CurrentWork, 'forgetting unused repository tokens'),
    Effect.forkScoped
  )

  yield* (yield* ForgeTokens).revokeEnded.pipe(
    Effect.catchCause(cause =>
      Effect.logError('forge_token.sweep_failed').pipe(Effect.annotateLogs({ error_type: errorType(cause) }))
    ),
    Effect.repeat(Schedule.spaced('1 minute')),
    Effect.provideService(CurrentWork, 'revoking ended forge tokens'),
    Effect.forkScoped
  )

  return yield* Effect.never
}).pipe(Effect.scoped)

export function parseLogLevel(raw: string): LogLevel.LogLevel {
  switch (raw.trim().toLowerCase()) {
    case 'all':
      return 'All'
    case 'fatal':
      return 'Fatal'
    case 'error':
      return 'Error'
    case 'warn':
    case 'warning':
      return 'Warn'
    case 'info':
      return 'Info'
    case 'debug':
      return 'Debug'
    case 'trace':
      return 'Trace'
    case 'none':
      return 'None'
    default:
      return 'Info'
  }
}

const configuredLogLevel = Config.String('KITMAN_LOG_LEVEL').pipe(Config.withDefault('Info'), Config.map(parseLogLevel))

/** Production: structured JSON lines at the configured minimum log level (defaults to Info). */
const productionLogger = (level: LogLevel.LogLevel) =>
  Layer.mergeAll(Logger.layer([Logger.consoleJson]), Layer.succeed(References.MinimumLogLevel)(level))

const program = Effect.gen(function* () {
  const telemetryEnabled = yield* apiTelemetryEnabled
  const logLevel = yield* configuredLogLevel
  configureApiTelemetry(telemetryEnabled)

  const loggingLayer = telemetryEnabled
    ? Layer.mergeAll(layerProcessTelemetryExport('kitman-api'), Layer.succeed(References.MinimumLogLevel)(logLevel))
    : productionLogger(logLevel)

  return yield* serve.pipe(
    Effect.tapCause(cause =>
      Effect.logError('api.startup_failed').pipe(Effect.annotateLogs({ error_type: errorType(cause) }))
    ),
    Effect.annotateLogs({ service: 'kitman-api' }),
    Effect.provide(loggingLayer)
  )
})

/** Liveness for the distroless image: asks the running API, without building it or reading secrets. */
const apiHealthy = Effect.gen(function* () {
  const port = yield* Config.Int('KITMAN_API_PORT').pipe(Config.withDefault(3000))

  return yield* HttpClient.get(`http://127.0.0.1:${port}/v1/health`).pipe(
    Effect.timeout('3 seconds'),
    Effect.map(response => response.status >= 200 && response.status < 300),
    Effect.orElseSucceed(() => false),
    Effect.provide(FetchHttpClient.layer)
  )
})

if (import.meta.main) {
  const args = process.argv.slice(2)

  if (args.includes('--healthcheck') || args.includes('--health-check'))
    BunRuntime.runMain(apiHealthy.pipe(Effect.flatMap(healthy => Effect.sync(() => process.exit(healthy ? 0 : 1)))))
  else if (args.includes('--code-mode-check'))
    // Exits explicitly: the executor keeps a warm guest booted for the next execution.
    BunRuntime.runMain(
      checkCodeMode.pipe(
        Effect.match({
          onSuccess: () => process.exit(0),
          onFailure: error => {
            process.stderr.write(`${error.message}\n`)
            process.exit(1)
          }
        })
      )
    )
  else
    BunRuntime.runMain(
      program.pipe(
        Effect.provide([AppLayer, AppConfigLive]),
        Effect.provide(kitmanConfig().pipe(Layer.provide(BunServices.layer))),
        // Around the layers too, so the work they start names itself.
        namingWork
      )
    )
}
