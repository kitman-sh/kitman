import { versionContains } from '@kitman/core/release'
import { currentDate } from '@kitman/core/time'
import { feedbackBlockers, feedbackDrafts, kitmanFeedback, missions, tasks } from '@kitman/db'
import { TaskProgress } from '@kitman/tasks/application'
import { TaskId } from '@kitman/tasks/domain'
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import * as Cause from 'effect/Cause'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import { KitmanDb } from './db'
import { storeEventOnceIn } from './event.service'
import { pmEventKeys } from './mission-event-names'
import { missionCorrelation, pmEvent } from './pm-event-envelope'
import { intakeIn } from './program-events'

/** A Kitman fix a Mission waited on is running on this control plane; recorded once per Feedback and blocker Task. */
export const feedbackFixedEvent = 'feedback.fixed'

/** The version this control plane was built as, KITMAN_VERSION; none for a development build, which contains no fix. */
export const runningKitmanVersionConfig = Config.String('KITMAN_VERSION').pipe(
  Config.withDefault(''),
  Config.map(version => (version.trim() === '' ? undefined : version.trim()))
)

/** Which blockers to look at: those of these Feedback, these blocker rows, or every open one. */
export type FeedbackFixScope = {
  readonly feedbackIds?: readonly string[]
  readonly blockerIds?: readonly string[]
}

/** The Feedback a blocker waits on: its own, or what its idea draft was sent as. */
const blockedFeedbackId = sql<string>`coalesce(${feedbackBlockers.feedbackId}, ${feedbackDrafts.sentFeedbackId})`

/**
 * Records feedback.fixed and completes the blocker Task, in one transaction, for each open blocker whose Feedback is
 * resolved with a fix Release tag that `runningVersion` contains. A fix not yet running records nothing.
 */
export const reconcileFeedbackFixes = (runningVersion: string | undefined, scope: FeedbackFixScope = {}) =>
  Effect.gen(function* () {
    if (runningVersion === undefined) return 0

    if (scope.feedbackIds?.length === 0 || scope.blockerIds?.length === 0) return 0

    const db = yield* KitmanDb
    const progress = yield* TaskProgress

    const open = yield* db
      .select({
        id: feedbackBlockers.id,
        workspaceId: feedbackBlockers.workspaceId,
        missionId: feedbackBlockers.missionId,
        blockerTaskId: feedbackBlockers.blockerTaskId,
        feedbackId: kitmanFeedback.id,
        fixReleaseTag: kitmanFeedback.fixReleaseTag
      })
      .from(feedbackBlockers)
      .leftJoin(feedbackDrafts, eq(feedbackDrafts.id, feedbackBlockers.draftId))
      .innerJoin(kitmanFeedback, eq(kitmanFeedback.id, blockedFeedbackId))
      .where(
        and(
          isNull(feedbackBlockers.fixedAt),
          isNotNull(kitmanFeedback.resolution),
          isNotNull(kitmanFeedback.fixReleaseTag),
          scope.feedbackIds === undefined ? undefined : inArray(kitmanFeedback.id, [...scope.feedbackIds]),
          scope.blockerIds === undefined ? undefined : inArray(feedbackBlockers.id, [...scope.blockerIds])
        )
      )

    let recorded = 0

    for (const blocker of open) {
      const fixReleaseTag = blocker.fixReleaseTag

      if (fixReleaseTag === null || !versionContains(runningVersion, fixReleaseTag)) continue

      const fixed = yield* db.transaction(tx =>
        Effect.gen(function* () {
          const now = yield* currentDate

          // Before the Event, as a Task change takes its row and then Event admission's Workspace lock.
          const [task] = yield* tx
            .select({ teamId: tasks.teamId })
            .from(tasks)
            .where(eq(tasks.id, blocker.blockerTaskId))
            .for('no key update')

          // A reconciliation running beside this one records nothing for it.
          const [claimed] = yield* tx
            .update(feedbackBlockers)
            .set({ fixedAt: now })
            .where(and(eq(feedbackBlockers.id, blocker.id), isNull(feedbackBlockers.fixedAt)))
            .returning({ id: feedbackBlockers.id })

          if (claimed === undefined) return false

          const [mission] = yield* tx
            .select({ visionId: missions.visionId })
            .from(missions)
            .where(eq(missions.id, blocker.missionId))

          const correlation = missionCorrelation(blocker.missionId, mission?.visionId)

          const event = pmEvent({
            eventType: feedbackFixedEvent,
            workspaceId: blocker.workspaceId,
            teamId: task?.teamId ?? undefined,
            producer: 'kitman_feedback',
            subject: { kind: 'mission', id: blocker.missionId },
            version: now.getTime(),
            at: now,
            ...pmEventKeys(feedbackFixedEvent, blocker.feedbackId, blocker.blockerTaskId),
            occurrence: blocker.blockerTaskId,
            correlation,
            data: {
              ...correlation,
              feedbackId: blocker.feedbackId,
              blockerTaskId: blocker.blockerTaskId,
              fixReleaseTag
            }
          })

          const { stored, inserted } = yield* storeEventOnceIn(tx, event)

          // A second blocker row for the same Feedback and Task, one by its draft, finds the Event already recorded.
          if (!inserted) return false

          yield* intakeIn(tx, stored)
          yield* progress.complete({
            taskId: TaskId.make(blocker.blockerTaskId),
            actor: { type: 'system', id: `kitman_feedback:${blocker.feedbackId}` }
          })

          return true
        })
      )

      if (fixed) recorded++
    }

    return recorded
  })

const reconcileRetries = 2

/** After its trigger committed, so a failure leaves that write standing; the next start reconciles again. */
export const reconcileCommittedFeedback = (runningVersion: string | undefined, scope: FeedbackFixScope) =>
  reconcileFeedbackFixes(runningVersion, scope).pipe(
    Effect.retry({ times: reconcileRetries }),
    Effect.catchCause(cause => Effect.logWarning('feedback_fix_reconcile_failed', Cause.pretty(cause))),
    Effect.asVoid
  )
