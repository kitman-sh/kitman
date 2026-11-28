import { testPostgresUrl } from '@kitman/db/test-postgres'
import { toDate } from '@kitman/core/time'
import { PgClient } from '@effect/sql-pg'
import { canonicalSha256, createId } from '@kitman/core'
import { scheduleFireLedger, scheduleVersions } from '@kitman/db'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { afterAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb, KitmanDbLive } from './db'

const postgresUrl = testPostgresUrl

const contract = postgresUrl === undefined ? describe.skip : describe

const fixtureId = createId()

const workspaceId = `schedule-dispatch-contract-workspace-${fixtureId}`

const scheduleId = `schedule-dispatch-contract-schedule-${fixtureId}`

const versionId = `schedule-dispatch-contract-version-${fixtureId}`

const fireKey = canonicalSha256({ fixtureId, kind: 'schedule-fire' })

const definitionDigest = 'a'.repeat(64)

contract('Schedule durability contract', () => {
  const client = PgClient.layer({ url: Redacted.make(postgresUrl ?? 'postgres://unused') })
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const runtime = ManagedRuntime.make(database)

  // Schedule facts are immutable. Use unique fixture identities rather than a
  // global TRUNCATE, which races unrelated schedule contract tests.
  afterAll(() => Promise.try(() => runtime.dispose()))

  it.effect('deduplicates concurrent fire claims and rejects mutation of immutable facts', () =>
    Effect.gen(function* () {
      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            yield* db.insert(scheduleVersions).values({
              id: versionId,
              scheduleId,
              workspaceId,
              version: 1,
              status: 'published',
              timezone: 'America/New_York',
              ruleJson: { frequency: 'daily', hour: 1, minute: 30 },
              misfirePolicy: 'catch_up',
              overlapPolicy: 'skip',
              maxCatchUp: 2,
              misfireGraceSeconds: 0,
              definitionDigest,
              createdByActorType: 'human',
              createdByActorId: 'schedule-contract-user',
              createdAt: toDate('2026-07-12T00:00:00.000Z'),
              publishedAt: toDate('2026-07-12T00:00:00.000Z')
            })
          })
        )
      )

      const insert = (claim: string) =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            return yield* db
              .insert(scheduleFireLedger)
              .values({
                id: `${fireKey}-${claim}`,
                workspaceId,
                scheduleId,
                scheduleVersionId: versionId,
                bindingId: 'binding-1',
                fireKey,
                timezone: 'America/New_York',
                localDate: '2026-11-01',
                localTime: '01:30:00',
                fold: 0,
                scheduledAt: toDate('2026-11-01T05:30:00.000Z'),
                disposition: 'catch_up',
                dispositionReason: null,
                occurrenceId: fireKey,
                dispatchId: null,
                runId: null,
                createdAt: toDate('2026-11-01T06:00:00.000Z')
              })
              .onConflictDoNothing()
              .returning({ id: scheduleFireLedger.id })
          })
        )

      const results = yield* Effect.promise(() => Promise.all([insert('a'), insert('b')]))
      expect(results.flat()).toHaveLength(1)
      yield* Effect.promise(() =>
        expect(
          runtime.runPromise(
            Effect.gen(function* () {
              const db = yield* KitmanDb

              return yield* db
                .update(scheduleVersions)
                .set({ status: 'disabled' })
                .where(eq(scheduleVersions.id, versionId))
            })
          )
        ).rejects.toBeDefined()
      )
      yield* Effect.promise(() =>
        expect(
          runtime.runPromise(
            Effect.gen(function* () {
              const db = yield* KitmanDb

              return yield* db.delete(scheduleFireLedger).where(eq(scheduleFireLedger.fireKey, fireKey))
            })
          )
        ).rejects.toBeDefined()
      )
    })
  )
})
