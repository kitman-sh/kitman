import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'

/** The current time as a JS Date, read from the Effect Clock. */
export const currentDate: Effect.Effect<Date> = Effect.map(DateTime.now, DateTime.toDateUtc)
