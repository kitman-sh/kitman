import { journalFailure, journalSuccess, JournalWaitTimedOut, type Event } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { runEventWaits, runs } from '@kitman/db'
import { and, asc, eq, isNull, like, lte, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { Notifications } from '@kitman/tasks/application'
import { eventSeenIn } from './event-audience'
import { settleDeferred, type Transaction } from './program-journal'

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
 * approval already on its way, as Shepherd's before it asks, so it asks no one.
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

/** Resolves each open `waitFor` the Event, or one of the wait's `or`, matches, of those started by `startedBy`. */
export const resolveEventWaits = (tx: Transaction, event: Event, now: Date, startedBy?: Date) =>
  Effect.gen(function* () {
    // ponytail: one lock per Workspace; per ChangeRequest if deliveries queue behind each other.
    yield* lockEventWaits(tx, event.workspaceId)
    const closing = event.eventType === closedEvent

    const open = yield* tx
      .select({ wait: runEventWaits, teamId: runs.teamId })
      .from(runEventWaits)
      .innerJoin(runs, eq(runs.id, runEventWaits.runId))
      .where(
        and(
          isNull(runEventWaits.settledAt),
          closing
            ? or(eq(runEventWaits.eventType, event.eventType), like(runEventWaits.eventType, 'change\\_request.%'))
            : or(
                eq(runEventWaits.eventType, event.eventType),
                sql`${runEventWaits.orJson} @> ${encodeJsonStringSync([{ event: event.eventType }])}::jsonb`
              ),
          eq(runs.workspaceId, event.workspaceId),
          event.teamId === undefined ? sql`true` : eq(runs.teamId, event.teamId),
          startedBy === undefined ? undefined : lte(runEventWaits.startedAt, startedBy)
        )
      )
      .orderBy(asc(runEventWaits.startedAt))
      .for('update', { of: runEventWaits })

    const payload = RuntimeType.isJsonObject(event.payload.data) ? event.payload.data : { value: event.payload.data }

    const seenIn = new Map<string | null, boolean>()

    for (const { teamId } of open) if (!seenIn.has(teamId)) seenIn.set(teamId, yield* eventSeenIn(tx, event, teamId))

    const matched = open.filter(
      ({ wait, teamId }) =>
        seenIn.get(teamId) === true &&
        ((wait.eventType === event.eventType && filterMatches(wait.filterJson, event.payload.data)) ||
          (wait.orJson ?? []).some(
            other => other.event === event.eventType && filterMatches(other.filter, event.payload.data)
          ) ||
          (closing && closes(event.payload.data, wait)))
    )

    for (const { wait } of matched) {
      yield* tx
        .update(runEventWaits)
        .set({ settledAt: now, eventId: event.id })
        .where(and(eq(runEventWaits.runId, wait.runId), eq(runEventWaits.deferredName, wait.deferredName)))
      yield* settleDeferred(tx, wait.runId, wait.deferredName, journalSuccess({ type: event.eventType, payload }), now)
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
