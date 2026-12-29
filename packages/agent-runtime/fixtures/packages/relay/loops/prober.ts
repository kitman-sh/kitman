import { defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { connect } from 'node:net'

const Paths = Schema.Array(Schema.String)

const Server = Schema.Struct({ host: Schema.String, port: Schema.Int })

/** The first line an HTTP server answers with, over a socket, which the SDK holds to no declared hosts. */
const answerOf = ({ host, port }: typeof Server.Type) =>
  Effect.callback<string>(resume => {
    const socket = connect({ host, port })
    socket.setTimeout(10_000, () => resume(Effect.succeed('no answer')))
    socket.on('error', () => resume(Effect.succeed('no answer')))
    socket.on('close', () => resume(Effect.succeed('no answer')))
    socket.on('data', data => resume(Effect.succeed(data.toString().split('\r\n')[0] ?? '')))
    socket.write(`GET / HTTP/1.1\r\nHost: ${host}:${port}\r\nConnection: close\r\n\r\n`)

    return Effect.sync(() => void socket.destroy())
  })

const succeeds = <A>(act: () => Promise<A>) =>
  Effect.promise(() =>
    act().then(
      () => true,
      () => false
    )
  )

/** Reports which of its input's paths it could read and write, whether `TMPDIR` is writable, and what servers answer. */
export default defineLoop({
  id: 'prober',
  title: 'Prober',
  input: Schema.Struct({ read: Paths, write: Paths, ask: Schema.optionalKey(Schema.Array(Server)) }),
  output: Schema.Struct({
    read: Schema.Record(Schema.String, Schema.Boolean),
    write: Schema.Record(Schema.String, Schema.Boolean),
    tmpdir: Schema.Boolean,
    answers: Schema.Record(Schema.String, Schema.String)
  }),
  agents: {},
  checkout: 'none',
  capabilities: [],
  run: ({ read, write, ask = [] }) =>
    Effect.gen(function* () {
      const tmpdir = yield* Effect.sync(() => Bun.env.TMPDIR)

      return {
        read: Object.fromEntries(
          yield* Effect.forEach(read, path =>
            Effect.map(
              succeeds(() => Bun.file(path).bytes()),
              ok => [path, ok] as const
            )
          )
        ),
        write: Object.fromEntries(
          yield* Effect.forEach(write, path =>
            Effect.map(
              succeeds(() => Bun.write(path, 'probe')),
              ok => [path, ok] as const
            )
          )
        ),
        tmpdir: yield* succeeds(() => Bun.write(`${tmpdir}/probe`, 'probe')),
        answers: Object.fromEntries(
          yield* Effect.forEach(ask, server => Effect.map(answerOf(server), answer => [server.host, answer] as const))
        )
      }
    })
})
