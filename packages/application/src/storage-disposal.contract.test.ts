import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { organizations, runFiles, runs, storageDisposals, taskAssets, workspaceStorage } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { eq, like } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Path from 'effect/Path'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import { makeLocalObjectStorage, type ObjectStorageValue } from './object-storage'
import {
  disposeStorage,
  markForDisposal,
  markScopeForDisposal,
  reserveStorage,
  useStorage,
  workspaceStorageUsage
} from './workspace-storage'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `storage-disposal-${createId()}`

const localStorage = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-disposal-' })

  return makeLocalObjectStorage(fs, yield* Path.Path, { baseUrl: 'http://localhost:3000', rootDir, maxBytes: 1024 })
})

const bytes = new TextEncoder().encode('hello world')

contract('Storage disposal against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const runtime = ManagedRuntime.make(KitmanDbLive.pipe(Layer.provide(client)))

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb>) => Effect.promise(() => runtime.runPromise(effect))

  const queued = (workspaceId: string) =>
    run(
      KitmanDb.use(db =>
        db
          .select({ objectKey: storageDisposals.objectKey })
          .from(storageDisposals)
          .where(eq(storageDisposals.workspaceId, workspaceId))
      )
    )

  const exists = (objects: ObjectStorageValue, key: string) =>
    Effect.map(objects.digest(key), digest => digest !== undefined)

  afterAll(() =>
    runtime
      .runPromise(
        KitmanDb.use(db =>
          Effect.all([
            db.delete(storageDisposals).where(like(storageDisposals.workspaceId, `${id}%`)),
            db.delete(workspaceStorage).where(like(workspaceStorage.workspaceId, `${id}%`)),
            db.delete(runs).where(like(runs.workspaceId, `${id}%`)),
            db.delete(organizations).where(like(organizations.id, `${id}%`))
          ])
        )
      )
      .finally(() => runtime.dispose())
  )

  it.live(
    'keeps the bytes used and the entry queued while a delete fails, and drops both once a retry deletes it',
    () =>
      Effect.gen(function* () {
        const local = yield* localStorage
        const workspaceId = `${id}-retry-a`
        const objectKey = `workspaces/${workspaceId}/tasks/task/assets/asset/report.txt`
        let refuseDeletes = true

        const objects: ObjectStorageValue = {
          ...local,
          delete: key =>
            refuseDeletes ? Effect.fail(new ApplicationError('asset_storage_unavailable', 'down')) : local.delete(key)
        }

        yield* local.put(objectKey, bytes, 'text/plain')
        yield* run(
          KitmanDb.use(db =>
            db.transaction(tx =>
              Effect.andThen(
                useStorage(tx, { workspaceId, purpose: 'task_asset', bytes: 11 }),
                markForDisposal(tx, [{ workspaceId, objectKey, bytes: 11, purpose: 'task_asset' }])
              )
            )
          )
        )

        const now = toDate(wallClockMillis())
        yield* run(KitmanDb.use(db => disposeStorage(db, objects, { now, workspaceId })))

        expect(yield* queued(workspaceId)).toEqual([{ objectKey }])
        expect(yield* run(KitmanDb.use(db => workspaceStorageUsage(db, workspaceId)))).toMatchObject({
          task_asset: { usedBytes: 11 }
        })
        expect(yield* exists(local, objectKey)).toBe(true)

        refuseDeletes = false
        // The failure put the next attempt off; a pass before then leaves the entry alone.
        yield* run(KitmanDb.use(db => disposeStorage(db, objects, { now, workspaceId })))
        expect(yield* queued(workspaceId)).toEqual([{ objectKey }])

        yield* run(
          KitmanDb.use(db => disposeStorage(db, objects, { now: toDate(now.getTime() + 2 * 3_600_000), workspaceId }))
        )

        expect(yield* queued(workspaceId)).toEqual([])
        expect(yield* run(KitmanDb.use(db => workspaceStorageUsage(db, workspaceId)))).toMatchObject({
          task_asset: { usedBytes: 0 }
        })
        expect(yield* exists(local, objectKey)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("sweeps A's prefix and leaves B's objects", () =>
    Effect.gen(function* () {
      const objects = yield* localStorage
      const a = `${id}-sweep-a`
      const b = `${id}-sweep-b`
      const keys = [`workspaces/${a}/one`, `workspaces/${a}/tasks/t/two`, `workspaces/${b}/one`, `workspaces/${a}x/one`]

      yield* Effect.forEach(keys, key => objects.put(key, bytes, 'text/plain'), { discard: true })
      yield* run(
        KitmanDb.use(db =>
          db.transaction(tx => markForDisposal(tx, [{ workspaceId: a, objectKey: `workspaces/${a}/`, bytes: 0 }]))
        )
      )
      yield* run(KitmanDb.use(db => disposeStorage(db, objects, { now: toDate(wallClockMillis()), workspaceId: a })))

      expect(yield* Effect.forEach(keys, key => exists(objects, key))).toEqual([false, false, true, true])
      expect(yield* queued(a)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("leaves B's due entries queued on a pass for A's", () =>
    Effect.gen(function* () {
      const objects = yield* localStorage
      const a = `${id}-scoped-a`
      const b = `${id}-scoped-b`

      yield* run(
        KitmanDb.use(db =>
          db.transaction(tx =>
            markForDisposal(tx, [
              { workspaceId: a, objectKey: `workspaces/${a}/one`, bytes: 0 },
              { workspaceId: b, objectKey: `workspaces/${b}/one`, bytes: 0 }
            ])
          )
        )
      )
      yield* run(KitmanDb.use(db => disposeStorage(db, objects, { now: toDate(wallClockMillis()), workspaceId: a })))

      expect(yield* queued(a)).toEqual([])
      expect(yield* queued(b)).toEqual([{ objectKey: `workspaces/${b}/one` }])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("keeps a Run File's object until the last URL that could upload it has expired", () =>
    Effect.gen(function* () {
      const objects = yield* localStorage
      const workspaceId = `${id}-slot-a`
      const objectKey = `workspaces/${workspaceId}/runs/${workspaceId}-run/files/note`
      const now = toDate(wallClockMillis())

      yield* run(
        KitmanDb.use(db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              yield* tx.insert(runs).values({
                id: `${workspaceId}-run`,
                workspaceId,
                loopId: 'storage-disposal',
                // SAFETY: nothing here reads the Run's trigger.
                triggerJson: {} as never,
                // SAFETY: nor its state.
                stateJson: {} as never,
                resourceVersion: 1,
                claimable: false
              })
              yield* tx.insert(runFiles).values({
                id: `${workspaceId}-note`,
                workspaceId,
                runId: `${workspaceId}-run`,
                step: 'screenshots',
                madeBy: 'program',
                name: 'note.txt',
                contentType: 'text/plain',
                kind: 'text',
                byteSize: 11,
                sha256: 'digest',
                status: 'rejected',
                objectKey,
                slotExpiresAt: toDate(now.getTime() + 10 * 60_000)
              })
              yield* markForDisposal(tx, [{ workspaceId, objectKey, bytes: 0 }])
            })
          )
        )
      )
      yield* objects.put(objectKey, bytes, 'text/plain')

      yield* run(KitmanDb.use(db => disposeStorage(db, objects, { now: toDate(now.getTime() + 60_000), workspaceId })))
      expect(yield* exists(objects, objectKey)).toBe(true)
      expect(yield* queued(workspaceId)).toEqual([{ objectKey }])

      yield* run(
        KitmanDb.use(db => disposeStorage(db, objects, { now: toDate(now.getTime() + 11 * 60_000), workspaceId }))
      )
      expect(yield* exists(objects, objectKey)).toBe(false)
      expect(yield* queued(workspaceId)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("keeps a Task asset's object, alone or under its Workspace's prefix, until its upload URL has expired", () =>
    Effect.gen(function* () {
      const objects = yield* localStorage
      const workspaceId = `${id}-asset-url`
      const objectKey = `workspaces/${workspaceId}/tasks/${workspaceId}-task/assets/asset/report.txt`
      const now = toDate(wallClockMillis())

      yield* run(
        KitmanDb.use(db =>
          Effect.gen(function* () {
            yield* db
              .insert(organizations)
              .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
            yield* seedTeam(db, { workspaceId, teamId: `${workspaceId}-team`, key: 'URL' })
            yield* seedTask(db, {
              id: `${workspaceId}-task`,
              workspaceId,
              teamId: `${workspaceId}-team`,
              key: 'URL',
              number: 1
            })
            yield* db.insert(taskAssets).values({
              id: `${workspaceId}-asset`,
              workspaceId,
              taskId: `${workspaceId}-task`,
              bucket: 'local',
              storageProvider: 'local',
              objectKey,
              filename: 'report.txt',
              contentType: 'text/plain',
              byteSize: 11,
              checksumSha256: 'digest',
              status: 'deleted',
              createdByActorType: 'human',
              createdByActorId: 'user',
              uploadExpiresAt: toDate(now.getTime() + 10 * 60_000)
            })
            yield* db.transaction(tx =>
              markForDisposal(tx, [
                { workspaceId, objectKey, bytes: 0, purpose: 'task_asset' },
                { workspaceId, objectKey: `workspaces/${workspaceId}/`, bytes: 0 }
              ])
            )
          })
        )
      )
      yield* objects.put(objectKey, bytes, 'text/plain')

      yield* run(KitmanDb.use(db => disposeStorage(db, objects, { now: toDate(now.getTime() + 60_000), workspaceId })))
      expect(yield* exists(objects, objectKey)).toBe(true)
      expect(yield* queued(workspaceId)).toHaveLength(2)

      yield* run(
        KitmanDb.use(db => disposeStorage(db, objects, { now: toDate(now.getTime() + 11 * 60_000), workspaceId }))
      )
      expect(yield* exists(objects, objectKey)).toBe(false)
      expect(yield* queued(workspaceId)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("erases A's Run Files, aborting an open upload, and frees their bytes only once each is deleted", () =>
    Effect.gen(function* () {
      const local = yield* localStorage
      const aborted: string[] = []

      const objects: ObjectStorageValue = {
        ...local,
        abortMultipart: (key, input) =>
          Effect.andThen(
            Effect.sync(() => aborted.push(input.uploadId)),
            local.abortMultipart(key, input)
          )
      }

      const a = `${id}-erase-a`
      const b = `${id}-erase-b`

      const file = (
        workspaceId: string,
        name: string,
        fields: {
          readonly status: 'available' | 'uploading'
          readonly uploadId?: string
        }
      ) => ({
        id: `${workspaceId}-${name}`,
        workspaceId,
        runId: `${workspaceId}-run`,
        step: 'screenshots',
        madeBy: 'program' as const,
        name,
        contentType: 'text/plain',
        kind: 'text' as const,
        byteSize: 11,
        sha256: 'digest',
        objectKey: `workspaces/${workspaceId}/runs/${workspaceId}-run/files/${name}`,
        slotExpiresAt: toDate(wallClockMillis()),
        ...fields
      })

      yield* run(
        KitmanDb.use(db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              for (const workspaceId of [a, b]) {
                yield* tx.insert(runs).values({
                  id: `${workspaceId}-run`,
                  workspaceId,
                  loopId: 'storage-disposal',
                  // SAFETY: nothing here reads the Run's trigger.
                  triggerJson: {} as never,
                  // SAFETY: nor its state.
                  stateJson: {} as never,
                  resourceVersion: 1,
                  claimable: false
                })
                yield* useStorage(tx, {
                  workspaceId,
                  purpose: 'run_file',
                  bytes: 11
                })
              }

              yield* reserveStorage(tx, {
                workspaceId: a,
                purpose: 'run_file',
                bytes: 11,
                quotaBytes: 1024
              })
              yield* tx.insert(runFiles).values([
                file(a, 'kept', { status: 'available' }),
                file(a, 'half', {
                  status: 'uploading',
                  uploadId: 'upload-1'
                }),
                file(b, 'kept', { status: 'available' })
              ])
            })
          )
        )
      )
      yield* local.put(file(a, 'kept', { status: 'available' }).objectKey, bytes, 'text/plain')

      yield* run(
        KitmanDb.use(db =>
          db.transaction(tx =>
            markScopeForDisposal(tx, {
              workspaceId: a,
              kind: 'workspace',
              id: a
            })
          )
        )
      )

      expect(yield* run(KitmanDb.use(db => workspaceStorageUsage(db, a)))).toMatchObject({
        run_file: { usedBytes: 11, reservedBytes: 0 }
      })

      yield* run(KitmanDb.use(db => disposeStorage(db, objects, { now: toDate(wallClockMillis()), workspaceId: a })))

      const statuses = yield* run(
        KitmanDb.use(db =>
          db
            .select({ id: runFiles.id, status: runFiles.status })
            .from(runFiles)
            .where(like(runFiles.workspaceId, `${id}-erase-%`))
        )
      )

      expect(Object.fromEntries(statuses.map(row => [row.id, row.status]))).toEqual({
        [`${a}-kept`]: 'removed',
        [`${a}-half`]: 'removed',
        [`${b}-kept`]: 'available'
      })
      expect(aborted).toEqual(['upload-1'])
      expect(yield* run(KitmanDb.use(db => workspaceStorageUsage(db, a)))).toMatchObject({
        run_file: { usedBytes: 0, reservedBytes: 0 }
      })
      expect(yield* run(KitmanDb.use(db => workspaceStorageUsage(db, b)))).toMatchObject({
        run_file: { usedBytes: 11 }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
