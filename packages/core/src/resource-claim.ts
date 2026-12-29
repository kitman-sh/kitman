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
 * The Run that kept a resource after its program died without ending, and why. A Run of a private Team the asking Run is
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
 * a Run whose program died, which the claimant may take over.
 */
export const ClaimResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal('granted'),
    resource: ResourceName,
    takenOverFrom: Schema.optionalKey(ClaimHolder),
    /** What the Run before it handed over as it let go; left out when that Run ended, crashed or handed nothing. */
    handed: Schema.optionalKey(Schema.Json)
  }),
  Schema.Struct({ status: Schema.Literal('kept'), resource: ResourceName, holder: ClaimHolder })
])

export type ClaimResult = typeof ClaimResult.Type

/** A Run waiting for a resource, as its holder sees it: the ChangeRequest it claims for, and what its claim offered. */
export const ClaimOffer = Schema.Struct({
  runId: Id,
  changeRequestId: Schema.optionalKey(Id),
  offer: Schema.optionalKey(Schema.Json)
})

export type ClaimOffer = typeof ClaimOffer.Type

/** A person holding a resource by hand, so no Run gets it until they let it go, and why. */
export const ResourceHold = Schema.Struct({
  actorType: Schema.String,
  actorId: Schema.String,
  /** The person's name, when Kitman knows it. */
  name: Schema.optionalKey(Schema.String),
  reason: Schema.String,
  heldAt: Timestamp,
  /** ChangeRequests let through: a Run claiming for one of them gets the resource while it stays held. */
  letThrough: Schema.Array(Id)
})

export type ResourceHold = typeof ResourceHold.Type

/**
 * A held resource as a person sees it: by a Run, by a person, or both, when a person holds what a Run has yet to let
 * go of.
 */
export const ResourceClaim = Schema.Struct({
  resource: ResourceName,
  runId: Schema.optionalKey(Id),
  loopId: Schema.optionalKey(Schema.String),
  runStatus: Schema.optionalKey(RunStatus),
  claimedAt: Schema.optionalKey(Timestamp),
  keptAt: Schema.optionalKey(Timestamp),
  keptReason: Schema.optionalKey(Schema.String),
  heldBy: Schema.optionalKey(ResourceHold),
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

/** A person holding a resource, with why; no Run gets it until it is let go. */
export const ClaimHoldInput = Schema.Struct({
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))
})

export type ClaimHoldInput = typeof ClaimHoldInput.Type

/** A ChangeRequest let through the merge turn its target's hold keeps. */
export const MergeThrough = Schema.Struct({ resource: ResourceName, changeRequestId: Id })

export type MergeThrough = typeof MergeThrough.Type

/**
 * The claim's resource for the turn to merge into `branch` of a RepoBinding, as Conductor takes it: `merge:<RepoBinding
 * id>:<branch>`, or `merge:<branch>` without one.
 */
export const mergeTurnResource = (repoBindingId: string | undefined, branch: string) =>
  resourceNameOf(`merge:${repoBindingId === undefined ? '' : `${repoBindingId}:`}${branch}`)

export const isMergeTurn = (resource: string) => resource.startsWith(mergeTurnResource(undefined, ''))

/** `name` as a ResourceName: lowercased, each run of other characters, such as a branch's `/`, made `-`. */
export const resourceNameOf = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9._:-]+/g, '-')
    .slice(0, 128)
