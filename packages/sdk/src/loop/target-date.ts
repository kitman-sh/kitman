import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { defineStep } from './host-step'

export { moveTargetDateOption, moveTargetDateOptionId } from '@kitman/core/target-date-answer'

/** The Mission, and the answered deadline Question about it that names its new target date. */
export const MoveTargetDateRequest = Schema.Struct({ missionId: Schema.String, questionId: Schema.String })

export const TargetDateMoved = Schema.TaggedStruct('Moved', { targetDate: Schema.String })

/** Kitman refused the change, and recorded why on the Question as its outcome. */
export const TargetDateNotMoved = Schema.TaggedStruct('NotMoved', { reason: Schema.String })

export const TargetDateMove = Schema.Union([TargetDateMoved, TargetDateNotMoved])

export type TargetDateMove = typeof TargetDateMove.Type

export const MoveTargetDateStep = defineStep({
  id: 'moveTargetDate',
  kind: 'move_target_date',
  capability: undefined,
  request: MoveTargetDateRequest,
  result: TargetDateMove,
  double: () => Effect.succeed(TargetDateMoved.make({ targetDate: '1970-01-01' }))
})

/**
 * Sets the Mission's target date to the one a person answered its PM's deadline Question with, as the Run's Delivery
 * Owner, and nothing else. Where they may no longer, or the target date changed since it was asked about, it is
 * `NotMoved`, recorded on the Question as "Not applied: <reason>". Only the Mission's PM Run or pm-mission Child Run may.
 */
export const moveTargetDate = (name: string, request: typeof MoveTargetDateRequest.Type) =>
  MoveTargetDateStep.step(name, request)
