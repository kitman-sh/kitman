import * as Schema from 'effect/Schema'
import { standardResponse } from '@kitman/core/schema'
import { processTelemetryPrometheus, type Telemetry } from '@kitman/core'
import { Elysia } from 'elysia'

/** Prometheus scrape endpoint for bounded service telemetry. */
export function createMetricsRoutes(
  telemetry: Telemetry,
  options: { readonly aggregateProcessTelemetry?: boolean } = {}
) {
  return new Elysia({ tags: ['Health'] }).get(
    '/metrics',
    ({ set }) => {
      set.headers['content-type'] = 'text/plain; version=0.0.4; charset=utf-8'

      return options.aggregateProcessTelemetry === true ? processTelemetryPrometheus() : telemetry.prometheus()
    },
    {
      response: { 200: standardResponse(Schema.String) }
    }
  )
}
