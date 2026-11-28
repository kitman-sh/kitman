import { testPostgresUrl } from '@kitman/db/test-postgres'
import { createId } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { PgClient } from '@effect/sql-pg'
import { organizations, teams, scheduleVersions } from '@kitman/db'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { afterAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb, KitmanDbLive } from './db'
import { ScheduleVersionStore, ScheduleVersionStoreLive } from './schedule-version.store'

const postgresUrl = testPostgresUrl

const contract = postgresUrl === undefined ? describe.skip : describe

const fixtureId = createId()

const workspaceId = `schedule-store-workspace-${fixtureId}`

const teamId = `schedule-store-team-${fixtureId}`

const loopId = `schedule-store-loop-${fixtureId}`

contract('ScheduleVersionStore durability contract', () => {
  const client = PgClient.layer({ url: Redacted.make(postgresUrl ?? 'postgres://unused') })
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const runtime = ManagedRuntime.make(Layer.merge(database, ScheduleVersionStoreLive.pipe(Layer.provide(database))))

  afterAll(() => Promise.try(() => runtime.dispose()))

  it.effect('binds an immutable schedule version to its target Loop', () =>
    Effect.gen(function* () {
      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const now = yield* currentDate
            yield* db
              .insert(organizations)
              .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
            yield* db.insert(teams).values({
              id: teamId,
              organizationId: workspaceId,
              name: teamId,
              createdAt: now,
              updatedAt: now
            })
          })
        )
      )

      const published = yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const store = yield* ScheduleVersionStore

            return yield* store.publish({
              scheduleId: `schedule-store-schedule-${fixtureId}`,
              workspaceId,
              teamId,
              loopId,
              timezone: 'UTC',
              rule: { frequency: 'daily', hour: 9, minute: 0 },
              misfirePolicy: 'skip',
              overlapPolicy: 'allow',
              maxCatchUp: 0,
              actor: { actorType: 'human', actorId: 'schedule-store-user' }
            })
          })
        )
      )

      expect(published.loopId).toBe(loopId)

      const persisted = yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            return yield* db.select().from(scheduleVersions)
          })
        )
      )

      expect(persisted.find(row => row.id === published.id)?.loopId).toBe(loopId)

      const disabled = yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const store = yield* ScheduleVersionStore

            return yield* store.publish({
              scheduleId: published.scheduleId,
              workspaceId,
              teamId,
              loopId,
              timezone: 'UTC',
              rule: { frequency: 'daily', hour: 9, minute: 0 },
              misfirePolicy: 'skip',
              overlapPolicy: 'allow',
              maxCatchUp: 0,
              status: 'disabled',
              actor: { actorType: 'human', actorId: 'schedule-store-user' }
            })
          })
        )
      )

      expect(disabled).toMatchObject({ scheduleId: published.scheduleId, version: 2, status: 'disabled' })

      const enabled = yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const store = yield* ScheduleVersionStore

            return yield* store.publish({
              scheduleId: published.scheduleId,
              workspaceId,
              teamId,
              loopId,
              timezone: 'UTC',
              rule: { frequency: 'daily', hour: 9, minute: 0 },
              misfirePolicy: 'skip',
              overlapPolicy: 'allow',
              maxCatchUp: 0,
              status: 'published',
              actor: { actorType: 'human', actorId: 'schedule-store-user' }
            })
          })
        )
      )

      expect(enabled).toMatchObject({ scheduleId: published.scheduleId, version: 3, status: 'published' })

      const current = yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const store = yield* ScheduleVersionStore

            return yield* store.listCurrent({ workspaceId, teamId, loopId })
          })
        )
      )

      expect(current).toMatchObject([{ id: enabled.id, version: 3, status: 'published' }])
    })
  )
})
