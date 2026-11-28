import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { workspaceStorage } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { like } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import {
  convertStorage,
  releaseStorage,
  reserveStorage,
  StorageQuotaExceeded,
  workspaceStorageUsage,
  type StoragePurpose
} from './workspace-storage'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `storage-ledger-${createId()}`

const quotaBytes = 100

contract('Workspace storage ledger against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const runtime = ManagedRuntime.make(KitmanDbLive.pipe(Layer.provide(client)))

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb>) => Effect.promise(() => runtime.runPromiseExit(effect))

  const reserve = (workspaceId: string, bytes: number, purpose: StoragePurpose = 'task_asset') =>
    KitmanDb.use(db => db.transaction(tx => reserveStorage(tx, { workspaceId, purpose, bytes, quotaBytes })))

  const usage = (workspaceId: string) => KitmanDb.use(db => workspaceStorageUsage(db, workspaceId))

  afterAll(() =>
    runtime
      .runPromise(KitmanDb.use(db => db.delete(workspaceStorage).where(like(workspaceStorage.workspaceId, `${id}%`))))
      .finally(() => runtime.dispose())
  )

  it.live("refuses a reservation past A's quota with the quota, the bytes it holds and the bytes asked for", () =>
    Effect.gen(function* () {
      const a = `${id}-refuse-a`

      expect((yield* run(reserve(a, 60)))._tag).toBe('Success')

      expect(yield* Effect.promise(() => runtime.runPromise(Effect.flip(reserve(a, 41, 'checkpoint'))))).toEqual(
        new StorageQuotaExceeded({ quotaBytes: 100, usedBytes: 60, requestedBytes: 41 })
      )
      expect(yield* run(usage(a))).toMatchObject({ value: { task_asset: { usedBytes: 0, reservedBytes: 60 } } })
    })
  )

  it.live("doesn't refuse B because A's quota is full", () =>
    Effect.gen(function* () {
      const a = `${id}-full-a`
      const b = `${id}-full-b`

      expect((yield* run(reserve(a, 100)))._tag).toBe('Success')
      expect((yield* run(reserve(b, 100)))._tag).toBe('Success')
      expect((yield* run(reserve(a, 1)))._tag).toBe('Failure')
      expect(yield* run(usage(b))).toMatchObject({ value: { task_asset: { reservedBytes: 100 } } })
    })
  )

  it.live('moves converted bytes to used and drops released bytes, so the freed room can be reserved again', () =>
    Effect.gen(function* () {
      const a = `${id}-convert-a`
      const b = `${id}-convert-b`

      yield* run(reserve(a, 30))
      yield* run(reserve(a, 20))
      yield* run(reserve(b, 5))
      yield* run(
        KitmanDb.use(db =>
          db.transaction(tx =>
            Effect.andThen(
              convertStorage(tx, { workspaceId: a, purpose: 'task_asset', bytes: 30 }),
              releaseStorage(tx, { workspaceId: a, purpose: 'task_asset', bytes: 20 })
            )
          )
        )
      )

      expect(yield* run(usage(a))).toMatchObject({
        value: {
          task_asset: { usedBytes: 30, reservedBytes: 0 },
          run_file: { usedBytes: 0, reservedBytes: 0 },
          checkpoint: { usedBytes: 0, reservedBytes: 0 }
        }
      })
      expect(yield* run(usage(b))).toMatchObject({ value: { task_asset: { usedBytes: 0, reservedBytes: 5 } } })
      expect((yield* run(reserve(a, 71)))._tag).toBe('Failure')
      expect((yield* run(reserve(a, 70, 'run_file')))._tag).toBe('Success')
    })
  )

  it.live("lets only one of two concurrent reservations through when together they exceed A's quota", () =>
    Effect.gen(function* () {
      const a = `${id}-concurrent-a`

      // The ledger row exists already, so only the reservation itself can hold the second back.
      yield* run(reserve(a, 0))

      // The first holds its transaction open past the second's start, so a read-then-write check would pass both.
      const slow = KitmanDb.use(db =>
        db.transaction(tx =>
          Effect.andThen(
            reserveStorage(tx, { workspaceId: a, purpose: 'task_asset', bytes: 60, quotaBytes }),
            Effect.sleep('300 millis')
          )
        )
      )

      const fast = Effect.andThen(Effect.sleep('50 millis'), reserve(a, 60))

      const [first, second] = yield* Effect.all([run(slow), run(fast)], { concurrency: 'unbounded' })

      expect([first._tag, second._tag].sort()).toEqual(['Failure', 'Success'])
      expect(yield* run(usage(a))).toMatchObject({ value: { task_asset: { reservedBytes: 60 } } })
    })
  )
})
