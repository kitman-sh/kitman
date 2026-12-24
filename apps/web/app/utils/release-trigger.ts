import { missionCopy } from '~~/shared/types/mission-copy'
import { Atom } from '@effect/atom-vue'
import type {
  ReleaseFallback,
  ReleaseTrigger,
  ReleaseTriggerLayer,
  ReleaseTriggerSetting,
  ReleaseTriggerUpdate,
  ResolvedReleaseTrigger
} from '@kitman/core'
import { kitmanRuntime, withApi } from './kitman-atoms'

export const releaseTriggerLabels = {
  merge: 'On each merge',
  milestone: 'When a Milestone is done',
  mission: `When the ${missionCopy.noun} is done`,
  drain: 'Once the line of merges drains',
  manual: 'When a person, a Schedule or a Loop starts it'
} as const satisfies { readonly [trigger in ReleaseTrigger]: string }

const layerLabels = {
  run: 'this Run',
  mission: `its ${missionCopy.noun}`,
  team: 'its Team',
  workspace: 'the Workspace'
} as const satisfies { readonly [layer in ReleaseTriggerLayer]: string }

export const releaseTriggerItems = (inherits: string | undefined) => [
  ...(inherits === undefined ? [] : [{ label: inherits, value: 'inherit' }]),
  ...(['merge', 'milestone', 'mission', 'drain', 'manual'] as const).map(value => ({
    label: releaseTriggerLabels[value],
    value
  }))
]

export type ReleaseTriggerChoice = ReleaseTrigger | 'inherit'

export const releaseTriggerChoice = (setting: ReleaseTriggerSetting): ReleaseTriggerChoice =>
  setting.trigger ?? 'inherit'

export const releaseTriggerFromChoice = (choice: ReleaseTriggerChoice): ReleaseTrigger | null =>
  choice === 'inherit' ? null : choice

const fallbackWords = { no_mission: `its Task is in no ${missionCopy.noun}` } as const satisfies {
  readonly [reason in ReleaseFallback['reason']]: string
}

export const releaseWhenWords = (resolved: ResolvedReleaseTrigger) =>
  `${releaseTriggerLabels[resolved.trigger]}, from ${layerLabels[resolved.layer]}${
    resolved.fallback === undefined
      ? ''
      : `; ${releaseTriggerLabels[resolved.fallback.trigger].toLowerCase()} instead, as ${fallbackWords[resolved.fallback.reason]}`
  }`

/** The longest a merge can wait under `drain`, as offered; a time set elsewhere, as in the CLI, joins them. */
export const maxWaitItems = (current: number) =>
  [...new Set([30, 60, 120, 240, 480, 1440, current])]
    .toSorted((left, right) => left - right)
    .map(minutes => ({ label: waitWords(minutes), value: minutes }))

const counted = (count: number, unit: string) => `${count} ${unit}${count === 1 ? '' : 's'}`

export const waitWords = (minutes: number) =>
  minutes % 1440 === 0
    ? counted(minutes / 1440, 'day')
    : minutes % 60 === 0
      ? counted(minutes / 60, 'hour')
      : counted(minutes, 'minute')

export const workspaceReleaseTriggerAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(withApi(api => api.getWorkspaceReleaseTrigger(workspaceId)))
)

export const teamReleaseTriggerAtom = Atom.family((teamId: string) =>
  kitmanRuntime.atom(withApi(api => api.getTeamReleaseTrigger(teamId)))
)

export const projectReleaseTriggerAtom = Atom.family((key: string) => {
  const [workspaceId = '', missionId = ''] = key.split('/')

  return kitmanRuntime.atom(withApi(api => api.getMissionReleaseTrigger(workspaceId, missionId)))
})

type ReleaseTriggerLayerRef =
  | { readonly layer: 'workspace'; readonly workspaceId: string }
  | { readonly layer: 'team'; readonly teamId: string }
  | { readonly layer: 'mission'; readonly workspaceId: string; readonly missionId: string }

export const setReleaseTriggerAtom = kitmanRuntime.fn(
  (input: ReleaseTriggerLayerRef & { readonly update: ReleaseTriggerUpdate }) =>
    withApi(api =>
      input.layer === 'workspace'
        ? api.setWorkspaceReleaseTrigger(input.workspaceId, input.update)
        : input.layer === 'team'
          ? api.setTeamReleaseTrigger(input.teamId, input.update)
          : api.setMissionReleaseTrigger(input.workspaceId, input.missionId, input.update)
    )
)
