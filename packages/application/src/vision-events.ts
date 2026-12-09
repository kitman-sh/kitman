import { canonicalSha256, measureMovedEvent, type Event } from '@kitman/core'
import {
  Notifications,
  VisionEventAdmission,
  type MeasureMoved,
  type VisionFieldChanged
} from '@kitman/tasks/application'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb } from './db'
import { storeEventIn } from './event.service'
import { intakeIn } from './program-events'
import type { Transaction } from './program-journal'
import { pmEventKeys } from './mission-event-names'
import { pmEvent } from './pm-event-envelope'

export const visionStatusChangedEvent = 'vision.status_changed'

export const visionOwnerChangedEvent = 'vision.owner_changed'

/** A change of one of the Vision's fields; it names the Vision only, as no Mission changed. */
const visionChangedOf = (eventType: string, changed: VisionFieldChanged): Event => {
  const { scope, id } = pmEventKeys(eventType, changed.visionId, changed.occurrence)

  return pmEvent({
    eventType,
    workspaceId: changed.workspaceId,
    producer: 'task_management',
    subject: { kind: 'vision', id: changed.visionId },
    version: changed.at.getTime(),
    at: changed.at,
    id,
    scope,
    occurrence: changed.occurrence,
    correlation: { visionId: changed.visionId },
    data: {
      visionId: changed.visionId,
      ...(changed.from === undefined ? undefined : { from: changed.from }),
      ...(changed.to === undefined ? undefined : { to: changed.to })
    }
  })
}

/** The `vision.measure_moved` Event of one recorded value; the value's id keeps it to one. */
export const measureMovedOf = (moved: MeasureMoved): Event => {
  const id = `measure-moved:${moved.valueId}`
  const producer = { kind: 'task_management', id: moved.workspaceId }
  const time = moved.recordedAt.toISOString()

  const data = {
    visionId: moved.visionId,
    measureId: moved.measureId,
    // A recorded value has no sources, so its Event outlives the values that a removed measure takes with it.
    ...(moved.computed ? { valueId: moved.valueId, previousValueId: moved.previousValueId } : undefined),
    previous: moved.previous,
    value: moved.value,
    target: moved.target,
    moved: moved.moved,
    onTarget: moved.onTarget
  }

  return {
    contractVersion: 'run.v1',
    id,
    workspaceId: moved.workspaceId,
    sourceKind: 'domain',
    eventType: measureMovedEvent,
    source: {
      kind: 'domain',
      producer,
      transactionId: id,
      eventId: id,
      aggregate: { kind: 'vision', id: moved.visionId },
      aggregateVersion: 1
    },
    auth: { mode: 'transactional_outbox', producer, transactionId: id },
    subject: { kind: 'vision', id: moved.visionId },
    correlation: { visionId: moved.visionId },
    occurredAt: time,
    receivedAt: time,
    ordering: { key: `vision:${moved.visionId}`, guarantee: 'transaction', gapPolicy: 'process_arrival' },
    payload: {
      schema: {
        kind: 'typebox_ref',
        name: measureMovedEvent,
        version: '1',
        sha256: canonicalSha256({ eventType: measureMovedEvent, version: '1' })
      },
      data,
      digest: canonicalSha256(data)
    },
    deduplication: { scope: 'vision_event', keyDigest: canonicalSha256(id), basis: 'transaction_event' },
    createdAt: time
  }
}

/** Records Vision Events as Kitman Events, taken in by program Loops in the transaction of the change. */
export const VisionEventAdmissionLive = Layer.effect(
  VisionEventAdmission,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const notifications = yield* Notifications

    return visionEventsOn(db, notifications)
  })
)

export const visionEventsOn = (
  tx: Transaction,
  notifications: typeof Notifications.Service
): typeof VisionEventAdmission.Service => {
  const record = (occurrence: Event) =>
    Effect.flatMap(storeEventIn(tx, occurrence), event => intakeIn(tx, event)).pipe(
      Effect.asVoid,
      Effect.provideService(Notifications, notifications),
      Effect.orDie
    )

  return {
    measureMoved: moved => record(measureMovedOf(moved)),
    statusChanged: changed => record(visionChangedOf(visionStatusChangedEvent, changed)),
    ownerChanged: changed => record(visionChangedOf(visionOwnerChangedEvent, changed))
  }
}
