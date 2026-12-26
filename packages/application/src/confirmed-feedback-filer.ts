import type { KitmanHosting } from '@kitman/core'
import type { AgentBugPayload } from '@kitman/core/kitman-feedback'
import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'

/** Its writes join the transaction it is called in. */
export interface ConfirmedFeedbackFilerValue {
  /** False when this control plane neither files nor forwards Kitman Feedback. */
  readonly configured: boolean
  readonly hosting: KitmanHosting
  /** The version this control plane was built as; none for a development build. */
  readonly kitmanVersion: string | undefined
  readonly file: (feedback: {
    readonly id: string
    readonly submissionId: string
    readonly workspaceId: string
    /** The person who confirmed it, or the agent the Workspace lets send it, from one of the Runs it reports. */
    readonly sender:
      | { readonly type: 'person'; readonly id: string }
      | { readonly type: 'agent'; readonly id: string; readonly runId: string | undefined }
    readonly payload: AgentBugPayload
  }) => Effect.Effect<{ readonly id: string }, Error>
}

export class ConfirmedFeedbackFiler extends Context.Service<ConfirmedFeedbackFiler, ConfirmedFeedbackFilerValue>()(
  'ConfirmedFeedbackFiler'
) {}
