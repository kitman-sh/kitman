import * as Schema from 'effect/Schema'

/**
 * Where a Task's merged changes are, the first that any of them has: in no full version, not known to be in one, in
 * one, or taken out. A Task with no merged change has none.
 */
export const TaskDeliveryStatus = Schema.Literals(['unreleased', 'unknown', 'released', 'reverted'])

export type TaskDeliveryStatus = typeof TaskDeliveryStatus.Type

/**
 * Where one merged ChangeRequest is: in no Release, only in prereleases, in a full version, or taken out by a revert,
 * whatever contained it before; `unknown` while a full version since it merged may contain it, because Kitman has not
 * read or recorded that version, or does not know the merge revision.
 */
export const ChangeDeliveryStatus = Schema.Literals(['merged', 'prerelease', 'unknown', 'released', 'reverted'])

export type ChangeDeliveryStatus = typeof ChangeDeliveryStatus.Type

export const DeliveredRelease = Schema.Struct({
  id: Schema.String,
  tag: Schema.String,
  version: Schema.String,
  url: Schema.optionalKey(Schema.String)
})

export type DeliveredRelease = typeof DeliveredRelease.Type

/** A Deploy Target that runs a change: the tag it runs, and since when. */
export const DeliveredTarget = Schema.Struct({
  target: Schema.String,
  tag: Schema.String,
  since: Schema.String
})

export type DeliveredTarget = typeof DeliveredTarget.Type

/** A repository's latest Release Run when it failed and has not been superseded. */
export const FailedReleaseRun = Schema.Struct({
  runId: Schema.String,
  status: Schema.String,
  outcome: Schema.optionalKey(Schema.String),
  tag: Schema.optionalKey(Schema.String)
})

export type FailedReleaseRun = typeof FailedReleaseRun.Type

/** One of a Task's merged ChangeRequests, the Releases that contain it and the Deploy Targets that run it. */
export const ChangeDelivery = Schema.Struct({
  changeRequestId: Schema.String,
  number: Schema.String,
  title: Schema.String,
  url: Schema.String,
  repoBindingId: Schema.String,
  /** The ChangeRequest's Team, whose Runs may revert it; none for one of no Team. */
  teamId: Schema.optionalKey(Schema.String),
  /** The repository's `owner/name` on its forge. */
  repository: Schema.String,
  /** The branch it merged into. */
  branch: Schema.String,
  mergeRevision: Schema.optionalKey(Schema.String),
  status: ChangeDeliveryStatus,
  /** Whether the repository has any Releases or Release Runs visible to the reader. */
  hasReleases: Schema.optionalKey(Schema.Boolean),
  /**
   * The repository's latest Release Run, when the change is not yet in a full Release (`merged` or `prerelease`) and
   * that Release Run failed without a later full Release or Release Run superseding it.
   */
  latestFailedRelease: Schema.optionalKey(FailedReleaseRun),
  /** The prereleases that contain it, oldest first; none cut after it was reverted. */
  prereleases: Schema.Array(DeliveredRelease),
  /** The first full version that contains it; none cut after it was reverted. */
  release: Schema.optionalKey(DeliveredRelease),
  /**
   * Its repository's Deploy Targets that run a Release that contains it, or one that comes after such a Release, in the
   * repository's order; none that runs a Release cut after it was reverted.
   */
  deployTargets: Schema.Array(DeliveredTarget),
  revertedAt: Schema.optionalKey(Schema.String),
  revertedByRevision: Schema.optionalKey(Schema.String)
})

export type ChangeDelivery = typeof ChangeDelivery.Type

export const TaskDelivery = Schema.Struct({
  status: TaskDeliveryStatus,
  /** Each merged ChangeRequest, by repository, then oldest first. */
  changeRequests: Schema.Array(ChangeDelivery)
})

export type TaskDelivery = typeof TaskDelivery.Type

export const changeDeliveryStatus = (change: {
  readonly reverted: boolean
  readonly released: boolean
  readonly unknown: boolean
  readonly prereleased: boolean
}): ChangeDeliveryStatus => {
  if (change.reverted) return 'reverted'

  if (change.released) return 'released'

  if (change.unknown) return 'unknown'

  return change.prereleased ? 'prerelease' : 'merged'
}

const taskStatusOf: Record<ChangeDeliveryStatus, TaskDeliveryStatus> = {
  merged: 'unreleased',
  prerelease: 'unreleased',
  unknown: 'unknown',
  released: 'released',
  reverted: 'reverted'
}

/** A Task status's place among them, from 1, as Task lists group by it. */
export const taskDeliveryRank = (status: TaskDeliveryStatus) => TaskDeliveryStatus.literals.indexOf(status) + 1

/** The Task's status from its merged changes' own; none for no change. Task lists filter and group by the same rule. */
export const taskDeliveryStatus = (
  changes: readonly { readonly status: ChangeDeliveryStatus }[]
): TaskDeliveryStatus | undefined =>
  TaskDeliveryStatus.literals.find(status => changes.some(change => taskStatusOf[change.status] === status))
