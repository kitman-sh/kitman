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

const taskListWords = (tasks: readonly { readonly key: string }[]) => {
  const more = tasks.length - namedTasks

  return `${tasks
    .slice(0, namedTasks)
    .map(task => task.key)
    .join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

export const needingPersonReason = (needingPerson: readonly { readonly key: string }[]) =>
  `${taskListWords(needingPerson)} ${needingPerson.length === 1 ? 'needs a person: its' : 'need a person: their'} Kitman Feedback could not be delivered`

export type ComputedHealth = { readonly health: MissionHealth; readonly reason: string }

/** The Mission's health as it was read, and why. */
export const healthOf = (standing: MissionStanding): ComputedHealth => {
  const { targetDate, parked, needingPerson = [], openTasks } = standing
  const at = timeOf(standing.at)
  const deadline = deadlineOf(standing)
  const left = workLeft(standing)

  if (deadline !== undefined && at >= deadline)
    return { health: 'off_track', reason: `its target date ${targetDate} passed before it was completed` }

  if (needingPerson.length > 0) return { health: 'at_risk', reason: needingPersonReason(needingPerson) }

  if (parked.length > 0) return { health: 'at_risk', reason: `the PM parked ${taskListWords(parked)}` }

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

/** Days past the forecast a new target date leaves for work that takes longer than its median. */
const slackDays = 7

export type DeadlineRisk = {
  readonly targetDate: string
  readonly reason: string
  readonly passed: boolean
  readonly openTasks: number
  /** How many of its open Tasks finish by the target date, one median lead time each. */
  readonly fitting: number
  /** The day the forecast leaves room by. */
  readonly moveTo: string
}

/** How an active Mission's forecast passes its target date; none while it does not, whatever the PM parked. */
export const deadlineRiskOf = (standing: MissionStanding): DeadlineRisk | undefined => {
  const { targetDate, openTasks, status } = standing
  const deadline = deadlineOf(standing)

  if (status !== 'active' || targetDate === undefined || deadline === undefined) return undefined

  const at = timeOf(standing.at)
  const left = workLeft(standing) ?? 0

  if (at + left < deadline) return undefined

  const passed = at >= deadline

  return {
    targetDate,
    reason: healthOf({ ...standing, parked: [], needingPerson: [] }).reason,
    passed,
    openTasks,
    fitting: passed ? 0 : Math.ceil(((deadline - at) * openTasks) / left) - 1,
    moveTo: dayOf(at + left + slackDays * dayMs)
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
