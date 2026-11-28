import { defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

const Paths = Schema.Array(Schema.String)

const succeeds = <A>(act: () => Promise<A>) =>
  Effect.promise(() =>
    act().then(
      () => true,
      () => false
    )
  )

/** Reports which of its input's paths it could read and write, and whether `TMPDIR` is writable. */
export default defineLoop({
  id: 'prober',
  title: 'Prober',
  input: Schema.Struct({ read: Paths, write: Paths }),
  output: Schema.Struct({
    read: Schema.Record(Schema.String, Schema.Boolean),
    write: Schema.Record(Schema.String, Schema.Boolean),
    tmpdir: Schema.Boolean
  }),
  agents: {},
  checkout: 'none',
  capabilities: [],
  run: ({ read, write }) =>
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
        tmpdir: yield* succeeds(() => Bun.write(`${tmpdir}/probe`, 'probe'))
      }
    })
})
