import { LiveBranchSource, MergedFinding, ResolvedDeliveryTarget, ResolvedReleaseTrigger } from '@kitman-sh/sdk/loop'
import * as Schema from 'effect/Schema'
import { OutOfScopeFinding } from './out-of-scope'
import { ReviewedScope } from './reviewed-scope'
import { Unrequired } from './unrequired'

/** What a hand-back gives the Build its offer starts. */
export const HandBack = Schema.Struct({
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

/** A Backport Conductor offers after a merge: the Input its offer starts it with. */
export const BackportOffer = Schema.Struct({
  mergedChangeRequestId: Schema.String,
  branch: Schema.String,
  title: Schema.String,
  /** Why the branch is live. */
  source: LiveBranchSource
})

export type BackportOffer = typeof BackportOffer.Type

/** A Backport Conductor started itself, for a branch its Input names in `backportTo`. */
export const BackportStarted = Schema.Struct({
  branch: Schema.String,
  status: Schema.String,
  reason: Schema.String
})

/** Conductor's Output, outside conductor.ts so Build can import it without the review → build → conductor cycle. */
export const ConductorOutput = Schema.Struct({
  status: Schema.Literals(['merged', 'ready', 'needs_you', 'handed_back']).annotate({
    description:
      'handed_back: its fix rounds ran out, and the ChangeRequest goes back to Build with what is still open.'
  }),
  reason: Schema.String.annotate({ description: 'Why it stopped, in a line a person can act on.' }),
  fixRounds: Schema.Int.annotate({ description: 'Fix rounds it ran on failing checks and review findings.' }),
  replies: Schema.Int.annotate({ description: 'Replies it posted to comments on the ChangeRequest.' }),
  passes: Schema.optional(Schema.Int).annotate({
    description: 'The looks it took: each read the ChangeRequest and did what that read said was next.'
  }),
  revision: Schema.optional(Schema.String).annotate({
    description: 'The merge revision, once it merged the ChangeRequest.'
  }),
  reused: Schema.optional(Schema.Array(Schema.Struct({ review: Schema.String, head: Schema.String }))).annotate({
    description:
      'Each passed Review another Run recorded that Conductor used for a head instead of reviewing that head again.'
  }),
  unrequired: Schema.optional(Schema.Array(Unrequired)).annotate({
    description:
      'The checks that failed though the target branch does not require them, so they held nothing up: at the last head it read, and at the head of the train it landed with; with a sign-off check, the commits without a sign-off.'
  }),
  unsettled: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      'What still stands when it stopped without landing (needs_you, handed_back), so the Run and a Build above it read partial.'
  }),
  notStarted: Schema.optional(Schema.String).annotate({
    description:
      'Why Kitman started no Conductor, when the ChangeRequest was taken over from the Loop that asked what to do about it.'
  }),
  conflicts: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      'With hold, the files merging the target in conflicted on when it could not settle them; empty when the forge said it conflicts and the merge named none.'
  }),
  release: Schema.optional(
    Schema.Struct({ runStatus: Schema.String, reason: Schema.String, tag: Schema.optional(Schema.String) })
  ).annotate({ description: 'The Release it started after merging, when it was told to release.' }),
  releaseWhen: Schema.optional(ResolvedReleaseTrigger).annotate({
    description: 'The release trigger the Run used and the layer it came from.'
  }),
  deliversTo: Schema.optional(ResolvedDeliveryTarget).annotate({
    description: "Where the Run's delivery landed and the layer it came from."
  }),
  backports: Schema.optional(Schema.Array(BackportOffer)).annotate({
    description:
      'Each other live branch of the repository after the merge, offered a Backport that starts only when a person takes it.'
  }),
  backportsUnread: Schema.optional(Schema.String).annotate({
    description: 'Why it could not read the live branches after the merge, so it offered and started no Backport.'
  }),
  backported: Schema.optional(Schema.Array(BackportStarted)).annotate({
    description: 'The Backports it started itself, for the live branches its `backportTo` names, and how each ended.'
  }),
  epicLanding: Schema.optional(Schema.Struct({ status: Schema.String, reason: Schema.String })).annotate({
    description:
      "What Land epic did after a sub-task merged into its epic's branch: kept it up with the default branch, or opened the epic's ChangeRequest."
  }),
  handBack: Schema.optional(HandBack).annotate({
    description:
      'The Build its offer starts when it hands the ChangeRequest back: that ChangeRequest, and what is still open.'
  })
})

/**
 * What the calling Loop's Output reports as `unsettled` when no Conductor started. One that ran reports its own, which
 * Kitman reads from its Child Run.
 */
export const unlanded = ({ notStarted, unsettled = [] }: typeof ConductorOutput.Type): readonly string[] =>
  notStarted === undefined ? [] : unsettled

/** `unlanded` for an Output that has nothing else `unsettled`. */
export const unlandedOutput = (landed: typeof ConductorOutput.Type) => {
  const unsettled = unlanded(landed)

  return unsettled.length === 0 ? undefined : { unsettled }
}

/** The Output field `unlandedOutput` fills. */
export const UnlandedFields = {
  unsettled: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: 'That the ChangeRequest is open with no Conductor to land it, so the Run reads partial.'
  })
}
