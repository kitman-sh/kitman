import * as Schema from 'effect/Schema'

/** How a Step that ran past its time budget spent its time. */
export const StepTime = Schema.Struct({
  /** What its agent had of the budget to work in. */
  workedMillis: Schema.Finite,
  /** What it waited on a person to answer its Questions, whether or not that counted toward the budget. */
  waitedMillis: Schema.Finite
})

export type StepTime = typeof StepTime.Type

const counted = (count: number, unit: string) => (count === 0 ? [] : [`${count} ${unit}${count === 1 ? '' : 's'}`])

/** A duration as a sentence gives it, to the minute: `8 hours 5 minutes`. */
export const timeWords = (millis: number) => {
  const minutes = Math.round(millis / 60_000)

  return minutes === 0
    ? 'under a minute'
    : [...counted(Math.floor(minutes / 60), 'hour'), ...counted(minutes % 60, 'minute')].join(' ')
}

/** Why Kitman fails a Step that ran past its time budget; `time` when it waited on a person. */
export const overranReason = (time: StepTime | undefined) =>
  `The Step ran past its time budget${
    time === undefined
      ? ''
      : ` after ${timeWords(time.workedMillis)} of work and ${timeWords(time.waitedMillis)} waiting on a person`
  }`
