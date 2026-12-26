import type { DeployFile } from '@kitman/core'
import { toDate } from '@kitman/core/time'
import { deployApprovals } from '@kitman/db'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb } from './db'
import { DeployFileReader } from './deploy-file-reader'

const files: readonly DeployFile[] = [
  { path: '.kitman/deploy', status: 'read', kind: 'file', hash: 'd'.repeat(40) },
  { path: 'kitman.config.ts', status: 'read', kind: 'file', hash: 'c'.repeat(40) }
]

/** A forge whose deploy files are the same at every commit. */
export const UnchangedDeployFiles = Layer.succeed(DeployFileReader, { at: () => Effect.succeed(files) })

/** A person's approval of the `UnchangedDeployFiles` of a target, so its deploys start without a Question. */
export const approveUnchangedDeployFiles = (approval: {
  readonly workspaceId: string
  readonly repoBindingId: string
  readonly target: string
}) =>
  KitmanDb.use(db =>
    db
      .insert(deployApprovals)
      .values({
        ...approval,
        tag: 'v1.0.0',
        revision: '0'.repeat(40),
        filesJson: files,
        verificationId: 'an-earlier-deploy',
        questionId: 'an-earlier-question',
        approvedByUserId: 'user-1',
        approvedAt: toDate(0)
      })
      .onConflictDoNothing()
  )
