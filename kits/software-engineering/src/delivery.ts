import { DeliveryTarget, EpicDelivery, ResolvedDeliveryTarget } from '@kitman-sh/sdk/loop'
import * as Schema from 'effect/Schema'

/** The Input fields of a Loop that delivers by the Workspace's, Team's and Project's delivery target. */
export const DeliveryFields = {
  /** This Run's own delivery target, over its Project's, Team's and Workspace's; `default_branch` ships a hotfix. */
  deliveryTarget: Schema.optional(DeliveryTarget),
  /** Where the Run's delivery lands and the layer it came from; Kitman sets it when the Run starts. */
  deliversTo: Schema.optional(ResolvedDeliveryTarget),
  /** The epic the Run's Task delivers through under epic delivery; Kitman sets it when the Run starts. */
  epic: Schema.optional(EpicDelivery)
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
