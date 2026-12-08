import { canonicalSha256, measureMovedEvent, type Event } from '@kitman/core'
import { Notifications, VisionEventAdmission, type MeasureMoved } from '@kitman/tasks/application'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb } from './db'
import { storeEventIn } from './event.service'
import { intakeIn } from './program-events'

/** The `vision.measure_moved` Event of one recorded value; the value's id keeps it to one. */
export const measureMovedOf = (moved: MeasureMoved): Event => {
  const id = `measure-moved:${moved.valueId}`
  const producer = { kind: 'task_management', id: moved.workspaceId }
  const time = moved.recordedAt.toISOString()

  const data = {
    visionId: moved.visionId,
    measureId: moved.measureId,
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
    correlation: {},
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

    return {
      measureMoved: moved =>
        Effect.flatMap(storeEventIn(db, measureMovedOf(moved)), event => intakeIn(db, event)).pipe(
          Effect.asVoid,
          Effect.provideService(Notifications, notifications),
          Effect.orDie
        )
    }
  })
)
