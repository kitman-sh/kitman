import { canonicalSha256, type Event } from '@kitman/core'
import { changeRequests, changeRequestTasks, releaseCommits, type releases } from '@kitman/db'
import {
  MissionEvents,
  Notifications,
  type MissionCompleted,
  type MissionCompletion,
  type MissionGateReady
} from '@kitman/tasks/application'
import { gatherBeforeCommit, type Gathering } from '@kitman/db/pg'
import { makeMissionCompletion } from '@kitman/tasks/infrastructure'
import { and, eq, exists, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb } from './db'
import { storeEventIn } from './event.service'
import { inTasksDb } from './gate-standing'
import { intakeIn } from './program-events'
import {
  missionCompletedEvent,
  missionCompletedIdPrefix,
  missionCompletedScope,
  missionGateReadyEvent,
  missionGateReadyIdPrefix,
  missionGateReadyScope
} from './mission-event-names'
import type { Transaction } from './program-journal'

export { missionCompletedEvent, missionGateReadyEvent } from './mission-event-names'

type MissionEventOf = {
  readonly eventType: string
  readonly workspaceId: string
  readonly missionId: string
  readonly at: Date
  /** Unique per occurrence within the Mission. */
  readonly occurrence: string
  readonly scope: string
  readonly id: string
  readonly version: number
  readonly data: { readonly [key: string]: string }
}

const completedEvent = (completed: MissionCompleted): Event =>
  missionEvent({
    eventType: missionCompletedEvent,
    workspaceId: completed.workspaceId,
    missionId: completed.missionId,
    at: completed.at,
    occurrence: String(completed.revision),
    scope: `${missionCompletedScope}${completed.missionId}`,
    id: `${missionCompletedIdPrefix}${completed.missionId}:${completed.revision}`,
    version: completed.revision,
    data: {
      missionId: completed.missionId,
      ...(completed.visionId === undefined ? undefined : { visionId: completed.visionId }),
      ...(completed.by.kind === 'auto' ? { by: 'auto' } : { by: 'person', personId: completed.by.userId })
    }
  })

const gateReadyEvent = (ready: MissionGateReady): Event => {
  const occurrence = `${ready.gateTaskId}:${ready.at.getTime()}`

  return missionEvent({
    eventType: missionGateReadyEvent,
    workspaceId: ready.workspaceId,
    missionId: ready.missionId,
    at: ready.at,
    occurrence,
    scope: `${missionGateReadyScope}${ready.missionId}`,
    id: `${missionGateReadyIdPrefix}${ready.missionId}:${occurrence}`,
    version: ready.at.getTime(),
    data: { missionId: ready.missionId, gateTaskId: ready.gateTaskId }
  })
}

const missionEvent = (of: MissionEventOf): Event => {
  const time = of.at.toISOString()
  const { scope, id, data } = of
  const producer = { kind: 'task_management', id: of.workspaceId }

  return {
    contractVersion: 'run.v1',
    id,
    workspaceId: of.workspaceId,
    sourceKind: 'domain',
    eventType: of.eventType,
    source: {
      kind: 'domain',
      producer,
      transactionId: id,
      eventId: id,
      aggregate: { kind: 'mission', id: of.missionId },
      aggregateVersion: of.version
    },
    auth: { mode: 'transactional_outbox', producer, transactionId: id },
    subject: { kind: 'mission', id: of.missionId },
    correlation: {},
    occurredAt: time,
    receivedAt: time,
    ordering: { key: `mission:${of.missionId}`, guarantee: 'transaction', gapPolicy: 'process_arrival' },
    payload: {
      schema: {
        kind: 'typebox_ref',
        name: of.eventType,
        version: '1',
        sha256: canonicalSha256({ eventType: of.eventType, version: '1' })
      },
      data,
      digest: canonicalSha256(data)
    },
    deduplication: { scope, keyDigest: canonicalSha256(of.occurrence), basis: 'transaction_event' },
    createdAt: time
  }
}

const recorderOn = (tx: Transaction, notifications: typeof Notifications.Service) => {
  const record = (occurrence: Event) =>
    Effect.flatMap(storeEventIn(tx, occurrence), event => intakeIn(tx, event)).pipe(
      Effect.asVoid,
      Effect.provideService(Notifications, notifications),
      Effect.orDie
    )

  return {
    completed: (completed: MissionCompleted) => record(completedEvent(completed)),
    gateReady: (ready: MissionGateReady) =>
      Effect.gen(function* () {
        yield* record(gateReadyEvent(ready))

        if (ready.addressee === undefined) return

        yield* notifications.notify({
          workspaceId: ready.workspaceId,
          kind: 'gate_ready',
          owner: ready.addressee,
          subject: { kind: 'mission', id: ready.missionId },
          cause: `gate_ready:${ready.gateTaskId}:${ready.at.getTime()}`,
          payload: { projectId: ready.missionId, projectName: ready.missionName }
        })
      })
  }
}

export const MissionEventsLive = Layer.effect(
  MissionEvents,
  Effect.gen(function* () {
    return recorderOn(yield* KitmanDb, yield* Notifications)
  })
)

/** Mission completion in the caller's transaction, recording its Events there. */
const completionIn = <A>(tx: Transaction, use: (completion: MissionCompletion['Service']) => Effect.Effect<A>) =>
  Effect.gen(function* () {
    const events = recorderOn(tx, yield* Notifications)

    return yield* Effect.flatMap(makeMissionCompletion, use).pipe(
      inTasksDb(tx),
      Effect.provideService(MissionEvents, events)
    )
  })

type ChangeRequestSettlement = {
  readonly tx: Transaction
  readonly notifications: typeof Notifications.Service
  readonly workspaceId: string
  readonly changeRequestIds: readonly string[]
}

const settleChangeRequestsNow = (settlement: ChangeRequestSettlement) =>
  completionIn(settlement.tx, completion =>
    Effect.gen(function* () {
      // Read under the lock, after any change that committed first.
      yield* completion.lock(settlement.workspaceId)

      const linked = yield* settlement.tx
        .selectDistinct({ taskId: changeRequestTasks.taskId })
        .from(changeRequestTasks)
        .where(inArray(changeRequestTasks.changeRequestId, [...settlement.changeRequestIds]))
        .pipe(Effect.orDie)

      yield* completion.settleTasks(linked.map(row => row.taskId))
    })
  ).pipe(Effect.provideService(Notifications, settlement.notifications))

const changeRequestSettlements: Gathering<ChangeRequestSettlement> = {
  run: settlements =>
    Effect.forEach(
      [...settlements].sort((a, b) => a.workspaceId.localeCompare(b.workspaceId)),
      settleChangeRequestsNow,
      { discard: true }
    )
}

/**
 * Settles, just before commit, the Missions of the Tasks whose delivery a change to these ChangeRequests or their links
 * can change, so the completion lock comes after every Task row the transaction writes.
 */
export const settleChangeRequestsIn = (tx: Transaction, workspaceId: string, changeRequestIds: readonly string[]) =>
  changeRequestIds.length === 0
    ? Effect.void
    : Effect.flatMap(Notifications, notifications =>
        gatherBeforeCommit(changeRequestSettlements, { tx, notifications, workspaceId, changeRequestIds })
      )

/** Settles the Missions of the Tasks whose merged changes a full Release whose contents Kitman read holds. */
export const settleReleaseIn = (tx: Transaction, release: typeof releases.$inferSelect) =>
  release.prerelease || release.state !== 'read'
    ? Effect.void
    : completionIn(tx, completion =>
        Effect.gen(function* () {
          yield* completion.lock(release.workspaceId)

          const shipped = yield* tx
            .selectDistinct({ taskId: changeRequestTasks.taskId })
            .from(changeRequests)
            .innerJoin(changeRequestTasks, eq(changeRequestTasks.changeRequestId, changeRequests.id))
            .where(
              and(
                eq(changeRequests.workspaceId, release.workspaceId),
                eq(changeRequests.repoBindingId, release.repoBindingId),
                eq(changeRequests.status, 'merged'),
                exists(
                  tx
                    .select({ revision: releaseCommits.revision })
                    .from(releaseCommits)
                    .where(
                      and(
                        eq(releaseCommits.releaseId, release.id),
                        eq(releaseCommits.revision, changeRequests.mergeRevision)
                      )
                    )
                )
              )
            )
            .pipe(Effect.orDie)

          yield* completion.settleTasks(shipped.map(row => row.taskId))
        })
      )

export const settleTasksIn = (tx: Transaction, taskIds: readonly string[]) =>
  completionIn(tx, completion => completion.settleTasks(taskIds))
