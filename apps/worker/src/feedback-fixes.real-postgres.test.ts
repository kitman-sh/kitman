import { describe, expect, it } from '@effect/vitest'
import {
  FeedbackForwarderFromConfig,
  feedbackFixedEvent,
  KitmanDb,
  KitmanDbLive,
  MissionEventsLive,
  TaskEventAdmissionLive,
  VisionEventAdmissionLive
} from '@kitman/application'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { events, feedbackBlockers, kitmanFeedback, members, organizations, tasks, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { MissionCommands, TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as Schedule from 'effect/Schedule'
import type * as Schema from 'effect/Schema'
import { afterAll } from 'vitest'
import { reconcileFeedbackFixesOnStart, watchFeedbackReceipts } from './index'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `feedback-fixes-worker-${process.pid}-${wallClockMillis()}-${createId()}`

const runningVersion = '0.12.4'

/** A stub public intake: each receipt answers what `statuses` holds, waiting while it is what `after` names. */
type IntakeStub = {
  readonly statuses: Map<string, Schema.Json & { readonly statusVersion: string }>
  readonly reads: { readonly receiptId: string; readonly after: string | null }[]
}

const intake: IntakeStub = { statuses: new Map(), reads: [] }

const statusWaitMs = 2_000

/** Answers once the receipt's status differs from `after`, or the wait ends. */
const settledStatus = (receiptId: string, after: string | null, deadline: number): Promise<Response> => {
  const status = intake.statuses.get(receiptId)

  if (status?.statusVersion === after && wallClockMillis() < deadline)
    return Bun.sleep(20).then(() => settledStatus(receiptId, after, deadline))

  return Promise.resolve(status === undefined ? Response.json({}, { status: 404 }) : Response.json(status))
}

const answerStatus = (request: Request) => {
  const url = new URL(request.url)
  const receiptId = /^\/v1\/feedback\/intake\/([^/?]+)$/.exec(url.pathname)?.[1] ?? ''
  const after = url.searchParams.get('after')

  intake.reads.push({ receiptId, after })

  return settledStatus(receiptId, after, wallClockMillis() + statusWaitMs)
}

const server = Bun.serve({ development: false, port: 0, fetch: answerStatus })

const settings = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    KITMAN_FEEDBACK_INTAKE_URL: `http://127.0.0.1:${server.port}`,
    KITMAN_VERSION: runningVersion
  })
)

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused'), applicationName: id })

const database = KitmanDbLive.pipe(Layer.provide(client))

const notifications = NotificationsPgLive.pipe(Layer.provide(client))

const recorders = Layer.mergeAll(TaskEventAdmissionLive, MissionEventsLive, VisionEventAdmissionLive).pipe(
  Layer.provide(Layer.merge(database, notifications))
)

const runtime = ManagedRuntime.make(
  Layer.mergeAll(
    database,
    notifications,
    TasksLive.pipe(Layer.provide(recorders)),
    FeedbackForwarderFromConfig.pipe(Layer.provide([database, FetchHttpClient.layer]))
  ).pipe(Layer.provideMerge(Layer.merge(client, settings)))
)

afterAll(() => Promise.all([runtime.dispose(), server.stop(true)]))

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

/** A Workspace whose forwarded Feedback, with receipt `receiptId`, blocks one Task of one Mission. */
const blockedOnReceipt = (name: string, receiptId: string) =>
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
      const mission = yield* (yield* MissionCommands).create({ workspaceId, name: 'Blocked', actor })

      const task = yield* (yield* TaskCommands).create({
        workspaceId,
        teamId: team.id,
        title: 'Waits on the fix',
        projectId: mission.id,
        origin: { kind: 'manual' },
        actor
      })

      const feedbackId = createId()

      yield* db.insert(kitmanFeedback).values({
        id: feedbackId,
        submissionId: `submission-${feedbackId}`,
        kind: 'bug',
        payload: {},
        senderWorkspaceId: workspaceId,
        senderType: 'agent',
        senderId: 'pm',
        status: 'received',
        forwardState: 'forwarded',
        intakeReceiptId: receiptId,
        intakeStatusToken: `token-${receiptId}`
      })
      yield* db.insert(feedbackBlockers).values({
        id: createId(),
        workspaceId,
        feedbackId,
        missionId: mission.id,
        blockerTaskId: task.id,
        linkedBy: ada
      })

      return { workspaceId, feedbackId, missionId: mission.id, taskId: task.id }
    })
  )

const fixedEvents = (workspaceId: string) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      db
        .select({ data: events.payloadJson })
        .from(events)
        .where(and(eq(events.workspaceId, workspaceId), eq(events.eventType, feedbackFixedEvent)))
    )
  )

const categoryOf = (taskId: string) =>
  run(
    Effect.flatMap(KitmanDb, db => db.select({ category: tasks.stateCategory }).from(tasks).where(eq(tasks.id, taskId)))
  ).pipe(Effect.map(([row]) => row?.category))

/** Waits until feedback.fixed is recorded in the Workspace, as the watcher records it. */
const awaitFixed = (workspaceId: string) =>
  fixedEvents(workspaceId).pipe(
    Effect.repeat({ until: recorded => recorded.length > 0, schedule: Schedule.spaced('50 millis') }),
    Effect.timeout('15 seconds')
  )

const resolved = (statusVersion: string) => ({
  status: 'resolved',
  resolution: 'Fixed in the Runner',
  fixReleaseTag: runningVersion,
  statusVersion
})

contract('the receipt watcher of a self-hosted control plane', () => {
  it.live('records feedback.fixed from a receipt poll that returns the resolution the running version contains', () =>
    Effect.gen(function* () {
      const receiptId = `receipt-polled-${createId()}`
      const blocked = yield* blockedOnReceipt('Polled', receiptId)

      intake.statuses.set(receiptId, resolved('v2'))

      const watcher = runtime.runFork(watchFeedbackReceipts)
      const [fixed] = yield* awaitFixed(blocked.workspaceId)

      yield* Fiber.interrupt(watcher)

      expect(fixed?.data).toEqual({
        missionId: blocked.missionId,
        feedbackId: blocked.feedbackId,
        blockerTaskId: blocked.taskId,
        fixReleaseTag: runningVersion
      })
      expect(yield* categoryOf(blocked.taskId)).toBe('completed')
    })
  )

  it.live(
    'records feedback.fixed through the watcher when the resolution is published after the fixed version started, with no sender read and no restart',
    () =>
      Effect.gen(function* () {
        const receiptId = `receipt-later-${createId()}`
        const blocked = yield* blockedOnReceipt('Published later', receiptId)

        intake.statuses.set(receiptId, { status: 'in_progress', statusVersion: 'v1' })

        // The control plane starts on the fixed version before the fix is published.
        yield* run(reconcileFeedbackFixesOnStart)
        expect(yield* fixedEvents(blocked.workspaceId)).toEqual([])

        const watcher = runtime.runFork(watchFeedbackReceipts)

        // The watcher holds a request open after the version it has seen.
        yield* Effect.sync(() => intake.reads.some(read => read.receiptId === receiptId && read.after === 'v1')).pipe(
          Effect.repeat({ until: holding => holding, schedule: Schedule.spaced('50 millis') }),
          Effect.timeout('15 seconds')
        )
        expect(yield* fixedEvents(blocked.workspaceId)).toEqual([])

        intake.statuses.set(receiptId, resolved('v2'))

        const [fixed] = yield* awaitFixed(blocked.workspaceId)

        yield* Fiber.interrupt(watcher)

        expect(fixed?.data).toMatchObject({ feedbackId: blocked.feedbackId, blockerTaskId: blocked.taskId })
        expect(yield* categoryOf(blocked.taskId)).toBe('completed')
        // Only the start read the receipt without `after`; every other read was the watcher's.
        expect(intake.reads.filter(read => read.receiptId === receiptId && read.after === null)).toHaveLength(1)
      })
  )

  it.live(
    "records feedback.fixed once a resolved receipt's fix tag is corrected to one the running version contains",
    () =>
      Effect.gen(function* () {
        const receiptId = `receipt-corrected-${createId()}`
        const blocked = yield* blockedOnReceipt('Corrected', receiptId)
        const unreleased = { ...resolved('v2'), fixReleaseTag: '0.12.5' }

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(kitmanFeedback)
              .set({
                intakeStatus: 'resolved',
                intakeStatusVersion: 'v2',
                resolution: 'Fixed',
                fixReleaseTag: '0.12.5'
              })
              .where(eq(kitmanFeedback.id, blocked.feedbackId))
          )
        )
        intake.statuses.set(receiptId, unreleased)

        const watcher = runtime.runFork(watchFeedbackReceipts)

        // The settled receipt is still watched while its blocker is open.
        yield* Effect.sync(() => intake.reads.some(read => read.receiptId === receiptId && read.after === 'v2')).pipe(
          Effect.repeat({ until: holding => holding, schedule: Schedule.spaced('50 millis') }),
          Effect.timeout('15 seconds')
        )
        expect(yield* fixedEvents(blocked.workspaceId)).toEqual([])

        intake.statuses.set(receiptId, resolved('v3'))

        const [fixed] = yield* awaitFixed(blocked.workspaceId)

        yield* Fiber.interrupt(watcher)

        expect(fixed?.data).toMatchObject({ feedbackId: blocked.feedbackId, fixReleaseTag: runningVersion })
        expect(yield* categoryOf(blocked.taskId)).toBe('completed')
      })
  )
})
