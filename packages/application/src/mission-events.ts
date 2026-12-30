import type { Event } from '@kitman/core'
import { changeRequests, changeRequestTasks, members, missions, releaseCommits, type releases } from '@kitman/db'
import { readableMission, readableVision } from '@kitman/db/team-reader'
import {
  MissionEvents,
  Notifications,
  type MissionCompleted,
  type MissionCompletion,
  type MissionFieldChanged,
  type MissionGateReady
} from '@kitman/tasks/application'
import { gatherBeforeCommit, type Gathering } from '@kitman/db/pg'
import { MissionId } from '@kitman/tasks/domain'
import { announceSettings, makeMissionCompletion, TasksDb } from '@kitman/tasks/infrastructure'
import { and, eq, exists, inArray, isNull, or } from 'drizzle-orm'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { syncBranchesAnewIn } from './branch-sync-records'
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
  missionGateReadyScope,
  pmEventKeys
} from './mission-event-names'
import type { Transaction } from './program-journal'
import { missionCorrelation, pmEvent } from './pm-event-envelope'
import { followPmSubjectIn } from './pm'

export const missionStatusChangedEvent = 'mission.status_changed'

export const missionLeadChangedEvent = 'mission.lead_changed'

export const missionTargetDateChangedEvent = 'mission.target_date_changed'

export const missionVisionChangedEvent = 'mission.vision_changed'

export { missionCompletedEvent, missionGateReadyEvent } from './mission-event-names'

type MissionEventOf = {
  readonly eventType: string
  readonly workspaceId: string
  readonly missionId: string
  readonly visionId?: string | undefined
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
    visionId: completed.visionId,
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
    visionId: ready.visionId,
    at: ready.at,
    occurrence,
    scope: `${missionGateReadyScope}${ready.missionId}`,
    id: `${missionGateReadyIdPrefix}${ready.missionId}:${occurrence}`,
    version: ready.at.getTime(),
    data: { missionId: ready.missionId, gateTaskId: ready.gateTaskId }
  })
}

const missionEvent = (of: MissionEventOf): Event =>
  pmEvent({
    eventType: of.eventType,
    workspaceId: of.workspaceId,
    producer: 'task_management',
    subject: { kind: 'mission', id: of.missionId },
    version: of.version,
    at: of.at,
    id: of.id,
    scope: of.scope,
    occurrence: of.occurrence,
    correlation: missionCorrelation(of.missionId, of.visionId),
    data: of.data
  })

/** The Vision a Mission serves now, if any. */
const visionOf = (tx: Transaction, missionId: string) =>
  Effect.map(
    tx.select({ visionId: missions.visionId }).from(missions).where(eq(missions.id, missionId)).limit(1),
    ([row]) => row?.visionId ?? undefined
  ).pipe(Effect.orDie)

const changedEvent = (eventType: string, changed: MissionFieldChanged, visionId: string | undefined): Event => {
  const { scope, id } = pmEventKeys(eventType, changed.missionId, changed.occurrence)

  return missionEvent({
    eventType,
    workspaceId: changed.workspaceId,
    missionId: changed.missionId,
    visionId,
    at: changed.at,
    occurrence: changed.occurrence,
    scope,
    id,
    version: changed.at.getTime(),
    data: {
      missionId: changed.missionId,
      ...(visionId === undefined ? undefined : { visionId }),
      ...(changed.from === undefined ? undefined : { from: changed.from }),
      ...(changed.to === undefined ? undefined : { to: changed.to })
    }
  })
}

/** `mission.vision_changed`, correlated to the Vision it left and the one it joined. */
const visionChangedEvent = (changed: MissionFieldChanged): Event => {
  const event = changedEvent(missionVisionChangedEvent, changed, undefined)
  const visions = [changed.from, changed.to].filter(visionId => visionId !== undefined)

  return {
    ...event,
    correlation: { missionId: changed.missionId, ...(visions.length === 0 ? undefined : { visionId: visions }) }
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
    statusChanged: (changed: MissionFieldChanged) =>
      Effect.flatMap(visionOf(tx, changed.missionId), visionId =>
        Effect.andThen(
          record(changedEvent(missionStatusChangedEvent, changed, visionId)),
          visionId === undefined
            ? followPmSubjectIn(tx, { kind: 'mission', id: changed.missionId }, changed).pipe(
                Effect.provideService(Notifications, notifications),
                Effect.orDie
              )
            : Effect.void
        ).pipe(
          Effect.andThen(
            changed.to === 'active'
              ? Effect.orDie(syncBranchesAnewIn(tx, { kind: 'mission', id: changed.missionId }))
              : Effect.void
          )
        )
      ),
    leadChanged: (changed: MissionFieldChanged) =>
      Effect.flatMap(visionOf(tx, changed.missionId), visionId =>
        record(changedEvent(missionLeadChangedEvent, changed, visionId))
      ),
    targetDateChanged: (changed: MissionFieldChanged) =>
      Effect.flatMap(visionOf(tx, changed.missionId), visionId =>
        record(changedEvent(missionTargetDateChangedEvent, changed, visionId))
      ),
    visionChanged: (changed: MissionFieldChanged) => record(visionChangedEvent(changed)),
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

      yield* completion.settleTasks(
        linked.map(row => row.taskId),
        { delivered: true }
      )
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

          yield* completion.settleTasks(
            shipped.map(row => row.taskId),
            { delivered: true }
          )
        })
      )

export const settleTasksIn = (tx: Transaction, taskIds: readonly string[]) =>
  completionIn(tx, completion => completion.settleTasks(taskIds))

export type PlannedMissionActivation =
  | { readonly _tag: 'Activated' }
  | { readonly _tag: 'Active' }
  | { readonly _tag: 'NotPlanned'; readonly status: string }
  | { readonly _tag: 'NoGate' }
  | { readonly _tag: 'NotVisible' }

/** Takes, in the caller's transaction, the lock every change that can complete one of the Workspace's Missions takes. */
export const lockMissionCompletionIn = (tx: Transaction, workspaceId: string) =>
  completionIn(tx, completion => completion.lock(workspaceId))

/**
 * Sets a planned Mission with a gate Task active in the caller's transaction for `person`, under the lock every change
 * that can complete a Mission takes, recording its `mission.status_changed` and settling it at once, as a Mission
 * entering active is. Unless `person` is in the Workspace and may see the Mission and its Vision, it is NotVisible.
 */
export const activatePlannedMissionIn = (
  tx: Transaction,
  workspaceId: string,
  missionId: string,
  person: string | undefined
) =>
  Effect.flatMap(Notifications, notifications =>
    completionIn(tx, completion =>
      Effect.gen(function* () {
        yield* completion.lock(workspaceId)

        const [mission] = yield* tx
          .select({ status: missions.status, revision: missions.revision, gateTaskId: missions.gateTaskId })
          .from(missions)
          .where(
            and(
              eq(missions.workspaceId, workspaceId),
              eq(missions.id, missionId),
              exists(
                tx
                  .select({ userId: members.userId })
                  .from(members)
                  .where(and(eq(members.organizationId, workspaceId), eq(members.userId, person ?? '')))
              ),
              readableMission(missions.id, { person }),
              or(isNull(missions.visionId), readableVision(missions.visionId, { person }))
            )
          )
          .for('no key update')
          .pipe(Effect.orDie)

        if (mission === undefined) return { _tag: 'NotVisible' as const }

        if (mission.status === 'active') return { _tag: 'Active' as const }

        if (mission.status !== 'planned') return { _tag: 'NotPlanned' as const, status: mission.status }

        if (mission.gateTaskId === null) return { _tag: 'NoGate' as const }

        const revision = mission.revision + 1
        const at = DateTime.toDate(yield* DateTime.now)

        yield* tx
          .update(missions)
          .set({ status: 'active', statusSince: at, revision, updatedAt: at })
          .where(eq(missions.id, missionId))
          .pipe(Effect.orDie)

        yield* recorderOn(tx, notifications).statusChanged({
          workspaceId,
          missionId: MissionId.make(missionId),
          occurrence: String(revision),
          at,
          from: 'planned',
          to: 'active'
        })

        yield* Effect.gen(function* () {
          yield* announceSettings(yield* TasksDb, {
            workspaceId,
            resource: 'projects',
            keys: [`workspace:${workspaceId}:projects`, `workspace:${workspaceId}`]
          })
        }).pipe(inTasksDb(tx), Effect.orDie)

        yield* completion.settle([MissionId.make(missionId)])

        return { _tag: 'Activated' as const }
      })
    )
  )
