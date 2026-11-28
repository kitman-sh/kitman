import { createHttpProxyServer } from '@anthropic-ai/sandbox-runtime/dist/sandbox/http-proxy.js'
import { createMuxProxyServer } from '@anthropic-ai/sandbox-runtime/dist/sandbox/mux-proxy.js'
import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { connect, createServer, type Server } from 'node:net'
import { lateService, listening, portOf, sendThenRead } from './half-close.test-support'
import { maxFrame, startHalfCloseDecoder, startHalfCloseEncoder } from './half-close-relay'
import { unixSocketsAllowed } from './unix-sockets.test-support'

const closedWithScope = (start: () => Promise<Server>) =>
  Effect.acquireRelease(Effect.promise(start), server => Effect.sync(() => server.close()))

/** Sends `input` through the encoder at `proxy` and the decoder behind it, to a service that answers once input ends. */
const throughRelay = (proxy: string, input: string) =>
  Effect.gen(function* () {
    const servicePort = yield* portOf(yield* lateService)
    const decoder = yield* closedWithScope(() => startHalfCloseDecoder({ port: 0, targetPort: servicePort }))

    const decoderPort = yield* portOf(decoder)
    const encoder = yield* closedWithScope(() => startHalfCloseEncoder({ port: 0, proxy, targetPort: decoderPort }))

    return yield* sendThenRead({ host: '127.0.0.1', port: yield* portOf(encoder) }, input)
  })

describe('the half-close relay through srt’s HTTP proxy', () => {
  it.live('carries what the service sends after the client has stopped sending, and all the client sent', () =>
    Effect.gen(function* () {
      const proxy = yield* listening(createHttpProxyServer({ filter: () => true }))
      const proxyUrl = `http://127.0.0.1:${yield* portOf(proxy)}`
      const large = `${'x'.repeat(1_000_000)}end`

      expect(yield* throughRelay(proxyUrl, 'job')).toBe('output of job')
      expect(yield* throughRelay(proxyUrl, large)).toBe(`output of ${large}`)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

// srt's front-end closes a connection once its client has stopped sending; its HTTP side listens on a Unix socket.
describe.skipIf(!unixSocketsAllowed)('the half-close relay through srt’s proxy front-end', () => {
  it.live('carries what the service sends after the client has stopped sending', () =>
    Effect.gen(function* () {
      const mux = createMuxProxyServer({
        httpServer: createHttpProxyServer({ filter: () => true }),
        handleSocksConnection: socket => socket.destroy()
      })

      yield* Effect.acquireRelease(
        Effect.promise(() => mux.listenHttpBackend()),
        () => Effect.promise(() => mux.close())
      )
      const front = yield* listening(mux.server)

      expect(yield* throughRelay(`http://127.0.0.1:${yield* portOf(front)}`, 'job')).toBe('output of job')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('the half-close relay’s decoder', () => {
  it.live('closes a connection whose frame is longer than the encoder ever sends, rather than holding it', () =>
    Effect.gen(function* () {
      let received = 0
      const service = yield* listening(createServer(socket => socket.on('data', chunk => (received += chunk.length))))
      const servicePort = yield* portOf(service)
      const decoder = yield* closedWithScope(() => startHalfCloseDecoder({ port: 0, targetPort: servicePort }))
      const decoderPort = yield* portOf(decoder)
      const header = Buffer.alloc(4)

      header.writeUInt32BE(maxFrame + 1)

      const closed = yield* Effect.callback<boolean>(resume => {
        const client = connect({ port: decoderPort, host: '127.0.0.1' }, () => {
          client.write(header)
          client.write(Buffer.alloc(64 * 1024))
        })

        client.on('error', () => undefined)
        client.on('close', () => resume(Effect.succeed(true)))
      }).pipe(Effect.timeout('5 seconds'))

      expect(closed).toBe(true)
      expect(received).toBe(0)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
