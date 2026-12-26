import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'

/** One of a Deploy Target's deploy files as a person sees it at a tag. */
export const DeployFileVersion = Schema.Union([
  Schema.Struct({
    tag: Schema.String,
    status: Schema.Literal('read'),
    hash: Schema.String,
    /** The forge's page for it at the tag's commit; absent where Kitman does not know the forge's addresses. */
    url: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({ tag: Schema.String, status: Schema.Literal('absent') }),
  Schema.Struct({ tag: Schema.String, status: Schema.Literal('unread'), reason: Schema.String })
])

export type DeployFileVersion = typeof DeployFileVersion.Type

/** A deploy file that is not as a person last approved it. */
export const DeployFileChange = Schema.Struct({
  path: Schema.String,
  /** As last approved; absent when it was no deploy file then, or nothing was approved before. */
  approved: Schema.optionalKey(DeployFileVersion),
  /** As the deploy has it; absent when it is no deploy file any more. */
  asked: Schema.optionalKey(DeployFileVersion)
})

export type DeployFileChange = typeof DeployFileChange.Type

/** What a Question that asks a person to approve a deploy's files asks about, as it was when Kitman asked. */
export const DeployFilesQuestion = Schema.Struct({
  target: Schema.String,
  /** The tag it deploys. */
  tag: Schema.String,
  /** The released tag that supplies the deploy script: `tag`, or a newer one a person chose. */
  scriptTag: Schema.String,
  /** The tag whose files were last approved for the target; absent for its first deploy. */
  approvedTag: Schema.optionalKey(Schema.String),
  files: Schema.Array(DeployFileChange),
  /** Whether an owner or admin of the Workspace, who alone may answer, can see the Run. */
  adminsReadIt: Schema.Boolean
})

export type DeployFilesQuestion = typeof DeployFilesQuestion.Type

/** The deploy files a person last approved for a Deploy Target. */
export const DeployFilesApproval = Schema.Struct({
  /** The tag they were approved at. */
  tag: Schema.String,
  files: Schema.Array(Schema.Struct({ path: Schema.String, version: DeployFileVersion })),
  approvedByUserId: Id,
  approvedAt: Timestamp
})

export type DeployFilesApproval = typeof DeployFilesApproval.Type
