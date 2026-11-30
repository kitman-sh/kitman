import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'

/** A JS Date for a timestamp, epoch milliseconds, or Date; throws on an unparseable input. */
export function toDate(input: DateTime.DateTime.Input): Date {
  return DateTime.toDateUtc(DateTime.makeUnsafe(input))
}

/** A JS Date for a timestamp, epoch milliseconds, or Date; undefined when the input does not parse. */
export function parseDate(input: DateTime.DateTime.Input): Date | undefined {
  return Option.getOrUndefined(Option.map(DateTime.make(input), DateTime.toDateUtc))
}

/** The ISO-8601 UTC form of a timestamp, epoch milliseconds, or Date. */
export function toIso(input: DateTime.DateTime.Input): string {
  return DateTime.formatIso(DateTime.makeUnsafe(input))
}

/** Epoch milliseconds for a timestamp, epoch milliseconds, or Date. */
export function toEpochMillis(input: DateTime.DateTime.Input): number {
  return DateTime.toEpochMillis(DateTime.makeUnsafe(input))
}

/** The current time as a JS Date, read from the Effect Clock. */
export const currentDate: Effect.Effect<Date> = Effect.map(DateTime.now, DateTime.toDateUtc)

/** The wall-clock time for code outside an Effect (library callbacks); Effect code reads the Clock instead. */
export function wallClockDate(): Date {
  return DateTime.toDateUtc(DateTime.nowUnsafe())
}

/** Wall-clock epoch milliseconds for code outside an Effect; Effect code reads the Clock instead. */
export function wallClockMillis(): number {
  return DateTime.toEpochMillis(DateTime.nowUnsafe())
}

export const earlierDate = (one: Date, other: Date) => (other < one ? other : one)
