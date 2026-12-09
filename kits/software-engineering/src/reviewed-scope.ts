import { ScopeJudgement } from '@kitman-sh/sdk/loop'
import * as Schema from 'effect/Schema'

/** What one review judged of a criterion the implementer answered not met, on the head it read. */
export const CriterionDisposition = Schema.Struct({
  /** The criterion in the implementer's exact words. */
  criterion: Schema.String,
  /** `gap`: a numbered line that is none of the Task's criteria Kitman gave, reported and holding nothing. */
  status: Schema.Literals(['met', 'open', 'out_of_scope', 'reported', 'after_merge', 'gap']),
  /** The Task's out-of-scope case, when it is out of scope. */
  item: Schema.optionalKey(Schema.String)
})

export type CriterionDisposition = typeof CriterionDisposition.Type

/** A scope judgement with what an answer or the Task's Out of scope list leaves out, which is reported and never unmet. */
export const ReviewedScope = Schema.Struct({
  ...ScopeJudgement.fields,
  reported: Schema.optional(Schema.Array(Schema.String)),
  outOfScope: Schema.optional(Schema.Array(Schema.Struct({ part: Schema.String, item: Schema.String }))),
  /** Only the review that gave them judged these, so a scope carried to a later head has none. */
  criteria: Schema.optional(Schema.Array(CriterionDisposition)),
  /** The criteria answered after merge that a review confirmed by the code, in the implementer's words; carried until judged otherwise. */
  afterMerge: Schema.optional(Schema.Array(Schema.String)),
  /** The parts found not done that no acceptance criterion states; reported as minors, never unmet. */
  gaps: Schema.optional(Schema.Array(Schema.String)),
  /** Set only by the review whose scope seat judged the criteria Kitman gave it, on this head; never carried. */
  judged: Schema.optional(Schema.Struct({ head: Schema.String, criteria: Schema.Array(Schema.String) }))
})

export type ReviewedScope = typeof ReviewedScope.Type
