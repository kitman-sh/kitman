import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  organizations,
  runFiles,
  runnerReplicas,
  runners,
  runs,
  tasks,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { TaskId, UserId } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { eq, sql } from 'drizzle-orm'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { ApplicationError } from './errors'
import { ObjectStorage, unconfiguredObjectStorage } from './object-storage'
import { ProgramEventsLive } from './program-events'
import { ProgramRunStore, ProgramRunStoreLive, type ProgramLease } from './program-run.store'
import { RunFileStore, runFileStoreLayer } from './run-file.store'
import { RunLauncherLive } from './run-launcher'
import { TaskEventAdmissionLive } from './task-events'
import {
  lockPruning,
  makeWorkspaceStorage,
  reserveMakingRoom,
  StorageQuotaExceeded,
  useStorage,
  WorkspaceStorage
} from './workspace-storage'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `task-evidence-${process.pid}-${wallClockMillis()}-${createId()}`

const day = 24 * 60 * 60 * 1000

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const noticed = NotificationsPgLive.pipe(Layer.provide(client))

const orchestration = Layer.merge(TaskEventAdmissionLive, RunLauncherLive).pipe(
  Layer.provide(Layer.merge(database, noticed))
)

const runtime = ManagedRuntime.make(
  Layer.mergeAll(ProgramRunStoreLive, runFileStoreLayer({ maxFileBytes: 2 * 1024 ** 3, maxFilesPerRun: 200 })).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        database,
        noticed,
        TasksLive.pipe(Layer.provide(orchestration)),
        ProgramEventsLive.pipe(Layer.provide(Layer.merge(database, noticed))),
        Layer.succeed(ObjectStorage)(unconfiguredObjectStorage),
        Layer.succeed(WorkspaceStorage)(makeWorkspaceStorage(null))
      )
    ),
    Layer.provideMerge(client)
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const run = <A, E, R extends Services>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

/** A refused effect's refusal, without failing the test. */
const refusal = <A, E, R extends Services>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(
    Effect.promise(() => runtime.runPromiseExit(Effect.flip(effect))),
    exit => (Exit.isSuccess(exit) ? exit.value : undefined)
  )

/** A Workspace with a Team and a planning Run that may create Tasks, leased as its program would hold it. */
const planningRun = (name: string) =>
  run(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const store = yield* ProgramRunStore
      const workspaceId = `${id}-${name}`
      const ada = UserId.make(`${workspaceId}-ada`)
      const now = toDate(wallClockMillis())
      const runnerId = `${workspaceId}-runner`
      const replica = `${workspaceId}-replica`
      const loop = 'plan'

      yield* db.insert(organizations).values({ id: workspaceId, name, slug: workspaceId, createdAt: now })
      yield* db.insert(users).values({ id: ada, name: ada, email: `${ada}@example.com` })
      yield* db
        .insert(members)
        .values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, createdAt: now })

      const team = yield* (yield* TeamCommands).createFirstTeam({
        workspaceId,
        name,
        member: ada,
        actor: { type: 'human', id: ada }
      })

      yield* db.insert(agentHosts).values({ id: `${workspaceId}-host`, createdAt: now, updatedAt: now })
      yield* db.insert(agents).values({
        id: `${workspaceId}-agent`,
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
        agentIdentityId: `${workspaceId}-agent`,
        scopeKind: 'personal',
        ownerUserId: ada,
        teamAccessMode: 'all',
        name: 'Planning runner',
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
      yield* deployedLoop({
        workspaceId,
        digest: digestSha256(`${workspaceId}:${loop}`, 'hex'),
        loopSlug: loop,
        manifest: { id: loop, capabilities: ['call', 'create_tasks'], checkout: 'none' },
        bundle: loop
      })

      const admitted = yield* store.admit({
        workspaceId,
        teamId: team.id,
        loop,
        input: {},
        actor: { actorType: 'human', actorId: ada },
        requestedByUserId: ada
      })

      const claimed = yield* store.claimOrchestration({
        workspaceId,
        teamIds: [team.id],
        runnerId,
        runnerReplicaId: replica,
        capacitySlot: 'slot-1',
        idempotencyKey: createId(),
        personalOwnerUserId: ada,
        leaseDurationSeconds: 60
      })

      if (claimed?.runId !== admitted.id) return yield* Effect.die(`no orchestration for ${admitted.id}`)

      const lease: ProgramLease = {
        workUnitId: claimed.id,
        leaseOwnerId: claimed.lease.leaseOwnerId,
        runnerReplicaId: claimed.lease.runnerReplicaId,
        leaseId: claimed.lease.leaseId,
        attempt: claimed.lease.attempt,
        fencingToken: claimed.lease.fencingToken,
        capacitySlot: claimed.lease.capacitySlot
      }

      const doneState = team.states.find(state => state.name === 'Done')

      if (doneState === undefined) return yield* Effect.die('no Done state')

      return { workspaceId, ada, runId: admitted.id, lease, doneStateId: doneState.id }
    }).pipe(Effect.orDie)
  )

type Planning = Effect.Success<ReturnType<typeof planningRun>>

/** An evidence file the Run kept, counted on its Workspace's ledger when available. */
const keptFile = (
  planning: Pick<Planning, 'workspaceId'>,
  runId: string,
  file: {
    readonly name: string
    readonly caption?: string
    readonly contentType?: string
    readonly kind?: 'image' | 'text'
    readonly byteSize?: number
    readonly status?: 'available' | 'expired'
  }
) =>
  run(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const fileId = createId()
      const byteSize = file.byteSize ?? 10
      const status = file.status ?? 'available'

      yield* db.insert(runFiles).values({
        id: fileId,
        workspaceId: planning.workspaceId,
        runId,
        step: 'capture',
        madeBy: 'program',
        name: file.name,
        caption: file.caption ?? null,
        contentType: file.contentType ?? 'image/png',
        kind: file.kind ?? 'image',
        byteSize,
        sha256: digestSha256(fileId, 'hex'),
        status,
        objectKey: `workspaces/${planning.workspaceId}/runs/${runId}/files/${fileId}`,
        slotExpiresAt: toDate(wallClockMillis())
      })

      if (status === 'available')
        yield* db.transaction(tx =>
          useStorage(tx, { workspaceId: planning.workspaceId, purpose: 'run_file', bytes: byteSize })
        )

      return fileId
    })
  )

const ticket = (key: string, evidence: readonly string[]) => ({
  key,
  title: `Fix the ${key}`,
  body: 'Seen on the patrol',
  acceptanceCriteria: [],
  blockedBy: [],
  evidence
})

const fileTasks = (lease: ProgramLease, tickets: readonly ReturnType<typeof ticket>[]) =>
  Effect.flatMap(ProgramRunStore, store => store.createPlanTasks(lease, tickets, undefined, { builds: true }))

const filedBy = (runId: string) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      db
        .select({ id: tasks.id })
        .from(tasks)
        .where(sql`${tasks.originJson} ->> 'runId' = ${runId}`)
    )
  )

const evidenceOf = (workspaceId: string, taskId: string) =>
  run(RunFileStore.use(store => store.taskEvidence({ workspaceId, taskId })))

const statusOf = (fileId: string) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      db.select({ status: runFiles.status, reason: runFiles.reason }).from(runFiles).where(eq(runFiles.id, fileId))
    )
  ).pipe(Effect.map(([row]) => row))

/** Settles the Run `daysAgo` days ago, which makes its files due for retention and pruning. */
const settle = (runId: string, daysAgo: number) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      db
        .update(runs)
        .set({ status: 'completed', completedAt: toDate(wallClockMillis() - daysAgo * day) })
        .where(eq(runs.id, runId))
    )
  )

const complete = (planning: Planning, taskId: string) =>
  run(
    Effect.flatMap(TaskCommands, commands =>
      commands.changeState({
        workspaceId: planning.workspaceId,
        taskId: TaskId.make(taskId),
        stateId: planning.doneStateId,
        actor: { type: 'human', id: planning.ada }
      })
    ).pipe(Effect.orDie)
  )

contract("a Run's Run Files as evidence on the Tasks it files, on Postgres", () => {
  afterAll(() => runtime.dispose())

  it.effect(
    'files a ticket with two Run Files as evidence and reads them back with captions, media types and the Run',
    () =>
      Effect.gen(function* () {
        const planning = yield* planningRun('reads')

        const before = yield* keptFile(planning, planning.runId, {
          name: 'before.png',
          caption: 'The Runs page before'
        })

        const log = yield* keptFile(planning, planning.runId, {
          name: 'console.log',
          caption: 'Console errors on load',
          contentType: 'text/plain',
          kind: 'text'
        })

        const filed = yield* run(fileTasks(planning.lease, [ticket('runs-page', [before, log])]))
        const taskId = filed[0]?.taskId ?? ''

        // A replay files and links nothing more.
        expect(yield* run(fileTasks(planning.lease, [ticket('runs-page', [before, log])]))).toEqual(filed)

        expect(yield* evidenceOf(planning.workspaceId, taskId)).toEqual([
          {
            id: before,
            runId: planning.runId,
            runTeamId: expect.any(String),
            name: 'before.png',
            caption: 'The Runs page before',
            contentType: 'image/png',
            kind: 'image',
            status: 'available'
          },
          {
            id: log,
            runId: planning.runId,
            runTeamId: expect.any(String),
            name: 'console.log',
            caption: 'Console errors on load',
            contentType: 'text/plain',
            kind: 'text',
            status: 'available'
          }
        ])
      })
  )

  it.effect('refuses a Run File of another Run, naming it, and files nothing', () =>
    Effect.gen(function* () {
      const planning = yield* planningRun('foreign')
      const other = yield* planningRun('foreign-other')
      const own = yield* keptFile(planning, planning.runId, { name: 'own.png' })

      // Another Run of the same Workspace.
      const otherRunId = createId()

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.insert(runs).values({
            id: otherRunId,
            workspaceId: planning.workspaceId,
            loopId: 'plan',
            // SAFETY: nothing here reads the Run's trigger.
            triggerJson: {} as never,
            // SAFETY: nor its state.
            stateJson: {} as never,
            status: 'completed',
            resourceVersion: 1,
            claimable: false
          })
        )
      )

      const foreign = yield* keptFile(planning, otherRunId, { name: 'foreign.png' })
      const otherWorkspace = yield* keptFile(other, other.runId, { name: 'elsewhere.png' })

      for (const refused of [foreign, otherWorkspace]) {
        const error = yield* refusal(
          fileTasks(planning.lease, [ticket('first', [own]), ticket('second', [own, refused])])
        )

        expect(error).toBeInstanceOf(ApplicationError)
        expect(error).toMatchObject({ code: 'evidence_unavailable' })
        expect(error?.message).toContain(refused)
      }

      expect(yield* filedBy(planning.runId)).toEqual([])
    })
  )

  it.effect('refuses an expired Run File, naming it, and files nothing', () =>
    Effect.gen(function* () {
      const planning = yield* planningRun('expired')
      const kept = yield* keptFile(planning, planning.runId, { name: 'kept.png' })
      const expired = yield* keptFile(planning, planning.runId, { name: 'expired.png', status: 'expired' })

      const error = yield* refusal(fileTasks(planning.lease, [ticket('page', [kept, expired])]))

      expect(error).toMatchObject({ code: 'evidence_unavailable' })
      expect(error?.message).toContain(expired)
      expect(error?.message).toContain('expired')
      expect(yield* filedBy(planning.runId)).toEqual([])
    })
  )

  it.live('waits for a transaction pruning the Workspace before it links evidence', () =>
    Effect.gen(function* () {
      const planning = yield* planningRun('pruning-lock')
      const evidence = yield* keptFile(planning, planning.runId, { name: 'held.png' })
      const locked = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      const pruning = yield* Effect.forkChild(
        run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                yield* lockPruning(tx, planning.workspaceId)
                yield* Deferred.succeed(locked, undefined)
                yield* Deferred.await(release)
              })
            )
          )
        )
      )

      yield* Deferred.await(locked)

      const filed = yield* Deferred.make<void>()

      const filing = yield* Effect.forkChild(
        run(fileTasks(planning.lease, [ticket('page', [evidence])])).pipe(
          Effect.tap(Deferred.succeed(filed, undefined))
        )
      )

      yield* Effect.sleep('500 millis')
      expect(yield* Deferred.isDone(filed)).toBe(false)

      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(pruning)
      const [task] = yield* Fiber.join(filing)

      expect(yield* evidenceOf(planning.workspaceId, task?.taskId ?? '')).toHaveLength(1)
    })
  )

  it.effect("keeps an open Task's evidence past age retention, and expires it once the Task is done", () =>
    Effect.gen(function* () {
      const planning = yield* planningRun('retention')
      const evidence = yield* keptFile(planning, planning.runId, { name: 'evidence.png' })
      const loose = yield* keptFile(planning, planning.runId, { name: 'loose.png' })
      const [filed] = yield* run(fileTasks(planning.lease, [ticket('page', [evidence])]))

      yield* settle(planning.runId, 8)
      yield* run(RunFileStore.use(store => store.retain(planning.workspaceId, 7)))
      yield* run(RunFileStore.use(store => store.expire))

      expect(yield* statusOf(evidence)).toEqual({ status: 'available', reason: null })
      expect(yield* statusOf(loose)).toEqual({ status: 'removing', reason: 'retention' })

      yield* complete(planning, filed?.taskId ?? '')
      yield* run(RunFileStore.use(store => store.expire))

      expect(yield* statusOf(evidence)).toEqual({ status: 'removing', reason: 'retention' })
    })
  )

  it.effect("prunes past the quota around an open Task's evidence, though it is the oldest file", () =>
    Effect.gen(function* () {
      const planning = yield* planningRun('pruning')
      const evidence = yield* keptFile(planning, planning.runId, { name: 'evidence.png', byteSize: 60 })
      const loose = yield* keptFile(planning, planning.runId, { name: 'loose.log', byteSize: 40 })

      yield* run(fileTasks(planning.lease, [ticket('page', [evidence])]))
      yield* settle(planning.runId, 1)

      const reserve = (bytes: number) =>
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx =>
            reserveMakingRoom(tx, { workspaceId: planning.workspaceId, purpose: 'run_file', bytes, quotaBytes: 100 })
          )
        )

      yield* run(reserve(30))

      expect(yield* statusOf(evidence)).toEqual({ status: 'available', reason: null })
      expect(yield* statusOf(loose)).toEqual({ status: 'removing', reason: 'pruned' })

      // Nothing else is left to prune: the evidence is never taken for room.
      expect(yield* refusal(reserve(50))).toBeInstanceOf(StorageQuotaExceeded)
      expect(yield* statusOf(evidence)).toEqual({ status: 'available', reason: null })
    })
  )
})
