import {
  decodeJournalExit,
  journalEntryBytes,
  journalEntryMaxBytes,
  JournalOutputInvalid,
  journalSuccess,
  safeFailureSummary,
  type RunJournal
} from '@kitman/core'
import { refusedRoundOf } from '@kitman/core/agent-round'
import type { JsonValue } from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import {
  runJournalActivities,
  runJournalClocks,
  runJournalDeferreds,
  runEventWaits,
  runnerHarnessHolds,
  runs,
  stepAttempts,
  workUnits
} from '@kitman/db'
import { and, asc, eq, isNotNull, isNull, lte, sql } from 'drizzle-orm'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { KitmanDbValue } from '../db'
import { ApplicationError } from '../errors'
import { expireEventWaits, expiredWaitWhere } from '../event-waits'
import { closeCompletedMissionGrantIfDoneIn, settleDeploysOfEndedRunIn } from '../mission-delivery-grant'
import { notifySettled } from '../notifications'
import { insertOrchestration, offerResume, resolveDeferred, settleChild, type Transaction } from '../program-journal'
import { recordRunDisplays } from '../run-display-record'
import { occupationEnded } from '../run-idle'
import { runFinishedIn, runSettledIn } from '../oversight'
import { buildEndedIn } from '../catalog-measures'
import { deployFinishedIn, releaseFinishedIn } from '../release-events'
import { runSettledEventIn, runFailedIn, runPartialIn } from '../run-events'
import { indexReviewRunFindingsIn } from '../review-findings'
import { emitReviewRunRoundsSignalIn, supersedeRefusedAttemptSignalsIn } from '../signal-producers'
import type { RunnerHostCause } from '@kitman/core/runner-host-cause'
import { evaluateGuardrailsForRun } from '../experiment-traffic'
import { evaluateAutoStopForExperimentIds, evaluateAutoStopForRunCluster } from '../experiment-verdicts'
import { expireOverdueAgentSteps, overdueAgentStepWhere } from './agent-steps'
import { wakeStepsWaitingOnClassificationSweepIn } from './classification-wait'
import { claimsSettledIn } from './claims'
import { cancelOpenQuestionsIn } from './questions'
import { nextReset } from './quota-wait'
import { discardUploads } from '../run-file-uploads'
import { readyAfterRunIn } from '../change-request-ready-after'
import type { Notifications, TaskProgress } from '@kitman/tasks/application'
import {
  type ProgramLease,
  type StoreContext,
  madeProgress,
  requireLease,
  requireRunLease,
  anyRow,
  unsettledStatuses
} from './shared'

export type ProgramOutcome =
  | { readonly status: 'completed'; readonly output: JsonValue }
  | {
      readonly status: 'failed' | 'canceled'
      readonly failureSummary: string
      /** Its program stopped without ending, as a crash does, so its claims are kept for another Run to take over. */
      readonly died?: true
      /** The cause on its own host the Runner found its program failed for. */
      readonly hostCause?: RunnerHostCause
    }

export interface JournalStore {
  readonly recordActivity: (
    lease: ProgramLease,
    entry: { readonly name: string; readonly attempt: number; readonly exit: JsonValue }
  ) => Effect.Effect<void, Error>
  readonly deferredDone: (
    lease: ProgramLease,
    entry: { readonly name: string; readonly exit: JsonValue }
  ) => Effect.Effect<void, Error>
  /** Idempotent: a replay schedules the same clock again. */
  readonly scheduleClock: (
    lease: ProgramLease,
    clock: { readonly name: string; readonly deferredName: string; readonly firesAt: Date }
  ) => Effect.Effect<void, Error>
  /** Every fiber of the program awaits something: the lease is released and the Work Unit settled. */
  readonly suspend: (lease: ProgramLease) => Effect.Effect<void, Error>
  readonly finish: (lease: ProgramLease, outcome: ProgramOutcome) => Effect.Effect<void, Error>
  readonly fireDueClocks: (now?: Date) => Effect.Effect<number, Error>
  readonly journal: (runId: string) => Effect.Effect<RunJournal, Error>
}

const requireEntrySize = (entry: JsonValue) =>
  journalEntryBytes(entry) > journalEntryMaxBytes
    ? Effect.fail(
        new ApplicationError(
          'journal_entry_too_large',
          `Journal entry is ${journalEntryBytes(entry)} bytes; the limit is ${journalEntryMaxBytes}. Store large content as a Run artifact and journal its reference.`
        )
      )
    : Effect.void

export const readJournal = (db: KitmanDbValue | Transaction, runId: string) =>
  Effect.gen(function* () {
    const activities = yield* db.select().from(runJournalActivities).where(eq(runJournalActivities.runId, runId))
    const deferreds = yield* db.select().from(runJournalDeferreds).where(eq(runJournalDeferreds.runId, runId))

    return {
      activities: Object.fromEntries(activities.map(entry => [`${entry.name}/${entry.attempt}`, entry.exitJson])),
      deferreds: Object.fromEntries(deferreds.map(entry => [entry.name, entry.exitJson]))
    }
  })

const wakeWorkspaces = (tx: Transaction, workspaceIds: readonly string[]) =>
  Effect.forEach(
    new Set(workspaceIds),
    workspaceId =>
      tx.execute(
        sql`SELECT pg_notify('kitman_work_signal_fanout', json_build_object('workspaceId', ${workspaceId}::text)::text)`
      ),
    { discard: true }
  )

/**
 * Deletes the Harness Holds that ended and wakes their Workspaces' Runners: a hold ending changes no Work Unit, so
 * nothing else would wake an idle slot to claim the Steps it held back.
 */
const endExpiredHolds = (tx: Transaction, now: Date) =>
  Effect.gen(function* () {
    const ended = yield* tx
      .delete(runnerHarnessHolds)
      .where(lte(runnerHarnessHolds.until, now))
      .returning({ workspaceId: runnerHarnessHolds.workspaceId })

    yield* wakeWorkspaces(
      tx,
      ended.map(hold => hold.workspaceId)
    )

    return ended.length
  })

/** Why the program refused an Output, from the failure its journal entry records. */
const refusalReason = (exit: JsonValue) =>
  Effect.map(Effect.option(decodeJournalExit(exit)), decoded => {
    if (Option.isNone(decoded) || Exit.isSuccess(decoded.value)) return undefined
    const error = Schema.decodeUnknownOption(JournalOutputInvalid)(Cause.squash(decoded.value.cause))

    return Option.isSome(error) ? error.value.message : 'it did not decode'
  })

const wakeWhere = (now: Date) =>
  and(sql`${workUnits.status} = 'active'`, isNotNull(workUnits.wakeAt), lte(workUnits.wakeAt, now))

/**
 * Wakes the Runners of each Workspace where a quota reset gave an agent Step a choice back, or a fresh start's wait
 * ended, and sets an agent Step's next wake.
 */
const wakeAtResets = (tx: Transaction, now: Date) =>
  Effect.gen(function* () {
    const due = yield* tx
      .select({ id: workUnits.id, workspaceId: workUnits.workspaceId, launch: stepAttempts.launchJson })
      .from(workUnits)
      .leftJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))
      .where(wakeWhere(now))
      .orderBy(asc(workUnits.id))
      .for('update', { of: workUnits, skipLocked: true })
      .limit(100)

    yield* Effect.forEach(
      due,
      ({ id, launch }) =>
        tx
          .update(workUnits)
          .set({ wakeAt: (launch === null ? undefined : nextReset(launch, now)) ?? null })
          .where(eq(workUnits.id, id)),
      { discard: true }
    )
    yield* wakeWorkspaces(
      tx,
      due.map(unit => unit.workspaceId)
    )

    return due.length
  })

/** How a Run ended, as it is stored: its text is free of the Run's Secrets. */
type EndedRun =
  | { readonly status: 'completed'; readonly outputJson: JsonValue }
  | { readonly status: 'failed' | 'canceled'; readonly failureSummary: string; readonly died: boolean }

/** Settles a Run whose orchestration Work Unit the transaction settled, and all that follows from its end. */
export const endRunIn = (tx: Transaction, runId: string, { status, ...ended }: EndedRun, now: Date) =>
  Effect.gen(function* () {
    const [settled] = yield* tx
      .update(runs)
      .set({
        status,
        ...('outputJson' in ended ? { outputJson: ended.outputJson } : { failureSummary: ended.failureSummary }),
        resumeRequested: false,
        completedAt: now,
        updatedAt: now,
        resourceVersion: sql`${runs.resourceVersion} + 1`
      })
      .where(eq(runs.id, runId))
      .returning()

    if (settled === undefined) return
    yield* recordRunDisplays(tx, [settled.id], now)
    yield* settleChild(tx, settled, now)
    yield* cancelOpenQuestionsIn(tx, settled, now)
    yield* discardUploads(tx, { runId: settled.id })
    yield* notifySettled(tx, settled)
    yield* claimsSettledIn(tx, settled, now, 'died' in ended && ended.died)
    yield* readyAfterRunIn(tx, settled, now)
    yield* buildEndedIn(tx, settled)
    yield* settleDeploysOfEndedRunIn(tx, settled)
    yield* deployFinishedIn(tx, settled)
    yield* releaseFinishedIn(tx, settled)
    yield* closeCompletedMissionGrantIfDoneIn(tx, settled, now)
    yield* runFailedIn(tx, settled)
    yield* runPartialIn(tx, settled)
    yield* runSettledEventIn(tx, settled)

    if (status === 'completed' && settled.role === 'review' && 'outputJson' in ended) {
      yield* indexReviewRunFindingsIn(tx, settled, ended.outputJson, now)
      yield* emitReviewRunRoundsSignalIn(tx, settled, ended.outputJson, now)
    }

    // Last: it takes the Run's Intent lock, after every Task row this transaction locks.
    yield* status === 'completed' ? runFinishedIn(tx, settled.id) : runSettledIn(tx, settled.id)
  })

export const journalStore = ({ db, noticed, redactorFor, storedFailureSummary }: StoreContext): JournalStore => {
  const settle = (
    lease: ProgramLease,
    status: 'suspended' | 'completed' | 'failed' | 'canceled',
    hostCause: RunnerHostCause | undefined,
    afterwards: (
      tx: Transaction,
      run: typeof runs.$inferSelect,
      now: Date
    ) => Effect.Effect<void, Error, Notifications | TaskProgress>
  ) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const { run, unit } = yield* requireRunLease(tx, lease, true)
          const now = yield* currentDate
          yield* tx
            .update(workUnits)
            .set({
              status,
              hostCause: hostCause ?? null,
              hostRunnerId: hostCause === undefined ? null : lease.leaseOwnerId,
              settledAt: now,
              updatedAt: now
            })
            .where(eq(workUnits.id, unit.id))
          yield* afterwards(tx, run, now)
        })
      )
      .pipe(noticed)

  /** An agent Step its program failed over an Output shows failed: its attempt had finished by submitting it. */
  const refuseOutput = (
    tx: Transaction,
    lease: ProgramLease,
    entry: { readonly name: string; readonly exit: JsonValue }
  ) =>
    Effect.gen(function* () {
      const round = refusedRoundOf(entry.name)
      const reason = round === undefined ? undefined : yield* refusalReason(entry.exit)

      if (round === undefined || reason === undefined) return

      const [submitted] = yield* tx
        .select({ id: stepAttempts.id, runId: stepAttempts.runId })
        .from(stepAttempts)
        .innerJoin(workUnits, eq(workUnits.runId, stepAttempts.runId))
        .where(
          and(
            eq(workUnits.id, lease.workUnitId),
            eq(workUnits.kind, 'orchestration'),
            eq(stepAttempts.deferredName, round),
            eq(stepAttempts.status, 'completed')
          )
        )
        .limit(1)

      if (submitted === undefined) return

      const now = yield* currentDate

      const [refused] = yield* tx
        .update(stepAttempts)
        .set({
          status: 'failed',
          failureSummary: yield* storedFailureSummary(submitted.runId, `The Output was refused: ${reason}`),
          updatedAt: now
        })
        .where(eq(stepAttempts.id, submitted.id))
        .returning()

      if (refused !== undefined) yield* supersedeRefusedAttemptSignalsIn(tx, refused, now)
    })

  return {
    recordActivity: (lease, entry) =>
      Effect.andThen(
        requireEntrySize(entry.exit),
        db.transaction(tx =>
          Effect.gen(function* () {
            // The attempt's row comes before the lease in lock order.
            yield* refuseOutput(tx, lease, entry)
            const unit = yield* requireLease(tx, lease)

            const recorded = yield* tx
              .insert(runJournalActivities)
              .values({ runId: unit.runId, name: entry.name, attempt: entry.attempt, exitJson: entry.exit })
              .onConflictDoNothing()
              .returning({ name: runJournalActivities.name })

            if (recorded.length === 0)
              return yield* new ApplicationError('activity_already_recorded', 'Activity result is already recorded')
            yield* madeProgress(tx, unit)
          })
        )
      ),
    deferredDone: (lease, entry) =>
      Effect.andThen(
        requireEntrySize(entry.exit),
        db.transaction(tx =>
          Effect.gen(function* () {
            const unit = yield* requireLease(tx, lease)
            yield* resolveDeferred(tx, unit.runId, entry.name, entry.exit)
            yield* madeProgress(tx, unit)
          })
        )
      ),
    scheduleClock: (lease, clock) =>
      db.transaction(tx =>
        Effect.gen(function* () {
          const unit = yield* requireLease(tx, lease)

          const scheduled = yield* tx
            .insert(runJournalClocks)
            .values({ runId: unit.runId, name: clock.name, deferredName: clock.deferredName, firesAt: clock.firesAt })
            .onConflictDoNothing()
            .returning({ name: runJournalClocks.name })

          if (scheduled.length > 0) yield* madeProgress(tx, unit)
        })
      ),
    suspend: lease =>
      settle(lease, 'suspended', undefined, (tx, run, now) =>
        Effect.andThen(
          run.resumeRequested
            ? Effect.andThen(
                tx.update(runs).set({ resumeRequested: false, updatedAt: now }).where(eq(runs.id, run.id)),
                insertOrchestration(tx, run, now)
              )
            : Effect.void,
          Effect.andThen(recordRunDisplays(tx, [run.id], now), occupationEnded(tx, run.id, now))
        )
      ),
    finish: (lease, outcome) =>
      Effect.gen(function* () {
        let endedRun: { readonly workspaceId: string; readonly runId: string } | undefined

        yield* settle(
          lease,
          outcome.status,
          outcome.status === 'failed' ? outcome.hostCause : undefined,
          (tx, run, now) =>
            // A replay of a settled Run's journal finishes it again; the first finish already said how it ended.
            !unsettledStatuses.includes(run.status)
              ? Effect.void
              : Effect.flatMap(redactorFor(run.id), redact =>
                  Effect.tap(
                    endRunIn(
                      tx,
                      run.id,
                      outcome.status === 'completed'
                        ? { status: outcome.status, outputJson: redact(outcome.output) }
                        : {
                            status: outcome.status,
                            failureSummary: safeFailureSummary(redact(outcome.failureSummary)),
                            died: outcome.died === true
                          },
                      now
                    ),
                    () =>
                      Effect.sync(() => {
                        endedRun = { workspaceId: run.workspaceId, runId: run.id }
                      })
                  )
                )
        )

        if (endedRun !== undefined) {
          yield* evaluateAutoStopForRunCluster(db, endedRun.workspaceId, endedRun.runId)
        }
      }),
    fireDueClocks: candidateNow =>
      Effect.gen(function* () {
        const now = candidateNow ?? (yield* currentDate)
        const dueWhere = and(isNull(runJournalClocks.firedAt), lte(runJournalClocks.firesAt, now))

        if (
          !(yield* anyRow(
            db
              .select({ runId: runJournalClocks.runId })
              .from(runJournalClocks)
              .where(dueWhere)
              .unionAll(db.select({ runId: runEventWaits.runId }).from(runEventWaits).where(expiredWaitWhere(now)))
              .unionAll(db.select({ runId: stepAttempts.runId }).from(stepAttempts).where(overdueAgentStepWhere(now)))
              .unionAll(
                db
                  .select({ runId: runnerHarnessHolds.runnerId })
                  .from(runnerHarnessHolds)
                  .where(lte(runnerHarnessHolds.until, now))
              )
              .unionAll(
                db
                  .select({ runId: sql<string>`${workUnits.runId}`.as('run_id') })
                  .from(workUnits)
                  .where(and(wakeWhere(now), isNotNull(workUnits.runId)))
              )
              .unionAll(
                db
                  .select({ runId: stepAttempts.runId })
                  .from(stepAttempts)
                  .where(and(eq(stepAttempts.status, 'waiting'), isNotNull(stepAttempts.waitingFor)))
              )
              .limit(1)
          ))
        )
          return 0

        return yield* db
          .transaction(tx =>
            Effect.gen(function* () {
              const due = yield* tx
                .select()
                .from(runJournalClocks)
                .where(dueWhere)
                .orderBy(asc(runJournalClocks.firesAt))
                .for('update', { skipLocked: true })
                .limit(100)

              yield* Effect.forEach(
                due,
                clock =>
                  Effect.gen(function* () {
                    yield* tx
                      .insert(runJournalDeferreds)
                      .values({ runId: clock.runId, name: clock.deferredName, exitJson: journalSuccess(null) })
                      .onConflictDoNothing()
                    yield* tx
                      .update(runJournalClocks)
                      .set({ firedAt: now })
                      .where(and(eq(runJournalClocks.runId, clock.runId), eq(runJournalClocks.name, clock.name)))
                    yield* offerResume(tx, clock.runId, now)
                  }),
                { discard: true }
              )

              const expiredOverdue = yield* expireOverdueAgentSteps(tx, now)

              return {
                count: due.length + (yield* expireEventWaits(tx, now)) + expiredOverdue.count,
                sideTargets: expiredOverdue.sideTargets,
                guardrailRuns: expiredOverdue.guardrailRuns
              }
            })
          )
          .pipe(
            Effect.tap(({ sideTargets, guardrailRuns }) =>
              Effect.gen(function* () {
                const byWorkspace = new Map<string, string[]>()

                for (const target of sideTargets) {
                  const list = byWorkspace.get(target.workspaceId) ?? []
                  list.push(target.experimentId)
                  byWorkspace.set(target.workspaceId, list)
                }

                yield* Effect.forEach(
                  [...byWorkspace.entries()],
                  ([workspaceId, ids]) => evaluateAutoStopForExperimentIds(db, workspaceId, ids),
                  { discard: true }
                )

                const seenRuns = new Set<string>()

                for (const target of guardrailRuns) {
                  const key = `${target.workspaceId}:${target.runId}`

                  if (seenRuns.has(key)) continue
                  seenRuns.add(key)
                  yield* evaluateGuardrailsForRun(db, target.workspaceId, target.runId)
                }
              })
            ),
            Effect.map(({ count }) => count),
            // Its own transaction, so a hold is never locked after a Run: see "Row lock order".
            Effect.flatMap(fired =>
              Effect.map(
                db.transaction(tx => endExpiredHolds(tx, now)),
                ended => fired + ended
              )
            ),
            Effect.flatMap(fired =>
              Effect.map(
                db.transaction(tx => wakeStepsWaitingOnClassificationSweepIn(tx, now)),
                woken => fired + woken
              )
            ),
            Effect.flatMap(fired =>
              Effect.map(
                db.transaction(tx => wakeAtResets(tx, now)),
                woken => fired + woken
              )
            ),
            noticed
          )
      }),
    journal: runId => readJournal(db, runId)
  }
}
