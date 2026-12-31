import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId, embedderSpaceKey } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  contextEmbeddings,
  embedderKindEnumerations,
  embedders,
  embeddingSources,
  embeddingUsage,
  organizations,
  runnerReplicas,
  runners,
  teams,
  users,
  workspaceEmbedderSelection
} from '@kitman/db'
import { enqueueEmbeddingSourceIn } from '@kitman/db/embeddings'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { TeamKey, UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, sql } from 'drizzle-orm'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Predicate from 'effect/Predicate'
import * as Redacted from 'effect/Redacted'
import * as SqlClient from 'effect/sql/SqlClient'
import { KitmanDb, KitmanDbLive } from './db'
import {
  EmbedderIndex,
  embedderIndexName,
  EmbedderIndexLive,
  quoteSqlIdentifier,
  quoteSqlLiteral
} from './embedder-index'
import {
  enumerateEmbedderKindPageIn,
  readActiveEmbedderIn,
  retireEmbedder,
  runEmbedderLifecyclePass,
  trySwapEmbedderIn
} from './embedder-lifecycle'
import {
  claimEmbeddingIn,
  completeEmbeddingIn,
  EmbeddingSourceRegistry,
  enqueueQueryEmbeddingIn,
  makeEmbeddingSourceRegistry,
  type EmbeddingSourceKindHandler,
  type EmbeddingSourceRegistryValue
} from './embedding-work-units'
import { makeTaskEmbeddingSource, taskEmbeddingSource } from './task-embedding-source'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `elc-${process.pid}-${wallClockMillis().toString(36)}-${createId().slice(-6)}`

const spaceA = embedderSpaceKey({ model: 'lifecycle-model-a', revision: 'v1', dimensions: 3 })

const spaceB = embedderSpaceKey({ model: 'lifecycle-model-b', revision: 'v1', dimensions: 3 })

const requireDefined = <Value>(value: Value | undefined, label: string): Value => {
  if (value === undefined) throw new Error(`Expected ${label} to be defined`)

  return value
}

const requireEnumerable = (
  handler: EmbeddingSourceKindHandler
): EmbeddingSourceKindHandler & {
  readonly enumerate: NonNullable<EmbeddingSourceKindHandler['enumerate']>
} => {
  if (handler.enumerate === undefined) throw new Error(`Expected ${handler.kind} to define enumerate`)

  return { ...handler, enumerate: handler.enumerate }
}

const readIndexRow = (indexName: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const client = yield* SqlClient.SqlClient
      const conn = yield* client.reserve

      const rows = yield* conn.execute(
        `SELECT i.indisvalid AS valid
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_index i ON i.indexrelid = c.oid
         WHERE n.nspname = current_schema()
           AND c.relname = $1
           AND i.indrelid = to_regclass(format('%I.context_embeddings', current_schema()))`,
        [indexName],
        undefined
      )

      const row = rows[0]

      return Predicate.isObject(row) && Predicate.hasProperty(row, 'valid') ? { valid: row.valid === true } : undefined
    })
  )

contract('Embedder backfill, fenced blue/green swap, retirement, and crash recovery on real Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused'), maxConnections: 8 })
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const indexLayer = EmbedderIndexLive.pipe(Layer.provide(client))
  const notifications = NotificationsPgLive.pipe(Layer.provide(client))
  const admission = TaskEventAdmissionLive.pipe(Layer.provide(Layer.merge(database, notifications)))
  const tasksLayer = TasksLive.pipe(Layer.provide(admission), Layer.provideMerge(client))

  const runtime = ManagedRuntime.make(Layer.mergeAll(database, client, indexLayer, tasksLayer))

  const createdEmbedderIds: string[] = []

  const run = <A, E>(
    effect: Effect.Effect<A, E, KitmanDb | SqlClient.SqlClient | EmbedderIndex | TaskCommands | TeamCommands>
  ) => runtime.runPromise(effect)

  const makeWorkspace = (label: string) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const teamCommands = yield* TeamCommands
      const now = toDate(wallClockMillis())
      const workspaceId = `${prefix}-ws-${label}-${createId().slice(-6)}`
      const userId = `${workspaceId}-user`
      const actor: Actor = { type: 'human', id: UserId.make(userId) }

      yield* db.insert(organizations).values({
        id: workspaceId,
        name: `WS ${label}`,
        slug: workspaceId,
        createdAt: now
      })

      yield* db.insert(users).values({
        id: userId,
        name: `User ${label}`,
        email: `${userId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now
      })

      const team = yield* teamCommands.create({
        workspaceId,
        name: `Team ${label}`,
        key: TeamKey.make(
          `T${createId()
            .slice(-4)
            .toUpperCase()
            .replace(/[^A-Z0-9]/g, 'X')}`
        ),
        creator: UserId.make(userId),
        actor
      })

      const runnerId = `${workspaceId}-runner`
      const hostId = `${runnerId}-host`
      const agentId = `${runnerId}-agent`
      const replicaId = `${runnerId}-replica`

      yield* db.insert(agentHosts).values({
        id: hostId,
        name: `Host ${label}`,
        status: 'active',
        createdAt: now,
        updatedAt: now
      })

      yield* db.insert(agents).values({
        id: agentId,
        name: `Agent ${label}`,
        hostId,
        status: 'active',
        mode: 'autonomous',
        publicKey: '{}',
        createdAt: now,
        updatedAt: now
      })

      yield* db.insert(runners).values({
        id: runnerId,
        workspaceId,
        agentIdentityId: agentId,
        name: `Runner ${label}`,
        scopeKind: 'workspace',
        teamAccessMode: 'all',
        status: 'active',
        capabilitiesJson: {
          harnesses: [],
          configWriters: [],
          sandboxBackends: [],
          deliveryTools: [],
          bun: { available: true },
          secretProviderTypes: []
        },
        createdAt: now,
        updatedAt: now
      })

      yield* db.insert(runnerReplicas).values({
        id: replicaId,
        workspaceId,
        runnerId,
        name: 'primary',
        status: 'active',
        healthStatus: 'healthy',
        capacityJson: { ioConcurrency: 1, computeConcurrency: 1 },
        lastHeartbeatAt: now,
        createdAt: now,
        updatedAt: now
      })

      return { workspaceId, userId, actor, teamId: team.id, runnerId, replicaId, now }
    })

  const seedEmbedder = (input: {
    readonly workspaceId: string
    readonly spaceKey: string
    readonly model: string
    readonly state: 'backfilling' | 'active' | 'retired'
    readonly createdBy: string
    readonly now: Date
    readonly select?: boolean
  }) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const embedderId = `${input.workspaceId}-emb-${createId().slice(-8)}`

      createdEmbedderIds.push(embedderId)

      yield* db.insert(embedders).values({
        id: embedderId,
        workspaceId: input.workspaceId,
        spaceKey: input.spaceKey,
        model: input.model,
        revision: 'v1',
        dimensions: 3,
        state: input.state,
        createdBy: input.createdBy,
        createdAt: input.now,
        updatedAt: input.now
      })

      if (input.select === true) {
        yield* db
          .insert(workspaceEmbedderSelection)
          .values({
            workspaceId: input.workspaceId,
            embedderId,
            savedBy: input.createdBy,
            savedAt: input.now
          })
          .onConflictDoUpdate({
            target: workspaceEmbedderSelection.workspaceId,
            set: { embedderId, savedBy: input.createdBy, savedAt: input.now }
          })
      }

      return embedderId
    })

  const runPassForWorkspace = (
    workspaceId: string,
    registry: EmbeddingSourceRegistryValue,
    options?: { readonly maxPagesPerKind?: number; readonly now?: Date }
  ) =>
    runEmbedderLifecyclePass({ ...options, workspaceId }).pipe(Effect.provideService(EmbeddingSourceRegistry, registry))

  const drainIndexWorkForSpace = (
    ws: {
      readonly workspaceId: string
      readonly teamId: string
      readonly runnerId: string
      readonly replicaId: string
    },
    spaceKey: string,
    registry: EmbeddingSourceRegistryValue
  ) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      let completed = 0

      for (;;) {
        const claim = yield* db.transaction(tx =>
          claimEmbeddingIn(
            tx,
            {
              runnerId: ws.runnerId,
              runnerReplicaId: ws.replicaId,
              workspaceId: ws.workspaceId,
              teamIds: [ws.teamId],
              wholeWorkspace: true,
              spaceKeys: [spaceKey],
              maxInputs: 20
            },
            registry
          )
        )

        const unit = claim.workUnit

        if (unit === undefined) return completed

        const results = (unit.sources ?? []).flatMap(source =>
          source.slices.map(slice => ({
            sourceType: source.sourceType,
            sourceId: source.sourceId,
            sliceId: slice.sliceId,
            vector: [1, 0, 0]
          }))
        )

        yield* db.transaction(tx =>
          completeEmbeddingIn(
            tx,
            {
              unitId: unit.id,
              fencingToken: unit.fencingToken,
              results,
              refused: [],
              usage: { inputTokens: results.length * 4 }
            },
            registry
          )
        )

        completed += unit.sources?.length ?? 0
      }
    })

  afterAll(() =>
    runtime
      .runPromise(
        Effect.gen(function* () {
          const index = yield* EmbedderIndex

          for (const embedderId of createdEmbedderIds) {
            yield* index.drop({ embedderId }).pipe(Effect.ignore)
          }
        })
      )
      .finally(() => runtime.dispose())
  )

  it('backfills B while keeping queries on A, swaps only after enumeration completes and queue drains, then drops A', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const index = yield* EmbedderIndex
        const taskCommands = yield* TaskCommands
        const ws = yield* makeWorkspace('blue-green')
        const registry = makeEmbeddingSourceRegistry([taskEmbeddingSource])

        const embedderA = yield* seedEmbedder({
          workspaceId: ws.workspaceId,
          spaceKey: spaceA,
          model: 'lifecycle-model-a',
          state: 'active',
          createdBy: ws.userId,
          now: ws.now,
          select: true
        })

        yield* index.ensure({ embedderId: embedderA, dimensions: 3 })

        // Mark A's task enumeration complete so the test focuses on B's backfill.
        yield* db.insert(embedderKindEnumerations).values({
          embedderId: embedderA,
          kind: 'task',
          cursor: null,
          completedAt: ws.now
        })

        const task1 = yield* taskCommands.create({
          workspaceId: ws.workspaceId,
          teamId: ws.teamId,
          title: 'First existing task',
          origin: { kind: 'manual' },
          actor: ws.actor
        })

        const task2 = yield* taskCommands.create({
          workspaceId: ws.workspaceId,
          teamId: ws.teamId,
          title: 'Second existing task',
          origin: { kind: 'manual' },
          actor: ws.actor
        })

        yield* drainIndexWorkForSpace(ws, spaceA, registry)

        // Seed usage for A to verify it stays under A's id until retirement deletes A's row.
        const usageBeforeRetire = yield* db
          .select()
          .from(embeddingUsage)
          .where(eq(embeddingUsage.embedderId, embedderA))

        expect(usageBeforeRetire.length).toBeGreaterThan(0)

        // Now select B in backfilling state while A remains active.
        const embedderB = yield* seedEmbedder({
          workspaceId: ws.workspaceId,
          spaceKey: spaceB,
          model: 'lifecycle-model-b',
          state: 'backfilling',
          createdBy: ws.userId,
          now: ws.now,
          select: true
        })

        // Queries still see ONLY A as active, and query work units for B are not claimed.
        const activeBeforeSwap = yield* db.transaction(tx => readActiveEmbedderIn(tx, ws.workspaceId))
        expect(activeBeforeSwap?.id).toBe(embedderA)

        yield* db.transaction(tx =>
          enqueueQueryEmbeddingIn(tx, {
            workspaceId: ws.workspaceId,
            teamId: ws.teamId,
            embedderId: embedderB,
            spaceKey: spaceB,
            query: 'should not claim while backfilling',
            now: ws.now
          })
        )

        const claimQueryB = yield* db.transaction(tx =>
          claimEmbeddingIn(
            tx,
            {
              runnerId: ws.runnerId,
              runnerReplicaId: ws.replicaId,
              workspaceId: ws.workspaceId,
              teamIds: [ws.teamId],
              wholeWorkspace: true,
              spaceKeys: [spaceB],
              maxInputs: 10
            },
            registry
          )
        )

        expect(claimQueryB.workUnit).toBeUndefined()

        // Run lifecycle pass with NO Runner draining B: B enumerates tasks and stays backfilling while A keeps serving.
        const pass1 = yield* runPassForWorkspace(ws.workspaceId, registry)
        expect(pass1.enumeratedPages).toBeGreaterThanOrEqual(1)
        expect(pass1.swapped).toEqual([])

        const activeStillA = yield* db.transaction(tx => readActiveEmbedderIn(tx, ws.workspaceId))
        expect(activeStillA?.id).toBe(embedderA)

        const queuedForB = yield* db
          .select({ sourceId: embeddingSources.sourceId, status: embeddingSources.status })
          .from(embeddingSources)
          .where(eq(embeddingSources.embedderId, embedderB))

        expect(queuedForB.map(r => r.sourceId).sort()).toEqual([task1.id, task2.id].sort())
        expect(queuedForB.every(r => r.status === 'pending')).toBe(true)

        // Drain B's indexing queue, then run another pass -> B swaps in, A retires, A's index and rows are removed.
        expect(yield* drainIndexWorkForSpace(ws, spaceB, registry)).toBe(2)

        const pass2 = yield* runPassForWorkspace(ws.workspaceId, registry)
        expect(pass2.swapped).toContainEqual({ activatedId: embedderB, retiredIds: [embedderA] })
        expect(pass2.retired.some(r => r.embedderId === embedderA && r.indexDropped && r.rowDeleted)).toBe(true)

        const activeAfterSwap = yield* db.transaction(tx => readActiveEmbedderIn(tx, ws.workspaceId))
        expect(activeAfterSwap?.id).toBe(embedderB)

        // A's index and rows are all gone; B's index is valid and rows exist.
        expect(yield* readIndexRow(embedderIndexName(embedderA))).toBeUndefined()
        expect(yield* readIndexRow(embedderIndexName(embedderB))).toEqual({ valid: true })

        const [remainingA, remainingVectorsA, remainingSourcesA, remainingEnumsA, remainingUsageA] = yield* Effect.all([
          db.select().from(embedders).where(eq(embedders.id, embedderA)),
          db.select().from(contextEmbeddings).where(eq(contextEmbeddings.embedderId, embedderA)),
          db.select().from(embeddingSources).where(eq(embeddingSources.embedderId, embedderA)),
          db.select().from(embedderKindEnumerations).where(eq(embedderKindEnumerations.embedderId, embedderA)),
          db.select().from(embeddingUsage).where(eq(embeddingUsage.embedderId, embedderA))
        ])

        expect(remainingA).toHaveLength(0)
        expect(remainingVectorsA).toHaveLength(0)
        expect(remainingSourcesA).toHaveLength(0)
        expect(remainingEnumsA).toHaveLength(0)
        expect(remainingUsageA).toHaveLength(0)

        const vectorsB = yield* db
          .select({ sourceId: contextEmbeddings.sourceId })
          .from(contextEmbeddings)
          .where(eq(contextEmbeddings.embedderId, embedderB))

        expect(vectorsB.map(r => r.sourceId).sort()).toEqual([task1.id, task2.id].sort())
      })
    ))

  it('refuses to swap when queue is empty before enumeration completes, and does not let failed sources block swap', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const ws = yield* makeWorkspace('swap-guards')
        const registry = makeEmbeddingSourceRegistry([taskEmbeddingSource])

        const embedderA = yield* seedEmbedder({
          workspaceId: ws.workspaceId,
          spaceKey: spaceA,
          model: 'lifecycle-model-a',
          state: 'active',
          createdBy: ws.userId,
          now: ws.now
        })

        const embedderB = yield* seedEmbedder({
          workspaceId: ws.workspaceId,
          spaceKey: spaceB,
          model: 'lifecycle-model-b',
          state: 'backfilling',
          createdBy: ws.userId,
          now: ws.now,
          select: true
        })

        // Queue is completely empty, but enumeration is NOT complete -> MUST NOT swap.
        const beforeEnum = yield* db.transaction(tx =>
          trySwapEmbedderIn(tx, {
            workspaceId: ws.workspaceId,
            embedderId: embedderB,
            registry,
            now: ws.now
          })
        )

        expect(beforeEnum).toEqual({ swapped: false, reason: 'enumeration_incomplete' })

        // Complete enumeration, add a leased row (even with status = 'failed') -> MUST NOT swap while leased.
        yield* db.insert(embedderKindEnumerations).values({
          embedderId: embedderB,
          kind: 'task',
          cursor: null,
          completedAt: ws.now
        })

        yield* db.insert(embeddingSources).values({
          workspaceId: ws.workspaceId,
          embedderId: embedderB,
          sourceType: 'task',
          sourceId: 'leased-task',
          parentType: 'task',
          parentId: 'leased-task',
          ownerTeamId: ws.teamId,
          status: 'failed',
          generation: 1n,
          enqueuedAt: ws.now,
          leaseWorkUnitId: 'unit-in-flight'
        })

        const whileLeased = yield* db.transaction(tx =>
          trySwapEmbedderIn(tx, {
            workspaceId: ws.workspaceId,
            embedderId: embedderB,
            registry,
            now: ws.now
          })
        )

        expect(whileLeased).toEqual({ swapped: false, reason: 'queue_not_empty' })

        // Clear lease so source is unleased 'failed' -> MUST swap now (failed sources do not hold swap).
        yield* db
          .update(embeddingSources)
          .set({ leaseWorkUnitId: null, error: 'too_large' })
          .where(and(eq(embeddingSources.embedderId, embedderB), eq(embeddingSources.sourceId, 'leased-task')))

        const withFailedOnly = yield* db.transaction(tx =>
          trySwapEmbedderIn(tx, {
            workspaceId: ws.workspaceId,
            embedderId: embedderB,
            registry,
            now: ws.now
          })
        )

        expect(withFailedOnly).toEqual({ swapped: true, activatedId: embedderB, retiredIds: [embedderA] })
      })
    ))

  it('fences concurrent Task writes against the swap transaction in both orderings', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const ws = yield* makeWorkspace('swap-concurrency')
        const registry = makeEmbeddingSourceRegistry([taskEmbeddingSource])

        const embedderA = yield* seedEmbedder({
          workspaceId: ws.workspaceId,
          spaceKey: spaceA,
          model: 'lifecycle-model-a',
          state: 'active',
          createdBy: ws.userId,
          now: ws.now
        })

        const embedderB = yield* seedEmbedder({
          workspaceId: ws.workspaceId,
          spaceKey: spaceB,
          model: 'lifecycle-model-b',
          state: 'backfilling',
          createdBy: ws.userId,
          now: ws.now,
          select: true
        })

        yield* db.insert(embedderKindEnumerations).values({
          embedderId: embedderB,
          kind: 'task',
          cursor: null,
          completedAt: ws.now
        })

        // Ordering 1: Task write acquires FOR SHARE before swap tries FOR UPDATE -> swap waits, sees new row, declines swap.
        const writeLocked = yield* Deferred.make<void>()
        const releaseWrite = yield* Deferred.make<void>()

        const writer1 = yield* Effect.forkChild(
          db.transaction(tx =>
            Effect.gen(function* () {
              yield* enqueueEmbeddingSourceIn(tx, {
                workspaceId: ws.workspaceId,
                sourceType: 'task',
                sourceId: 'concurrent-task-before-swap',
                parentType: 'task',
                parentId: 'concurrent-task-before-swap',
                ownerTeamId: ws.teamId,
                now: ws.now
              })
              yield* Deferred.succeed(writeLocked, undefined)
              yield* Deferred.await(releaseWrite)
            })
          )
        )

        yield* Deferred.await(writeLocked)

        const swap1Fiber = yield* Effect.forkChild(
          db.transaction(tx =>
            trySwapEmbedderIn(tx, {
              workspaceId: ws.workspaceId,
              embedderId: embedderB,
              registry,
              now: ws.now
            })
          )
        )

        // Give Postgres time to block swap1 behind writer1's FOR SHARE lock.
        yield* Effect.sleep('100 millis')
        yield* Deferred.succeed(releaseWrite, undefined)
        yield* Fiber.join(writer1)
        const swap1Result = yield* Fiber.join(swap1Fiber)

        expect(swap1Result).toEqual({ swapped: false, reason: 'queue_not_empty' })

        // Drain concurrent-task-before-swap for B so B's queue is empty again.
        yield* db
          .update(embeddingSources)
          .set({ status: 'active' })
          .where(
            and(
              eq(embeddingSources.embedderId, embedderB),
              eq(embeddingSources.sourceId, 'concurrent-task-before-swap')
            )
          )

        // Ordering 2: Swap acquires FOR UPDATE before Task write runs FOR SHARE -> swap commits (B active, A retired),
        // then Task write re-evaluates WHERE state <> 'retired' and enqueues for B ONLY (never A).
        const swapLocked = yield* Deferred.make<void>()
        const releaseSwap = yield* Deferred.make<void>()

        const swap2Fiber = yield* Effect.forkChild(
          db.transaction(tx =>
            Effect.gen(function* () {
              // Lock in the same order as trySwapEmbedderIn so the test holds the fence open across the concurrent write.
              yield* tx
                .select({ id: embedders.id })
                .from(embedders)
                .where(eq(embedders.workspaceId, ws.workspaceId))
                .orderBy(sql`${embedders.id} ASC`)
                .for('update')

              yield* Deferred.succeed(swapLocked, undefined)
              yield* Deferred.await(releaseSwap)

              return yield* trySwapEmbedderIn(tx, {
                workspaceId: ws.workspaceId,
                embedderId: embedderB,
                registry,
                now: ws.now
              })
            })
          )
        )

        yield* Deferred.await(swapLocked)

        const writer2 = yield* Effect.forkChild(
          db.transaction(tx =>
            enqueueEmbeddingSourceIn(tx, {
              workspaceId: ws.workspaceId,
              sourceType: 'task',
              sourceId: 'concurrent-task-after-swap',
              parentType: 'task',
              parentId: 'concurrent-task-after-swap',
              ownerTeamId: ws.teamId,
              now: ws.now
            })
          )
        )

        yield* Effect.sleep('100 millis')
        yield* Deferred.succeed(releaseSwap, undefined)
        const swap2Result = yield* Fiber.join(swap2Fiber)
        yield* Fiber.join(writer2)

        expect(swap2Result).toEqual({ swapped: true, activatedId: embedderB, retiredIds: [embedderA] })

        const enqueuedAfter = yield* db
          .select({ embedderId: embeddingSources.embedderId, status: embeddingSources.status })
          .from(embeddingSources)
          .where(
            and(
              eq(embeddingSources.workspaceId, ws.workspaceId),
              eq(embeddingSources.sourceId, 'concurrent-task-after-swap')
            )
          )

        expect(enqueuedAfter).toEqual([{ embedderId: embedderB, status: 'pending' }])
      })
    ))

  it('recovers from an invalid interrupted index for B and a retired A whose index was not yet dropped', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const client = yield* SqlClient.SqlClient
        const index = yield* EmbedderIndex
        const ws = yield* makeWorkspace('crash-recovery')
        const registry = makeEmbeddingSourceRegistry([taskEmbeddingSource])

        const embedderA = yield* seedEmbedder({
          workspaceId: ws.workspaceId,
          spaceKey: spaceA,
          model: 'lifecycle-model-a',
          state: 'retired',
          createdBy: ws.userId,
          now: ws.now
        })

        // Simulate A having a valid index and rows left behind when the worker crashed after retiring A.
        yield* index.ensure({ embedderId: embedderA, dimensions: 3 })
        yield* db.insert(embeddingSources).values({
          workspaceId: ws.workspaceId,
          embedderId: embedderA,
          sourceType: 'task',
          sourceId: 'old-a-task',
          parentType: 'task',
          parentId: 'old-a-task',
          ownerTeamId: ws.teamId,
          status: 'active',
          generation: 1n,
          enqueuedAt: ws.now
        })

        const embedderB = yield* seedEmbedder({
          workspaceId: ws.workspaceId,
          spaceKey: spaceB,
          model: 'lifecycle-model-b',
          state: 'backfilling',
          createdBy: ws.userId,
          now: ws.now,
          select: true
        })

        // Simulate an interrupted CREATE INDEX CONCURRENTLY for B by marking its index invalid.
        const indexNameB = embedderIndexName(embedderB)

        yield* Effect.scoped(
          Effect.gen(function* () {
            const conn = yield* client.reserve

            yield* conn.executeUnprepared(
              `CREATE INDEX ${quoteSqlIdentifier(indexNameB)} ON "context_embeddings" USING hnsw ((("embedding"::halfvec(3))) halfvec_cosine_ops) WHERE "embedder_id" = ${quoteSqlLiteral(embedderB)}`,
              [],
              undefined
            )
            yield* conn.execute(
              `UPDATE pg_index SET indisvalid = false WHERE indexrelid = (
                SELECT c.oid FROM pg_class c
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = current_schema() AND c.relname = $1
              )`,
              [indexNameB],
              undefined
            )
          })
        )

        expect(yield* readIndexRow(indexNameB)).toEqual({ valid: false })

        // Single lifecycle pass rebuilds B's invalid index, completes enumeration, swaps B active, drops A's index and deletes A's row.
        const pass = yield* runPassForWorkspace(ws.workspaceId, registry)
        expect(pass.ensuredIndexes).toContain(embedderB)
        expect(pass.swapped).toContainEqual({ activatedId: embedderB, retiredIds: [] })
        expect(pass.retired.some(r => r.embedderId === embedderA && r.indexDropped && r.rowDeleted)).toBe(true)

        expect(yield* readIndexRow(indexNameB)).toEqual({ valid: true })
        expect(yield* readIndexRow(embedderIndexName(embedderA))).toBeUndefined()

        const [rowB] = yield* db.select().from(embedders).where(eq(embedders.id, embedderB))
        const rowsA = yield* db.select().from(embedders).where(eq(embedders.id, embedderA))
        expect(rowB?.state).toBe('active')
        expect(rowsA).toHaveLength(0)

        // Calling retireEmbedder again when A is already gone is a safe no-op.
        const retryRetire = yield* retireEmbedder(embedderA)
        expect(retryRetire).toEqual({ embedderId: embedderA, indexDropped: false, rowDeleted: false })

        // Simulate crash between dropping index and deleting row.
        const embedderC = yield* seedEmbedder({
          workspaceId: ws.workspaceId,
          spaceKey: spaceA,
          model: 'lifecycle-model-c',
          state: 'retired',
          createdBy: ws.userId,
          now: ws.now
        })

        const retireC = yield* retireEmbedder(embedderC)
        expect(retireC).toEqual({ embedderId: embedderC, indexDropped: false, rowDeleted: true })
      })
    ))

  it('resumes enumeration from cursor, preserves enqueued_at, distinguishes pending vs stale, skips retired, and enumerates newly registered kinds for active Embedders', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const taskCommands = yield* TaskCommands
        const ws = yield* makeWorkspace('enum-and-new-kind')

        const activeEmb = yield* seedEmbedder({
          workspaceId: ws.workspaceId,
          spaceKey: spaceA,
          model: 'lifecycle-model-a',
          state: 'active',
          createdBy: ws.userId,
          now: ws.now,
          select: true
        })

        const retiredEmb = yield* seedEmbedder({
          workspaceId: ws.workspaceId,
          spaceKey: spaceB,
          model: 'lifecycle-model-b',
          state: 'retired',
          createdBy: ws.userId,
          now: ws.now
        })

        const createdIds: string[] = []

        for (let i = 0; i < 3; i += 1) {
          const task = yield* taskCommands.create({
            workspaceId: ws.workspaceId,
            teamId: ws.teamId,
            title: `Enum task ${i}`,
            origin: { kind: 'manual' },
            actor: ws.actor
          })

          createdIds.push(task.id)
        }

        createdIds.sort()
        const firstId = requireDefined(createdIds[0], 'firstId')
        const secondId = requireDefined(createdIds[1], 'secondId')
        const thirdId = requireDefined(createdIds[2], 'thirdId')

        // Set an earlier enqueued_at on firstId (pending) and insert vectors on secondId (stale on conflict).
        const earlier = toDate(ws.now.getTime() - 60_000)

        yield* db
          .update(embeddingSources)
          .set({ enqueuedAt: earlier })
          .where(and(eq(embeddingSources.embedderId, activeEmb), eq(embeddingSources.sourceId, firstId)))

        yield* db.insert(contextEmbeddings).values({
          id: createId(),
          workspaceId: ws.workspaceId,
          ownerTeamId: ws.teamId,
          embedderId: activeEmb,
          sourceType: 'task',
          sourceId: secondId,
          parentType: 'task',
          parentId: secondId,
          sliceKind: 'title',
          sliceId: 'title',
          contentHash: 'h',
          slicerVersion: 'task-v1',
          embedding: [1, 0, 0],
          createdAt: ws.now,
          updatedAt: ws.now
        })

        // Enumerate page 1 (pageSize: 1) and check cursor persistence + pending/stale/enqueued_at behavior.
        const pagedTaskHandler = requireEnumerable(makeTaskEmbeddingSource({ pageSize: 1 }))

        const page1 = yield* db.transaction(tx =>
          enumerateEmbedderKindPageIn(tx, {
            embedderId: activeEmb,
            workspaceId: ws.workspaceId,
            handler: pagedTaskHandler,
            now: ws.now
          })
        )

        expect(page1).toEqual({
          status: 'progressed',
          enqueued: 1,
          completed: false,
          nextAfter: firstId
        })

        // Retired embedder is skipped.
        const retiredPage = yield* db.transaction(tx =>
          enumerateEmbedderKindPageIn(tx, {
            embedderId: retiredEmb,
            workspaceId: ws.workspaceId,
            handler: pagedTaskHandler,
            now: ws.now
          })
        )

        expect(retiredPage).toEqual({ status: 'skipped_retired' })

        // Finish remaining pages from persisted cursor.
        const passFinishTasks = yield* runPassForWorkspace(
          ws.workspaceId,
          makeEmbeddingSourceRegistry([pagedTaskHandler])
        )

        expect(passFinishTasks.enumeratedPages).toBe(2)

        const taskSourceRows = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.embedderId, activeEmb), eq(embeddingSources.sourceType, 'task')))

        const bySourceId = new Map(taskSourceRows.map(row => [row.sourceId, row]))
        expect(bySourceId.get(firstId ?? '')?.status).toBe('pending')
        expect(bySourceId.get(firstId ?? '')?.enqueuedAt.getTime()).toBe(earlier.getTime())
        expect(bySourceId.get(secondId ?? '')?.status).toBe('stale')
        expect(bySourceId.get(thirdId ?? '')?.status).toBe('pending')

        // Now register a brand-new kind AFTER activeEmb is already 'active' and task enumeration is complete.
        const customKindHandler: EmbeddingSourceKindHandler = {
          kind: 'custom_doc',
          read: (_tx, sourceId) =>
            Effect.succeed({
              status: 'found',
              effectiveTeamId: null,
              eligible: true,
              parent: { parentType: 'custom_doc', parentId: sourceId },
              slices: [{ sliceKind: 'body', sliceId: 'body:0', contentHash: 'h', text: `Doc ${sourceId}` }]
            }),
          enumerate: (_tx, _workspaceId, after) =>
            Effect.succeed(after === undefined ? { ids: ['doc-1'], nextAfter: 'doc-1' } : { ids: ['doc-2'] })
        }

        const passNewKind = yield* runPassForWorkspace(
          ws.workspaceId,
          makeEmbeddingSourceRegistry([taskEmbeddingSource, customKindHandler])
        )

        expect(passNewKind.enumeratedPages).toBeGreaterThanOrEqual(2)

        const docRows = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.embedderId, activeEmb), eq(embeddingSources.sourceType, 'custom_doc')))

        const retiredDocRows = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.embedderId, retiredEmb), eq(embeddingSources.sourceType, 'custom_doc')))

        expect(docRows.map(r => r.sourceId).sort()).toEqual(['doc-1', 'doc-2'])
        expect(docRows.every(r => r.status === 'pending' && r.ownerTeamId === null)).toBe(true)
        expect(retiredDocRows).toHaveLength(0)

        const [enumState] = yield* db
          .select()
          .from(embedderKindEnumerations)
          .where(
            and(eq(embedderKindEnumerations.embedderId, activeEmb), eq(embedderKindEnumerations.kind, 'custom_doc'))
          )

        expect(enumState?.completedAt).not.toBeNull()
        expect(enumState?.cursor).toBe('doc-2')
      })
    ))

  it('returns locked without advancing cursor when a referenced Team row is locked FOR UPDATE', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const teamCommands = yield* TeamCommands
        const ws = yield* makeWorkspace('enum-locked-team')

        const optedOutTeam = yield* teamCommands.create({
          workspaceId: ws.workspaceId,
          name: 'Team locked private',
          key: TeamKey.make(
            `P${createId()
              .slice(-4)
              .toUpperCase()
              .replace(/[^A-Z0-9]/g, 'X')}`
          ),
          creator: UserId.make(ws.userId),
          actor: ws.actor
        })

        const activeEmb = yield* seedEmbedder({
          workspaceId: ws.workspaceId,
          spaceKey: spaceA,
          model: 'lifecycle-model-a',
          state: 'active',
          createdBy: ws.userId,
          now: ws.now,
          select: true
        })

        const missingTeamId = `${ws.workspaceId}-missing-team`

        const sourceById = new Map<string, string>([
          ['src-unlocked', ws.teamId],
          ['src-opted-out', optedOutTeam.id],
          ['src-missing', missingTeamId]
        ])

        const mixedKindHandler: EmbeddingSourceKindHandler & {
          readonly enumerate: NonNullable<EmbeddingSourceKindHandler['enumerate']>
        } = {
          kind: 'mixed_team_doc',
          read: (_tx, sourceId) => {
            const effectiveTeamId = sourceById.get(sourceId)

            if (effectiveTeamId === undefined) return Effect.succeed({ status: 'missing' as const })

            return Effect.succeed({
              status: 'found' as const,
              effectiveTeamId,
              eligible: true,
              parent: { parentType: 'mixed_team_doc', parentId: sourceId },
              slices: [{ sliceKind: 'body', sliceId: 'body:0', contentHash: 'h', text: `Doc ${sourceId}` }]
            })
          },
          enumerate: (_tx, _workspaceId, after) =>
            Effect.succeed(
              after === undefined ? { ids: ['src-unlocked', 'src-opted-out', 'src-missing'] } : { ids: [] }
            )
        }

        const lockAcquired = yield* Deferred.make<void>()
        const releaseLock = yield* Deferred.make<void>()

        const holder = yield* db
          .transaction(tx =>
            Effect.gen(function* () {
              yield* tx.select({ id: teams.id }).from(teams).where(eq(teams.id, optedOutTeam.id)).for('update')
              yield* Deferred.succeed(lockAcquired, undefined)
              yield* Deferred.await(releaseLock)
              yield* tx
                .update(teams)
                .set({ visibility: 'private', embeddingOptedOut: true, updatedAt: ws.now })
                .where(eq(teams.id, optedOutTeam.id))
            })
          )
          .pipe(Effect.forkChild)

        yield* Deferred.await(lockAcquired)

        // While optedOutTeam is locked FOR UPDATE, enumeration must not block/deadlock, advance cursor, or finish.
        const lockedResult = yield* db.transaction(tx =>
          enumerateEmbedderKindPageIn(tx, {
            embedderId: activeEmb,
            workspaceId: ws.workspaceId,
            handler: mixedKindHandler,
            now: ws.now
          })
        )

        expect(lockedResult).toEqual({ status: 'locked' })

        const [enumWhileLocked] = yield* db
          .select()
          .from(embedderKindEnumerations)
          .where(
            and(eq(embedderKindEnumerations.embedderId, activeEmb), eq(embedderKindEnumerations.kind, 'mixed_team_doc'))
          )

        expect(enumWhileLocked?.cursor ?? null).toBeNull()
        expect(enumWhileLocked?.completedAt ?? null).toBeNull()

        const sourcesWhileLocked = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.embedderId, activeEmb), eq(embeddingSources.sourceType, 'mixed_team_doc')))

        expect(sourcesWhileLocked).toHaveLength(0)

        yield* Deferred.succeed(releaseLock, undefined)
        yield* Fiber.join(holder)

        // After unlock, next pass progresses, skips opted-out and missing Teams, keeps unlocked Team, and completes.
        const afterUnlock = yield* db.transaction(tx =>
          enumerateEmbedderKindPageIn(tx, {
            embedderId: activeEmb,
            workspaceId: ws.workspaceId,
            handler: mixedKindHandler,
            now: ws.now
          })
        )

        expect(afterUnlock).toEqual({
          status: 'progressed',
          enqueued: 3,
          completed: true
        })

        const sourcesAfterUnlock = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.embedderId, activeEmb), eq(embeddingSources.sourceType, 'mixed_team_doc')))

        expect(sourcesAfterUnlock.map(row => row.sourceId)).toEqual(['src-unlocked'])
        expect(sourcesAfterUnlock[0]?.ownerTeamId).toBe(ws.teamId)

        const [enumAfterUnlock] = yield* db
          .select()
          .from(embedderKindEnumerations)
          .where(
            and(eq(embedderKindEnumerations.embedderId, activeEmb), eq(embedderKindEnumerations.kind, 'mixed_team_doc'))
          )

        expect(enumAfterUnlock?.completedAt).not.toBeNull()
        expect(enumAfterUnlock?.cursor).toBe('src-missing')

        // A page referencing only a genuinely missing Team fails closed (filtered out) instead of returning locked.
        const missingOnlyHandler: EmbeddingSourceKindHandler & {
          readonly enumerate: NonNullable<EmbeddingSourceKindHandler['enumerate']>
        } = {
          kind: 'missing_team_doc',
          read: (_tx, sourceId) =>
            Effect.succeed({
              status: 'found' as const,
              effectiveTeamId: missingTeamId,
              eligible: true,
              parent: { parentType: 'missing_team_doc', parentId: sourceId },
              slices: [{ sliceKind: 'body', sliceId: 'body:0', contentHash: 'h', text: `Doc ${sourceId}` }]
            }),
          enumerate: (_tx, _workspaceId, after) =>
            Effect.succeed(after === undefined ? { ids: ['missing-1'] } : { ids: [] })
        }

        const missingOnlyResult = yield* db.transaction(tx =>
          enumerateEmbedderKindPageIn(tx, {
            embedderId: activeEmb,
            workspaceId: ws.workspaceId,
            handler: missingOnlyHandler,
            now: ws.now
          })
        )

        expect(missingOnlyResult).toEqual({
          status: 'progressed',
          enqueued: 1,
          completed: true
        })

        const missingSources = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.embedderId, activeEmb), eq(embeddingSources.sourceType, 'missing_team_doc')))

        expect(missingSources).toHaveLength(0)

        const [missingEnumState] = yield* db
          .select()
          .from(embedderKindEnumerations)
          .where(
            and(
              eq(embedderKindEnumerations.embedderId, activeEmb),
              eq(embedderKindEnumerations.kind, 'missing_team_doc')
            )
          )

        expect(missingEnumState?.completedAt).not.toBeNull()
        expect(missingEnumState?.cursor).toBe('missing-1')
      })
    ))
})
