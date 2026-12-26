import { describe, expect, it } from '@effect/vitest'
import { Compression } from '@kitman/core/compression'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import { createServer, type Server } from 'node:http'
import { afterEach, vi } from 'vitest'

afterEach(() => vi.unstubAllGlobals())

const body = { items: Array.from({ length: 50 }, (_, index) => ({ index })) }

/** An API that gzips its answer, as the Kitman API does for a large body the client accepts gzip for. */
const gzippingApi = Effect.gen(function* () {
  const payload = new TextEncoder().encode(JSON.stringify(body))
  const gzipped = yield* (yield* Compression).gzip.compress(payload)

  return yield* Effect.acquireRelease(
    Effect.callback<Server>(resume => {
      const server = createServer((request, response) => {
        const gzip = /gzip/.test(request.headers['accept-encoding'] ?? '')

        response.writeHead(200, {
          'content-type': 'application/json',
          ...(gzip ? { 'content-encoding': 'gzip' } : undefined)
        })
        response.end(gzip ? gzipped : payload)
      })

      server.listen(0, '127.0.0.1', () => resume(Effect.succeed(server)))
    }),
    server => Effect.callback<undefined>(resume => void server.close(() => resume(Effect.undefined)))
  )
}).pipe(Effect.provide(Compression.layer))

/** An API that answers with the headers it was sent. */
const echoingApi = Effect.acquireRelease(
  Effect.callback<Server>(resume => {
    const server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(request.headers))
    })

    server.listen(0, '127.0.0.1', () => resume(Effect.succeed(server)))
  }),
  server => Effect.callback<undefined>(resume => void server.close(() => resume(Effect.undefined)))
)

describe('the /v1 API proxy', () => {
  it.effect("sends the page's origin with its cookie, without which the API takes no write", () =>
    Effect.gen(function* () {
      const address = (yield* echoingApi).address()
      const port = RuntimeType.isObject(address) ? address.port : 0

      vi.stubGlobal('defineEventHandler', <Handler>(handler: Handler) => handler)
      vi.stubGlobal('useRuntimeConfig', () => ({ kitmanApiProxyTarget: `http://127.0.0.1:${port}` }))
      vi.stubGlobal('getRouterParam', () => 'tasks')

      const { default: handler } = yield* Effect.promise(() => import('./routes/v1/[...path]'))

      const response = yield* Effect.promise(() =>
        // SAFETY: the handler reads only `event.node.req`, and the router param and runtime config stubbed above.
        handler({
          node: {
            req: {
              url: '/v1/tasks',
              method: 'GET',
              rawHeaders: ['Origin', 'http://localhost:3010', 'Cookie', 'session=abc', 'Host', 'localhost:3010']
            }
          }
        } as never)
      )

      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        origin: 'http://localhost:3010',
        cookie: 'session=abc'
      })
    }).pipe(Effect.scoped)
  )

  it.effect('sends on the body fetch decoded without the encoding the API gave it', () =>
    Effect.gen(function* () {
      const server = yield* gzippingApi
      const address = server.address()
      const port = RuntimeType.isObject(address) ? address.port : 0

      vi.stubGlobal('defineEventHandler', <Handler>(handler: Handler) => handler)
      vi.stubGlobal('useRuntimeConfig', () => ({ kitmanApiProxyTarget: `http://127.0.0.1:${port}` }))
      vi.stubGlobal('getRouterParam', () => 'tasks')

      const { default: handler } = yield* Effect.promise(() => import('./routes/v1/[...path]'))

      const response = yield* Effect.promise(() =>
        // SAFETY: the handler reads only `event.node.req`, and the router param and runtime config stubbed above.
        handler({
          node: { req: { url: '/v1/tasks', method: 'GET', rawHeaders: ['accept-encoding', 'gzip, br'] } }
        } as never)
      )

      expect(response.headers.get('content-encoding')).toBeNull()
      expect(yield* Effect.promise(() => response.json())).toEqual(body)
    }).pipe(Effect.scoped)
  )
})
