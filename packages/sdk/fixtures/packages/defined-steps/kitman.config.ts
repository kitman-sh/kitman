import { defineKit, defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { green } from './steps/green'

const pipeline = (head: string) => ({ type: 'change_request.pipeline', payload: { status: 'success', head } })

const land = defineLoop({
  id: 'land',
  title: 'Land',
  input: Schema.Struct({}),
  output: Schema.Struct({ heads: Schema.Array(Schema.String) }),
  agents: {},
  checkout: 'none',
  capabilities: [],
  run: () =>
    Effect.gen(function* () {
      const heads: string[] = []

      for (let round = 0; round < 3; round++) heads.push((yield* green({ changeRequest: 'cr-1' })).head)

      return { heads }
    }),
  checks: [
    {
      name: 'three rounds',
      script: {
        input: {},
        events: {
          'green/pipeline': pipeline('a'),
          'green#2/pipeline': pipeline('b'),
          'green#3/pipeline': pipeline('c')
        }
      }
    }
  ]
})

export default defineKit({ loops: [land] })
