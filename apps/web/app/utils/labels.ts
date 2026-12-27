import { Atom } from '@effect/atom-vue'
import type { Label, LabelCreate, LabelUpdate } from '@kitman-sh/sdk/effect'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { kitmanRuntime, taggedWith, withApi } from './kitman-atoms'
import { taskKeys } from './task-atoms'

type Labelled = Pick<Label, 'id'>

/** The Labels `next` adds to `current`, and those it takes off. */
export const labelsChange = (current: readonly Labelled[], next: readonly Labelled[]) => {
  const missingFrom = (from: readonly Labelled[], labels: readonly Labelled[]) =>
    labels.flatMap(label => (from.some(other => other.id === label.id) ? [] : [label.id]))

  return { add: missingFrom(current, next), remove: missingFrom(next, current) }
}

/** Whether a typed name is one no Label has, ignoring case and surrounding space. */
export const canCreateLabel = (labels: readonly Pick<Label, 'name'>[], typed: string) => {
  const name = typed.trim().toLowerCase()

  return name.length > 0 && !labels.some(label => label.name.toLowerCase() === name)
}

const labelsKey = (workspaceId: string) => `workspace:${workspaceId}:labels`

/** The Workspace's Labels, by name. */
export const labelsAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime
    .atom(withApi(api => api.listLabels(workspaceId)))
    .pipe(taggedWith([labelsKey(workspaceId), taskKeys.workspace(workspaceId)]))
)

export const createLabelAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly label: LabelCreate }) =>
    withApi(api => api.createLabel(input.workspaceId, input.label)).pipe(
      Reactivity.mutation([labelsKey(input.workspaceId)])
    )
)

/** Renames or recolours a Label; Tasks are read again to show it. */
export const updateLabelAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly labelId: string; readonly label: LabelUpdate }) =>
    withApi(api => api.updateLabel(input.workspaceId, input.labelId, input.label)).pipe(
      Reactivity.mutation([taskKeys.workspace(input.workspaceId)])
    )
)

/** Deletes a Label; Tasks are read again without it. */
export const deleteLabelAtom = kitmanRuntime.fn((input: { readonly workspaceId: string; readonly labelId: string }) =>
  withApi(api => api.deleteLabel(input.workspaceId, input.labelId)).pipe(
    Reactivity.mutation([taskKeys.workspace(input.workspaceId)])
  )
)
