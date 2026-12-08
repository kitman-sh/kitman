import { describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { wallClockMillis, toDate } from '@kitman/core/time'
import { events, members, organizations, runEventWaits, runs, teamMembers, teams, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { VisionCommands, VisionMeasures } from '@kitman/tasks/application'
import { UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { VisionEventAdmissionLive } from './vision-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `vision-events-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const admission = VisionEventAdmissionLive.pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

const runtime = ManagedRuntime.make(
  Layer.mergeAll(database, TasksLive.pipe(Layer.provide(admission))).pipe(Layer.provideMerge(client))
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

contract('vision.measure_moved on Postgres', () => {
  it.live('stores one Kitman Event for a value that moves its measure, carrying the comparison', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const workspaceId = id
        const ada = UserId.make(`${workspaceId}-ada`)
        const now = toDate(wallClockMillis())

        yield* db.insert(organizations).values({ id: workspaceId, name: 'Acme', slug: workspaceId, createdAt: now })
        yield* db.insert(users).values({ id: ada, name: 'Ada', email: `${ada}@example.com` })
        yield* db
          .insert(members)
          .values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, createdAt: now })

        const actor: Actor = { type: 'human', id: ada }
        const vision = yield* (yield* VisionCommands).create({ workspaceId, name: 'Growth', actor })
        const measures = yield* VisionMeasures
        const of = { workspaceId, visionId: vision.id }
        const bugs = yield* measures.add({ ...of, actor, name: 'Bugs', unit: 'bugs', direction: 'down', target: 3 })

        yield* measures.record({ ...of, measureId: bugs.id, actor, value: 5 })
        yield* measures.record({ ...of, measureId: bugs.id, actor, value: 2 })
        yield* measures.record({ ...of, measureId: bugs.id, actor, value: 4 })

        const stored = yield* db
          .select({ payload: events.payloadJson, subject: events.subjectJson })
          .from(events)
          .where(and(eq(events.workspaceId, workspaceId), eq(events.eventType, 'vision.measure_moved')))
          .orderBy(events.occurredAt)

        expect(stored).toEqual([
          {
            payload: {
              visionId: vision.id,
              measureId: bugs.id,
              previous: 5,
              value: 2,
              target: 3,
              moved: 'toward',
              onTarget: true
            },
            subject: { kind: 'vision', id: vision.id }
          },
          {
            payload: {
              visionId: vision.id,
              measureId: bugs.id,
              previous: 2,
              value: 4,
              target: 3,
              moved: 'away',
              onTarget: false
            },
            subject: { kind: 'vision', id: vision.id }
          }
        ])
      })
    )
  )

  it.live("resumes a Run's wait on a private Vision's movement only when everyone who can see the Run can see it", () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const workspaceId = `${id}-audience`
        const ada = UserId.make(`${workspaceId}-ada`)
        const now = toDate(wallClockMillis())

        yield* db.insert(organizations).values({ id: workspaceId, name: 'Acme', slug: workspaceId, createdAt: now })
        yield* db.insert(users).values({ id: ada, name: 'Ada', email: `${ada}@example.com` })
        yield* db
          .insert(members)
          .values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, createdAt: now })

        const team = (name: string, visibility: 'workspace' | 'private') => ({
          id: `${workspaceId}-${name}`,
          organizationId: workspaceId,
          name,
          visibility,
          createdAt: now
        })

        yield* db.insert(teams).values([team('everyone', 'workspace'), team('ada-only', 'private')])
        yield* db
          .insert(teamMembers)
          .values({ id: `${workspaceId}-ada-only-ada`, teamId: `${workspaceId}-ada-only`, userId: ada, createdAt: now })

        const waiting = ['everyone', 'ada-only', 'none'] as const

        for (const name of waiting) {
          const runId = `${workspaceId}-run-${name}`

          yield* db.insert(runs).values({
            id: runId,
            workspaceId,
            teamId: name === 'none' ? null : `${workspaceId}-${name}`,
            loopId: 'pm',
            resourceVersion: 1,
            status: 'running',
            claimable: false,
            triggerJson: {
              event: 'manual.requested',
              eventId: `${runId}-event`,
              occurredAt: now.toISOString(),
              metadata: {}
            },
            stateJson: { stepStates: [], resultMetadata: {} },
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(runEventWaits).values({
            runId,
            deferredName: 'moved',
            step: 'moved',
            eventType: 'vision.measure_moved',
            startedAt: now,
            timeoutAt: toDate(wallClockMillis() + 3_600_000)
          })
        }

        const actor: Actor = { type: 'human', id: ada }
        const visions = yield* VisionCommands
        const measures = yield* VisionMeasures

        const moveOn = (name: string, visibility: 'workspace' | 'private') =>
          Effect.gen(function* () {
            const vision = yield* visions.create({ workspaceId, name, actor })

            if (visibility === 'private') yield* visions.update({ workspaceId, visionId: vision.id, actor, visibility })

            const of = { workspaceId, visionId: vision.id }
            const users = yield* measures.add({ ...of, actor, name: 'Users', unit: '', direction: 'up', target: 9 })

            yield* measures.record({ ...of, measureId: users.id, actor, value: 1 })
            yield* measures.record({ ...of, measureId: users.id, actor, value: 2 })
          })

        const settled = () =>
          Effect.map(
            db
              .select({ runId: runEventWaits.runId, eventId: runEventWaits.eventId })
              .from(runEventWaits)
              .innerJoin(runs, eq(runs.id, runEventWaits.runId))
              .where(eq(runs.workspaceId, workspaceId)),
            rows =>
              rows.flatMap(row => (row.eventId === null ? [] : [row.runId.slice(workspaceId.length + 5)])).toSorted()
          )

        yield* moveOn('Secret', 'private')

        expect(yield* settled()).toEqual(['ada-only'])

        yield* moveOn('Growth', 'workspace')

        expect(yield* settled()).toEqual(['ada-only', 'everyone', 'none'])
      })
    )
  )
})
