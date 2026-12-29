import { action, type ActionRequest, type FailureStanding } from '@kitman-sh/sdk/loop'
import type { PmCause, PmFact } from '@kitman/core'
import { clipped } from './pm-reason'

/** What a PM did; `reason` holds only the words the PM agent gave for it. */
export type PmActionRequest = Omit<ActionRequest, 'v' | 'fact'> & { readonly fact: PmFact }

/** Journals what a PM did as a typed fact, which Kitman tells in words. */
export const pmAction = (name: string, entry: PmActionRequest) => action(name, { v: 1, ...entry })

export const refusedCause = (reason: string): PmCause => ({ kind: 'refused', detail: clipped(reason) })

/** Why stalled work needs nothing of the PM any more. */
export const settledCause = ({
  why,
  byRunId
}: {
  readonly why?: FailureStanding['why'] | undefined
  readonly byRunId?: string | undefined
}): PmCause => {
  if (why === undefined) return { kind: 'nothing-needed' }

  switch (why) {
    case 'task_done':
      return { kind: 'task-done' }
    case 'task_canceled':
      return { kind: 'task-canceled' }
    case 'superseded':
      return { kind: 'superseded', ...(byRunId === undefined ? undefined : { byRunId }) }
    case 'before_version':
      return { kind: 'before-version' }
  }
}
