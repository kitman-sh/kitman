import { missions, releases, tasks, visions } from '@kitman/db'
import { and, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import {
  MissionCompletion,
  MissionEvents,
  type MissionCompletedBy,
  type MissionStanding,
  type MissionTaskChange
} from '../application'
import {
  gateReady,
  isClosedCategory,
  lastClosing,
  missionDone,
  missionEndedReason,
  MissionId,
  missionWork,
  TaskId,
  UserId,
  VisionId,
  workEntered
} from '../domain'
import { currentDate } from '../application/clock'
import { TasksDb } from './db'
import { makeDeliveryGrants } from './delivery-grants'
import { makeMissionTasks } from './mission-tasks'
import { announceSettings } from './task-live'

/** Mission completion over the database in context; its Events go where `MissionEvents` says. */
export const makeMissionCompletion = Effect.gen(function* () {
  const db = yield* TasksDb
  const missionTasks = yield* makeMissionTasks
  const events = yield* MissionEvents
  const deliveryGrants = yield* makeDeliveryGrants

  // Event waits first: a Task change holds them before it settles, and recording mission.completed takes them.
  const lock = (workspaceId: string) =>
    Effect.orDie(
      Effect.forEach(
        [`event_waits:${workspaceId}`, `mission_completion:${workspaceId}`],
        key => db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`),
        { discard: true }
      )
    )

  const announce = (workspaceId: string) =>
    announceSettings(db, {
      workspaceId,
      resource: 'projects',
      keys: [`workspace:${workspaceId}:projects`, `workspace:${workspaceId}`]
    })

  const tasksIn = (missionId: MissionId) => missionTasks([missionId])

  /** When the last of these closed Tasks closed, a completed one no sooner than the Releases of its changes. */
  const lastClosed = (closed: Effect.Success<ReturnType<typeof tasksIn>>) =>
    Effect.gen(function* () {
      const releaseIds = [...new Set(closed.flatMap(task => task.releaseIds))]

      const created =
        releaseIds.length === 0
          ? []
          : yield* db
              .select({ id: releases.id, at: releases.createdAt })
              .from(releases)
              .where(inArray(releases.id, releaseIds))

      return lastClosing([
        ...closed.map(task => ({
          stateCategory: task.stateCategory,
          categorySince: task.categorySince ?? undefined
        })),
        ...closed.flatMap(task =>
          created
            .filter(release => task.releaseIds.includes(release.id))
            .map(release => ({ stateCategory: task.stateCategory, releasedAt: release.at }))
        )
      ])
    })

  /** Records when the Mission's work became empty, open or done, unless it is as last recorded. */
  const recordWork = (missionId: MissionId, change: MissionTaskChange) =>
    Effect.gen(function* () {
      const [mission] = yield* db
        .select({ gateTaskId: missions.gateTaskId, kind: missions.workKind, since: missions.workSince })
        .from(missions)
        .where(eq(missions.id, missionId))

      if (mission === undefined) return

      const categories = yield* db
        .selectDistinct({ stateCategory: tasks.stateCategory })
        .from(tasks)
        .where(eq(tasks.missionId, missionId))

      // An open Task decides it, so most changes read no delivery.
      const open = categories.some(({ stateCategory }) => !isClosedCategory(stateCategory))
      const closed = open ? [] : yield* tasksIn(missionId)
      const gateTaskId = mission.gateTaskId === null ? undefined : TaskId.make(mission.gateTaskId)
      const kind = open ? 'open' : missionWork(gateTaskId, closed)

      if (kind === mission.kind) return

      const at = (kind === 'done' && change.delivered ? yield* lastClosed(closed) : change.at) ?? (yield* currentDate)

      const entered = workEntered(
        mission.kind === null ? undefined : { kind: mission.kind, since: mission.since ?? undefined },
        kind,
        at
      )

      yield* db
        .update(missions)
        .set({ workKind: entered.kind, workSince: entered.since ?? null, updatedAt: sql`${missions.updatedAt}` })
        .where(eq(missions.id, missionId))
    })

  const standing = (missionId: MissionId, gateTaskId?: TaskId) =>
    Effect.gen(function* () {
      const [mission] = yield* db
        .select({ gateTaskId: missions.gateTaskId })
        .from(missions)
        .where(eq(missions.id, missionId))

      const gateId = gateTaskId ?? mission?.gateTaskId

      if (mission === undefined || gateId == null) return { done: false, notClosed: [] } satisfies MissionStanding

      const { done, gate, notClosed } = missionDone(gateId, yield* tasksIn(missionId))

      return {
        done,
        ...(gate === undefined
          ? undefined
          : { gate: { taskId: TaskId.make(gate.id), state: gate.state ?? gate.stateCategory } }),
        notClosed: notClosed.map(task => TaskId.make(task.id))
      } satisfies MissionStanding
    }).pipe(Effect.orDie)

  const gateOf = (taskId: TaskId) =>
    Effect.gen(function* () {
      const [mission] = yield* db.select({ id: missions.id }).from(missions).where(eq(missions.gateTaskId, taskId))

      if (mission === undefined) return undefined

      const missionId = MissionId.make(mission.id)
      const { ready, notClosed } = gateReady(taskId, yield* tasksIn(missionId))

      return { missionId, ready, notReleased: notClosed.map(task => TaskId.make(task.id)) }
    }).pipe(Effect.orDie)

  /** Records the gate's readiness, telling its lead once per transition from not ready to ready. */
  const recordGate = (missionId: MissionId) =>
    Effect.gen(function* () {
      const [mission] = yield* db
        .select({
          workspaceId: missions.workspaceId,
          name: missions.name,
          status: missions.status,
          leadId: missions.leadId,
          visionOwnerId: visions.ownerId,
          visionId: missions.visionId,
          gateTaskId: missions.gateTaskId,
          gateReadyTaskId: missions.gateReadyTaskId
        })
        .from(missions)
        .leftJoin(visions, eq(visions.id, missions.visionId))
        .where(eq(missions.id, missionId))

      if (mission === undefined) return

      const ready =
        mission.gateTaskId !== null &&
        mission.status !== 'completed' &&
        mission.status !== 'canceled' &&
        gateReady(mission.gateTaskId, yield* tasksIn(missionId)).ready

      const recorded = ready ? mission.gateTaskId : null

      if (recorded === mission.gateReadyTaskId) return

      yield* db.update(missions).set({ gateReadyTaskId: recorded }).where(eq(missions.id, missionId))

      if (recorded === null) return

      const addressee = mission.leadId ?? mission.visionOwnerId

      yield* events.gateReady({
        workspaceId: mission.workspaceId,
        missionId,
        missionName: mission.name,
        gateTaskId: TaskId.make(recorded),
        ...(mission.visionId === null ? undefined : { visionId: VisionId.make(mission.visionId) }),
        ...(addressee === null ? undefined : { addressee: UserId.make(addressee) }),
        at: yield* currentDate
      })
    }).pipe(Effect.orDie)

  /** The conditional update; the Workspace it completed in, or none when it changed no row. */
  const transition = (missionId: MissionId, from: 'active' | 'open', by: MissionCompletedBy) =>
    Effect.gen(function* () {
      const at = yield* currentDate

      const [before] = yield* db
        .select({ status: missions.status })
        .from(missions)
        .where(eq(missions.id, missionId))
        .for('no key update')
        .limit(1)

      const [completed] = yield* db
        .update(missions)
        .set({ status: 'completed', statusSince: at, revision: sql`${missions.revision} + 1`, updatedAt: at })
        .where(
          and(
            eq(missions.id, missionId),
            from === 'active' ? eq(missions.status, 'active') : ne(missions.status, 'completed')
          )
        )
        .returning({ workspaceId: missions.workspaceId, visionId: missions.visionId, revision: missions.revision })

      if (completed === undefined) return undefined

      if (!(yield* deliveryGrants.hasPendingCompletingRelease(missionId)))
        yield* deliveryGrants.revokeDeliveryGrant(missionId, { reason: missionEndedReason, at })

      yield* events.completed({
        workspaceId: completed.workspaceId,
        missionId,
        ...(completed.visionId === null ? undefined : { visionId: VisionId.make(completed.visionId) }),
        by,
        revision: completed.revision,
        at
      })

      yield* events.statusChanged({
        workspaceId: completed.workspaceId,
        missionId,
        from: before?.status,
        to: 'completed',
        occurrence: String(completed.revision),
        at
      })

      return completed.workspaceId
    }).pipe(Effect.orDie)

  const complete = (missionId: MissionId, input: { from: 'active' | 'open'; by: MissionCompletedBy }) =>
    Effect.flatMap(transition(missionId, input.from, input.by), workspaceId =>
      workspaceId === undefined ? Effect.succeed(false) : Effect.as(announce(workspaceId), true)
    )

  /** Under each Workspace's lock: gates that left, then completions, then their announcements, which lock last. */
  const settleLocked = (missionIds: readonly string[], change: MissionTaskChange = {}) =>
    Effect.gen(function* () {
      const ids = [...new Set(missionIds)]

      if (ids.length === 0) return

      const workspaceIds = yield* db
        .selectDistinct({ workspaceId: missions.workspaceId })
        .from(missions)
        .where(inArray(missions.id, ids))
        .orderBy(missions.workspaceId)

      yield* Effect.forEach(workspaceIds, row => lock(row.workspaceId), { discard: true })

      const at = yield* currentDate

      const cleared = yield* db
        .update(missions)
        .set({ gateTaskId: null, revision: sql`${missions.revision} + 1`, updatedAt: at })
        .where(
          and(
            inArray(missions.id, ids),
            isNotNull(missions.gateTaskId),
            sql`NOT EXISTS (SELECT 1 FROM ${tasks} WHERE ${tasks.id} = ${missions.gateTaskId} AND ${tasks.missionId} = ${missions.id})`
          )
        )
        .returning({ workspaceId: missions.workspaceId })

      yield* Effect.forEach(ids.toSorted(), id => recordWork(MissionId.make(id), change), { discard: true })

      const gated = yield* db
        .select({ id: missions.id })
        .from(missions)
        .where(
          and(
            inArray(missions.id, ids),
            sql`(${missions.gateTaskId} IS NOT NULL OR ${missions.gateReadyTaskId} IS NOT NULL)`
          )
        )
        .orderBy(missions.id)

      yield* Effect.forEach(gated, ({ id }) => recordGate(MissionId.make(id)), { discard: true })

      const open = yield* db
        .select({ id: missions.id })
        .from(missions)
        .where(and(inArray(missions.id, ids), eq(missions.status, 'active'), isNotNull(missions.gateTaskId)))
        .orderBy(missions.id)
        .for('no key update')

      const completed: string[] = []

      for (const { id } of open) {
        const missionId = MissionId.make(id)

        if (!(yield* standing(missionId)).done) continue

        const workspaceId = yield* transition(missionId, 'active', { kind: 'auto' })

        if (workspaceId !== undefined) completed.push(workspaceId)
      }

      yield* Effect.forEach(new Set([...cleared.map(row => row.workspaceId), ...completed]), announce, {
        discard: true
      })
    }).pipe(Effect.orDie)

  const settleTasks = (taskIds: readonly string[], change?: MissionTaskChange) =>
    Effect.gen(function* () {
      if (taskIds.length === 0) return

      const ids = [...new Set(taskIds)]

      const workspaceIds = yield* db
        .selectDistinct({ workspaceId: tasks.workspaceId })
        .from(tasks)
        .where(inArray(tasks.id, ids))
        .orderBy(tasks.workspaceId)

      // Which Mission a Task is in is read under the lock, after any move that committed first.
      yield* Effect.forEach(workspaceIds, row => lock(row.workspaceId), { discard: true })

      const inMissions = yield* db
        .selectDistinct({ missionId: tasks.missionId })
        .from(tasks)
        .where(and(inArray(tasks.id, ids), isNotNull(tasks.missionId)))

      yield* settleLocked(
        inMissions.flatMap(row => (row.missionId === null ? [] : [row.missionId])),
        change
      )
    }).pipe(Effect.orDie)

  return MissionCompletion.of({ lock, standing, complete, gateOf, settle: settleLocked, settleTasks })
})

export const MissionCompletionLive = Layer.effect(
  MissionCompletion,
  Effect.gen(function* () {
    const events = yield* MissionEvents

    return yield* Effect.provideService(makeMissionCompletion, MissionEvents, events)
  })
)
