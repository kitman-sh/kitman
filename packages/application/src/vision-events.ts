import { canonicalSha256, measureMovedEvent, type Event } from '@kitman/core'
import {
  Notifications,
  VisionEventAdmission,
  type MeasureMoved,
  type VisionFieldChanged
} from '@kitman/tasks/application'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { syncBranchesAnewIn } from './branch-sync-records'
import { KitmanDb } from './db'
import { storeEventIn } from './event.service'
import { intakeIn } from './program-events'
import type { Transaction } from './program-journal'
import { pmEventKeys } from './mission-event-names'
import { pmEvent } from './pm-event-envelope'
import { followPmSubjectIn } from './pm'

export const visionStatusChangedEvent = 'vision.status_changed'

export const visionOwnerChangedEvent = 'vision.owner_changed'

export const visionMissionAcceptedEvent = 'vision.mission_accepted'

/** A person accepted a mission Proposal for a Vision, and applying it created the Mission. */
export type MissionAccepted = {
  readonly workspaceId: string
  readonly visionId: string
  readonly missionId: string
  readonly proposalId: string
  readonly revision: number
  readonly teamId: string
  readonly at: Date
}

/** The `vision.mission_accepted` Event of one applied Proposal; the Proposal's id keeps it to one. */
export const missionAcceptedOf = (accepted: MissionAccepted): Event => {
  const { scope, id } = pmEventKeys(visionMissionAcceptedEvent, accepted.visionId, accepted.proposalId)

  return pmEvent({
    eventType: visionMissionAcceptedEvent,
    workspaceId: accepted.workspaceId,
    producer: 'task_management',
    subject: { kind: 'vision', id: accepted.visionId },
    version: accepted.at.getTime(),
    at: accepted.at,
    id,
    scope,
    occurrence: accepted.proposalId,
    correlation: { visionId: accepted.visionId, missionId: accepted.missionId },
    data: {
      visionId: accepted.visionId,
      missionId: accepted.missionId,
      proposalId: accepted.proposalId,
      revision: accepted.revision,
      teamId: accepted.teamId
    }
  })
}

/** Records `vision.mission_accepted` in the transaction that created the Mission. */
export const recordMissionAcceptedIn = (tx: Transaction, accepted: MissionAccepted) =>
  Effect.flatMap(storeEventIn(tx, missionAcceptedOf(accepted)), event => intakeIn(tx, event)).pipe(Effect.asVoid)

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
    statusChanged: changed =>
      Effect.andThen(
        record(visionChangedOf(visionStatusChangedEvent, changed)),
        followPmSubjectIn(tx, { kind: 'vision', id: changed.visionId }, changed).pipe(
          Effect.provideService(Notifications, notifications),
          Effect.andThen(
            changed.to === 'active' ? syncBranchesAnewIn(tx, { kind: 'vision', id: changed.visionId }) : Effect.void
          ),
          Effect.orDie
        )
      ),
    ownerChanged: changed => record(visionChangedOf(visionOwnerChangedEvent, changed))
  }
}
