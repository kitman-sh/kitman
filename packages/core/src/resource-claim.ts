import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { RunStatus } from './loop'

/** A shared resource's name in its Workspace, such as `stage` or `deploy:production`. */
export const ResourceName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9._:-]*$/u),
  Schema.isMinLength(1),
  Schema.isMaxLength(128)
)

/**
 * The Run that kept a resource after it settled without completing, and why. A Run of a private Team the asking Run is
 * not in is `private`, with nothing else about it.
 */
export const ClaimHolder = Schema.Struct({
  runId: Schema.optionalKey(Id),
  loopId: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(RunStatus),
  reason: Schema.optionalKey(Schema.String),
  private: Schema.optionalKey(Schema.Literal(true)),
  /** The same Loop on the same repository as the Run asking, which makes a takeover the default. */
  sameLoop: Schema.Boolean
})

export type ClaimHolder = typeof ClaimHolder.Type

/**
 * What a claim came to: `granted`, possibly after waiting or by taking it over from a kept holder; or `kept`, held by
 * a settled Run the claimant may take over.
 */
export const ClaimResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal('granted'),
    resource: ResourceName,
    takenOverFrom: Schema.optionalKey(ClaimHolder)
  }),
  Schema.Struct({ status: Schema.Literal('kept'), resource: ResourceName, holder: ClaimHolder })
])

export type ClaimResult = typeof ClaimResult.Type

/** A held resource as a person sees it. */
export const ResourceClaim = Schema.Struct({
  resource: ResourceName,
  runId: Id,
  loopId: Schema.String,
  runStatus: RunStatus,
  claimedAt: Timestamp,
  keptAt: Schema.optionalKey(Timestamp),
  keptReason: Schema.optionalKey(Schema.String),
  /** Runs waiting for it, oldest first. */
  waiting: Schema.Array(Id)
})

export type ResourceClaim = typeof ResourceClaim.Type

export const ResourceClaimList = Schema.Struct({ items: Schema.Array(ResourceClaim) })

export type ResourceClaimList = typeof ResourceClaimList.Type

/** A person letting a resource go, with why; the oldest waiting Run gets it. */
export const ClaimRelease = Schema.Struct({
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))
})

export type ClaimRelease = typeof ClaimRelease.Type
