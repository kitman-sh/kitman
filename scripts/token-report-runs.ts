import type { RunShow } from '@kitman/core'
import { parseDate, toEpochMillis, toIso } from '@kitman/core/time'
import * as Effect from 'effect/Effect'

const dayMillis = 24 * 60 * 60 * 1000

/** Both days count whole, in UTC. */
export type DateRange = {
  readonly start: string
  readonly end: string
  readonly from: number
  /** Exclusive. */
  readonly until: number
}

const dayOf = (millis: number) => toIso(millis).slice(0, 10)

const startOfDay = (day: string) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(day) ? parseDate(`${day}T00:00:00.000Z`) : undefined
  const millis = date === undefined ? undefined : toEpochMillis(date)

  return millis !== undefined && dayOf(millis) === day ? millis : undefined
}

/** The days from `start` to `end`, or `days` days ending with `end`; undefined when they make no range. */
export const dateRange = (input: {
  readonly start?: string | undefined
  readonly end?: string | undefined
  readonly days: number
  readonly now: number
}): DateRange | undefined => {
  const last = startOfDay(input.end ?? dayOf(input.now))

  if (last === undefined || !Number.isInteger(input.days) || input.days < 1) return undefined
  const from = input.start === undefined ? last - (input.days - 1) * dayMillis : startOfDay(input.start)

  return from === undefined || from < 0 || from > last
    ? undefined
    : { start: dayOf(from), end: dayOf(last), from, until: last + dayMillis }
}

type Page<Item> = { readonly items: readonly Item[]; readonly next?: string }

export const rootsIn = <Item extends { readonly run: { readonly createdAt: string } }, E>(
  range: DateRange,
  listPage: (page: { readonly createdAfter: string; readonly cursor?: string }) => Effect.Effect<Page<Item>, E>
) =>
  Effect.gen(function* () {
    const roots: Item[] = []
    // The list's own bound is exclusive.
    const createdAfter = toIso(range.from - 1)

    for (let cursor: string | undefined, first = true; first || cursor !== undefined; first = false) {
      const page: Page<Item> = yield* listPage({ createdAfter, ...(cursor === undefined ? undefined : { cursor }) })

      roots.push(
        ...page.items.filter(item => {
          const created = toEpochMillis(item.run.createdAt)

          return created >= range.from && created < range.until
        })
      )
      cursor = page.next
    }

    return roots
  })

type Walked = {
  readonly run: { readonly id: string; readonly taskId?: string | undefined }
  readonly graph: {
    readonly columns: ReadonlyArray<
      ReadonlyArray<{
        readonly child?: {
          readonly runId: string
          readonly task?: { readonly id: string; readonly key: string; readonly title: string }
        }
      }>
    >
  }
  readonly children: ReadonlyArray<{ readonly runId: string }>
}

export type Reached<Shown> = {
  readonly shown: Shown
  /** The Tasks of the Run and of every Run above it. */
  readonly tasks: readonly string[]
}

const labelOf = (task: { readonly key: string; readonly title: string }) =>
  `${task.key} ${task.title.replaceAll('|', '\\|')}`

/** These Runs and their Child Runs at any depth, each with the Tasks its cost counts toward. */
export const withChildRuns = <Shown extends Walked = RunShow, E = never>(
  roots: ReadonlyArray<{
    readonly run: { readonly id: string }
    readonly task?: { readonly id: string; readonly key: string; readonly title: string }
  }>,
  showRun: (runId: string) => Effect.Effect<Shown, E>
) =>
  Effect.gen(function* () {
    const labels = new Map(roots.flatMap(root => (root.task === undefined ? [] : [[root.task.id, labelOf(root.task)]])))
    const reached: { shown: Shown; taskIds: ReadonlySet<string> }[] = []

    for (let next = roots.map(root => ({ runId: root.run.id, above: new Set<string>() })); next.length > 0;) {
      const generation = yield* Effect.forEach(
        next,
        ({ runId, above }) =>
          Effect.map(showRun(runId), shown => ({
            shown,
            taskIds: new Set([...above, ...(shown.run.taskId === undefined ? [] : [shown.run.taskId])])
          })),
        { concurrency: 4 }
      )

      for (const { shown } of generation)
        for (const { child } of shown.graph.columns.flat())
          if (child?.task !== undefined) labels.set(child.task.id, labelOf(child.task))

      reached.push(...generation)
      next = generation.flatMap(({ shown, taskIds }) =>
        shown.children.map(child => ({ runId: child.runId, above: taskIds }))
      )
    }

    return reached.map(({ shown, taskIds }): Reached<Shown> => ({
      shown,
      tasks: [...taskIds].map(id => labels.get(id) ?? id)
    }))
  })
