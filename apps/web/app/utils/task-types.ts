import { Atom } from '@effect/atom-vue'
import type { TaskTypeCreate, TaskTypeUpdate } from '@kitman-sh/sdk/effect'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { kitmanRuntime, taggedWith, withApi } from './kitman-atoms'
import { taskKeys } from './task-atoms'

const taskTypesKey = (workspaceId: string) => `workspace:${workspaceId}:task-types`

/** The Workspace's Task Types, in order, each with its Task count. */
export const taskTypesAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime
    .atom(withApi(api => api.listTaskTypes(workspaceId)))
    .pipe(taggedWith([taskTypesKey(workspaceId), taskKeys.workspace(workspaceId)]))
)

const changesTypes = (workspaceId: string) =>
  Reactivity.mutation([taskTypesKey(workspaceId), taskKeys.workspace(workspaceId)])

export const createTaskTypeAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly type: TaskTypeCreate }) =>
    withApi(api => api.createTaskType(input.workspaceId, input.type)).pipe(changesTypes(input.workspaceId))
)

export const updateTaskTypeAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly typeId: string; readonly type: TaskTypeUpdate }) =>
    withApi(api => api.updateTaskType(input.workspaceId, input.typeId, input.type)).pipe(
      changesTypes(input.workspaceId)
    )
)

export const setDefaultTaskTypeAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly typeId: string }) =>
    withApi(api => api.setDefaultTaskType(input.workspaceId, input.typeId)).pipe(changesTypes(input.workspaceId))
)

/** Removes a Type; its Tasks move to the replacement. */
export const removeTaskTypeAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly typeId: string; readonly replacementId: string }) =>
    withApi(api => api.removeTaskType(input.workspaceId, input.typeId, { replacementId: input.replacementId })).pipe(
      changesTypes(input.workspaceId)
    )
)
