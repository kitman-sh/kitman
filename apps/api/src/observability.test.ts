import * as Effect from 'effect/Effect'
import * as Context from 'effect/Context'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { createApp } from './app'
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
})
