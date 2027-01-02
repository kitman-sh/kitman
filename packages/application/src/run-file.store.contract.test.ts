import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, RunFileRefused } from '@kitman/core'
import { makeCompression } from '@kitman/core/compression'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  liveEvents,
  organizations,
  repoBindings,
  runFiles,
  runnerReplicas,
  runners,
  runs,
  runVerifications,
  stepAttempts,
  storageDisposals,
  teams,
  users,
  verificationEvidence,
  workspaceStorage,
  workUnits
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { and, eq, inArray, like } from 'drizzle-orm'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Path from 'effect/Path'
import * as Redacted from 'effect/Redacted'
import * as Stream from 'effect/Stream'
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
  const roomRunA = `${id}-run-a-room`
  const pageRunA = `${id}-run-a-page`
  const runB = `${id}-run-b`
  const expiring = `${id}-expiring`
  const keeping = `${id}-keeping`
  const unset = `${id}-unset`
  const removing = `${id}-removing`
  const counting = `${id}-counting`
  const full = `${id}-full`
  const racing = `${id}-racing`
  const lapsed = `${id}-lapsed`
  const crowded = `${id}-crowded`
  const remover = { id: `${id}-remover`, name: 'Ana Ruiz' }

  let a: Seeded
  let b: Seeded
  let fullWorkspace: Seeded
  let racingWorkspace: Seeded
  let lapsedWorkspace: Seeded
  let crowdedWorkspace: Seeded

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
        a = yield* seedWorkspace(workspaceA, [
          runA,
          settlingRunA,
          crowdedRunA,
          racingRunA,
          quotaRunA,
          roomRunA,
          pageRunA
        ])
        b = yield* seedWorkspace(workspaceB, [runB])

        for (const workspaceId of [expiring, keeping, unset, removing, counting])
          yield* seedWorkspace(workspaceId, [`${workspaceId}-8-days`, `${workspaceId}-6-days`])

        fullWorkspace = yield* seedWorkspace(full, [`${full}-finished`, `${full}-checking`])
        racingWorkspace = yield* seedWorkspace(racing, [`${racing}-finished`, `${racing}-later`, `${racing}-checking`])
        lapsedWorkspace = yield* seedWorkspace(lapsed, [`${lapsed}-finished`, `${lapsed}-checking`])
        crowdedWorkspace = yield* seedWorkspace(crowded, [
          `${crowded}-finished`,
          ...Array.from({ length: 8 }, (_, index) => `${crowded}-checking-${index}`)
        ])

        yield* KitmanDb.use(kitman => kitman.insert(users).values({ ...remover, email: `${remover.id}@example.test` }))
      })
    )
  )

  afterAll(() =>
    runtime
      .runPromise(
        KitmanDb.use(kitman =>
          Effect.gen(function* () {
            const workspaces = [
              workspaceA,
              workspaceB,
              expiring,
              keeping,
              unset,
              removing,
              full,
              racing,
              lapsed,
              crowded,
              counting
            ]

            yield* kitman.delete(runFiles).where(inArray(runFiles.workspaceId, workspaces))
            yield* kitman.delete(storageDisposals).where(inArray(storageDisposals.workspaceId, workspaces))
            yield* kitman.delete(workspaceStorage).where(inArray(workspaceStorage.workspaceId, workspaces))
            yield* kitman.delete(stepAttempts).where(inArray(stepAttempts.workspaceId, workspaces))
            yield* kitman.delete(workUnits).where(inArray(workUnits.workspaceId, workspaces))
            yield* kitman.delete(runs).where(inArray(runs.workspaceId, workspaces))
            yield* kitman.delete(verificationEvidence).where(inArray(verificationEvidence.workspaceId, workspaces))
            yield* kitman.delete(repoBindings).where(inArray(repoBindings.workspaceId, workspaces))
            yield* kitman.delete(teams).where(inArray(teams.organizationId, workspaces))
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

  it.live(
    "reads a Run's file room under its live lease, leaving room for refused files, and refuses a stale lease",
    () =>
      Effect.gen(function* () {
        const objects = Layer.succeed(ObjectStorage)(yield* run(ObjectStorage.use(storage => Effect.succeed(storage))))

        const fiveFiles = ManagedRuntime.make(
          Layer.merge(
            runFileStoreLayer({ maxFileBytes: 2 * 1024 ** 3, maxFilesPerRun: 5 }).pipe(
              Layer.provide(
                Layer.mergeAll(db, objects, Layer.succeed(WorkspaceStorage)(makeWorkspaceStorage(quotaBytes)))
              )
            ),
            objects
          )
        )

        const inFiveFiles = <A, E>(effect: Effect.Effect<A, E, ObjectStorage | RunFileStore>) =>
          Effect.promise(() => fiveFiles.runPromiseExit(effect))

        const live = scope(a, roomRunA)
        const stale = { ...live, lease: { ...live.lease, fencingToken: '0' } }

        const kept = (name: string) =>
          Effect.gen(function* () {
            const bytes = text(name)
            const slotted = yield* slot(live, { name, bytes })

            if (slotted.upload?.kind !== 'single') return yield* Effect.die('a small file uploads in one PUT')
            yield* upload(slotted.upload.url, bytes)

            return yield* RunFileStore.use(store => store.complete(live, { fileId: slotted.file.id }))
          })

        const keptOne = yield* inFiveFiles(kept('kept-one.txt'))
        const keptTwo = yield* inFiveFiles(kept('kept-two.txt'))

        const refusedJson = yield* inFiveFiles(
          slot(live, { name: 'refused.json', bytes: text('{}') }, { contentType: 'application/json' })
        )

        const room = yield* inFiveFiles(RunFileStore.use(store => store.leasedFileRoom(live)))
        const fencedOut = yield* inFiveFiles(RunFileStore.use(store => store.leasedFileRoom(stale)))

        yield* Effect.promise(() => fiveFiles.dispose())

        expect([keptOne, keptTwo].map(exit => (Exit.isSuccess(exit) ? exit.value.status : exit.cause))).toEqual([
          'available',
          'available'
        ])
        const refusal = Exit.isFailure(refusedJson) ? Cause.squash(refusedJson.cause) : refusedJson.value

        expect(refusal).toBeInstanceOf(RunFileRefused)
        expect(refusal).toMatchObject({ reason: 'type' })
        expect(
          yield* run(
            KitmanDb.use(kitman =>
              kitman
                .select({ name: runFiles.name, status: runFiles.status })
                .from(runFiles)
                .where(eq(runFiles.runId, roomRunA))
            )
          ).pipe(Effect.map(rows => rows.toSorted((x, y) => x.name.localeCompare(y.name))))
        ).toEqual([
          { name: 'kept-one.txt', status: 'available' },
          { name: 'kept-two.txt', status: 'available' },
          { name: 'refused.json', status: 'refused' }
        ])
        expect(room).toEqual(Exit.succeed(3))
        expect(Exit.isFailure(fencedOut) && Cause.squash(fencedOut.cause)).toMatchObject({ code: 'stale_lease' })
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

  /** `content` as Compression's framed zstd, in frames of `frameBytes`. */
  const framed = (content: Uint8Array, frameBytes: number) =>
    Effect.map(
      Stream.runCollect(makeCompression().zstd.compressFramed({ frameBytes })(Stream.make(content))),
      chunks => {
        const joined = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0))
        let at = 0

        for (const chunk of chunks) {
          joined.set(chunk, at)
          at += chunk.byteLength
        }

        return joined
      }
    )

  it.live('keeps a zstd log counting its stored bytes, and reads its content at any offset, in the middle too', () =>
    Effect.gen(function* () {
      const content = Array.from(
        { length: 20_000 },
        (_, line) => `line ${line} [Vue warn]: Failed to resolve UButton\n`
      )

      const raw = text(content.join(''))
      const stored = yield* framed(raw, 64 * 1024)
      const before = yield* usage(workspaceA)
      const encoded = { contentType: 'text/x-log', encoding: 'zstd' as const, contentBytes: raw.byteLength }

      const { file, upload: slotUpload } = yield* run(
        slot(scope(a, runA), { name: 'quality.log', bytes: stored }, encoded)
      )

      if (slotUpload?.kind !== 'single') return expect.fail('A small file uploads in one PUT')
      yield* run(upload(slotUpload.url, stored, 'text/x-log'))

      const kept = yield* run(RunFileStore.use(store => store.complete(scope(a, runA), { fileId: file.id })))

      expect(kept).toMatchObject({ status: 'available', byteSize: stored.byteLength, ...encoded })
      expect(stored.byteLength * 10).toBeLessThan(raw.byteLength)
      expect((yield* usage(workspaceA)).run_file.usedBytes).toBe(before.run_file.usedBytes + stored.byteLength)

      const fromA = { workspaceId: a.workspaceId, runId: runA }
      const middle = content.slice(0, 12_345).join('').length

      const read = (input: { readonly offset?: number; readonly length?: number }) =>
        run(RunFileStore.use(store => store.readText(fromA, { fileId: file.id, ...input })))

      expect(yield* read({ offset: middle, length: content[12_345]?.length ?? 0 })).toMatchObject({
        offset: middle,
        text: content[12_345],
        file: { byteSize: stored.byteLength, contentBytes: raw.byteLength, encoding: 'zstd' }
      })
      expect(yield* read({ length: 100 })).toMatchObject({
        end: raw.byteLength,
        text: expect.stringMatching(/line 19999 .*\n$/u)
      })
    })
  )

  it.live('rejects a file said to be zstd whose bytes are not', () =>
    Effect.gen(function* () {
      const bytes = text('plain text, not zstd')
      const encoded = { contentType: 'text/x-log', encoding: 'zstd' as const, contentBytes: 100 }
      const { file, upload: slotUpload } = yield* run(slot(scope(a, runA), { name: 'fake.log', bytes }, encoded))

      if (slotUpload?.kind === 'single') yield* run(upload(slotUpload.url, bytes, 'text/x-log'))

      expect((yield* run(RunFileStore.use(store => store.complete(scope(a, runA), { fileId: file.id })))).status).toBe(
        'rejected'
      )
    })
  )

  it.live(
    'says where the counted Run File bytes are, child Runs and unfinished uploads apart, refused and expired ones left out',
    () =>
      Effect.gen(function* () {
        const parent = `${counting}-8-days`
        const child = `${counting}-6-days`
        const now = toDate(wallClockMillis())

        const file = (
          runId: string,
          name: string,
          status: 'available' | 'uploading' | 'refused' | 'expired',
          byteSize: number
        ) => ({
          id: `${runId}-${name}`,
          workspaceId: counting,
          runId,
          step: 'checks',
          madeBy: 'check' as const,
          name,
          contentType: 'text/x-log',
          kind: 'text' as const,
          byteSize,
          sha256: sha256(text(name)),
          status,
          objectKey: `workspaces/${counting}/runs/${runId}/files/${name}`,
          slotExpiresAt: now
        })

        yield* run(
          KitmanDb.use(kitman =>
            Effect.all([
              kitman.update(runs).set({ parentRunId: parent }).where(eq(runs.id, child)),
              kitman
                .insert(runFiles)
                .values([
                  file(parent, 'test.log', 'available', 100),
                  file(child, 'platform-quality.log', 'available', 300),
                  file(child, 'baseline-test.log', 'available', 200),
                  file(child, 'rerun-test.log', 'uploading', 50),
                  file(child, 'vitest-junit.xml', 'refused', 7_000),
                  file(parent, 'old.log', 'expired', 9_000)
                ])
            ])
          )
        )

        expect((yield* run(RunFileStore.use(store => store.storage(counting)))).runFiles).toEqual({
          topLevelRuns: { files: 1, bytes: 100 },
          childRuns: { files: 2, bytes: 500 },
          uploading: { files: 1, bytes: 50 }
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
        // The expired file stops counting before its object is deleted.
        expect((yield* usage(expiring)).run_file.usedBytes).toBe(10)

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

  it.live('keeps a new check log past the quota by pruning the older check log of a finished Run', () =>
    Effect.gen(function* () {
      const finishedRun = `${full}-finished`
      const oldLog = `${finishedRun}-test-log`

      yield* run(
        KitmanDb.use(kitman =>
          Effect.gen(function* () {
            const now = wallClockMillis()

            yield* kitman
              .update(runs)
              .set({ status: 'failed', completedAt: toDate(now - day) })
              .where(eq(runs.id, finishedRun))
            yield* kitman.insert(runFiles).values({
              id: oldLog,
              workspaceId: full,
              runId: finishedRun,
              step: 'verify',
              madeBy: 'check',
              name: 'test.log',
              contentType: 'text/x-log',
              kind: 'text',
              byteSize: quotaBytes - 4,
              sha256: sha256(text('old log')),
              status: 'available',
              objectKey: `workspaces/${full}/runs/${finishedRun}/files/test-log`,
              slotExpiresAt: toDate(now - day)
            })
            yield* kitman.transaction(tx =>
              useStorage(tx, { workspaceId: full, purpose: 'run_file', bytes: quotaBytes - 4 })
            )
          })
        )
      )

      const kept = yield* run(
        Effect.exit(
          slot(
            scope(fullWorkspace, `${full}-checking`),
            { name: 'test.log', bytes: text('FAIL sum.test.ts') },
            { step: 'verify', madeBy: 'check', contentType: 'text/x-log' }
          )
        )
      )

      expect(Exit.isSuccess(kept) ? kept.value.file.status : kept.cause).toBe('uploading')
      expect((yield* stored(oldLog))?.status).not.toBe('available')
    })
  )

  it.live('expires a pruned check log once its object is deleted, freeing its bytes only once', () =>
    Effect.gen(function* () {
      const oldLog = `${full}-finished-test-log`
      const before = yield* usage(full)

      yield* run(
        KitmanDb.use(kitman =>
          ObjectStorage.use(objects =>
            disposeStorage(kitman, objects, { now: toDate(wallClockMillis()), workspaceId: full })
          )
        )
      )

      expect(yield* stored(oldLog)).toMatchObject({ status: 'expired', reason: 'pruned' })
      expect(yield* usage(full)).toEqual(before)
    })
  )

  it.live('prunes nothing when the files of finished Runs would not make room', () =>
    Effect.gen(function* () {
      const finishedRun = `${full}-finished`
      const smallLog = `${finishedRun}-lint-log`
      const held = yield* usage(full)

      const room =
        quotaBytes -
        Object.values(held).reduce((sum, { usedBytes, reservedBytes }) => sum + usedBytes + reservedBytes, 0)

      yield* run(
        KitmanDb.use(kitman =>
          Effect.gen(function* () {
            yield* kitman.insert(runFiles).values({
              id: smallLog,
              workspaceId: full,
              runId: finishedRun,
              step: 'verify',
              madeBy: 'check',
              name: 'lint.log',
              contentType: 'text/x-log',
              kind: 'text',
              byteSize: 4,
              sha256: sha256(text('lint')),
              status: 'available',
              objectKey: `workspaces/${full}/runs/${finishedRun}/files/lint-log`,
              slotExpiresAt: toDate(wallClockMillis() - day)
            })
            yield* kitman.transaction(tx => useStorage(tx, { workspaceId: full, purpose: 'task_asset', bytes: room }))
          })
        )
      )

      const refused = yield* failure(
        slot(
          scope(fullWorkspace, `${full}-checking`),
          { name: 'big.log', bytes: new Uint8Array(0) },
          { step: 'verify', madeBy: 'check', contentType: 'text/x-log', byteSize: 8, sha256: sha256(text('big')) }
        )
      )

      expect(refused).toMatchObject({ reason: 'quota' })
      expect((yield* stored(smallLog))?.status).toBe('available')
    })
  )

  /** Settles `runId` `daysAgo` and keeps on it, as a check would, an available log of `byteSize` bytes. */
  const finishedLog = (
    workspaceId: string,
    runId: string,
    log: { readonly id: string; readonly byteSize: number; readonly daysAgo: number }
  ) =>
    run(
      KitmanDb.use(kitman =>
        Effect.gen(function* () {
          const now = wallClockMillis()

          yield* kitman
            .update(runs)
            .set({ status: 'failed', completedAt: toDate(now - log.daysAgo * day) })
            .where(eq(runs.id, runId))
          yield* kitman.insert(runFiles).values({
            id: log.id,
            workspaceId,
            runId,
            step: 'verify',
            madeBy: 'check',
            name: `${log.id}.log`,
            contentType: 'text/x-log',
            kind: 'text',
            byteSize: log.byteSize,
            sha256: sha256(text(log.id)),
            status: 'available',
            objectKey: `workspaces/${workspaceId}/runs/${runId}/files/${log.id}`,
            slotExpiresAt: toDate(now - log.daysAgo * day)
          })
          yield* kitman.transaction(tx => useStorage(tx, { workspaceId, purpose: 'run_file', bytes: log.byteSize }))
        })
      )
    )

  const checkLog = (seeded: Seeded, runId: string) =>
    slot(
      scope(seeded, runId),
      { name: 'test.log', bytes: text('FAIL sum.test.ts') },
      { step: 'verify', madeBy: 'check', contentType: 'text/x-log' }
    ).pipe(
      Effect.map(kept => kept.file.status),
      Effect.catch(refused => Effect.succeed(refused))
    )

  it.live('keeps a check log when another pruning takes the file it chose, pruning the next oldest instead', () =>
    Effect.gen(function* () {
      const older = `${racing}-older`
      const newer = `${racing}-newer`

      yield* finishedLog(racing, `${racing}-finished`, { id: older, byteSize: quotaBytes / 2, daysAgo: 2 })
      yield* finishedLog(racing, `${racing}-later`, { id: newer, byteSize: quotaBytes / 2, daysAgo: 1 })

      // Another slot's pruning holds the oldest log, then commits taking it and the room it freed.
      const { racingSlot } = yield* run(
        KitmanDb.use(kitman =>
          kitman.transaction(tx =>
            Effect.gen(function* () {
              yield* tx.select({ id: runFiles.id }).from(runFiles).where(eq(runFiles.id, older)).for('update')

              const racingSlot = runtime.runPromise(checkLog(racingWorkspace, `${racing}-checking`))

              yield* Effect.sleep('500 millis')
              yield* tx.update(runFiles).set({ status: 'removing', reason: 'pruned' }).where(eq(runFiles.id, older))

              return { racingSlot }
            })
          )
        )
      )

      expect(yield* Effect.promise(() => racingSlot)).toBe('uploading')
      expect(yield* stored(newer)).toMatchObject({ status: 'removing', reason: 'pruned' })
    })
  )

  it.live('keeps every check log of many uploads at once on a full Workspace, each pruning a log of its own', () =>
    Effect.gen(function* () {
      const uploads = 8
      const logBytes = quotaBytes / uploads
      const oldLogs = Array.from({ length: uploads }, (_, index) => `${crowded}-old-${index}`)

      for (const [index, log] of oldLogs.entries())
        yield* finishedLog(crowded, `${crowded}-finished`, { id: log, byteSize: logBytes, daysAgo: 1 + index })

      const uploading = () =>
        Effect.all(
          Array.from({ length: uploads }, (_, index) =>
            Effect.promise(() =>
              runtime.runPromise(
                slot(
                  scope(crowdedWorkspace, `${crowded}-checking-${index}`),
                  { name: `check-${index}.log`, bytes: new Uint8Array(0) },
                  {
                    step: 'verify',
                    madeBy: 'check',
                    contentType: 'text/x-log',
                    byteSize: logBytes,
                    sha256: sha256(text(`check ${index}`))
                  }
                ).pipe(
                  Effect.map(slotted => slotted.file.status),
                  Effect.catch(refused => Effect.succeed(refused))
                )
              )
            )
          ),
          { concurrency: 'unbounded' }
        )

      // The oldest log held until every upload, finding the Workspace full, waits to prune it.
      const { kept } = yield* run(
        KitmanDb.use(kitman =>
          kitman.transaction(tx =>
            Effect.gen(function* () {
              yield* tx
                .select({ id: runFiles.id })
                .from(runFiles)
                .where(eq(runFiles.id, `${crowded}-old-0`))
                .for('update')

              const kept = runtime.runPromise(uploading())

              yield* Effect.sleep('500 millis')

              return { kept }
            })
          )
        )
      ).pipe(Effect.flatMap(({ kept }) => Effect.promise(() => kept).pipe(Effect.map(kept => ({ kept })))))

      expect(kept).toEqual(Array.from({ length: uploads }, () => 'uploading'))

      for (const log of oldLogs) expect(yield* stored(log)).toMatchObject({ status: 'removing', reason: 'pruned' })

      expect((yield* usage(crowded)).run_file).toEqual({ usedBytes: 0, reservedBytes: quotaBytes })
    })
  )

  it.live('keeps a new check log past the quota by freeing the bytes of a log retention expired, once', () =>
    Effect.gen(function* () {
      const lapsedLog = `${lapsed}-lapsed`

      yield* finishedLog(lapsed, `${lapsed}-finished`, { id: lapsedLog, byteSize: quotaBytes, daysAgo: 8 })
      yield* run(RunFileStore.use(store => store.retain(lapsed, 7)))
      yield* run(RunFileStore.use(store => store.expire))

      expect(yield* stored(lapsedLog)).toMatchObject({ status: 'removing', reason: 'retention' })
      expect(yield* run(checkLog(lapsedWorkspace, `${lapsed}-checking`))).toBe('uploading')

      const held = yield* usage(lapsed)

      expect(held.run_file).toEqual({ usedBytes: 0, reservedBytes: text('FAIL sum.test.ts').byteLength })

      yield* disposeOf(lapsed)

      expect(yield* stored(lapsedLog)).toMatchObject({ status: 'expired', reason: 'retention' })
      expect(yield* usage(lapsed)).toEqual(held)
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
        expect((yield* usage(removing)).run_file.usedBytes).toBe(before.run_file.usedBytes - 10)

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

  /** An available file of `runId`, kept as a program keeps one. */
  const kept = (runId: string, file: { readonly name: string; readonly bytes: Uint8Array }, contentType: string) =>
    Effect.gen(function* () {
      const slotted = yield* run(slot(scope(a, runId), file, { contentType }))

      if (slotted.upload?.kind !== 'single') return expect.fail('A small file uploads in one PUT')
      yield* run(upload(slotted.upload.url, file.bytes, contentType))

      return yield* run(RunFileStore.use(store => store.complete(scope(a, runId), { fileId: slotted.file.id })))
    })

  const sectionsOf = (runId: string, fileId: string) =>
    RunFileStore.use(store => store.pageSections({ workspaceId: a.workspaceId, runId }, { fileId }))

  const designPage = text(`<!doctype html><title>Design</title>
    <section id="list"><h2>List</h2></section>
    <section id="detail"><p>Now with <b data-changed>totals</b></p></section>
    <section id="list"><h2>List, empty</h2></section>
    <section id="settings" data-changed><h2>Settings</h2></section>`)

  it.live("reads an HTML file's section ids in order, repeats kept, and which of them changed", () =>
    Effect.gen(function* () {
      const page = yield* kept(runA, { name: 'design.html', bytes: designPage }, 'text/html')

      expect(yield* run(sectionsOf(runA, page.id))).toEqual({
        page: true,
        ids: ['list', 'detail', 'list', 'settings'],
        changed: ['detail', 'settings']
      })
    })
  )

  it.live('says a PNG is no page', () =>
    Effect.gen(function* () {
      const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)
      const image = yield* kept(runA, { name: 'design.png', bytes: png }, 'image/png')

      expect(yield* run(sectionsOf(runA, image.id))).toEqual({ page: false })
    })
  )

  it.live("reads the page of a Run below, and refuses an unrelated Run's, one above it and another Workspace's", () =>
    Effect.gen(function* () {
      const setParent = (runId: string, parentRunId: string | null) =>
        run(KitmanDb.use(kitman => kitman.update(runs).set({ parentRunId }).where(eq(runs.id, runId))))

      const page = yield* kept(pageRunA, { name: 'design.html', bytes: designPage }, 'text/html')
      const unrelated = yield* failure(sectionsOf(runA, page.id))

      expect(unrelated).toBeInstanceOf(ApplicationError)
      expect(unrelated).toMatchObject({
        code: 'run_file_not_found',
        message: `Neither this Run nor a Run below it has a Run File "${page.id}"`
      })

      yield* setParent(pageRunA, quotaRunA)
      yield* setParent(quotaRunA, runA)

      expect(yield* run(sectionsOf(runA, page.id))).toMatchObject({ page: true, changed: ['detail', 'settings'] })

      const above = yield* kept(runA, { name: 'above.html', bytes: designPage }, 'text/html')

      expect(yield* failure(sectionsOf(pageRunA, above.id))).toMatchObject({ code: 'run_file_not_found' })
      expect(
        yield* failure(
          RunFileStore.use(store =>
            store.pageSections({ workspaceId: b.workspaceId, runId: runB }, { fileId: page.id })
          )
        )
      ).toMatchObject({ code: 'run_file_not_found' })

      yield* setParent(pageRunA, null)
      yield* setParent(quotaRunA, null)
    })
  )

  it.live('refuses a file no longer available, saying why, and a page too large to read', () =>
    Effect.gen(function* () {
      const page = yield* kept(runA, { name: 'gone.html', bytes: designPage }, 'text/html')

      const refusedOnce = (row: Partial<typeof runFiles.$inferInsert>) =>
        Effect.andThen(
          run(KitmanDb.use(kitman => kitman.update(runFiles).set(row).where(eq(runFiles.id, page.id)))),
          failure(sectionsOf(runA, page.id))
        )

      expect(yield* refusedOnce({ status: 'expired', reason: 'retention' })).toMatchObject({
        code: 'run_file_unavailable',
        message: 'Run File "gone.html" expired with the Workspace\'s retention for Run Files.'
      })
      expect(yield* refusedOnce({ status: 'removed', reason: null, removedBy: remover.id })).toMatchObject({
        code: 'run_file_unavailable',
        message: 'Run File "gone.html" was removed.'
      })
      expect(
        yield* refusedOnce({
          status: 'refused',
          reason: 'too_large',
          removedBy: null,
          refusedLimit: 2 * mib,
          refusedActual: 3 * mib
        })
      ).toMatchObject({
        code: 'run_file_unavailable',
        message: expect.stringMatching(/^Kitman did not keep Run File "gone.html": Over .*2 MiB.*: 3 MiB\.$/)
      })
      expect(yield* refusedOnce({ status: 'rejected', reason: 'discarded' })).toMatchObject({
        code: 'run_file_unavailable',
        message: 'Kitman did not keep Run File "gone.html": its Run settled before the upload finished.'
      })
      expect(yield* refusedOnce({ status: 'available', reason: null, byteSize: 33 * mib })).toMatchObject({
        code: 'run_file_page_too_large'
      })

      yield* run(
        KitmanDb.use(kitman =>
          kitman
            .update(runFiles)
            .set({ byteSize: designPage.byteLength, refusedLimit: null, refusedActual: null })
            .where(eq(runFiles.id, page.id))
        )
      )
    })
  )

  it.live('reads a compressed page, and refuses one that decompresses past the cap whatever size it declared', () =>
    Effect.gen(function* () {
      const compressedPage = (name: string, content: Uint8Array) =>
        Effect.gen(function* () {
          const stored = yield* framed(content, mib)
          const page = yield* kept(runA, { name, bytes: stored }, 'text/html')

          yield* run(
            KitmanDb.use(kitman =>
              kitman.update(runFiles).set({ encoding: 'zstd', contentBytes: 100 }).where(eq(runFiles.id, page.id))
            )
          )

          return page
        })

      const small = yield* compressedPage('small.html', designPage)
      const swollen = yield* compressedPage('swollen.html', text(' '.repeat(33 * mib)))

      expect(yield* run(sectionsOf(runA, small.id))).toMatchObject({ page: true, changed: ['detail', 'settings'] })
      expect(yield* failure(sectionsOf(runA, swollen.id))).toMatchObject({ code: 'run_file_page_too_large' })
    })
  )

  it.live(
    'keeps check-produced JUnit XML and JSON compressed, and streams them decompressed via readContentStream',
    () =>
      Effect.gen(function* () {
        const xml =
          '<testsuite name="vitest"><testcase classname="a" name="b"><failure message="boom" /></testcase></testsuite>\n'

        const rawXml = text(xml)
        const storedXml = yield* framed(rawXml, 64)

        const slotted = yield* run(
          slot(
            scope(a, runA),
            { name: 'vitest-junit.xml', bytes: storedXml },
            {
              madeBy: 'check',
              contentType: 'application/xml',
              encoding: 'zstd' as const,
              contentBytes: rawXml.byteLength
            }
          )
        )

        if (slotted.upload?.kind !== 'single') return expect.fail('A small XML file uploads in one PUT')
        yield* run(upload(slotted.upload.url, storedXml, 'application/xml'))

        const kept = yield* run(RunFileStore.use(store => store.complete(scope(a, runA), { fileId: slotted.file.id })))

        expect(kept).toMatchObject({
          status: 'available',
          kind: 'text',
          contentType: 'application/xml',
          encoding: 'zstd'
        })

        const opened = yield* run(
          RunFileStore.use(store =>
            store.readContentStream({ workspaceId: a.workspaceId, runId: runA }, { fileId: kept.id })
          )
        )

        const body = yield* run(Stream.mkUint8Array(opened.stream))

        expect(new TextDecoder().decode(body)).toBe(xml)
      })
  )

  it.live('searches compressed Run Files across Runs by text or regex with filters, pagination, and team gating', () =>
    Effect.gen(function* () {
      const raw = text('ok line 1\nFAIL: needle-1004 in suite A\nFAIL: needle-1004 in suite B\n')
      const stored = yield* framed(raw, 32)

      const slotted = yield* run(
        slot(
          scope(a, runA),
          { name: 'searchable-check.log', bytes: stored },
          { madeBy: 'check', contentType: 'text/x-log', encoding: 'zstd' as const, contentBytes: raw.byteLength }
        )
      )

      if (slotted.upload?.kind !== 'single') return expect.fail('A small log uploads in one PUT')
      yield* run(upload(slotted.upload.url, stored, 'text/x-log'))
      const kept = yield* run(RunFileStore.use(store => store.complete(scope(a, runA), { fileId: slotted.file.id })))

      yield* run(
        KitmanDb.use(kitman => kitman.update(runFiles).set({ verificationAttempt: 2 }).where(eq(runFiles.id, kept.id)))
      )

      const page = yield* run(
        RunFileStore.use(store =>
          store.search({
            workspaceId: a.workspaceId,
            readable: () => Effect.succeed(true),
            q: 'needle-\\d+',
            mode: 'regex',
            runId: runA,
            name: 'searchable-check.log',
            limit: 1
          })
        )
      )

      expect(page.matches).toHaveLength(1)
      expect(page.matches[0]).toMatchObject({
        file: { id: kept.id, name: 'searchable-check.log', verificationAttempt: 2 },
        run: { id: runA, loopId: 'run-files-contract' },
        lineNumber: 2,
        line: 'FAIL: needle-1004 in suite A',
        link: `/runs/${encodeURIComponent(runA)}?tab=files&file=${encodeURIComponent(kept.id)}&line=2&offset=10`
      })
      expect(page.hasMore).toBe(true)

      const next = yield* run(
        RunFileStore.use(store =>
          store.search({
            workspaceId: a.workspaceId,
            readable: () => Effect.succeed(true),
            q: 'needle-\\d+',
            mode: 'regex',
            runId: runA,
            name: 'searchable-check.log',
            limit: 1,
            ...(page.nextCursor === undefined ? undefined : { cursor: page.nextCursor })
          })
        )
      )

      expect(next.matches.map(match => [match.lineNumber, match.line])).toEqual([[3, 'FAIL: needle-1004 in suite B']])

      const rest = yield* run(
        RunFileStore.use(store =>
          store.search({
            workspaceId: a.workspaceId,
            readable: () => Effect.succeed(true),
            q: 'needle-\\d+',
            mode: 'regex',
            runId: runA,
            name: 'searchable-check.log',
            limit: 1,
            ...(next.nextCursor === undefined ? undefined : { cursor: next.nextCursor })
          })
        )
      )

      expect(rest).toMatchObject({ matches: [], hasMore: false })

      const denied = yield* run(
        RunFileStore.use(store =>
          store.search({
            workspaceId: a.workspaceId,
            readable: () => Effect.succeed(false),
            q: 'needle-1004',
            runId: runA
          })
        )
      )

      expect(denied.matches).toEqual([])

      const wildcard = yield* run(
        RunFileStore.use(store =>
          store.search({
            workspaceId: a.workspaceId,
            readable: () => Effect.succeed(true),
            q: 'needle-1004',
            runId: runA,
            name: 'searchable_check'
          })
        )
      )

      expect(wildcard.matches).toEqual([])

      const invalid = yield* failure(
        RunFileStore.use(store =>
          store.search({
            workspaceId: a.workspaceId,
            readable: () => Effect.succeed(true),
            q: '[unclosed',
            mode: 'regex'
          })
        )
      )

      expect(invalid).toBeInstanceOf(ApplicationError)
    })
  )

  it.live("holds a search to the deployment's page size and stops between files once its bytes are read", () =>
    Effect.gen(function* () {
      const objects = yield* run(ObjectStorage.use(storage => Effect.succeed(storage)))

      const bounded = ManagedRuntime.make(
        runFileStoreLayer({
          maxFileBytes: 2 * 1024 ** 3,
          maxFilesPerRun: 200,
          search: { pageSize: 1, maxPageSize: 2, scanBytes: 1, scanMillis: 10_000, lineBytes: 1024 }
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              db,
              Layer.succeed(ObjectStorage)(objects),
              Layer.succeed(WorkspaceStorage)(makeWorkspaceStorage(quotaBytes))
            )
          )
        )
      )

      for (const name of ['budget-one.log', 'budget-two.log']) {
        const raw = text(`budget-needle ${name} a\nok\nbudget-needle ${name} b\nbudget-needle ${name} c\n`)
        const stored = yield* framed(raw, 4096)

        const slotted = yield* run(
          slot(
            scope(a, runA),
            { name, bytes: stored },
            { madeBy: 'check', contentType: 'text/x-log', encoding: 'zstd' as const, contentBytes: raw.byteLength }
          )
        )

        if (slotted.upload?.kind !== 'single') return expect.fail('A small log uploads in one PUT')
        yield* run(upload(slotted.upload.url, stored, 'text/x-log'))
        yield* run(RunFileStore.use(store => store.complete(scope(a, runA), { fileId: slotted.file.id })))
      }

      const page = (cursor?: string) =>
        Effect.promise(() =>
          bounded.runPromise(
            RunFileStore.use(store =>
              store.search({
                workspaceId: a.workspaceId,
                readable: () => Effect.succeed(true),
                q: 'budget-needle',
                runId: runA,
                name: 'budget-',
                limit: 1_000_000,
                ...(cursor === undefined ? undefined : { cursor })
              })
            )
          )
        )

      const pages = [yield* page()]

      while (pages.at(-1)?.nextCursor !== undefined) pages.push(yield* page(pages.at(-1)?.nextCursor))
      yield* Effect.promise(() => bounded.dispose())

      expect(pages[0]?.matches).toHaveLength(2)
      expect(pages[1]).toMatchObject({ hasMore: true, stoppedBy: 'bytes' })
      expect(pages[1]?.matches).toHaveLength(1)
      expect(pages.flatMap(each => each.matches.map(match => match.line)).sort()).toEqual(
        ['one', 'two'].flatMap(file => ['a', 'b', 'c'].map(line => `budget-needle budget-${file}.log ${line}`))
      )
    })
  )

  /** A StepAttempt on `runId` whose Work Unit lease ends at `leaseExpiresAt`, and the scope its credential names. */
  const seedAttempt = (runId: string, label: string, status: 'waiting' | 'completed', leaseExpiresAt: Date) =>
    Effect.gen(function* () {
      const attemptId = `${runId}-${label}`
      const now = toDate(wallClockMillis())

      yield* run(
        KitmanDb.use(kitman =>
          Effect.all([
            kitman.insert(stepAttempts).values({
              id: attemptId,
              workspaceId: workspaceA,
              runId,
              stepKey: label,
              sequence: 1,
              required: true,
              attempt: 1,
              // SAFETY: an agent Step's attempt; nothing here reads its manifest.
              inputManifestJson: {} as never,
              // SAFETY: nor its execution.
              executionJson: {} as never,
              status,
              createdAt: now,
              updatedAt: now
            }),
            kitman.insert(workUnits).values({
              id: attemptId,
              workspaceId: workspaceA,
              runId,
              kind: 'agent_step',
              leaseOwnerId: `${workspaceA}-runner`,
              leaseId: `${attemptId}-lease`,
              fencingToken: '1',
              leaseExpiresAt,
              createdAt: now,
              updatedAt: now
            })
          ])
        )
      )

      return {
        workspaceId: workspaceA,
        runId,
        stepAttempt: { stepAttemptId: attemptId, leaseId: `${attemptId}-lease`, fencingToken: '1' }
      } satisfies RunFileScope
    })

  it.live('holds a StepAttempt to its live lease only while it is waiting and the lease has not expired', () =>
    Effect.gen(function* () {
      const now = wallClockMillis()
      const live = yield* seedAttempt(runA, 'live-search', 'waiting', toDate(now + 60_000))
      const settled = yield* seedAttempt(runA, 'settled-search', 'completed', toDate(now + 60_000))
      const lapsedLease = yield* seedAttempt(runA, 'lapsed-search', 'waiting', toDate(now - 1_000))

      yield* run(RunFileStore.use(store => store.requireLive(live)))

      for (const stale of [settled, lapsedLease])
        expect(yield* failure(RunFileStore.use(store => store.requireLive(stale)))).toMatchObject({
          code: 'stale_lease'
        })
    })
  )

  it.live('refuses an encoding the content type is not stored in, and content bytes without an encoding', () =>
    Effect.gen(function* () {
      const bytes = text('not really zstd')

      const png = yield* failure(
        slot(
          scope(a, runA),
          { name: 'encoded.png', bytes },
          { contentType: 'image/png', encoding: 'zstd' as const, contentBytes: 40 }
        )
      )

      const html = yield* failure(
        slot(
          scope(a, runA),
          { name: 'encoded.html', bytes },
          { contentType: 'text/html', encoding: 'zstd' as const, contentBytes: 40 }
        )
      )

      const bare = yield* failure(slot(scope(a, runA), { name: 'bare.txt', bytes }, { contentBytes: 40 }))

      for (const refused of [png, html, bare]) expect(refused).toMatchObject({ code: 'run_file_encoding_invalid' })
      expect(
        yield* run(
          KitmanDb.use(kitman =>
            kitman
              .select({ id: runFiles.id })
              .from(runFiles)
              .where(and(eq(runFiles.runId, runA), inArray(runFiles.name, ['encoded.png', 'encoded.html', 'bare.txt'])))
          )
        )
      ).toEqual([])
    })
  )

  it.live(
    "reads a private Team's JUnit report reused by another Run only for that Team's members, within its limits",
    () =>
      Effect.gen(function* () {
        const teamId = `${workspaceA}-private-team`
        const repoBindingId = `${workspaceA}-repo`
        const privateRun = `${workspaceA}-private-run`
        const openRun = `${workspaceA}-open-run`
        const now = toDate(wallClockMillis())
        const check = { name: 'unit', command: 'bun test' }

        const xml = text(
          '<testsuite name="unit"><testcase classname="secret.test.ts" name="private case"><failure message="x" /></testcase></testsuite>\n'
        )

        const storedXml = yield* framed(xml, 64)

        const slotted = yield* run(
          slot(
            scope(a, runA),
            { name: 'private-junit.xml', bytes: storedXml },
            { madeBy: 'check', contentType: 'application/xml', encoding: 'zstd' as const, contentBytes: xml.byteLength }
          )
        )

        if (slotted.upload?.kind !== 'single') return expect.fail('A small report uploads in one PUT')
        yield* run(upload(slotted.upload.url, storedXml, 'application/xml'))

        const report = yield* run(
          RunFileStore.use(store => store.complete(scope(a, runA), { fileId: slotted.file.id }))
        )

        yield* run(
          KitmanDb.use(kitman =>
            Effect.gen(function* () {
              yield* kitman.insert(teams).values({
                id: teamId,
                organizationId: workspaceA,
                name: teamId,
                visibility: 'private',
                createdAt: now,
                updatedAt: now
              })
              yield* kitman.insert(repoBindings).values({
                id: repoBindingId,
                workspaceId: workspaceA,
                provider: 'gitlab',
                host: 'gitlab.example.test',
                owner: 'kitman',
                name: `${id}-repo`,
                defaultTargetBranch: 'main'
              })

              for (const [runId, runTeam] of [
                [privateRun, teamId],
                [openRun, null]
              ] as const) {
                yield* kitman.insert(runs).values({
                  id: runId,
                  workspaceId: workspaceA,
                  teamId: runTeam,
                  loopId: 'run-files-contract',
                  // SAFETY: nothing here reads the Run's trigger.
                  triggerJson: {} as never,
                  // SAFETY: nor its state.
                  stateJson: {} as never,
                  status: 'completed',
                  resourceVersion: 1,
                  claimable: false
                })
                yield* kitman.insert(runVerifications).values({
                  id: `${runId}-verification`,
                  workspaceId: workspaceA,
                  teamId: runTeam,
                  runId,
                  repoBindingId,
                  step: 'verify',
                  deferredName: 'verify',
                  revision: 'abc',
                  // SAFETY: the query matches a check entry by its name and command alone.
                  checksJson: [check] as never,
                  status: 'completed',
                  treeFingerprint: 'tree-1',
                  completedAt: now
                })
              }

              yield* kitman
                .update(runFiles)
                .set({ teamId, runId: privateRun, verificationId: `${privateRun}-verification` })
                .where(eq(runFiles.id, report.id))
              yield* kitman.insert(verificationEvidence).values({
                id: `${privateRun}-evidence`,
                workspaceId: workspaceA,
                teamId,
                repoBindingId,
                treeFingerprint: 'tree-1',
                revision: 'abc',
                ...check,
                status: 'failed',
                durationMs: 1,
                outputTail: '',
                verificationId: `${privateRun}-verification`,
                fileIds: [report.id]
              })
            })
          )
        )

        const query = (readable: (team: { readonly teamId?: string }) => boolean) =>
          RunFileStore.use(files =>
            files.testFailures({
              workspaceId: workspaceA,
              repoBindingId,
              readable: team => Effect.succeed(readable(team))
            })
          )

        const outsider = yield* run(query(team => team.teamId === undefined))

        expect(outsider).toEqual({ result: { failures: [], total: 0 }, filesRead: [] })

        const member = yield* run(query(() => true))

        expect(member.result.failures).toEqual([
          expect.objectContaining({
            testName: 'secret.test.ts > private case',
            checkName: 'unit',
            runCount: 2,
            recent: expect.arrayContaining([expect.objectContaining({ fileId: report.id })])
          })
        ])

        const objects = yield* run(ObjectStorage.use(storage => Effect.succeed(storage)))

        const bounded = ManagedRuntime.make(
          runFileStoreLayer({
            maxFileBytes: 2 * 1024 ** 3,
            maxFilesPerRun: 200,
            testFailures: { maxResults: 1, reportBytes: 8, readBytes: 8, readMillis: 10_000, recentSamples: 0 }
          }).pipe(
            Layer.provide(
              Layer.mergeAll(
                db,
                Layer.succeed(ObjectStorage)(objects),
                Layer.succeed(WorkspaceStorage)(makeWorkspaceStorage(quotaBytes))
              )
            )
          )
        )

        const limited = yield* Effect.promise(() => bounded.runPromise(query(() => true)))

        yield* Effect.promise(() => bounded.dispose())

        expect(limited.result).toEqual({ failures: [], total: 0, stoppedBy: 'results', reportsUnread: 1 })
      })
  )

  it.live("counts only failures of Teams the reader may read toward a query's result limit", () =>
    Effect.gen(function* () {
      const teamId = `${workspaceA}-crowding-team`
      const repoBindingId = `${workspaceA}-crowding-repo`
      const openRun = `${workspaceA}-crowded-open-run`
      const privateRuns = [1, 2, 3].map(index => `${workspaceA}-crowding-run-${index}`)
      const now = wallClockMillis()

      const tests = (failedTest: string) => ({
        reports: 1,
        passed: 0,
        failed: 1,
        skipped: 0,
        skippedTests: [],
        ranDigests: [],
        failedTests: [failedTest]
      })

      yield* run(
        KitmanDb.use(kitman =>
          Effect.gen(function* () {
            yield* kitman.insert(teams).values({
              id: teamId,
              organizationId: workspaceA,
              name: teamId,
              visibility: 'private',
              createdAt: toDate(now),
              updatedAt: toDate(now)
            })
            yield* kitman.insert(repoBindings).values({
              id: repoBindingId,
              workspaceId: workspaceA,
              provider: 'gitlab',
              host: 'gitlab.example.test',
              owner: 'kitman',
              name: `${id}-crowding-repo`,
              defaultTargetBranch: 'main'
            })

            // The private Team's failures are newer, so a limit counted before the Team check takes them first.
            for (const [index, [runId, runTeam, failedTest]] of [
              [openRun, null, 'open.test.ts > open case'] as const,
              ...privateRuns.map(runId => [runId, teamId, 'secret.test.ts > private case'] as const)
            ].entries()) {
              const check = { name: 'unit', command: `bun test ${runId}` }

              yield* kitman.insert(runs).values({
                id: runId,
                workspaceId: workspaceA,
                teamId: runTeam,
                loopId: 'run-files-contract',
                // SAFETY: nothing here reads the Run's trigger.
                triggerJson: {} as never,
                // SAFETY: nor its state.
                stateJson: {} as never,
                status: 'completed',
                resourceVersion: 1,
                claimable: false
              })
              yield* kitman.insert(runVerifications).values({
                id: `${runId}-verification`,
                workspaceId: workspaceA,
                teamId: runTeam,
                runId,
                repoBindingId,
                step: 'verify',
                deferredName: 'verify',
                revision: 'abc',
                // SAFETY: the query matches a check entry by its name and command alone.
                checksJson: [check] as never,
                status: 'completed',
                treeFingerprint: `tree-${runId}`,
                completedAt: toDate(now + index * 1_000)
              })
              yield* kitman.insert(verificationEvidence).values({
                id: `${runId}-evidence`,
                workspaceId: workspaceA,
                teamId: runTeam,
                repoBindingId,
                treeFingerprint: `tree-${runId}`,
                revision: 'abc',
                ...check,
                status: 'failed',
                durationMs: 1,
                outputTail: '',
                verificationId: `${runId}-verification`,
                fileIds: [],
                testsJson: tests(failedTest)
              })
            }
          })
        )
      )

      const objects = yield* run(ObjectStorage.use(storage => Effect.succeed(storage)))

      const bounded = ManagedRuntime.make(
        runFileStoreLayer({
          maxFileBytes: 2 * 1024 ** 3,
          maxFilesPerRun: 200,
          testFailures: { maxResults: 1, reportBytes: 1024, readBytes: 1024, readMillis: 10_000, recentSamples: 1 }
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              db,
              Layer.succeed(ObjectStorage)(objects),
              Layer.succeed(WorkspaceStorage)(makeWorkspaceStorage(quotaBytes))
            )
          )
        )
      )

      const query = (readable: (team: { readonly teamId?: string }) => boolean) =>
        Effect.promise(() =>
          bounded.runPromise(
            RunFileStore.use(files =>
              files.testFailures({
                workspaceId: workspaceA,
                repoBindingId,
                readable: team => Effect.succeed(readable(team))
              })
            )
          )
        )

      const outsider = yield* query(team => team.teamId === undefined)
      const member = yield* query(() => true)

      yield* Effect.promise(() => bounded.dispose())

      expect(outsider.result).toEqual({
        failures: [expect.objectContaining({ testName: 'open.test.ts > open case', latestRunId: openRun })],
        total: 1
      })
      expect(member.result).toMatchObject({
        failures: [{ testName: 'secret.test.ts > private case', latestRunId: privateRuns.at(-1) }],
        stoppedBy: 'results'
      })
    })
  )
})
