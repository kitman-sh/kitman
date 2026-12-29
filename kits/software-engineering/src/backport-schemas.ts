import { ChangeRequestResult } from '@kitman-sh/sdk/loop'
import * as Schema from 'effect/Schema'
import { ConductorOutput, UnlandedFields } from './conductor-output'

export const BackportInput = Schema.Struct({
  mergedChangeRequestId: Schema.String.annotate({
    description: 'The merged ChangeRequest whose change to apply; `kitman run start backport !123` names it.'
  }),
  branch: Schema.String.annotate({
    description: 'The branch to apply it to: the Run starts from it, and its ChangeRequest merges into it.'
  }),
  merge: Schema.optional(Schema.Boolean).annotate({
    description: 'Merges the backport once it is approved, green and mergeable, without asking.'
  }),
  hold: Schema.optional(Schema.Boolean).annotate({
    description:
      'Stops once the backport is level, green and approved, and leaves it for a person to merge, as an automatic Backport does in a Team that asks before merging.'
  })
})

export type BackportInput = typeof BackportInput.Type

export const BackportOutput = Schema.Struct({
  status: Schema.Literals([
    /** The ChangeRequest is not merged, so it has no change to apply. */
    'not_merged',
    /** A Revert took the change back out of its branch, so it is not applied elsewhere. */
    'reverted',
    /** The branch already has the change: nothing to do. */
    'nothing_to_do',
    /** The change conflicts with the branch in files the agent could not settle; nothing was opened. */
    'conflict',
    /** The backport's ChangeRequest is open, and Conductor saw it as far as `landed` says. */
    'opened'
  ]).annotate({ description: 'not_merged, reverted, nothing_to_do, conflict, or opened the backport ChangeRequest.' }),
  reason: Schema.String.annotate({ description: 'Why it ended as it did, in a line.' }),
  original: Schema.optional(
    Schema.Struct({ reference: Schema.String, url: Schema.String, title: Schema.String })
  ).annotate({ description: 'The merged ChangeRequest it backports.' }),
  changeRequest: Schema.optional(ChangeRequestResult).annotate({ description: "The backport's ChangeRequest." }),
  landed: Schema.optional(ConductorOutput).annotate({
    description: "What Conductor did with the backport's ChangeRequest."
  }),
  ...UnlandedFields
})

export type BackportOutput = typeof BackportOutput.Type
