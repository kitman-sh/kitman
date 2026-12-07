import type { FeedbackPreviewRequest } from '@kitman/core'
import { Atom } from '@effect/atom-vue'
import { kitmanRuntime, withApi } from './kitman-atoms'

export const previewFeedbackAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly request: FeedbackPreviewRequest }) =>
    withApi(api => api.previewFeedback(input.workspaceId, input.request))
)

export const sendFeedbackAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly previewToken: string }) =>
    withApi(api => api.sendFeedback(input.workspaceId, { previewToken: input.previewToken }))
)

export const sentFeedbackAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(withApi(api => api.listFeedback(workspaceId)))
)

export const feedbackDraftsAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(withApi(api => api.listFeedbackDrafts(workspaceId)))
)

export const feedbackDraftsPageAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly cursor: string }) =>
    withApi(api => api.listFeedbackDrafts(input.workspaceId, { cursor: input.cursor }))
)

export const discardFeedbackDraftAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly draftId: string }) =>
    withApi(api => api.discardFeedbackDraft(input.workspaceId, input.draftId))
)

export const sentFeedbackPageAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly cursor: string }) =>
    withApi(api => api.listFeedback(input.workspaceId, { cursor: input.cursor }))
)
