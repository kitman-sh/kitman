import type { FeedbackPreviewRequest } from '@kitman/core'
import { kitmanRuntime, withApi } from './kitman-atoms'

export const previewFeedbackAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly request: FeedbackPreviewRequest }) =>
    withApi(api => api.previewFeedback(input.workspaceId, input.request))
)

export const sendFeedbackAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly previewToken: string }) =>
    withApi(api => api.sendFeedback(input.workspaceId, { previewToken: input.previewToken }))
)
