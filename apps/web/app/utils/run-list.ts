import { Atom } from '@effect/atom-vue'
import type { RunDisplayState, RunListItem } from '@kitman/core'
import { LiveEventTypes } from '@kitman/core/browser'
import { listedSummary, runDisplayLabels } from '@kitman/core/run-display'
import { untaggedFailure } from '@kitman/core/run-failure-words'
import { runStateSeverity } from '@kitman/core/run-graph'
import type { RunListOptions } from '@kitman-sh/sdk/effect'
import * as Effect from 'effect/Effect'
import { readRouteString, type RouteQueryRecord } from '~~/shared/types/route-state'
import { innerFamily } from './inner-family'
import { kitmanRuntime, withApi } from './kitman-atoms'
import { workingRunStates } from './my-work'
import { elapsed, readableLoopTitle } from './run-page'
import { runStatus } from './run-status'
import { isRunnerEligibilityChange } from './run-timeline'
import { readPages } from './task-atoms'

export const runFilters = [
  { id: 'all', label: 'All', states: [] },
  { id: 'needs-you', label: 'Needs you', states: ['needs_you'] },
  { id: 'running', label: 'Running', states: ['queued', 'running'] },
  { id: 'blocked-failed', label: 'Blocked or failed', states: ['blocked', 'failed'] },
  { id: 'done', label: 'Done', states: ['succeeded', 'partial', 'stopped'] }
] as const satisfies readonly { id: string; label: string; states: readonly RunDisplayState[] }[]

export type RunFilter = (typeof runFilters)[number]['id']

export const runFilterOf = (query: Readonly<RouteQueryRecord>): RunFilter => {
  const requested = readRouteString(query, 'filter')

  return runFilters.find(filter => filter.id === requested)?.id ?? 'all'
}

export const runFilterQuery = (filter: RunFilter) => ({ filter: filter === 'all' ? undefined : filter })

export const runLoopOf = (query: Readonly<RouteQueryRecord>) => readRouteString(query, 'loop')

/** What narrows a list of Runs: a status filter, a Loop, a Team and words to search for; empty means any. */
export type RunListScope = {
  readonly filter: RunFilter
  readonly loop?: string
  readonly team?: string
  readonly search?: string
}

export const runListOptions = ({ filter, loop = '', team = '', search = '' }: RunListScope): RunListOptions => {
  const { states } = runFilters.find(candidate => candidate.id === filter) ?? runFilters[0]
  const words = search.trim()

  return {
    ...(states.length === 0 ? undefined : { states }),
    ...(team === '' ? undefined : { teamId: team }),
    ...(loop === '' ? undefined : { loop }),
    ...(words === '' ? undefined : { search: words })
  }
}

export const runListScopeOf = (query: Readonly<RouteQueryRecord>) => ({
  filter: runFilterOf(query),
  loop: runLoopOf(query),
  team: readRouteString(query, 'team'),
  search: readRouteString(query, 'q')
})

export const runListScopeQuery = ({ filter, loop = '', team = '', search = '' }: RunListScope) => ({
  ...runFilterQuery(filter),
  loop: loop === '' ? undefined : loop,
  team: team === '' ? undefined : team,
  q: search === '' ? undefined : search
})

/** The longest search the API takes. */
export const runSearchLimit = 200

/** A select's value for "any", since a select cannot hold an empty value. */
export const anyChoice = '*'

/** A scope select's items: any first, then each by title (the first title listed for an id), and the chosen id when it is no longer listed. */
export const scopeChoices = (
  anyLabel: string,
  named: readonly { readonly id: string; readonly title: string }[],
  chosen: string
) => [
  { label: anyLabel, value: anyChoice },
  ...[...new Map(named.toReversed().map(entry => [entry.id, entry])).values()]
    .toSorted((left, right) => left.title.localeCompare(right.title))
    .map(({ id, title }) => ({ label: title, value: id })),
  ...(chosen === '' || named.some(({ id }) => id === chosen) ? [] : [{ label: chosen, value: chosen }])
]

/** A scope as one string, so an atom family shares one list per scope. */
export const runScopeKey = (scope: RunListScope) => {
  const query = runListScopeQuery({ ...scope, search: scope.search?.trim() ?? '' })

  return new URLSearchParams(
    Object.entries(query).filter((entry): entry is [string, string] => entry[1] !== undefined)
  ).toString()
}

export const runScopeOfKey = (key: string) => runListScopeOf(Object.fromEntries(new URLSearchParams(key)))

export const miniGraphLabel = (states: readonly RunDisplayState[]) => {
  if (states.length === 0) return 'No Steps yet'

  const named = states.map(state => runDisplayLabels[state].toLowerCase()).join(', ')

  return `${states.length} ${states.length === 1 ? 'column' : 'columns'}: ${named}`
}

const doneStates: readonly RunDisplayState[] = ['succeeded', 'partial']

/** A Run's Steps in one short line, such as "11/13 · 1 failed": done out of all, then the worst of what is wrong or still going. */
export const stepsSummary = (states: readonly RunDisplayState[]) => {
  if (states.length === 0) return { text: 'No Steps yet', label: 'No Steps yet', counts: [] }

  const counts = runStateSeverity.flatMap(state => {
    const count = states.filter(candidate => candidate === state).length

    return count === 0 ? [] : [{ state, label: runDisplayLabels[state], count }]
  })

  const done = states.filter(state => doneStates.includes(state)).length

  const notable = counts.flatMap(({ state, label, count }) =>
    state === 'succeeded' ? [] : [{ state, count, named: `${count} ${label.toLowerCase()}` }]
  )

  const [worst, ...others] = notable.filter(({ state }) => state !== 'queued')

  return {
    text: [
      `${done}/${states.length}`,
      ...(worst === undefined ? [] : [worst.named]),
      ...(others.length === 0 ? [] : [`+${others.reduce((sum, { count }) => sum + count, 0)} more`])
    ].join(' · '),
    label: [`${done} of ${states.length} Steps done`, ...notable.map(({ named }) => named)].join(', '),
    counts
  }
}

const listChangeTypes: readonly string[] = [
  LiveEventTypes.RunCreated,
  LiveEventTypes.RunStatusChanged,
  LiveEventTypes.RunStepChanged
]

export const isRunListChange = (event: { readonly type: string }) =>
  listChangeTypes.includes(event.type) || isRunnerEligibilityChange(event)

const failedClause = /^(.*?\bfailed):(?:\s|$)/

/** A failure in one short line for a list: its failed clause or first line, without tag, quotes or ids; the Run page shows all of it. */
export const listedFailure = (raw: string) => {
  const [firstLine = ''] = untaggedFailure(raw).split('\n')
  const clause = failedClause.exec(firstLine)?.[1]

  return listedSummary(clause === undefined ? firstLine : clause.replaceAll('"', ''))
}

export const runListRow = ({ run, loop, task, display, miniGraph, steps }: RunListItem, now: Date) => {
  const startedAt = run.startedAt ?? run.createdAt
  const loopTitle = readableLoopTitle(loop)

  return {
    id: run.id,
    to: `/runs/${run.id}`,
    ...(task === undefined ? undefined : { key: task.key }),
    title: task?.title ?? loopTitle,
    loop: loopTitle,
    loopId: loop.id,
    status: runStatus(display.state, `Run of ${task?.key ?? loopTitle}`),
    retried: display.retried,
    ...(display.summary === undefined
      ? undefined
      : { whatNow: display.state === 'failed' ? listedFailure(display.summary) : listedSummary(display.summary) }),
    startedAt,
    duration: elapsed(new Date(run.completedAt ?? now).getTime() - Date.parse(startedAt)),
    // A started Run that waits for its next claim has no queue start to time from.
    ...(display.state !== 'queued'
      ? undefined
      : { timeNote: run.startedAt === undefined ? 'in queue' : 'since start, waiting for a Runner' }),
    miniGraph,
    steps
  }
}

export type RunListRow = ReturnType<typeof runListRow>

/** The Runs still working for one person, newest first. */
export const workingRunsAtom = Atom.family((workspaceId: string) =>
  innerFamily((userId: string) =>
    kitmanRuntime.atom(
      withApi(api => api.listRuns(workspaceId, { states: workingRunStates, requestedBy: userId, limit: 100 }))
    )
  )
)

export type RunLoopCatalog = {
  readonly teamId?: string
  readonly loops: readonly { readonly id: string; readonly title: string }[]
}

/** The catalogs' Loops, the chosen Team's first, then the Workspace's, then the other Teams', so the first title of an id is the one to show. */
export const runLoopChoices = (catalogs: readonly RunLoopCatalog[], team: string) =>
  [
    ...catalogs.filter(catalog => team !== '' && catalog.teamId === team),
    ...catalogs.filter(catalog => catalog.teamId === undefined),
    ...catalogs.filter(catalog => catalog.teamId !== undefined && catalog.teamId !== team)
  ].flatMap(({ loops }) => loops)

/** The Loops the Workspace and each of its Teams deploy, for the Runs list's Loop filter; a scope that cannot be read is left out. */
export const runLoopsAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(
    withApi(api => {
      const catalogOf = (teamId?: string) =>
        api.listProgramLoops(workspaceId, teamId === undefined ? {} : { teamId }).pipe(
          Effect.map(({ items }): RunLoopCatalog[] => [
            { ...(teamId === undefined ? undefined : { teamId }), loops: items.map(({ id, title }) => ({ id, title })) }
          ]),
          Effect.orElseSucceed((): RunLoopCatalog[] => [])
        )

      return api.listTeams(workspaceId).pipe(
        Effect.map(({ items }) => items.map(team => team.id)),
        Effect.orElseSucceed((): string[] => []),
        Effect.flatMap(teamIds => Effect.forEach([undefined, ...teamIds], catalogOf, { concurrency: 'unbounded' })),
        Effect.map(catalogs => catalogs.flat())
      )
    })
  )
)

/** How many pages of a Workspace's Runs, per scope key, are loaded. */
export const runListPagesAtom = Atom.family((_workspaceId: string) => innerFamily((_scopeKey: string) => Atom.make(1)))

/** A Workspace's Runs, newest first, in the scope `runScopeKey` names. */
export const runListAtom = Atom.family((workspaceId: string) =>
  innerFamily((scopeKey: string) =>
    kitmanRuntime.atom(get =>
      readPages(get(runListPagesAtom(workspaceId)(scopeKey)), cursor =>
        withApi(api =>
          api.listRuns(workspaceId, {
            ...runListOptions(runScopeOfKey(scopeKey)),
            ...(cursor === undefined ? undefined : { cursor })
          })
        ).pipe(Effect.map(({ items, next }) => ({ items, ...(next === undefined ? undefined : { nextCursor: next }) })))
      )
    )
  )
)
