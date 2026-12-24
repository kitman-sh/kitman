import * as Schema from 'effect/Schema'

export class RunNotFound extends Schema.TaggedError<RunNotFound>()('RunNotFound', { message: Schema.String }) {}

export class IntentNotAmendable extends Schema.TaggedError<IntentNotAmendable>()('IntentNotAmendable', {
  message: Schema.String
}) {}

export class NotDeliveryOwner extends Schema.TaggedError<NotDeliveryOwner>()('NotDeliveryOwner', {
  message: Schema.String
}) {}

export class IntentChanged extends Schema.TaggedError<IntentChanged>()('IntentChanged', {
  message: Schema.String
}) {}

export class StandingConstraintNotFound extends Schema.TaggedError<StandingConstraintNotFound>()(
  'StandingConstraintNotFound',
  { message: Schema.String }
) {}

/** No Harness the judge Agent's routing chose can run a Judgement; the message names the rule that chose them. */
export class JudgeUnlaunchable extends Schema.TaggedError<JudgeUnlaunchable>()('JudgeUnlaunchable', {
  message: Schema.String
}) {}

export class DriftReportNotFound extends Schema.TaggedError<DriftReportNotFound>()('DriftReportNotFound', {
  message: Schema.String
}) {}
