import { createServer, type Server, type Socket } from 'node:net'
import * as Effect from 'effect/Effect'

/** An SSH_AGENT_IDENTITIES_ANSWER of one key, whose blob and comment are `k` and `c`. */
export const oneKey = Uint8Array.from([0, 0, 0, 15, 12, 0, 0, 0, 1, 0, 0, 0, 1, 107, 0, 0, 0, 1, 99])

export const noKeys = Uint8Array.from([0, 0, 0, 5, 12, 0, 0, 0, 0])

/** An SSH agent at the socket `path` until its scope closes, which answers each connection's request with `answer`. */
export const fakeSshAgent = (path: string, answer: (socket: Socket) => void) =>
  Effect.acquireRelease(
    Effect.callback<Server, Error>(resume => {
      const server = createServer(socket => {
        socket.on('error', () => undefined)
        socket.once('data', () => answer(socket))
      })

      server.once('error', error => resume(Effect.fail(error)))
      server.listen(path, () => resume(Effect.succeed(server)))
    }),
    server => Effect.sync(() => void server.close())
  )
