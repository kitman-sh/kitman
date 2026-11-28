import { ScopeJudgement } from '@kitman-sh/sdk/loop'
import * as Schema from 'effect/Schema'

/** What one review judged of a criterion the implementer answered not met, on the head it read. */
export const CriterionDisposition = Schema.Struct({
  /** The criterion in the implementer's exact words. */
  criterion: Schema.String,
  status: Schema.Literals(['met', 'open', 'out_of_scope', 'reported']),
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
  criteria: Schema.optional(Schema.Array(CriterionDisposition))
})

export type ReviewedScope = typeof ReviewedScope.Type
