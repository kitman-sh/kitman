import { Atom } from '@effect/atom-vue'
import type { SavedViewCreate, SavedViewUpdate } from '@kitman-sh/sdk/effect'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { innerFamily } from './inner-family'
import { kitmanRuntime, withApi } from './kitman-atoms'
import { changeInList, readPages, taskKeys } from './task-atoms'
import { readQueryParam } from './task-query'

export const savedViewsKey = (workspaceId: string) => `workspace:${workspaceId}:saved-views`

export const savedViewsAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime
    .atom(withApi(api => api.listSavedViews(workspaceId)))
    .pipe(Atom.withReactivity([savedViewsKey(workspaceId)]))
)

export const savedViewAtom = Atom.family((workspaceId: string) =>
  innerFamily((viewId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.getSavedView(workspaceId, viewId)))
      .pipe(Atom.withReactivity([savedViewsKey(workspaceId)]))
  )
)

/** An edit of a Saved View's query not yet saved, as JSON; empty for the view's own. */
export type SavedViewRequest = string

const runOptions = (request: SavedViewRequest, cursor?: string) => {
  const query = readQueryParam(request || undefined)

  return {
    ...(query === undefined ? undefined : { query }),
    ...(cursor === undefined ? undefined : { cursor })
  }
}

/** How many pages of a Saved View's Tasks are loaded. */
export const savedViewPagesAtom = Atom.family((_viewId: string) =>
  innerFamily((_request: SavedViewRequest) => Atom.make(1))
)

/** A Saved View's Tasks across the Workspace's Teams, showing pending row changes until they land. */
export const savedViewTasksAtom = Atom.family((workspaceId: string) =>
  innerFamily((viewId: string) =>
    innerFamily((request: SavedViewRequest) =>
      Atom.optimistic(
        kitmanRuntime
          .atom(get =>
            readPages(get(savedViewPagesAtom(viewId)(request)), cursor =>
              withApi(api => api.runSavedView(workspaceId, viewId, runOptions(request, cursor)))
            )
          )
          .pipe(
            Atom.withReactivity([
              savedViewsKey(workspaceId),
              taskKeys.anyTask(workspaceId),
              taskKeys.workspace(workspaceId)
            ])
          )
      )
    )
  )
)

export const changeSavedViewTasksAtom = Atom.family((workspaceId: string) =>
  innerFamily((viewId: string) =>
    innerFamily((request: SavedViewRequest) => changeInList(savedViewTasksAtom(workspaceId)(viewId)(request)))
  )
)

const changesViews = (workspaceId: string) => Reactivity.mutation([savedViewsKey(workspaceId)])

export const createSavedViewAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly view: SavedViewCreate }) =>
    withApi(api => api.createSavedView(input.workspaceId, input.view)).pipe(changesViews(input.workspaceId))
)

export const updateSavedViewAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly viewId: string; readonly change: SavedViewUpdate }) =>
    withApi(api => api.updateSavedView(input.workspaceId, input.viewId, input.change)).pipe(
      changesViews(input.workspaceId)
    )
)

export const deleteSavedViewAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly viewId: string }) =>
    withApi(api => api.deleteSavedView(input.workspaceId, input.viewId)).pipe(changesViews(input.workspaceId))
)

export const starSavedViewAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly viewId: string; readonly starred: boolean }) =>
    withApi(api => api.starSavedView(input.workspaceId, input.viewId, input.starred)).pipe(
      changesViews(input.workspaceId)
    )
)
