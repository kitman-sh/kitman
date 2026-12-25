import {
  projectedStatusRoles,
  type ProjectedStatusAction,
  type RunProjectedStatus,
  type TaskProjectedStatus
} from './projected-status'
import type { TaskState } from './task'
import { waitingOnWords, type WaitingOn } from './waiting-on'

export type TaskStatusInput = {
  readonly state: Pick<(typeof TaskState)['Type'], 'name' | 'category'>
  /** When the Task entered its state's category; null when Kitman does not know. */
  readonly categorySince: string | null
  readonly waitingOn?: WaitingOn | undefined
  /** The Task's latest Run, with how many Questions it and the Runs below it have open. */
  readonly run?: { readonly status: RunProjectedStatus; readonly openQuestions: number } | undefined
  /** When a Run of the Task last stopped needing a person; absent when none ever did. */
  readonly leftNeedsYouAt?: string | undefined
}

type ProjectedTask = Omit<TaskProjectedStatus, 'action'> & {
  readonly action?: Extract<ProjectedStatusAction, { readonly kind: 'answer' | 'retry' }>
}

const later = (at: string, other: string | undefined) =>
  other !== undefined && Date.parse(other) > Date.parse(at) ? other : at

/** A Task's projected status: its latest Run's while that needs a person, else its Workflow State's (ADR-0117). */
export const projectTaskStatus = (input: TaskStatusInput): ProjectedTask => {
  const { state, run, categorySince } = input
  const needsYou = run?.status.kind === 'needs_you'
  const kind = needsYou ? 'needs-you' : state.category
  const blockers = needsYou || input.waitingOn === undefined ? '' : waitingOnWords(input.waitingOn)
  const reason = blockers === '' ? run?.status.reason : `Waiting on ${blockers}`
  const action = run?.status.action

  return {
    entity: 'task',
    kind,
    role: projectedStatusRoles.task[kind],
    word: needsYou ? run.status.word : state.name,
    ...(reason === undefined ? undefined : { reason }),
    since: needsYou ? run.status.since : categorySince === null ? null : later(categorySince, input.leftNeedsYouAt),
    ...(action?.kind === 'answer' || action?.kind === 'retry' ? { action } : undefined),
    facts: { openQuestions: run?.openQuestions ?? 0 }
  }
}
