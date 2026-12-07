import { missionCopy } from '~~/shared/types/mission-copy'
import { Atom } from '@effect/atom-vue'
import type { DeliveryTarget, DeliveryTargetLayer, DeliveryTargetSetting } from '@kitman/core'
import { kitmanRuntime, withApi } from './kitman-atoms'

export const deliveryTargetLabels = {
  default_branch: 'On the target branch, else the default branch',
  epic_branch: "Sub-tasks on their epic's branch"
} as const satisfies { readonly [target in DeliveryTarget]: string }

export const deliveryLayerLabels = {
  run: 'this Run',
  project: `its ${missionCopy.noun}`,
  team: 'its Team',
  workspace: 'the Workspace'
} as const satisfies { readonly [layer in DeliveryTargetLayer]: string }

export const deliveryTargetItems = (inherits: string | undefined) => [
  ...(inherits === undefined ? [] : [{ label: inherits, value: 'inherit' }]),
  ...(['default_branch', 'epic_branch'] as const).map(value => ({ label: deliveryTargetLabels[value], value }))
]

export type DeliveryTargetChoice = DeliveryTarget | 'inherit'

export const deliveryTargetChoice = (setting: DeliveryTargetSetting): DeliveryTargetChoice =>
  setting.target ?? 'inherit'

export const deliveryTargetFromChoice = (choice: DeliveryTargetChoice): DeliveryTarget | null =>
  choice === 'inherit' ? null : choice

export const deliversToWords = (resolved: { readonly target: DeliveryTarget; readonly layer: DeliveryTargetLayer }) =>
  `${deliveryTargetLabels[resolved.target]}, from ${deliveryLayerLabels[resolved.layer]}`

export const workspaceDeliveryTargetAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(withApi(api => api.getWorkspaceDeliveryTarget(workspaceId)))
)

export const teamDeliveryTargetAtom = Atom.family((teamId: string) =>
  kitmanRuntime.atom(withApi(api => api.getTeamDeliveryTarget(teamId)))
)

export const projectDeliveryTargetAtom = Atom.family((key: string) => {
  const [workspaceId = '', projectId = ''] = key.split('/')

  return kitmanRuntime.atom(withApi(api => api.getProjectDeliveryTarget(workspaceId, projectId)))
})

export const setDeliveryTargetAtom = kitmanRuntime.fn(
  (
    input:
      | { readonly layer: 'workspace'; readonly workspaceId: string; readonly target: DeliveryTarget | null }
      | { readonly layer: 'team'; readonly teamId: string; readonly target: DeliveryTarget | null }
      | {
          readonly layer: 'project'
          readonly workspaceId: string
          readonly projectId: string
          readonly target: DeliveryTarget | null
        }
  ) =>
    withApi(api =>
      input.layer === 'workspace'
        ? api.setWorkspaceDeliveryTarget(input.workspaceId, { target: input.target })
        : input.layer === 'team'
          ? api.setTeamDeliveryTarget(input.teamId, { target: input.target })
          : api.setProjectDeliveryTarget(input.workspaceId, input.projectId, { target: input.target })
    )
)
