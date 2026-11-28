import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as net from 'node:net'

/** srt on Linux refuses Unix sockets, so a test run in it cannot serve one. */
export const unixSocketsAllowed = await Effect.runPromise(
  Effect.gen(function* () {
    const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'kpg-probe-' })

    return yield* Effect.callback<boolean>(resume => {
      const server = net.createServer()

      server.once('error', () => resume(Effect.succeed(false)))
      server.listen(`${dir}/probe.sock`, () => server.close(() => resume(Effect.succeed(true))))
    })
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
)
