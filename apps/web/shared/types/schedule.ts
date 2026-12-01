import type { ScheduleRule, ScheduleVersion } from '@kitman/core'

const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

const pad = (value: number) => String(value).padStart(2, '0')

const wallClock = (instant: Date, timeZone: string) => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23'
    })
      .formatToParts(instant)
      .map(part => [part.type, part.value])
  )

  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    weekday: weekdays.findIndex(name => name === parts.weekday)
  }
}

/** The instant a wall-clock time in `timeZone` falls on. */
const instantAt = (
  timeZone: string,
  date: { year: number; month: number; day: number },
  hour: number,
  minute: number
) => {
  const asUtc = Date.UTC(date.year, date.month - 1, date.day, hour, minute)

  const offsetAt = (at: number) => {
    const local = wallClock(new Date(at), timeZone)

    return Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute) - at
  }

  return new Date(asUtc - offsetAt(asUtc - offsetAt(asUtc)))
}

type CalendarRule = Exclude<ScheduleRule, { readonly cron: string }>

/** The next seven calendar dates in `timeZone`, from today there. */
const weekOfDates = (now: Date, timeZone: string) => {
  const today = wallClock(now, timeZone)

  return Array.from({ length: 7 }, (_, offset) => {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + offset))

    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      weekday: date.getUTCDay()
    }
  })
}

/** A calendar rule's next week of fires, read at `timeZone`, as its days and times there. */
const calendarLabel = (rule: CalendarRule, ruleZone: string, now: Date, timeZone: string) => {
  const fires = weekOfDates(now, ruleZone)
    .filter(date => rule.frequency === 'daily' || (rule.daysOfWeek ?? []).includes(date.weekday))
    .map(date => wallClock(instantAt(ruleZone, date, rule.hour, rule.minute), timeZone))
    .map(fire => ({ weekday: fire.weekday, time: `${pad(fire.hour)}:${pad(fire.minute)}` }))

  if (rule.frequency === 'daily') return `daily at ${fires[0]?.time ?? '–'}`

  if (fires.length === 0) return 'weekly on no days'

  fires.sort((left, right) => left.weekday - right.weekday)

  const times = [...new Set(fires.map(fire => fire.time))]

  return times.length === 1
    ? `weekly on ${fires.map(fire => weekdays[fire.weekday]).join(', ')} at ${times[0]}`
    : `weekly on ${fires.map(fire => `${weekdays[fire.weekday]} at ${fire.time}`).join(', ')}`
}

/**
 * A rule as the viewer reads it, in their time zone unless `timeZone` names another, and in UTC for its hover. Cron is
 * read in its own timezone, so it is shown there.
 */
export const scheduleTimes = (
  schedule: { readonly rule: ScheduleRule; readonly timezone: string },
  options: { readonly now: Date; readonly timeZone?: string }
) => {
  const { rule, timezone } = schedule

  if ('cron' in rule) {
    const label = `cron ${rule.cron} in ${timezone}`

    return { shown: label, utc: label }
  }

  const viewerZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone

  try {
    return {
      shown: calendarLabel(rule, timezone, options.now, viewerZone),
      utc: `${calendarLabel(rule, timezone, options.now, 'UTC')} UTC`
    }
  } catch (failure) {
    if (!(failure instanceof RangeError)) throw failure

    const label = `${ruleLabel(rule)} in ${timezone}`

    return { shown: label, utc: label }
  }
}

/** The rule as written, for a timezone Intl does not know. */
const ruleLabel = (rule: CalendarRule) => {
  const time = `${pad(rule.hour)}:${pad(rule.minute)}`

  if (rule.frequency === 'daily') return `daily at ${time}`

  const days = (rule.daysOfWeek ?? []).map(weekday => weekdays[weekday]).join(', ')

  return days === '' ? 'weekly on no days' : `weekly on ${days} at ${time}`
}

export const scheduleRenameBody = (version: ScheduleVersion, name: string) => ({
  workspaceId: version.workspaceId,
  teamId: version.teamId,
  loopId: version.loopId,
  name,
  timezone: version.timezone,
  rule: version.rule,
  misfirePolicy: version.misfirePolicy,
  overlapPolicy: version.overlapPolicy,
  maxCatchUp: version.maxCatchUp,
  status: version.status,
  ...(version.misfireGraceSeconds === undefined ? undefined : { misfireGraceSeconds: version.misfireGraceSeconds }),
  ...(version.input === undefined ? undefined : { input: version.input }),
  ...(version.inputSchemaRef === undefined ? undefined : { inputSchemaRef: version.inputSchemaRef })
})
