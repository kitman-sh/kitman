import type { MilestoneMapping, TeamDetail } from '@kitman-sh/sdk/effect'

type WorkflowState = TeamDetail['states'][number]

type Category = WorkflowState['category']

const categories: readonly { readonly category: Category; readonly label: string }[] = [
  { category: 'triage', label: 'Triage' },
  { category: 'backlog', label: 'Backlog' },
  { category: 'unstarted', label: 'Unstarted' },
  { category: 'started', label: 'Started' },
  { category: 'completed', label: 'Completed' },
  { category: 'canceled', label: 'Canceled' },
  { category: 'duplicate', label: 'Duplicate' }
]

const fixed = (category: Category) => category === 'triage' || category === 'duplicate'

/** The Team's states by category in workflow order; triage and duplicate are Kitman's, so take no new states. */
export const workflowGroups = (states: readonly WorkflowState[]) =>
  categories.flatMap(({ category, label }) => {
    const inCategory = states.filter(state => state.category === category).toSorted((a, b) => a.position - b.position)

    return fixed(category) && inCategory.length === 0
      ? []
      : [{ category, label, states: inCategory, canAdd: !fixed(category) }]
  })

/** `ids` with `id` moved `by` places, or nothing when it cannot move that far. */
export const moved = (ids: readonly string[], id: string, by: -1 | 1) => {
  const from = ids.indexOf(id)
  const to = from + by

  if (from < 0 || to < 0 || to >= ids.length) return

  const next = ids.filter(other => other !== id)

  next.splice(to, 0, id)

  return next
}

/** `ids` with `id` dropped at the place of `target`, or nothing when that moves nothing. */
export const placed = (ids: readonly string[], id: string, target: string) => {
  const to = ids.indexOf(target)

  if (id === target || !ids.includes(id) || to < 0) return

  const next = ids.filter(other => other !== id)

  next.splice(to, 0, id)

  return next
}

/** Where a deleted state's Tasks can go: any other state but triage. */
export const replacementChoices = (states: readonly WorkflowState[], deleting: string) =>
  states.filter(state => state.id !== deleting && state.category !== 'triage')

export const milestoneMoves: readonly { readonly milestone: keyof MilestoneMapping; readonly label: string }[] = [
  { milestone: 'started', label: 'A Run starts' },
  { milestone: 'completed', label: 'A Run completes' },
  { milestone: 'failed', label: 'A Run fails' },
  { milestone: 'blocked', label: 'A Run is blocked' },
  { milestone: 'change_request_opened', label: 'A ChangeRequest opens' },
  { milestone: 'merged', label: 'A ChangeRequest merges' },
  { milestone: 'released', label: 'A full Release contains its changes' }
]

/** The mapping with `milestone` moving Tasks to `stateId`, or to nowhere when it is left out. */
export const withMilestone = (
  mapping: MilestoneMapping,
  milestone: keyof MilestoneMapping,
  stateId: string | undefined
): MilestoneMapping => {
  const { [milestone]: _, ...rest } = mapping

  return stateId === undefined ? rest : { ...rest, [milestone]: stateId }
}
