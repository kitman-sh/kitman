import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId, embedderSpaceKey } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  contextEmbeddings,
  embedders,
  embeddingSources,
  organizations,
  runnerReplicas,
  runners,
  tasks,
  users,
  workspaceEmbedderSelection
} from '@kitman/db'
import { enqueueEmbeddingSourceIn } from '@kitman/db/embeddings'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { TeamKey, UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, asc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { claimEmbeddingIn, completeEmbeddingIn, makeEmbeddingSourceRegistry } from './embedding-work-units'
import { makeTaskEmbeddingSource, SLICER_VERSION, taskEmbeddingSource } from './task-embedding-source'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `tes-${process.pid}-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const space3 = embedderSpaceKey({ model: 'task-fixture-3', revision: 'v1', dimensions: 3 })

const requireDefined = <Value>(value: Value | undefined, label: string): Value => {
  if (value === undefined) throw new Error(`Expected ${label} to be defined`)

  return value
}

contract('Task embedding enqueue, slicing, content hash, and settlement on real Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const notifications = NotificationsPgLive.pipe(Layer.provide(client))
  const admission = TaskEventAdmissionLive.pipe(Layer.provide(Layer.merge(database, notifications)))
  const tasksLayer = TasksLive.pipe(Layer.provide(admission), Layer.provideMerge(client))

  const runtime = ManagedRuntime.make(Layer.mergeAll(database, client, tasksLayer))

  const registry = makeEmbeddingSourceRegistry([taskEmbeddingSource])

  const makeWorkspace = (
    label: string,
    embedderStates: readonly ('active' | 'backfilling' | 'retired')[] = ['active']
  ) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const teamCommands = yield* TeamCommands
      const now = toDate(wallClockMillis())
      const workspaceId = `${prefix}-ws-${label}-${createId().slice(0, 5)}`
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

      const teamA = yield* teamCommands.create({
        workspaceId,
        name: `Team A ${label}`,
        key: TeamKey.make(
          `A${createId()
            .slice(0, 4)
            .toUpperCase()
            .replace(/[^A-Z0-9]/g, 'X')}`
        ),
        creator: UserId.make(userId),
        actor
      })

      const teamB = yield* teamCommands.create({
        workspaceId,
        name: `Team B ${label}`,
        key: TeamKey.make(
          `B${createId()
            .slice(0, 4)
            .toUpperCase()
            .replace(/[^A-Z0-9]/g, 'Y')}`
        ),
        creator: UserId.make(userId),
        actor
      })

      const createdEmbedders: { readonly id: string; readonly state: 'active' | 'backfilling' | 'retired' }[] = []

      for (const [index, state] of embedderStates.entries()) {
        const embedderId = `${workspaceId}-emb-${index}-${state}`

        yield* db.insert(embedders).values({
          id: embedderId,
          workspaceId,
          spaceKey: space3,
          model: 'task-fixture-3',
          revision: 'v1',
          dimensions: 3,
          state,
          createdBy: userId,
          createdAt: now,
          updatedAt: now
        })

        createdEmbedders.push({ id: embedderId, state })
      }

      const activeEmbedder = createdEmbedders.find(e => e.state === 'active')

      if (activeEmbedder !== undefined) {
        yield* db.insert(workspaceEmbedderSelection).values({
          workspaceId,
          embedderId: activeEmbedder.id,
          savedBy: userId,
          savedAt: now
        })
      }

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

      return {
        workspaceId,
        actor,
        teamA: teamA.id,
        teamB: teamB.id,
        embedders: createdEmbedders,
        activeEmbedderId: activeEmbedder?.id,
        runnerId,
        replicaId
      }
    })

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | TaskCommands | TeamCommands>) => runtime.runPromise(effect)

  afterAll(() => runtime.dispose())

  it('folds ten edits to one Task before any claim into one queued row keeping enqueued_at and one claimed unit', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const taskCommands = yield* TaskCommands
        const ws = yield* makeWorkspace('ten-edits')
        const embedderId = requireDefined(ws.activeEmbedderId, 'activeEmbedderId')

        const created = yield* taskCommands.create({
          workspaceId: ws.workspaceId,
          teamId: ws.teamA,
          title: 'Initial title',
          description: '## Intro\nInitial body',
          promise: 'Initial promise',
          acceptanceCriteria: ['First check'],
          origin: { kind: 'manual' },
          actor: ws.actor
        })

        const [afterCreate] = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.sourceId, created.id)))

        const firstRow = requireDefined(afterCreate, 'afterCreate')

        expect(firstRow.status).toBe('pending')
        expect(firstRow.generation).toBe(1n)
        expect(firstRow.ownerTeamId).toBe(ws.teamA)
        expect(firstRow.parentType).toBe('task')
        expect(firstRow.parentId).toBe(created.id)

        let revision = created.revision

        for (let i = 1; i <= 10; i++) {
          const updated = yield* taskCommands.edit({
            workspaceId: ws.workspaceId,
            taskId: created.id,
            title: `Edited title ${i}`,
            expectedRevision: revision,
            actor: ws.actor
          })

          revision = updated.revision
        }

        const rows = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.sourceId, created.id)))

        expect(rows).toHaveLength(1)
        const queued = requireDefined(rows[0], 'queued')

        expect(queued.status).toBe('pending')
        expect(queued.generation).toBe(11n)
        expect(queued.enqueuedAt.getTime()).toBe(firstRow.enqueuedAt.getTime())

        const claim = yield* db.transaction(tx =>
          claimEmbeddingIn(
            tx,
            {
              runnerId: ws.runnerId,
              runnerReplicaId: ws.replicaId,
              workspaceId: ws.workspaceId,
              teamIds: [ws.teamA],
              wholeWorkspace: false,
              spaceKeys: [space3],
              maxInputs: 20
            },
            registry
          )
        )

        const unit = requireDefined(claim.workUnit, 'claim.workUnit')

        expect(unit.sources).toHaveLength(1)
        expect(unit.sources?.[0]?.sourceType).toBe('task')
        expect(unit.sources?.[0]?.sourceId).toBe(created.id)
        expect(unit.sources?.[0]?.generation).toBe('11')
        expect(unit.sources?.[0]?.slices.map(s => s.sliceId)).toEqual(['title', 'description:0', 'criterion:0'])
        expect(unit.sources?.[0]?.slices[0]?.text).toBe('Edited title 10\nInitial promise')
      })
    ))

  it('ignores non-content edits (domain, outOfScope) and enqueues for all non-retired embedders only', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const taskCommands = yield* TaskCommands
        const ws = yield* makeWorkspace('blue-green', ['active', 'backfilling', 'retired'])

        const activeEmb = requireDefined(
          ws.embedders.find(e => e.state === 'active'),
          'active'
        )

        const backfillingEmb = requireDefined(
          ws.embedders.find(e => e.state === 'backfilling'),
          'backfilling'
        )

        const retiredEmb = requireDefined(
          ws.embedders.find(e => e.state === 'retired'),
          'retired'
        )

        const created = yield* taskCommands.create({
          workspaceId: ws.workspaceId,
          teamId: ws.teamA,
          title: 'Multi-embedder task',
          origin: { kind: 'manual' },
          actor: ws.actor
        })

        const afterCreate = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.workspaceId, ws.workspaceId), eq(embeddingSources.sourceId, created.id)))

        expect(afterCreate.map(r => r.embedderId).sort()).toEqual([activeEmb.id, backfillingEmb.id].sort())
        expect(afterCreate.some(r => r.embedderId === retiredEmb.id)).toBe(false)

        yield* taskCommands.edit({
          workspaceId: ws.workspaceId,
          taskId: created.id,
          domain: 'backend',
          outOfScope: ['unrelated'],
          expectedRevision: created.revision,
          actor: ws.actor
        })

        const afterNonContent = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.workspaceId, ws.workspaceId), eq(embeddingSources.sourceId, created.id)))

        expect(afterNonContent.every(r => r.generation === 1n)).toBe(true)
      })
    ))

  it('marks unchanged content_hash active at claim without sending, and sends again when SLICER_VERSION bumps', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const taskCommands = yield* TaskCommands
        const ws = yield* makeWorkspace('content-hash')
        const embedderId = requireDefined(ws.activeEmbedderId, 'activeEmbedderId')

        const created = yield* taskCommands.create({
          workspaceId: ws.workspaceId,
          teamId: ws.teamA,
          title: 'Hash check task',
          description: 'Stable paragraph.',
          promise: 'Stays identical.',
          acceptanceCriteria: ['Criterion one'],
          origin: { kind: 'manual' },
          actor: ws.actor
        })

        const claim1 = yield* db.transaction(tx =>
          claimEmbeddingIn(
            tx,
            {
              runnerId: ws.runnerId,
              runnerReplicaId: ws.replicaId,
              workspaceId: ws.workspaceId,
              teamIds: [ws.teamA],
              wholeWorkspace: false,
              spaceKeys: [space3],
              maxInputs: 20
            },
            registry
          )
        )

        const unit1 = requireDefined(claim1.workUnit, 'claim1.workUnit')
        const source1 = requireDefined(unit1.sources?.[0], 'source1')

        const complete1 = yield* db.transaction(tx =>
          completeEmbeddingIn(
            tx,
            {
              unitId: unit1.id,
              fencingToken: unit1.fencingToken,
              results: source1.slices.map(slice => ({
                sourceType: 'task',
                sourceId: created.id,
                sliceId: slice.sliceId,
                vector: [1, 0, 0]
              })),
              refused: [],
              usage: { inputTokens: 12 }
            },
            registry
          )
        )

        expect(complete1).toEqual({ settled: true, status: 'completed' })

        const [storedAfterEmbed] = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.sourceId, created.id)))

        expect(storedAfterEmbed?.status).toBe('active')
        expect(storedAfterEmbed?.contentHash).toBeTruthy()

        // Re-enqueue unchanged Task (e.g. re-save that produces identical slices).
        yield* db.transaction(tx =>
          enqueueEmbeddingSourceIn(tx, {
            workspaceId: ws.workspaceId,
            sourceType: 'task',
            sourceId: created.id,
            parentType: 'task',
            parentId: created.id,
            ownerTeamId: ws.teamA
          })
        )

        const [afterReenqueue] = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.sourceId, created.id)))

        expect(afterReenqueue?.status).toBe('stale')
        expect(afterReenqueue?.generation).toBe(2n)

        // Claim sees matching content_hash -> marks active without returning a work unit.
        const claimSkip = yield* db.transaction(tx =>
          claimEmbeddingIn(
            tx,
            {
              runnerId: ws.runnerId,
              runnerReplicaId: ws.replicaId,
              workspaceId: ws.workspaceId,
              teamIds: [ws.teamA],
              wholeWorkspace: false,
              spaceKeys: [space3],
              maxInputs: 20
            },
            registry
          )
        )

        expect(claimSkip.workUnit).toBeUndefined()

        const [afterSkip] = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.sourceId, created.id)))

        expect(afterSkip?.status).toBe('active')
        expect(afterSkip?.leaseWorkUnitId).toBeNull()

        // Re-enqueue again and claim with bumped SLICER_VERSION -> sent again.
        yield* db.transaction(tx =>
          enqueueEmbeddingSourceIn(tx, {
            workspaceId: ws.workspaceId,
            sourceType: 'task',
            sourceId: created.id,
            parentType: 'task',
            parentId: created.id,
            ownerTeamId: ws.teamA
          })
        )

        const bumpedRegistry = makeEmbeddingSourceRegistry([
          makeTaskEmbeddingSource({ slicerVersion: `${SLICER_VERSION}-bumped` })
        ])

        const claimBumped = yield* db.transaction(tx =>
          claimEmbeddingIn(
            tx,
            {
              runnerId: ws.runnerId,
              runnerReplicaId: ws.replicaId,
              workspaceId: ws.workspaceId,
              teamIds: [ws.teamA],
              wholeWorkspace: false,
              spaceKeys: [space3],
              maxInputs: 20
            },
            bumpedRegistry
          )
        )

        const unitBumped = requireDefined(claimBumped.workUnit, 'claimBumped.workUnit')

        expect(unitBumped.sources?.[0]?.sourceId).toBe(created.id)
        expect(unitBumped.sources?.[0]?.generation).toBe('3')
      })
    ))

  it('does not skip a pending source with a matching content_hash when it has no vectors', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const taskCommands = yield* TaskCommands
        const ws = yield* makeWorkspace('pending-matching-hash')
        const embedderId = requireDefined(ws.activeEmbedderId, 'activeEmbedderId')

        const created = yield* taskCommands.create({
          workspaceId: ws.workspaceId,
          teamId: ws.teamA,
          title: 'Pending with stale hash',
          description: 'Needs vectors.',
          acceptanceCriteria: ['Still claimed'],
          origin: { kind: 'manual' },
          actor: ws.actor
        })

        const read = yield* db.transaction(tx => taskEmbeddingSource.read(tx, created.id))

        expect(read.status).toBe('found')

        const matchingHash = read.status === 'found' ? (read.contentHash ?? null) : null

        yield* db
          .update(embeddingSources)
          .set({ status: 'pending', contentHash: matchingHash })
          .where(and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.sourceId, created.id)))

        const claim = yield* db.transaction(tx =>
          claimEmbeddingIn(
            tx,
            {
              runnerId: ws.runnerId,
              runnerReplicaId: ws.replicaId,
              workspaceId: ws.workspaceId,
              teamIds: [ws.teamA],
              wholeWorkspace: false,
              spaceKeys: [space3],
              maxInputs: 20
            },
            registry
          )
        )

        const unit = requireDefined(claim.workUnit, 'claim.workUnit')

        expect(unit.sources?.[0]?.sourceId).toBe(created.id)
        expect(unit.sources?.[0]?.sourceType).toBe('task')
      })
    ))

  it('keeps Task queued with newer generation when edited while leased, and next claim embeds edited text', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const taskCommands = yield* TaskCommands
        const ws = yield* makeWorkspace('edit-while-leased')
        const embedderId = requireDefined(ws.activeEmbedderId, 'activeEmbedderId')

        const created = yield* taskCommands.create({
          workspaceId: ws.workspaceId,
          teamId: ws.teamA,
          title: 'Version one',
          origin: { kind: 'manual' },
          actor: ws.actor
        })

        const claim1 = yield* db.transaction(tx =>
          claimEmbeddingIn(
            tx,
            {
              runnerId: ws.runnerId,
              runnerReplicaId: ws.replicaId,
              workspaceId: ws.workspaceId,
              teamIds: [ws.teamA],
              wholeWorkspace: false,
              spaceKeys: [space3],
              maxInputs: 20
            },
            registry
          )
        )

        const unit1 = requireDefined(claim1.workUnit, 'claim1.workUnit')

        yield* taskCommands.edit({
          workspaceId: ws.workspaceId,
          taskId: created.id,
          title: 'Version two',
          expectedRevision: created.revision,
          actor: ws.actor
        })

        yield* db.transaction(tx =>
          completeEmbeddingIn(
            tx,
            {
              unitId: unit1.id,
              fencingToken: unit1.fencingToken,
              results: [
                {
                  sourceType: 'task',
                  sourceId: created.id,
                  sliceId: 'title',
                  vector: [1, 0, 0]
                }
              ],
              refused: [],
              usage: { inputTokens: 4 }
            },
            registry
          )
        )

        const [afterComplete1] = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.sourceId, created.id)))

        expect(afterComplete1?.status).toBe('pending')
        expect(afterComplete1?.generation).toBe(2n)
        expect(afterComplete1?.leaseWorkUnitId).toBeNull()

        const staleVectors = yield* db
          .select({ id: contextEmbeddings.id })
          .from(contextEmbeddings)
          .where(and(eq(contextEmbeddings.embedderId, embedderId), eq(contextEmbeddings.sourceId, created.id)))

        expect(staleVectors).toHaveLength(0)

        const claim2 = yield* db.transaction(tx =>
          claimEmbeddingIn(
            tx,
            {
              runnerId: ws.runnerId,
              runnerReplicaId: ws.replicaId,
              workspaceId: ws.workspaceId,
              teamIds: [ws.teamA],
              wholeWorkspace: false,
              spaceKeys: [space3],
              maxInputs: 20
            },
            registry
          )
        )

        const unit2 = requireDefined(claim2.workUnit, 'claim2.workUnit')

        expect(unit2.sources?.[0]?.generation).toBe('2')
        expect(unit2.sources?.[0]?.slices[0]?.text).toBe('Version two')
      })
    ))

  it('writes no vectors when a Task is deleted while leased and then completed', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const taskCommands = yield* TaskCommands
        const ws = yield* makeWorkspace('delete-while-leased')
        const embedderId = requireDefined(ws.activeEmbedderId, 'activeEmbedderId')

        const created = yield* taskCommands.create({
          workspaceId: ws.workspaceId,
          teamId: ws.teamA,
          title: 'Doomed task',
          origin: { kind: 'manual' },
          actor: ws.actor
        })

        const claim = yield* db.transaction(tx =>
          claimEmbeddingIn(
            tx,
            {
              runnerId: ws.runnerId,
              runnerReplicaId: ws.replicaId,
              workspaceId: ws.workspaceId,
              teamIds: [ws.teamA],
              wholeWorkspace: false,
              spaceKeys: [space3],
              maxInputs: 20
            },
            registry
          )
        )

        const unit = requireDefined(claim.workUnit, 'claim.workUnit')

        yield* db.delete(tasks).where(eq(tasks.id, created.id))

        const readDeleted = yield* db.transaction(tx => taskEmbeddingSource.read(tx, created.id))

        expect(readDeleted).toEqual({ status: 'missing' })

        yield* db.transaction(tx =>
          completeEmbeddingIn(
            tx,
            {
              unitId: unit.id,
              fencingToken: unit.fencingToken,
              results: [
                {
                  sourceType: 'task',
                  sourceId: created.id,
                  sliceId: 'title',
                  vector: [1, 0, 0]
                }
              ],
              refused: [],
              usage: { inputTokens: 3 }
            },
            registry
          )
        )

        const vectors = yield* db
          .select({ id: contextEmbeddings.id })
          .from(contextEmbeddings)
          .where(and(eq(contextEmbeddings.embedderId, embedderId), eq(contextEmbeddings.sourceId, created.id)))

        expect(vectors).toHaveLength(0)

        const sourceRows = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.sourceId, created.id)))

        expect(sourceRows).toHaveLength(0)
      })
    ))

  it('updates owner_team_id and re-queues in the same transaction on move to another Team', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const taskCommands = yield* TaskCommands
        const ws = yield* makeWorkspace('move-team')
        const embedderId = requireDefined(ws.activeEmbedderId, 'activeEmbedderId')

        const created = yield* taskCommands.create({
          workspaceId: ws.workspaceId,
          teamId: ws.teamA,
          title: 'Moving task',
          origin: { kind: 'manual' },
          actor: ws.actor
        })

        // Embed once in Team A so status becomes active and vectors exist.
        const claim1 = yield* db.transaction(tx =>
          claimEmbeddingIn(
            tx,
            {
              runnerId: ws.runnerId,
              runnerReplicaId: ws.replicaId,
              workspaceId: ws.workspaceId,
              teamIds: [ws.teamA],
              wholeWorkspace: false,
              spaceKeys: [space3],
              maxInputs: 20
            },
            registry
          )
        )

        const unit1 = requireDefined(claim1.workUnit, 'claim1.workUnit')

        yield* db.transaction(tx =>
          completeEmbeddingIn(
            tx,
            {
              unitId: unit1.id,
              fencingToken: unit1.fencingToken,
              results: [
                {
                  sourceType: 'task',
                  sourceId: created.id,
                  sliceId: 'title',
                  vector: [0.5, 0.5, 0]
                }
              ],
              refused: [],
              usage: { inputTokens: 2 }
            },
            registry
          )
        )

        yield* taskCommands.moveToTeam({
          workspaceId: ws.workspaceId,
          taskId: created.id,
          teamId: ws.teamB,
          actor: ws.actor
        })

        const [sourceAfterMove] = yield* db
          .select()
          .from(embeddingSources)
          .where(and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.sourceId, created.id)))

        expect(sourceAfterMove?.ownerTeamId).toBe(ws.teamB)
        expect(sourceAfterMove?.status).toBe('stale')
        expect(sourceAfterMove?.generation).toBe(2n)

        const vectorsAfterMove = yield* db
          .select({ id: contextEmbeddings.id, ownerTeamId: contextEmbeddings.ownerTeamId })
          .from(contextEmbeddings)
          .where(and(eq(contextEmbeddings.embedderId, embedderId), eq(contextEmbeddings.sourceId, created.id)))

        expect(vectorsAfterMove).toHaveLength(1)
        expect(vectorsAfterMove[0]?.ownerTeamId).toBe(ws.teamB)
      })
    ))

  it('enqueues nothing on Task writes when the Workspace has no non-retired Embedder', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const taskCommands = yield* TaskCommands
        const ws = yield* makeWorkspace('no-embedder', [])

        const created = yield* taskCommands.create({
          workspaceId: ws.workspaceId,
          teamId: ws.teamA,
          title: 'Unembedded task',
          origin: { kind: 'manual' },
          actor: ws.actor
        })

        const edited = yield* taskCommands.edit({
          workspaceId: ws.workspaceId,
          taskId: created.id,
          title: 'Still unembedded',
          expectedRevision: created.revision,
          actor: ws.actor
        })

        yield* taskCommands.moveToTeam({
          workspaceId: ws.workspaceId,
          taskId: edited.id,
          teamId: ws.teamB,
          actor: ws.actor
        })

        const rows = yield* db.select().from(embeddingSources).where(eq(embeddingSources.workspaceId, ws.workspaceId))

        expect(rows).toHaveLength(0)
      })
    ))

  it('enumerates Task ids in ascending order across pages for backfill', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const taskCommands = yield* TaskCommands
        const ws = yield* makeWorkspace('enumerate', [])
        const createdIds: string[] = []

        for (let i = 0; i < 5; i++) {
          const task = yield* taskCommands.create({
            workspaceId: ws.workspaceId,
            teamId: ws.teamA,
            title: `Enum task ${i}`,
            origin: { kind: 'manual' },
            actor: ws.actor
          })

          createdIds.push(task.id)
        }

        const handler = makeTaskEmbeddingSource({ pageSize: 2 })
        const enumerate = requireDefined(handler.enumerate, 'handler.enumerate')

        const collected: string[] = []
        let after: string | undefined

        for (;;) {
          const page = yield* db.transaction(tx => enumerate(tx, ws.workspaceId, after))

          collected.push(...page.ids)

          if (page.nextAfter === undefined) break

          after = page.nextAfter
        }

        expect(collected).toEqual([...createdIds].sort())
        expect(new Set(collected).size).toBe(5)

        const orderedInDb = yield* db
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.workspaceId, ws.workspaceId))
          .orderBy(asc(tasks.id))

        expect(collected).toEqual(orderedInDb.map(r => r.id))
      })
    ))
})
