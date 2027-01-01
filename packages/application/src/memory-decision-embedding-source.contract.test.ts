import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId, embedderSpaceKey } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  contextEmbeddings,
  decisions,
  embedderKindEnumerations,
  embedders,
  embeddingSources,
  members,
  memories,
  missions,
  organizations,
  repoBindings,
  runnerReplicas,
  runners,
  teamMembers,
  users,
  visions,
  workspaceEmbedderSelection
} from '@kitman/db'
import { enqueueEmbeddingSourceIn } from '@kitman/db/embeddings'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { MissionCommands, TaskCommands, TeamCommands, VisionCommands } from '@kitman/tasks/application'
import { MissionId, TeamKey, UserId, VisionId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, asc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { decisionEmbeddingSource, makeDecisionEmbeddingSource } from './decision-embedding-source'
import { EmbedderIndex } from './embedder-index'
import { enumerateEmbedderKindPageIn, runEmbedderLifecyclePass } from './embedder-lifecycle'
import {
  claimEmbeddingIn,
  completeEmbeddingIn,
  EmbeddingSourceRegistryLive,
  makeEmbeddingSourceRegistry
} from './embedding-work-units'
import { makeMemoryEmbeddingSource, memoryEmbeddingSource } from './memory-embedding-source'
import { Owners, OwnersLive, type OwnerActor } from './owner'
import { secretKeyringFrom } from './secret-keyring'
import { newTestKey } from './secret-keyring.fixture'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `mdes-${process.pid}-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const space3 = embedderSpaceKey({ model: 'md-fixture-3', revision: 'v1', dimensions: 3 })

const requireDefined = <Value>(value: Value | undefined, label: string): Value => {
  if (value === undefined) throw new Error(`Expected ${label} to be defined`)

  return value
}

const noopEmbedderIndex = Layer.succeed(
  EmbedderIndex,
  EmbedderIndex.of({
    ensure: () => Effect.succeed({ status: 'existing', indexName: 'test_idx' }),
    drop: () => Effect.succeed({ dropped: false, indexName: 'test_idx' }),
    reconcileOrphaned: Effect.succeed({ dropped: [] })
  })
)

contract('Memory and Decision embedding sources, privacy, parent transfers, and backfill on real Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const notifications = NotificationsPgLive.pipe(Layer.provide(client))
  const admission = TaskEventAdmissionLive.pipe(Layer.provide(Layer.merge(database, notifications)))
  const tasksLayer = TasksLive.pipe(Layer.provide(admission), Layer.provideMerge(client))
  const keyring = secretKeyringFrom(Redacted.make(newTestKey))
  const ownersLayer = OwnersLive.pipe(Layer.provide(Layer.merge(database, keyring)))
  const registry = makeEmbeddingSourceRegistry([memoryEmbeddingSource, decisionEmbeddingSource])
  const registryLayer = EmbeddingSourceRegistryLive([memoryEmbeddingSource, decisionEmbeddingSource])

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(database, client, tasksLayer, ownersLayer, registryLayer, noopEmbedderIndex)
  )

  const makeFixture = (label: string) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const teamCommands = yield* TeamCommands
      const now = toDate(wallClockMillis())
      const workspaceId = `${prefix}-ws-${label}-${createId().slice(0, 5)}`
      const userId = `${workspaceId}-user`
      const actor: Actor = { type: 'human', id: UserId.make(userId) }
      const ownerActor: OwnerActor = { actorType: 'human', actorId: userId, userId, workspaceRole: 'owner' }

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

      yield* db.insert(members).values({
        id: `${workspaceId}-member`,
        organizationId: workspaceId,
        userId,
        role: 'owner',
        createdAt: now
      })

      const keySuffix = createId()
        .slice(0, 4)
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, 'X')

      const teamA = yield* teamCommands.create({
        workspaceId,
        name: `Team A ${label}`,
        key: TeamKey.make(`A${keySuffix}`),
        creator: UserId.make(userId),
        actor
      })

      const teamB = yield* teamCommands.create({
        workspaceId,
        name: `Team B ${label}`,
        key: TeamKey.make(`B${keySuffix}`),
        creator: UserId.make(userId),
        actor
      })

      yield* teamCommands.setVisibility({
        workspaceId,
        teamId: teamA.id,
        visibility: 'private',
        actor
      })

      const embedderId = `${workspaceId}-emb`

      yield* db.insert(embedders).values({
        id: embedderId,
        workspaceId,
        spaceKey: space3,
        model: 'md-fixture-3',
        revision: 'v1',
        dimensions: 3,
        state: 'active',
        createdBy: userId,
        createdAt: now,
        updatedAt: now
      })

      yield* db.insert(workspaceEmbedderSelection).values({
        workspaceId,
        embedderId,
        savedBy: userId,
        savedAt: now
      })

      const makeRunner = (name: string) =>
        Effect.gen(function* () {
          const runnerId = `${workspaceId}-runner-${name}`
          const hostId = `${runnerId}-host`
          const agentId = `${runnerId}-agent`
          const replicaId = `${runnerId}-replica`

          yield* db
            .insert(agentHosts)
            .values({ id: hostId, name: hostId, status: 'active', createdAt: now, updatedAt: now })
          yield* db.insert(agents).values({
            id: agentId,
            name: agentId,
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
            name: runnerId,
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
            name: replicaId,
            status: 'active',
            healthStatus: 'healthy',
            capacityJson: { ioConcurrency: 1, computeConcurrency: 1 },
            lastHeartbeatAt: now,
            createdAt: now,
            updatedAt: now
          })

          return { runnerId, replicaId }
        })

      return {
        workspaceId,
        userId,
        actor,
        ownerActor,
        teamA,
        teamB,
        embedderId,
        now,
        makeRunner
      }
    })

  afterAll(() => runtime.dispose())

  it.live(
    'resolves effective Team for every Memory and Decision scope and fails closed on private Mission/Vision',
    () =>
      Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const taskCommands = yield* TaskCommands
            const fx = yield* makeFixture('scopes')

            const task = yield* taskCommands.create({
              workspaceId: fx.workspaceId,
              teamId: fx.teamA.id,
              title: 'Private Team task',
              origin: { kind: 'manual' },
              actor: fx.actor
            })

            const repoId = `${fx.workspaceId}-repo`

            yield* db.insert(repoBindings).values({
              id: repoId,
              workspaceId: fx.workspaceId,
              teamId: fx.teamA.id,
              provider: 'github',
              host: 'github.com',
              owner: 'acme',
              name: 'private-repo',
              defaultTargetBranch: 'main',
              createdAt: fx.now,
              updatedAt: fx.now
            })

            const wsMission = `${fx.workspaceId}-mission-ws`
            const privMission = `${fx.workspaceId}-mission-priv`
            const wsVision = `${fx.workspaceId}-vision-ws`
            const privVision = `${fx.workspaceId}-vision-priv`

            yield* db.insert(missions).values([
              {
                id: wsMission,
                workspaceId: fx.workspaceId,
                name: 'Public M',
                status: 'active',
                visibility: 'workspace'
              },
              {
                id: privMission,
                workspaceId: fx.workspaceId,
                name: 'Private M',
                status: 'active',
                visibility: 'private'
              }
            ])
            yield* db.insert(visions).values([
              {
                id: wsVision,
                workspaceId: fx.workspaceId,
                name: 'Public V',
                status: 'active',
                visibility: 'workspace'
              },
              {
                id: privVision,
                workspaceId: fx.workspaceId,
                name: 'Private V',
                status: 'active',
                visibility: 'private'
              }
            ])

            const insertMem = (id: string, scopeType: string, scopeId: string, status = 'accepted') =>
              db.insert(memories).values({
                id,
                workspaceId: fx.workspaceId,
                scopeType,
                scopeId,
                content: `MEMORY_SECRET_${id}`,
                status,
                createdByActorType: 'human',
                createdByActorId: fx.userId
              })

            const memWs = `${fx.workspaceId}-m-ws`
            const memTeam = `${fx.workspaceId}-m-team`
            const memTask = `${fx.workspaceId}-m-task`
            const memRepo = `${fx.workspaceId}-m-repo`
            const memLoop = `${fx.workspaceId}-m-loop`
            const memKit = `${fx.workspaceId}-m-kit`
            const memWsMission = `${fx.workspaceId}-m-wm`
            const memPrivMission = `${fx.workspaceId}-m-pm`
            const memWsVision = `${fx.workspaceId}-m-wv`
            const memPrivVision = `${fx.workspaceId}-m-pv`
            const memProposed = `${fx.workspaceId}-m-prop`

            yield* insertMem(memWs, 'workspace', fx.workspaceId)
            yield* insertMem(memTeam, 'team', fx.teamA.id)
            yield* insertMem(memTask, 'task', task.id)
            yield* insertMem(memRepo, 'repository', repoId)
            yield* insertMem(memLoop, 'loop', 'build-loop')
            yield* insertMem(memKit, 'kit', '@acme/kit')
            yield* insertMem(memWsMission, 'mission', wsMission)
            yield* insertMem(memPrivMission, 'mission', privMission)
            yield* insertMem(memWsVision, 'vision', wsVision)
            yield* insertMem(memPrivVision, 'vision', privVision)
            yield* insertMem(memProposed, 'workspace', fx.workspaceId, 'proposed')

            const readMem = (id: string) => db.transaction(tx => memoryEmbeddingSource.read(tx, id))

            expect(yield* readMem(memWs)).toMatchObject({ status: 'found', eligible: true, effectiveTeamId: null })
            expect(yield* readMem(memTeam)).toMatchObject({
              status: 'found',
              eligible: true,
              effectiveTeamId: fx.teamA.id
            })
            expect(yield* readMem(memTask)).toMatchObject({
              status: 'found',
              eligible: true,
              effectiveTeamId: fx.teamA.id
            })
            expect(yield* readMem(memRepo)).toMatchObject({
              status: 'found',
              eligible: true,
              effectiveTeamId: fx.teamA.id
            })
            expect(yield* readMem(memLoop)).toMatchObject({ status: 'found', eligible: true, effectiveTeamId: null })
            expect(yield* readMem(memKit)).toMatchObject({ status: 'found', eligible: true, effectiveTeamId: null })
            expect(yield* readMem(memWsMission)).toMatchObject({
              status: 'found',
              eligible: true,
              effectiveTeamId: null
            })
            expect(yield* readMem(memPrivMission)).toMatchObject({ status: 'found', eligible: false })
            expect(yield* readMem(memWsVision)).toMatchObject({
              status: 'found',
              eligible: true,
              effectiveTeamId: null
            })
            expect(yield* readMem(memPrivVision)).toMatchObject({ status: 'found', eligible: false })
            expect(yield* readMem(memProposed)).toMatchObject({ status: 'found', eligible: false })

            // Force-enqueue private Mission Memory and verify even a wholeWorkspace Runner never gets its text.
            yield* db.transaction(tx =>
              enqueueEmbeddingSourceIn(tx, {
                workspaceId: fx.workspaceId,
                sourceType: 'memory',
                sourceId: memPrivMission,
                parentType: 'memory',
                parentId: memPrivMission,
                ownerTeamId: null,
                now: fx.now
              })
            )

            const teamBRunner = yield* fx.makeRunner('team-b')
            const teamARunner = yield* fx.makeRunner('team-a')

            // Even a wholeWorkspace Runner is NEVER handed private Mission Memory text.
            const wsClaim = yield* db.transaction(tx =>
              claimEmbeddingIn(
                tx,
                {
                  workspaceId: fx.workspaceId,
                  runnerId: teamBRunner.runnerId,
                  runnerReplicaId: teamBRunner.replicaId,
                  teamIds: [fx.teamB.id],
                  wholeWorkspace: true,
                  spaceKeys: [space3],
                  maxInputs: 16,
                  now: fx.now
                },
                registry
              )
            )

            expect(wsClaim.workUnit).toBeUndefined()

            // Private Mission Memory was deleted from embedding_sources on claim.
            const privMemRows = yield* db
              .select()
              .from(embeddingSources)
              .where(and(eq(embeddingSources.sourceType, 'memory'), eq(embeddingSources.sourceId, memPrivMission)))

            expect(privMemRows).toEqual([])

            const decTask = `${fx.workspaceId}-d-task`

            yield* db.insert(decisions).values({
              id: decTask,
              workspaceId: fx.workspaceId,
              scopeType: 'task',
              scopeId: task.id,
              title: 'Private decision',
              status: 'active',
              decision: 'DECISION_SECRET_PRIVATE',
              rationale: 'Because private',
              approvedByActorType: 'human',
              approvedByActorId: fx.userId
            })

            const readDec = (id: string) => db.transaction(tx => decisionEmbeddingSource.read(tx, id))

            expect(yield* readDec(decTask)).toMatchObject({
              status: 'found',
              eligible: true,
              effectiveTeamId: fx.teamA.id
            })

            yield* db.transaction(tx =>
              enqueueEmbeddingSourceIn(tx, {
                workspaceId: fx.workspaceId,
                sourceType: 'decision',
                sourceId: decTask,
                parentType: 'decision',
                parentId: decTask,
                ownerTeamId: fx.teamA.id,
                now: fx.now
              })
            )

            // A Runner allowed only for Team B is NEVER handed Team A Decision text.
            const bClaim = yield* db.transaction(tx =>
              claimEmbeddingIn(
                tx,
                {
                  workspaceId: fx.workspaceId,
                  runnerId: teamBRunner.runnerId,
                  runnerReplicaId: teamBRunner.replicaId,
                  teamIds: [fx.teamB.id],
                  wholeWorkspace: false,
                  spaceKeys: [space3],
                  maxInputs: 16,
                  now: fx.now
                },
                registry
              )
            )

            expect(bClaim.workUnit).toBeUndefined()

            // A Runner allowed for Team A DOES receive the Team A Decision.
            const aClaim = yield* db.transaction(tx =>
              claimEmbeddingIn(
                tx,
                {
                  workspaceId: fx.workspaceId,
                  runnerId: teamARunner.runnerId,
                  runnerReplicaId: teamARunner.replicaId,
                  teamIds: [fx.teamA.id],
                  wholeWorkspace: false,
                  spaceKeys: [space3],
                  maxInputs: 16,
                  now: fx.now
                },
                registry
              )
            )

            const unit = requireDefined(aClaim.workUnit, 'team A claim')

            expect(unit.purpose).toBe('index')
            expect(unit.teamId).toBe(fx.teamA.id)

            if (unit.purpose === 'index') {
              expect(requireDefined(unit.sources, 'unit sources').map(source => source.sourceId)).toEqual([decTask])
            }
          })
        )
      )
  )

  it.live(
    'retargets scoped Memories and Decisions on Task and repository moves, releases leases, and fences out old Runners',
    () =>
      Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const taskCommands = yield* TaskCommands
            const owners = yield* Owners
            const fx = yield* makeFixture('transfers')

            const task = yield* taskCommands.create({
              workspaceId: fx.workspaceId,
              teamId: fx.teamA.id,
              title: 'Movable task',
              origin: { kind: 'manual' },
              actor: fx.actor
            })

            const memActive = `${fx.workspaceId}-m-active`
            const memLeased = `${fx.workspaceId}-m-leased`
            const decLeased = `${fx.workspaceId}-d-leased`
            const repoId = `${fx.workspaceId}-repo-move`
            const memRepo = `${fx.workspaceId}-m-repo`

            yield* db.insert(repoBindings).values({
              id: repoId,
              workspaceId: fx.workspaceId,
              teamId: fx.teamA.id,
              provider: 'github',
              host: 'github.com',
              owner: 'acme',
              name: 'movable-repo',
              defaultTargetBranch: 'main',
              createdAt: fx.now,
              updatedAt: fx.now
            })

            yield* db.insert(memories).values([
              {
                id: memActive,
                workspaceId: fx.workspaceId,
                scopeType: 'task',
                scopeId: task.id,
                content: 'Active task memory',
                status: 'accepted',
                createdByActorType: 'human',
                createdByActorId: fx.userId
              },
              {
                id: memLeased,
                workspaceId: fx.workspaceId,
                scopeType: 'task',
                scopeId: task.id,
                content: 'Leased task memory',
                status: 'accepted',
                createdByActorType: 'human',
                createdByActorId: fx.userId
              },
              {
                id: memRepo,
                workspaceId: fx.workspaceId,
                scopeType: 'repository',
                scopeId: repoId,
                content: 'Repo memory',
                status: 'accepted',
                createdByActorType: 'human',
                createdByActorId: fx.userId
              }
            ])

            yield* db.insert(decisions).values({
              id: decLeased,
              workspaceId: fx.workspaceId,
              scopeType: 'task',
              scopeId: task.id,
              title: 'Leased task decision',
              status: 'active',
              decision: 'Keep invariants strict.',
              rationale: 'Prevents cross-Team leaks.',
              approvedByActorType: 'human',
              approvedByActorId: fx.userId
            })

            // Seed one unleased active Memory with stored vector.
            yield* db.insert(embeddingSources).values({
              workspaceId: fx.workspaceId,
              embedderId: fx.embedderId,
              sourceType: 'memory',
              sourceId: memActive,
              parentType: 'memory',
              parentId: memActive,
              ownerTeamId: fx.teamA.id,
              status: 'active',
              generation: 5n,
              enqueuedAt: fx.now
            })
            yield* db.insert(contextEmbeddings).values({
              id: `${fx.workspaceId}-vec-active`,
              workspaceId: fx.workspaceId,
              ownerTeamId: fx.teamA.id,
              embedderId: fx.embedderId,
              sourceType: 'memory',
              sourceId: memActive,
              parentType: 'memory',
              parentId: memActive,
              sliceKind: 'body',
              sliceId: 'body',
              contentHash: 'h-active',
              slicerVersion: 'memory-v1',
              embedding: [1, 0, 0]
            })

            // Enqueue leased task Memory, Decision, and repo Memory.
            yield* db.transaction(tx =>
              Effect.gen(function* () {
                yield* enqueueEmbeddingSourceIn(tx, {
                  workspaceId: fx.workspaceId,
                  sourceType: 'memory',
                  sourceId: memLeased,
                  parentType: 'memory',
                  parentId: memLeased,
                  ownerTeamId: fx.teamA.id,
                  now: fx.now
                })
                yield* enqueueEmbeddingSourceIn(tx, {
                  workspaceId: fx.workspaceId,
                  sourceType: 'decision',
                  sourceId: decLeased,
                  parentType: 'decision',
                  parentId: decLeased,
                  ownerTeamId: fx.teamA.id,
                  now: fx.now
                })
                yield* enqueueEmbeddingSourceIn(tx, {
                  workspaceId: fx.workspaceId,
                  sourceType: 'memory',
                  sourceId: memRepo,
                  parentType: 'memory',
                  parentId: memRepo,
                  ownerTeamId: fx.teamA.id,
                  now: fx.now
                })
              })
            )

            const teamARunner = yield* fx.makeRunner('transfer-a')

            // Claim all Team A pending items (memLeased, decLeased, memRepo).
            const claimed = yield* db.transaction(tx =>
              claimEmbeddingIn(
                tx,
                {
                  workspaceId: fx.workspaceId,
                  runnerId: teamARunner.runnerId,
                  runnerReplicaId: teamARunner.replicaId,
                  teamIds: [fx.teamA.id],
                  wholeWorkspace: false,
                  spaceKeys: [space3],
                  maxInputs: 32,
                  now: fx.now
                },
                registry
              )
            )

            const leasedUnit = requireDefined(claimed.workUnit, 'team A leased unit')

            expect(leasedUnit.purpose).toBe('index')

            // Move the Task from Team A to Team B in one transaction.
            yield* taskCommands.moveToTeam({
              workspaceId: fx.workspaceId,
              taskId: task.id,
              teamId: fx.teamB.id,
              actor: fx.actor
            })

            // Unleased active Memory: retargeted, generation unchanged.
            const [activeSrc] = yield* db
              .select()
              .from(embeddingSources)
              .where(and(eq(embeddingSources.sourceType, 'memory'), eq(embeddingSources.sourceId, memActive)))

            expect(activeSrc?.ownerTeamId).toBe(fx.teamB.id)
            expect(activeSrc?.leaseWorkUnitId).toBeNull()
            expect(activeSrc?.generation).toBe(5n)

            const [activeVec] = yield* db
              .select({ ownerTeamId: contextEmbeddings.ownerTeamId })
              .from(contextEmbeddings)
              .where(and(eq(contextEmbeddings.sourceType, 'memory'), eq(contextEmbeddings.sourceId, memActive)))

            expect(activeVec?.ownerTeamId).toBe(fx.teamB.id)

            // Leased Memory & Decision: retargeted, lease cleared, generation bumped.
            for (const [sourceType, sourceId] of [
              ['memory', memLeased],
              ['decision', decLeased]
            ] as const) {
              const [row] = yield* db
                .select()
                .from(embeddingSources)
                .where(and(eq(embeddingSources.sourceType, sourceType), eq(embeddingSources.sourceId, sourceId)))

              expect(row?.ownerTeamId).toBe(fx.teamB.id)
              expect(row?.leaseWorkUnitId).toBeNull()
              expect(row?.generation).toBe(2n)
            }

            // Old Runner completes late with stale generation — writes NO vectors for moved Task Memory/Decision!
            if (leasedUnit.purpose === 'index') {
              yield* db.transaction(tx =>
                completeEmbeddingIn(
                  tx,
                  {
                    unitId: leasedUnit.id,
                    fencingToken: leasedUnit.fencingToken,
                    runnerId: teamARunner.runnerId,
                    results: requireDefined(leasedUnit.sources, 'leased unit sources').flatMap(source =>
                      source.slices.map(slice => ({
                        sourceType: source.sourceType,
                        sourceId: source.sourceId,
                        sliceId: slice.sliceId,
                        vector: [1, 0, 0]
                      }))
                    ),
                    refused: [],
                    usage: { inputTokens: 10 },
                    now: fx.now
                  },
                  registry
                )
              )
            }

            const movedVectors = yield* db
              .select()
              .from(contextEmbeddings)
              .where(and(eq(contextEmbeddings.workspaceId, fx.workspaceId), eq(contextEmbeddings.sourceId, memLeased)))

            expect(movedVectors).toEqual([])

            // Move the repository via Owners.move -> scoped repo Memory retargeted + lease released + generation bumped.
            yield* db
              .insert(teamMembers)
              .values([
                { id: `${fx.workspaceId}-mem-a`, teamId: fx.teamA.id, userId: fx.userId, createdAt: fx.now },
                { id: `${fx.workspaceId}-mem-b`, teamId: fx.teamB.id, userId: fx.userId, createdAt: fx.now }
              ])
              .onConflictDoNothing()

            yield* db
              .update(embeddingSources)
              .set({ leaseWorkUnitId: 'fake-unit', ownerTeamId: fx.teamA.id, generation: 3n })
              .where(and(eq(embeddingSources.sourceType, 'memory'), eq(embeddingSources.sourceId, memRepo)))

            yield* owners.move({
              workspaceId: fx.workspaceId,
              ref: { kind: 'repository', id: repoId },
              team: fx.teamB.id,
              actor: fx.ownerActor
            })

            const [repoMemRow] = yield* db
              .select()
              .from(embeddingSources)
              .where(and(eq(embeddingSources.sourceType, 'memory'), eq(embeddingSources.sourceId, memRepo)))

            expect(repoMemRow?.ownerTeamId).toBe(fx.teamB.id)
            expect(repoMemRow?.leaseWorkUnitId).toBeNull()
            expect(repoMemRow?.generation).toBe(4n)
          })
        )
      )
  )

  it.live(
    'deletes Mission/Vision Memory vectors on workspace->private and re-enqueues accepted on private->workspace',
    () =>
      Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const missionCommands = yield* MissionCommands
            const visionCommands = yield* VisionCommands
            const fx = yield* makeFixture('visibility')

            const mission = yield* missionCommands.create({
              workspaceId: fx.workspaceId,
              name: 'Flip Mission',
              actor: fx.actor
            })

            const vision = yield* visionCommands.create({
              workspaceId: fx.workspaceId,
              name: 'Flip Vision',
              actor: fx.actor
            })

            const mAccepted = `${fx.workspaceId}-mv-acc`
            const mProposed = `${fx.workspaceId}-mv-prop`
            const vAccepted = `${fx.workspaceId}-vv-acc`

            yield* db.insert(memories).values([
              {
                id: mAccepted,
                workspaceId: fx.workspaceId,
                scopeType: 'mission',
                scopeId: mission.id,
                content: 'Mission accepted memory',
                status: 'accepted',
                createdByActorType: 'human',
                createdByActorId: fx.userId
              },
              {
                id: mProposed,
                workspaceId: fx.workspaceId,
                scopeType: 'mission',
                scopeId: mission.id,
                content: 'Mission proposed memory',
                status: 'proposed',
                createdByActorType: 'human',
                createdByActorId: fx.userId
              },
              {
                id: vAccepted,
                workspaceId: fx.workspaceId,
                scopeType: 'vision',
                scopeId: vision.id,
                content: 'Vision accepted memory',
                status: 'accepted',
                createdByActorType: 'human',
                createdByActorId: fx.userId
              }
            ])

            for (const id of [mAccepted, vAccepted]) {
              yield* db.insert(embeddingSources).values({
                workspaceId: fx.workspaceId,
                embedderId: fx.embedderId,
                sourceType: 'memory',
                sourceId: id,
                parentType: 'memory',
                parentId: id,
                ownerTeamId: null,
                status: 'active',
                generation: 1n,
                enqueuedAt: fx.now
              })
              yield* db.insert(contextEmbeddings).values({
                id: `${id}-vec`,
                workspaceId: fx.workspaceId,
                ownerTeamId: null,
                embedderId: fx.embedderId,
                sourceType: 'memory',
                sourceId: id,
                parentType: 'memory',
                parentId: id,
                sliceKind: 'body',
                sliceId: 'body',
                contentHash: 'h',
                slicerVersion: 'memory-v1',
                embedding: [1, 0, 0]
              })
            }

            // Flip Mission and Vision workspace -> private.
            yield* missionCommands.update({
              workspaceId: fx.workspaceId,
              projectId: MissionId.make(mission.id),
              visibility: 'private',
              actor: fx.actor
            })
            yield* visionCommands.update({
              workspaceId: fx.workspaceId,
              visionId: VisionId.make(vision.id),
              visibility: 'private',
              actor: fx.actor
            })

            expect(
              yield* db.select().from(embeddingSources).where(eq(embeddingSources.workspaceId, fx.workspaceId))
            ).toEqual([])
            expect(
              yield* db.select().from(contextEmbeddings).where(eq(contextEmbeddings.workspaceId, fx.workspaceId))
            ).toEqual([])

            // Flip Mission and Vision private -> workspace.
            yield* missionCommands.update({
              workspaceId: fx.workspaceId,
              projectId: MissionId.make(mission.id),
              visibility: 'workspace',
              actor: fx.actor
            })
            yield* visionCommands.update({
              workspaceId: fx.workspaceId,
              visionId: VisionId.make(vision.id),
              visibility: 'workspace',
              actor: fx.actor
            })

            const enqueued = yield* db
              .select({
                sourceId: embeddingSources.sourceId,
                ownerTeamId: embeddingSources.ownerTeamId,
                status: embeddingSources.status
              })
              .from(embeddingSources)
              .where(eq(embeddingSources.workspaceId, fx.workspaceId))
              .orderBy(asc(embeddingSources.sourceId))

            expect(enqueued).toEqual([
              { sourceId: mAccepted, ownerTeamId: null, status: 'pending' },
              { sourceId: vAccepted, ownerTeamId: null, status: 'pending' }
            ])
          })
        )
      )
  )

  it.live('backfills accepted Memory and all Decision states via keyset-paginated enumerators', () =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const fx = yield* makeFixture('backfill')

          yield* db.insert(memories).values([
            {
              id: `${fx.workspaceId}-m1`,
              workspaceId: fx.workspaceId,
              scopeType: 'workspace',
              scopeId: fx.workspaceId,
              content: 'Accepted 1',
              status: 'accepted',
              createdByActorType: 'human',
              createdByActorId: fx.userId
            },
            {
              id: `${fx.workspaceId}-m2`,
              workspaceId: fx.workspaceId,
              scopeType: 'workspace',
              scopeId: fx.workspaceId,
              content: 'Accepted 2',
              status: 'accepted',
              createdByActorType: 'human',
              createdByActorId: fx.userId
            },
            {
              id: `${fx.workspaceId}-m3-prop`,
              workspaceId: fx.workspaceId,
              scopeType: 'workspace',
              scopeId: fx.workspaceId,
              content: 'Proposed excluded',
              status: 'proposed',
              createdByActorType: 'human',
              createdByActorId: fx.userId
            }
          ])

          yield* db.insert(decisions).values([
            {
              id: `${fx.workspaceId}-d1`,
              workspaceId: fx.workspaceId,
              scopeType: 'workspace',
              scopeId: fx.workspaceId,
              title: 'Active decision',
              status: 'active',
              decision: 'Do A',
              rationale: 'Because A',
              approvedByActorType: 'human',
              approvedByActorId: fx.userId
            },
            {
              id: `${fx.workspaceId}-d2`,
              workspaceId: fx.workspaceId,
              scopeType: 'team',
              scopeId: fx.teamA.id,
              title: 'Deprecated decision',
              status: 'deprecated',
              decision: 'Do B',
              rationale: 'Because B',
              approvedByActorType: 'human',
              approvedByActorId: fx.userId
            }
          ])

          const pagedMem = makeMemoryEmbeddingSource({ pageSize: 1 })
          const pagedDec = makeDecisionEmbeddingSource({ pageSize: 1 })

          if (pagedMem.enumerate === undefined || pagedDec.enumerate === undefined) {
            return yield* Effect.die('Expected enumerate on memory and decision handlers')
          }

          const memHandler = { ...pagedMem, enumerate: pagedMem.enumerate }
          const decHandler = { ...pagedDec, enumerate: pagedDec.enumerate }

          // Backfill a second embedder page by page.
          const newEmbedderId = `${fx.workspaceId}-emb-new`

          yield* db.insert(embedders).values({
            id: newEmbedderId,
            workspaceId: fx.workspaceId,
            spaceKey: space3,
            model: 'md-fixture-3',
            revision: 'v1',
            dimensions: 3,
            state: 'backfilling',
            createdBy: fx.userId,
            createdAt: fx.now,
            updatedAt: fx.now
          })

          const p1 = yield* db.transaction(tx =>
            enumerateEmbedderKindPageIn(tx, {
              embedderId: newEmbedderId,
              workspaceId: fx.workspaceId,
              handler: memHandler,
              now: fx.now
            })
          )

          const p2 = yield* db.transaction(tx =>
            enumerateEmbedderKindPageIn(tx, {
              embedderId: newEmbedderId,
              workspaceId: fx.workspaceId,
              handler: memHandler,
              now: fx.now
            })
          )

          expect(p1).toMatchObject({ status: 'progressed', enqueued: 1, completed: false })
          expect(p2).toMatchObject({ status: 'progressed', enqueued: 1, completed: true })

          const d1 = yield* db.transaction(tx =>
            enumerateEmbedderKindPageIn(tx, {
              embedderId: newEmbedderId,
              workspaceId: fx.workspaceId,
              handler: decHandler,
              now: fx.now
            })
          )

          const d2 = yield* db.transaction(tx =>
            enumerateEmbedderKindPageIn(tx, {
              embedderId: newEmbedderId,
              workspaceId: fx.workspaceId,
              handler: decHandler,
              now: fx.now
            })
          )

          expect(d1).toMatchObject({ status: 'progressed', enqueued: 1, completed: false })
          expect(d2).toMatchObject({ status: 'progressed', enqueued: 1, completed: true })

          const queued = yield* db
            .select({
              sourceType: embeddingSources.sourceType,
              sourceId: embeddingSources.sourceId,
              ownerTeamId: embeddingSources.ownerTeamId
            })
            .from(embeddingSources)
            .where(eq(embeddingSources.embedderId, newEmbedderId))
            .orderBy(asc(embeddingSources.sourceType), asc(embeddingSources.sourceId))

          expect(queued).toEqual([
            { sourceType: 'decision', sourceId: `${fx.workspaceId}-d1`, ownerTeamId: null },
            { sourceType: 'decision', sourceId: `${fx.workspaceId}-d2`, ownerTeamId: fx.teamA.id },
            { sourceType: 'memory', sourceId: `${fx.workspaceId}-m1`, ownerTeamId: null },
            { sourceType: 'memory', sourceId: `${fx.workspaceId}-m2`, ownerTeamId: null }
          ])

          // Also confirm runEmbedderLifecyclePass marks both kinds completed on the active embedder.
          yield* runEmbedderLifecyclePass({ workspaceId: fx.workspaceId, now: fx.now })

          const completed = yield* db
            .select({ kind: embedderKindEnumerations.kind })
            .from(embedderKindEnumerations)
            .where(eq(embedderKindEnumerations.embedderId, fx.embedderId))
            .orderBy(asc(embedderKindEnumerations.kind))

          expect(completed.map(row => row.kind)).toEqual(['decision', 'memory'])
        })
      )
    )
  )

  it.live('self-heals drifted owner_team_id on claim without leasing to stale Team and lets new Team claim', () =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const fx = yield* makeFixture('drift')
          const teamARunner = yield* fx.makeRunner('team-a')
          const teamBRunner = yield* fx.makeRunner('team-b')
          const memClaimId = `${fx.workspaceId}-mem-drift-claim`
          const memCompleteId = `${fx.workspaceId}-mem-drift-complete`

          yield* db.insert(memories).values([
            {
              id: memClaimId,
              workspaceId: fx.workspaceId,
              scopeType: 'team',
              scopeId: fx.teamB.id,
              content: 'Drifted memory claim test',
              status: 'accepted',
              createdByActorType: 'human',
              createdByActorId: fx.userId
            },
            {
              id: memCompleteId,
              workspaceId: fx.workspaceId,
              scopeType: 'team',
              scopeId: fx.teamB.id,
              content: 'Drifted memory complete test',
              status: 'accepted',
              createdByActorType: 'human',
              createdByActorId: fx.userId
            }
          ])

          // Simulate READ COMMITTED race: memory belongs to teamB, but embedding_sources/context_embeddings say teamA.
          yield* db.insert(embeddingSources).values({
            workspaceId: fx.workspaceId,
            embedderId: fx.embedderId,
            sourceType: 'memory',
            sourceId: memClaimId,
            parentType: 'memory',
            parentId: memClaimId,
            ownerTeamId: fx.teamA.id,
            status: 'pending',
            generation: 1n,
            enqueuedAt: fx.now
          })
          yield* db.insert(contextEmbeddings).values({
            id: `${memClaimId}-stale-vec`,
            workspaceId: fx.workspaceId,
            ownerTeamId: fx.teamA.id,
            embedderId: fx.embedderId,
            sourceType: 'memory',
            sourceId: memClaimId,
            parentType: 'memory',
            parentId: memClaimId,
            sliceKind: 'body',
            sliceId: 'body',
            contentHash: 'stale-h',
            slicerVersion: 'memory-v1',
            embedding: [1, 0, 0]
          })

          // teamA's Runner must NOT lease it, and claiming self-heals owner_team_id to teamB.
          const claimA = yield* db.transaction(tx =>
            claimEmbeddingIn(
              tx,
              {
                workspaceId: fx.workspaceId,
                runnerId: teamARunner.runnerId,
                runnerReplicaId: teamARunner.replicaId,
                teamIds: [fx.teamA.id],
                wholeWorkspace: false,
                spaceKeys: [space3],
                maxInputs: 16,
                now: fx.now
              },
              registry
            )
          )

          expect(claimA.workUnit).toBeUndefined()

          const [healedSource] = yield* db
            .select()
            .from(embeddingSources)
            .where(and(eq(embeddingSources.sourceType, 'memory'), eq(embeddingSources.sourceId, memClaimId)))

          const [healedVec] = yield* db
            .select({ ownerTeamId: contextEmbeddings.ownerTeamId })
            .from(contextEmbeddings)
            .where(and(eq(contextEmbeddings.sourceType, 'memory'), eq(contextEmbeddings.sourceId, memClaimId)))

          expect(healedSource?.ownerTeamId).toBe(fx.teamB.id)
          expect(healedSource?.leaseWorkUnitId).toBeNull()
          expect(healedSource?.generation).toBe(1n)
          expect(healedVec?.ownerTeamId).toBe(fx.teamB.id)

          // teamB's Runner subsequently claims the self-healed row.
          const claimB = yield* db.transaction(tx =>
            claimEmbeddingIn(
              tx,
              {
                workspaceId: fx.workspaceId,
                runnerId: teamBRunner.runnerId,
                runnerReplicaId: teamBRunner.replicaId,
                teamIds: [fx.teamB.id],
                wholeWorkspace: false,
                spaceKeys: [space3],
                maxInputs: 16,
                now: fx.now
              },
              registry
            )
          )

          const unitB = requireDefined(claimB.workUnit, 'teamB claim workUnit')

          expect(unitB.purpose).toBe('index')
          expect(unitB.sources?.map(s => s.sourceId)).toEqual([memClaimId])

          // Defense-in-depth on complete: if owner_team_id drifted while leased, complete retargets & skips writing vectors.
          yield* db.insert(embeddingSources).values({
            workspaceId: fx.workspaceId,
            embedderId: fx.embedderId,
            sourceType: 'memory',
            sourceId: memCompleteId,
            parentType: 'memory',
            parentId: memCompleteId,
            ownerTeamId: fx.teamB.id,
            status: 'pending',
            generation: 1n,
            enqueuedAt: fx.now
          })

          const claimForComplete = yield* db.transaction(tx =>
            claimEmbeddingIn(
              tx,
              {
                workspaceId: fx.workspaceId,
                runnerId: teamBRunner.runnerId,
                runnerReplicaId: teamBRunner.replicaId,
                teamIds: [fx.teamB.id],
                wholeWorkspace: false,
                spaceKeys: [space3],
                maxInputs: 16,
                now: fx.now
              },
              registry
            )
          )

          const completeUnit = requireDefined(claimForComplete.workUnit, 'complete drift workUnit')

          yield* db.update(memories).set({ scopeId: fx.teamA.id }).where(eq(memories.id, memCompleteId))

          yield* db.transaction(tx =>
            completeEmbeddingIn(
              tx,
              {
                unitId: completeUnit.id,
                fencingToken: completeUnit.fencingToken,
                runnerId: teamBRunner.runnerId,
                results: (completeUnit.sources ?? []).flatMap(source =>
                  source.slices.map(slice => ({
                    sourceType: source.sourceType,
                    sourceId: source.sourceId,
                    sliceId: slice.sliceId,
                    vector: [0, 1, 0]
                  }))
                ),
                refused: [],
                usage: { inputTokens: 5 },
                now: fx.now
              },
              registry
            )
          )

          const [afterDriftComplete] = yield* db
            .select()
            .from(embeddingSources)
            .where(and(eq(embeddingSources.sourceType, 'memory'), eq(embeddingSources.sourceId, memCompleteId)))

          expect(afterDriftComplete?.ownerTeamId).toBe(fx.teamA.id)
          expect(afterDriftComplete?.leaseWorkUnitId).toBeNull()
          expect(afterDriftComplete?.generation).toBe(2n)
          expect(afterDriftComplete?.status).toBe('pending')
          expect(
            yield* db
              .select({ id: contextEmbeddings.id })
              .from(contextEmbeddings)
              .where(and(eq(contextEmbeddings.sourceType, 'memory'), eq(contextEmbeddings.sourceId, memCompleteId)))
          ).toEqual([])
        })
      )
    )
  )

  it.live('deletes active Memory embeddings and sources when a Mission or Vision is deleted', () =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const missionCommands = yield* MissionCommands
          const visionCommands = yield* VisionCommands
          const fx = yield* makeFixture('delete-scope')

          const mission = yield* missionCommands.create({
            workspaceId: fx.workspaceId,
            name: 'Delete Mission',
            actor: fx.actor
          })

          const vision = yield* visionCommands.create({
            workspaceId: fx.workspaceId,
            name: 'Delete Vision',
            actor: fx.actor
          })

          const mMemId = `${fx.workspaceId}-m-del`
          const vMemId = `${fx.workspaceId}-v-del`

          yield* db.insert(memories).values([
            {
              id: mMemId,
              workspaceId: fx.workspaceId,
              scopeType: 'mission',
              scopeId: mission.id,
              content: 'Mission memory to clean up',
              status: 'accepted',
              createdByActorType: 'human',
              createdByActorId: fx.userId
            },
            {
              id: vMemId,
              workspaceId: fx.workspaceId,
              scopeType: 'vision',
              scopeId: vision.id,
              content: 'Vision memory to clean up',
              status: 'accepted',
              createdByActorType: 'human',
              createdByActorId: fx.userId
            }
          ])

          for (const id of [mMemId, vMemId]) {
            yield* db.insert(embeddingSources).values({
              workspaceId: fx.workspaceId,
              embedderId: fx.embedderId,
              sourceType: 'memory',
              sourceId: id,
              parentType: 'memory',
              parentId: id,
              ownerTeamId: null,
              status: 'active',
              generation: 1n,
              enqueuedAt: fx.now
            })
            yield* db.insert(contextEmbeddings).values({
              id: `${id}-vec`,
              workspaceId: fx.workspaceId,
              ownerTeamId: null,
              embedderId: fx.embedderId,
              sourceType: 'memory',
              sourceId: id,
              parentType: 'memory',
              parentId: id,
              sliceKind: 'body',
              sliceId: 'body',
              contentHash: 'h',
              slicerVersion: 'memory-v1',
              embedding: [1, 0, 0]
            })
          }

          yield* missionCommands.delete({
            workspaceId: fx.workspaceId,
            projectId: MissionId.make(mission.id),
            actor: fx.actor
          })

          expect(
            yield* db
              .select()
              .from(embeddingSources)
              .where(and(eq(embeddingSources.sourceType, 'memory'), eq(embeddingSources.sourceId, mMemId)))
          ).toEqual([])
          expect(
            yield* db
              .select()
              .from(contextEmbeddings)
              .where(and(eq(contextEmbeddings.sourceType, 'memory'), eq(contextEmbeddings.sourceId, mMemId)))
          ).toEqual([])

          // Vision Memory remains untouched until the Vision itself is deleted.
          expect(
            yield* db
              .select()
              .from(embeddingSources)
              .where(and(eq(embeddingSources.sourceType, 'memory'), eq(embeddingSources.sourceId, vMemId)))
          ).toHaveLength(1)

          yield* visionCommands.delete({
            workspaceId: fx.workspaceId,
            visionId: VisionId.make(vision.id),
            actor: fx.actor
          })

          expect(
            yield* db
              .select()
              .from(embeddingSources)
              .where(and(eq(embeddingSources.sourceType, 'memory'), eq(embeddingSources.sourceId, vMemId)))
          ).toEqual([])
          expect(
            yield* db
              .select()
              .from(contextEmbeddings)
              .where(and(eq(contextEmbeddings.sourceType, 'memory'), eq(contextEmbeddings.sourceId, vMemId)))
          ).toEqual([])
        })
      )
    )
  )
})
