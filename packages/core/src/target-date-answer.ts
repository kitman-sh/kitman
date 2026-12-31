import * as Schema from 'effect/Schema'
import { decodeJsonStringOption } from './json'
import { isDate } from './schema'

const moving = 'Move the target date to '

const movingOptionPrefix = 'move_to_'

/** The option of a deadline Question that moves the Mission's target date to `date`. */
export const moveTargetDateOption = (date: string) => `${moving}${date}`

/** The decision option id of a deadline Question that moves the Mission's target date to `date`. */
export const moveTargetDateOptionId = (date: string) => `${movingOptionPrefix}${date}`

const isCalendarDay = Schema.is(Schema.String.check(isDate))

const isString = Schema.is(Schema.String)

const isTargetDateObject = Schema.is(Schema.Struct({ targetDate: Schema.String }))

/**
 * The new target date a deadline Question's answer names: the legacy option with any date, the decision option id
 * `move_to_YYYY-MM-DD`, the date alone, or a JSON-encoded date string or `{ targetDate }` object.
 */
export const targetDateAnswered = (answer: string) => {
  const words = answer.trim()

  if (words.startsWith(movingOptionPrefix)) {
    const date = words.slice(movingOptionPrefix.length)

    return isCalendarDay(date) ? date : undefined
  }

  const parsed = decodeJsonStringOption(words)

  if (parsed._tag === 'Some') {
    if (isString(parsed.value)) return isCalendarDay(parsed.value.trim()) ? parsed.value.trim() : undefined

    if (isTargetDateObject(parsed.value)) {
      const date = parsed.value.targetDate.trim()

      return isCalendarDay(date) ? date : undefined
    }
  }

  const date = words.toLowerCase().startsWith(moving.toLowerCase()) ? words.slice(moving.length).trim() : words

  return isCalendarDay(date) ? date : undefined
}

export const notAppliedPrefix = 'Not applied: '

/** Why Kitman could not carry a Question's answer out, as its `resolutionOutcome` records it. */
export const notAppliedReason = (outcome: string | undefined) =>
  outcome?.startsWith(notAppliedPrefix) === true ? outcome.slice(notAppliedPrefix.length) : undefined
