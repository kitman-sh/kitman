import { ReleaseTrigger } from '@kitman-sh/sdk/loop'
import * as Schema from 'effect/Schema'
import { DeliveryFields } from './delivery'
import { SurfaceLook } from './look'

/** A Look or review finding passed into Conductor's merge decision, with severity and how it was settled. */
export const SettledFinding = Schema.Struct({
  id: Schema.String,
  severity: Schema.String,
  source: Schema.Literals(['look', 'review']),
  detail: Schema.String,
  settlement: Schema.String
})

export type SettledFinding = typeof SettledFinding.Type

/** Conductor's Input, outside conductor.ts so `relanded` can keep it while the Loops Conductor calls load. */
export const ConductorInput = Schema.Struct({
  changeRequestId: Schema.String.annotate({
    description: 'The open ChangeRequest to see through to merge; the Run works on its branch.'
  }),
  changeRequestNumber: Schema.optional(Schema.String).annotate({
    description: "The forge's number for the ChangeRequest, used in the merge decision question and action label."
  }),
  builtHead: Schema.optional(Schema.String).annotate({
    description:
      'The head revision built by the calling Build; `look` pairs and `findings` are shown in the merge decision only while the ChangeRequest is at this head.'
  }),
  look: Schema.optional(Schema.Array(SurfaceLook)).annotate({
    description:
      "What the calling Build's last review round saw of each Surface the change touches, before and after it, as Run Files."
  }),
  findings: Schema.optional(Schema.Array(SettledFinding)).annotate({
    description: 'Look and review findings from the calling Build, with severity and how each was settled.'
  }),
  taskId: Schema.optional(Schema.String).annotate({
    description: 'The Task the ChangeRequest delivers, whose release trigger and delivery target the Run uses.'
  }),
  merge: Schema.optional(Schema.Boolean).annotate({
    description: 'Merges once it is approved, green and mergeable, without asking.'
  }),
  hold: Schema.optional(Schema.Boolean).annotate({
    description:
      'Stops as ready once it is level with its target, green and approved, merging nothing and asking nothing about a merge; it catches up a ChangeRequest that is only behind.'
  }),
  level: Schema.optional(Schema.Boolean).annotate({
    description:
      'Merges only a head level with its target, read again on its turn, catching up first even where the forge would merge it behind.'
  }),
  freshMerge: Schema.optional(Schema.Boolean).annotate({
    description:
      'Merges its target in once before anything else, also when it is only behind, so no fix starts from a stale head.'
  }),
  head: Schema.optional(Schema.String).annotate({
    description:
      'The head approved to merge, as a Release approved it: Conductor merges it, or a head its own catch-up pushed from it, and stops for a person at any other.'
  }),
  notRun: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: 'Why each test verify never ran is unverified, for the person asked whether to merge.'
  }),
  notRunAccepted: Schema.optional(Schema.Boolean).annotate({
    description:
      'A person already said to merge it with the tests `notRun` names unrun, so with `merge` only others verify never ran hold it back.'
  }),
  unattended: Schema.optional(Schema.Boolean).annotate({
    description:
      'With `merge`, for a Loop that waits on it: has Kitman review a head nobody approved without asking, and stops as needs you, rather than ask, at a head with tests verify never ran.'
  }),
  branch: Schema.optional(Schema.String).annotate({
    description: "The target branch, for merging it in on a conflict, when Kitman does not say the ChangeRequest's own."
  }),
  maxCycles: Schema.optional(Schema.Int).annotate({
    description: 'Times it looks at the ChangeRequest before asking whether to go on; 20 when left out.'
  }),
  releaseTrigger: Schema.optional(ReleaseTrigger).annotate({
    description:
      "This Run's own release trigger, over its Mission's, Team's and Workspace's; `merge` releases this merge, as for a hotfix."
  }),
  backportTo: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      'Live branches each merge is backported to without asking, as a Team sets with an Input Default; every other live branch is only offered a Backport.'
  }),
  offersBackports: Schema.optional(Schema.Boolean).annotate({
    description: "false offers and starts no Backport after the merge, as a Backport's own Conductor does."
  }),
  ...DeliveryFields
})

export type ConductorInput = typeof ConductorInput.Type
