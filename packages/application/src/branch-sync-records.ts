import { isTargetLayer } from '@kitman/core'
import { branchSyncs, milestones, missions, repoBindings, runs, stepAttempts, tasks } from '@kitman/db'
import { readableRun, type TeamReaderValue } from '@kitman/db/team-reader'
import type { RunWaiting } from '@kitman/core/loop'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import { and, eq, exists, getTableColumns, inArray, notExists, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { declares } from './delivery-target'
import { ApplicationError } from './errors'
import { missionOfBranch } from './kept-branches'
import type { Transaction } from './program-journal'
import { unsettledStatuses } from './program-run/shared'

export type BranchSyncRow = typeof branchSyncs.$inferSelect

/** A Loop whose Input declares `syncsBranch` works on a kept branch itself, beside whoever else works there. */
export const syncsBranch = (manifest: JsonValue) => declares(manifest, 'syncsBranch')

/** A Loop whose Input declares `settlesBranch` starts from a kept branch as it is, to settle why it is behind. */
export const settlesBranch = (manifest: JsonValue) => declares(manifest, 'settlesBranch')

/** Whether a row of `runs` syncs a kept branch: it holds the branch from no other Run, and made it for none. */
export const isBranchSync = sql`(coalesce(${runs.inputJson} ->> 'syncsBranch', '') = 'true')`

/** The kept branch a syncing Run's Input names, with its base as Kitman holds it; refused for any other branch. */
export const branchToSync = (tx: Transaction, repoBindingId: string, input: JsonValue | undefined) =>
  Effect.gen(function* () {
    const branch = RuntimeType.isJsonObject(input) && RuntimeType.isString(input.branch) ? input.branch : ''

    const [row] = yield* tx
      .select({ sync: branchSyncs, repository: repoBindings })
      .from(branchSyncs)
      .innerJoin(repoBindings, eq(repoBindings.id, branchSyncs.repoBindingId))
      .where(and(eq(branchSyncs.repoBindingId, repoBindingId), eq(branchSyncs.branch, branch)))
      .limit(1)

    if (row === undefined)
      return yield* new ApplicationError(
        'loop_input_invalid',
        `"${branch}" is no Mission's, Milestone's or epic's branch that Kitman keeps up to date in this repository`
      )

    const mission = yield* missionOfBranch(tx, row.repository, row.sync)

    return {
      branch,
      baseBranch: row.sync.baseBranch,
      missionId: mission?.missionId,
      leadId: mission?.leadId ?? undefined
    }
  })

/** Whether a sync asked for of the branch has not brought it up to date yet. */
export const isUnsynced = (row: BranchSyncRow) =>
  row.requestedAt !== null && (row.syncedAt === null || row.syncedAt < row.requestedAt)

/** The sync's Run and why it is not synced, which only a reader of that Run is told. A refusal without a Run is Kitman's. */
export const shownOf = ({ runId, refusal }: BranchSyncRow, readsRun: boolean) =>
  runId === null || readsRun ? { runId, refusal } : { runId: null, refusal: null }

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

    const onKept = starting.filter(run => run.layer === 'epic' || run.layer === 'input' || isTargetLayer(run.layer))
    const repoBindingIds = [...new Set(onKept.flatMap(run => run.repoBindingId ?? []))]

    if (repoBindingIds.length === 0) return waited

    const rows = yield* db
      .select({ sync: getTableColumns(branchSyncs), shownRunId: runs.id })
      .from(branchSyncs)
      .leftJoin(runs, and(eq(runs.id, branchSyncs.runId), readableRun(reader)))
      .where(inArray(branchSyncs.repoBindingId, repoBindingIds))

    for (const run of onKept) {
      const beneath = new Map(
        rows.flatMap(row => (row.sync.repoBindingId === run.repoBindingId ? [[row.sync.branch, row]] : []))
      )

      let branch = run.baseBranch ?? ''

      for (let row = beneath.get(branch); row !== undefined; row = beneath.get(branch)) {
        beneath.delete(branch)
        branch = row.sync.baseBranch

        if (isUnsynced(row.sync)) {
          const { runId, refusal } = shownOf(row.sync, row.shownRunId !== null)

          waited.set(run.id, {
            branch: row.sync.branch,
            base: row.sync.baseBranch,
            ...(runId === null ? undefined : { runId }),
            ...(refusal === null ? undefined : { reason: refusal })
          })
        }
      }
    }

    return waited
  })

const textOf = (output: JsonValue | null, field: string) => {
  const value = RuntimeType.isJsonObject(output) ? output[field] : undefined

  return RuntimeType.isString(value) ? value : null
}

/** Syncs that fail in a row before the branch is left to a person, who the Mission then says it waits for. */
const failuresToLeave = 3

const endedAs = (run: typeof runs.$inferSelect, row: BranchSyncRow, at: Date) => {
  const output = run.status === 'completed' ? run.outputJson : null
  const status = textOf(output, 'status')

  if (status === 'synced')
    return {
      syncedAt: at,
      baseReadAt: row.requestedAt,
      syncedRevision: textOf(output, 'base'),
      refusal: null,
      leftAt: null,
      failures: 0
    }

  if (status === 'left') return { refusal: textOf(output, 'reason') ?? 'The conflict was left to a person', leftAt: at }

  if (run.status === 'canceled') return { refusal: 'Its Run was stopped', leftAt: at }

  const failures = row.failures + 1
  const why = run.failureSummary === null ? '' : `: ${run.failureSummary.slice(0, 400)}`

  return {
    refusal: `Its Run ended ${run.status}${why}`,
    failures,
    ...(failures < failuresToLeave ? undefined : { leftAt: at })
  }
}

/** Records how a sync's Run ended. Last in its transaction, as a request takes the Event waits lock before the row. */
export const branchSyncEndedIn = (tx: Transaction, run: typeof runs.$inferSelect) =>
  Effect.gen(function* () {
    const now = yield* currentDate
    const [row] = yield* tx.select().from(branchSyncs).where(eq(branchSyncs.runId, run.id)).limit(1).for('update')

    if (row === undefined) return

    yield* tx
      .update(branchSyncs)
      .set({ ...endedAs(run, row, now), updatedAt: now })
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
    const ofSubject = subject.kind === 'vision' ? eq(missions.visionId, subject.id) : eq(missions.id, subject.id)

    const namesIt = tx
      .select({ id: missions.id })
      .from(missions)
      .leftJoin(milestones, eq(milestones.missionId, missions.id))
      .where(
        and(
          ofSubject,
          eq(missions.workspaceId, branchSyncs.workspaceId),
          or(eq(missions.targetBranch, branchSyncs.branch), eq(milestones.targetBranch, branchSyncs.branch))
        )
      )

    const epicIds = tx
      .select({ id: tasks.id })
      .from(tasks)
      .innerJoin(missions, eq(missions.id, tasks.missionId))
      .where(ofSubject)

    const syncing = tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, branchSyncs.runId), inArray(runs.status, [...unsettledStatuses])))

    yield* tx
      .update(branchSyncs)
      .set({
        checkedAt: null,
        syncedAt: null,
        leftAt: null,
        failures: 0,
        // A sync still running is the request's own, so its end still says how the branch stands.
        requestedAt: sql`case when ${exists(syncing)} then ${branchSyncs.requestedAt} end`,
        updatedAt: yield* currentDate
      })
      .where(or(exists(namesIt), inArray(branchSyncs.epicTaskId, epicIds)))
  })
