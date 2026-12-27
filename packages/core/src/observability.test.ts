import { describe, expect, it } from '@effect/vitest'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Layer from 'effect/Layer'
import * as TestClock from 'effect/testing/TestClock'
import * as Logger from 'effect/Logger'
import * as References from 'effect/References'
import * as Tracer from 'effect/Tracer'
import {
  MetricDefinitions,
  Telemetry,
  TrustedRoutePrefixes,
  formatTraceparent,
  layerProcessTelemetryExport,
  parseTraceparent,
  statusClass,
  templateRoute
} from './observability'

describe('observability contract', () => {
  it('registers every bounded live fanout and presence metric emitted by the API', () => {
    const definitions = new Map(MetricDefinitions.map(definition => [definition.name, definition]))

    expect(definitions.get('live_fanout_notify_failed_total')?.labelNames).toEqual(['service', 'channel'])
    expect(definitions.get('live_fanout_recovery_failed_total')?.labelNames).toEqual(['service', 'kind', 'transient'])
    expect(definitions.get('live_presence_fanout_notify_failed_total')?.labelNames).toEqual(['service', 'channel'])
    expect(definitions.get('live_presence_degraded_total')?.labelNames).toEqual(['service', 'reason'])
  })

  it('keeps the label values the services emit instead of exporting them as unknown', () => {
    const telemetry = new Telemetry({ serviceName: 'test-service' })

    const emitted = [
      ['change_request_activity_latency_seconds', { provider: 'github', outcome: 'ignored' }],
      ['team_policy_kit_convergence_total', { operation: 'team_create', outcome: 'current', retry: 'false' }],
      ['team_policy_kit_convergence_total', { operation: 'repair', outcome: 'degraded', retry: 'true' }],
      ['live_replay_bad_total', { reason_code: 'live_replay_failed' }],
      ['live_replay_legacy_rows_skipped_total', { reason_code: 'stored_event_not_web_compatible' }],
      ['live_fanout_notify_failed_total', { channel: 'event' }],
      ['live_presence_fanout_notify_failed_total', { channel: 'presence' }],
      ['live_presence_degraded_total', { reason: 'fanout_dispatch_dropped' }],
      ['live_fanout_recovery_failed_total', { kind: 'web', transient: 'true' }],
      ['live_fanout_recovery_failed_total', { kind: 'legacy', transient: 'false' }],
      ['projection_lag_seconds', { projection: 'live_web_ack' }]
    ] as const

    for (const [name, labels] of emitted) {
      const type = MetricDefinitions.find(definition => definition.name === name)?.type

      if (type === 'counter') telemetry.counter(name, labels)
      else if (type === 'gauge') telemetry.gauge(name, 1, labels)
      else telemetry.histogram(name, 1, labels)
    }

    const series = telemetry.snapshot().metrics.series

    for (const [name, labels] of emitted)
      expect(
        series.some(
          entry => entry.name === name && Object.entries(labels).every(([key, value]) => entry.labels[key] === value)
        )
      ).toBe(true)
  })

  it('parses and propagates W3C trace context without accepting malformed ids', () => {
    const parent = parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')
    expect(parent).toEqual({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      traceFlags: '01'
    })

    if (parent === undefined) throw new Error('Expected valid traceparent')
    expect(formatTraceparent(parent)).toBe('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')
    expect(parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01')).toBeUndefined()
    expect(parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01')).toBeUndefined()
    expect(parseTraceparent('not-a-trace')).toBeUndefined()
  })

  it('records a redacted parent/child span chain and never stores secret-like attributes', () => {
    const telemetry = new Telemetry({ serviceName: 'test-service', clock: () => 1_000 })

    const parent = telemetry.startSpan('api.request', {
      parent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      attributes: { 'http.method': 'GET', 'request.id': 'request-1' }
    })

    const child = telemetry.startSpan('provider.delivery', {
      parent: parent.context,
      attributes: {
        'provider.path': 'gitlab',
        'provider.token': 'Bearer should-never-persist'
      }
    })

    child.recordException(new Error('provider token=secret-value'))
    child.end('error')
    parent.end('ok')

    const spans = telemetry.snapshot().spans
    expect(spans).toHaveLength(2)
    expect(spans[1]?.traceId).toBe(spans[0]?.traceId)
    expect(spans[1]?.parentSpanId).toBe(spans[0]?.spanId)
    expect(spans[1]?.attributes['provider.path']).toBe('gitlab')
    expect(JSON.stringify(spans)).not.toContain('should-never-persist')
    expect(JSON.stringify(spans)).not.toContain('secret-value')
    expect(spans[1]?.status).toBe('error')
  })

  it('can disable span retention while preserving trace propagation and metrics', () => {
    const telemetry = new Telemetry({ serviceName: 'test-service' })
    telemetry.setSpanRecordingEnabled(false)

    const span = telemetry.startSpan('api.request')
    span.end('ok')
    telemetry.counter('http_requests_total', {
      transport: 'http',
      operation: '/v1/health',
      method: 'GET',
      status_class: '2xx'
    })

    expect(formatTraceparent(span.context)).toMatch(/^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/)
    expect(telemetry.snapshot().spans).toEqual([])
    expect(telemetry.snapshot().metrics.series.some(series => series.name === 'http_requests_total')).toBe(true)
  })

  it('can disable trace propagation, metrics, and logs together', () => {
    const telemetry = new Telemetry({ serviceName: 'test-service' })
    telemetry.setSpanRecordingEnabled(false)
    telemetry.setMetricsEnabled(false)
    telemetry.setLogRecordingEnabled(false)
    telemetry.setTracePropagationEnabled(false)

    const span = telemetry.startSpan('api.request')
    span.end('ok')
    telemetry.counter('http_requests_total', {
      transport: 'http',
      operation: '/v1/health',
      method: 'GET',
      status_class: '2xx'
    })
    telemetry.log('http.request.completed', { operation: '/v1/health' })

    expect(telemetry.isTracePropagationEnabled()).toBe(false)
    expect(telemetry.snapshot().spans).toEqual([])
    expect(telemetry.snapshot().metrics.series).toEqual([])
    expect(telemetry.prometheus()).toBe('')
  })

  it('keeps metrics bounded and exposes RED histograms in Prometheus format', () => {
    const telemetry = new Telemetry({ serviceName: 'test-service' })
    telemetry.counter('provider_delivery_total', {
      provider_path: 'gitlab',
      operation: 'create_change_request',
      outcome: 'applied'
    })

    for (let index = 0; index < 2_000; index += 1) {
      telemetry.counter('http_requests_total', {
        transport: 'http',
        operation: templateRoute(`/v1/tasks/${index}`),
        method: 'GET',
        status_class: statusClass(200)
      })
    }

    telemetry.histogram('http_request_duration_seconds', 0.25, {
      transport: 'http',
      operation: '/v1/health',
      method: 'GET',
      status_class: '2xx'
    })
    telemetry.histogram('runner_phase_duration_seconds', 0.5, { phase: 'claim', outcome: 'ok' })
    telemetry.histogram('change_request_activity_latency_seconds', 0.75, {
      provider: 'github',
      outcome: 'recorded'
    })
    const metrics = telemetry.snapshot().metrics
    expect(metrics.seriesCount).toBeLessThanOrEqual(1_000)
    expect(metrics.series.find(series => series.name === 'provider_delivery_total')?.labels.provider_path).toBe(
      'gitlab'
    )
    const exposition = telemetry.prometheus()
    expect(exposition).toContain('# TYPE http_requests_total counter')
    expect(exposition).toContain('# TYPE http_request_duration_seconds histogram')
    expect(exposition).toContain('phase="claim"')
    expect(exposition).toContain('change_request_activity_latency_seconds_bucket')
    expect(exposition).toContain('le="30"')
    expect(exposition).not.toContain('phase="unknown"')
    expect(exposition).not.toContain('/v1/tasks/1999')
    expect(exposition).not.toContain('request_id')
  })

  it('bounds span events and attributes instead of retaining unbounded diagnostic data', () => {
    const telemetry = new Telemetry({ serviceName: 'test-service' })
    const span = telemetry.startSpan('bounded')

    for (let index = 0; index < 100; index += 1) {
      span.setAttribute(`attribute.${index}`, index)
      span.addEvent(`event.${index}`)
    }

    span.end()

    const record = telemetry.snapshot().spans[0]
    expect(Object.keys(record?.attributes ?? {})).toHaveLength(64)
    expect(record?.events).toHaveLength(32)
  })

  it('generates valid trace contexts', () => {
    const { context } = new Telemetry({ serviceName: 'test-service' }).startSpan('root')
    expect(context.traceId).toMatch(/^[a-f0-9]{32}$/)
    expect(context.spanId).toMatch(/^[a-f0-9]{16}$/)
    expect(formatTraceparent(context)).toMatch(/^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/)
  })

  it('sends redacted logs and spans to the exporting Effect services', () => {
    const messages: unknown[] = []
    const spans: string[] = []
    const telemetry = new Telemetry({ serviceName: 'test-service' })

    telemetry.setExport(
      Context.make(Tracer.Tracer, {
        span: options => {
          spans.push(options.name)

          return Tracer.nativeTracer.span(options)
        }
      }).pipe(
        Context.add(
          Logger.CurrentLoggers,
          new Set([
            Logger.make(({ message, fiber }) =>
              messages.push([message, fiber.getRef(References.CurrentLogAnnotations)])
            )
          ])
        )
      )
    )

    const span = telemetry.startSpan('provider.delivery')
    telemetry.log('provider.delivery.completed', { outcome: 'ok', token: 'Bearer should-never-persist' }, span)
    span.end('ok')

    expect(spans).toEqual(['provider.delivery'])
    expect(messages).toEqual([[['provider.delivery.completed'], { outcome: 'ok', service: 'test-service' }]])
  })

  it('uses trusted route templates instead of preserving arbitrary path segments', () => {
    expect(templateRoute('/v1/tasks/user-0')).toBe('/v1/tasks/:id')
    expect(templateRoute('/v1/tasks/user-1')).toBe('/v1/tasks/:id')
    expect(templateRoute('/v1/not-registered/user-0')).toBe('/unknown')
    expect(templateRoute(`${TrustedRoutePrefixes[0]}/anything`)).toContain(':id')
  })

  it('surfaces metric overflow while retaining a bounded registry', () => {
    const telemetry = new Telemetry({ serviceName: 'test-service', maxMetricSeries: 20 })

    for (const prefix of TrustedRoutePrefixes) {
      for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
        for (const status of ['2xx', '4xx', '5xx']) {
          telemetry.counter('http_requests_total', {
            transport: 'http',
            operation: `${prefix}/one/two/three`,
            method,
            status_class: status
          })
        }
      }
    }

    const snapshot = telemetry.snapshot()
    expect(snapshot.metrics.seriesCount).toBeLessThanOrEqual(20)
    expect(snapshot.metrics.series.find(series => series.name === 'telemetry_overflow_total')?.value).toBeGreaterThan(0)
  })

  it('bounds completed-span ordering state when spans are retained in a small ring', () => {
    const telemetry = new Telemetry({ serviceName: 'test-service', maxSpans: 1 })
    const spans = Array.from({ length: 2_000 }, () => telemetry.startSpan('bounded'))

    for (const span of spans) span.end('ok')
    expect(telemetry.snapshot().spans).toHaveLength(1)
  })
})

describe('layerProcessTelemetryExport', () => {
  it.effect('gives up on a collector that does not answer, aborting the export', () =>
    Effect.gen(function* () {
      const signals: (AbortSignal | null | undefined)[] = []

      // A collector that accepts the export and never answers.
      const silent: typeof globalThis.fetch = Object.assign(
        (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          signals.push(init?.signal)

          return Promise.withResolvers<Response>().promise
        },
        { preconnect: () => undefined }
      )

      const exporting = layerProcessTelemetryExport('probe').pipe(
        Layer.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.test' }))
        )
      )

      const running = yield* Effect.forkChild(
        Effect.logInfo('exported').pipe(
          Effect.andThen(Effect.never),
          Effect.provide(exporting),
          Effect.provideService(FetchHttpClient.Fetch, silent)
        )
      )

      yield* TestClock.adjust('6 seconds')
      expect(signals[0]?.aborted).toBe(false)

      yield* TestClock.adjust('10 seconds')
      expect(signals[0]?.aborted).toBe(true)

      // Stopping flushes the exporter, which waits on the clock.
      const stopping = yield* Effect.forkChild(Fiber.interrupt(running))
      yield* TestClock.adjust('5 minutes')
      yield* Fiber.join(stopping)
    })
  )
})
