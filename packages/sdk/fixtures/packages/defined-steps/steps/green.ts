import { step, waitFor } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'

export class Green extends Schema.TaggedClass<Green>()('Green', { head: Schema.String }) {}

export class PipelineFailed extends Schema.TaggedError<PipelineFailed>()('PipelineFailed', {
  head: Schema.String
}) {}

export const green = step('green', {
  payload: { changeRequest: Schema.String.annotate({ description: 'The ChangeRequest to wait for' }) },
  success: Green,
  error: PipelineFailed,
  run: ({ changeRequest }) =>
    Effect.gen(function* () {
      const event = yield* waitFor('pipeline', {
        event: 'change_request.pipeline',
        filter: { changeRequestId: changeRequest },
        timeout: '1 hour'
      })

      const head = Predicate.isString(event.payload.head) ? event.payload.head : ''

      return event.payload.status === 'success' ? new Green({ head }) : yield* new PipelineFailed({ head })
    })
})
