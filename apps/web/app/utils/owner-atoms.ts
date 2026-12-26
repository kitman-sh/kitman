import type { SecretDeployTarget } from '@kitman/core'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { kitmanRuntime, withApi } from './kitman-atoms'
import { decisionsKey, memoriesKey } from './knowledge'
import { secretsKey } from './settings-atoms'

/** A move to a Team, or to the Workspace when `team` is null; a Secret names the Team it is in, or '' for none. */
export type OwnerMove =
  | {
      readonly kind: 'repository' | 'memory' | 'decision'
      readonly workspaceId: string
      readonly id: string
      readonly team: string | null
    }
  | {
      readonly kind: 'secret'
      readonly workspaceId: string
      readonly name: string
      readonly from: string
      readonly deployTarget?: SecretDeployTarget
      readonly team: string | null
    }

/** The select value that stands for the Workspace. */
export const WorkspaceOwner = 'workspace'

export const ownerItems = (teams: readonly { readonly id: string; readonly name: string }[]) => [
  { label: 'Workspace', value: WorkspaceOwner },
  ...teams.map(team => ({ label: team.name, value: team.id }))
]

const changed = (move: OwnerMove) => {
  switch (move.kind) {
    case 'memory':
      return [memoriesKey(move.workspaceId)]
    case 'decision':
      return [decisionsKey(move.workspaceId)]
    case 'secret':
      return [
        secretsKey(move.workspaceId, move.from || undefined),
        secretsKey(move.workspaceId, move.team ?? undefined)
      ]
    case 'repository':
      return []
  }
}

export const ownerMoveAtom = kitmanRuntime.fn((move: OwnerMove) =>
  withApi(api => {
    const change = { team: move.team }

    switch (move.kind) {
      case 'repository':
        return api.moveRepoBinding(move.workspaceId, move.id, change)
      case 'memory':
        return api.moveMemory(move.workspaceId, move.id, change)
      case 'decision':
        return api.moveDecision(move.workspaceId, move.id, change)
      case 'secret':
        return api.moveSecret(move.workspaceId, move.name, change, {
          ...(move.from ? { teamId: move.from } : undefined),
          ...(move.deployTarget === undefined ? undefined : { deployTarget: move.deployTarget })
        })
    }
  }).pipe(Reactivity.mutation(changed(move)))
)
