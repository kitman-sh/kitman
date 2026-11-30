import type { RunDisplayState, RunListItem } from '@kitman/core'
import type { TeamTask } from '@kitman-sh/sdk/effect'

type Category = TeamTask['state']['category']

const categoryOrder: readonly Category[] = [
  'started',
  'unstarted',
  'backlog',
  'triage',
  'canceled',
  'duplicate',
  'completed'
]

const closedCategories: readonly Category[] = ['completed', 'canceled', 'duplicate']

export const workingRunStates = [
  'queued',
  'running',
  'paused',
  'needs_you',
  'blocked'
] as const satisfies readonly RunDisplayState[]

export interface MyWorkSection {
  readonly id: string
  readonly state: TeamTask['state']
  readonly tasks: readonly TeamTask[]
  /** Whether the group starts closed. */
  readonly folded: boolean
}

const working: readonly RunDisplayState[] = workingRunStates

/**
 * The person's Tasks by state, states of one category and name in several Teams being one group: work under way
 * first, Done last.
 */
export const myWork = (tasks: readonly TeamTask[]): readonly MyWorkSection[] => {
  const groups = new Map<string, MyWorkSection>()

  for (const task of tasks) {
    const id = `${task.state.category}:${task.state.name}`
    const group = groups.get(id)

    groups.set(id, {
      id,
      state: group?.state ?? task.state,
      tasks: [...(group?.tasks ?? []), task],
      folded: closedCategories.includes(task.state.category)
    })
  }

  return [...groups.values()].toSorted(
    ({ state: left }, { state: right }) =>
      categoryOrder.indexOf(left.category) - categoryOrder.indexOf(right.category) || left.position - right.position
  )
}

export const ownWorkingRuns = (runs: readonly RunListItem[], userId: string): readonly RunListItem[] =>
  runs.filter(item => working.includes(item.display.state) && item.run.trigger.metadata.requestedByUserId === userId)
