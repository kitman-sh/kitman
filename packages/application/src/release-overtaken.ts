import { defaultDeployTarget, releasedBefore, releaseSetLoop } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { releases, runs } from '@kitman/db'
import { readableRun, readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, desc, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { runningOn } from './deploy-records'
import type { Transaction } from './program-journal'
import { undeployedTargetsOf } from './release-events'

type ReleaseRun = typeof runs.$inferSelect

/** The Deploy Targets a failed Release has left to deploy to: those its Deploys failed on, else the one it was for. */
const targetsLeft = (tx: Transaction, failed: ReleaseRun) =>
  Effect.gen(function* () {
    const undeployed = yield* undeployedTargetsOf(tx, failed.id)

    if (undeployed.length > 0) return undeployed

    const input = RuntimeType.isJsonObject(failed.inputJson) ? failed.inputJson : {}

    if (input.deploy === false) return []

    return [RuntimeType.isString(input.deployTarget) ? input.deployTarget : defaultDeployTarget]
  })

/** The tag a Release Run published, or the one it continued. */
const publishedTagOf = (tx: Transaction, repoBindingId: string, failed: ReleaseRun, continued: string | null) =>
  Effect.map(
    tx
      .select({ tag: releases.tag, publishedAt: releases.publishedAt })
      .from(releases)
      .where(
        and(
          eq(releases.repoBindingId, repoBindingId),
          inArray(releases.runId, [failed.id, ...(continued === null ? [] : [continued])])
        )
      )
      .orderBy(desc(releases.publishedAt), desc(releases.id))
      .limit(1),
    ([release]) => release
  )

/** The Release `target` runs now, with the Run that published it, as the reader may see them. */
const releaseOn = (tx: Transaction, repoBindingId: string, target: string, reader: TeamReaderValue) =>
  Effect.gen(function* () {
    const running = yield* runningOn(tx, repoBindingId, target)

    if (running === undefined) return undefined

    const [release] = yield* tx
      .select({
        tag: releases.tag,
        publishedAt: releases.publishedAt,
        runId: runs.id,
        startedAt: runs.createdAt
      })
      .from(releases)
      .leftJoin(runs, and(eq(runs.id, releases.runId), readableRun(reader)))
      .where(
        and(
          eq(releases.repoBindingId, repoBindingId),
          eq(releases.tag, running.tag),
          readableTeam(releases.teamId, reader)
        )
      )
      .limit(1)

    return release
  })

/**
 * The later Release of the same repository that every Deploy Target a failed Release has left runs now, whatever its
 * scope, so that deploying the failed one would step back; undefined when a target runs none. A Release that published
 * no tag has no version to compare, so one is later when it started, or was published with no Run, after it started. A
 * Release Set spans repositories, so none overtakes it.
 */
export const releaseOvertaking = (
  tx: Transaction,
  failed: ReleaseRun,
  { continuedRunId, reader }: { readonly continuedRunId: string | null; readonly reader: TeamReaderValue }
) =>
  Effect.gen(function* () {
    const { repoBindingId } = failed

    if (repoBindingId === null || failed.loopId === releaseSetLoop) return undefined

    const targets = yield* targetsLeft(tx, failed)
    const published = yield* publishedTagOf(tx, repoBindingId, failed, continuedRunId)
    const running = yield* Effect.forEach(targets, target => releaseOn(tx, repoBindingId, target, reader))

    const later = running.filter(
      release =>
        release !== undefined &&
        (published === undefined
          ? (release.startedAt ?? release.publishedAt) > failed.createdAt
          : releasedBefore(published, release))
    )

    const [overtaking] = later

    if (overtaking === undefined || later.length < targets.length) return undefined

    return overtaking.runId === null ? {} : { byRunId: overtaking.runId }
  })
