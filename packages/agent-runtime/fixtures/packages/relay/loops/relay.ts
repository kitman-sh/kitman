import { agent, defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Activity } from 'effect/workflow'

const writer = agent('writer')

const Text = Schema.Struct({ text: Schema.String })

/** Prepares a prompt, then has an agent write; `hold` never finishes preparing and `exit` dies while preparing. */
export default defineLoop({
  id: 'relay',
  title: 'Relay',
  input: Schema.Struct({ mode: Schema.Literals(['write', 'hold', 'exit']) }),
  output: Text,
  agents: { writer: 'writer' },
  checkout: 'none',
  capabilities: ['agent_work'],
  run: ({ mode }) =>
    Effect.gen(function* () {
      const prompt = yield* Activity.make({
        name: 'prepare',
        success: Schema.String,
        execute: Effect.gen(function* () {
          if (mode === 'hold') return yield* Effect.never

          if (mode === 'exit') return process.exit(3)

          return 'write the text'
        })
      })

      return yield* writer('write', { prompt, output: Text })
    })
})
