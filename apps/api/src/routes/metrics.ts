import * as Schema from 'effect/Schema'
import { timingSafeEqualText } from '@kitman/core/crypto'
import { standardResponse } from '@kitman/core/schema'
import { processTelemetryPrometheus, type Telemetry } from '@kitman/core'
import { Elysia } from 'elysia'

function hasValidMetricsToken(request: Request, token: string): boolean {
  const authorization = request.headers.get('authorization')?.trim()

  if (!authorization || !authorization.toLowerCase().startsWith('bearer ')) return false

  return timingSafeEqualText(authorization.slice(7).trim(), token)
}

/** Prometheus scrape endpoint for bounded service telemetry. */
export function createMetricsRoutes(
  telemetry: Telemetry,
  options: { readonly aggregateProcessTelemetry?: boolean; readonly token?: string } = {}
) {
  return new Elysia({ tags: ['Health'] }).get(
    '/metrics',
    ({ request, set }) => {
      if (options.token && !hasValidMetricsToken(request, options.token)) {
        return new Response('Unauthorized', {
          status: 401,
          headers: { 'content-type': 'text/plain; charset=utf-8', 'www-authenticate': 'Bearer' }
        })
      }

      set.headers['content-type'] = 'text/plain; version=0.0.4; charset=utf-8'

      return options.aggregateProcessTelemetry === true ? processTelemetryPrometheus() : telemetry.prometheus()
    },
    {
      response: { 200: standardResponse(Schema.String) }
    }
  )
}
