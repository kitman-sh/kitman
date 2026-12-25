import type { AgentBugPayload } from '@kitman/core/kitman-feedback'
import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'

/** Its writes join the transaction it is called in. */
export interface ConfirmedFeedbackFilerValue {
  /** False when this control plane neither files nor forwards Kitman Feedback. */
  readonly configured: boolean
  readonly file: (feedback: {
    readonly id: string
    readonly submissionId: string
    readonly workspaceId: string
    readonly personId: string
    readonly payload: AgentBugPayload
  }) => Effect.Effect<{ readonly id: string }, Error>
}

export class ConfirmedFeedbackFiler extends Context.Service<ConfirmedFeedbackFiler, ConfirmedFeedbackFilerValue>()(
  'ConfirmedFeedbackFiler'
) {}
