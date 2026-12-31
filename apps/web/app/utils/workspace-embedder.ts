import { Atom } from '@effect/atom-vue'
import type { WorkspaceEmbedder, WorkspaceEmbedderSet } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { kitmanRuntime, withApi } from './kitman-atoms'

/** Orders reads and saves by when a read started and when a save committed. */
let clock = 0

const tick = Effect.sync(() => ++clock)

export interface StampedWorkspaceEmbedder {
  readonly state: WorkspaceEmbedder
  readonly at: number
}

export const workspaceEmbedderAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(
    Effect.flatMap(tick, at =>
      withApi(api => api.getWorkspaceEmbedder(workspaceId)).pipe(Effect.map(state => ({ state, at })))
    )
  )
)

export const setWorkspaceEmbedderAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly setting: WorkspaceEmbedderSet }) =>
    withApi(api => api.setWorkspaceEmbedder(input.workspaceId, input.setting)).pipe(
      Effect.flatMap(state => Effect.map(tick, at => ({ state, at })))
    )
)
