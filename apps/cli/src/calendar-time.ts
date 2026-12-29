const TimePattern = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?(Z|[+-]\d{2}:\d{2})?$/i

/** A calendar time such as 2026-10-16T09:00, local unless it names a zone; none for one no calendar has. */
export const timeOf = (given: string) => {
  const match = TimePattern.exec(given.trim())

  if (match === null) return undefined

  const [year = 0, month = 0, day = 0, hour, minute, second] = match.slice(1, 7).map(part => Number(part ?? 0))
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0

  if (day < 1 || day > days) return undefined

  if ((hour ?? 0) > 23 || (minute ?? 0) > 59 || (second ?? 0) > 59) return undefined

  const time = Date.parse(match[4] === undefined ? `${given.trim()}T00:00` : given.trim())

  return Number.isNaN(time) ? undefined : time
}
