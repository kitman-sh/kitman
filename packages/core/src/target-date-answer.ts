import * as Schema from 'effect/Schema'
import { isDate } from './schema'

const moving = 'Move the target date to '

/** The option of a deadline Question that moves the Mission's target date to `date`. */
export const moveTargetDateOption = (date: string) => `${moving}${date}`

const isCalendarDay = Schema.is(Schema.String.check(isDate))

/** The new target date a deadline Question's answer names: that option with any date, or the date alone. */
export const targetDateAnswered = (answer: string) => {
  const words = answer.trim()
  const date = words.toLowerCase().startsWith(moving.toLowerCase()) ? words.slice(moving.length).trim() : words

  return isCalendarDay(date) ? date : undefined
}

export const notAppliedPrefix = 'Not applied: '

/** Why Kitman could not carry a Question's answer out, as its `resolutionOutcome` records it. */
export const notAppliedReason = (outcome: string | undefined) =>
  outcome?.startsWith(notAppliedPrefix) === true ? outcome.slice(notAppliedPrefix.length) : undefined
