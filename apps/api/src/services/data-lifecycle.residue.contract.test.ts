import * as BunServices from '@effect/platform-bun/BunServices'
import { encodeJsonStringSync } from '@kitman/core/json'
import { currentDate, toDate } from '@kitman/core/time'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { createId, DefaultRunnerHeartbeatStaleAfterSeconds } from '@kitman/core'
import {
  agentHosts,
  runnerReplicas,
  runners,
  agents,
  lifecycleCases,
  lifecycleErasures,
  lifecycleEvents,
  lifecycleExportManifests,
  lifecycleOutbox,
  lifecycleResidue,
  lifecycleRevocations,
  lifecycleTombstones,
  lifecycleTransitions,
  organizations,
  runs,
  stepAttempts,
  storageDisposals,
  taskAssets,
  workUnits,
  workspaceStorage
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { eq, inArray } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Path from 'effect/Path'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { afterAll, describe, expect, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError } from '../http-error'
import { Db } from '../infra/db'
import { DataLifecycleService, DataLifecycleServiceLive } from './data-lifecycle.service'
import { WorkspaceAccessService } from './workspace-access.service'
import {
  disposeStorage,
  markForDisposal,
  KitmanDb,
  KitmanDbLive,
  makeLocalObjectStorage,
  useStorage,
  workspaceStorageUsage,
  type KitmanDbValue
} from '@kitman/application'

const postgresUrl = testPostgresUrl

const contract = postgresUrl === undefined ? describe.skip : describe

const workspaceId = 'workspace-data-lifecycle-residue-contract'

const runnerId = 'runner-data-lifecycle-residue-contract'

const replicaId = 'replica-data-lifecycle-residue-contract'

const hostId = 'host-data-lifecycle-residue-contract'

const agentId = 'agent-data-lifecycle-residue-contract'

const runId = 'run-data-lifecycle-residue-contract'

const attemptId = 'attempt-data-lifecycle-residue-contract'

const replicaCaseId = 'replica-data-lifecycle-residue-case'

const workspaceCaseId = 'workspace-data-lifecycle-residue-case'

const actor: ActorContext = {
  actorType: 'human',
  actorId: 'data-lifecycle-contract-owner',
  userId: 'data-lifecycle-contract-owner'
}

function serviceContext(db: KitmanDbValue) {
  return Context.empty().pipe(
    // SAFETY: test double; only the members this test exercises are provided.
    Context.add(Db, db as never),
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'owner' })
      })
    )
  )
}

function lifecycleCase(caseId: string, subjectKind: 'workspace' | 'runner_replica', subjectId: string, now: Date) {
  return {
    id: caseId,
    subjectKind,
    subjectId,
    workspaceId,
    teamId: null,
    requestedDisposition: 'erase' as const,
    policyDigest: 'a'.repeat(64),
    reasonClass: 'contract-residue',
    state: 'requested' as const,
    holdStatus: 'none' as const,
    resourceVersion: 1,
    containmentVersion: 0,
    ownerActorType: 'human',
    ownerActorId: actor.actorId,
    delegatedByUserId: null,
    requestIdempotencyKey: `${caseId}-request`,
    requestDigest: caseId === replicaCaseId ? 'b'.repeat(64) : 'c'.repeat(64),
    exportManifestId: null,
    erasureId: null,
    tombstoneId: null,
    residueUnknown: false,
    createdAt: now,
    updatedAt: now
  }
}

function cleanupCase(db: KitmanDbValue, caseId: string) {
  return Effect.gen(function* () {
    yield* db.delete(lifecycleOutbox).where(eq(lifecycleOutbox.caseId, caseId))
    yield* db.delete(lifecycleResidue).where(eq(lifecycleResidue.caseId, caseId))
    yield* db.delete(lifecycleEvents).where(eq(lifecycleEvents.caseId, caseId))
    yield* db.delete(lifecycleTransitions).where(eq(lifecycleTransitions.caseId, caseId))
    yield* db.delete(lifecycleRevocations).where(eq(lifecycleRevocations.caseId, caseId))
    yield* db.delete(lifecycleCases).where(eq(lifecycleCases.id, caseId))
  })
}

contract('DataLifecycle residue health contract', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(postgresUrl ?? 'postgres://unused') })
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const runtime = ManagedRuntime.make(database)

  afterAll(() =>
    Effect.runPromise(
      Effect.gen(function* () {
        if (postgresUrl === undefined) return
        yield* Effect.promise(() =>
          runtime.runPromise(
            Effect.gen(function* () {
              const db = yield* KitmanDb
              yield* cleanupCase(db, replicaCaseId)
              yield* cleanupCase(db, workspaceCaseId)
              yield* db.delete(storageDisposals).where(eq(storageDisposals.workspaceId, workspaceId))
              yield* db.delete(runs).where(eq(runs.id, runId))
              yield* db.delete(runnerReplicas).where(eq(runnerReplicas.id, replicaId))
              yield* db.delete(runners).where(eq(runners.id, runnerId))
              yield* db.delete(agents).where(eq(agents.id, agentId))
              yield* db.delete(agentHosts).where(eq(agentHosts.id, hostId))
            })
          )
        )
        yield* Effect.promise(() => runtime.dispose())
      })
    )
  )

  it.live('marks replica and Workspace residue unknown when a replica is stale under a healthy parent', () =>
    Effect.gen(function* () {
      const db = yield* Effect.promise(() => runtime.runPromise(KitmanDb))

      const now = yield* currentDate
      const staleReplicaHeartbeat = toDate(now.getTime() - (DefaultRunnerHeartbeatStaleAfterSeconds + 30) * 1000)

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            yield* cleanupCase(db, replicaCaseId)
            yield* cleanupCase(db, workspaceCaseId)
            yield* db.delete(runs).where(eq(runs.id, runId))
            yield* db.delete(runnerReplicas).where(eq(runnerReplicas.id, replicaId))
            yield* db.delete(runners).where(eq(runners.id, runnerId))
            yield* db.delete(agents).where(eq(agents.id, agentId))
            yield* db.delete(agentHosts).where(eq(agentHosts.id, hostId))
            yield* db.insert(agentHosts).values({
              id: hostId,
              name: 'Residue contract host',
              status: 'active',
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(agents).values({
              id: agentId,
              name: 'Residue contract agent',
              hostId,
              publicKey: 'residue-contract-public-key',
              metadata: encodeJsonStringSync({ workspaceId }),
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(runners).values({
              id: runnerId,
              workspaceId,
              agentIdentityId: agentId,
              teamAccessMode: 'all',
              name: 'Residue contract runner',
              lastHeartbeatAt: now,
              capabilitiesJson: {
                harnesses: [],
                configWriters: [],
                sandboxBackends: [],
                deliveryTools: [],
                bun: { available: false },
                secretProviderTypes: []
              }
            })
            yield* db.insert(runnerReplicas).values({
              id: replicaId,
              workspaceId,
              runnerId: runnerId,
              name: 'stale-replica',
              healthStatus: 'healthy',
              lastHeartbeatAt: staleReplicaHeartbeat,
              capacityJson: {},
              cacheHintsJson: [],
              telemetryJson: {}
            })
            yield* db.insert(runs).values({
              id: runId,
              workspaceId,
              loopId: 'residue-contract',
              // SAFETY: nothing here reads the Run's trigger.
              triggerJson: {} as never,
              // SAFETY: nor its state.
              stateJson: {} as never,
              resourceVersion: 1,
              claimable: false
            })
            yield* db.insert(stepAttempts).values({
              id: attemptId,
              workspaceId,
              runId,
              stepKey: 'work',
              sequence: 1,
              required: true,
              attempt: 1,
              status: 'running',
              // SAFETY: nothing here reads the attempt's manifest.
              inputManifestJson: {} as never,
              // SAFETY: nor its execution.
              executionJson: {} as never
            })
            yield* db.insert(workUnits).values({
              id: attemptId,
              workspaceId,
              runId,
              kind: 'agent_step',
              // A live lease, so no lease sweeper sharing this database takes the attempt back first.
              leaseOwnerId: runnerId,
              leaseRunnerReplicaId: replicaId,
              leaseId: 'residue-contract-lease',
              leaseExpiresAt: toDate(now.getTime() + 60 * 60 * 1000)
            })
            yield* db.insert(lifecycleCases).values(lifecycleCase(replicaCaseId, 'runner_replica', replicaId, now))
          })
        )
      )

      const service = yield* DataLifecycleService.pipe(
        Effect.provide(DataLifecycleServiceLive),
        Effect.provide(serviceContext(db))
      )

      const replicaResult = yield* service.transition(actor, {
        caseId: replicaCaseId,
        toState: 'draining',
        expectedResourceVersion: 1,
        idempotencyKey: 'replica-residue-transition',
        reasonClass: 'contract-residue'
      })

      expect(replicaResult).toMatchObject({ state: 'residue_unknown', residueUnknown: true })

      const [attempt] = yield* Effect.promise(() =>
        runtime.runPromise(
          db
            .select({ status: stepAttempts.status, failureSummary: stepAttempts.failureSummary })
            .from(stepAttempts)
            .where(eq(stepAttempts.id, attemptId))
        )
      )

      // The replica's running attempt is canceled.
      expect(attempt).toEqual({ status: 'canceled', failureSummary: 'offboarding_canceled' })

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            yield* cleanupCase(db, workspaceCaseId)
            yield* db
              .update(runnerReplicas)
              .set({
                status: 'active',
                drainState: 'accepting',
                healthStatus: 'healthy',
                lastHeartbeatAt: staleReplicaHeartbeat
              })
              .where(eq(runnerReplicas.id, replicaId))
            yield* db.update(runners).set({ status: 'active', lastHeartbeatAt: now }).where(eq(runners.id, runnerId))
            yield* db.insert(lifecycleCases).values(lifecycleCase(workspaceCaseId, 'workspace', workspaceId, now))
          })
        )
      )

      const workspaceResult = yield* service.transition(actor, {
        caseId: workspaceCaseId,
        toState: 'draining',
        expectedResourceVersion: 1,
        idempotencyKey: 'workspace-residue-transition',
        reasonClass: 'contract-residue'
      })

      expect(workspaceResult).toMatchObject({ state: 'residue_unknown', residueUnknown: true })
    })
  )
})

contract('DataLifecycle residue for stored objects', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(postgresUrl ?? 'postgres://unused') })
  const runtime = ManagedRuntime.make(KitmanDbLive.pipe(Layer.provide(client)))
  const id = `object-residue-${createId()}`

  const workspaceIds = [
    `${id}-workspace`,
    `${id}-task-workspace`,
    `${id}-export-workspace`,
    `${id}-export-retention-workspace`,
    `${id}-export-limit-workspace`
  ]

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb>) => Effect.promise(() => runtime.runPromise(effect))

  afterAll(() =>
    runtime
      .runPromise(
        KitmanDb.use(db =>
          Effect.gen(function* () {
            const caseIds = [
              `${id}-workspace-case`,
              `${id}-task-case`,
              `${id}-queued-case`,
              `${id}-export-case`,
              `${id}-export-retention-case`,
              `${id}-export-limit-case`
            ]

            yield* db.delete(lifecycleTombstones).where(inArray(lifecycleTombstones.caseId, caseIds))
            yield* db.delete(lifecycleErasures).where(inArray(lifecycleErasures.caseId, caseIds))
            yield* db.delete(lifecycleExportManifests).where(inArray(lifecycleExportManifests.caseId, caseIds))

            for (const caseId of caseIds) yield* cleanupCase(db, caseId)

            yield* db.delete(storageDisposals).where(inArray(storageDisposals.workspaceId, workspaceIds))
            yield* db.delete(workspaceStorage).where(inArray(workspaceStorage.workspaceId, workspaceIds))
            yield* db.delete(organizations).where(inArray(organizations.id, workspaceIds))
          })
        )
      )
      .finally(() => runtime.dispose())
  )

  /** A Workspace with one Task whose stored asset counts against its quota. */
  const seedStoredAsset = (workspaceId: string, put: (key: string) => Effect.Effect<void, Error>) =>
    run(
      KitmanDb.use(db =>
        Effect.gen(function* () {
          const now = yield* currentDate
          const taskId = `${workspaceId}-task`
          const objectKey = `workspaces/${workspaceId}/tasks/${taskId}/assets/asset/report.txt`

          yield* db
            .insert(organizations)
            .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
          yield* seedTeam(db, { workspaceId, teamId: `${workspaceId}-team`, key: 'RES' })
          yield* seedTask(db, { id: taskId, workspaceId, teamId: `${workspaceId}-team`, key: 'RES', number: 1 })
          yield* put(objectKey)
          yield* db.insert(taskAssets).values({
            id: `${workspaceId}-asset`,
            workspaceId,
            taskId,
            bucket: 'local',
            storageProvider: 'local',
            objectKey,
            filename: 'report.txt',
            contentType: 'text/plain',
            byteSize: 11,
            checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
            status: 'available',
            createdByActorType: 'human',
            createdByActorId: actor.actorId,
            uploadExpiresAt: now
          })
          yield* db.transaction(tx => useStorage(tx, { workspaceId, purpose: 'task_asset', bytes: 11 }))

          return { taskId, objectKey }
        })
      )
    )

  const erasesClean = (caseInput: {
    readonly caseId: string
    readonly workspaceId: string
    readonly subject: (taskId: string) => { readonly subjectKind: 'workspace' | 'task'; readonly subjectId: string }
    /** The asset was deleted, and its object queued, before the case began. */
    readonly deletedBefore?: boolean
  }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const objects = makeLocalObjectStorage(fs, yield* Path.Path, {
        baseUrl: 'http://localhost:3000',
        rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-residue-' }),
        maxBytes: 1024
      })

      const { workspaceId, caseId } = caseInput

      const { taskId, objectKey } = yield* seedStoredAsset(workspaceId, key =>
        objects.put(key, new TextEncoder().encode('hello world'), 'text/plain')
      )

      const db = yield* Effect.promise(() => runtime.runPromise(KitmanDb))
      const now = yield* currentDate

      if (caseInput.deletedBefore)
        yield* run(
          db.transaction(tx =>
            Effect.andThen(
              tx
                .update(taskAssets)
                .set({ status: 'deleted', deletedAt: now })
                .where(eq(taskAssets.workspaceId, workspaceId)),
              markForDisposal(tx, [{ workspaceId, objectKey, bytes: 11, purpose: 'task_asset' }])
            )
          )
        )

      yield* run(
        db.insert(lifecycleCases).values({
          ...lifecycleCase(caseId, 'workspace', workspaceId, now),
          ...caseInput.subject(taskId),
          workspaceId,
          requestIdempotencyKey: `${caseId}-request`,
          requestDigest: 'd'.repeat(64)
        })
      )

      const service = yield* DataLifecycleService.pipe(
        Effect.provide(DataLifecycleServiceLive),
        Effect.provide(serviceContext(db))
      )

      const contained = yield* service.transition(actor, {
        caseId,
        toState: 'draining',
        expectedResourceVersion: 1,
        idempotencyKey: `${caseId}-drain`,
        reasonClass: 'contract-residue'
      })

      // Its object is queued, so the case can't go on to export and erasure.
      expect(contained).toMatchObject({ state: 'residue_unknown', residueUnknown: true })
      expect(
        yield* Effect.flip(
          service.createExport(actor, {
            caseId,
            expectedResourceVersion: contained.resourceVersion,
            memberDigests: [],
            omissions: [],
            idempotencyKey: `${caseId}-early-export`
          })
        )
      ).toBeInstanceOf(Error)
      expect(yield* objects.digest(objectKey)).toBeDefined()

      yield* run(disposeStorage(db, objects, { now: toDate(now.getTime() + 60_000), workspaceId }))

      expect(yield* objects.digest(objectKey)).toBeUndefined()
      expect(yield* run(workspaceStorageUsage(db, workspaceId))).toMatchObject({ task_asset: { usedBytes: 0 } })

      const disposed = yield* service.get(actor, caseId)
      expect(disposed).toMatchObject({ state: 'draining', residueUnknown: false })

      const exported = yield* service.createExport(actor, {
        caseId,
        expectedResourceVersion: disposed.resourceVersion,
        memberDigests: [],
        omissions: [],
        idempotencyKey: `${caseId}-export`
      })

      expect(exported.manifest.omissions).toEqual([{ category: 'embeddings', reason: 'derived' }])

      const erased = yield* service.erase(actor, {
        caseId,
        expectedResourceVersion: exported.case.resourceVersion,
        reasonClass: 'contract-residue',
        retentionPolicyDigest: 'e'.repeat(64),
        holdSummary: 'none',
        idempotencyKey: `${caseId}-erase`
      })

      expect(erased.case).toMatchObject({ state: 'erased', residueUnknown: false })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

  it.live("doesn't finish a Workspace case clean until the worker deletes its queued object, then does", () =>
    erasesClean({
      caseId: `${id}-workspace-case`,
      workspaceId: `${id}-workspace`,
      subject: () => ({ subjectKind: 'workspace', subjectId: `${id}-workspace` })
    })
  )

  it.live("doesn't finish a Task case clean until the worker deletes its queued object, then does", () =>
    erasesClean({
      caseId: `${id}-task-case`,
      workspaceId: `${id}-task-workspace`,
      subject: taskId => ({ subjectKind: 'task', subjectId: taskId })
    })
  )

  it.live("doesn't finish a Task case clean while an object queued before it began is still there", () =>
    erasesClean({
      caseId: `${id}-queued-case`,
      workspaceId: `${id}-queued-workspace`,
      subject: taskId => ({ subjectKind: 'task', subjectId: taskId }),
      deletedBefore: true
    })
  )

  it.live('records the derived embeddings omission exactly once when caller already lists it', () =>
    Effect.gen(function* () {
      const db = yield* Effect.promise(() => runtime.runPromise(KitmanDb))
      const now = yield* currentDate
      const wsId = `${id}-export-workspace`
      const caseId = `${id}-export-case`

      yield* run(
        Effect.gen(function* () {
          yield* db.insert(organizations).values({ id: wsId, name: wsId, slug: wsId, createdAt: now })
          yield* db.insert(lifecycleCases).values({
            ...lifecycleCase(caseId, 'workspace', wsId, now),
            state: 'draining',
            workspaceId: wsId,
            subjectId: wsId,
            requestIdempotencyKey: `${caseId}-request`,
            requestDigest: 'f'.repeat(64)
          })
        })
      )

      const service = yield* DataLifecycleService.pipe(
        Effect.provide(DataLifecycleServiceLive),
        Effect.provide(serviceContext(db))
      )

      const exported = yield* service.createExport(actor, {
        caseId,
        expectedResourceVersion: 1,
        memberDigests: [],
        omissions: [
          { category: 'embeddings', reason: 'derived' },
          { category: 'logs', reason: 'retention' },
          { category: 'embeddings', reason: 'derived' }
        ],
        idempotencyKey: `${caseId}-export`
      })

      expect(exported.manifest.omissions).toEqual([
        { category: 'embeddings', reason: 'derived' },
        { category: 'logs', reason: 'retention' }
      ])
    })
  )

  it.live('preserves embeddings omission with another reason and appends derived once', () =>
    Effect.gen(function* () {
      const db = yield* Effect.promise(() => runtime.runPromise(KitmanDb))
      const now = yield* currentDate
      const wsId = `${id}-export-retention-workspace`
      const caseId = `${id}-export-retention-case`

      yield* run(
        Effect.gen(function* () {
          yield* db.insert(organizations).values({ id: wsId, name: wsId, slug: wsId, createdAt: now })
          yield* db.insert(lifecycleCases).values({
            ...lifecycleCase(caseId, 'workspace', wsId, now),
            state: 'draining',
            workspaceId: wsId,
            subjectId: wsId,
            requestIdempotencyKey: `${caseId}-request`,
            requestDigest: '1'.repeat(64)
          })
        })
      )

      const service = yield* DataLifecycleService.pipe(
        Effect.provide(DataLifecycleServiceLive),
        Effect.provide(serviceContext(db))
      )

      const exported = yield* service.createExport(actor, {
        caseId,
        expectedResourceVersion: 1,
        memberDigests: [],
        omissions: [{ category: 'embeddings', reason: 'retention' }],
        idempotencyKey: `${caseId}-export`
      })

      expect(exported.manifest.omissions).toEqual([
        { category: 'embeddings', reason: 'retention' },
        { category: 'embeddings', reason: 'derived' }
      ])
    })
  )

  it.live('rejects 1,000 omissions without derived embeddings omission with BadRequestError', () =>
    Effect.gen(function* () {
      const db = yield* Effect.promise(() => runtime.runPromise(KitmanDb))
      const now = yield* currentDate
      const wsId = `${id}-export-limit-workspace`
      const caseId = `${id}-export-limit-case`

      yield* run(
        Effect.gen(function* () {
          yield* db.insert(organizations).values({ id: wsId, name: wsId, slug: wsId, createdAt: now })
          yield* db.insert(lifecycleCases).values({
            ...lifecycleCase(caseId, 'workspace', wsId, now),
            state: 'draining',
            workspaceId: wsId,
            subjectId: wsId,
            requestIdempotencyKey: `${caseId}-request`,
            requestDigest: '2'.repeat(64)
          })
        })
      )

      const service = yield* DataLifecycleService.pipe(
        Effect.provide(DataLifecycleServiceLive),
        Effect.provide(serviceContext(db))
      )

      const failure = yield* Effect.flip(
        service.createExport(actor, {
          caseId,
          expectedResourceVersion: 1,
          memberDigests: [],
          omissions: Array.from({ length: 1_000 }, (_, i) => ({ category: `logs-${i}`, reason: 'retention' as const })),
          idempotencyKey: `${caseId}-export`
        })
      )

      expect(failure).toBeInstanceOf(BadRequestError)
      expect(failure.message).toContain('1,000 omissions')
    })
  )
})
