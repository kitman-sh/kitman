import { DeliveryTarget, EpicDelivery, ResolvedDeliveryTarget } from '@kitman-sh/sdk/loop'
import * as Schema from 'effect/Schema'

/** Kitman sets it when a Run starts from its Task's own, Milestone's or Project's target branch, which its work merges into. */
export const TargetBranchField = {
  targetBranch: Schema.optional(Schema.String).annotate({
    description:
      "The branch the Run's delivery merges into, as the Task, its Milestone or its Project sets it; Kitman sets it when the Run starts."
  })
}

/** The branch a base sync merges in: the Run's own, else its target branch; the default branch when neither. */
export const baseOf = (input: { readonly branch?: string | undefined; readonly targetBranch?: string | undefined }) => {
  const target = input.branch ?? input.targetBranch

  return target === undefined ? undefined : { target }
}

/** The Input fields of a Loop that delivers by the Workspace's, Team's and Project's delivery target. */
export const DeliveryFields = {
  deliveryTarget: Schema.optional(DeliveryTarget).annotate({
    description:
      "This Run's own delivery target, over its Project's, Team's and Workspace's; `default_branch` ships a hotfix."
  }),
  deliversTo: Schema.optional(ResolvedDeliveryTarget).annotate({
    description: "Where the Run's delivery lands and the layer it came from; Kitman sets it when the Run starts."
  }),
  epic: Schema.optional(EpicDelivery).annotate({
    description: "The epic the Run's Task delivers through under epic delivery; Kitman sets it when the Run starts."
  }),
  ...TargetBranchField
}

type Delivering = { readonly deliversTo?: ResolvedDeliveryTarget | undefined }

/** Passes a Run's own delivery target on to the Runs it calls; they resolve the same layers for the same Task. */
export const ownDeliveryTarget = (input: Delivering) =>
  input.deliversTo?.layer === 'run' ? { deliveryTarget: input.deliversTo.target } : undefined

/** The epic a Run delivers through, when its delivery lands on the epic branch. */
export const epicOf = (input: Delivering & { readonly epic?: EpicDelivery | undefined }) =>
  input.deliversTo?.target === 'epic_branch' ? input.epic : undefined

export const deliveryLayerWords = {
  run: 'this Run',
  project: 'its Project',
  team: 'its Team',
  workspace: 'the Workspace'
} as const
