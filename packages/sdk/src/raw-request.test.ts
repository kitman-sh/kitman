import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { jsonBody, recordRequest, testFetch } from './test-fetch'
import { KitmanEffectClient } from './effect'

describe('canonical lifecycle request adapter', () => {
  it.effect('preserves canonical error metadata for CLI and SDK callers', () =>
    Effect.gen(function* () {
      const client = new KitmanEffectClient({
        baseUrl: 'https://api.kitman.test',
        fetch: testFetch(() =>
          Response.json(
            {
              error: {
                contractVersion: 'run.v1',
                code: 'DURABILITY_UNAVAILABLE',
                message: 'Try again later.',
                retryable: true,
                requestId: 'request-1',
                details: { scope: 'workspace' },
                retryAfterSeconds: 15,
                currentResourceVersion: 4
              }
            },
            { status: 503 }
          )
        )
      })

      const error = yield* Effect.flip(client.requestJson<object>('startRun', '/runs/start', { method: 'POST' }))

      expect(error).toMatchObject({
        code: 'DURABILITY_UNAVAILABLE',
        responseMessage: 'Try again later.',
        retryable: true,
        requestId: 'request-1',
        details: { scope: 'workspace' },
        retryAfterSeconds: 15,
        currentResourceVersion: 4
      })
    })
  )

  it.effect('serializes JSON bodies and preserves the versioned SDK error envelope', () =>
    Effect.gen(function* () {
      const requests: Array<{ url: string; method: string; headers: Headers; body: string | undefined }> = []

      const client = new KitmanEffectClient({
        baseUrl: 'https://api.kitman.test',
        headers: { authorization: 'Bearer token' },
        fetch: testFetch(request =>
          Effect.map(recordRequest(request), recorded => {
            requests.push(recorded)

            return Response.json({ contractVersion: 'run.v1', accepted: true })
          })
        )
      })

      const result = yield* client.requestJson('publishLoopVersion', '/loops/versions', {
        method: 'POST',
        headers: { 'idempotency-key': 'cli-test-1' },
        body: { workspaceId: 'workspace-1' }
      })

      expect(result).toEqual({ contractVersion: 'run.v1', accepted: true })
      expect(requests.at(-1)).toMatchObject({
        url: 'https://api.kitman.test/v1/loops/versions',
        method: 'POST'
      })
      expect(yield* jsonBody(requests.at(-1)?.body)).toEqual({ workspaceId: 'workspace-1' })
      expect(requests.at(-1)?.headers.get('content-type')).toBe('application/json')
      expect(requests.at(-1)?.headers.get('idempotency-key')).toBe('cli-test-1')
      expect(requests.at(-1)?.headers.get('authorization')).toBe('Bearer token')
    })
  )
})
