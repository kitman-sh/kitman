import * as RuntimeType from '@kitman/core/runtime-type'
import { hoistDefinitions, withNullableEnums } from '@kitman/core/schema'
import { cors } from '@elysia/cors'
import { openapi } from '@elysia/openapi'
import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from '@better-auth/oauth-provider'
import { ApplicationError, type KitmanDb, StorageQuotaExceeded } from '@kitman/application'
import {
  attachRequestTraceContext,
  formatTraceparent,
  getProcessTelemetry,
  normalizeRequestId,
  registerProcessTelemetry,
  RequestIdHeader,
  TraceparentHeader,
  parseTraceparent,
  statusClass,
  templateRoute,
  type TelemetrySpan
} from '@kitman/core'
import type { Telemetry } from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import { Elysia, type AnyElysia } from 'elysia'
import { BunAdapter } from 'elysia/adapter/bun'
import { agentSessionActor, type AgentBindings } from './auth/agent-actor'
import { servesAuthRoute } from './auth/auth-routes'
import { BetterAuthService, ClientAddressHeader, setAgentToolExecutor, type createAuth } from './auth/auth'
import { domainError, errorStatus, oversightError, validationMessage, validationStatus } from './error-status'
import { HttpError, InternalError, isHttpError, OperationalHttpError, toApiError } from './http-error'
import { clientAddress } from './infra/client-address'
import type { AppConfigValue } from './infra/config'
import { loggedFailure } from './logged-failure'
import { createLiveWebSocketHandlers } from './live/live-websocket'
import { createRunnerWebSocketHandlers } from './live/runner-rpc'
import { CurrentWork, turnTo } from './main-thread-watch'
import { decodePathSlashes } from './raw-query'
import { actorPlugin } from './plugins/actor'
import { effectPlugin } from './plugins/effect'
import { compressionPlugin } from './plugins/compression'
import { stepRefusalsPlugin } from './plugins/step-refusals'
import { KitmanApiRoutes } from './contract'
import { createAuthPageRoutes } from './routes/auth-pages'
import { A2aDiscoveryRoutes, A2aRoutes } from './routes/a2a'
import { healthRoutes } from './routes/health'
import { createMetricsRoutes } from './routes/metrics'
import { createHostedMcpRoutes } from './routes/hosted-mcp'
import { LocalAssetRoutes } from './routes/local-assets'
import { ProviderWebhookRoutes } from './routes/provider-webhooks'
import { createPairingPublicRoutes } from './routes/pairing'
import { createFeedbackIntakeRoutes } from './routes/feedback-intake'
import { installScript } from './pairing/install-script'
import { createRunnerReleaseRoutes } from './routes/runner-release'
import { StepAttemptRoutes } from './routes/step-attempts'
import type { AgentToolService } from './services/agent-tool.service'
import { AgentToolService as AgentToolServiceTag, isAgentToolCapabilityName } from './services/agent-tool.service'
import type { LiveEventService } from './services/live-event.service'
import type { RunnerService } from './services/runner.service'
import type { SessionService } from './services/session.service'
import type { WorkspaceAccessService } from './services/workspace-access.service'

type KitmanAuth = ReturnType<typeof createAuth>

interface CreateAppOptions<R> {
  readonly context: Context.Context<R>
  readonly config: AppConfigValue
  readonly auth: KitmanAuth
  readonly telemetry?: Telemetry
}

type RequestTelemetry = {
  readonly span: TelemetrySpan
  readonly requestId: string
  readonly startedAt: number
}

type RequestTiming = {
  readonly requestId: string
  readonly startedAt: number
}

const SlowRequestThresholdMs = 1_500

/** The route as registered, such as `/v1/runs/:runId`; a request no route took has none. */
const routeOf = (request: Request, route: string | undefined) =>
  route === undefined || route === '' ? templateRoute(new URL(request.url).pathname) : route

type BetterAuthOpenApiOperation = { tags?: string[] }

type BetterAuthOpenApiPaths = { [path: string]: { [method: string]: BetterAuthOpenApiOperation } }

type BetterAuthOpenApiSchema = { readonly paths?: BetterAuthOpenApiPaths; readonly components?: unknown }

function betterAuthOpenApiSchema<ValueType>(value: ValueType): BetterAuthOpenApiSchema | undefined {
  if (!RuntimeType.isObject(value) || value === null || Array.isArray(value)) return undefined
  const pathsValue = Object.getOwnPropertyDescriptor(value, 'paths')?.value

  if (pathsValue === undefined) return { components: Object.getOwnPropertyDescriptor(value, 'components')?.value }

  if (!RuntimeType.isObject(pathsValue) || pathsValue === null || Array.isArray(pathsValue)) return undefined
  const paths: { [path: string]: { [method: string]: BetterAuthOpenApiOperation } } = {}

  for (const path of Object.keys(pathsValue)) {
    const methods = Object.getOwnPropertyDescriptor(pathsValue, path)?.value

    if (!RuntimeType.isObject(methods) || methods === null || Array.isArray(methods)) continue
    const parsedMethods: { [method: string]: BetterAuthOpenApiOperation } = {}

    for (const method of Object.keys(methods)) {
      const operation = Object.getOwnPropertyDescriptor(methods, method)?.value

      if (!RuntimeType.isObject(operation) || operation === null || Array.isArray(operation)) continue
      const tags = Object.getOwnPropertyDescriptor(operation, 'tags')?.value
      parsedMethods[method] = Array.isArray(tags) && tags.every(tag => RuntimeType.isString(tag)) ? { tags } : {}
    }

    paths[path] = parsedMethods
  }

  return { paths, components: Object.getOwnPropertyDescriptor(value, 'components')?.value }
}

/** The request with its client's address for Better Auth, which reads none from a chain of proxies. */
function withClientAddress(request: Request, address: string) {
  const headers = new Headers(request.headers)
  headers.set(ClientAddressHeader, address)

  return new Request(request, { headers })
}

function getBetterAuthOpenApi(auth: KitmanAuth) {
  // SAFETY: better-auth does not export the plugin API and adapter types this call needs.
  const generateOpenAPISchema = (auth.api as { generateOpenAPISchema?: () => Promise<object> | object })
    .generateOpenAPISchema

  if (!generateOpenAPISchema) return Effect.undefined

  return Effect.tryPromise({
    try: () => Promise.resolve(generateOpenAPISchema()),
    catch: toApiError
  }).pipe(Effect.map(prefixBetterAuthOpenApi))
}

function prefixBetterAuthOpenApi<SchemaType>(schema: SchemaType) {
  const parsedSchema = betterAuthOpenApiSchema(schema)

  if (parsedSchema === undefined) return
  const { paths, components } = parsedSchema

  if (!paths) return { components, paths: undefined }

  const prefixedPaths: typeof paths = Object.create(null)

  for (const [path, methods] of Object.entries(paths)) {
    if (!servesAuthRoute(path)) continue
    const key = path.startsWith('/v1/auth') ? path : `/v1/auth${path}`
    prefixedPaths[key] = methods

    for (const operation of Object.values(methods)) {
      operation.tags = ['Better Auth']
    }
  }

  return { components, paths: prefixedPaths }
}

const resolvableDocuments = new WeakMap<object, RuntimeType.JsonObject>()

/**
 * The OpenAPI document with the route schemas' `$defs` moved into its components, so their refs resolve. The plugin
 * keeps one document, so this copy is made once.
 */
function withResolvableDefinitions<Response>(response: Response) {
  if (!RuntimeType.isObject(response) || !('openapi' in response) || !('paths' in response)) return
  const resolvable = resolvableDocuments.get(response)

  if (resolvable !== undefined) return resolvable
  const document = RuntimeType.toJsonObject(response)
  const components = RuntimeType.isJsonObject(document.components) ? document.components : {}
  const schemas = RuntimeType.isJsonObject(components.schemas) ? components.schemas : {}

  const { value, definitions } = hoistDefinitions(
    withNullableEnums({ ...document, components: { ...components, schemas: {} } }),
    '#/components/schemas/',
    schemas
  )

  if (!RuntimeType.isJsonObject(value) || !RuntimeType.isJsonObject(value.components)) return
  const hoisted = { ...value, components: { ...value.components, schemas: definitions } }
  resolvableDocuments.set(response, hoisted)

  return hoisted
}

const maxJsonBodyBytes = 32 * 1024 * 1024

/**
 * The largest request body the server reads, refused with 413 before any route parses it: Bun's default is 128 MB,
 * and a body is parsed before auth refuses it. JSON stays well past the largest Kit bundle (about 2 MB, sent
 * base64); local asset storage takes uploads through the API, so it is raised to the asset maximum there.
 */
export const maxRequestBodySize = (storage: { readonly provider: 's3' | 'local'; readonly maxBytes: number }) =>
  storage.provider === 'local' ? Math.max(maxJsonBodyBytes, storage.maxBytes) : maxJsonBodyBytes

export function createApp<R>(options: CreateAppOptions<R>) {
  const betterAuthOpenApi =
    options.config.enableOpenApi === false ? Effect.undefined : getBetterAuthOpenApi(options.auth)

  return Effect.gen(function* () {
    const scope = Option.getOrUndefined(yield* Effect.serviceOption(Scope.Scope))
    const schema = yield* betterAuthOpenApi

    return buildApp(options, schema, scope)
  })
}

// Callers only listen and handle requests. Inferred, the whole route chain's type is rebuilt by every type checker
// that reads a caller (index.ts and each route test), about 1.6 s apiece.
function buildApp<R>(
  { context, config, auth, telemetry: telemetryInput }: CreateAppOptions<R>,
  betterAuthOpenApi: Effect.Success<ReturnType<typeof getBetterAuthOpenApi>>,
  scope?: Scope.Scope
): AnyElysia {
  const telemetry = registerProcessTelemetry(telemetryInput ?? getProcessTelemetry('kitman-api'))
  const requestTelemetry = new WeakMap<Request, RequestTelemetry>()
  const requestTiming = new WeakMap<Request, RequestTiming>()
  const clientOf = clientAddress(config.clientAddressHeader)
  const appContext = Context.add(context, BetterAuthService, { auth })
  // SAFETY: Effect logging only depends on default/context references carried by appContext.
  const runLog = Effect.runSyncWith(appContext as Context.Context<never>)

  const finishRequest = (
    request: Request,
    set: { status?: unknown; headers: Record<string, string | number> },
    status: number,
    operation: string
  ) => {
    const timing = requestTiming.get(request)

    if (timing !== undefined) {
      requestTiming.delete(request)
      const durationMs = Math.max(0, telemetry.now() - timing.startedAt)

      if (durationMs > SlowRequestThresholdMs) {
        runLog(
          Effect.logWarning('http.request.slow').pipe(
            Effect.annotateLogs({
              'request.id': timing.requestId,
              method: request.method,
              operation,
              status,
              duration_ms: durationMs
            })
          )
        )
      }
    }

    const state = requestTelemetry.get(request)

    if (state === undefined) return
    requestTelemetry.delete(request)
    const durationSeconds = Math.max(0, (telemetry.now() - state.startedAt) / 1_000)
    const statusGroup = statusClass(status)
    state.span.setAttributes({ 'http.status_class': statusGroup, operation })
    state.span.end(status >= 500 ? 'error' : 'ok')
    telemetry.counter('http_requests_total', {
      transport: 'http',
      operation,
      method: request.method,
      status_class: statusGroup
    })
    telemetry.histogram('http_request_duration_seconds', durationSeconds, {
      transport: 'http',
      operation,
      method: request.method,
      status_class: statusGroup
    })
    telemetry.log(
      'http.request.completed',
      {
        'request.id': state.requestId,
        operation,
        status_class: statusGroup,
        duration_ms: Math.max(0, telemetry.now() - state.startedAt)
      },
      state.span
    )

    if (telemetry.isTracePropagationEnabled()) {
      set.headers = {
        ...set.headers,
        [RequestIdHeader]: state.requestId,
        [TraceparentHeader]: formatTraceparent(state.span.context)
      }
    }
  }

  // SAFETY: the app context is built from layers that provide these services.
  const run = Effect.runPromiseWith(appContext as Context.Context<R | BetterAuthService | AgentBindings | KitmanDb>)

  const runAgentTool = Effect.runPromiseWith(
    // SAFETY: the app context is built from layers that provide these services.
    appContext as Context.Context<R | BetterAuthService | AgentBindings | AgentToolService>
  )

  const runLive = Effect.runPromiseWith(
    // SAFETY: the app context is built from layers that provide these services.
    Context.add(appContext, CurrentWork, 'live connection') as Context.Context<
      R | BetterAuthService | AgentBindings | WorkspaceAccessService | LiveEventService | SessionService
    >
  )

  setAgentToolExecutor(({ agentSession, capability, arguments: args }) =>
    runAgentTool(
      Effect.gen(function* () {
        const actor = yield* agentSessionActor(agentSession, new Headers(), 'capability')

        if (actor === null)
          return yield* new HttpError(401, 'invalid_agent_session', 'Agent session could not be resolved')

        const service = yield* AgentToolServiceTag

        return yield* service.dispatch(actor, capability, args)
      }).pipe(
        Effect.provideService(
          CurrentWork,
          // Any other name is the caller's own words.
          isAgentToolCapabilityName(capability) ? `agent tool call ${capability}` : 'agent tool call'
        )
      )
    )
  )

  const liveWebSocketHandlers = createLiveWebSocketHandlers(runLive, {
    telemetry,
    parentForRequest: request => requestTelemetry.get(request)?.span.context,
    ...(scope === undefined ? undefined : { scope })
  })

  const runnerWebSocketHandlers = createRunnerWebSocketHandlers(
    // SAFETY: the app context is built from layers that provide these services.
    Effect.runPromiseWith(
      Context.add(appContext, CurrentWork, 'Runner connection') as Context.Context<
        R | BetterAuthService | AgentBindings | RunnerService
      >
    ),
    ...(scope === undefined ? [] : [{ scope }])
  )

  const documentation = {
    info: {
      title: 'Kitman API',
      version: '0.1.0'
    },
    ...(betterAuthOpenApi?.components ? { components: betterAuthOpenApi.components } : undefined),
    ...(betterAuthOpenApi?.paths ? { paths: betterAuthOpenApi.paths } : undefined)
  }

  return new Elysia({ adapter: BunAdapter, websocket: { sendPings: true, idleTimeout: 120 } })
    .onTransform({ as: 'global' }, decodePathSlashes)
    .onRequest(({ request, set }) => {
      set.headers['x-content-type-options'] = 'nosniff'
      set.headers['referrer-policy'] = 'strict-origin-when-cross-origin'
      set.headers['x-frame-options'] = 'DENY'

      const requestId = normalizeRequestId(request.headers.get(RequestIdHeader))
      const operation = templateRoute(new URL(request.url).pathname)
      const startedAt = telemetry.now()
      requestTiming.set(request, { requestId, startedAt })
      turnTo(`${request.method} ${operation}`)

      if (!telemetry.isTracePropagationEnabled()) return
      const parent = parseTraceparent(request.headers.get(TraceparentHeader))

      const span = telemetry.startSpan('http.request', {
        ...(parent === undefined ? undefined : { parent }),
        attributes: {
          'http.method': request.method,
          operation,
          'request.id': requestId,
          transport: 'http'
        }
      })

      attachRequestTraceContext(request, span.context)
      requestTelemetry.set(request, { span, requestId, startedAt })
    })
    .onAfterHandle(({ request, route, set, response }) => {
      const status = response instanceof Response ? response.status : Number(set.status ?? 200)
      finishRequest(request, set, Number.isFinite(status) ? status : 200, routeOf(request, route))
    })
    .use(
      cors({
        origin: config.corsOrigins.length > 0 ? [...config.corsOrigins] : false,
        credentials: true,
        // The web calls the API cross-origin, and every JSON or PATCH request is preflighted; the plugin's 5 s default made
        // the browser repeat the preflight on nearly every write. Two hours is the most Chromium keeps one.
        maxAge: 7_200
      })
    )
    .use(
      config.enableOpenApi === false
        ? new Elysia()
        : new Elysia()
            .onAfterHandle(({ response }) => withResolvableDefinitions(response))
            // The document alone: the plugin's page about it runs a script from a CDN on the API's origin.
            .use(openapi({ documentation, provider: null }))
    )
    .use(effectPlugin(appContext))
    .use(compressionPlugin)
    .use(
      stepRefusalsPlugin(
        // SAFETY: the app context is built from layers that provide these services.
        Effect.runPromiseWith(appContext as Context.Context<R | RunnerService>)
      )
    )
    .onError(({ error: raised, request, route, set }) => {
      const error = raised instanceof InternalError && raised.cause instanceof Error ? raised.cause : raised
      const status = errorStatus(error)

      const timing = requestTiming.get(request)

      const safeRequestId =
        requestTelemetry.get(request)?.requestId ??
        timing?.requestId ??
        normalizeRequestId(request.headers.get(RequestIdHeader))

      const operation = routeOf(request, route)
      const requestState = requestTelemetry.get(request)
      finishRequest(request, set, status, operation)
      telemetry.log(
        'http.request.failed',
        {
          'request.id': safeRequestId,
          status_class: statusClass(status),
          error_type: error instanceof Error ? error.name : 'unknown',
          // A server error is otherwise invisible after the fact.
          ...(status >= 500 ? { error_message: loggedFailure(error) } : undefined)
        },
        requestState?.span
      )

      if (status >= 500) {
        runLog(
          Effect.logError('http.request.5xx').pipe(
            Effect.annotateLogs({
              'request.id': safeRequestId,
              method: request.method,
              operation,
              status,
              error_type: error instanceof Error ? error.name : 'unknown',
              error_message: loggedFailure(error)
            })
          )
        )
      }

      if (error instanceof OperationalHttpError) {
        set.status = error.status

        return {
          error: {
            contractVersion: error.contractVersion,
            code: error.code,
            message: error.message,
            retryable: error.retryable,
            requestId: safeRequestId,
            ...(error.details === undefined ? undefined : { details: error.details })
          }
        }
      }

      const domain = domainError(error)

      if (domain !== undefined) {
        set.status = domain.status

        return {
          error: {
            code: domain.tag,
            _tag: domain.tag,
            message: domain.message,
            requestId: safeRequestId,
            details: domain.details
          }
        }
      }

      if (
        RuntimeType.isObject(error) &&
        error !== null &&
        'code' in error &&
        RuntimeType.isString(error.code) &&
        error.code === 'VALIDATION'
      ) {
        set.status = validationStatus(error)

        return {
          error: {
            contractVersion: 'run.v1',
            code: 'validation',
            message: validationMessage(error),
            retryable: false
          }
        }
      }

      if (isHttpError(error)) {
        set.status = error.status

        return { error: { code: error.code, message: error.message } }
      }

      if (error instanceof ApplicationError) {
        set.status = status

        return { error: { code: error.code, message: error.message } }
      }

      if (Schema.is(StorageQuotaExceeded)(error)) {
        set.status = status

        return {
          error: {
            code: 'storage_quota_exceeded',
            message: error.message,
            details: { quotaBytes: error.quotaBytes, usedBytes: error.usedBytes, requestedBytes: error.requestedBytes }
          }
        }
      }

      if (
        RuntimeType.isObject(error) &&
        error !== null &&
        'code' in error &&
        RuntimeType.isString(error.code) &&
        error.code === 'NOT_FOUND'
      ) {
        set.status = 404

        return { error: { code: 'not_found', message: 'Not found' } }
      }

      const oversight = oversightError(error)

      if (oversight !== undefined) {
        set.status = oversight.status

        return { error: { code: oversight.code, message: oversight.message } }
      }

      if (error instanceof Error && error.message === 'Authentication required') {
        set.status = 401

        return { error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } }
      }

      set.status = 500

      return { error: { code: 'INTERNAL_ERROR', message: 'Internal error' } }
    })
    .use(
      createAuthPageRoutes({
        cliOauthClientId: config.cliOauthClientId,
        signInProviders: [
          ...(config.githubClientId && config.githubClientSecret ? (['github'] as const) : []),
          ...(config.gitlabClientId && config.gitlabClientSecret ? (['gitlab'] as const) : [])
        ]
      })
    )
    .use(A2aDiscoveryRoutes)
    .get(
      '/v1/auth/.well-known/openid-configuration',
      ({ request }) => oauthProviderOpenIdConfigMetadata(auth)(request),
      {
        detail: { hide: true }
      }
    )
    .get(
      '/.well-known/oauth-authorization-server/v1/auth',
      ({ request }) => oauthProviderAuthServerMetadata(auth)(request),
      {
        detail: { hide: true }
      }
    )
    .all('/v1/auth', ({ request, server }) => auth.handler(withClientAddress(request, clientOf(request, server))), {
      detail: { hide: true }
    })
    .all('/v1/auth/*', ({ request, server }) => auth.handler(withClientAddress(request, clientOf(request, server))), {
      detail: { hide: true }
    })
    .ws('/v1/live', liveWebSocketHandlers)
    .ws('/v1/runners/rpc', runnerWebSocketHandlers)
    .get('/.well-known/agent-configuration', ({ request }) =>
      auth.api.getAgentConfiguration({ headers: request.headers })
    )
    .group('/v1', app =>
      app
        .use(healthRoutes(config.build))
        .use(
          createMetricsRoutes(telemetry, {
            aggregateProcessTelemetry: true,
            ...(config.metricsToken ? { token: Redacted.value(config.metricsToken) } : undefined)
          })
        )
        .use(ProviderWebhookRoutes)
        .use(LocalAssetRoutes)
        .use(StepAttemptRoutes)
        .use(createPairingPublicRoutes(clientOf))
        .use(createFeedbackIntakeRoutes(clientOf))
        .get(
          '/pairing/install.sh',
          ({ set }) => {
            set.headers['content-type'] = 'text/x-shellscript; charset=utf-8'

            return installScript(config.betterAuthUrl)
          },
          { detail: { hide: true } }
        )
        .use(createRunnerReleaseRoutes(config.betterAuthUrl, config.runnerBinariesDir, clientOf))
    )
    .group('/v1', app =>
      app.use(actorPlugin(run, config)).use(KitmanApiRoutes).use(A2aRoutes).use(createHostedMcpRoutes())
    )
}
