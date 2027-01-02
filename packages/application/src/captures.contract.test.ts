import { afterAll, afterEach, beforeAll, describe, expect, it } from '@effect/vitest'
import * as BunServices from '@effect/platform-bun/BunServices'
import {
  createId,
  journalSuccess,
  surfaceDefinitionDigest,
  type AddressRef,
  type CaptureReport,
  type CaptureRequest,
  type SurfaceDefinition
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  organizations,
  repoBindings,
  runFiles,
  runnerReplicas,
  runners,
  runs,
  stepAttempts,
  users,
  workUnits
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTeam } from '@kitman/db/test-tasks'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, asc, eq, sql } from 'drizzle-orm'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Path from 'effect/Path'
import * as Redacted from 'effect/Redacted'
import * as Schedule from 'effect/Schedule'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { ApplicationError } from './errors'
import { makeLocalObjectStorage, ObjectStorage } from './object-storage'
import { ProgramRunStore, ProgramRunStoreLive, type ProgramLease } from './program-run.store'
import { RunFileStore, runFileStoreLayer, type RunFileScope } from './run-file.store'
import { makeWorkspaceStorage, WorkspaceStorage } from './workspace-storage'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `captures-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const userId = `${id}-user`

const runnerId = `${id}-runner`

const replica = `${id}-replica`

const repoBindingId = `${id}-repo`

const looker = `${id}-looker`

const blind = `${id}-blind`

const capabilities = {
  harnesses: ['pi'],
  configWriters: [],
  sandboxBackends: ['host'],
  deliveryTools: [],
  bun: { available: true },
  secretProviderTypes: [],
  resourceLimits: {}
}

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.com` })
  yield* db.insert(members).values({ id: `${userId}-member`, organizationId: workspaceId, userId, createdAt: now })
  yield* seedTeam(db, { workspaceId, teamId, key: 'CAP' })
  yield* db.insert(agentHosts).values({ id: `${id}-host`, createdAt: now, updatedAt: now })
  yield* db.insert(agents).values({
    id: `${runnerId}-agent`,
    name: 'runner',
    hostId: `${id}-host`,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId, runnerId }),
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: runnerId,
    workspaceId,
    agentIdentityId: `${runnerId}-agent`,
    scopeKind: 'personal',
    ownerUserId: userId,
    teamAccessMode: 'all',
    name: 'Studio',
    status: 'active',
    capabilitiesJson: capabilities,
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runnerReplicas).values({
    id: replica,
    workspaceId,
    runnerId,
    name: replica,
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: {},
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(repoBindings).values({
    id: repoBindingId,
    workspaceId,
    teamId,
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: `acme-${id}`,
    name: 'platform',
    defaultTargetBranch: 'main',
    createdAt: now,
    updatedAt: now
  })

  for (const [loop, granted] of [
    [looker, ['agent_work', 'surfaces']],
    [blind, ['agent_work']]
  ] as const)
    yield* deployedLoop({
      workspaceId,
      digest: digestSha256(loop, 'hex'),
      loopSlug: loop,
      manifest: { id: loop, capabilities: [...granted], checkout: 'read' },
      bundle: loop
    })
})

const objects = Layer.effect(ObjectStorage)(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return makeLocalObjectStorage(fs, yield* Path.Path, {
      baseUrl: 'http://localhost:3000',
      rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-captures-' }),
      maxBytes: 1024 ** 2
    })
  })
).pipe(Layer.provide(BunServices.layer))

contract('Captures of a Surface against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))

  const files = runFileStoreLayer({ maxFileBytes: 1024, maxFilesPerRun: 200 }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(database, objects, Layer.succeed(WorkspaceStorage)(makeWorkspaceStorage(1024 ** 3)))
    )
  )

  const runtime = ManagedRuntime.make(ProgramRunStoreLive.pipe(Layer.provideMerge(files)))

  type Services = KitmanDb | ProgramRunStore | RunFileStore | ObjectStorage

  const run = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

  const refusal = <A, E>(effect: Effect.Effect<A, E, Services>) =>
    run(Effect.flip(effect)).pipe(Effect.map(error => (error instanceof ApplicationError ? error.code : error)))

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  afterEach(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const going = yield* KitmanDb.use(db =>
          db
            .select({ id: runs.id })
            .from(runs)
            .where(and(eq(runs.workspaceId, workspaceId), eq(runs.status, 'running')))
        )

        for (const { id: runId } of going) yield* ProgramRunStore.use(store => store.stop(runId))
      })
    )
  )

  const claimant = { workspaceId, teamIds: [teamId], runnerId, runnerReplicaId: replica, leaseDurationSeconds: 60 }

  const onSurfaces = () => ({
    ...claimant,
    pool: 'io' as const,
    capacitySlot: `slot-${createId()}`,
    idempotencyKey: createId(),
    bringsUpSurfaces: true,
    takesCaptures: true,
    readsProfiles: true
  })

  const request = {
    surface: {
      name: 'web',
      repoBindingId,
      baseCommit: 'b'.repeat(40),
      definitionDigest: 'd'.repeat(64),
      commit: 'c'.repeat(40)
    },
    targets: [
      { id: 'header', locator: { css: 'header' } },
      { id: 'list', locator: { css: 'main ul', nth: 1 } }
    ],
    variants: ['phone']
  } satisfies CaptureRequest

  /** A Run of `loop` and the lease its program holds. */
  const orchestrate = (loop = looker) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore

      const admitted = yield* store.admit({
        workspaceId,
        teamId,
        loop,
        input: {},
        actor: { actorType: 'human', actorId: userId },
        requestedByUserId: userId
      })

      // A capture that settled offers its Run's program again, ahead of a new Run.
      for (let tries = 0; tries < 5; tries += 1) {
        const claimed = yield* store.claimOrchestration({
          ...claimant,
          capacitySlot: `slot-${createId()}`,
          idempotencyKey: createId()
        })

        if (claimed?.runId === admitted.id)
          return { runId: admitted.id, lease: { ...claimed.lease, workUnitId: claimed.id } }
      }

      return yield* Effect.die('the Run was not claimed')
    })

  const start = (lease: ProgramLease, asked: CaptureRequest = request) =>
    ProgramRunStore.use(store => store.startCapture(lease, { step: 'shoot', deferredName: 'capture/shoot', ...asked }))

  const leaseOf = (claimed: {
    readonly attempt: typeof stepAttempts.$inferSelect
    readonly unit: typeof workUnits.$inferSelect
  }): ProgramLease => ({
    workUnitId: claimed.unit.id,
    leaseOwnerId: runnerId,
    runnerReplicaId: replica,
    leaseId: claimed.unit.leaseId ?? '',
    attempt: claimed.attempt.attempt,
    fencingToken: claimed.unit.fencingToken ?? '',
    capacitySlot: claimed.unit.capacitySlot ?? ''
  })

  const claimCapture = Effect.gen(function* () {
    const claimed = yield* ProgramRunStore.use(store => store.claimCapture(onSurfaces()))

    return claimed ?? (yield* Effect.die('the capture was not claimed'))
  })

  /** A capture under way: its Run let go of its program's lease, and a Runner holds the capture's. */
  const capturing = Effect.gen(function* () {
    const { runId, lease } = yield* orchestrate()

    yield* start(lease)
    yield* ProgramRunStore.use(store => store.suspend(lease))
    const claimed = yield* claimCapture

    return { runId, claimed, lease: leaseOf(claimed) }
  })

  const scopeOf = (runId: string, hostStep: ProgramLease): RunFileScope => ({ workspaceId, runId, hostStep })

  const pngBytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)

  const png = {
    name: 'header-phone.png',
    contentType: 'image/png',
    byteSize: pngBytes.byteLength,
    sha256: digestSha256(pngBytes, 'hex')
  }

  const slot = (scope: RunFileScope, file: Partial<typeof png> = {}) =>
    RunFileStore.use(store =>
      store.slot(scope, {
        step: 'another-step',
        stepAttemptId: 'another-attempt',
        madeBy: 'agent',
        caption: 'Surface web, target header, variant phone',
        ...png,
        ...file
      })
    )

  const uploaded = (scope: RunFileScope, name: string) =>
    Effect.gen(function* () {
      const store = yield* RunFileStore
      const storage = yield* ObjectStorage
      const { file, upload } = yield* slot(scope, { name })

      if (upload?.kind !== 'single' || storage.local === undefined) return yield* Effect.die('no single upload')

      yield* storage.local.put({
        token: new URL(upload.url).pathname.split('/').at(-1) ?? '',
        contentType: 'image/png',
        body: new Blob([pngBytes])
      })

      return (yield* store.complete(scope, { fileId: file.id })).id
    })

  const filesOf = (runId: string) =>
    KitmanDb.use(db => db.select().from(runFiles).where(eq(runFiles.runId, runId)).orderBy(asc(runFiles.createdAt)))

  const attemptsOf = (runId: string) =>
    KitmanDb.use(db =>
      db.select().from(stepAttempts).where(eq(stepAttempts.runId, runId)).orderBy(asc(stepAttempts.attempt))
    )

  const settledAs = (runId: string) =>
    Effect.map(
      ProgramRunStore.use(store => store.journal(runId)),
      journal => journal.deferreds['capture/shoot']
    )

  const missingList = { target: 'list', variant: 'phone', status: 'missing', cause: 'not_found' } as const

  const report = (fileId: string): CaptureReport => ({
    variants: ['phone'],
    surface: { status: 'up' },
    captures: [{ target: 'header', variant: 'phone', status: 'captured', fileId }, missingList],
    problems: [{ target: 'list', variant: 'phone', kind: 'not_found', message: 'nothing matches main ul' }]
  })

  it.live('records an upload under its live lease as made by the program, whoever the request names', () =>
    Effect.gen(function* () {
      const { runId, claimed, lease } = yield* run(capturing)

      yield* run(slot(scopeOf(runId, lease)))

      expect(yield* run(filesOf(runId))).toMatchObject([
        {
          madeBy: 'program',
          step: 'shoot',
          stepAttemptId: claimed.attempt.id,
          purpose: 'evidence',
          caption: 'Surface web, target header, variant phone'
        }
      ])
    })
  )

  it.live("refuses an upload under a stale lease, another Run's or an agent Step's, and records no Run File", () =>
    Effect.gen(function* () {
      const store = yield* run(ProgramRunStore.use(Effect.succeed))
      const one = yield* run(capturing)
      const other = yield* run(capturing)

      expect(yield* refusal(slot(scopeOf(one.runId, { ...one.lease, fencingToken: '0' })))).toBe('stale_lease')
      expect(yield* refusal(slot(scopeOf(one.runId, other.lease)))).toBe('stale_lease')
      expect(yield* refusal(slot({ ...scopeOf(one.runId, one.lease), workspaceId: 'another-workspace' }))).toBe(
        'stale_lease'
      )

      const agentRun = yield* run(orchestrate())
      yield* run(
        store.startAgentStep(agentRun.lease, {
          step: 'look',
          deferredName: 'agent_work/look',
          role: 'reviewer',
          agentId: 'reviewer',
          prompt: 'Look',
          outputSchema: { type: 'object' }
        })
      )

      const agentStep = yield* run(
        store.claimAgentStep({
          ...onSurfaces(),
          harnesses: ['pi'],
          defaultHarness: 'pi',
          sandboxBackends: ['host']
        })
      )

      if (agentStep === undefined) return yield* Effect.die('the agent Step was not claimed')

      expect(yield* refusal(slot(scopeOf(agentRun.runId, leaseOf(agentStep))))).toBe('stale_lease')

      yield* run(
        KitmanDb.use(db =>
          db
            .update(workUnits)
            .set({ leaseExpiresAt: toDate(0) })
            .where(eq(workUnits.id, one.lease.workUnitId))
        )
      )
      expect(yield* refusal(slot(scopeOf(one.runId, one.lease)))).toBe('stale_lease')

      for (const { runId } of [one, other, agentRun]) expect(yield* run(filesOf(runId))).toEqual([])
    })
  )

  it.live('is offered as a capture, only to a Runner that takes them, and never as an agent Step', () =>
    Effect.gen(function* () {
      const store = yield* run(ProgramRunStore.use(Effect.succeed))
      const { runId, lease } = yield* run(orchestrate())
      const { stepAttemptId } = yield* run(start(lease))

      expect(yield* run(start(lease))).toEqual({ stepAttemptId })
      yield* run(store.suspend(lease))

      const able = {
        ...onSurfaces(),
        harnesses: ['pi'],
        defaultHarness: 'pi',
        sandboxBackends: ['host'],
        measures: true,
        appliesChanges: true
      }

      const unable = { ...able, bringsUpSurfaces: false, takesCaptures: false, idempotencyKey: createId() }
      const sandboxed = { ...able, takesCaptures: false, idempotencyKey: createId() }

      expect((yield* run(store.claimOrder(unable))).kinds).toEqual([])
      expect(yield* run(store.claimCapture(unable))).toBeUndefined()
      expect(yield* run(store.workWaitingOnRunner(unable))).toMatchObject([{ runId, capability: 'surfaces' }])
      expect(yield* run(store.workWaitingOnRunner(able))).toEqual([])

      expect((yield* run(store.claimOrder(sandboxed))).kinds).toEqual([])
      expect(yield* run(store.claimCapture(sandboxed))).toBeUndefined()
      expect(yield* run(store.workWaitingOnRunner(sandboxed))).toEqual([])

      expect((yield* run(store.claimOrder(able))).kinds).toEqual(['capture'])
      expect((yield* run(store.claimOrder({ ...able, pool: 'compute' }))).kinds).toEqual([])
      expect(yield* run(store.claimAgentStep(able))).toBeUndefined()

      const claimed = yield* run(store.claimCapture(able))

      expect(claimed).toMatchObject({
        attempt: { id: stepAttemptId },
        repoBinding: { id: repoBindingId },
        capture: request
      })
      expect((yield* run(store.claimOrder(able))).kinds).toEqual(['capture'])
      expect((yield* run(store.claimCapture(able)))?.unit.leaseId).toBe(claimed?.unit.leaseId)
    })
  )

  it.live("resolves the program's Step with the request, each capture's Run File and what is missing", () =>
    Effect.gen(function* () {
      const store = yield* run(ProgramRunStore.use(Effect.succeed))
      const { runId, lease } = yield* run(capturing)
      const fileId = yield* run(uploaded(scopeOf(runId, lease), png.name))

      yield* run(store.completeCapture(lease, report(fileId)))

      expect(yield* run(settledAs(runId))).toEqual(
        journalSuccess({
          request,
          surface: { status: 'up' },
          captures: [
            { target: 'header', variant: 'phone', status: 'captured', runFile: { runFile: fileId } },
            missingList
          ],
          problems: [{ target: 'list', variant: 'phone', kind: 'not_found', message: 'nothing matches main ul' }]
        })
      )
      expect((yield* run(store.heartbeatAgentStep(lease))).settled).toBe(true)
      yield* run(store.completeCapture(lease, report(fileId)))
    })
  )

  const baseCommit = 'e'.repeat(40)

  const baselineRequest = {
    ...request,
    surface: { ...request.surface, baseCommit, commit: baseCommit },
    baseline: { remove: ['pages/list.vue'] }
  } satisfies CaptureRequest

  const definition: SurfaceDefinition = {
    name: 'web',
    address: 'http://localhost',
    up: { command: 'serve' },
    ports: [],
    secrets: [],
    variants: {},
    postgres: false,
    paths: ['pages/**'],
    skills: []
  }

  /** A baseline capture a Runner holds the lease of. */
  const capturingBaseline = Effect.gen(function* () {
    const { runId, lease } = yield* orchestrate()

    yield* start(lease, baselineRequest)
    yield* ProgramRunStore.use(store => store.suspend(lease))

    return { runId, first: yield* claimCapture }
  })

  it.live("gives a baseline's result the definition its Runner read at the base commit, on a retry anew", () =>
    Effect.gen(function* () {
      const store = yield* run(ProgramRunStore.use(Effect.succeed))
      const { runId, first } = yield* run(capturingBaseline)
      const asked = baselineRequest
      const { surface } = asked

      expect(first.capture).toEqual(asked)
      yield* run(store.recordBaseDefinition(leaseOf(first), { ...definition, address: 'http://elsewhere' }))
      yield* run(store.releaseAgentStep(leaseOf(first)))

      const again = yield* run(claimCapture)
      const lease = leaseOf(again)
      expect(again.capture).toEqual(asked)
      expect(yield* refusal(store.recordBaseDefinition(leaseOf(first), definition))).toBe('stale_lease')
      yield* run(store.recordBaseDefinition(lease, definition))

      yield* run(
        store.completeCapture(lease, {
          variants: ['phone'],
          surface: { status: 'up' },
          captures: [{ ...missingList, target: 'header' }, missingList],
          problems: []
        })
      )

      expect(yield* run(settledAs(runId))).toEqual(
        journalSuccess({
          request: {
            surface: { ...surface, definitionDigest: surfaceDefinitionDigest(definition) },
            targets: request.targets,
            variants: ['phone']
          },
          surface: { status: 'up' },
          captures: [{ ...missingList, target: 'header' }, missingList],
          problems: []
        })
      )
    })
  )

  it.live('starts a retried baseline with no definition approved, and reports none of the attempt it follows', () =>
    Effect.gen(function* () {
      const store = yield* run(ProgramRunStore.use(Effect.succeed))
      const { runId, first } = yield* run(capturingBaseline)
      const { surface } = baselineRequest

      yield* run(store.recordBaseDefinition(leaseOf(first), definition))
      expect((yield* run(store.surfaceStanding(leaseOf(first), surface))).definition).toEqual(definition)
      yield* run(store.releaseAgentStep(leaseOf(first)))

      const lease = leaseOf(yield* run(claimCapture))

      const captures = baselineRequest.targets.map(({ id: target }) => ({
        target,
        variant: 'phone',
        status: 'missing' as const,
        cause: 'not_up' as const
      }))

      const notUp = { status: 'not_up' as const, stage: 'checkout' as const, problem: 'no checkout' }

      expect((yield* run(store.surfaceStanding(lease, surface))).definition).toBeUndefined()
      yield* run(store.completeCapture(lease, { variants: ['phone'], surface: notUp, captures, problems: [] }))
      expect(yield* run(settledAs(runId))).toEqual(
        journalSuccess({
          request: { surface, targets: baselineRequest.targets, variants: ['phone'] },
          surface: notUp,
          captures,
          problems: []
        })
      )
    })
  )

  it.live("keeps a baseline's definition while its Step settles, each taking the attempt and then the Work Unit", () =>
    Effect.gen(function* () {
      const { first } = yield* run(capturingBaseline)
      const lease = leaseOf(first)
      const settlerPid = yield* Deferred.make<number>()
      const recordWaits = yield* Deferred.make<void>()

      const settling = yield* Effect.forkChild(
        run(
          KitmanDb.use(db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const [attempt] = yield* tx
                  .select({ pid: sql<number>`pg_backend_pid()` })
                  .from(stepAttempts)
                  .where(eq(stepAttempts.id, lease.workUnitId))
                  .for('update')

                yield* Deferred.succeed(settlerPid, attempt?.pid ?? 0)
                yield* Deferred.await(recordWaits)
                yield* tx.execute(sql`set local lock_timeout = '500ms'`)
                yield* tx
                  .select({ id: workUnits.id })
                  .from(workUnits)
                  .where(eq(workUnits.id, lease.workUnitId))
                  .for('update')
              })
            )
          )
        )
      )

      const pid = yield* Deferred.await(settlerPid)

      const recording = yield* Effect.forkChild(
        run(ProgramRunStore.use(store => store.recordBaseDefinition(lease, definition)))
      )

      // It has reached the settling Step's lock, holding whatever it took first.
      yield* run(
        KitmanDb.use(db =>
          db
            .select({
              blocked: sql<boolean>`exists (select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid)))`
            })
            .from(stepAttempts)
            .where(eq(stepAttempts.id, lease.workUnitId))
        )
      ).pipe(Effect.repeat({ until: ([row]) => row?.blocked === true, schedule: Schedule.spaced('20 millis') }))
      yield* Deferred.succeed(recordWaits, undefined)

      yield* Fiber.join(settling)
      yield* Fiber.join(recording)
    })
  )

  it.live('fails the Step when its report leaves out a target, or names a Run File the attempt did not keep', () =>
    Effect.gen(function* () {
      const store = yield* run(ProgramRunStore.use(Effect.succeed))
      const other = yield* run(capturing)
      const theirs = yield* run(uploaded(scopeOf(other.runId, other.lease), png.name))

      for (const wrong of [report(theirs), { ...report(theirs), captures: [missingList] }]) {
        const { runId, lease } = yield* run(capturing)

        yield* run(store.completeCapture(lease, wrong))
        expect((yield* run(attemptsOf(runId))).map(attempt => attempt.status)).toEqual(['failed'])
        expect(encodeUnknownJsonStringSync(yield* run(settledAs(runId)))).toContain('The Runner ')
      }
    })
  )

  it.live('captures again in a new attempt when its Runner is lost or gives it back, keeping no result', () =>
    Effect.gen(function* () {
      const store = yield* run(ProgramRunStore.use(Effect.succeed))
      const lost = yield* run(capturing)
      const fileId = yield* run(uploaded(scopeOf(lost.runId, lost.lease), png.name))

      yield* run(
        KitmanDb.use(db =>
          db
            .update(workUnits)
            .set({ leaseExpiresAt: toDate(0) })
            .where(eq(workUnits.id, lost.lease.workUnitId))
        )
      )
      expect(yield* refusal(store.completeCapture(lost.lease, report(fileId)))).toBe('stale_lease')

      const retried = yield* run(claimCapture)

      expect(retried).toMatchObject({ attempt: { runId: lost.runId, attempt: 2 }, capture: request })
      yield* run(slot(scopeOf(lost.runId, leaseOf(retried))))

      yield* run(store.releaseAgentStep(leaseOf(retried)))
      const again = yield* run(claimCapture)

      expect(again).toMatchObject({ attempt: { runId: lost.runId, attempt: 3 }, capture: request })
      expect(yield* run(settledAs(lost.runId))).toBeUndefined()
      expect((yield* run(filesOf(lost.runId))).map(file => file.stepAttemptId)).toEqual([
        lost.lease.workUnitId,
        retried.attempt.id
      ])
    })
  )

  it.live("refuses a Run without the surfaces capability, and a Surface of a repository that is not the Run's", () =>
    Effect.gen(function* () {
      const ungranted = yield* run(orchestrate(blind))
      const { runId, lease } = yield* run(orchestrate())

      expect(yield* refusal(start(ungranted.lease))).toBe('capability_denied')
      expect(
        yield* refusal(start(lease, { ...request, surface: { ...request.surface, repoBindingId: 'another-repo' } }))
      ).toBe('SurfaceBindingRefused')
      expect(yield* run(attemptsOf(runId))).toEqual([])
    })
  )

  it.live('captures an address from its baseCommit, and refuses a baseline of one', () =>
    Effect.gen(function* () {
      const store = yield* run(ProgramRunStore.use(Effect.succeed))
      const { runId, lease } = yield* run(orchestrate())
      const { commit: _commit, ...approved } = request.surface
      const surface: AddressRef = { kind: 'address', ...approved, url: 'https://kitman.example/app' }

      expect(yield* refusal(start(lease, { ...request, surface, baseline: { remove: [] } }))).toBe(
        'SurfaceAddressRefused'
      )
      expect(yield* run(attemptsOf(runId))).toEqual([])

      yield* run(start(lease, { ...request, surface }))
      yield* run(store.suspend(lease))
      const claimed = yield* run(claimCapture)

      expect(claimed).toMatchObject({
        attempt: { baseRevision: approved.baseCommit },
        repoBinding: { id: repoBindingId },
        capture: { ...request, surface }
      })
    })
  )

  it.live('fails the Step with the class its Runner reports, and leaves the Run to its program', () =>
    Effect.gen(function* () {
      const store = yield* run(ProgramRunStore.use(Effect.succeed))
      const { runId, lease } = yield* run(capturing)

      yield* run(
        store.completeAgentStep(lease, {
          status: 'failed',
          failureSummary: 'Surface web cannot be captured: it declares no capture hook',
          failureClass: 'SurfaceCaptureRefused'
        })
      )

      expect(encodeUnknownJsonStringSync(yield* run(settledAs(runId)))).toContain('SurfaceCaptureRefused')
      expect(
        yield* run(KitmanDb.use(db => db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId))))
      ).toEqual([{ status: 'running' }])
    })
  )
})
