import type { Event } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { admissionHolds, eventDispatches, events } from '@kitman/db'
import { Notifications, tellBlocked } from '@kitman/tasks/application'
import { and, eq, notExists, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { admissionHoldIn, DispatchingQueued, markDispatchedIn, queueHeadIn } from './admission-hold'
import { changeRequestReadyIn } from './change-request-ready'
import { KitmanDb } from './db'
import { recordDeployOfEventIn } from './deploy-records'
import { occurrenceFromRow, storeEventIn } from './event.service'
import { resolveEventWaits } from './event-waits'
import { settleEnqueuedGrantActOfEventIn } from './mission-delivery-grant'
import { intakeIn, startProgramLoops } from './program-events'
import type { Transaction } from './program-journal'
import { pickUpQueuedIn } from './run-launcher'
import { scheduleBindingLock } from './schedule-host'

export class HeldEvents extends Context.Service<
  HeldEvents,
  {
    /** Dispatches up to `limit` Events the admission gate queued, oldest first, while no hold is in place; gives back how many. */
    readonly dispatch: (limit: number) => Effect.Effect<number, Error>
  }
>()('HeldEvents') {}

const scheduleBindingOf = (event: Event) =>
  event.source.kind === 'schedule' ? scheduleBindingLock(event.workspaceId, event.source.bindingId) : undefined

/**
 * Takes a queued Event in as `EventService.ingest` would have: records the Deploy it reports first, wakes the waits it
 * would have woken when it was recorded, starts its Loops, then takes in the ChangeRequest readiness it implies.
 */
const dispatchQueuedEventIn = (tx: Transaction, event: Event, recordedAt: Date) =>
  Effect.gen(function* () {
    yield* settleEnqueuedGrantActOfEventIn(tx, event)
    const deployed = yield* recordDeployOfEventIn(tx, event)

    if (deployed?.finished !== undefined) yield* intakeIn(tx, deployed.finished)

    yield* resolveEventWaits(tx, event, yield* currentDate, recordedAt)
    yield* startProgramLoops(tx, event)

    const ready = yield* changeRequestReadyIn(tx, event)

    if (ready !== undefined) yield* intakeIn(tx, yield* storeEventIn(tx, ready))
  })

export const HeldEventsLive = Layer.effect(
  HeldEvents,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const noticed = Effect.provideService(Notifications, yield* Notifications)
    const tell = yield* tellBlocked

    const dueHeldEventWhere = sql`${eventDispatches.queuedAt} IS NOT NULL AND ${eventDispatches.dispatchedAt} IS NULL`

    const dispatchNext = Effect.gen(function* () {
      const [queued] = yield* db
        .select({ eventId: eventDispatches.eventId })
        .from(eventDispatches)
        .where(and(dueHeldEventWhere, notExists(db.select({ scope: admissionHolds.scope }).from(admissionHolds))))
        .limit(1)

      if (queued === undefined) return false

      return yield* db
        .transaction(tx =>
          Effect.gen(function* () {
            // A Schedule fire's binding lock comes before the gate's, as a tick takes them.
            const [peeked] = yield* tx
              .select({ event: events })
              .from(eventDispatches)
              .innerJoin(events, eq(events.id, eventDispatches.eventId))
              .where(dueHeldEventWhere)
              .orderBy(eventDispatches.position)
              .limit(1)

            const binding = peeked === undefined ? undefined : scheduleBindingOf(occurrenceFromRow(peeked.event))

            if (binding !== undefined)
              yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${binding}, 0))`)

            if ((yield* admissionHoldIn(tx)) !== undefined) return false

            const head = yield* queueHeadIn(tx)

            if (head === undefined) return false

            // Another pass took the peeked Event; this one starts over with the head it would lock now.
            if (head.eventId !== peeked?.event.id) return true

            const event = occurrenceFromRow(peeked.event)

            if (head.pickupJson === null) yield* dispatchQueuedEventIn(tx, event, head.createdAt)
            else {
              const refused = yield* pickUpQueuedIn(db, tx, event, head.position, head.pickupJson)

              if (refused !== undefined) yield* tell(refused.task, refused.refused, `pickup:${event.id}`)
            }

            yield* markDispatchedIn(tx, event.id)

            return true
          }).pipe(Effect.provideService(DispatchingQueued, true))
        )
        .pipe(noticed)
    })

    const dispatch = (limit: number) =>
      Effect.gen(function* () {
        let dispatched = 0

        while (dispatched < limit && (yield* dispatchNext)) dispatched++

        return dispatched
      })

    return HeldEvents.of({ dispatch })
  })
)
