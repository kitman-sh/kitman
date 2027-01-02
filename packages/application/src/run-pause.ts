import { createId, type RunActorRef } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { runEvents, runs } from '@kitman/db'
import { desc, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError, refuseClosed } from './errors'
import type { Transaction } from './program-journal'
import { programDigest } from './program-run/admission'
import { endPmTurnsHeldByIn } from './program-run/pm-turn'
import { unsettledStatuses as unsettled } from './program-run/shared'
import { recordRunDisplays } from './run-display-record'

export const recordControlEvent = (
  tx: Transaction,
  run: typeof runs.$inferSelect,
  type: 'run.paused' | 'run.resumed' | 'run.recovered',
  actor: RunActorRef | undefined,
  now: Date,
  reason?: string
) =>
  Effect.gen(function* () {
    const [last] = yield* tx
      .select({ sequence: runEvents.sequence })
      .from(runEvents)
      .where(eq(runEvents.streamId, run.id))
      .orderBy(desc(runEvents.sequence))
      .limit(1)

    yield* tx.insert(runEvents).values({
      id: createId(),
      streamId: run.id,
      sequence: (last?.sequence ?? 0) + 1,
      workspaceId: run.workspaceId,
      teamId: run.teamId,
      subjectJson: { kind: 'run', id: run.id },
      rootRunId: run.id,
      type,
      actorJson: actor ?? null,
      occurredAt: now,
      dataJson: { type, value: reason === undefined ? {} : { reason } }
    })
  })

/** A program Run, locked, that is still going and not closed. */
export const lockedUnsettled = (tx: Transaction, runId: string, verb: 'paused' | 'resumed') =>
  Effect.gen(function* () {
    const [run] = yield* tx.select().from(runs).where(eq(runs.id, runId)).for('no key update').limit(1)

    if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')

    if (programDigest(run) === null)
      return yield* new ApplicationError('not_a_program_run', `Only a program Run can be ${verb}`)
    yield* refuseClosed(run)

    if (!unsettled.includes(run.status))
      return yield* new ApplicationError(
        verb === 'paused' ? 'run_not_pausable' : 'run_not_resumable',
        `A ${run.status} Run cannot be ${verb}`
      )

    return run
  })

export const pauseIn = (tx: Transaction, runId: string, actor: RunActorRef, reason?: string) =>
  Effect.gen(function* () {
    const run = yield* lockedUnsettled(tx, runId, 'paused')

    if (run.pausedAt !== null) return run
    const now = yield* currentDate

    // Only this Run is marked: claims read the ancestry, so its Child Runs, current and later, wait with it.
    const [paused] = yield* tx
      .update(runs)
      .set({ pausedAt: now, pausedByJson: actor, updatedAt: now })
      .where(eq(runs.id, run.id))
      .returning()

    yield* recordRunDisplays(tx, [run.id], now)
    yield* recordControlEvent(tx, run, 'run.paused', actor, now, reason)
    yield* endPmTurnsHeldByIn(tx, run.id, 'The PM was paused')

    return paused ?? run
  })

/** Lets a paused Run's Work Units be offered again, and wakes its Workspace's Runners to claim them. */
export const unpauseIn = (
  tx: Transaction,
  run: typeof runs.$inferSelect,
  actor: RunActorRef | undefined,
  reason?: string
) =>
  Effect.gen(function* () {
    const now = yield* currentDate

    const [resumed] = yield* tx
      .update(runs)
      .set({ pausedAt: null, pausedByJson: null, updatedAt: now })
      .where(eq(runs.id, run.id))
      .returning()

    yield* recordRunDisplays(tx, [run.id], now)
    yield* recordControlEvent(tx, run, 'run.resumed', actor, now, reason)
    yield* tx.execute(
      sql`SELECT pg_notify('kitman_work_signal_fanout', json_build_object('workspaceId', ${run.workspaceId}::text)::text)`
    )

    return resumed ?? run
  })
