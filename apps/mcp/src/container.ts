import * as Effect from 'effect/Effect'
import { loadMcpConfig, startMcpServer, type LoadedMcpConfig, type StartMcpServerHandle } from './index'
import { runMcpEffect, type McpPlatform } from './platform'

type SignalTarget = {
  readonly on: (event: 'SIGTERM', handler: () => Promise<void>) => void
  readonly off: (event: 'SIGTERM', handler: () => Promise<void>) => void
}

type StartupError = { readonly name: string; readonly message: string }

type StartMcpContainerOptions = {
  readonly exit?: (code: number) => void
  readonly loadConfig?: Effect.Effect<LoadedMcpConfig, StartupError, McpPlatform>
  readonly signals?: SignalTarget
  readonly startServer?: (config: LoadedMcpConfig) => Effect.Effect<StartMcpServerHandle, StartupError, McpPlatform>
}

export const startMcpContainer = Effect.fn('startMcpContainer')(function* (options: StartMcpContainerOptions = {}) {
  const config = yield* options.loadConfig ?? loadMcpConfig()
  const handle = yield* (options.startServer ?? startMcpServer)(config)
  const signals = options.signals ?? process
  const exit = options.exit ?? (code => process.exit(code))
  let closed = false

  const close = Effect.suspend(() => {
    if (closed) return Effect.void
    closed = true
    signals.off('SIGTERM', onTerminate)

    return handle.close
  })

  const run = Effect.runPromiseWith(yield* Effect.context<never>())

  const onTerminate = () => run(close).then(() => exit(0))

  signals.on('SIGTERM', onTerminate)

  return { close } satisfies StartMcpServerHandle
})

if (import.meta.main) {
  runMcpEffect(startMcpContainer()).catch((error: Error) => {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  })
}
