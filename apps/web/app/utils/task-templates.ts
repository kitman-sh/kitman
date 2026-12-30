import { Atom } from '@effect/atom-vue'
import type { TaskTemplateCreate, TaskTemplateUpdate } from '@kitman-sh/sdk/effect'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { innerFamily } from './inner-family'
import { kitmanRuntime, taggedWith, withApi } from './kitman-atoms'

const templatesKey = (workspaceId: string) => `workspace:${workspaceId}:task-templates`

/** With a Team, the templates New Task offers in it; with '', all of the Workspace's. */
export const taskTemplatesAtom = Atom.family((workspaceId: string) =>
  innerFamily((teamId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.listTaskTemplates(workspaceId, teamId === '' ? {} : { teamId })))
      .pipe(taggedWith([templatesKey(workspaceId)]))
  )
)

const changesTemplates = (workspaceId: string) => Reactivity.mutation([templatesKey(workspaceId)])

export const createTaskTemplateAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly template: TaskTemplateCreate }) =>
    withApi(api => api.createTaskTemplate(input.workspaceId, input.template)).pipe(changesTemplates(input.workspaceId))
)

export const updateTaskTemplateAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly templateId: string; readonly template: TaskTemplateUpdate }) =>
    withApi(api => api.updateTaskTemplate(input.workspaceId, input.templateId, input.template)).pipe(
      changesTemplates(input.workspaceId)
    )
)

export const deleteTaskTemplateAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly templateId: string }) =>
    withApi(api => api.deleteTaskTemplate(input.workspaceId, input.templateId)).pipe(
      changesTemplates(input.workspaceId)
    )
)
