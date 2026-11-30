import { agent, defineLoop } from '@kitman-sh/sdk/loop'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { Activity } from 'effect/workflow'

const writer = agent('writer')

const Text = Schema.Struct({ text: Schema.String })

/** Reads its Secret through `Config` and has an agent write with the Secret in its sandbox. */
export default defineLoop({
  id: 'reader',
  title: 'Reader',
  input: Schema.Struct({}),
  output: Text,
  agents: { writer: 'writer' },
  checkout: 'none',
  capabilities: ['agent_work'],
  secrets: ['RELAY_TOKEN'],
  run: () =>
    Effect.gen(function* () {
      const token = yield* Config.Redacted('RELAY_TOKEN')

      const prompt = yield* Activity.make({
        name: 'prepare',
        success: Schema.String,
        execute: Effect.succeed(`The token has ${Redacted.value(token).length} characters`)
      })

      return yield* writer('write', { prompt, output: Text, secrets: ['RELAY_TOKEN'] })
    })
})
