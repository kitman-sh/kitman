import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { events, feedbackBlockers, kitmanFeedback, members, organizations, tasks, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { MissionCommands, TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { feedbackFixedEvent, reconcileFeedbackFixes } from './feedback-fixes'
import { MissionEventsLive } from './mission-events'
import { TaskEventAdmissionLive } from './task-events'
import { VisionEventAdmissionLive } from './vision-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `feedback-fixes-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const notifications = NotificationsPgLive.pipe(Layer.provide(client))

const recorders = Layer.mergeAll(TaskEventAdmissionLive, MissionEventsLive, VisionEventAdmissionLive).pipe(
  Layer.provide(Layer.merge(database, notifications))
)

const runtime = ManagedRuntime.make(
  Layer.mergeAll(database, notifications, TasksLive.pipe(Layer.provide(recorders))).pipe(Layer.provideMerge(client))
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

/** A Workspace with Ada in it, her first Team and `missions` Missions, each with one Task blocked on one Feedback. */
const blockedWorkspace = (name: string, missions: number) =>
  run(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const workspaceId = `${id}-${name}`
      const ada = UserId.make(`${workspaceId}-ada`)
      const now = toDate(wallClockMillis())

      yield* db.insert(organizations).values({ id: workspaceId, name, slug: workspaceId, createdAt: now })
      yield* db.insert(users).values({ id: ada, name: ada, email: `${ada}@example.com` })
      yield* db
        .insert(members)
        .values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, createdAt: now })

      const actor: Actor = { type: 'human', id: ada }
      const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor })
      const feedbackId = createId()

      yield* db.insert(kitmanFeedback).values({
        id: feedbackId,
        submissionId: `submission-${feedbackId}`,
        kind: 'bug',
        payload: {},
        senderWorkspaceId: workspaceId,
        senderType: 'agent',
        senderId: 'pm',
        status: 'received'
      })

      const blockers: { readonly missionId: string; readonly taskId: string }[] = []

      for (let index = 0; index < missions; index++) {
        const mission = yield* (yield* MissionCommands).create({ workspaceId, name: `Mission ${index}`, actor })

        const task = yield* (yield* TaskCommands).create({
          workspaceId,
          teamId: team.id,
          title: `Waits on the fix ${index}`,
          projectId: mission.id,
          origin: { kind: 'manual' },
          actor
        })

        yield* db.insert(feedbackBlockers).values({
          id: createId(),
          workspaceId,
          feedbackId,
          missionId: mission.id,
          blockerTaskId: task.id,
          linkedBy: ada
        })
        blockers.push({ missionId: mission.id, taskId: task.id })
      }

      return { workspaceId, feedbackId, blockers }
    })
  )

const resolve = (feedbackId: string, fixReleaseTag: string) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      db
        .update(kitmanFeedback)
        .set({ resolution: 'Fixed in the Runner', fixReleaseTag })
        .where(eq(kitmanFeedback.id, feedbackId))
    )
  )

const reconcile = (version: string) => run(reconcileFeedbackFixes(version))

const fixedEvents = (workspaceId: string) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      db
        .select({ subject: events.subjectJson, data: events.payloadJson })
        .from(events)
        .where(and(eq(events.workspaceId, workspaceId), eq(events.eventType, feedbackFixedEvent)))
    )
  )

const categoriesOf = (taskIds: readonly string[]) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      db
        .select({ category: tasks.stateCategory })
        .from(tasks)
        .where(inArray(tasks.id, [...taskIds]))
    )
  ).pipe(Effect.map(rows => rows.map(row => row.category)))

contract('feedback.fixed, recorded once the running control plane contains the fix', () => {
  afterAll(() => runtime.dispose())

  it.live(
    'records nothing while the fix tag is newer than the running version, then one per blocker after a start with the fixed version, completing each blocker Task',
    () =>
      Effect.gen(function* () {
        const { workspaceId, feedbackId, blockers } = yield* blockedWorkspace('Upgrade', 2)

        yield* resolve(feedbackId, '0.12.4')

        expect(yield* reconcile('0.12.3')).toBe(0)
        expect(yield* fixedEvents(workspaceId)).toEqual([])
        expect(yield* categoriesOf(blockers.map(blocker => blocker.taskId))).not.toContain('completed')

        // As the control plane starts on the fixed version.
        expect(yield* reconcile('0.12.4')).toBe(2)

        const recorded = yield* fixedEvents(workspaceId)

        expect(recorded).toHaveLength(2)

        for (const blocker of blockers)
          expect(recorded).toContainEqual({
            subject: { kind: 'mission', id: blocker.missionId },
            data: {
              missionId: blocker.missionId,
              feedbackId,
              blockerTaskId: blocker.taskId,
              fixReleaseTag: '0.12.4'
            }
          })

        expect(yield* categoriesOf(blockers.map(blocker => blocker.taskId))).toEqual(['completed', 'completed'])
      })
  )

  it.live('records one Event per Mission and blocker of two Missions blocked on one Feedback, and none again', () =>
    Effect.gen(function* () {
      const { workspaceId, feedbackId, blockers } = yield* blockedWorkspace('Two Missions', 2)

      yield* resolve(feedbackId, '0.12.4')

      expect(yield* reconcile('0.13.0')).toBe(2)

      const recorded = yield* fixedEvents(workspaceId)

      expect(recorded.map(event => event.subject)).toEqual(
        expect.arrayContaining(blockers.map(blocker => ({ kind: 'mission', id: blocker.missionId })))
      )
      expect(new Set(blockers.map(blocker => blocker.missionId)).size).toBe(2)

      expect(yield* reconcile('0.13.0')).toBe(0)
      expect(yield* fixedEvents(workspaceId)).toHaveLength(2)
    })
  )
})
