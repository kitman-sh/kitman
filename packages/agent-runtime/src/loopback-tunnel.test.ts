import { createHttpProxyServer } from '@anthropic-ai/sandbox-runtime/dist/sandbox/http-proxy.js'
import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { runCommand } from './command'
import { freePort, lateService, listening, portOf, sendThenRead } from './half-close.test-support'
import { loopbackSocketForwarder, srtLoopbackTunnel } from './loopback-tunnel'
import { unixSocketsAllowed } from './unix-sockets.test-support'

const socatInstalled = await Effect.runPromise(
  runCommand('socat', ['-V']).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
    Effect.provide(BunServices.layer)
  )
)

describe.skipIf(!unixSocketsAllowed)('loopbackSocketForwarder', () => {
  it.live('carries what the service sends after the client has stopped sending', () =>
    Effect.gen(function* () {
      const dir = yield* loopbackSocketForwarder(yield* portOf(yield* lateService), 'service.sock')

      expect(yield* sendThenRead({ path: `${dir}/service.sock` }, 'job')).toBe('output of job')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe.skipIf(!socatInstalled)('srtLoopbackTunnel through srt’s proxy', () => {
  it.live('carries what the service sends after the check has stopped sending', () =>
    Effect.gen(function* () {
      const service = yield* lateService
      const proxy = yield* listening(createHttpProxyServer({ filter: () => true }))
      const listenPort = yield* freePort

      const tunnel = srtLoopbackTunnel({
        service: 'test service',
        hostPort: yield* portOf(service),
        listenPort,
        probe: 'printf ping',
        read: 'cat',
        answers: 'OK'
      })

      const output = yield* runCommand(
        'sh',
        ['-c', tunnel, 'tunnel', `printf job | socat -t 5 - TCP:127.0.0.1:${listenPort}`],
        { env: { HTTP_PROXY: `http://127.0.0.1:${yield* portOf(proxy)}` }, timeout: '30 seconds' }
      )

      expect(output).toBe('output of job')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
