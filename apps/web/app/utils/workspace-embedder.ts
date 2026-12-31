import { Atom } from '@effect/atom-vue'
import type {
  TeamEmbedder,
  TeamEmbedderSet,
  WorkspaceEmbedder,
  WorkspaceEmbedderRetryInput,
  WorkspaceEmbedderSet
} from '@kitman/core'
import * as Effect from 'effect/Effect'
import { kitmanRuntime, withApi } from './kitman-atoms'

/** Orders reads and saves by when a read started and when a save committed. */
let clock = 0

const tick = Effect.sync(() => ++clock)

export interface StampedWorkspaceEmbedder {
  readonly state: WorkspaceEmbedder
  readonly at: number
}

export interface StampedTeamEmbedder {
  readonly state: TeamEmbedder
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

export const workspaceEmbedderStatusAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(withApi(api => api.getWorkspaceEmbedderStatus(workspaceId)))
)

export const workspaceEmbedderFailedAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(withApi(api => api.getWorkspaceEmbedderFailed(workspaceId)))
)

export const retryWorkspaceEmbedderAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly request: WorkspaceEmbedderRetryInput }) =>
    withApi(api => api.retryWorkspaceEmbedder(input.workspaceId, input.request))
)

const workspaceEmbedderUsageByKey = Atom.family((key: string) => {
  const separator = key.indexOf('\0')
  const workspaceId = key.slice(0, separator)
  const since = key.slice(separator + 1)

  return kitmanRuntime.atom(
    withApi(api => api.getWorkspaceEmbedderUsage(workspaceId, since.length > 0 ? { since } : undefined))
  )
})

export const workspaceEmbedderUsageAtom = (workspaceId: string, since = '') =>
  workspaceEmbedderUsageByKey(`${workspaceId}\0${since}`)

const teamEmbedderByKey = Atom.family((key: string) => {
  const separator = key.indexOf('\0')
  const workspaceId = key.slice(0, separator)
  const teamId = key.slice(separator + 1)

  return kitmanRuntime.atom(
    Effect.flatMap(tick, at =>
      withApi(api => api.getTeamEmbedder(workspaceId, teamId)).pipe(Effect.map(state => ({ state, at })))
    )
  )
})

export const teamEmbedderAtom = (workspaceId: string, teamId: string) => teamEmbedderByKey(`${workspaceId}\0${teamId}`)

export const setTeamEmbedderAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly teamId: string; readonly setting: TeamEmbedderSet }) =>
    withApi(api => api.setTeamEmbedder(input.workspaceId, input.teamId, input.setting)).pipe(
      Effect.flatMap(state => Effect.map(tick, at => ({ state, at })))
    )
)
