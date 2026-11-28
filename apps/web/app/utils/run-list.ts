import { Atom } from '@effect/atom-vue'
import type { RunDisplayState, RunListItem } from '@kitman/core'
import { LiveEventTypes } from '@kitman/core/browser'
import { listedSummary, runDisplayLabels } from '@kitman/core/run-display'
import type { RunListOptions } from '@kitman-sh/sdk/effect'
import * as Effect from 'effect/Effect'
import { readRouteString, type RouteQueryRecord } from '~~/shared/types/route-state'
import { kitmanRuntime, withApi } from './kitman-atoms'
import { workingRunStates } from './my-work'
import { elapsed } from './run-page'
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

export const runListOptions = (filter: RunFilter, teamId: string, loop = ''): RunListOptions => {
  const { states } = runFilters.find(candidate => candidate.id === filter) ?? runFilters[0]

  return {
    ...(states.length === 0 ? undefined : { states }),
    ...(teamId === '' ? undefined : { teamId }),
    ...(loop === '' ? undefined : { loop })
  }
}

export const miniGraphLabel = (states: readonly RunDisplayState[]) => {
  if (states.length === 0) return 'No Steps yet'

  const named = states.map(state => runDisplayLabels[state].toLowerCase()).join(', ')

  return `${states.length} ${states.length === 1 ? 'column' : 'columns'}: ${named}`
}

const listChangeTypes: readonly string[] = [
  LiveEventTypes.RunCreated,
  LiveEventTypes.RunStatusChanged,
  LiveEventTypes.RunStepChanged
]

export const isRunListChange = (event: { readonly type: string }) =>
  listChangeTypes.includes(event.type) || isRunnerEligibilityChange(event)

export const runListRow = ({ run, loop, task, display, miniGraph }: RunListItem, now: Date) => {
  const startedAt = run.startedAt ?? run.createdAt

  return {
    id: run.id,
    to: `/runs/${run.id}`,
    ...(task === undefined ? undefined : { key: task.key }),
    title: task?.title ?? loop.title,
    loop: loop.title,
    status: runStatus(display.state, `Run of ${task?.key ?? loop.title}`),
    retried: display.retried,
    ...(display.summary === undefined ? undefined : { whatNow: listedSummary(display.summary) }),
    startedAt,
    duration: elapsed(new Date(run.completedAt ?? now).getTime() - Date.parse(startedAt)),
    miniGraph
  }
}

export type RunListRow = ReturnType<typeof runListRow>

/** The Runs still working for one person, newest first. */
export const workingRunsAtom = Atom.family((workspaceId: string) =>
  Atom.family((userId: string) =>
    kitmanRuntime.atom(
      withApi(api => api.listRuns(workspaceId, { states: workingRunStates, requestedBy: userId, limit: 100 }))
    )
  )
)

/** How many pages of a Workspace's Runs, per filter and Loop, are loaded. */
export const runListPagesAtom = Atom.family((_workspaceId: string) =>
  Atom.family((_filter: RunFilter) => Atom.family((_loop: string) => Atom.make(1)))
)

/** A Workspace's Runs, newest first, for a filter and a Loop, or every Loop. */
export const runListAtom = Atom.family((workspaceId: string) =>
  Atom.family((filter: RunFilter) =>
    Atom.family((loop: string) =>
      kitmanRuntime.atom(get =>
        readPages(get(runListPagesAtom(workspaceId)(filter)(loop)), cursor =>
          withApi(api =>
            api.listRuns(workspaceId, {
              ...runListOptions(filter, '', loop),
              ...(cursor === undefined ? undefined : { cursor })
            })
          ).pipe(
            Effect.map(({ items, next }) => ({ items, ...(next === undefined ? undefined : { nextCursor: next }) }))
          )
        )
      )
    )
  )
)
