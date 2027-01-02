import { runIdleEvent, type RunActorRef } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import {
  questions,
  runClaimWaits,
  runConversations,
  runEvents,
  runEventWaits,
  runJournalClocks,
  runs,
  runVerifications,
  stepAttempts,
  workUnits
} from '@kitman/db'
import { gatherBeforeCommit, type Gathering } from '@kitman/db/pg'
import { and, eq, exists, gt, inArray, isNotNull, isNull, like, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import { Notifications } from '@kitman/tasks/application'
import { storeEventIn } from './event.service'
import { intakeIn } from './program-events'
import { ApplicationError, ApplicationNotFoundError, refuseClosed } from './errors'
import { insertOrchestration, type Transaction } from './program-journal'
import { programDigest } from './program-run/admission'
import { recordRunDisplays } from './run-display-record'
import { stalledSinceIn } from './program-run/unrecorded-claims'
import { recordControlEvent } from './run-pause'
import { runEvent, runSubjectsIn } from './run-events'

const child = alias(runs, 'awaited_child')

/**
 * Whether anything will move the Run: a Step attempt, open Question but one about a host, Durable Wait (an open conversation among them,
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
                .where(and(eq(questions.runId, runId), eq(questions.status, 'open'), isNull(questions.networkHost)))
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

/** Whether something moves the Run: it is occupied, and not only by a program claimed again and again in vain. */
const movingIn = (tx: Transaction, runId: string, now: Date) =>
  Effect.gen(function* () {
    return (yield* occupiedIn(tx, runId, now)) && (yield* stalledSinceIn(tx, runId)) === undefined
  })

type Ended = {
  readonly tx: Transaction
  readonly runId: string
  /** Until when what ended occupied the Run: a lease that ran out held it until it expired. */
  readonly until: Date
  /** Starts the Loops and wakes the waits the report matches; a transaction without it leaves them to read it later. */
  readonly notifications: Option.Option<typeof Notifications.Service>
}

/**
 * Records `run.idle` for a running, unpaused Run nothing occupies, or whose program is claimed again and again without
 * progress, once per idle stretch: a stretch is new when what ended occupied the Run, or the claims in vain began, after
 * the last report. A Run that moves is marked as no longer reported.
 */
const reportIfIdleIn = ({ tx, runId, until, notifications }: Ended) =>
  Effect.gen(function* () {
    const now = yield* currentDate
    const [run] = yield* tx.select().from(runs).where(eq(runs.id, runId)).for('no key update').limit(1)

    if (run === undefined || run.status !== 'running' || run.pausedAt !== null) return

    const stalledSince = yield* stalledSinceIn(tx, runId)

    if (stalledSince === undefined && (yield* occupiedIn(tx, runId, now))) {
      if (run.idleReportedAt !== null) yield* tx.update(runs).set({ idleReportedAt: null }).where(eq(runs.id, runId))

      return
    }

    const idleSince = stalledSince ?? until

    if (run.idleReportedAt !== null && idleSince.getTime() <= run.idleReportedAt.getTime()) return

    const subjects = yield* runSubjectsIn(tx, run)

    const event = yield* storeEventIn(
      tx,
      runEvent(run, {
        eventType: runIdleEvent,
        at: now,
        occurrence: String(idleSince.getTime()),
        subjects,
        correlation: run.parentRunId === null ? undefined : { parentRunId: run.parentRunId },
        data: {
          runId: run.id,
          ...(run.taskId === null ? undefined : { taskId: run.taskId }),
          ...subjects,
          idleSince: idleSince.toISOString()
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

/**
 * Offers an idle Run's program afresh, replacing an orchestration Work Unit whose lease was released or ran out, or one
 * claimed again and again without progress, whose holder then stops.
 */
export const recoverIn = (tx: Transaction, runId: string, reason: string, actor: RunActorRef) =>
  Effect.gen(function* () {
    const [run] = yield* tx.select().from(runs).where(eq(runs.id, runId)).for('no key update').limit(1)

    if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')

    if (programDigest(run) === null)
      return yield* new ApplicationError('not_a_program_run', 'Only a program Run can be recovered')
    yield* refuseClosed(run)

    if (run.status !== 'running')
      return yield* new ApplicationError(
        'run_not_recoverable',
        `A ${run.status} Run is not idle; resume it to retry its unfinished Steps`
      )

    if (run.pausedAt !== null)
      return yield* new ApplicationError('run_not_recoverable', 'A paused Run is not idle; resume it instead')

    const now = yield* currentDate

    if (run.idleReportedAt === null || (yield* movingIn(tx, runId, now))) return { outcome: 'not_idle' as const, run }

    yield* tx
      .update(workUnits)
      .set({ status: 'canceled', settledAt: now, updatedAt: now })
      .where(
        and(eq(workUnits.runId, runId), sql`${workUnits.kind} = 'orchestration'`, sql`${workUnits.status} = 'active'`)
      )
    yield* insertOrchestration(tx, run, now)

    const [recovered] = yield* tx
      .update(runs)
      .set({ idleReportedAt: null, resumeRequested: false, updatedAt: now })
      .where(eq(runs.id, runId))
      .returning()

    yield* recordRunDisplays(tx, [runId], now)
    yield* recordControlEvent(tx, run, 'run.recovered', actor, now, reason)
    yield* tx.execute(
      sql`SELECT pg_notify('kitman_work_signal_fanout', json_build_object('workspaceId', ${run.workspaceId}::text)::text)`
    )

    return { outcome: 'recovered' as const, run: recovered ?? run }
  })

/** Whether `recoverIn` would find the Run idle now: running, unpaused, open, reported idle and moved by nothing. */
export const idleNowIn = (tx: Transaction, runId: string) =>
  Effect.gen(function* () {
    const [run] = yield* tx
      .select({
        status: runs.status,
        pausedAt: runs.pausedAt,
        idleReportedAt: runs.idleReportedAt,
        latestClosureJson: runs.latestClosureJson
      })
      .from(runs)
      .where(eq(runs.id, runId))
      .for('no key update')
      .limit(1)

    if (
      run === undefined ||
      run.status !== 'running' ||
      run.pausedAt !== null ||
      run.latestClosureJson !== null ||
      run.idleReportedAt === null
    )
      return false

    return !(yield* movingIn(tx, runId, yield* currentDate))
  })

/** The Runs the Run's record says recovered it with `reason`, as `recoverIn` records them. */
export const runsThatRecoveredIn = (tx: Pick<Transaction, 'select'>, runId: string, reason: string) =>
  Effect.map(
    tx
      .select({ actorId: sql<string>`${runEvents.actorJson} ->> 'actorId'` })
      .from(runEvents)
      .where(
        and(
          eq(runEvents.streamId, runId),
          eq(runEvents.type, 'run.recovered'),
          sql`${runEvents.dataJson} -> 'value' ->> 'reason' = ${reason}`,
          like(sql`${runEvents.actorJson} ->> 'actorId'`, 'run:%')
        )
      ),
    rows => rows.map(row => row.actorId.slice('run:'.length))
  )
