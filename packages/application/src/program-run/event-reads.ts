import {
  journalEntryBytes,
  journalEntryMaxBytes,
  nextEventsWait,
  runQuestionAskedEvent,
  unsupportedEventType,
  type EventCorrelation
} from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { currentDate, toDate } from '@kitman/core/time'
import { eventSequences, events, runEventWaits } from '@kitman/db'
import { and, asc, eq, gt, inArray, lte, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError } from '../errors'
import { correlates, lockLeasedEventWaits } from '../event-waits'
import { visibleEvents } from '../event-visibility'
import { deliveryOwnerOf } from '../notifications'
import { steerQueuedSince } from '../steering'
import { startReadPmTurnsIn } from './pm-turn'
import { type ProgramLease, type StoreContext, requireRunLease } from './shared'

/** A recorded Event as a Loop reads it. */
export type ReadEvent = {
  readonly sequence: number
  readonly id: string
  readonly type: string
  readonly occurredAt: string
  readonly correlation: JsonObject
  readonly data: JsonObject
}

export type EventBatch = {
  readonly events: readonly ReadEvent[]
  readonly cursor: number
  /** Nothing its reader may see was recorded after the cursor, so a wait now watches for the next such Event. */
  readonly waiting?: true
  /** The batch stopped at its byte budget: more Events its reader may see follow the cursor. */
  readonly more?: true
  /** With `more`, the last Event the batch takes in, which each read on with it passes on. */
  readonly through?: number
  /** Asked for with `steered`: a steer waits for the Run's next agent Step. */
  readonly steered?: true
}

export type EventRead = {
  readonly step: string
  readonly types: readonly string[]
  readonly correlate?: EventCorrelation
  readonly after: number
  readonly max?: number
  /** The last Event a read on with a batch takes in; without it, the last recorded as the read starts. */
  readonly through?: number
  /** With it, a read that finds nothing registers `deferredName` as a wait that the next matching Event settles. */
  readonly wait?: { readonly deferredName: string; readonly until?: Date }
  /**
   * The batch says `steered` while a steer waits for the Run's next agent Step; a read with `wait` then waits for
   * nothing, and a steer settles its wait too.
   */
  readonly steered?: boolean
}

export interface EventReadsStore {
  /**
   * Checks the lease, and reads the Workspace's Events of `types` recorded after `after`, narrowed by `correlate`, in
   * sequence order, at most `max`. An Event naming a subject the Run's Delivery Owner may not see is skipped, or has
   * the fields its type drops for that subject left out; the cursor moves past it either way. A batch holds at most
   * `eventBatchMaxBytes` of Events, so it fits one journal entry; one cut short says `more`.
   */
  readonly readEvents: (lease: ProgramLease, read: EventRead) => Effect.Effect<EventBatch, Error>
}

/** The encoded Events one batch holds at most, leaving its journal entry room for the rest of the result. */
export const eventBatchMaxBytes = journalEntryMaxBytes - 16 * 1024

/** How many Events a read scans at a time. */
const scanPage = 500

/** How long a read with no `until` waits: as good as forever, as the wait's timeout cannot be left out. */
const foreverMillis = 100 * 365 * 24 * 60 * 60 * 1000

const asObject = (value: JsonValue | null | undefined): JsonObject => (RuntimeType.isJsonObject(value) ? value : {})

export const eventReadsStore = ({ db }: StoreContext): EventReadsStore => ({
  readEvents: (lease, read) =>
    Effect.gen(function* () {
      const readResult = yield* db.transaction(tx =>
        Effect.gen(function* () {
          const unsupported = unsupportedEventType(read.types)

          if (unsupported !== undefined)
            return yield* new ApplicationError('unsupported_event_type', `A Loop cannot read "${unsupported}" Events`)

          // So an Event recorded after the read wakes the wait.
          if (read.wait !== undefined) yield* lockLeasedEventWaits(tx, lease.workUnitId)

          const { run } = yield* requireRunLease(tx, lease)

          // Events recorded while a batch is read join the next batch, so a batch read on in parts ends where it began.
          const through =
            read.through ??
            (yield* tx
              .select({ last: eventSequences.last })
              .from(eventSequences)
              .where(eq(eventSequences.workspaceId, run.workspaceId))
              .limit(1))[0]?.last ??
            0

          // Typed, as a wake compares them: a recorded 42 is not the asked-for "42". A recorded list holds each of its ids.
          const correlated = Object.entries(read.correlate ?? {}).flatMap(([key, value]) =>
            value === undefined
              ? []
              : [sql`${events.correlationJson} -> ${key} @> ${encodeJsonStringSync(value)}::jsonb`]
          )

          const page = (after: number, limit: number) =>
            tx
              .select({
                sequence: events.sequence,
                id: events.id,
                eventType: events.eventType,
                occurredAt: events.occurredAt,
                correlation: events.correlationJson,
                data: events.payloadJson
              })
              .from(events)
              .where(
                and(
                  eq(events.workspaceId, run.workspaceId),
                  inArray(events.eventType, [...read.types]),
                  gt(events.sequence, after),
                  lte(events.sequence, through),
                  ...correlated
                )
              )
              .orderBy(asc(events.sequence))
              .limit(limit)

          const steered =
            read.steered === true && (yield* steerQueuedSince(tx, run.id, toDate(0))) !== undefined
              ? { steered: true as const }
              : undefined

          const reader = { person: deliveryOwnerOf(run) }
          const found: ReadEvent[] = []
          let bytes = 0
          let cursor = read.after

          // Scans on past Events its reader may not see, so only a visible Event or the end stops the read.
          for (;;) {
            const limit = read.max === undefined ? scanPage : Math.min(scanPage, read.max - found.length)
            const rows = yield* page(cursor, limit)

            if (rows.length === 0) break

            const shown = new Map(
              (yield* visibleEvents(
                tx,
                rows.map(row => ({ ...row, correlation: asObject(row.correlation), data: asObject(row.data) })),
                run.workspaceId,
                reader
              )).map(event => [event.sequence, event])
            )

            for (const row of rows) {
              const event = shown.get(row.sequence)

              // A correlation key the reader may not see is left out, so the Event does not answer a read narrowed by it.
              if (event !== undefined && correlates({ ...read.correlate }, event.correlation)) {
                const readEvent = {
                  sequence: event.sequence,
                  id: event.id,
                  type: event.eventType,
                  occurredAt: event.occurredAt.toISOString(),
                  correlation: event.correlation,
                  data: event.data
                }

                const size = journalEntryBytes(readEvent)

                if (found.length > 0 && bytes + size > eventBatchMaxBytes)
                  return {
                    runId: run.id,
                    batch: { events: found, cursor, more: true as const, through, ...steered } satisfies EventBatch
                  }

                found.push(readEvent)
                bytes += size
              }

              cursor = row.sequence
            }

            if (rows.length < limit || (read.max !== undefined && found.length >= read.max)) break
          }

          if (found.length > 0)
            return { runId: run.id, batch: { events: found, cursor, ...steered } satisfies EventBatch }

          const now = yield* currentDate

          if (
            read.wait === undefined ||
            steered !== undefined ||
            (read.wait.until !== undefined && read.wait.until <= now)
          )
            return { runId: run.id, batch: { events: [], cursor, ...steered } satisfies EventBatch }

          yield* tx
            .insert(runEventWaits)
            .values({
              runId: run.id,
              deferredName: read.wait.deferredName,
              step: read.step,
              kind: 'next_events',
              eventType: nextEventsWait,
              // The cursor past what this read scanned, so only an Event a fresh read would return wakes it.
              filterJson: {
                types: [...read.types],
                correlate: { ...read.correlate },
                after: cursor,
                ...(read.steered === true ? { steered: true } : undefined)
              },
              startedAt: now,
              timeoutAt: read.wait.until ?? toDate(now.getTime() + foreverMillis)
            })
            .onConflictDoNothing()

          return { runId: run.id, batch: { events: [], cursor, waiting: true as const } satisfies EventBatch }
        })
      )

      const questionIds = readResult.batch.events.flatMap(event =>
        event.type === runQuestionAskedEvent && RuntimeType.isString(event.data.questionId)
          ? [event.data.questionId]
          : []
      )

      // Its own transaction, after releasing Event waits and the Run, locking Questions by id so it never inverts locks.
      if (questionIds.length > 0) {
        const now = yield* currentDate

        yield* db.transaction(tx => startReadPmTurnsIn(tx, readResult.runId, questionIds, now))
      }

      return readResult.batch
    })
})
