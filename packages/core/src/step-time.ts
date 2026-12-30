import * as Schema from 'effect/Schema'

/** How a Step that ran past its time budget spent its time. */
export const StepTime = Schema.Struct({
  /** What its agent had of the budget to work in. */
  workedMillis: Schema.Finite,
  /** What it waited on a person to answer its Questions, whether or not that counted toward the budget. */
  waitedMillis: Schema.Finite,
  /** What of the budget it waited on answers from no person: a PM, an agent, a default, or none before it asked again. */
  otherWaitMillis: Schema.optionalKey(Schema.Finite)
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

/** How the time was spent, as a sentence gives it: `3 minutes of work and 42 minutes waiting on a person`. */
export const spentWords = ({ workedMillis, waitedMillis, otherWaitMillis = 0 }: StepTime) => {
  const waits = [
    ...(waitedMillis === 0 ? [] : [`${timeWords(waitedMillis)} waiting on a person`]),
    ...(otherWaitMillis === 0 ? [] : [`${timeWords(otherWaitMillis)} waiting on other answers`])
  ]

  const last = waits.pop()
  const work = `${timeWords(workedMillis)} of work`

  return last === undefined ? work : `${[work, ...waits].join(', ')} and ${last}`
}

/** Why Kitman fails a Step that ran past its time budget; `time` when it waited on an answer. */
export const overranReason = (time: StepTime | undefined) =>
  `The Step ran past its time budget${time === undefined ? '' : ` after ${spentWords(time)}`}`
