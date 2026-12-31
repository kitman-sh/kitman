import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { digestSha256 } from './crypto'
import { EmbedderSpaceKey, MaxEmbedderDimensions, RunnerEmbedderRoute } from './runner'

/** Canonical `Embedder space` identifier: sha256 of canonical `(model, revision, dimensions)`. */
export function embedderSpaceKey(space: {
  readonly model: string
  readonly revision: string
  readonly dimensions: number
}): string {
  return digestSha256(
    JSON.stringify({ model: space.model, revision: space.revision, dimensions: space.dimensions }),
    'hex'
  )
}

export const EmbedderState = Schema.Literals(['backfilling', 'active', 'retired'])

export type EmbedderState = (typeof EmbedderState)['Type']

export const EmbeddingSourceStatus = Schema.Literals(['pending', 'active', 'stale', 'failed'])

export type EmbeddingSourceStatus = (typeof EmbeddingSourceStatus)['Type']

export const EmbeddingUsagePurpose = Schema.Literals(['index', 'query'])

export type EmbeddingUsagePurpose = (typeof EmbeddingUsagePurpose)['Type']

export const WorkspaceEmbedderRunnerStatus = Schema.Literals(['online', 'no_runner_online'])

export type WorkspaceEmbedderRunnerStatus = (typeof WorkspaceEmbedderRunnerStatus)['Type']

/** One Runner that reports a catalogued Embedder space for a Workspace. */
export const WorkspaceEmbedderRunner = Schema.Struct({
  runnerId: Id,
  runnerName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  online: Schema.Boolean,
  routes: Schema.Array(RunnerEmbedderRoute)
})

export type WorkspaceEmbedderRunner = (typeof WorkspaceEmbedderRunner)['Type']

/** One catalogued Embedder space for a Workspace, with the Runners reporting it and their routes. */
export const WorkspaceEmbedderSpace = Schema.Struct({
  spaceKey: EmbedderSpaceKey,
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  revision: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  dimensions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MaxEmbedderDimensions)),
  firstSeenAt: Timestamp,
  lastSeenAt: Timestamp,
  runnerCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  onlineRunnerCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  runnerStatus: WorkspaceEmbedderRunnerStatus,
  routes: Schema.Array(RunnerEmbedderRoute),
  runners: Schema.Array(WorkspaceEmbedderRunner)
})

export type WorkspaceEmbedderSpace = (typeof WorkspaceEmbedderSpace)['Type']

/** The Embedder space currently selected by a Workspace. */
export const WorkspaceEmbedderSelection = Schema.Struct({
  embedderId: Id,
  spaceKey: EmbedderSpaceKey,
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  revision: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  dimensions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MaxEmbedderDimensions)),
  state: EmbedderState,
  onlineRunnerCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  runnerStatus: WorkspaceEmbedderRunnerStatus,
  savedBy: Schema.String.check(Schema.isMinLength(1)),
  savedAt: Timestamp
})

export type WorkspaceEmbedderSelection = (typeof WorkspaceEmbedderSelection)['Type']

/** A Workspace's Embedder setting (`selected: null` means `none`) alongside its catalogue of reported spaces. */
export const WorkspaceEmbedder = Schema.Struct({
  selected: Schema.NullOr(WorkspaceEmbedderSelection),
  spaces: Schema.Array(WorkspaceEmbedderSpace)
})

export type WorkspaceEmbedder = (typeof WorkspaceEmbedder)['Type']

/** Sets the Workspace Embedder to a catalogued `spaceKey`, or `null` for `none`. */
export const WorkspaceEmbedderSet = Schema.Struct({
  spaceKey: Schema.NullOr(EmbedderSpaceKey)
})

export type WorkspaceEmbedderSet = (typeof WorkspaceEmbedderSet)['Type']
