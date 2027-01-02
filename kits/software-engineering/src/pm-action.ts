import { action as journalAction, type ActionRequest } from '@kitman-sh/sdk/loop'
import type { PmCause, PmFact } from '@kitman/core'
import { clipped } from './pm-reason'

/** An action of a PM's, which always carries its fact, as that is all a surface tells it from. */
export type PmActionRequest = ActionRequest & { readonly fact: PmFact }

/** Journals what a PM did. */
export const action: (name: string, entry: PmActionRequest) => ReturnType<typeof journalAction> = journalAction

export const refusedCause = ({ reason }: { readonly reason: string }): PmCause => ({
  kind: 'refused',
  detail: clipped(reason)
})
