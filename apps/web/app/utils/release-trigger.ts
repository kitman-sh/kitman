import { missionCopy } from '~~/shared/types/mission-copy'
import { Atom } from '@effect/atom-vue'
import type {
  ReleaseFallback,
  ReleaseTrigger,
  ReleaseTriggerLayer,
  ReleaseTriggerSetting,
  ResolvedReleaseTrigger
} from '@kitman/core'
import { kitmanRuntime, withApi } from './kitman-atoms'

export const releaseTriggerLabels = {
  merge: 'On each merge',
  milestone: 'When a Milestone is done',
  project: `When the ${missionCopy.noun} is done`,
  manual: 'When a person, a Schedule or a Loop starts it'
} as const satisfies { readonly [trigger in ReleaseTrigger]: string }

const layerLabels = {
  run: 'this Run',
  project: `its ${missionCopy.noun}`,
  team: 'its Team',
  workspace: 'the Workspace'
} as const satisfies { readonly [layer in ReleaseTriggerLayer]: string }

export const releaseTriggerItems = (inherits: string | undefined) => [
  ...(inherits === undefined ? [] : [{ label: inherits, value: 'inherit' }]),
  ...(['merge', 'milestone', 'project', 'manual'] as const).map(value => ({
    label: releaseTriggerLabels[value],
    value
  }))
]

export type ReleaseTriggerChoice = ReleaseTrigger | 'inherit'

export const releaseTriggerChoice = (setting: ReleaseTriggerSetting): ReleaseTriggerChoice =>
  setting.trigger ?? 'inherit'

export const releaseTriggerFromChoice = (choice: ReleaseTriggerChoice): ReleaseTrigger | null =>
  choice === 'inherit' ? null : choice

const fallbackWords = { no_project: `its Task is in no ${missionCopy.noun}` } as const satisfies {
  readonly [reason in ReleaseFallback['reason']]: string
}

export const releaseWhenWords = (resolved: ResolvedReleaseTrigger) =>
  `${releaseTriggerLabels[resolved.trigger]}, from ${layerLabels[resolved.layer]}${
    resolved.fallback === undefined
      ? ''
      : `; ${releaseTriggerLabels[resolved.fallback.trigger].toLowerCase()} instead, as ${fallbackWords[resolved.fallback.reason]}`
  }`

export const workspaceReleaseTriggerAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(withApi(api => api.getWorkspaceReleaseTrigger(workspaceId)))
)

export const teamReleaseTriggerAtom = Atom.family((teamId: string) =>
  kitmanRuntime.atom(withApi(api => api.getTeamReleaseTrigger(teamId)))
)

export const projectReleaseTriggerAtom = Atom.family((key: string) => {
  const [workspaceId = '', projectId = ''] = key.split('/')

  return kitmanRuntime.atom(withApi(api => api.getProjectReleaseTrigger(workspaceId, projectId)))
})

export const setReleaseTriggerAtom = kitmanRuntime.fn(
  (
    input:
      | { readonly layer: 'workspace'; readonly workspaceId: string; readonly trigger: ReleaseTrigger | null }
      | { readonly layer: 'team'; readonly teamId: string; readonly trigger: ReleaseTrigger | null }
      | {
          readonly layer: 'project'
          readonly workspaceId: string
          readonly projectId: string
          readonly trigger: ReleaseTrigger | null
        }
  ) =>
    withApi(api =>
      input.layer === 'workspace'
        ? api.setWorkspaceReleaseTrigger(input.workspaceId, { trigger: input.trigger })
        : input.layer === 'team'
          ? api.setTeamReleaseTrigger(input.teamId, { trigger: input.trigger })
          : api.setProjectReleaseTrigger(input.workspaceId, input.projectId, { trigger: input.trigger })
    )
)
