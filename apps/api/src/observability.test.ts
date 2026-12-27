import * as Effect from 'effect/Effect'
import * as Context from 'effect/Context'
import * as Logger from 'effect/Logger'
import * as Redacted from 'effect/Redacted'
import * as References from 'effect/References'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { createApp } from './app'
import { parseLogLevel } from './index'
import type { AppConfigValue } from './infra/config'
import { Telemetry, getProcessTelemetry, parseTraceparent, registerProcessTelemetry } from '@kitman/core'

const config: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  webAppUrl: 'http://localhost:3010',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

const auth = {
  handler: () => new Response('auth'),
  api: {
    getSession: () =>
      Promise.resolve({
        user: { id: 'user-1' },
        session: { activeOrganizationId: 'workspace-1' }
      }),
    getAgentSession: () => Promise.resolve(null)
  }
}

describe('API observability', () => {
  // createApp registers its Telemetry as the process's; other files in this worker read the process's own.
  const processTelemetry = getProcessTelemetry('kitman-api')

  afterEach(() => {
    registerProcessTelemetry(processTelemetry)
  })

  it.effect('propagates request trace context, records bounded RED telemetry, and exposes metrics', () =>
    Effect.gen(function* () {
      const telemetry = new Telemetry({ serviceName: 'kitman-api', clock: () => 1_000 })

      const app = yield* createApp({
        context: Context.empty(),
        config,
        // SAFETY: test double; only the members this test exercises are provided.
        auth: auth as never,
        telemetry
      })

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/health', {
            headers: {
              traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
              'x-request-id': 'request-1'
            }
          })
        )
      )

      expect(response.status).toBe(200)
      expect(response.headers.get('x-request-id')).toBe('request-1')
      expect(parseTraceparent(response.headers.get('traceparent'))?.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736')
      const snapshot = telemetry.snapshot()
      expect(snapshot.spans.some(span => span.name === 'http.request')).toBe(true)
      expect(snapshot.spans.find(span => span.name === 'http.request')?.attributes['request.id']).toBe('request-1')
      expect(snapshot.metrics.series.some(series => series.name === 'http_requests_total')).toBe(true)

      const metrics = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/metrics')))
      expect(metrics.status).toBe(200)
      expect(metrics.headers.get('content-type')).toContain('text/plain')
      expect(yield* Effect.promise(() => metrics.text())).toContain('# TYPE http_requests_total counter')
    })
  )

  it.effect('supports logs-only API telemetry without trace headers or metrics', () =>
    Effect.gen(function* () {
      const telemetry = new Telemetry({ serviceName: 'kitman-api' })
      telemetry.setSpanRecordingEnabled(false)
      telemetry.setMetricsEnabled(false)
      telemetry.setTracePropagationEnabled(false)
      telemetry.setLogRecordingEnabled(true)

      const app = yield* createApp({
        context: Context.empty(),
        config,
        // SAFETY: test double; only the members this test exercises are provided.
        auth: auth as never,
        telemetry
      })

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/health', {
            headers: {
              traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
              'x-request-id': 'request-logs-only'
            }
          })
        )
      )

      expect(response.status).toBe(200)
      expect(response.headers.get('traceparent')).toBeNull()
      expect(response.headers.get('x-request-id')).toBeNull()
      expect(telemetry.snapshot().spans).toEqual([])
      expect(telemetry.snapshot().metrics.series).toEqual([])
    })
  )

  it.effect('logs why a request failed with a server error, redacting what the message carries', () =>
    Effect.gen(function* () {
      const telemetry = new Telemetry({ serviceName: 'kitman-api' })
      const logged: { readonly event: string; readonly fields: Parameters<Telemetry['log']>[1] }[] = []
      telemetry.log = (event, fields) => void logged.push({ event, fields })

      const app = yield* createApp({
        context: Context.empty(),
        config,
        // SAFETY: test double; only the members this test exercises are provided.
        auth: auth as never,
        telemetry
      })

      // No services are provided, so the route fails as a server error.
      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/github-app/events', { method: 'POST', body: '{}' }))
      )

      expect(response.status).toBe(500)
      expect(logged.find(entry => entry.event === 'http.request.failed')?.fields).toMatchObject({
        error_message: expect.any(String)
      })
    })
  )

  it.effect('emits structured Effect logs for 5xx errors and slow requests even when OTEL telemetry is disabled', () =>
    Effect.gen(function* () {
      const entries: { readonly level: string; readonly message: string }[] = []

      const captureLogger = Logger.make(({ logLevel, message }) => {
        entries.push({
          level: logLevel,
          message: String(message)
        })
      })

      const telemetry = new Telemetry({ serviceName: 'kitman-api', clock: () => 1_000 })
      telemetry.setSpanRecordingEnabled(false)
      telemetry.setMetricsEnabled(false)
      telemetry.setTracePropagationEnabled(false)
      telemetry.setLogRecordingEnabled(false)

      const appContext = Context.make(Logger.CurrentLoggers, new Set([captureLogger]))

      const app = yield* createApp({
        context: appContext,
        config,
        // SAFETY: test double; only the members this test exercises are provided.
        auth: auth as never,
        telemetry
      })

      const failResponse = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/github-app/events', { method: 'POST', body: '{}' }))
      )

      expect(failResponse.status).toBe(500)
      expect(entries.some(entry => entry.level === 'Error' && entry.message.includes('http.request.5xx'))).toBe(true)

      let calls = 0

      const slowTelemetry = new Telemetry({
        serviceName: 'kitman-api',
        clock: () => (++calls === 1 ? 1_000 : 3_000)
      })

      slowTelemetry.setSpanRecordingEnabled(false)
      slowTelemetry.setMetricsEnabled(false)
      slowTelemetry.setTracePropagationEnabled(false)
      slowTelemetry.setLogRecordingEnabled(false)

      const slowApp = yield* createApp({
        context: appContext,
        config,
        // SAFETY: test double; only the members this test exercises are provided.
        auth: auth as never,
        telemetry: slowTelemetry
      })

      const slowResponse = yield* Effect.promise(() => slowApp.handle(new Request('http://localhost/v1/health')))
      expect(slowResponse.status).toBe(200)
      expect(entries.some(entry => entry.level === 'Warn' && entry.message.includes('http.request.slow'))).toBe(true)
      expect(parseLogLevel('warn')).toBe('Warn')
      expect(parseLogLevel('DEBUG')).toBe('Debug')
      expect(parseLogLevel('unknown')).toBe('Info')
    })
  )

  it.effect(
    "names the route in a slow request's warning and in its span, whatever its ids, and none it does not have",
    () =>
      Effect.gen(function* () {
        const operations: unknown[] = []

        const captureLogger = Logger.make(({ message, fiber }) => {
          if (String(message).includes('http.request.slow'))
            operations.push(fiber.getRef(References.CurrentLogAnnotations).operation)
        })

        let now = 0
        const telemetry = new Telemetry({ serviceName: 'kitman-api', clock: () => (now += 2_000) })

        const app = yield* createApp({
          context: Context.make(Logger.CurrentLoggers, new Set([captureLogger])),
          config,
          // SAFETY: test double; only the members this test exercises are provided.
          auth: auth as never,
          telemetry
        })

        const paths = [
          '/v1/health',
          '/v1/runs/run-0',
          '/v1/workspaces/workspace-0/visions/vision-0/pm',
          '/v1/not-registered/user-0'
        ]

        for (const path of paths) yield* Effect.promise(() => app.handle(new Request(`http://localhost${path}`)))

        const routes = ['/v1/health', '/v1/runs/:runId', '/v1/workspaces/:workspaceId/visions/:visionId/pm', '/unknown']

        expect(operations).toEqual(routes)
        expect(
          telemetry
            .snapshot()
            .spans.filter(span => span.name === 'http.request')
            .map(span => span.attributes.operation)
        ).toEqual(routes)
      })
  )

  it.effect('sets security headers, gates OpenAPI when disabled, and enforces optional metrics bearer token', () =>
    Effect.gen(function* () {
      const app = yield* createApp({
        context: Context.empty(),
        config: {
          ...config,
          enableOpenApi: false,
          metricsToken: Redacted.make('secret-metrics-token')
        },
        // SAFETY: test double; only the members this test exercises are provided.
        auth: auth as never
      })

      const health = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/health')))
      expect(health.headers.get('x-content-type-options')).toBe('nosniff')
      expect(health.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
      expect(health.headers.get('x-frame-options')).toBe('DENY')

      const consent = yield* Effect.promise(() => app.handle(new Request('http://localhost/oauth/consent')))
      expect(consent.status).toBe(200)
      expect(consent.headers.get('content-security-policy')).toBe("frame-ancestors 'none'")

      const openApi = yield* Effect.promise(() => app.handle(new Request('http://localhost/openapi/json')))
      expect(openApi.status).toBe(404)

      const unauthMetrics = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/metrics')))
      expect(unauthMetrics.status).toBe(401)

      const wrongMetrics = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/metrics', { headers: { authorization: 'Bearer wrong' } }))
      )

      expect(wrongMetrics.status).toBe(401)

      const authMetrics = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/metrics', { headers: { authorization: 'Bearer secret-metrics-token' } })
        )
      )

      expect(authMetrics.status).toBe(200)
    })
  )
})
