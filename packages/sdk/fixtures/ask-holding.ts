import { ask, defineKit, defineLoop } from '@kitman-sh/sdk/loop'
import { runKit } from '@kitman-sh/sdk/program'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

/** A Kit's program whose one Loop asks a decision that holds the Task its input names, and returns the chosen option. */
const holding = defineLoop({
  id: 'decide',
  title: 'Decide',
  input: Schema.Struct({ holds: Schema.String }),
  output: Schema.Struct({ chosen: Schema.Literals(['merge', 'wait']) }),
  agents: {},
  checkout: 'none',
  capabilities: ['ask'],
  run: ({ holds }) =>
    Effect.map(
      ask('merge', {
        question: 'Merge the change?',
        options: [
          { id: 'merge', label: 'Merge it', consequence: 'The change lands.' },
          { id: 'wait', label: 'Wait', consequence: 'Nothing lands.' }
        ],
        recommendation: { option: 'merge', why: 'The checks pass.' },
        holds: [holds]
      }),
      chosen => ({ chosen })
    )
})

runKit(defineKit({ loops: [holding] }), { name: 'ask-holding', version: '1.0.0' }, [])
