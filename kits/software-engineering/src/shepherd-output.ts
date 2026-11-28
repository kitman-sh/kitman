import { MergedFinding, ResolvedDeliveryTarget, ResolvedReleaseTrigger } from '@kitman-sh/sdk/loop'
import * as Schema from 'effect/Schema'
import { OutOfScopeFinding } from './out-of-scope'
import { ReviewedScope } from './reviewed-scope'

/** Shepherd's Output, outside shepherd.ts so Build can import it without the review → build → shepherd cycle. */
export const ShepherdOutput = Schema.Struct({
  /** handed_back: its fix rounds ran out, and the ChangeRequest goes back to Build with what is still open. */
  status: Schema.Literals(['merged', 'ready', 'needs_you', 'handed_back']),
  /** Why it stopped, in a line a person can act on. */
  reason: Schema.String,
  fixRounds: Schema.Int,
  replies: Schema.Int,
  /** Each passed Review another Run recorded that Shepherd used for a head instead of reviewing that head again. */
  reused: Schema.optional(Schema.Array(Schema.Struct({ review: Schema.String, head: Schema.String }))),
  /** What still stands when it stopped without landing (needs_you, handed_back), so the Run and a Build above it read partial. */
  unsettled: Schema.optional(Schema.Array(Schema.String)),
  /** The Release it started after merging, when it was told to release. */
  release: Schema.optional(
    Schema.Struct({ runStatus: Schema.String, reason: Schema.String, tag: Schema.optional(Schema.String) })
  ),
  /** The release trigger the Run used and the layer it came from. */
  releaseWhen: Schema.optional(ResolvedReleaseTrigger),
  /** Where the Run's delivery landed and the layer it came from. */
  deliversTo: Schema.optional(ResolvedDeliveryTarget),
  /** What Land epic did after a sub-task merged into its epic's branch: kept it up with the default branch, or opened the epic's ChangeRequest. */
  epicLanding: Schema.optional(Schema.Struct({ status: Schema.String, reason: Schema.String })),
  /** The Build its offer starts when it hands the ChangeRequest back: that ChangeRequest, and what is still open. */
  handBack: Schema.optional(
    Schema.Struct({
      changeRequestId: Schema.String,
      words: Schema.String,
      taskId: Schema.optional(Schema.String),
      /** The ChangeRequest's target, which Build merges into. */
      branch: Schema.optional(Schema.String),
      /** The head the review that handed it back read, and its findings, so Build's first review reviews the fix. */
      reviewed: Schema.optional(Schema.String),
      earlier: Schema.optional(Schema.Array(MergedFinding)),
      outOfScopeFindings: Schema.optional(Schema.Array(OutOfScopeFinding)),
      /** That review's scope judgement, whose unmet items Build's first review judges again. */
      scope: Schema.optional(ReviewedScope)
    })
  )
})
