import * as Schema from 'effect/Schema'
import { ChangeRequestStatus } from './change-request'

/** A ChangeRequest as a revert names it: by its number as its forge writes it, such as `!42`. */
export const NamedChangeRequest = Schema.Struct({
  id: Schema.String,
  /** `!42` on GitLab, Azure DevOps and Gitee, `#42` elsewhere. */
  reference: Schema.String,
  title: Schema.String,
  url: Schema.String,
  mergeRevision: Schema.optionalKey(Schema.String)
})

export type NamedChangeRequest = typeof NamedChangeRequest.Type

/** A Release that contains a ChangeRequest. */
export const ContainingRelease = Schema.Struct({
  tag: Schema.String,
  version: Schema.String,
  prerelease: Schema.Boolean,
  url: Schema.optionalKey(Schema.String)
})

export type ContainingRelease = typeof ContainingRelease.Type

/** How many later ChangeRequests into its branch a merged ChangeRequest's read names. */
export const laterChangeRequestsLimit = 50

/** A ChangeRequest of the Run's Team and repository, as a Loop that takes its change back out reads it. */
export const MergedChangeRequest = Schema.Struct({
  ...NamedChangeRequest.fields,
  status: ChangeRequestStatus,
  /** The branch it merges, or merged, into. */
  targetBranch: Schema.String,
  mergedAt: Schema.optionalKey(Schema.String),
  /** When a revert took it out of its branch, and the commit that did, where known. */
  reverted: Schema.optionalKey(Schema.Struct({ at: Schema.String, revision: Schema.optionalKey(Schema.String) })),
  /** The Tasks it delivers. */
  tasks: Schema.Array(Schema.Struct({ id: Schema.String, key: Schema.String, title: Schema.String })),
  /** The Releases Kitman recorded that contain it, oldest first. */
  releases: Schema.Array(ContainingRelease),
  /** The ChangeRequests merged into its branch after it, oldest first, up to `laterChangeRequestsLimit`. */
  later: Schema.Array(NamedChangeRequest)
})

export type MergedChangeRequest = typeof MergedChangeRequest.Type

/** What Kitman recorded once a revert of a merged ChangeRequest landed. */
export const RecordedRevert = Schema.Struct({
  revertedAt: Schema.String,
  /** The commit the revert merged as, where its forge has said. */
  revision: Schema.optionalKey(Schema.String),
  /** The Tasks the ChangeRequest delivers; `state` is the one each moved back to, absent for one left where it was. */
  tasks: Schema.Array(
    Schema.Struct({ id: Schema.String, key: Schema.String, state: Schema.optionalKey(Schema.String) })
  )
})

export type RecordedRevert = typeof RecordedRevert.Type
