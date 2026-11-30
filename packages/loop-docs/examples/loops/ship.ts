import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { ask, claim, defineLoop, first, runDeploy, step, waitFor } from '@kitman-sh/sdk/loop'

export class Shipped extends Schema.TaggedClass<Shipped>()('Shipped', { status: Schema.String }) {}

// #region claim
/** Deploys `tag`, one Run at a time per target. */
export const shipped = step('shipped', {
  payload: { tag: Schema.String, target: Schema.String },
  success: Shipped,
  run: ({ tag, target }) =>
    Effect.gen(function* () {
      yield* claim('turn', { resource: `deploy:${target}` })
      const { status } = yield* runDeploy('deploy', { tag })

      return new Shipped({ status })
    })
})
// #endregion

export default defineLoop({
  id: 'ship',
  title: 'Ship',
  input: Schema.Struct({ tag: Schema.String, changeRequestId: Schema.String }),
  output: Schema.Struct({ status: Schema.String }),
  agents: {},
  checkout: 'none',
  capabilities: ['ask', 'claim', 'publish_release'],
  run: ({ tag, changeRequestId }) =>
    Effect.gen(function* () {
      // #region first
      const gate = yield* first('gate', {
        approved: waitFor('approved', {
          event: 'change_request.approval',
          filter: { changeRequestId },
          timeout: '1 day'
        }),
        answered: ask('ship', {
          prompt: `Ship ${tag} without an approval?`,
          options: ['Ship', 'Wait'],
          recommended: 'Wait',
          recommendationReason: 'An approval is on the way.'
        })
      })

      if (gate._tag === 'answered' && gate.value === 'Wait') return { status: 'waiting' }
      // #endregion

      const { status } = yield* shipped({ tag, target: 'production' })

      return { status }
    }).pipe(Effect.catchTag('WaitTimedOut', () => Effect.succeed({ status: 'timed_out' })))
})
