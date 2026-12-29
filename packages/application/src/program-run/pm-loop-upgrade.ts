import { journalSuccess } from '@kitman/core'
import {
  kitVersions,
  pmRuns,
  runEventWaits,
  runJournalActivities,
  runJournalDeferreds,
  runs,
  workUnits
} from '@kitman/db'
import { and, eq, gt, inArray, like } from 'drizzle-orm'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import { servesLoop } from '../kit-compatibility'
import { kitPins, resolveProgramLoop } from '../loop-catalog'
import { offerResume, type Transaction } from '../program-journal'
import { manifestOf, roleOf } from './admission'

type RunRow = typeof runs.$inferSelect

type WaitRow = typeof runEventWaits.$inferSelect

/** Whether the Run is a PM Run, or a Child Run of one. */
const ofPmIn = (tx: Transaction, run: RunRow) =>
  Effect.map(
    tx
      .select({ runId: pmRuns.runId })
      .from(pmRuns)
      .where(inArray(pmRuns.runId, run.parentRunId === null ? [run.id] : [run.id, run.parentRunId]))
      .limit(1),
    rows => rows.length > 0
  )

/** The Loop version a Run of `run`'s Loop would start on now, where it runs; undefined when none resolves. */
export const latestLoopOf = (
  tx: Transaction,
  run: { readonly workspaceId: string; readonly teamId: string | null; readonly loopId: string }
) =>
  resolveProgramLoop(tx, {
    workspaceId: run.workspaceId,
    teamId: run.teamId ?? undefined,
    loop: run.loopId
  })

const leasedNow = (tx: Transaction, runId: string, now: Date) =>
  Effect.map(
    tx
      .select({ id: workUnits.id })
      .from(workUnits)
      .where(
        and(
          eq(workUnits.runId, runId),
          eq(workUnits.kind, 'orchestration'),
          eq(workUnits.status, 'active'),
          gt(workUnits.leaseExpiresAt, now)
        )
      )
      .limit(1),
    rows => rows.length > 0
  )

export const onDevVersion = (tx: Transaction, kitVersionId: string | null) =>
  Effect.map(
    kitVersionId === null
      ? Effect.succeed([])
      : tx.select({ status: kitVersions.status }).from(kitVersions).where(eq(kitVersions.id, kitVersionId)).limit(1),
    ([version]) => version?.status === 'dev'
  )

/** What a Run started as `run` was may be granted: its parent's grant bounds a Child Run, its starter's a Run another started. */
const grantBoundOf = (tx: Transaction, run: RunRow) =>
  Effect.gen(function* () {
    const bounding = run.parentRunId ?? run.startedByRunId

    if (bounding === null) return undefined

    const [row] = yield* tx
      .select({ granted: runs.grantedCapabilities })
      .from(runs)
      .where(eq(runs.id, bounding))
      .limit(1)

    return row?.granted ?? []
  })

/** Why a Run cannot move to `entry`, a version of its Loop, now; undefined when nothing holds it back. */
export const moveHeldBackIn = (tx: Transaction, run: RunRow, entry: { readonly manifest: JsonValue }) =>
  Effect.gen(function* () {
    if (!(yield* servesLoop(entry.manifest))) return 'this server cannot run it yet'

    const bound = yield* grantBoundOf(tx, run)
    const lacking = bound === undefined ? [] : manifestOf(entry.manifest).capabilities.filter(c => !bound.includes(c))

    if (lacking.length === 0) return undefined

    return `it needs ${lacking.map(capability => `\`${capability}\``).join(', ')}, which the ${run.parentRunId === null ? 'Run that started it' : 'PM Run'} was not granted; it moves once that Run does`
  })

/** The version a new Run of `run`'s Loop would start on now, when that is not the one it ran and nothing holds it back. */
export const newerVersionOf = (tx: Transaction, run: RunRow) =>
  Effect.gen(function* () {
    if (run.kitBundleDigest === null || (yield* onDevVersion(tx, run.kitVersionId))) return undefined

    const latest = yield* latestLoopOf(tx, run)

    if (
      latest === undefined ||
      latest.entry.digest === run.kitBundleDigest ||
      (yield* moveHeldBackIn(tx, run, latest.entry)) !== undefined
    )
      return undefined

    return manifestOf(latest.entry.manifest).version ?? latest.entry.digest.slice(0, 12)
  })

/**
 * Moves a PM Run, or a PM's Child Run, whose `nextEvents` read an Event woke, to the Loop version its Loop resolves to
 * now when that is not the one it runs, granted what that version declares as admission would grant it: its journal and
 * Input are kept but for its Event reads, so the new version replays the Steps it took and reads its Events again from
 * where it first did. Left as it is while a Runner holds its lease, on a dev version, when this server cannot run the
 * new version, or when its grant's bound lacks a capability the new version needs, until its parent moves. True when it
 * moved, and so needs no settling of the read.
 */
export const restartOnLatestPmLoopIn = (tx: Transaction, run: RunRow, wait: WaitRow, now: Date) =>
  Effect.gen(function* () {
    if (
      wait.kind !== 'next_events' ||
      run.kitBundleDigest === null ||
      run.status !== 'running' ||
      run.pausedAt !== null ||
      !(yield* ofPmIn(tx, run)) ||
      (yield* onDevVersion(tx, run.kitVersionId))
    )
      return false

    const latest = yield* latestLoopOf(tx, run)

    if (
      latest === undefined ||
      latest.entry.digest === run.kitBundleDigest ||
      (yield* moveHeldBackIn(tx, run, latest.entry)) !== undefined ||
      (yield* leasedNow(tx, run.id, now))
    )
      return false

    const manifest = manifestOf(latest.entry.manifest)
    const version = manifest.version
    const reads = 'next\\_events%'

    yield* tx
      .delete(runJournalActivities)
      .where(and(eq(runJournalActivities.runId, run.id), like(runJournalActivities.name, reads)))
    yield* tx
      .delete(runJournalDeferreds)
      .where(and(eq(runJournalDeferreds.runId, run.id), like(runJournalDeferreds.name, reads)))
    yield* tx.delete(runEventWaits).where(and(eq(runEventWaits.runId, run.id), eq(runEventWaits.kind, 'next_events')))

    yield* tx
      .insert(runJournalActivities)
      .values({
        runId: run.id,
        name: `action/loop_moved:${latest.entry.digest}`,
        attempt: 1,
        exitJson: journalSuccess({
          v: 1,
          at: now.toISOString(),
          kind: 'loop_moved',
          subject: { type: 'run', id: run.id },
          reason: `Moved to ${run.loopId} ${version ?? latest.entry.digest.slice(0, 12)}, released after it started, at its next turn`,
          // failureStanding reads it: what failed before then, the version before already read.
          readUntil: wait.startedAt.toISOString()
        })
      })
      .onConflictDoNothing()

    yield* tx
      .update(runs)
      .set({
        kitBundleDigest: latest.entry.digest,
        kitVersionId: latest.entry.kitVersion.id,
        kitPinsJson: yield* kitPins(tx, { workspaceId: run.workspaceId, teamId: run.teamId ?? undefined }),
        loopLayer: latest.layer,
        loopVersion: version ?? null,
        role: roleOf(latest.entry.manifest, run.loopId) ?? null,
        grantedCapabilities: [...manifest.capabilities],
        updatedAt: now
      })
      .where(eq(runs.id, run.id))

    yield* offerResume(tx, run.id, now)

    return true
  })
