import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { testFetch } from './test-fetch'
import { Telemetry, parseTraceparent } from '@kitman/core'
import { KitmanEffectClient } from './effect'

describe('SDK observability', () => {
  it.effect('starts a child span and propagates trace/request headers without exposing ids as metric labels', () =>
    Effect.gen(function* () {
      let receivedHeaders: Headers | undefined
      let now = 1_000
      const telemetry = new Telemetry({ serviceName: 'kitman-sdk', clock: () => now })

      const client = new KitmanEffectClient({
        baseUrl: 'https://api.kitman.test',
        telemetry,
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
        requestId: 'request-1',
        fetch: testFetch(request => {
          receivedHeaders = request.headers
          now = 1_250

          return Response.json({})
        })
      })

      yield* client.getLifecycleCapabilities()

      const trace = parseTraceparent(receivedHeaders?.get('traceparent'))
      expect(trace?.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736')
      expect(receivedHeaders?.get('x-request-id')).toBe('request-1')
      expect(telemetry.snapshot().spans[0]?.parentSpanId).toBe('00f067aa0ba902b7')
      expect(telemetry.prometheus()).toContain('http_requests_total')
      expect(telemetry.prometheus()).not.toContain('request-1')
      expect(
        telemetry.snapshot().metrics.series.find(series => series.name === 'http_request_duration_seconds')?.sum
      ).toBe(0.25)
    })
  )
})
