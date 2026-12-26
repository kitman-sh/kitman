import { agentMaySendBug, type KitmanHosting } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import type { FoldingFailure } from '@kitman/core/kitman-feedback'
import { workspaceFeedbackSettings } from '@kitman/db'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'

/** Taken without the Kitman version, so one failure folds across versions. */
export const feedbackFingerprint = (failure: FoldingFailure) =>
  digestSha256(`kitman-feedback-fingerprint.v1:${failure.errorClass}:${failure.stepKind}:${failure.harnessKind}`, 'hex')

/** Whether the Workspace lets its agents send Kitman Feedback bugs, by its setting or else its hosting's default. */
export const agentMaySendBugIn = (db: Pick<Transaction, 'select'>, workspaceId: string, hosting: KitmanHosting) =>
  db
    .select({ agentFeedbackBugs: workspaceFeedbackSettings.agentFeedbackBugs })
    .from(workspaceFeedbackSettings)
    .where(eq(workspaceFeedbackSettings.workspaceId, workspaceId))
    .pipe(Effect.map(([row]) => agentMaySendBug({ hosting, ...row })))
