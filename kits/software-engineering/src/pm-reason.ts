import * as Schema from 'effect/Schema'

/** The longest reason Kitman takes with a PM's decision. */
export const reasonChars = 500

export const clipped = (reason: string) =>
  reason.length <= reasonChars ? reason : `${reason.slice(0, reasonChars - 1)}…`

export const Reason = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(reasonChars))
