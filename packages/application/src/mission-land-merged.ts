import { isReleaseRun } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { changeRequests, repoBindings, type runs } from '@kitman/db'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { conductorLoop } from './conductor-loop'
import { storeEventIn } from './event.service'
import { ancestorRunsIn } from './mission-delivery-grant'
import { missionLandMergedEvent, pmEventKeys } from './mission-event-names'
import { missionCorrelation, pmEvent } from './pm-event-envelope'
import { intakeIn } from './program-events'
import type { Transaction } from './program-journal'
import { releasedRevisionsIn, resolveReleaseTriggerIn } from './release-trigger'
import { runSubjectsIn } from './run-events'

type RunRow = typeof runs.$inferSelect

const textOf = (value: JsonValue | null | undefined, key: string) => {
  const field = RuntimeType.isJsonObject(value) ? value[key] : undefined

  return RuntimeType.isString(field) && field !== '' ? field : undefined
}

/**
 * Records `mission.land_merged` for a Conductor Run of a Mission that ended with its ChangeRequest merged into the
 * repository's default branch. A merge a Release made, or one whose revision nobody recorded, records none.
 */
export const missionLandMergedIn = (tx: Transaction, run: RunRow) =>
  Effect.gen(function* () {
    if (run.loopId !== conductorLoop || run.status !== 'completed' || textOf(run.outputJson, 'status') !== 'merged')
      return

    const changeRequestId = textOf(run.inputJson, 'changeRequestId')

    if (changeRequestId === undefined) return

    const { missionId, visionId } = yield* runSubjectsIn(tx, run)

    if (missionId === undefined) return

    if ((yield* ancestorRunsIn(tx, run)).some(isReleaseRun)) return

    const [merged] = yield* tx
      .select({
        repoBindingId: changeRequests.repoBindingId,
        branch: changeRequests.targetBranch,
        mergeRevision: changeRequests.mergeRevision
      })
      .from(changeRequests)
      .innerJoin(repoBindings, eq(repoBindings.id, changeRequests.repoBindingId))
      .where(
        and(
          eq(changeRequests.id, changeRequestId),
          eq(changeRequests.workspaceId, run.workspaceId),
          eq(changeRequests.targetBranch, repoBindings.defaultTargetBranch)
        )
      )
      .limit(1)

    if (merged === undefined) return

    const { repoBindingId, branch } = merged
    // Conductor knows the revision only of a merge it made; one made elsewhere, Kitman recorded.
    const revision = textOf(run.outputJson, 'revision') ?? (merged.mergeRevision || undefined)

    if (revision === undefined) return

    const { trigger } = yield* resolveReleaseTriggerIn(tx, {
      workspaceId: run.workspaceId,
      teamId: run.teamId ?? undefined,
      projectId: missionId
    })

    const released = yield* releasedRevisionsIn(tx, repoBindingId, [revision])
    const at = run.completedAt ?? run.updatedAt
    const occurrence = String(at.getTime())

    const event = yield* storeEventIn(
      tx,
      pmEvent({
        eventType: missionLandMergedEvent,
        workspaceId: run.workspaceId,
        teamId: run.teamId ?? undefined,
        producer: 'run_records',
        subject: { kind: 'mission', id: missionId },
        version: at.getTime(),
        at,
        ...pmEventKeys(missionLandMergedEvent, run.id, occurrence),
        occurrence,
        correlation: missionCorrelation(missionId, visionId),
        data: {
          runId: run.id,
          repoBindingId,
          revision,
          branch,
          releaseTrigger: trigger,
          alreadyReleased: released.has(revision)
        }
      })
    )

    yield* intakeIn(tx, event)
  })
