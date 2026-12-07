import { admissionHolds, eventDispatches, type DeferredPickup } from '@kitman/db'
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type { Transaction } from './program-journal'

/** Taken shared by every admission and Event recording, and exclusively by `ops:admissions` hold and release. */
export const admissionGateLock = 'kitman:admission-gate'

export class AdmissionsHeld extends Schema.TaggedError<AdmissionsHeld>()('AdmissionsHeld', {
  reason: Schema.String,
  heldBy: Schema.optionalKey(Schema.String),
  heldAt: Schema.optionalKey(Schema.String)
}) {
  override get message() {
    return `New Runs are held on this control plane: ${this.reason}`
  }
}

/** True while the worker dispatches a queued Event, which the queue behind it does not hold back. */
export const DispatchingQueued = Context.Reference<boolean>('kitman/DispatchingQueued', { defaultValue: () => false })

type Closed = { readonly reason: string; readonly heldBy?: string; readonly heldAt?: string }

const draining: Closed = { reason: 'the Events recorded during the last hold are still being dispatched' }

/**
 * Reads the hold under the gate's shared lock, held to commit: a hold or release waits for this transaction, and once
 * either commits this transaction sees it.
 */
export const admissionHoldIn = (tx: Transaction) =>
  Effect.gen(function* () {
    yield* tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended(${admissionGateLock}, 0))`)

    const [hold] = yield* tx.select().from(admissionHolds).limit(1)

    return hold === undefined
      ? undefined
      : ({ reason: hold.reason, heldBy: hold.heldBy, heldAt: hold.heldAt.toISOString() } satisfies Closed)
  })

const queued = and(isNotNull(eventDispatches.queuedAt), isNull(eventDispatches.dispatchedAt))

const queueNonEmptyIn = (tx: Transaction) =>
  Effect.map(
    tx.select({ eventId: eventDispatches.eventId }).from(eventDispatches).where(queued).limit(1),
    rows => rows.length > 0
  )

/** Why the gate is closed, if it is: a hold, or the queue a released hold left, until it drains. */
export const admissionGateIn = (tx: Transaction) =>
  Effect.gen(function* () {
    const hold = yield* admissionHoldIn(tx)

    if (hold !== undefined) return hold

    return (yield* queueNonEmptyIn(tx)) ? draining : undefined
  })

/** Refuses a new top-level Run while the gate is closed; the queue does not refuse the Event the worker dispatches. */
export const refuseNewRunIn = (tx: Transaction) =>
  Effect.gen(function* () {
    const closed = (yield* DispatchingQueued) ? yield* admissionHoldIn(tx) : yield* admissionGateIn(tx)

    if (closed !== undefined) return yield* new AdmissionsHeld(closed)
  })

/** Refuses to resume a settled Run while a hold stands, so a control plane drained for a cutover stays drained. */
export const refuseResumeIn = (tx: Transaction) =>
  Effect.gen(function* () {
    const hold = yield* admissionHoldIn(tx)

    if (hold !== undefined) return yield* new AdmissionsHeld(hold)
  })

/** Records a newly stored Event's dispatch, queued while the gate is closed; gives back whether it was queued. */
export const recordDispatchIn = (tx: Transaction, eventId: string) =>
  Effect.gen(function* () {
    const closed = (yield* admissionGateIn(tx)) !== undefined

    yield* tx
      .insert(eventDispatches)
      .values({ eventId, ...(closed ? { queuedAt: sql`now()` } : undefined) })
      .onConflictDoNothing()

    return closed
  })

/** The Event's dispatch, locked; an Event recorded before dispatches were recorded gets one now. */
export const lockedDispatchIn = (tx: Transaction, eventId: string) =>
  Effect.gen(function* () {
    yield* tx.insert(eventDispatches).values({ eventId }).onConflictDoNothing()

    const [dispatch] = yield* tx
      .select()
      .from(eventDispatches)
      .where(eq(eventDispatches.eventId, eventId))
      .for('update')

    return dispatch
  })

export const queueDispatchIn = (tx: Transaction, eventId: string) =>
  tx
    .update(eventDispatches)
    .set({ queuedAt: sql`coalesce(${eventDispatches.queuedAt}, now())` })
    .where(eq(eventDispatches.eventId, eventId))

export const deferPickupIn = (tx: Transaction, eventId: string, pickup: DeferredPickup) =>
  tx.update(eventDispatches).set({ pickupJson: pickup }).where(eq(eventDispatches.eventId, eventId))

export const markDispatchedIn = (tx: Transaction, eventId: string) =>
  tx
    .insert(eventDispatches)
    .values({ eventId, dispatchedAt: sql`now()` })
    .onConflictDoUpdate({ target: eventDispatches.eventId, set: { dispatchedAt: sql`now()` } })

/** The oldest queued Event's dispatch, locked, waiting behind a worker that holds it. */
export const queueHeadIn = (tx: Transaction) =>
  Effect.map(
    tx.select().from(eventDispatches).where(queued).orderBy(eventDispatches.position).limit(1).for('update'),
    ([head]) => head
  )

/** A pickup of the same Task queued after this one, which supersedes it. */
export const laterPickupIn = (tx: Transaction, position: number, taskId: string) =>
  Effect.map(
    tx
      .select({ eventId: eventDispatches.eventId })
      .from(eventDispatches)
      .where(
        and(
          queued,
          sql`${eventDispatches.position} > ${position}`,
          sql`${eventDispatches.pickupJson}->>'taskId' = ${taskId}`
        )
      )
      .limit(1),
    rows => rows.length > 0
  )
