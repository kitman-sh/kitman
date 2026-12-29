import { isTargetLayer } from '@kitman/core'
import { branchSyncs, missions, runs, stepAttempts, tasks } from '@kitman/db'
import { readableRun, type TeamReaderValue } from '@kitman/db/team-reader'
import type { RunWaiting } from '@kitman/core/loop'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import { and, eq, getTableColumns, inArray, notExists, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { declares } from './delivery-target'
import { ApplicationError } from './errors'
import type { Transaction } from './program-journal'

export type BranchSyncRow = typeof branchSyncs.$inferSelect

/** A Loop whose Input declares `syncsBranch` works on a kept branch itself, beside whoever else works there. */
export const syncsBranch = (manifest: JsonValue) => declares(manifest, 'syncsBranch')

/** Whether a row of `runs` syncs a kept branch: it holds the branch from no other Run, and made it for none. */
export const isBranchSync = sql`coalesce(${runs.inputJson} ->> 'syncsBranch', '') = 'true'`

/** The kept branch a syncing Run's Input names, with its base as Kitman holds it; refused for any other branch. */
export const branchToSync = (tx: Transaction, repoBindingId: string, input: JsonValue | undefined) =>
  Effect.gen(function* () {
    const branch = RuntimeType.isJsonObject(input) && RuntimeType.isString(input.branch) ? input.branch : ''

    const [row] = yield* tx
      .select({
        branch: branchSyncs.branch,
        baseBranch: branchSyncs.baseBranch,
        missionId: branchSyncs.missionId,
        leadId: missions.leadId
      })
      .from(branchSyncs)
      .leftJoin(missions, eq(missions.id, branchSyncs.missionId))
      .where(and(eq(branchSyncs.repoBindingId, repoBindingId), eq(branchSyncs.branch, branch)))
      .limit(1)

    if (row === undefined)
      return yield* new ApplicationError(
        'loop_input_invalid',
        `"${branch}" is no Mission's, Milestone's or epic's branch that Kitman keeps up to date in this repository`
      )

    return row
  })

/** Whether a sync asked for of the branch has not brought it up to date yet. */
export const isUnsynced = (row: BranchSyncRow) =>
  row.requestedAt !== null && (row.syncedAt === null || row.syncedAt < row.requestedAt)

/** For each of these Runs that did no work yet, the branch whose sync it waits for: its base or, before it, one beneath. */
export const branchesWaitedFor = (db: Transaction, reader: TeamReaderValue | undefined, runIds: readonly string[]) =>
  Effect.gen(function* () {
    const waited = new Map<string, NonNullable<Extract<RunWaiting, { readonly kind: 'clock' }>['behind']>>()

    if (runIds.length === 0) return waited

    const starting = yield* db
      .select({
        id: runs.id,
        repoBindingId: runs.repoBindingId,
        baseBranch: runs.baseBranch,
        layer: runs.baseBranchLayer
      })
      .from(runs)
      .where(
        and(
          inArray(runs.id, [...runIds]),
          notExists(db.select({ id: stepAttempts.id }).from(stepAttempts).where(eq(stepAttempts.runId, runs.id)))
        )
      )

    const onKept = starting.filter(run => run.layer === 'epic' || isTargetLayer(run.layer))
    const repoBindingIds = [...new Set(onKept.flatMap(run => run.repoBindingId ?? []))]

    if (repoBindingIds.length === 0) return waited

    const rows = yield* db
      .select({ ...getTableColumns(branchSyncs), shownRunId: runs.id })
      .from(branchSyncs)
      .leftJoin(runs, and(eq(runs.id, branchSyncs.runId), readableRun(reader)))
      .where(inArray(branchSyncs.repoBindingId, repoBindingIds))

    for (const run of onKept) {
      const beneath = new Map(rows.flatMap(row => (row.repoBindingId === run.repoBindingId ? [[row.branch, row]] : [])))
      let branch = run.baseBranch ?? ''

      for (let row = beneath.get(branch); row !== undefined; row = beneath.get(branch)) {
        beneath.delete(branch)
        branch = row.baseBranch

        if (isUnsynced(row))
          waited.set(run.id, {
            branch: row.branch,
            base: row.baseBranch,
            ...(row.shownRunId === null ? undefined : { runId: row.shownRunId }),
            ...(row.refusal === null ? undefined : { reason: row.refusal })
          })
      }
    }

    return waited
  })

const textOf = (output: JsonValue | null, field: string) => {
  const value = RuntimeType.isJsonObject(output) ? output[field] : undefined

  return RuntimeType.isString(value) ? value : null
}

const endedAs = (run: typeof runs.$inferSelect, at: Date) => {
  const output = run.status === 'completed' ? run.outputJson : null
  const status = textOf(output, 'status')

  if (status === 'synced') return { syncedAt: at, syncedRevision: textOf(output, 'base'), refusal: null, leftAt: null }

  if (status === 'left') return { refusal: textOf(output, 'reason') ?? 'The conflict was left to a person', leftAt: at }

  return { refusal: `Its Run ended ${run.status}` }
}

/** Records how a sync's Run ended. Last in its transaction, as a request takes the Event waits lock before the row. */
export const branchSyncEndedIn = (tx: Transaction, run: typeof runs.$inferSelect) =>
  Effect.gen(function* () {
    const now = yield* currentDate

    yield* tx
      .update(branchSyncs)
      .set({ ...endedAs(run, now), updatedAt: now })
      .where(eq(branchSyncs.runId, run.id))
  })

/**
 * Has the branches of a Mission, or of every Mission of a Vision, synced again before the next Build starts from them;
 * a conflict left to a person is tried once more.
 */
export const syncBranchesAnewIn = (
  tx: Transaction,
  subject: { readonly kind: 'vision' | 'mission'; readonly id: string }
) =>
  Effect.gen(function* () {
    const missionIds = tx
      .select({ id: missions.id })
      .from(missions)
      .where(subject.kind === 'vision' ? eq(missions.visionId, subject.id) : eq(missions.id, subject.id))

    const epicIds = tx.select({ id: tasks.id }).from(tasks).where(inArray(tasks.missionId, missionIds))

    yield* tx
      .update(branchSyncs)
      .set({ checkedAt: null, syncedAt: null, leftAt: null, requestedAt: null, updatedAt: yield* currentDate })
      .where(or(inArray(branchSyncs.missionId, missionIds), inArray(branchSyncs.epicTaskId, epicIds)))
  })
