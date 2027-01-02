import * as Schema from 'effect/Schema'

/** The longest reason Kitman takes with a PM's decision. */
export const reasonChars = 500

export const clipped = (reason: string, chars = reasonChars) =>
  reason.length <= chars ? reason : `${reason.slice(0, chars - 1)}…`

export const Reason = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(reasonChars))
