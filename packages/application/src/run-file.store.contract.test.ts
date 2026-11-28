import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, RunFileRefused } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  liveEvents,
  organizations,
  runFiles,
  runnerReplicas,
  runners,
  runs,
  stepAttempts,
  storageDisposals,
  users,
  workspaceStorage,
  workUnits
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { and, eq, inArray, like } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Path from 'effect/Path'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import {
  makeLocalObjectStorage,
  ObjectStorage,
  unconfiguredObjectStorage,
  type ObjectStorageValue
} from './object-storage'
import type { ProgramLease } from './program-run.store'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { RunFileStore, runFileStoreLayer, type RunFileScope } from './run-file.store'
import {
  disposeStorage,
  makeWorkspaceStorage,
  useStorage,
  WorkspaceStorage,
  workspaceStorageUsage
} from './workspace-storage'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `run-file-${createId()}`

const quotaBytes = 1024 ** 3

const mib = 1024 * 1024

const localStorage = Layer.effect(ObjectStorage)(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-run-files-' })

    return makeLocalObjectStorage(fs, yield* Path.Path, {
      baseUrl: 'http://localhost:3000',
      rootDir,
      maxBytes: 2 * 1024 ** 3
    })
  })
).pipe(Layer.provide(BunServices.layer))

const text = (value: string) => new TextEncoder().encode(value)

const sha256 = (bytes: Uint8Array) => digestSha256(bytes, 'hex')

type Seeded = { readonly workspaceId: string; readonly lease: (runId: string) => ProgramLease }

/** A Workspace with a Runner whose replica holds an orchestration lease on each of `runIds`. */
const seedWorkspace = (workspaceId: string, runIds: readonly string[]) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const now = toDate(wallClockMillis())
    const runnerId = `${workspaceId}-runner`
    const replicaId = `${workspaceId}-replica`
    const agentId = `${workspaceId}-agent`

    yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
    yield* db.insert(agentHosts).values({ id: `${workspaceId}-host`, createdAt: now, updatedAt: now })
    yield* db.insert(agents).values({
      id: agentId,
      name: 'runner',
      hostId: `${workspaceId}-host`,
      mode: 'autonomous',
      publicKey: '{}',
      metadata: encodeJsonStringSync({ workspaceId, runnerId }),
      createdAt: now,
      updatedAt: now
    })
    yield* db.insert(runners).values({
      id: runnerId,
      workspaceId,
      agentIdentityId: agentId,
      name: 'Runner',
      status: 'active',
      capabilitiesJson: {
        harnesses: [],
        configWriters: [],
        sandboxBackends: [],
        deliveryTools: [],
        bun: { available: true },
        secretProviderTypes: [],
        resourceLimits: {}
      },
      createdAt: now,
      updatedAt: now
    })
    yield* db
      .insert(runnerReplicas)
      .values({ id: replicaId, workspaceId, runnerId, name: replicaId, createdAt: now, updatedAt: now })

    for (const runId of runIds) {
      yield* db.insert(runs).values({
        id: runId,
        workspaceId,
        loopId: 'run-files-contract',
        // SAFETY: nothing here reads the Run's trigger.
        triggerJson: {} as never,
        // SAFETY: nor its state.
        stateJson: {} as never,
        status: 'running',
        resourceVersion: 1,
        claimable: false
      })
      yield* db.insert(workUnits).values({
        id: `${runId}-unit`,
        workspaceId,
        runId,
        kind: 'orchestration',
        leaseOwnerId: runnerId,
        leaseRunnerReplicaId: replicaId,
        leaseId: `${runId}-lease`,
        fencingToken: '1',
        capacitySlot: 'slot-1',
        leaseExpiresAt: toDate(now.getTime() + 3_600_000)
      })
    }

    return {
      workspaceId,
      lease: (runId: string) => ({
        workUnitId: `${runId}-unit`,
        leaseOwnerId: runnerId,
        runnerReplicaId: replicaId,
        leaseId: `${runId}-lease`,
        attempt: 1,
        fencingToken: '1',
        capacitySlot: 'slot-1'
      })
    } satisfies Seeded
  })

contract('RunFileStore against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const db = KitmanDbLive.pipe(Layer.provide(client))

  const layer = runFileStoreLayer({ maxFileBytes: 2 * 1024 ** 3, maxFilesPerRun: 200 }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(db, localStorage, Layer.succeed(WorkspaceStorage)(makeWorkspaceStorage(quotaBytes)))
    )
  )

  const runtime = ManagedRuntime.make(layer)

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | RunFileStore | ObjectStorage>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const failure = <A, E>(effect: Effect.Effect<A, E, KitmanDb | RunFileStore | ObjectStorage>) =>
    Effect.promise(() => runtime.runPromise(Effect.flip(effect)))

  const workspaceA = `${id}-a`
  const workspaceB = `${id}-b`
  const runA = `${id}-run-a`
  const settlingRunA = `${id}-run-a-settling`
  const crowdedRunA = `${id}-run-a-crowded`
  const racingRunA = `${id}-run-a-racing`
  const quotaRunA = `${id}-run-a-quota`
  const runB = `${id}-run-b`
  const expiring = `${id}-expiring`
  const keeping = `${id}-keeping`
  const unset = `${id}-unset`
  const removing = `${id}-removing`
  const remover = { id: `${id}-remover`, name: 'Ana Ruiz' }

  let a: Seeded
  let b: Seeded

  const scope = (seeded: Seeded, runId: string) => ({
    workspaceId: seeded.workspaceId,
    runId,
    lease: seeded.lease(runId)
  })

  const slot = (fileScope: RunFileScope, file: { readonly name: string; readonly bytes: Uint8Array }, more = {}) =>
    RunFileStore.use(store =>
      store.slot(fileScope, {
        step: 'screenshots',
        madeBy: 'program',
        name: file.name,
        contentType: 'text/plain',
        byteSize: file.bytes.byteLength,
        sha256: sha256(file.bytes),
        ...more
      })
    )

  /** PUTs `bytes` to a single presigned upload, as a Runner would. */
  const upload = (url: string, bytes: Uint8Array, contentType = 'text/plain') =>
    ObjectStorage.use((objects: ObjectStorageValue) =>
      objects.local === undefined
        ? Effect.die('the local driver has no upload endpoint')
        : objects.local.put({
            token: new URL(url).pathname.split('/').at(-1) ?? '',
            contentType,
            body: new Blob([bytes])
          })
    )

  const stored = (fileId: string) =>
    run(
      KitmanDb.use(kitman =>
        kitman
          .select({ status: runFiles.status, reason: runFiles.reason, objectKey: runFiles.objectKey })
          .from(runFiles)
          .where(eq(runFiles.id, fileId))
      )
    ).pipe(Effect.map(([row]) => row))

  const queued = (objectKey: string) =>
    run(
      KitmanDb.use(kitman =>
        kitman
          .select({ objectKey: storageDisposals.objectKey })
          .from(storageDisposals)
          .where(eq(storageDisposals.objectKey, objectKey))
      )
    )

  const usage = (workspaceId: string) => run(KitmanDb.use(kitman => workspaceStorageUsage(kitman, workspaceId)))

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        a = yield* seedWorkspace(workspaceA, [runA, settlingRunA, crowdedRunA, racingRunA, quotaRunA])
        b = yield* seedWorkspace(workspaceB, [runB])

        for (const workspaceId of [expiring, keeping, unset, removing])
          yield* seedWorkspace(workspaceId, [`${workspaceId}-8-days`, `${workspaceId}-6-days`])

        yield* KitmanDb.use(kitman => kitman.insert(users).values({ ...remover, email: `${remover.id}@example.test` }))
      })
    )
  )

  afterAll(() =>
    runtime
      .runPromise(
        KitmanDb.use(kitman =>
          Effect.gen(function* () {
            const workspaces = [workspaceA, workspaceB, expiring, keeping, unset, removing]

            yield* kitman.delete(runFiles).where(inArray(runFiles.workspaceId, workspaces))
            yield* kitman.delete(storageDisposals).where(inArray(storageDisposals.workspaceId, workspaces))
            yield* kitman.delete(workspaceStorage).where(inArray(workspaceStorage.workspaceId, workspaces))
            yield* kitman.delete(stepAttempts).where(inArray(stepAttempts.workspaceId, workspaces))
            yield* kitman.delete(workUnits).where(inArray(workUnits.workspaceId, workspaces))
            yield* kitman.delete(runs).where(inArray(runs.workspaceId, workspaces))
            yield* kitman.delete(runnerReplicas).where(inArray(runnerReplicas.workspaceId, workspaces))
            yield* kitman.delete(runners).where(inArray(runners.workspaceId, workspaces))
            yield* kitman.delete(agents).where(like(agents.id, `${id}%`))
            yield* kitman.delete(agentHosts).where(like(agentHosts.id, `${id}%`))
            yield* kitman.delete(organizations).where(inArray(organizations.id, workspaces))
            yield* kitman.delete(liveEvents).where(inArray(liveEvents.workspaceId, workspaces))
            yield* kitman.delete(users).where(eq(users.id, remover.id))
          })
        )
      )
      .finally(() => runtime.dispose())
  )

  it.live("refuses a slot under A's Run lease that names B's Run, as it refuses a Run that doesn't exist", () =>
    Effect.gen(function* () {
      const file = { name: 'foreign', bytes: text('hello') }
      const foreign = yield* failure(slot({ workspaceId: workspaceA, runId: runB, lease: a.lease(runA) }, file))

      const missing = yield* failure(
        slot({ workspaceId: workspaceA, runId: `${id}-nothing`, lease: a.lease(runA) }, file)
      )

      expect(foreign).toEqual(missing)
      expect(String(foreign)).not.toContain(workspaceB)
      expect(
        yield* run(KitmanDb.use(kitman => kitman.select().from(runFiles).where(eq(runFiles.runId, runB))))
      ).toEqual([])
    })
  )

  it.live('refuses slot, parts and complete under a stale fencing token', () =>
    Effect.gen(function* () {
      const live = scope(a, runA)
      const stale = { ...live, lease: { ...live.lease, fencingToken: '0' } }
      const video = { name: 'walkthrough', bytes: new Uint8Array(0) }
      const large = { contentType: 'video/webm', byteSize: 65 * mib, sha256: sha256(text('large')) }

      const { file } = yield* run(slot(live, video, large))

      const refusals = [
        yield* failure(slot(stale, { name: 'stale', bytes: text('stale') })),
        yield* failure(RunFileStore.use(store => store.parts(stale, { fileId: file.id, partNumbers: [1] }))),
        yield* failure(RunFileStore.use(store => store.complete(stale, { fileId: file.id, parts: [] })))
      ]

      expect(refusals.map(refusal => ('code' in refusal ? refusal.code : refusal.name))).toEqual([
        'stale_lease',
        'stale_lease',
        'stale_lease'
      ])
      expect((yield* stored(file.id))?.status).toBe('uploading')
    })
  )

  it.live('completes a multipart file on a retry after the object store committed it and the digest read failed', () =>
    Effect.gen(function* () {
      const webm = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3])
      const large = { contentType: 'video/webm', byteSize: 65 * mib, sha256: sha256(text('committed')) }
      let committed = false
      let digestFailures = 1

      const objects: ObjectStorageValue = {
        ...unconfiguredObjectStorage,
        createMultipart: () => Effect.succeed('upload-1'),
        presignParts: (_key, input) =>
          Effect.succeed(
            input.partNumbers.map(partNumber => ({ partNumber, url: 'https://s3.test/part', expiresAt: toDate(0) }))
          ),
        // S3 forgets an upload once it completes it.
        completeMultipart: () =>
          committed
            ? Effect.fail(new ApplicationError('asset_storage_failed', 'NoSuchUpload'))
            : Effect.sync(() => void (committed = true)),
        digest: () =>
          digestFailures-- > 0
            ? Effect.fail(new ApplicationError('asset_storage_failed', 'read timed out'))
            : Effect.succeed(committed ? { sha256: large.sha256, byteSize: large.byteSize, head: webm } : undefined)
      }

      const store = ManagedRuntime.make(
        runFileStoreLayer({ maxFileBytes: 2 * 1024 ** 3, maxFilesPerRun: 200 }).pipe(
          Layer.provide(
            Layer.mergeAll(
              db,
              Layer.succeed(ObjectStorage)(objects),
              Layer.succeed(WorkspaceStorage)(makeWorkspaceStorage(quotaBytes))
            )
          )
        )
      )

      const inStore = <A, E>(effect: Effect.Effect<A, E, RunFileStore>) =>
        Effect.promise(() => store.runPromise(Effect.exit(effect)))

      const slotted = yield* inStore(slot(scope(a, runA), { name: 'committed', bytes: new Uint8Array(0) }, large))

      if (!Exit.isSuccess(slotted)) return yield* Effect.die(slotted.cause)

      const fileId = slotted.value.file.id

      const parts = [
        { partNumber: 1, etag: 'one' },
        { partNumber: 2, etag: 'two' }
      ]

      expect(Exit.isFailure(yield* inStore(RunFileStore.use(s => s.complete(scope(a, runA), { fileId, parts }))))).toBe(
        true
      )

      const retried = yield* inStore(RunFileStore.use(s => s.complete(scope(a, runA), { fileId, parts })))

      yield* Effect.promise(() => store.dispose())
      expect(Exit.isSuccess(retried) ? retried.value.status : retried.cause).toBe('available')
    })
  )

  it.live('refuses JSON, saying to use an Output or an artifact, and records the file as refused for its type', () =>
    Effect.gen(function* () {
      const refused = yield* failure(
        slot(scope(a, runA), { name: 'result', bytes: text('{}') }, { contentType: 'application/json' })
      )

      expect(refused).toBeInstanceOf(RunFileRefused)
      expect(refused).toMatchObject({ reason: 'type' })
      expect(refused.message).toMatch(/Output or an artifact/)
      expect(
        yield* run(
          KitmanDb.use(kitman =>
            kitman
              .select({ status: runFiles.status, reason: runFiles.reason, byteSize: runFiles.byteSize })
              .from(runFiles)
              .where(and(eq(runFiles.runId, runA), eq(runFiles.name, 'result')))
          )
        )
      ).toEqual([{ status: 'refused', reason: 'type', byteSize: 2 }])
    })
  )

  it.live("keeps a refused file's size and the numbers it was refused on, for whoever reads it later", () =>
    Effect.gen(function* () {
      yield* failure(
        slot(scope(a, runA), { name: 'oversized', bytes: new Uint8Array(0) }, { byteSize: 2 * 1024 ** 3 + 1 })
      )

      const listed = yield* run(RunFileStore.use(store => store.list({ workspaceId: workspaceA, runId: runA }, {})))

      expect(listed.find(file => file.name === 'oversized')).toMatchObject({
        status: 'refused',
        reason: 'too_large',
        byteSize: 2 * 1024 ** 3 + 1,
        limit: 2 * 1024 ** 3,
        actual: 2 * 1024 ** 3 + 1
      })
    })
  )

  it.live(
    'refuses a file over the limit, the 201st file of a Run and a slot past the quota, each with its numbers',
    () =>
      Effect.gen(function* () {
        expect(
          yield* failure(
            slot(scope(a, runA), { name: 'huge', bytes: new Uint8Array(0) }, { byteSize: 2 * 1024 ** 3 + 1 })
          )
        ).toMatchObject({ reason: 'too_large', limit: 2 * 1024 ** 3, actual: 2 * 1024 ** 3 + 1 })

        yield* run(
          KitmanDb.use(kitman =>
            kitman.insert(runFiles).values(
              Array.from({ length: 200 }, (_, index) => ({
                id: `${crowdedRunA}-file-${index}`,
                workspaceId: workspaceA,
                runId: crowdedRunA,
                step: 'screenshots',
                madeBy: 'program' as const,
                name: `shot-${index}`,
                contentType: 'image/png',
                kind: 'image' as const,
                byteSize: 1,
                sha256: sha256(text(String(index))),
                status: 'available' as const,
                objectKey: `${crowdedRunA}/file-${index}`,
                slotExpiresAt: toDate(wallClockMillis())
              }))
            )
          )
        )

        expect(
          yield* failure(slot(scope(a, crowdedRunA), { name: 'one-more', bytes: text('one more') }))
        ).toMatchObject({ reason: 'too_many', limit: 200, actual: 201 })

        const held = yield* usage(workspaceA)

        const room =
          quotaBytes -
          Object.values(held).reduce((sum, { usedBytes, reservedBytes }) => sum + usedBytes + reservedBytes, 0)

        yield* run(
          KitmanDb.use(kitman =>
            kitman.transaction(tx =>
              useStorage(tx, { workspaceId: workspaceA, purpose: 'task_asset', bytes: room - 4 })
            )
          )
        )

        expect(yield* failure(slot(scope(a, quotaRunA), { name: 'past-quota', bytes: text('hello') }))).toMatchObject({
          reason: 'quota',
          limit: quotaBytes,
          actual: quotaBytes + 1
        })

        yield* run(
          KitmanDb.use(kitman =>
            kitman.transaction(tx =>
              useStorage(tx, { workspaceId: workspaceA, purpose: 'task_asset', bytes: 4 - room })
            )
          )
        )
      })
  )

  it.live("keeps a Run at 200 files when its program's and its agent's slots for the 200th arrive together", () =>
    Effect.gen(function* () {
      const attemptId = `${racingRunA}-attempt`
      const now = toDate(wallClockMillis())

      yield* run(
        KitmanDb.use(kitman =>
          Effect.all([
            kitman.insert(stepAttempts).values({
              id: attemptId,
              workspaceId: workspaceA,
              runId: racingRunA,
              stepKey: 'build',
              sequence: 1,
              required: true,
              attempt: 1,
              // SAFETY: an agent Step's attempt; nothing here reads its manifest.
              inputManifestJson: {} as never,
              // SAFETY: nor its execution.
              executionJson: {} as never,
              status: 'waiting',
              createdAt: now,
              updatedAt: now
            }),
            kitman.insert(workUnits).values({
              id: attemptId,
              workspaceId: workspaceA,
              runId: racingRunA,
              kind: 'agent_step',
              leaseOwnerId: `${workspaceA}-runner`,
              leaseId: `${attemptId}-lease`,
              fencingToken: '1',
              leaseExpiresAt: toDate(now.getTime() + 60_000),
              createdAt: now,
              updatedAt: now
            }),
            kitman.insert(runFiles).values(
              Array.from({ length: 199 }, (_, index) => ({
                id: `${racingRunA}-file-${index}`,
                workspaceId: workspaceA,
                runId: racingRunA,
                step: 'screenshots',
                madeBy: 'program' as const,
                name: `shot-${index}`,
                contentType: 'image/png',
                kind: 'image' as const,
                byteSize: 1,
                sha256: sha256(text(String(index))),
                status: 'available' as const,
                objectKey: `${racingRunA}/file-${index}`,
                slotExpiresAt: now
              }))
            )
          ])
        )
      )

      const agent: RunFileScope = {
        workspaceId: workspaceA,
        runId: racingRunA,
        stepAttempt: { stepAttemptId: attemptId, leaseId: `${attemptId}-lease`, fencingToken: '1' }
      }

      const slots = yield* Effect.forEach(
        Array.from({ length: 24 }, (_, index) => index),
        index =>
          run(
            Effect.exit(
              slot(index % 2 === 0 ? agent : scope(a, racingRunA), { name: `racer-${index}`, bytes: text(`${index}`) })
            )
          ),
        { concurrency: 'unbounded' }
      )

      expect(slots.filter(Exit.isSuccess)).toHaveLength(1)
    })
  )

  it.live(
    'returns the first file for a second slot with its name and digest, and refuses the name with another digest',
    () =>
      Effect.gen(function* () {
        const first = yield* run(slot(scope(a, runA), { name: 'before', bytes: text('before') }))
        const again = yield* run(slot(scope(a, runA), { name: 'before', bytes: text('before') }))

        expect(again.file.id).toBe(first.file.id)
        expect(yield* failure(slot(scope(a, runA), { name: 'before', bytes: text('after!') }))).toMatchObject({
          reason: 'name_taken'
        })
      })
  )

  it.live('keeps an uploading file open until the last upload URL it handed out has expired', () =>
    Effect.gen(function* () {
      yield* run(slot(scope(a, runA), { name: 'reslotted', bytes: text('hello') }))
      yield* Effect.sleep('5 millis')
      const { file, upload: later } = yield* run(slot(scope(a, runA), { name: 'reslotted', bytes: text('hello') }))

      const [row] = yield* run(
        KitmanDb.use(kitman =>
          kitman.select({ slotExpiresAt: runFiles.slotExpiresAt }).from(runFiles).where(eq(runFiles.id, file.id))
        )
      )

      expect(later?.kind).toBe('single')
      expect(row?.slotExpiresAt.getTime()).toBeGreaterThanOrEqual(
        later?.kind === 'single' ? later.expiresAt.getTime() : Number.POSITIVE_INFINITY
      )
    })
  )

  it.live(
    'rejects a completion whose bytes do not match the declared digest, frees its bytes and queues its object',
    () =>
      Effect.gen(function* () {
        const before = yield* usage(workspaceA)

        const { file, upload: slotUpload } = yield* run(
          slot(scope(a, runA), { name: 'tampered', bytes: text('hello') })
        )

        if (slotUpload?.kind !== 'single') return expect.fail('A small file uploads in one PUT')
        const row = yield* stored(file.id)

        expect(yield* failure(upload(slotUpload.url, text('jello')))).toMatchObject({ code: 'forbidden' })
        // What a store that ignores the signed digest would keep.
        yield* run(ObjectStorage.use(objects => objects.put(row?.objectKey ?? '', text('jello'), 'text/plain')))

        const completed = yield* run(RunFileStore.use(store => store.complete(scope(a, runA), { fileId: file.id })))

        expect(completed.status).toBe('rejected')
        expect((yield* usage(workspaceA)).run_file).toEqual(before.run_file)
        expect(yield* queued(row?.objectKey ?? '')).toHaveLength(1)
      })
  )

  it.live('rejects a PNG whose bytes match its digest but are not a PNG', () =>
    Effect.gen(function* () {
      const bytes = text('not a png at all')

      const { file, upload: slotUpload } = yield* run(
        slot(scope(a, runA), { name: 'fake-png', bytes }, { contentType: 'image/png' })
      )

      if (slotUpload?.kind === 'single') yield* run(upload(slotUpload.url, bytes, 'image/png'))

      expect((yield* run(RunFileStore.use(store => store.complete(scope(a, runA), { fileId: file.id })))).status).toBe(
        'rejected'
      )
    })
  )

  it.live('keeps the same bytes uploaded in A and in B as two records under two keys', () =>
    Effect.gen(function* () {
      const bytes = text('the same screenshot')

      const kept = yield* Effect.forEach([scope(a, runA), scope(b, runB)], fileScope =>
        Effect.gen(function* () {
          const { file, upload: slotUpload } = yield* run(slot(fileScope, { name: 'same', bytes }))

          if (slotUpload?.kind === 'single') yield* run(upload(slotUpload.url, bytes))

          return yield* run(RunFileStore.use(store => store.complete(fileScope, { fileId: file.id })))
        })
      )

      expect(kept.map(file => file.status)).toEqual(['available', 'available'])
      expect(kept[0]?.id).not.toBe(kept[1]?.id)

      const keys = yield* Effect.forEach(kept, file => Effect.map(stored(file.id), row => row?.objectKey))

      expect(new Set(keys).size).toBe(2)
      expect(keys[0]).not.toContain(workspaceB)
      expect((yield* usage(workspaceB)).run_file).toEqual({ usedBytes: bytes.byteLength, reservedBytes: 0 })
    })
  )

  it.live(
    "reads a text file's end, or bytes from an offset, redacted and in whole characters; another Run's file is not found",
    () =>
      Effect.gen(function* () {
        const bytes = text('line one\ntoken=hunter2hunter2\nlast line\n')

        const kept = (fileScope: RunFileScope, name: string, contentType: string, body: Uint8Array) =>
          Effect.gen(function* () {
            const { file, upload: slotUpload } = yield* run(slot(fileScope, { name, bytes: body }, { contentType }))

            if (slotUpload?.kind === 'single') yield* run(upload(slotUpload.url, body, contentType))

            return yield* run(RunFileStore.use(store => store.complete(fileScope, { fileId: file.id })))
          })

        const log = yield* kept(scope(a, runA), 'test.log', 'text/x-log', bytes)
        const pdf = yield* kept(scope(a, runA), 'report.pdf', 'application/pdf', text('%PDF-1.4 a report'))
        const fromA = { workspaceId: a.workspaceId, runId: runA }

        const read = (input: { readonly offset?: number; readonly length?: number }) =>
          run(RunFileStore.use(store => store.readText(fromA, { fileId: log.id, ...input })))

        const whole = yield* read({})

        expect(whole).toMatchObject({ offset: 0, end: bytes.byteLength, file: { id: log.id, name: 'test.log' } })
        expect(whole.text).toBe('line one\n[REDACTED:credential]\nlast line\n')
        expect(yield* read({ length: 10 })).toMatchObject({ offset: bytes.byteLength - 10, text: 'last line\n' })
        expect(yield* read({ offset: 5, length: 3 })).toMatchObject({ offset: 5, end: 8, text: 'one' })
        expect(yield* read({ offset: bytes.byteLength + 5 })).toMatchObject({ offset: bytes.byteLength, text: '' })

        const ticks = yield* kept(scope(a, runA), 'ticks.log', 'text/x-log', text('✓ a\n✓ b\n'))

        const readTicks = run(
          RunFileStore.use(store => store.readText(fromA, { fileId: ticks.id, offset: 1, length: 7 }))
        )

        expect(yield* readTicks).toMatchObject({ offset: 3, end: 6, text: ' a\n' })

        expect(
          yield* run(RunFileStore.use(store => store.readText(fromA, { fileId: ticks.id, offset: 0, length: 2 })))
        ).toMatchObject({ offset: 0, end: 6, text: '✓ a\n' })

        expect(
          yield* failure(
            RunFileStore.use(store => store.readText({ workspaceId: b.workspaceId, runId: runB }, { fileId: log.id }))
          )
        ).toBeInstanceOf(ApplicationNotFoundError)
        expect(yield* failure(RunFileStore.use(store => store.readText(fromA, { fileId: pdf.id })))).toMatchObject({
          code: 'run_file_not_text'
        })
      })
  )

  it.live('discards an uploading file when its Run settles, freeing its bytes and queueing its object', () =>
    Effect.gen(function* () {
      const before = yield* usage(workspaceA)
      const { file } = yield* run(slot(scope(a, settlingRunA), { name: 'unfinished', bytes: text('half') }))

      yield* run(RunFileStore.use(store => store.discardOpen(settlingRunA)))

      const row = yield* stored(file.id)

      expect(row?.status).toBe('rejected')
      expect((yield* usage(workspaceA)).run_file).toEqual(before.run_file)
      expect(yield* queued(row?.objectKey ?? '')).toHaveLength(1)
    })
  )

  const day = 24 * 60 * 60 * 1000

  /** Settles the Workspace's Runs 8 and 6 days ago, each with an available evidence file and a checkpoint file. */
  const settledFiles = (workspaceId: string) =>
    run(
      KitmanDb.use(kitman =>
        Effect.gen(function* () {
          const now = wallClockMillis()
          const files = []

          for (const days of [8, 6]) {
            const runId = `${workspaceId}-${days}-days`

            yield* kitman
              .update(runs)
              .set({ status: 'completed', completedAt: toDate(now - days * day) })
              .where(eq(runs.id, runId))

            for (const purpose of ['evidence', 'checkpoint'] as const) {
              const file = {
                id: `${runId}-${purpose}`,
                workspaceId,
                runId,
                step: 'screenshots',
                madeBy: 'program' as const,
                purpose,
                name: `${purpose}.txt`,
                contentType: 'text/plain',
                kind: 'text' as const,
                byteSize: 10,
                sha256: sha256(text(purpose)),
                status: 'available' as const,
                objectKey: `workspaces/${workspaceId}/runs/${runId}/files/${purpose}`,
                slotExpiresAt: toDate(now)
              }

              yield* kitman.insert(runFiles).values(file)
              yield* kitman.transaction(tx =>
                useStorage(tx, {
                  workspaceId,
                  purpose: purpose === 'checkpoint' ? 'checkpoint' : 'run_file',
                  bytes: file.byteSize
                })
              )
              files.push(file)
            }
          }

          return files
        })
      )
    )

  const statuses = (workspaceId: string) =>
    run(
      KitmanDb.use(kitman =>
        kitman
          .select({ id: runFiles.id, status: runFiles.status, reason: runFiles.reason, removedAt: runFiles.removedAt })
          .from(runFiles)
          .where(eq(runFiles.workspaceId, workspaceId))
          .orderBy(runFiles.id)
      )
    )

  const disposeOf = (workspaceId: string) =>
    run(
      Effect.flatMap(Effect.all([KitmanDb, ObjectStorage]), ([kitman, objects]) =>
        disposeStorage(kitman, objects, { now: toDate(wallClockMillis() + 1000), workspaceId })
      )
    )

  it.live(
    'expires, with retention of 7 days, the evidence file of a Run settled 8 days ago, and frees its bytes; not one settled 6 days ago, nor a checkpoint file',
    () =>
      Effect.gen(function* () {
        yield* settledFiles(expiring)

        const saved = yield* run(RunFileStore.use(store => store.retain(expiring, 7)))

        expect(saved).toMatchObject({ runFileRetentionDays: 7, willExpire: 1 })

        yield* run(RunFileStore.use(store => store.expire))

        expect(yield* queued(`workspaces/${expiring}/runs/${expiring}-8-days/files/evidence`)).toHaveLength(1)

        yield* disposeOf(expiring)

        expect(yield* statuses(expiring)).toEqual([
          { id: `${expiring}-6-days-checkpoint`, status: 'available', reason: null, removedAt: null },
          { id: `${expiring}-6-days-evidence`, status: 'available', reason: null, removedAt: null },
          { id: `${expiring}-8-days-checkpoint`, status: 'available', reason: null, removedAt: null },
          { id: `${expiring}-8-days-evidence`, status: 'expired', reason: 'retention', removedAt: expect.any(Date) }
        ])
        expect(yield* usage(expiring)).toMatchObject({
          run_file: { usedBytes: 10 },
          checkpoint: { usedBytes: 20 }
        })
        expect(yield* run(RunFileStore.use(store => store.storage(expiring)))).toMatchObject({
          usedBytes: 30,
          byPurpose: { runFile: 10, taskAsset: 0, checkpoint: 20 },
          runFileRetentionDays: 7
        })
      })
  )

  it.live("leaves Workspace B's files of a Run settled 8 days ago alone while Workspace A keeps them 7 days", () =>
    Effect.gen(function* () {
      yield* settledFiles(keeping)
      yield* run(RunFileStore.use(store => store.retain(expiring, 7)))
      yield* run(RunFileStore.use(store => store.retain(keeping, 30)))
      yield* run(RunFileStore.use(store => store.expire))
      yield* disposeOf(keeping)

      expect((yield* statuses(keeping)).map(file => file.status)).toEqual([
        'available',
        'available',
        'available',
        'available'
      ])
    })
  )

  it.live('expires nothing once retention is unset', () =>
    Effect.gen(function* () {
      yield* settledFiles(unset)
      yield* run(RunFileStore.use(store => store.retain(unset, 1)))

      expect(yield* run(RunFileStore.use(store => store.retain(unset, null)))).toMatchObject({
        runFileRetentionDays: null,
        willExpire: 0
      })

      yield* run(RunFileStore.use(store => store.expire))
      yield* disposeOf(unset)

      expect((yield* statuses(unset)).map(file => file.status)).toEqual([
        'available',
        'available',
        'available',
        'available'
      ])
    })
  )

  const removedRun = { workspaceId: removing, runId: `${removing}-6-days` }

  it.live(
    "removes a file for the person who asked, keeping who and when through its disposal, and tells the Run's page",
    () =>
      Effect.gen(function* () {
        yield* settledFiles(removing)

        const fileId = `${removing}-6-days-evidence`
        const before = yield* usage(removing)

        const removed = yield* run(
          RunFileStore.use(store => store.remove(removedRun, { fileId, by: remover.id, note: 'retention' }))
        )

        expect(removed).toMatchObject({ status: 'removing', removedBy: remover.name, reason: 'retention' })
        expect(yield* queued(`workspaces/${removing}/runs/${removing}-6-days/files/evidence`)).toHaveLength(1)

        yield* disposeOf(removing)

        const listed = yield* run(RunFileStore.use(store => store.list(removedRun, {})))

        expect(listed).toEqual([
          expect.objectContaining({
            id: fileId,
            status: 'removed',
            removedBy: remover.name,
            removedAt: removed.removedAt,
            reason: 'retention'
          })
        ])
        expect((yield* usage(removing)).run_file.usedBytes).toBe(before.run_file.usedBytes - 10)

        const announced = yield* run(
          KitmanDb.use(kitman =>
            kitman
              .select({ data: liveEvents.dataJson })
              .from(liveEvents)
              .where(and(eq(liveEvents.workspaceId, removing), eq(liveEvents.subject, `run:${removedRun.runId}`)))
          )
        )

        expect(announced.map(event => event.data)).toContainEqual(
          expect.objectContaining({ runFileId: fileId, status: 'removed' })
        )
      })
  )

  it.live("answers a checkpoint file, another Run's file and a file already removed as not found", () =>
    Effect.gen(function* () {
      const remove = (fileId: string) =>
        failure(RunFileStore.use(store => store.remove(removedRun, { fileId, by: remover.id })))

      expect(yield* remove(`${removing}-6-days-checkpoint`)).toBeInstanceOf(ApplicationNotFoundError)
      expect(yield* remove(`${removing}-8-days-evidence`)).toBeInstanceOf(ApplicationNotFoundError)
      expect(yield* remove(`${removing}-6-days-evidence`)).toBeInstanceOf(ApplicationNotFoundError)

      expect((yield* statuses(removing)).map(file => [file.id, file.status])).toEqual([
        [`${removing}-6-days-checkpoint`, 'available'],
        [`${removing}-6-days-evidence`, 'removed'],
        [`${removing}-8-days-checkpoint`, 'available'],
        [`${removing}-8-days-evidence`, 'available']
      ])
    })
  )
})
