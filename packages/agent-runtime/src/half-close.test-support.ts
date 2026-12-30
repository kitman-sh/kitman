import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { connect, createServer, type NetConnectOpts, type Server } from 'node:net'

const decodePort = Schema.decodeUnknownEffect(Schema.Struct({ port: Schema.Finite }))

export const portOf = (server: Server) =>
  decodePort(server.address()).pipe(
    Effect.map(({ port }) => port),
    Effect.orDie
  )

/** `server` listening on a free port of `127.0.0.1` or another address of this machine, closed with the scope. */
export const listening = <S extends Server>(server: S, address = '127.0.0.1') =>
  Effect.acquireRelease(
    Effect.callback<S>(resume => {
      server.once('listening', () => resume(Effect.succeed(server)))
      server.once('error', (error: Error) => resume(Effect.die(error)))
      server.listen(0, address)
    }),
    started => Effect.sync(() => started.close())
  )

/** A port of `127.0.0.1` nothing listens on. */
export const freePort = Effect.scoped(Effect.flatMap(listening(createServer()), portOf))

/**
 * A service that answers `ping` with `OK` at once, and any other input only a second after its client has stopped
 * sending, like a gitlab-ci-local job attached by stdin.
 */
export const lateService = Effect.suspend(() => answeringLate(input => (input === 'ping' ? 'OK' : undefined)))

/** A Docker daemon's API like `lateService`, which answers the `_ping` the check's tunnel probes it with at once. */
export const lateDockerDaemon = Effect.suspend(() =>
  answeringLate(input => (input.includes('/_ping') ? 'HTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\nOK' : undefined))
)

const answeringLate = (atOnce: (input: string) => string | undefined) =>
  listening(
    createServer({ allowHalfOpen: true }, socket => {
      let input = ''

      socket.on('data', chunk => {
        input += chunk.toString()

        const answer = atOnce(input)

        if (answer !== undefined) socket.end(answer)
      })
      socket.on('end', () =>
        Effect.runFork(
          Effect.sleep('1 second').pipe(Effect.andThen(Effect.sync(() => void socket.end(`output of ${input}`))))
        )
      )
    })
  )

/** Sends `input` to `target`, stops sending, and reads everything that comes back until the connection closes. */
export const sendThenRead = (target: NetConnectOpts, input: string) =>
  Effect.callback<string>(resume => {
    let received = ''

    const client = connect({ ...target, allowHalfOpen: true }, () => client.end(input))

    client.on('data', chunk => (received += chunk.toString()))
    client.on('close', () => resume(Effect.succeed(received)))
  })
