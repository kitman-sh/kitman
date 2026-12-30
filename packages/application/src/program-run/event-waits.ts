import { journalSuccess, questionRepliedEvent } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate, parseDate } from '@kitman/core/time'
import type { JsonValue } from '@kitman/core/runtime-type'
import { changeRequests, events, runEventWaits, type EventWaitAlternative } from '@kitman/db'
import { and, asc, desc, eq, gte, isNull, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { eventSeenIn } from '../event-audience'
import { awaitsPersonApproval, closedEvent, filterMatches, lockLeasedEventWaits } from '../event-waits'
import { notifyAwaitingApproval } from '../notifications'
import { settleDeferred, type Transaction } from '../program-journal'
import { steeredEvent, steeredSince, steerQueuedSince } from '../steering'
import { type ProgramLease, type StoreContext, requireRunLease } from './shared'

export interface EventWaitsStore {
  /**
   * Watches for the first matching Event from `startedAt`; the worker fails the wait at `timeoutAt`. A wait on a
   * ChangeRequest's state (`change_request.pipeline`, `.approval`, `.mergeable`) that the latest Event already
   * matches settles at once, and any wait on a ChangeRequest already closed or merged settles at once with its
   * `change_request.closed` Event. With `since`, a state Event received before it does not settle the wait at once:
   * a read at `since` already superseded it, as a pipeline run again at the same head supersedes its failure; any
   * other Event received since then settles it at once. Each of `or` settles the wait the same way, by its own filter
   * and `since`.
   */
  readonly awaitEvent: (
    lease: ProgramLease,
    wait: {
      readonly step: string
      readonly deferredName: string
      readonly event: string
      readonly filter?: JsonValue
      readonly startedAt: Date
      readonly timeoutAt: Date
      readonly since?: Date
      readonly or?: readonly EventWaitAlternative[]
    }
  ) => Effect.Effect<void, Error>
}

/** A pipeline ended on a branch with no ChangeRequest; a wait with `since` finds one received while it was not waiting. */
const branchPipelineEvent = 'branch.pipeline'

/** Events that report a ChangeRequest's current state, so the latest one still holds when a wait starts. */
const stateEvents = new Set(['change_request.pipeline', 'change_request.approval', 'change_request.mergeable'])

const text = (value: JsonValue | undefined) => (RuntimeType.isString(value) ? value : '')

/** What tells apart the state Events of one ChangeRequest: a pipeline's head, or whether Kitman or the forge approved. */
const stateKeyOf = (event: string, data: { readonly [key: string]: JsonValue }) => {
  if (event === 'change_request.pipeline') return text(data.head)

  if (event !== 'change_request.approval') return ''

  return data.source === 'kitman' ? 'kitman' : 'forge'
}

/**
 * The states a newer Event supersedes: its own, and Kitman's approval too when a forge reviewer requests changes. A
 * forge's unapproval on a push never takes back Kitman's.
 */
const supersededBy = (event: string, data: { readonly [key: string]: JsonValue }) => {
  const own = stateKeyOf(event, data)

  return event === 'change_request.approval' && own === 'forge' && data.state === 'changes_requested'
    ? [own, 'kitman']
    : [own]
}

/** How far back a wait looks for the state it would otherwise wait for. */
const reconcileWindow = 200

/** The Event that closed or merged the ChangeRequest a wait is on. */
const closedBefore = (
  tx: Transaction,
  run: { readonly workspaceId: string; readonly teamId: string | null },
  wait: { readonly event: string; readonly filter?: JsonValue }
) =>
  Effect.gen(function* () {
    const changeRequestId = RuntimeType.isJsonObject(wait.filter) ? wait.filter.changeRequestId : undefined

    if (!wait.event.startsWith('change_request.') || !RuntimeType.isString(changeRequestId)) return undefined

    const [current] = yield* tx
      .select({ status: changeRequests.status })
      .from(changeRequests)
      .where(eq(changeRequests.id, changeRequestId))

    // A ChangeRequest reopened since it closed is open: its old close Event ends nothing.
    if (current?.status === 'open' || current?.status === 'draft') return undefined

    const [closed] = yield* tx
      .select({ id: events.id, data: events.payloadJson })
      .from(events)
      .where(
        and(
          eq(events.workspaceId, run.workspaceId),
          eq(events.eventType, closedEvent),
          run.teamId === null ? isNull(events.teamId) : or(isNull(events.teamId), eq(events.teamId, run.teamId)),
          sql`${events.payloadJson} ->> 'changeRequestId' = ${changeRequestId}`
        )
      )
      .orderBy(desc(events.receivedAt))
      .limit(1)

    return closed === undefined
      ? undefined
      : { id: closed.id, type: closedEvent, data: RuntimeType.isJsonObject(closed.data) ? closed.data : {} }
  })

/** What a wait watches for: its own Event, or one of its `or`. */
type Watch = {
  readonly event: string
  readonly filter?: JsonValue | undefined
  readonly since?: Date | undefined
}

/**
 * The Event already received that settles `watch`: for a state Event, the latest per ChangeRequest (and per head, for a
 * pipeline, or per Kitman and the forge, for an approval) when it matches; for any other, the latest matching one received since `since`
 * that everyone who can see the Run may see.
 */
const settledBefore = (
  tx: Transaction,
  run: { readonly workspaceId: string; readonly teamId: string | null },
  watch: Watch
) =>
  Effect.gen(function* () {
    const isState = stateEvents.has(watch.event)

    if (!isState && watch.since === undefined) return undefined
    const filter = RuntimeType.isJsonObject(watch.filter) ? watch.filter : {}

    // The window is over the correlated ChangeRequest (and head), so other ChangeRequests' Events never crowd it out.
    const correlated = (watch.event === 'change_request.pipeline' ? ['changeRequestId', 'head'] : ['changeRequestId'])
      .filter(field => RuntimeType.isString(filter[field]))
      .map(field => sql`${events.payloadJson} ->> ${field} = ${text(filter[field])}`)

    const recent = yield* tx
      .select({ id: events.id, data: events.payloadJson, subject: events.subjectJson })
      .from(events)
      .where(
        and(
          eq(events.workspaceId, run.workspaceId),
          eq(events.eventType, watch.event),
          watch.since === undefined ? undefined : gte(events.receivedAt, watch.since),
          run.teamId === null ? isNull(events.teamId) : or(isNull(events.teamId), eq(events.teamId, run.teamId)),
          ...correlated
        )
      )
      .orderBy(desc(events.receivedAt))
      .limit(reconcileWindow)

    const seen = new Set<string>()

    for (const event of recent) {
      const data = RuntimeType.isJsonObject(event.data) ? event.data : {}

      if (isState) {
        const changeRequest = text(data.changeRequestId)

        const shadowed = seen.has(`${changeRequest}:${stateKeyOf(watch.event, data)}`)

        // An older request for changes still takes back Kitman's approval after a newer forge Event shadowed it.
        for (const key of supersededBy(watch.event, data)) seen.add(`${changeRequest}:${key}`)

        if (shadowed) continue
      }

      if (!filterMatches(watch.filter, event.data)) continue

      const visible = yield* eventSeenIn(
        tx,
        {
          workspaceId: run.workspaceId,
          eventType: watch.event,
          payload: { data: event.data },
          ...(event.subject === null ? undefined : { subject: event.subject })
        },
        run.teamId
      )

      if (visible) return { id: event.id, type: watch.event, data }
    }

    return undefined
  })

/** Finds the oldest unhandled `question.replied` Event for `questionId` not already consumed by a wait of `run.id`. */
const nextUnseenQuestionReply = (
  tx: Transaction,
  run: { readonly id: string; readonly workspaceId: string; readonly teamId: string | null },
  wait: { readonly event: string; readonly filter?: JsonValue }
) =>
  Effect.gen(function* () {
    const questionId = RuntimeType.isJsonObject(wait.filter) ? wait.filter.questionId : undefined

    if (wait.event !== questionRepliedEvent || !RuntimeType.isString(questionId)) return undefined

    const candidates = yield* tx
      .select({ id: events.id, data: events.payloadJson, subject: events.subjectJson })
      .from(events)
      .where(
        and(
          eq(events.workspaceId, run.workspaceId),
          eq(events.eventType, questionRepliedEvent),
          run.teamId === null ? isNull(events.teamId) : or(isNull(events.teamId), eq(events.teamId, run.teamId)),
          sql`${events.payloadJson} ->> 'questionId' = ${questionId}`,
          sql`NOT EXISTS (
            SELECT 1 FROM ${runEventWaits}
            WHERE ${runEventWaits.runId} = ${run.id}
              AND ${runEventWaits.eventType} = ${questionRepliedEvent}
              AND ${runEventWaits.eventId} = ${events.id}
          )`
        )
      )
      .orderBy(asc(events.receivedAt), asc(events.sequence))
      .limit(50)

    for (const next of candidates) {
      const data = RuntimeType.isJsonObject(next.data) ? next.data : {}

      const visible = yield* eventSeenIn(
        tx,
        {
          workspaceId: run.workspaceId,
          eventType: questionRepliedEvent,
          payload: { data: next.data },
          ...(next.subject === null ? undefined : { subject: next.subject })
        },
        run.teamId
      )

      if (visible) return { id: next.id, type: questionRepliedEvent, data }
    }

    return undefined
  })

export const eventWaitsStore = ({ db, noticed }: StoreContext): EventWaitsStore => ({
  awaitEvent: (lease, wait) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          yield* lockLeasedEventWaits(tx, lease.workUnitId)
          const { run, unit } = yield* requireRunLease(tx, lease)

          const inserted = yield* tx
            .insert(runEventWaits)
            .values({
              runId: unit.runId,
              deferredName: wait.deferredName,
              step: wait.step,
              eventType: wait.event,
              filterJson: wait.filter ?? null,
              orJson: wait.or ?? null,
              startedAt: wait.startedAt,
              timeoutAt: wait.timeoutAt
            })
            .onConflictDoNothing()
            .returning({ runId: runEventWaits.runId })

          if (inserted.length === 0) return

          let found: { readonly id?: string; readonly type: string; readonly data: JsonValue } | undefined

          if (wait.event === questionRepliedEvent) found = yield* nextUnseenQuestionReply(tx, run, wait)

          if (wait.event.startsWith('change_request.') || wait.event === branchPipelineEvent) {
            const watches: readonly Watch[] = [
              wait,
              ...(wait.or ?? []).flatMap(other =>
                other.event === steeredEvent
                  ? []
                  : [
                      {
                        event: other.event,
                        filter: other.filter,
                        since: other.since === undefined ? undefined : parseDate(other.since)
                      }
                    ]
              )
            ]

            found = yield* closedBefore(tx, run, wait)

            for (const watch of watches) found ??= yield* settledBefore(tx, run, watch)
          }

          // A steer sent before the wait started, as while the Step before it ran, would otherwise wake nothing.
          const steeredAfter = steeredSince({
            eventType: wait.event,
            orJson: wait.or ?? null,
            startedAt: wait.startedAt
          })

          const steer =
            found !== undefined || steeredAfter === undefined
              ? undefined
              : yield* steerQueuedSince(tx, unit.runId, steeredAfter)

          if (steer !== undefined) found = { type: steeredEvent, data: { steerId: steer.id } }

          if (found === undefined) {
            const registered = { eventType: wait.event, filterJson: wait.filter ?? null }

            if (awaitsPersonApproval(registered))
              yield* notifyAwaitingApproval(tx, run, { deferredName: wait.deferredName, ...registered })

            return
          }

          const now = yield* currentDate

          yield* tx
            .update(runEventWaits)
            .set({ settledAt: now, ...(found.id === undefined ? undefined : { eventId: found.id }) })
            .where(and(eq(runEventWaits.runId, unit.runId), eq(runEventWaits.deferredName, wait.deferredName)))
          yield* settleDeferred(
            tx,
            unit.runId,
            wait.deferredName,
            journalSuccess({ type: found.type, payload: found.data }),
            now
          )
        })
      )
      .pipe(noticed)
})
