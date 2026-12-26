import * as Schema from 'effect/Schema'
import { ReleasedTag } from './work-unit'

/** One of a Deploy Target's deploy files at a commit: its git hash there, no file there, or why its hash cannot be read. */
export const DeployFile = Schema.Union([
  Schema.Struct({
    path: Schema.String,
    status: Schema.Literal('read'),
    /** A directory's hash is its tree's, so it covers everything below it. */
    kind: Schema.Literals(['file', 'directory']),
    hash: Schema.String
  }),
  Schema.Struct({ path: Schema.String, status: Schema.Literal('absent') }),
  Schema.Struct({ path: Schema.String, status: Schema.Literal('unread'), reason: Schema.String })
])

export type DeployFile = typeof DeployFile.Type

/** A Deploy Target's deploy files, by path, at the tag that supplies the deploy script. */
export const DeployFiles = Schema.Struct({
  ...ReleasedTag.fields,
  files: Schema.Array(DeployFile)
})

export type DeployFiles = typeof DeployFiles.Type
