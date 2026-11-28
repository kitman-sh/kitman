import * as Schema from 'effect/Schema'
import { Id } from './common'

const RunnerOpaqueInteractionReference = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(240),
  Schema.isPattern(new RegExp('^[A-Za-z0-9][A-Za-z0-9._:-]{0,239}$', 'u'))
)

/** Safe Cloud-visible handle; local Herdr transport identifiers never fit this contract. */
const RunnerInteractionReference = Schema.Struct({
  backend: Schema.Literal('herdr'),
  interactionRef: RunnerOpaqueInteractionReference
})

type RunnerInteractionReference = (typeof RunnerInteractionReference)['Type']

export const RunnerExecutionRouting = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal('background'),
    requestedByUserId: Schema.optionalKey(Id)
  }),
  Schema.Struct({
    mode: Schema.Literal('foreground'),
    requestedByUserId: Id,
    targetPersonalRunnerId: Id,
    interaction: Schema.Literal('observable')
  })
])

export type RunnerExecutionRouting = (typeof RunnerExecutionRouting)['Type']
