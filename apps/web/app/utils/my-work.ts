import type { RunDisplayState, RunListItem } from '@kitman/core'
import type { TeamTask } from '@kitman-sh/sdk/effect'

type Category = TeamTask['state']['category']

const categoryOrder: readonly Category[] = [
  'started',
  'unstarted',
  'backlog',
  'triage',
  'completed',
  'canceled',
  'duplicate'
]

export const workingRunStates = [
  'queued',
  'running',
  'paused',
  'needs_you',
  'blocked'
] as const satisfies readonly RunDisplayState[]

export type MyWorkSection =
  | { readonly kind: 'state'; readonly state: TeamTask['state']; readonly tasks: readonly TeamTask[] }
  | { readonly kind: 'runs'; readonly runs: readonly RunListItem[] }

const working: readonly RunDisplayState[] = workingRunStates

/**
 * The person's Tasks by state, a state of the same name in several Teams being one, work under way first; then the
 * Runs they started that still work.
 */
export const myWork = (
  tasks: readonly TeamTask[],
  runs: readonly RunListItem[],
  userId: string
): readonly MyWorkSection[] => {
  const groups = new Map<string, Extract<MyWorkSection, { kind: 'state' }>>()

  for (const task of tasks) {
    const id = `${task.state.category}:${task.state.name}`
    const group = groups.get(id)

    groups.set(id, { kind: 'state', state: group?.state ?? task.state, tasks: [...(group?.tasks ?? []), task] })
  }

  const owned = runs.filter(
    item => working.includes(item.display.state) && item.run.trigger.metadata.requestedByUserId === userId
  )

  return [
    ...[...groups.values()].toSorted(
      ({ state: left }, { state: right }) =>
        categoryOrder.indexOf(left.category) - categoryOrder.indexOf(right.category) || left.position - right.position
    ),
    ...(owned.length === 0 ? [] : [{ kind: 'runs' as const, runs: owned }])
  ]
}
