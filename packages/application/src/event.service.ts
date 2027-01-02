import { guard } from '@kitman/core/schema'
import { toDate } from '@kitman/core/time'
import {
  Event as EventSchema,
  assertBoundedRunData,
  canonicalSha256,
  deliveryEvents,
  measureMovedEvent,
  proposalRepliedEvent,
  questionRepliedEvent,
  questionSettledEvent,
  runFailedEvent,
  runPartialEvent,
  runQuestionAskedEvent,
  runIdleEvent,
  runSettledEvent,
  type TriggerIngress,
  type Event,
  type RunActorRef
} from '@kitman/core'
import { events, eventSequences } from '@kitman/db'
import { and, eq, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { recordDispatchIn } from './admission-hold'
import { changeRequestReadyIn } from './change-request-ready'
import { recordDeployOfEventIn } from './deploy-records'
import { KitmanDb } from './db'
import {
  missionCompletedEvent,
  missionCompletedIdPrefix,
  missionCompletedScope,
  missionGateReadyEvent,
  missionGateReadyIdPrefix,
  missionGateReadyScope,
  kitmanRecordedPmEvents
} from './mission-event-names'
import { ApplicationError, ApplicationNotFoundError, toApplicationError } from './errors'
import { lockEventWaits } from './event-waits'
import { settleEnqueuedGrantActOfEventIn } from './mission-delivery-grant'
import { intakeIn, ProgramEvents, type ProgramStart } from './program-events'
import type { Transaction } from './program-journal'
import { Notifications } from '@kitman/tasks/application'

const validateOccurrence = guard(EventSchema)

type Authorization = {
  readonly workspaceId: string
  readonly teamId?: string
  readonly actor?: RunActorRef
  /** Set only by a trusted source adapter or canonical transition application service. */
  readonly trustedSource?: boolean
  readonly capabilities?: readonly string[]
  readonly canWrite: boolean
}

export type TriggerDispatchAuthorization = Authorization

export type EventAdmission = {
  readonly event: Event
  /** What the Event did to each program Loop it matched. */
  readonly starts: readonly ProgramStart[]
}

export interface EventServiceValue {
  readonly ingest: (input: {
    readonly ingress: TriggerIngress
    readonly authorization: TriggerDispatchAuthorization
  }) => Effect.Effect<EventAdmission, Error>
}

export class EventService extends Context.Service<EventService, EventServiceValue>()('EventService') {}

function fail(code: string, message: string): Effect.Effect<never, ApplicationError> {
  return Effect.fail(new ApplicationError(code, message))
}

function assertAuthorization(authorization: Authorization, occurrence: Event) {
  if (!authorization.canWrite || authorization.workspaceId !== occurrence.workspaceId) {
    throw new ApplicationError('forbidden', 'Event scope is not authorized')
  }

  if (authorization.teamId !== undefined && authorization.teamId !== occurrence.teamId) {
    throw new ApplicationNotFoundError('Event not found')
  }
}

function assertActor(left: RunActorRef, right: RunActorRef) {
  if (left.actorType !== right.actorType || left.actorId !== right.actorId) {
    throw new ApplicationError('forbidden', 'Trigger actor attribution does not match the authenticated actor')
  }
}

export function occurrenceFromRow(row: typeof events.$inferSelect): Event {
  return {
    contractVersion: 'run.v1',
    id: row.id,
    workspaceId: row.workspaceId,
    ...(row.teamId === null ? undefined : { teamId: row.teamId }),
    sourceKind: row.sourceKind,
    eventType: row.eventType,
    source: row.sourceJson,
    auth: row.authJson,
    ...(row.subjectJson === null ? undefined : { subject: row.subjectJson }),
    correlation: row.correlationJson,
    occurredAt: row.occurredAt.toISOString(),
    receivedAt: row.receivedAt.toISOString(),
    ordering: row.orderingJson,
    payload: {
      schema: row.payloadSchemaJson,
      data: row.payloadJson,
      digest: row.payloadDigest
    },
    deduplication: {
      scope: row.dedupeScope,
      keyDigest: row.dedupeKeyDigest,
      basis: row.dedupeBasis
    },
    createdAt: row.createdAt.toISOString()
  }
}

export function validateTriggerIngress(input: { ingress: TriggerIngress; authorization: Authorization }): Event {
  validateAndAuthorize(input)

  return input.ingress.event
}

function validateAndAuthorize(input: { ingress: TriggerIngress; authorization: Authorization }) {
  const occurrence = input.ingress.event

  if (!validateOccurrence(occurrence)) throw new ApplicationError('trigger_invalid', 'Invalid Event')
  assertAuthorization(input.authorization, occurrence)

  if (occurrence.source.kind !== occurrence.sourceKind) {
    throw new ApplicationError('trigger_invalid', 'Trigger source kind does not match its normalized source')
  }

  if (
    deliveryEvents.includes(occurrence.eventType) &&
    (occurrence.source.kind !== 'domain' ||
      occurrence.source.producer.kind !== 'change_request' ||
      occurrence.subject?.kind !== 'change_request' ||
      occurrence.subject.id !== occurrence.source.producer.id)
  ) {
    throw new ApplicationError(
      'trigger_unauthorized',
      `Only Kitman records ${occurrence.eventType}, from what the forge told it`
    )
  }

  if (
    occurrence.eventType === measureMovedEvent &&
    (occurrence.source.kind !== 'domain' ||
      occurrence.source.producer.kind !== 'task_management' ||
      occurrence.subject?.kind !== 'vision')
  ) {
    throw new ApplicationError(
      'trigger_unauthorized',
      `Only Kitman records ${measureMovedEvent}, from a recorded value`
    )
  }

  if (
    (occurrence.eventType === missionCompletedEvent ||
      occurrence.deduplication.scope.startsWith(missionCompletedScope) ||
      occurrence.id.startsWith(missionCompletedIdPrefix)) &&
    (occurrence.source.kind !== 'domain' ||
      occurrence.source.producer.kind !== 'task_management' ||
      occurrence.eventType !== missionCompletedEvent ||
      occurrence.subject?.kind !== 'mission')
  ) {
    throw new ApplicationError(
      'trigger_unauthorized',
      `Only Kitman records ${missionCompletedEvent}, as a Mission completes`
    )
  }

  if (
    (occurrence.eventType === missionGateReadyEvent ||
      occurrence.deduplication.scope.startsWith(missionGateReadyScope) ||
      occurrence.id.startsWith(missionGateReadyIdPrefix)) &&
    (occurrence.source.kind !== 'domain' ||
      occurrence.source.producer.kind !== 'task_management' ||
      occurrence.eventType !== missionGateReadyEvent ||
      occurrence.subject?.kind !== 'mission')
  ) {
    throw new ApplicationError(
      'trigger_unauthorized',
      `Only Kitman records ${missionGateReadyEvent}, as a Mission's gate Task becomes ready`
    )
  }

  for (const [eventType, recorded] of kitmanRecordedPmEvents)
    if (
      (occurrence.eventType === eventType ||
        occurrence.deduplication.scope.startsWith(recorded.scope) ||
        occurrence.id.startsWith(recorded.idPrefix)) &&
      (occurrence.source.kind !== 'domain' ||
        occurrence.source.producer.kind !== recorded.producer ||
        occurrence.eventType !== eventType)
    ) {
      throw new ApplicationError('trigger_unauthorized', `Only Kitman records ${eventType}`)
    }

  const runEventType = [
    runFailedEvent,
    runPartialEvent,
    runQuestionAskedEvent,
    runIdleEvent,
    runSettledEvent,
    questionSettledEvent,
    questionRepliedEvent,
    proposalRepliedEvent
  ].find(
    type =>
      occurrence.eventType === type ||
      occurrence.deduplication.scope.startsWith(`${type}:`) ||
      occurrence.id.startsWith(`${type}:`)
  )

  if (
    runEventType !== undefined &&
    (occurrence.source.kind !== 'domain' ||
      occurrence.source.producer.kind !== 'run' ||
      occurrence.eventType !== runEventType ||
      occurrence.subject?.kind !== 'run' ||
      occurrence.subject.id !== occurrence.source.producer.id)
  ) {
    throw new ApplicationError('trigger_unauthorized', `Only Kitman records ${runEventType}, from its Runs`)
  }

  assertBoundedRunData(occurrence.payload.data)

  if (canonicalSha256(occurrence.payload.data) !== occurrence.payload.digest) {
    throw new ApplicationError('trigger_invalid', 'Trigger payload digest does not match payload data')
  }

  switch (occurrence.source.kind) {
    case 'manual':
      if (occurrence.auth.mode !== 'actor' || input.authorization.actor === undefined) {
        throw new ApplicationError('trigger_unauthorized', 'Manual trigger requires an authenticated actor')
      }

      assertActor(occurrence.source.actor, input.authorization.actor)
      assertActor(occurrence.auth.actor, input.authorization.actor)

      if (
        input.ingress.idempotencyKey !== undefined &&
        input.ingress.idempotencyKey !== occurrence.source.requestIdempotencyKey
      ) {
        throw new ApplicationError('idempotency_conflict', 'Manual trigger idempotency key does not match occurrence')
      }

      break
    case 'domain':
      if (
        input.authorization.trustedSource !== true ||
        occurrence.auth.mode !== 'transactional_outbox' ||
        occurrence.auth.transactionId !== occurrence.source.transactionId ||
        occurrence.auth.producer.kind !== occurrence.source.producer.kind ||
        occurrence.auth.producer.id !== occurrence.source.producer.id
      ) {
        throw new ApplicationError('trigger_unauthorized', 'Domain trigger requires transactional outbox evidence')
      }

      break
    case 'webhook':
      if (
        input.authorization.trustedSource !== true ||
        occurrence.auth.mode !== 'verified_signature' ||
        !occurrence.source.signature.verified ||
        occurrence.source.signature.bodyDigest !== occurrence.source.bodyDigest ||
        occurrence.auth.signature.bodyDigest !== occurrence.source.bodyDigest ||
        occurrence.auth.signature.scheme !== occurrence.source.signature.scheme ||
        occurrence.auth.signature.keyRef !== occurrence.source.signature.keyRef
      ) {
        throw new ApplicationError('trigger_unauthorized', 'Webhook trigger requires verified signature evidence')
      }

      break
    case 'schedule':
      if (
        input.authorization.trustedSource !== true ||
        occurrence.auth.mode !== 'scheduler' ||
        occurrence.auth.scheduleId !== occurrence.source.scheduleId ||
        occurrence.auth.scheduleVersion !== occurrence.source.scheduleVersion ||
        occurrence.deduplication.basis !== 'schedule_fire' ||
        occurrence.deduplication.keyDigest !== occurrence.source.fireIndex
      ) {
        throw new ApplicationError(
          'trigger_unauthorized',
          'Schedule trigger identity does not match scheduler evidence'
        )
      }

      if (occurrence.subject?.kind !== 'loop') {
        throw new ApplicationError('trigger_invalid', 'Schedule trigger requires a target Loop subject')
      }

      break
    case 'message':
      if (
        input.authorization.trustedSource !== true ||
        occurrence.auth.mode !== 'canonical_run_transition' ||
        occurrence.auth.eventId !== occurrence.source.messageId ||
        occurrence.auth.subject.id !== occurrence.source.messageId ||
        occurrence.correlation.messageId !== occurrence.source.messageId
      ) {
        throw new ApplicationError('trigger_unauthorized', 'Message trigger is not derived from its canonical message')
      }

      break
    case 'result':
      if (
        input.authorization.trustedSource !== true ||
        occurrence.auth.mode !== 'canonical_run_transition' ||
        occurrence.auth.eventId !== occurrence.source.resultId ||
        occurrence.auth.subject.id !== occurrence.source.resultId ||
        occurrence.correlation.resultId !== occurrence.source.resultId
      ) {
        throw new ApplicationError('trigger_unauthorized', 'Result trigger is not derived from its canonical result')
      }

      break
    case 'parent':
      if (
        input.authorization.trustedSource !== true ||
        occurrence.auth.mode !== 'canonical_run_transition' ||
        occurrence.auth.eventId !== occurrence.source.runLinkId ||
        occurrence.auth.subject.id !== occurrence.source.runLinkId ||
        occurrence.correlation.runLinkId !== occurrence.source.runLinkId ||
        occurrence.correlation.parentRunId !== occurrence.source.parentRunId ||
        occurrence.correlation.childRunId !== occurrence.source.childRunId
      ) {
        throw new ApplicationError('trigger_unauthorized', 'Parent trigger is not derived from its canonical RunLink')
      }

      break
    case 'child':
      if (
        input.authorization.trustedSource !== true ||
        occurrence.auth.mode !== 'canonical_run_transition' ||
        occurrence.auth.eventId !== occurrence.source.requestId ||
        occurrence.auth.subject.kind !== 'run' ||
        occurrence.auth.subject.id !== occurrence.source.parentRunId ||
        occurrence.correlation.parentRunId !== occurrence.source.parentRunId ||
        occurrence.correlation.rootRunId !== occurrence.source.rootRunId ||
        occurrence.correlation.parentStepKey !== occurrence.source.parentStepKey ||
        occurrence.correlation.parentAttempt !== occurrence.source.parentAttempt ||
        occurrence.subject?.kind !== 'loop'
      ) {
        throw new ApplicationError('trigger_unauthorized', 'Child trigger is not derived from its parent Run')
      }

      break
  }
}

/** The Workspace's next Event sequence; its counter stays locked until the transaction ends, so sequences commit in order. */
const nextSequenceIn = (tx: Transaction, workspaceId: string) =>
  Effect.map(
    tx
      .insert(eventSequences)
      .values({ workspaceId, last: 1 })
      .onConflictDoUpdate({ target: eventSequences.workspaceId, set: { last: sql`${eventSequences.last} + 1` } })
      .returning({ last: eventSequences.last }),
    ([row]) => row?.last ?? 1
  )

/**
 * Stores an Event once per deduplication key in the caller's transaction, giving back the one stored and whether this
 * call stored it.
 */
export const storeEventOnceIn = (tx: Transaction, occurrence: Event) =>
  Effect.gen(function* () {
    // Before the sequence, as every transaction that also delivers or waits on Events takes them.
    yield* lockEventWaits(tx, occurrence.workspaceId)
    const sequence = yield* nextSequenceIn(tx, occurrence.workspaceId)

    const [inserted] = yield* tx
      .insert(events)
      .values({
        id: occurrence.id,
        workspaceId: occurrence.workspaceId,
        teamId: occurrence.teamId ?? null,
        sourceKind: occurrence.sourceKind,
        eventType: occurrence.eventType,
        sourceJson: occurrence.source,
        authJson: occurrence.auth,
        subjectJson: occurrence.subject,
        correlationJson: occurrence.correlation,
        occurredAt: toDate(occurrence.occurredAt),
        receivedAt: toDate(occurrence.receivedAt),
        orderingJson: occurrence.ordering,
        payloadSchemaJson: occurrence.payload.schema,
        payloadJson: occurrence.payload.data,
        payloadDigest: occurrence.payload.digest,
        dedupeScope: occurrence.deduplication.scope,
        dedupeKeyDigest: occurrence.deduplication.keyDigest,
        dedupeBasis: occurrence.deduplication.basis,
        createdAt: toDate(occurrence.createdAt),
        sequence
      })
      .onConflictDoNothing({
        target: [events.workspaceId, events.dedupeScope, events.dedupeKeyDigest]
      })
      .returning()

    if (inserted !== undefined) {
      yield* recordDispatchIn(tx, inserted.id)

      return { stored: occurrenceFromRow(inserted), inserted: true }
    }

    const [existing] = yield* tx
      .select()
      .from(events)
      .where(
        and(
          eq(events.workspaceId, occurrence.workspaceId),
          eq(events.dedupeScope, occurrence.deduplication.scope),
          eq(events.dedupeKeyDigest, occurrence.deduplication.keyDigest)
        )
      )
      .limit(1)

    if (existing === undefined) return yield* fail('durability_unavailable', 'Event was not stored')

    if (existing.payloadDigest !== occurrence.payload.digest)
      return yield* fail('idempotency_conflict', 'Trigger deduplication key was reused with a different payload digest')

    return { stored: occurrenceFromRow(existing), inserted: false }
  })

/** Stores an Event once per deduplication key in the caller's transaction, giving back the one stored. */
export const storeEventIn = (tx: Transaction, occurrence: Event) =>
  Effect.map(storeEventOnceIn(tx, occurrence), ({ stored }) => stored)

/** Events that only the deleted step-graph engine produced. */
const engineOnlySources = new Set(['message', 'result', 'parent', 'child'])

/**
 * Stores an Event once per deduplication key, then starts or resumes the program Loops it matches, and those the
 * `deploy.finished` of the Deploy a `deploy` Event records and the `change_request.ready` it implies match.
 */
export const EventServiceLive = Layer.effect(
  EventService,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const programs = yield* ProgramEvents

    const noticed = Effect.provideService(Notifications, yield* Notifications)

    const store = (occurrence: Event) =>
      db.transaction(tx =>
        Effect.tap(storeEventIn(tx, occurrence), stored => settleEnqueuedGrantActOfEventIn(tx, stored))
      )

    const recordDeploy = (event: Event) =>
      db
        .transaction(tx =>
          Effect.gen(function* () {
            const deployed = yield* recordDeployOfEventIn(tx, event)

            return deployed?.finished === undefined ? [] : yield* intakeIn(tx, deployed.finished)
          })
        )
        .pipe(noticed)

    return EventService.of({
      ingest: input =>
        Effect.gen(function* () {
          yield* Effect.try({
            try: () => validateAndAuthorize(input),
            catch: toApplicationError('TRIGGER_INGRESS_INVALID')
          })

          if (engineOnlySources.has(input.ingress.event.sourceKind))
            return yield* fail(
              'trigger_invalid',
              `Events from a ${input.ingress.event.sourceKind} source are not accepted`
            )

          const event = yield* store(input.ingress.event)
          // Recorded first, so a Loop the `deploy` Event wakes reads what its target runs now.
          const finished = yield* recordDeploy(event)
          const starts = yield* programs.intake(event)
          const ready = yield* db.transaction(tx => changeRequestReadyIn(tx, event))

          if (ready === undefined) return { event, starts: [...starts, ...finished] }

          return { event, starts: [...starts, ...finished, ...(yield* programs.intake(yield* store(ready)))] }
        })
    })
  })
)
