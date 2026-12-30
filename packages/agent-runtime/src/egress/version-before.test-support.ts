import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a server of the test's own on a Unix socket
import { createServer, request } from 'node:http'

/**
 * Hands what is asked on `socket` to the Egress whose control socket is `egress`, but for `/version`. That answers
 * `control` or, left out, as an Egress did from before it named its version: it knew no such path.
 */
export const controlSocketOfVersion = (options: {
  readonly socket: string
  readonly egress: string
  readonly control?: number
  readonly swapsSecrets?: boolean
}) =>
  Effect.acquireRelease(
    Effect.callback<() => void>(resume => {
      const { socket, egress, control, swapsSecrets } = options

      const server = createServer((asked, response) => {
        if (asked.url === '/version') {
          response.writeHead(control === undefined ? 404 : 200, { connection: 'close' })
          response.end(
            control === undefined ? 'there is no such path' : encodeUnknownJsonStringSync({ control, swapsSecrets })
          )

          return
        }

        asked.pipe(
          request({ socketPath: egress, method: asked.method, path: asked.url, headers: asked.headers }, answer => {
            response.writeHead(answer.statusCode ?? 500, { connection: 'close' })
            answer.pipe(response)
          })
        )
      })

      server.listen(socket, () => resume(Effect.succeed(() => server.close())))
    }),
    close => Effect.sync(close)
  )
