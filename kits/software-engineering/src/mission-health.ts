import type { MissionHealth, MissionStanding } from '@kitman-sh/sdk/loop'
import * as DateTime from 'effect/DateTime'

const dayMs = 24 * 60 * 60 * 1000

const namedTasks = 5

export const healthWords = { on_track: 'on track', at_risk: 'at risk', off_track: 'off track' } as const

const dayOf = (time: number) => DateTime.formatIsoDateUtc(DateTime.makeUnsafe(time))

const timeOf = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso))

/** When the Mission's target date ends, in UTC; none for a completed Mission, which time alone no longer changes. */
const deadlineOf = ({ status, targetDate }: MissionStanding) =>
  status === 'completed' || targetDate === undefined ? undefined : timeOf(`${targetDate}T00:00:00.000Z`) + dayMs

/** How long the open Tasks still take, one median lead time each; none without a completed Task to go by. */
const workLeft = ({ leadTimes, openTasks }: MissionStanding) => {
  const leadTime = leadTimes.mission ?? leadTimes.teams

  return leadTime === undefined ? undefined : openTasks * leadTime
}

const parkedWords = (parked: MissionStanding['parked']) => {
  const more = parked.length - namedTasks

  return `${parked
    .slice(0, namedTasks)
    .map(task => task.key)
    .join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

export type ComputedHealth = { readonly health: MissionHealth; readonly reason: string }

/** The Mission's health as it was read, and why. */
export const healthOf = (standing: MissionStanding): ComputedHealth => {
  const { targetDate, parked, openTasks } = standing
  const at = timeOf(standing.at)
  const deadline = deadlineOf(standing)
  const left = workLeft(standing)

  if (deadline !== undefined && at >= deadline)
    return { health: 'off_track', reason: `its target date ${targetDate} passed before it was completed` }

  if (parked.length > 0) return { health: 'at_risk', reason: `the PM parked ${parkedWords(parked)}` }

  if (deadline !== undefined && left !== undefined) {
    const forecast = `${openTasks} open ${openTasks === 1 ? 'Task' : 'Tasks'} at the median lead time finish on ${dayOf(at + left)}`

    return at + left >= deadline
      ? { health: 'at_risk', reason: `${forecast}, past its target date ${targetDate}` }
      : { health: 'on_track', reason: `${forecast}, by its target date ${targetDate}` }
  }

  return {
    health: 'on_track',
    reason:
      deadline === undefined ? 'no Task is parked' : `no Task is parked and its target date ${targetDate} is ahead`
  }
}

/** The next moment its health would change with nothing else happening, as `nextEvents` takes `until`; none when it would not. */
export const nextHealthChange = (standing: MissionStanding) => {
  const deadline = deadlineOf(standing)

  if (deadline === undefined) return undefined

  const at = timeOf(standing.at)
  const ahead = [deadline, deadline - (workLeft(standing) ?? 0)].filter(time => time > at)

  return ahead.length === 0 ? undefined : DateTime.formatIso(DateTime.makeUnsafe(Math.min(...ahead)))
}
