import { Atom } from '@effect/atom-vue'
import type { LoopDetail, ProgramLoop, RunList, RunListItem } from '@kitman/core'
import { whenClauseName } from '@kitman/core/browser'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import { innerFamily } from './inner-family'
import { kitmanRuntime, withApi } from './kitman-atoms'
import { runListOptions } from './run-list'
import { elapsed, readableLoopTitle } from './run-page'
import { scheduleTimes } from '~~/shared/types/schedule'

const week = 7 * 24 * 60 * 60_000

const median = (values: readonly number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)

  if (sorted.length === 0) return undefined

  return sorted.length % 2 === 1 ? sorted[middle] : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

/** The week's Run count, successes, Runs waiting on someone, and the median succeeded duration. */
export const loopHealth = (page: Pick<RunList, 'items' | 'next'>, now: Date) => {
  const thisWeek = page.items.filter(({ run }) => now.getTime() - Date.parse(run.createdAt) <= week)
  const succeeded = thisWeek.filter(({ display }) => display.state === 'succeeded')
  const needYou = thisWeek.filter(({ display }) => display.state === 'needs_you').length

  const durations = succeeded.flatMap(({ run }) =>
    run.startedAt === undefined || run.completedAt === undefined
      ? []
      : [Date.parse(run.completedAt) - Date.parse(run.startedAt)]
  )

  const usuallyTakes = median(durations)

  return {
    runs: {
      figure: `${thisWeek.length}${page.next === undefined ? '' : '+'}`,
      label: thisWeek.length === 1 && page.next === undefined ? 'Run this week' : 'Runs this week'
    },
    succeeded: { figure: String(succeeded.length), label: 'succeeded' },
    needYou: { figure: String(needYou), label: needYou === 1 ? 'needs you' : 'need you' },
    ...(usuallyTakes === undefined ? undefined : { usuallyTakes: elapsed(usuallyTakes) })
  }
}

export type LoopHealth = ReturnType<typeof loopHealth>

type WhenClause = NonNullable<LoopDetail['resolved']>['when'][number]

const filterWords = (filter: WhenClause['filter']) =>
  Object.entries(filter ?? {})
    .map(([field, value]) => `${field} ${(Array.isArray(value) ? value : [value]).map(String).join(' or ')}`)
    .join(' and ')

/** A Loop's When Clauses as one sentence, ending with the manual start every Loop has. */
export const startsWhen = (when: readonly WhenClause[]) => {
  if (when.length === 0) return 'Someone starts it.'

  const events = when.map(({ event, filter }, index) => {
    const words = filterWords(filter)

    return `${index === 0 ? 'A' : 'a'} ${event} Event${words === '' ? '' : ` with ${words}`} arrives`
  })

  return `${events.join(', ')}, or someone starts it.`
}

/** Each When Clause with its name, Event and filter in words. */
export const whenClauseItems = (when: readonly WhenClause[]) =>
  when.map(clause => ({ name: whenClauseName(clause), event: clause.event, filter: filterWords(clause.filter) }))

/** Each Input field with its description, and its type, whether it is required and its default in words. */
export const inputFieldItems = (input: NonNullable<LoopDetail['resolved']>['input']) =>
  input.map(field => ({
    name: field.name,
    facts: [
      field.type,
      field.required ? 'required' : 'optional',
      ...(field.default === undefined ? [] : [`default ${JSON.stringify(field.default)}`])
    ].join(', '),
    description: field.description ?? 'No description.'
  }))

const offByWords = { team: 'this Team', workspace: 'the Workspace' } as const

/**
 * A switch for each When Clause a Team's Loop page reads as on or off; an opt-in one is off until the Team turns it on.
 * One an Input Default turns off says so, since it starts no Runs whatever its switch says.
 */
export const whenSwitches = (when: readonly WhenClause[]) =>
  when.flatMap(({ event, filter, optIn, on, offBy, description }) => {
    if (on === undefined) return []
    const words = filterWords(filter)
    const switched = optIn === true ? 'Off until this Team turns it on' : 'On unless this Team turns it off'

    const stopped =
      offBy === undefined ? undefined : `It starts no Runs: it is off for ${offByWords[offBy]} under Input Defaults.`

    const said = description === undefined ? switched : `${description} ${switched}`

    return [
      {
        event,
        label: `Start on ${event}${words === '' ? '' : ` with ${words}`}`,
        description: stopped === undefined ? (description === undefined ? said : `${said}.`) : `${said}. ${stopped}`,
        on
      }
    ]
  })

/** Turns a Loop's When Clause on or off for the Team; its Runs still act for whoever deployed its Kit. */
export const setLoopWhenClauseAtom = kitmanRuntime.fn(
  (input: { readonly teamId: string; readonly loopId: string; readonly event: string; readonly on: boolean }) =>
    withApi(api => api.setLoopWhenClause(input.teamId, input.loopId, { event: input.event, on: input.on }))
)

type OfferedSchedule = NonNullable<NonNullable<LoopDetail['resolved']>['schedule']>

/** The Loop page's Schedule switch, with its times in the viewer's time zone unless `timeZone` names another. */
export const scheduleSwitch = (
  schedule: OfferedSchedule,
  options: { readonly now: Date; readonly timeZone?: string }
) => {
  const { shown, utc } = scheduleTimes(schedule, options)

  const nextAt = (timeZone: string | undefined) =>
    schedule.nextRunAt === undefined
      ? undefined
      : new Intl.DateTimeFormat('en-US', {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          hourCycle: 'h23',
          ...(timeZone === undefined ? undefined : { timeZone })
        }).format(new Date(schedule.nextRunAt))

  const next = nextAt(options.timeZone)

  return {
    label:
      'cron' in schedule.rule
        ? 'Run on its Schedule'
        : schedule.rule.frequency === 'daily'
          ? 'Run every day'
          : 'Run every week',
    on: schedule.on,
    when: shown,
    utc,
    ...(schedule.on && next !== undefined
      ? { nextRun: `Next run ${next}`, nextRunUtc: `Next run ${nextAt('UTC')} UTC` }
      : undefined)
  }
}

/** Turns the Loop's offered Schedule on or off; its scheduled Runs act for the viewer. */
export const setLoopScheduleAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly loopId: string; readonly on: boolean }) =>
    withApi(api => api.setLoopSchedule(input.workspaceId, input.loopId, { on: input.on }))
)

/**
 * The newest Run of each listed Loop, by `<workspace>/<team>/<loops>` with the Loops' ids joined with commas, in the
 * whole Workspace when the team is empty. One family, so the module holds every atom a page has mounted.
 */
export const latestLoopRunsAtom = Atom.family((key: `${string}/${string}/${string}`) => {
  const [workspaceId = '', teamId = '', ...rest] = key.split('/')
  const loops = rest.join('/')

  return kitmanRuntime.atom(
    loops === ''
      ? Effect.succeed({ items: [] })
      : withApi(api =>
          api.listLatestLoopRuns(workspaceId, {
            loops: loops.split(','),
            ...(teamId === '' ? undefined : { teamId })
          })
        )
  )
})

/** The newest listed Run whose every Step succeeded, to show what a Run of the Loop looks like. */
export const typicalRun = (items: readonly RunListItem[]) =>
  items.find(
    ({ display, miniGraph, steps }) =>
      display.state === 'succeeded' &&
      miniGraph.length > 0 &&
      [...miniGraph, ...steps].every(state => state === 'succeeded')
  )

/** Each offer by its label, with the Loop it starts by title when `loops` lists it, else by its id in words. */
export const offerItems = (
  offers: ProgramLoop['offers'],
  loops: readonly { readonly id: string; readonly title: string }[]
) =>
  offers.map(offer => ({
    id: offer.id,
    label: offer.title,
    loop: {
      id: offer.loop,
      title: readableLoopTitle(loops.find(loop => loop.id === offer.loop) ?? { id: offer.loop, title: offer.loop })
    }
  }))

/** A Loop's Runs for its page: up to 100 from the last week, its newest 10, and the newest of its last 10 succeeded ones whose every Step succeeded. */
export const loopRunsAtom = Atom.family((workspaceId: string) =>
  innerFamily((teamId: string) =>
    innerFamily((loop: string) =>
      kitmanRuntime.atom(
        withApi(api => {
          const scope = runListOptions({ filter: 'all', team: teamId, loop })

          return Effect.all(
            {
              week: Effect.flatMap(Clock.currentTimeMillis, now =>
                api.listRuns(workspaceId, { ...scope, createdAfter: new Date(now - week).toISOString(), limit: 100 })
              ),
              recent: api.listRuns(workspaceId, { ...scope, limit: 10 }),
              typical: api
                .listRuns(workspaceId, { ...scope, states: ['succeeded'], limit: 10 })
                .pipe(Effect.map(({ items }) => typicalRun(items)))
            },
            { concurrency: 'unbounded' }
          )
        })
      )
    )
  )
)
