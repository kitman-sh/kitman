import { Atom } from '@effect/atom-vue'
import type { WorkspaceAgentFeedback, WorkspaceAgentFeedbackSet } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { kitmanRuntime, withApi } from './kitman-atoms'

/** Orders reads and saves by when a read started and when a save committed. */
let clock = 0

const tick = Effect.sync(() => ++clock)

export interface StampedAgentFeedback {
  readonly setting: WorkspaceAgentFeedback
  readonly at: number
}

export const agentFeedbackAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(
    Effect.flatMap(tick, at =>
      withApi(api => api.getAgentFeedback(workspaceId)).pipe(Effect.map(setting => ({ setting, at })))
    )
  )
)

export const setAgentFeedbackAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly setting: WorkspaceAgentFeedbackSet }) =>
    withApi(api => api.setAgentFeedback(input.workspaceId, input.setting)).pipe(
      Effect.flatMap(setting => Effect.map(tick, at => ({ setting, at })))
    )
)
