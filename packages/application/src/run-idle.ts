import { runIdleEvent } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import {
  questions,
  runClaimWaits,
  runConversations,
  runEventWaits,
  runJournalClocks,
  runs,
  runVerifications,
  stepAttempts,
  workUnits
} from '@kitman/db'
import { gatherBeforeCommit, type Gathering } from '@kitman/db/pg'
import { and, eq, exists, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import { Notifications } from '@kitman/tasks/application'
import { storeEventIn } from './event.service'
import { intakeIn } from './program-events'
import type { Transaction } from './program-journal'
import { runEvent, runSubjectsIn } from './run-events'

const child = alias(runs, 'awaited_child')

/**
 * Whether anything will move the Run: a Step attempt, open Question, Durable Wait (an open conversation among them,
 * claimed or not), awaited Child Run, running verification or Runner claim, or an orchestration Work Unit not yet
 * claimed or claimed under a live lease. One whose lease was released or ran out waits for nothing to call it back, so
 * it does not count.
 */
export const occupiedIn = (tx: Transaction, runId: string, now: Date) => {
  const one = { one: sql`1` }

  return Effect.map(
    tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.id, runId),
          or(
            exists(
              tx
                .select(one)
                .from(stepAttempts)
                .where(
                  and(
                    eq(stepAttempts.runId, runId),
                    inArray(stepAttempts.status, ['pending', 'running', 'waiting', 'blocked'])
                  )
                )
            ),
            exists(
              tx
                .select(one)
                .from(questions)
                .where(and(eq(questions.runId, runId), eq(questions.status, 'open')))
            ),
            exists(
              tx
                .select(one)
                .from(runEventWaits)
                .where(and(eq(runEventWaits.runId, runId), isNull(runEventWaits.settledAt)))
            ),
            exists(
              tx
                .select(one)
                .from(runConversations)
                .where(and(eq(runConversations.runId, runId), isNull(runConversations.settledAt)))
            ),
            exists(
              tx
                .select(one)
                .from(runJournalClocks)
                .where(and(eq(runJournalClocks.runId, runId), isNull(runJournalClocks.firedAt)))
            ),
            exists(
              tx
                .select(one)
                .from(child)
                .where(
                  and(
                    eq(child.parentRunId, runId),
                    isNotNull(child.parentDeferredName),
                    inArray(child.status, ['pending', 'running', 'blocked'])
                  )
                )
            ),
            exists(
              tx
                .select(one)
                .from(runVerifications)
                .where(and(eq(runVerifications.runId, runId), eq(runVerifications.status, 'waiting')))
            ),
            exists(
              tx
                .select(one)
                .from(runClaimWaits)
                .where(and(eq(runClaimWaits.runId, runId), isNull(runClaimWaits.settledAt)))
            ),
            exists(
              tx
                .select(one)
                .from(workUnits)
                .where(
                  and(
                    eq(workUnits.runId, runId),
                    sql`${workUnits.kind} = 'orchestration'`,
                    sql`${workUnits.status} = 'active'`,
                    or(and(isNull(workUnits.leaseId), eq(workUnits.leaseAttempt, 0)), gt(workUnits.leaseExpiresAt, now))
                  )
                )
            )
          )
        )
      )
      .limit(1),
    rows => rows.length > 0
  )
}

type Ended = {
  readonly tx: Transaction
  readonly runId: string
  /** Until when what ended occupied the Run: a lease that ran out held it until it expired. */
  readonly until: Date
  /** Starts the Loops and wakes the waits the report matches; a transaction without it leaves them to read it later. */
  readonly notifications: Option.Option<typeof Notifications.Service>
}

/**
 * Records `run.idle` for a running, unpaused Run nothing occupies, once per idle stretch: a stretch is new when what
 * ended occupied the Run after the last report. An occupied Run is marked as no longer reported.
 */
const reportIfIdleIn = ({ tx, runId, until, notifications }: Ended) =>
  Effect.gen(function* () {
    const now = yield* currentDate
    const [run] = yield* tx.select().from(runs).where(eq(runs.id, runId)).for('no key update').limit(1)

    if (run === undefined || run.status !== 'running' || run.pausedAt !== null) return

    if (yield* occupiedIn(tx, runId, now)) {
      if (run.idleReportedAt !== null) yield* tx.update(runs).set({ idleReportedAt: null }).where(eq(runs.id, runId))

      return
    }

    if (run.idleReportedAt !== null && until.getTime() <= run.idleReportedAt.getTime()) return

    const subjects = yield* runSubjectsIn(tx, run)

    const event = yield* storeEventIn(
      tx,
      runEvent(run, {
        eventType: runIdleEvent,
        at: now,
        occurrence: String(until.getTime()),
        subjects,
        correlation: run.parentRunId === null ? undefined : { parentRunId: run.parentRunId },
        data: {
          runId: run.id,
          ...(run.taskId === null ? undefined : { taskId: run.taskId }),
          ...subjects,
          idleSince: until.toISOString()
        }
      })
    )

    if (Option.isSome(notifications))
      yield* intakeIn(tx, event).pipe(Effect.provideService(Notifications, notifications.value))
    yield* tx.update(runs).set({ idleReportedAt: now }).where(eq(runs.id, runId))
  })

const idleChecks: Gathering<Ended> = {
  run: ended => {
    const latest = new Map<string, Ended>()

    for (const entry of ended) {
      const seen = latest.get(entry.runId)

      if (seen === undefined || seen.until.getTime() < entry.until.getTime()) latest.set(entry.runId, entry)
    }

    return Effect.forEach(latest.values(), reportIfIdleIn, { discard: true }).pipe(Effect.orDie)
  }
}

/** Checks, just before the transaction commits, whether the Run is idle now that something occupying it ended. */
export const occupationEnded = (tx: Transaction, runId: string, until: Date) =>
  Effect.flatMap(Effect.serviceOption(Notifications), notifications =>
    gatherBeforeCommit(idleChecks, { tx, runId, until, notifications })
  )
