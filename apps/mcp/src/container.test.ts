import { McpPlatformLive } from './platform'
import * as Effect from 'effect/Effect'
import { expect, it } from '@effect/vitest'
import { startMcpContainer } from './container'

it.effect('closes the MCP server when the container receives SIGTERM', () =>
  Effect.gen(function* () {
    let signalHandler: (() => void | Promise<void>) | undefined
    let closes = 0
    let exitCode: number | undefined

    yield* startMcpContainer({
      loadConfig: Effect.succeed({
        apiUrl: 'https://api.kitman.dev',
        credentialName: 'container',
        credential: { agentId: 'agent-1', privateKeyJwk: { kty: 'OKP' }, publicKeyJwk: { kty: 'OKP' } }
      }),
      startServer: () => Effect.succeed({ close: Effect.sync(() => void closes++) }),
      signals: {
        on: (_signal, handler) => {
          signalHandler = handler
        },
        off: () => undefined
      },
      exit: code => {
        exitCode = code
      }
    })

    yield* Effect.promise(() => Promise.resolve(signalHandler?.()))

    expect(closes).toBe(1)
    expect(exitCode).toBe(0)
  }).pipe(Effect.provide(McpPlatformLive))
)
