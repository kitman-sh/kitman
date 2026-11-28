import { ask, defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Activity, DurableClock } from 'effect/workflow'

/** The smallest program Loop: an Activity of its own, a Question and a durable sleep. */
export const hello = defineLoop({
  id: 'hello',
  title: 'Hello',
  input: Schema.Struct({ name: Schema.String, napSeconds: Schema.optional(Schema.Finite) }),
  output: Schema.Struct({ greeting: Schema.String, mood: Schema.String }),
  agents: {},
  checkout: 'none',
  capabilities: ['ask'],
  run: ({ name, napSeconds }) =>
    Effect.gen(function* () {
      const greeting = yield* Activity.make({
        name: 'greet',
        success: Schema.String,
        execute: Effect.as(Effect.logInfo('hello_greeted', name), `Hello, ${name}`)
      })

      const mood = yield* ask('mood', {
        prompt: `${greeting}. How are you?`,
        options: ['good', 'tired'],
        recommended: 'good',
        recommendationReason: 'The greeting went through.',
        default: null
      })

      yield* DurableClock.sleep({ name: 'nap', duration: `${napSeconds ?? 2} seconds`, inMemoryThreshold: 0 })

      return { greeting, mood }
    })
})
