import {
  journalFailure,
  journalSuccess,
  JournalWaitTimedOut,
  nextEventsWait,
  readableEventType,
  type Event
} from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { events, runEventWaits, runs, workUnits } from '@kitman/db'
import { and, asc, eq, gt, isNull, like, lte, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { Notifications } from '@kitman/tasks/application'
import { eventSeenIn } from './event-audience'
import { visibleEvents } from './event-visibility'
import { deliveryOwnerOf } from './notifications'
import { settleDeferred, type Transaction } from './program-journal'
import { restartOnLatestPmLoopIn } from './program-run/pm-loop-upgrade'

export const valueAt = (data: JsonValue, path: string) =>
  path
    .split('.')
    .reduce<JsonValue | undefined>((value, key) => (RuntimeType.isJsonObject(value) ? value[key] : undefined), data)

/** Each path holds its value, or one of its values; a list in the payload holds when any item does. */
export const filterMatches = (filter: JsonValue | null | undefined, data: JsonValue) =>
  !RuntimeType.isJsonObject(filter) ||
  Object.entries(filter).every(([path, expected]) => {
    const wanted = Array.isArray(expected) ? expected : [expected]
    const actual = valueAt(data, path)

    return (Array.isArray(actual) ? actual : [actual]).some(value => wanted.includes(value ?? null))
  })

/** Whether an Event's correlation holds every key `correlate` names, as its value or in its list. */
export const correlates = (correlate: JsonValue | undefined, correlation: JsonValue) =>
  Object.entries(RuntimeType.isJsonObject(correlate) ? correlate : {}).every(([key, value]) => {
    const held = RuntimeType.isJsonObject(correlation) ? correlation[key] : undefined

    return held === value || (Array.isArray(held) && held.includes(value))
  })

/** A ChangeRequest closing or merging ends every wait on it, whatever Event the wait was for. */
export const closedEvent = 'change_request.closed'

/** Whether `wait` is on the ChangeRequest a `change_request.closed` Event is about. */
export const closes = (data: JsonValue, wait: { readonly eventType: string; readonly filterJson: JsonValue | null }) =>
  wait.eventType.startsWith('change_request.') &&
  RuntimeType.isJsonObject(wait.filterJson) &&
  RuntimeType.isString(wait.filterJson.changeRequestId) &&
  valueAt(data, 'changeRequestId') === wait.filterJson.changeRequestId

/** The ChangeRequest, and its head, a wait's filter names. */
export const waitedChangeRequest = (filter: JsonValue | null | undefined) => {
  const named = RuntimeType.isJsonObject(filter) ? filter : {}

  return {
    ...(RuntimeType.isString(named.changeRequestId) ? { changeRequestId: named.changeRequestId } : undefined),
    ...(RuntimeType.isString(named.head) ? { head: named.head } : undefined)
  }
}

/**
 * Whether a wait asks a person to approve a ChangeRequest. A wait narrowed to `source: 'kitman'` is a short look for an
 * approval already on its way, as Conductor's before it asks, so it asks no one.
 */
export const awaitsPersonApproval = (wait: { readonly eventType: string; readonly filterJson: JsonValue | null }) =>
  wait.eventType === 'change_request.approval' &&
  waitedChangeRequest(wait.filterJson).changeRequestId !== undefined &&
  !(RuntimeType.isJsonObject(wait.filterJson) && wait.filterJson.source === 'kitman')

/** The cause of the `review_ready` a wait for a person's approval leaves in its Delivery Owner's Inbox. */
export const approvalCause = (deferredName: string) => `approval:${deferredName}`

/** Resolves the approval a settled wait asked a person for, so it leaves their Inbox. */
export const resolveAskedApproval = (wait: {
  readonly runId: string
  readonly deferredName: string
  readonly eventType: string
  readonly filterJson: JsonValue | null
}) =>
  awaitsPersonApproval(wait)
    ? Effect.flatMap(Notifications, notifications =>
        notifications.resolve({
          subject: { kind: 'run', id: wait.runId },
          kinds: ['review_ready'],
          cause: approvalCause(wait.deferredName)
        })
      )
    : Effect.void

/**
 * Taken by a wait's registration and an Event's delivery in one Workspace, so whichever commits second sees the
 * other: the delivery the wait, or the registration's backfill the Event.
 */
export const lockEventWaits = (tx: Transaction, workspaceId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`event_waits:${workspaceId}`}, 0))`)

/** The Workspace of a lease's Run, read without a lock to take the Workspace's locks before the lease's own. */
export const leasedWorkspaceIn = (tx: Transaction, workUnitId: string) =>
  tx
    .select({ workspaceId: runs.workspaceId })
    .from(workUnits)
    .innerJoin(runs, eq(runs.id, workUnits.runId))
    .where(eq(workUnits.id, workUnitId))
    .limit(1)
    .pipe(Effect.map(([leased]) => leased?.workspaceId))

/** Takes `lockEventWaits` for the Workspace of a lease's Run before the lease's own locks, in delivery's order. */
export const lockLeasedEventWaits = (tx: Transaction, workUnitId: string) =>
  Effect.gen(function* () {
    const workspaceId = yield* leasedWorkspaceIn(tx, workUnitId)

    if (workspaceId !== undefined) yield* lockEventWaits(tx, workspaceId)
  })

const asObject = (value: JsonValue | undefined): JsonObject => (RuntimeType.isJsonObject(value) ? value : {})

/**
 * Resolves each open `waitFor` the Event, or one of the wait's `or`, matches, of those started by `startedBy`, and
 * each open `nextEvents` read of the Event's type it matches. `startedBy` is when a queued Event was recorded.
 */
export const resolveEventWaits = (tx: Transaction, event: Event, now: Date, startedBy?: Date) =>
  Effect.gen(function* () {
    // ponytail: one lock per Workspace; per ChangeRequest if deliveries queue behind each other.
    yield* lockEventWaits(tx, event.workspaceId)
    const closing = event.eventType === closedEvent
    const recordedAt = startedBy ?? now

    const [stored] =
      readableEventType(event.eventType) === undefined
        ? []
        : yield* tx
            .select({ sequence: events.sequence })
            .from(events)
            .where(and(eq(events.id, event.id), eq(events.workspaceId, event.workspaceId)))
            .limit(1)

    const open = yield* tx
      .select({ wait: runEventWaits, run: runs })
      .from(runEventWaits)
      .innerJoin(runs, eq(runs.id, runEventWaits.runId))
      .where(
        and(
          isNull(runEventWaits.settledAt),
          or(
            and(
              eq(runEventWaits.kind, 'event'),
              closing
                ? or(eq(runEventWaits.eventType, event.eventType), like(runEventWaits.eventType, 'change\\_request.%'))
                : or(
                    eq(runEventWaits.eventType, event.eventType),
                    sql`${runEventWaits.orJson} @> ${encodeJsonStringSync([{ event: event.eventType }])}::jsonb`
                  ),
              event.teamId === undefined ? sql`true` : eq(runs.teamId, event.teamId)
            ),
            // Any Team's Event may wake a `nextEvents` read: below, only one its Delivery Owner may see does.
            stored === undefined
              ? undefined
              : and(
                  eq(runEventWaits.kind, 'next_events'),
                  sql`${runEventWaits.filterJson} -> 'types' @> ${encodeJsonStringSync([event.eventType])}::jsonb`,
                  // A read woken by an Event at or before its cursor would find nothing.
                  sql`coalesce((${runEventWaits.filterJson} ->> 'after')::bigint, 0) < ${stored.sequence}`,
                  // An Event recorded once the read's `until` passed leaves it to time out with nothing.
                  gt(runEventWaits.timeoutAt, recordedAt)
                )
          ),
          eq(runs.workspaceId, event.workspaceId),
          startedBy === undefined ? undefined : lte(runEventWaits.startedAt, startedBy)
        )
      )
      .orderBy(asc(runEventWaits.startedAt))
      .for('update', { of: runEventWaits })

    const payload = RuntimeType.isJsonObject(event.payload.data) ? event.payload.data : { value: event.payload.data }

    const matches = (wait: (typeof open)[number]['wait']) =>
      (wait.eventType === event.eventType && filterMatches(wait.filterJson, event.payload.data)) ||
      (wait.orJson ?? []).some(
        other => other.event === event.eventType && filterMatches(other.filter, event.payload.data)
      ) ||
      (closing && closes(event.payload.data, wait))

    const wakesRead = ({ wait, run }: (typeof open)[number]) => {
      const correlate = RuntimeType.isJsonObject(wait.filterJson) ? wait.filterJson.correlate : undefined

      return correlates(correlate, event.correlation)
        ? Effect.map(
            visibleEvents(
              tx,
              [{ eventType: event.eventType, correlation: asObject(event.correlation), data: payload }],
              event.workspaceId,
              { person: deliveryOwnerOf(run) }
            ),
            shown => shown.some(seen => correlates(correlate, seen.correlation))
          )
        : Effect.succeed(false)
    }

    const seenIn = new Map<string | null, boolean>()

    const seenInTeam = (teamId: string | null) =>
      seenIn.has(teamId)
        ? Effect.succeed(seenIn.get(teamId) === true)
        : Effect.tap(eventSeenIn(tx, event, teamId), seen => Effect.sync(() => seenIn.set(teamId, seen)))

    const matched = []

    for (const waiting of open)
      if (
        waiting.wait.kind === 'next_events'
          ? yield* wakesRead(waiting)
          : matches(waiting.wait) && (yield* seenInTeam(waiting.run.teamId))
      )
        matched.push(waiting)

    for (const { wait, run } of matched) {
      if (yield* restartOnLatestPmLoopIn(tx, run, wait, now)) continue

      // A `nextEvents` read reads the Event itself, so its wake carries none of it.
      const woken =
        wait.kind === 'next_events' ? { type: nextEventsWait, payload: {} } : { type: event.eventType, payload }

      yield* tx
        .update(runEventWaits)
        .set({ settledAt: now, eventId: event.id })
        .where(and(eq(runEventWaits.runId, wait.runId), eq(runEventWaits.deferredName, wait.deferredName)))
      yield* settleDeferred(tx, wait.runId, wait.deferredName, journalSuccess(woken), now)
      yield* resolveAskedApproval(wait)
    }
  })

/** Fails each `waitFor` whose timeout has passed as wait timed out. */
/** Event waits past their timeout and not yet settled. */
export const expiredWaitWhere = (now: Date) => and(isNull(runEventWaits.settledAt), lte(runEventWaits.timeoutAt, now))

export const expireEventWaits = (tx: Transaction, now: Date) =>
  Effect.gen(function* () {
    const expired = yield* tx
      .select()
      .from(runEventWaits)
      .where(expiredWaitWhere(now))
      .orderBy(asc(runEventWaits.timeoutAt))
      .for('update', { skipLocked: true })
      .limit(100)

    for (const wait of expired) {
      yield* tx
        .update(runEventWaits)
        .set({ settledAt: now })
        .where(and(eq(runEventWaits.runId, wait.runId), eq(runEventWaits.deferredName, wait.deferredName)))
      yield* settleDeferred(
        tx,
        wait.runId,
        wait.deferredName,
        journalFailure(JournalWaitTimedOut.make({ step: wait.step, event: wait.eventType })),
        now
      )
      yield* resolveAskedApproval(wait)
    }

    return expired.length
  })
