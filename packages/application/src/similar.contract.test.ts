import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId, embedderSpaceKey, SimilarRrfK } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  embedders,
  members,
  organizations,
  runnerEmbedderReports,
  runnerReplicas,
  runners,
  runs,
  similarClicks,
  similarImpressions,
  tasks,
  teamMembers,
  teams,
  users,
  workUnits
} from '@kitman/db'
import { optOutTeamEmbeddingIn } from '@kitman/db/embeddings'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TaskRepository, TeamCommands } from '@kitman/tasks/application'
import { TeamId, TeamKey, UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as Result from 'effect/Result'
import { KitmanDb, KitmanDbLive } from './db'
import { EmbeddingStore, EmbeddingStoreLive, type EmbeddingStoreValue } from './embedding-store'
import {
  claimEmbeddingIn,
  completeEmbeddingIn,
  makeEmbeddingSourceRegistry,
  makeQueryEmbeddingWaiters
} from './embedding-work-units'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { makeQueryEmbedding, type QueryEmbeddingActor, type QueryEmbeddingValue } from './query-embedding'
import { makeSimilarKindRegistry, makeSimilarService, type SimilarSeedVectorReader } from './similar'
import { makeTaskSimilarHandler } from './similar-task'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `sim-${process.pid}-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const spaceA = embedderSpaceKey({ model: 'sim-embed-a', revision: 'v1', dimensions: 3 })

const spaceB = embedderSpaceKey({ model: 'sim-embed-b', revision: 'v1', dimensions: 3 })

const cursorSecret = 'test-similar-cursor-secret-0123456789'

const randomTeamKey = (lead: string) =>
  TeamKey.make(
    `${lead}${createId()
      .slice(0, 4)
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, 'X')}`
  )

const asPerson = (userId: string): TeamReaderValue => ({ person: userId })

const asHumanActor = (userId: string): QueryEmbeddingActor => ({
  actorType: 'human',
  actorId: userId
})

const asDelegatedActor = (agentId: string, userId: string): QueryEmbeddingActor => ({
  actorType: 'delegated_agent',
  actorId: agentId,
  delegatedByUserId: userId
})

const requireDefined = <Value>(value: Value | undefined, label: string): Value => {
  if (value === undefined) throw new Error(`Expected ${label} to be defined`)

  return value
}

const makeStubVector = (angle: number): readonly number[] => [Math.cos(angle), Math.sin(angle), 0]

contract('similar() over Tasks on real Postgres (KIT-879)', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const notifications = NotificationsPgLive.pipe(Layer.provide(client))
  const admission = TaskEventAdmissionLive.pipe(Layer.provide(Layer.merge(database, notifications)))
  const tasksLayer = TasksLive.pipe(Layer.provide(admission), Layer.provideMerge(client))
  const embeddingStoreLayer = EmbeddingStoreLive.pipe(Layer.provide(database))

  const runtime = ManagedRuntime.make(Layer.mergeAll(database, client, tasksLayer, embeddingStoreLayer))

  const run = <A, E>(
    effect: Effect.Effect<A, E, KitmanDb | TaskCommands | TeamCommands | TaskRepository | EmbeddingStore>
  ) => Effect.promise(() => runtime.runPromise(effect))

  const makeFixture = (
    label: string,
    options?: { readonly withEmbedder?: boolean; readonly withPrivateTeam?: boolean }
  ) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const teamCommands = yield* TeamCommands
      const now = toDate(wallClockMillis())
      const workspaceId = `${prefix}-ws-${label}-${createId().slice(0, 5)}`
      const ownerId = `${workspaceId}-owner`
      const memberId = `${workspaceId}-member`
      const outsiderId = `${workspaceId}-outsider`
      const actor: Actor = { type: 'human', id: UserId.make(ownerId) }

      yield* db.insert(organizations).values({
        id: workspaceId,
        name: `WS ${label}`,
        slug: workspaceId,
        createdAt: now
      })

      for (const id of [ownerId, memberId, outsiderId]) {
        yield* db.insert(users).values({
          id,
          name: id,
          email: `${id}@example.test`,
          emailVerified: true,
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(members).values({
          id: `${id}-mem`,
          organizationId: workspaceId,
          userId: id,
          role: id === ownerId ? 'owner' : 'member',
          createdAt: now
        })
      }

      const publicTeam = yield* teamCommands.create({
        workspaceId,
        name: `Public ${label}`,
        key: randomTeamKey('P'),
        creator: UserId.make(ownerId),
        actor
      })

      let privateTeamId: string | undefined

      if (options?.withPrivateTeam !== false) {
        const privateTeam = yield* teamCommands.create({
          workspaceId,
          name: `Private ${label}`,
          key: randomTeamKey('S'),
          creator: UserId.make(ownerId),
          actor
        })

        privateTeamId = privateTeam.id

        yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeam.id))

        yield* db
          .insert(teamMembers)
          .values({
            id: `${privateTeam.id}-${memberId}`,
            teamId: privateTeam.id,
            userId: memberId,
            createdAt: now
          })
          .onConflictDoNothing()
      }

      let embedderId: string | undefined

      if (options?.withEmbedder !== false) {
        embedderId = `${workspaceId}-emb-a`
        yield* db.insert(embedders).values({
          id: embedderId,
          workspaceId,
          spaceKey: spaceA,
          model: 'sim-embed-a',
          revision: 'v1',
          dimensions: 3,
          state: 'active',
          createdBy: ownerId,
          createdAt: now,
          updatedAt: now
        })
      }

      return {
        workspaceId,
        ownerId,
        memberId,
        outsiderId,
        publicTeamId: publicTeam.id,
        privateTeamId: privateTeamId ?? '',
        embedderId,
        now
      }
    })

  const insertTask = (input: {
    readonly workspaceId: string
    readonly teamId: string
    readonly creatorId: string
    readonly title: string
    readonly promise?: string | undefined
    readonly description?: string | undefined
    readonly acceptanceCriteria?: readonly string[] | undefined
  }) =>
    Effect.gen(function* () {
      const taskCommands = yield* TaskCommands

      return yield* taskCommands.create({
        workspaceId: input.workspaceId,
        teamId: TeamId.make(input.teamId),
        title: input.title,
        ...(input.promise === undefined ? undefined : { promise: input.promise }),
        ...(input.description === undefined ? undefined : { description: input.description }),
        ...(input.acceptanceCriteria === undefined ? undefined : { acceptanceCriteria: input.acceptanceCriteria }),
        origin: { kind: 'manual' },
        actor: { type: 'human', id: UserId.make(input.creatorId) }
      })
    })

  const insertVector = (input: {
    readonly workspaceId: string
    readonly ownerTeamId: string | null
    readonly embedderId: string
    readonly taskId: string
    readonly sliceId?: string | undefined
    readonly sliceKind?: string | undefined
    readonly vector: readonly number[]
  }) =>
    Effect.gen(function* () {
      const embeddingStore = yield* EmbeddingStore

      yield* embeddingStore.replaceSlices(
        {
          workspaceId: input.workspaceId,
          sourceType: 'task',
          sourceId: input.taskId,
          parentType: 'task',
          parentId: input.taskId,
          ownerTeamId: input.ownerTeamId
        },
        {
          embedderId: input.embedderId,
          dimensions: 3,
          slicerVersion: 'task-v1'
        },
        [
          {
            sliceKind: input.sliceKind ?? 'title',
            sliceId: input.sliceId ?? 'title',
            contentHash: createId(),
            embedding: input.vector
          }
        ]
      )
    })

  const makeOnlineRunner = (input: {
    readonly workspaceId: string
    readonly spaceKey: string
    readonly label: string
    readonly teamAccessMode?: 'all' | 'selected'
  }) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const now = toDate(wallClockMillis())
      const runnerId = `${input.workspaceId}-runner-${input.label}-${createId().slice(0, 4)}`
      const hostId = `${runnerId}-host`
      const agentId = `${runnerId}-agent`
      const replicaId = `${runnerId}-replica`

      yield* db.insert(agentHosts).values({
        id: hostId,
        name: `Host ${input.label}`,
        status: 'active',
        createdAt: now,
        updatedAt: now
      })

      yield* db.insert(agents).values({
        id: agentId,
        name: `Agent ${input.label}`,
        hostId,
        status: 'active',
        mode: 'autonomous',
        publicKey: '{}',
        createdAt: now,
        updatedAt: now
      })

      yield* db.insert(runners).values({
        id: runnerId,
        workspaceId: input.workspaceId,
        name: `Runner ${input.label}`,
        status: 'active',
        agentIdentityId: agentId,
        credentialProvisionedAt: now,
        scopeKind: 'workspace',
        teamAccessMode: input.teamAccessMode ?? 'all',
        lastHeartbeatAt: now,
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
        runnerId,
        workspaceId: input.workspaceId,
        name: 'primary',
        status: 'active',
        healthStatus: 'healthy',
        drainState: 'accepting',
        capacityJson: { ioConcurrency: 1, computeConcurrency: 1 },
        lastHeartbeatAt: now,
        createdAt: now,
        updatedAt: now
      })

      yield* db.insert(runnerEmbedderReports).values({
        id: `${replicaId}-rep`,
        workspaceId: input.workspaceId,
        replicaId,
        spaceKey: input.spaceKey,
        model: 'sim-embed-a',
        revision: 'v1',
        dimensions: 3,
        maxInputs: 16,
        status: 'available',
        routeKind: 'runner_host',
        routeHost: '127.0.0.1',
        reportedAt: now
      })

      return { runnerId, agentId, replicaId, now }
    })

  const buildSimilar = (options?: {
    readonly embeddingStore?: EmbeddingStoreValue | undefined
    readonly queryEmbedding?: QueryEmbeddingValue | undefined
    readonly seedVectorReader?: SimilarSeedVectorReader | undefined
  }) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const tasksRepo = yield* TaskRepository
      const defaultStore = yield* EmbeddingStore
      const waiters = makeQueryEmbeddingWaiters()
      const defaultQueryEmbedding = makeQueryEmbedding({ db, waiters, wait: '3 seconds', pollInterval: '25 millis' })

      const similar = makeSimilarService({
        db,
        registry: makeSimilarKindRegistry([makeTaskSimilarHandler({ db, tasks: tasksRepo })]),
        embeddingStore: options?.embeddingStore ?? defaultStore,
        queryEmbedding: options?.queryEmbedding ?? defaultQueryEmbedding,
        cursorSecret,
        ...(options?.seedVectorReader === undefined ? undefined : { seedVectorReader: options.seedVectorReader })
      })

      return { similar, waiters }
    })

  afterAll(() => runtime.dispose())

  it.effect(
    'AC #1: private Team Task nearer in vector space is never returned to a non-member (even with stale owner_team_id) and visible Tasks fill the page; member sees both',
    () =>
      run(
        Effect.gen(function* () {
          const fx = yield* makeFixture('ac1')
          const embId = requireDefined(fx.embedderId, 'embedderId')

          const seed = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            creatorId: fx.ownerId,
            title: 'Seed authentication flow'
          })

          const privateTask = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.privateTeamId,
            creatorId: fx.ownerId,
            title: 'Private authentication secret'
          })

          const visibleTask = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            creatorId: fx.ownerId,
            title: 'Public login handler'
          })

          yield* insertVector({
            workspaceId: fx.workspaceId,
            ownerTeamId: fx.publicTeamId,
            embedderId: embId,
            taskId: seed.id,
            vector: makeStubVector(0)
          })

          // Deliberately plant a STALE owner_team_id = publicTeamId on privateTask's vector so nearest() returns it;
          // live reader re-read MUST still drop it for outsider!
          yield* insertVector({
            workspaceId: fx.workspaceId,
            ownerTeamId: fx.publicTeamId,
            embedderId: embId,
            taskId: privateTask.id,
            vector: makeStubVector(0.01)
          })

          yield* insertVector({
            workspaceId: fx.workspaceId,
            ownerTeamId: fx.publicTeamId,
            embedderId: embId,
            taskId: visibleTask.id,
            vector: makeStubVector(0.4)
          })

          const { similar } = yield* buildSimilar()

          const outsiderResult = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(fx.outsiderId),
              scope: 'workspace',
              to: { kind: 'task', id: seed.id },
              kinds: ['task'],
              limit: 1
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.outsiderId)))

          expect(outsiderResult.mode).toBe('hybrid')
          expect(outsiderResult.items.map(item => item.id)).toEqual([visibleTask.id])

          const memberResult = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(fx.memberId),
              scope: 'workspace',
              to: { kind: 'task', id: seed.id },
              kinds: ['task'],
              limit: 2
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.memberId)))

          expect(memberResult.mode).toBe('hybrid')
          expect(memberResult.items.map(item => item.id)).toEqual([privateTask.id, visibleTask.id])
        })
      )
  )

  it.effect(
    'AC #2: guessed private Task id as seed returns same not-found as missing id and performs zero store reads',
    () =>
      run(
        Effect.gen(function* () {
          const fx = yield* makeFixture('ac2')
          const embId = requireDefined(fx.embedderId, 'embedderId')

          const privateTask = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.privateTeamId,
            creatorId: fx.ownerId,
            title: 'Confidential roadmap'
          })

          yield* insertVector({
            workspaceId: fx.workspaceId,
            ownerTeamId: fx.privateTeamId,
            embedderId: embId,
            taskId: privateTask.id,
            vector: makeStubVector(0)
          })

          const defaultStore = yield* EmbeddingStore
          let seedVectorReads = 0
          let nearestReads = 0
          let queryEmbedCalls = 0

          const { similar } = yield* buildSimilar({
            embeddingStore: {
              ...defaultStore,
              nearest: input => {
                nearestReads += 1

                return defaultStore.nearest(input)
              }
            },
            seedVectorReader: {
              readSeedVectors: () => {
                seedVectorReads += 1

                return Effect.succeed([])
              }
            },
            queryEmbedding: {
              embed: () => {
                queryEmbedCalls += 1

                return Effect.succeed({ ok: false as const, reason: 'no_runner' as const })
              }
            }
          })

          const privateExit = yield* Effect.exit(
            similar
              .find({
                workspaceId: fx.workspaceId,
                actor: asHumanActor(fx.outsiderId),
                scope: 'workspace',
                to: { kind: 'task', id: privateTask.id },
                kinds: ['task']
              })
              .pipe(Effect.provideService(TeamReader, asPerson(fx.outsiderId)))
          )

          const missingExit = yield* Effect.exit(
            similar
              .find({
                workspaceId: fx.workspaceId,
                actor: asHumanActor(fx.outsiderId),
                scope: 'workspace',
                to: { kind: 'task', id: 'does-not-exist' },
                kinds: ['task']
              })
              .pipe(Effect.provideService(TeamReader, asPerson(fx.outsiderId)))
          )

          expect(Exit.isFailure(privateExit)).toBe(true)
          expect(Exit.isFailure(missingExit)).toBe(true)

          const privateErr = Exit.isFailure(privateExit) ? privateExit.cause : undefined
          const missingErr = Exit.isFailure(missingExit) ? missingExit.cause : undefined

          expect(String(privateErr)).toContain('Not found')
          expect(String(privateErr)).toBe(String(missingErr))
          expect(seedVectorReads).toBe(0)
          expect(nearestReads).toBe(0)
          expect(queryEmbedCalls).toBe(0)

          if (Exit.isFailure(privateExit)) {
            const failure = yield* Effect.flip(
              similar
                .find({
                  workspaceId: fx.workspaceId,
                  actor: asHumanActor(fx.outsiderId),
                  scope: 'workspace',
                  to: { kind: 'task', id: privateTask.id },
                  kinds: ['task']
                })
                .pipe(Effect.provideService(TeamReader, asPerson(fx.outsiderId)))
            )

            expect(failure).toBeInstanceOf(ApplicationNotFoundError)
          }
        })
      )
  )

  it.effect(
    'AC #3: text query scoped to an opted-out Private Team returns lexical_only with opted_out and creates no query Work Unit',
    () =>
      run(
        Effect.gen(function* () {
          const fx = yield* makeFixture('ac3')
          const db = yield* KitmanDb

          yield* makeOnlineRunner({ workspaceId: fx.workspaceId, spaceKey: spaceA, label: 'ac3' })

          const matching = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.privateTeamId,
            creatorId: fx.ownerId,
            title: 'Private vector optout search'
          })

          const optOut = yield* optOutTeamEmbeddingIn(db, fx.workspaceId, fx.privateTeamId, fx.now)

          expect(optOut.status).toBe('opted_out')

          const { similar } = yield* buildSimilar()

          const result = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(fx.memberId),
              scope: { teamId: fx.privateTeamId },
              to: { text: 'optout search' },
              kinds: ['task']
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.memberId)))

          expect(result.mode).toBe('lexical_only')

          if (result.mode === 'lexical_only') {
            expect(result.lexicalReason).toBe('opted_out')
          }

          expect(result.items.map(item => item.id)).toEqual([matching.id])
          expect(result.items[0]?.matchedBy).toBe('lexical')

          const queryUnits = yield* db
            .select({ id: workUnits.id })
            .from(workUnits)
            .where(and(eq(workUnits.workspaceId, fx.workspaceId), eq(workUnits.teamId, fx.privateTeamId)))

          expect(queryUnits).toEqual([])
        })
      )
  )

  it.effect(
    'AC #4 & #5: stub Runner text query equals exact RRF k=60, promotes dual-leg Task above single-leg hits, pages cleanly, and omits score/distance',
    () =>
      run(
        Effect.gen(function* () {
          const fx = yield* makeFixture('ac45')
          const db = yield* KitmanDb
          const embId = requireDefined(fx.embedderId, 'embedderId')
          const runner = yield* makeOnlineRunner({ workspaceId: fx.workspaceId, spaceKey: spaceA, label: 'ac45' })
          const emptyRegistry = makeEmbeddingSourceRegistry([])

          // tLexOnly: strong lexical match (rank 1 lexical), orthogonal vector (rank 4 vector)
          // Actually make tLex1 rank 1 lexical only (no vector), tVec1 rank 1 vector only (no lexical),
          // tLex2 rank 2 lexical only, tVec2 rank 2 vector only,
          // tBoth rank 3 lexical AND rank 3 vector -> RRF = 1/63 + 1/63 = 0.03175 > 1/61 = 0.01639!
          const tLex1 = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            creatorId: fx.ownerId,
            title: 'zebra zebra zebra zebra'
          })

          const tLex2 = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            creatorId: fx.ownerId,
            title: 'zebra zebra zebra'
          })

          const tBoth = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            creatorId: fx.ownerId,
            title: 'zebra'
          })

          const tVec1 = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            creatorId: fx.ownerId,
            title: 'unrelated alpha'
          })

          const tVec2 = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            creatorId: fx.ownerId,
            title: 'unrelated beta'
          })

          // Vectors near query vector [1, 0, 0]:
          // tVec1 = angle 0.0 (rank 1)
          // tVec2 = angle 0.1 (rank 2)
          // tBoth = angle 0.2 (rank 3)
          yield* insertVector({
            workspaceId: fx.workspaceId,
            ownerTeamId: fx.publicTeamId,
            embedderId: embId,
            taskId: tVec1.id,
            vector: makeStubVector(0.0)
          })
          yield* insertVector({
            workspaceId: fx.workspaceId,
            ownerTeamId: fx.publicTeamId,
            embedderId: embId,
            taskId: tVec2.id,
            vector: makeStubVector(0.1)
          })
          yield* insertVector({
            workspaceId: fx.workspaceId,
            ownerTeamId: fx.publicTeamId,
            embedderId: embId,
            taskId: tBoth.id,
            vector: makeStubVector(0.2)
          })

          const { similar } = yield* buildSimilar()

          // Run similar() in a fiber while a stub Runner claims and settles the query Work Unit.
          const findFiber = yield* Effect.forkChild(
            similar
              .find({
                workspaceId: fx.workspaceId,
                actor: asHumanActor(fx.ownerId),
                scope: 'workspace',
                to: { text: 'zebra' },
                kinds: ['task'],
                limit: 2
              })
              .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))
          )

          let claimedUnitId: string | undefined
          let claimedFencingToken: string | undefined

          for (let attempt = 0; attempt < 40; attempt += 1) {
            const claim = yield* db.transaction(tx =>
              claimEmbeddingIn(
                tx,
                {
                  workspaceId: fx.workspaceId,
                  runnerId: runner.runnerId,
                  runnerReplicaId: runner.replicaId,
                  spaceKeys: [spaceA],
                  maxInputs: 4,
                  wholeWorkspace: true,
                  everyTeam: true,
                  teamIds: [],
                  leaseDurationSeconds: 60,
                  now: toDate(wallClockMillis())
                },
                emptyRegistry
              )
            )

            if (claim.workUnit !== undefined) {
              claimedUnitId = claim.workUnit.id
              claimedFencingToken = claim.workUnit.fencingToken
              break
            }

            yield* Effect.sleep('25 millis')
          }

          expect(claimedUnitId).toBeDefined()

          const unitId = requireDefined(claimedUnitId, 'claimedUnitId')
          const fencingToken = requireDefined(claimedFencingToken, 'claimedFencingToken')

          yield* db.transaction(tx =>
            completeEmbeddingIn(
              tx,
              {
                runnerId: runner.runnerId,
                unitId,
                fencingToken,
                results: [
                  {
                    sourceType: 'query',
                    sourceId: unitId,
                    sliceId: 'query',
                    vector: makeStubVector(0.0)
                  }
                ],
                refused: [],
                usage: { inputTokens: 2 }
              },
              emptyRegistry
            )
          )

          const page1 = yield* Fiber.join(findFiber)

          // Verify exact RRF k = 60 ordering!
          const lexOrder = [tLex1.id, tLex2.id, tBoth.id]
          const vecOrder = [tVec1.id, tVec2.id, tBoth.id]

          const expected = [...new Set([...lexOrder, ...vecOrder])]
            .map(id => {
              const lr = lexOrder.indexOf(id)
              const vr = vecOrder.indexOf(id)
              const s = (lr >= 0 ? 1 / (SimilarRrfK + lr + 1) : 0) + (vr >= 0 ? 1 / (SimilarRrfK + vr + 1) : 0)

              return { id, s }
            })
            .sort((a, b) => (a.s !== b.s ? b.s - a.s : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

          expect(page1.mode).toBe('hybrid')
          expect(page1.items.map(item => item.id)).toEqual(expected.slice(0, 2).map(e => e.id))
          // tBoth (ranked 3 in BOTH legs, below limit=2!) MUST be #1 on page 1!
          expect(page1.items[0]?.id).toBe(tBoth.id)
          expect(page1.items[0]?.matchedBy).toBe('both')
          expect(page1.items[0]?.rank).toBe(1)
          expect(page1.items[1]?.rank).toBe(2)
          expect(page1.pageInfo.hasNextPage).toBe(true)

          // No score or distance fields anywhere!
          for (const item of page1.items) {
            expect(item).not.toHaveProperty('score')
            expect(item).not.toHaveProperty('distance')
          }

          // Page 2 using a stored-vector seed test? Better: re-run via direct stub queryEmbedding so we can page cleanly without re-settling.
          const { similar: pagedSimilar } = yield* buildSimilar({
            queryEmbedding: {
              embed: () =>
                Effect.succeed({
                  ok: true as const,
                  vector: makeStubVector(0.0),
                  embedderId: embId,
                  spaceKey: spaceA,
                  dimensions: 3,
                  unitId: 'stub-unit'
                })
            }
          })

          const seen: string[] = page1.items.map(item => item.id)
          let cursor = page1.pageInfo.hasNextPage ? page1.pageInfo.nextCursor : undefined
          let lastRank = 2

          while (cursor !== undefined) {
            const nextPage = yield* pagedSimilar
              .find({
                workspaceId: fx.workspaceId,
                actor: asHumanActor(fx.ownerId),
                scope: 'workspace',
                to: { text: 'zebra' },
                kinds: ['task'],
                limit: 2,
                cursor
              })
              .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

            expect(nextPage.mode).toBe('hybrid')

            for (const item of nextPage.items) {
              expect(item.rank).toBe(lastRank + 1)
              lastRank = item.rank
              seen.push(item.id)
            }

            cursor = nextPage.pageInfo.hasNextPage ? nextPage.pageInfo.nextCursor : undefined
          }

          expect(seen).toEqual(expected.map(e => e.id))
          expect(new Set(seen).size).toBe(expected.length)
        })
      )
  )

  it.effect(
    'AC #6: with no Runner online, to=source with stored vectors returns hybrid and to=text returns lexical_only with no_runner',
    () =>
      run(
        Effect.gen(function* () {
          const fx = yield* makeFixture('ac6')
          const embId = requireDefined(fx.embedderId, 'embedderId')

          const seed = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            creatorId: fx.ownerId,
            title: 'Offline vector lookup'
          })

          const other = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            creatorId: fx.ownerId,
            title: 'Semantic neighbour task'
          })

          yield* insertVector({
            workspaceId: fx.workspaceId,
            ownerTeamId: fx.publicTeamId,
            embedderId: embId,
            taskId: seed.id,
            vector: makeStubVector(0)
          })
          yield* insertVector({
            workspaceId: fx.workspaceId,
            ownerTeamId: fx.publicTeamId,
            embedderId: embId,
            taskId: other.id,
            vector: makeStubVector(0.05)
          })

          const { similar } = yield* buildSimilar()

          const sourceRes = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(fx.ownerId),
              scope: 'workspace',
              to: { kind: 'task', id: seed.id },
              kinds: ['task']
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

          expect(sourceRes.mode).toBe('hybrid')
          expect(sourceRes.items.map(item => item.id)).toEqual([other.id])

          const textRes = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(fx.ownerId),
              scope: 'workspace',
              to: { text: 'offline lookup' },
              kinds: ['task']
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

          expect(textRes.mode).toBe('lexical_only')

          if (textRes.mode === 'lexical_only') {
            expect(textRes.lexicalReason).toBe('no_runner')
          }
        })
      )
  )

  it.effect(
    'AC #7: cursor from before an Embedder swap is refused as cursor_expired; tampered cursor is invalid_cursor',
    () =>
      run(
        Effect.gen(function* () {
          const fx = yield* makeFixture('ac7')
          const db = yield* KitmanDb
          const embId = requireDefined(fx.embedderId, 'embedderId')

          const seed = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            creatorId: fx.ownerId,
            title: 'Swap cursor seed'
          })

          const t1 = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            creatorId: fx.ownerId,
            title: 'Swap cursor one'
          })

          const t2 = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            creatorId: fx.ownerId,
            title: 'Swap cursor two'
          })

          for (const [task, angle] of [
            [seed, 0.0],
            [t1, 0.1],
            [t2, 0.2]
          ] as const) {
            yield* insertVector({
              workspaceId: fx.workspaceId,
              ownerTeamId: fx.publicTeamId,
              embedderId: embId,
              taskId: task.id,
              vector: makeStubVector(angle)
            })
          }

          const { similar } = yield* buildSimilar()

          const page1 = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(fx.ownerId),
              scope: 'workspace',
              to: { kind: 'task', id: seed.id },
              kinds: ['task'],
              limit: 1
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

          expect(page1.pageInfo.hasNextPage).toBe(true)
          const oldCursor = page1.pageInfo.hasNextPage ? page1.pageInfo.nextCursor : ''

          // Tampered cursor -> invalid_cursor
          const tamperedErr = yield* Effect.flip(
            similar
              .find({
                workspaceId: fx.workspaceId,
                actor: asHumanActor(fx.ownerId),
                scope: 'workspace',
                to: { kind: 'task', id: seed.id },
                kinds: ['task'],
                limit: 1,
                cursor: `${oldCursor}x`
              })
              .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))
          )

          expect(tamperedErr).toBeInstanceOf(ApplicationError)
          expect(tamperedErr instanceof ApplicationError ? tamperedErr.code : undefined).toBe('invalid_cursor')

          // Swap active Embedder to spaceB
          yield* db.update(embedders).set({ state: 'retired' }).where(eq(embedders.id, embId))
          const embB = `${fx.workspaceId}-emb-b`

          yield* db.insert(embedders).values({
            id: embB,
            workspaceId: fx.workspaceId,
            spaceKey: spaceB,
            model: 'sim-embed-b',
            revision: 'v1',
            dimensions: 3,
            state: 'active',
            createdBy: fx.ownerId,
            createdAt: fx.now,
            updatedAt: fx.now
          })

          const expiredErr = yield* Effect.flip(
            similar
              .find({
                workspaceId: fx.workspaceId,
                actor: asHumanActor(fx.ownerId),
                scope: 'workspace',
                to: { kind: 'task', id: seed.id },
                kinds: ['task'],
                limit: 1,
                cursor: oldCursor
              })
              .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))
          )

          expect(expiredErr).toBeInstanceOf(ApplicationError)
          expect(expiredErr instanceof ApplicationError ? expiredErr.code : undefined).toBe('cursor_expired')
        })
      )
  )

  it.effect(
    'AC #8: delegated agent gets its person results; autonomous Step actor sees only what its active lease grant allows',
    () =>
      run(
        Effect.gen(function* () {
          const fx = yield* makeFixture('ac8')
          const db = yield* KitmanDb
          const embId = requireDefined(fx.embedderId, 'embedderId')
          const teamCommands = yield* TeamCommands

          const otherPrivateTeam = yield* teamCommands.create({
            workspaceId: fx.workspaceId,
            name: 'Other Private ac8',
            key: randomTeamKey('Q'),
            creator: UserId.make(fx.ownerId),
            actor: { type: 'human', id: UserId.make(fx.ownerId) }
          })

          yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, otherPrivateTeam.id))

          const seed = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            creatorId: fx.ownerId,
            title: 'Access boundary seed'
          })

          const publicTask = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            creatorId: fx.ownerId,
            title: 'Access boundary public'
          })

          const leasedPrivateTask = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.privateTeamId,
            creatorId: fx.ownerId,
            title: 'Access boundary leased private'
          })

          const unleasedPrivateTask = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: otherPrivateTeam.id,
            creatorId: fx.ownerId,
            title: 'Access boundary unleased private'
          })

          for (const task of [seed, publicTask, leasedPrivateTask, unleasedPrivateTask]) {
            yield* insertVector({
              workspaceId: fx.workspaceId,
              ownerTeamId: task.teamId,
              embedderId: embId,
              taskId: task.id,
              vector: makeStubVector(0.05)
            })
          }

          const runner = yield* makeOnlineRunner({ workspaceId: fx.workspaceId, spaceKey: spaceA, label: 'ac8' })

          // Give the autonomous Runner an active Work Unit lease in `fx.privateTeamId` (and NOT `otherPrivateTeam.id`).
          const runId = `${fx.workspaceId}-run-1`

          yield* db.insert(runs).values({
            id: runId,
            workspaceId: fx.workspaceId,
            teamId: fx.privateTeamId,
            loopId: 'loop-ac8',
            resourceVersion: 1,
            status: 'running',
            claimable: false,
            triggerJson: {
              event: 'manual.requested',
              eventId: `${runId}-event`,
              occurredAt: fx.now.toISOString(),
              metadata: {}
            },
            stateJson: { stepStates: [], resultMetadata: {} },
            startedAt: fx.now,
            createdAt: fx.now,
            updatedAt: fx.now
          })

          yield* db.insert(workUnits).values({
            id: `${fx.workspaceId}-wu-1`,
            workspaceId: fx.workspaceId,
            teamId: fx.privateTeamId,
            runId,
            kind: 'orchestration',
            resourceClass: 'io',
            status: 'active',
            leaseOwnerId: runner.runnerId,
            leaseRunnerReplicaId: runner.replicaId,
            leaseId: `${fx.workspaceId}-lease-1`,
            fencingToken: 'fencing-ac8-1',
            capacitySlot: 'io',
            leaseExpiresAt: toDate(fx.now.getTime() + 60_000),
            lastHeartbeatAt: fx.now,
            payloadJson: {},
            createdAt: fx.now,
            updatedAt: fx.now
          })

          const { similar } = yield* buildSimilar()

          // Delegated agent acting for memberId gets EXACTLY memberId's results.
          const memberRes = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(fx.memberId),
              scope: 'workspace',
              to: { kind: 'task', id: seed.id },
              kinds: ['task']
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.memberId)))

          const delegatedRes = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asDelegatedActor('delegated-agent-1', fx.memberId),
              scope: 'workspace',
              to: { kind: 'task', id: seed.id },
              kinds: ['task']
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.memberId)))

          expect(delegatedRes.items.map(i => i.id)).toEqual(memberRes.items.map(i => i.id))
          expect(delegatedRes.items.map(i => i.id)).toContain(leasedPrivateTask.id)
          expect(delegatedRes.items.map(i => i.id)).not.toContain(unleasedPrivateTask.id)

          // Autonomous Step's Runner actor sees public + leasedPrivateTask, NEVER unleasedPrivateTask.
          const stepRes = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: { actorType: 'agent', actorId: runner.agentId },
              scope: 'workspace',
              to: { kind: 'task', id: seed.id },
              kinds: ['task']
            })
            .pipe(Effect.provideService(TeamReader, { person: undefined, runner: runner.runnerId }))

          expect(stepRes.items.map(i => i.id)).toContain(publicTask.id)
          expect(stepRes.items.map(i => i.id)).toContain(leasedPrivateTask.id)
          expect(stepRes.items.map(i => i.id)).not.toContain(unleasedPrivateTask.id)
        })
      )
  )

  it.effect(
    'handles multi-slice seeds, multi-slice candidate folding, no_embedder, no_vectors, and 20KB punctuation text',
    () =>
      run(
        Effect.gen(function* () {
          const fx = yield* makeFixture('extra')
          const embId = requireDefined(fx.embedderId, 'embedderId')
          const db = yield* KitmanDb
          const embeddingStore = yield* EmbeddingStore

          const seed = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            creatorId: fx.ownerId,
            title: 'Multi slice seed',
            description: 'O\'Brien\'s "quoted" `code` — punctuation & symbols!'
          })

          const candA = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            creatorId: fx.ownerId,
            title: 'Candidate alpha'
          })

          const candB = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            creatorId: fx.ownerId,
            title: 'Candidate beta'
          })

          // Seed has NO vectors yet -> no_vectors
          const { similar } = yield* buildSimilar()

          const noVecRes = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(fx.ownerId),
              scope: 'workspace',
              to: { kind: 'task', id: seed.id },
              kinds: ['task']
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

          expect(noVecRes.mode).toBe('lexical_only')

          if (noVecRes.mode === 'lexical_only') {
            expect(noVecRes.lexicalReason).toBe('no_vectors')
          }

          // Seed has 2 slice vectors: [1, 0, 0] and [0, 1, 0]
          yield* embeddingStore.replaceSlices(
            {
              workspaceId: fx.workspaceId,
              sourceType: 'task',
              sourceId: seed.id,
              parentType: 'task',
              parentId: seed.id,
              ownerTeamId: fx.publicTeamId
            },
            { embedderId: embId, dimensions: 3, slicerVersion: 'task-v1' },
            [
              { sliceKind: 'title', sliceId: 'title', contentHash: createId(), embedding: [1, 0, 0] },
              { sliceKind: 'description', sliceId: 'description:0', contentHash: createId(), embedding: [0, 1, 0] }
            ]
          )

          // candA has 2 slices near [1, 0, 0] (should fold to ONE entry at best rank 1)
          yield* embeddingStore.replaceSlices(
            {
              workspaceId: fx.workspaceId,
              sourceType: 'task',
              sourceId: candA.id,
              parentType: 'task',
              parentId: candA.id,
              ownerTeamId: fx.publicTeamId
            },
            { embedderId: embId, dimensions: 3, slicerVersion: 'task-v1' },
            [
              { sliceKind: 'title', sliceId: 'title', contentHash: createId(), embedding: [1, 0, 0] },
              { sliceKind: 'description', sliceId: 'description:0', contentHash: createId(), embedding: [0.99, 0.1, 0] }
            ]
          )

          // candB is right at [0, 1, 0] -> rank 1 for seed's second slice! Tie with candA broken by id ASC.
          yield* insertVector({
            workspaceId: fx.workspaceId,
            ownerTeamId: fx.publicTeamId,
            embedderId: embId,
            taskId: candB.id,
            vector: [0, 1, 0]
          })

          const multiRes = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(fx.ownerId),
              scope: 'workspace',
              to: { kind: 'task', id: seed.id },
              kinds: ['task']
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

          expect(multiRes.mode).toBe('hybrid')
          expect(multiRes.items.map(i => i.id)).toEqual([candA.id, candB.id].sort())
          // Seed is excluded
          expect(multiRes.items.map(i => i.id)).not.toContain(seed.id)

          // Retire embedder -> no_embedder
          yield* db.update(embedders).set({ state: 'retired' }).where(eq(embedders.id, embId))

          const noEmbRes = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(fx.ownerId),
              scope: 'workspace',
              to: { text: `alpha ${'lorem '.repeat(3000)}O'Brien \\quoted` },
              kinds: ['task']
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

          expect(noEmbRes.mode).toBe('lexical_only')

          if (noEmbRes.mode === 'lexical_only') {
            expect(noEmbRes.lexicalReason).toBe('no_embedder')
          }

          expect(noEmbRes.items.map(i => i.id)).toContain(candA.id)

          // Stop words only -> 0 results, no SQL error
          const stopRes = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(fx.ownerId),
              scope: 'workspace',
              to: { text: 'the and of to' },
              kinds: ['task']
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

          expect(stopRes.items).toEqual([])

          // Direct full-row select on `tasks` decodes the generated `tsvector` column cleanly.
          const [fullRow] = yield* db.select().from(tasks).where(eq(tasks.id, seed.id))

          expect(fullRow?.search).toContain("'seed'")
          expect(fullRow?.search).toContain("'multi'")
        })
      )
  )

  it.effect(
    'records impressions for person-facing call sites, deduplicates clicks, enforces actor ownership, and skips failed calls (KIT-894)',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const tasksRepo = yield* TaskRepository
          const embeddingStore = yield* EmbeddingStore
          const fx = yield* makeFixture('impressions', { withEmbedder: false, withPrivateTeam: false })
          const otherFx = yield* makeFixture('impressions-other', { withEmbedder: false, withPrivateTeam: false })

          const t1 = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            creatorId: fx.ownerId,
            title: 'Impression search alpha',
            description: 'unique token zephyr'
          })

          const t2 = yield* insertTask({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            creatorId: fx.ownerId,
            title: 'Impression search beta',
            description: 'unique token zephyr'
          })

          const similar = makeSimilarService({
            db,
            registry: makeSimilarKindRegistry([makeTaskSimilarHandler({ db, tasks: tasksRepo })]),
            embeddingStore,
            queryEmbedding: {
              embed: () => Effect.succeed({ ok: false as const, reason: 'no_embedder' as const })
            },
            cursorSecret
          })

          // Call without callSite records no impression
          const unrecorded = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(fx.ownerId),
              scope: 'workspace',
              to: { kind: 'task', id: t1.id },
              kinds: ['task']
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

          expect(unrecorded.impressionId).toBeUndefined()

          // Failed call records no impression
          const failedExit = yield* Effect.exit(
            similar
              .find({
                workspaceId: fx.workspaceId,
                actor: asHumanActor(fx.ownerId),
                scope: 'workspace',
                to: { text: '   ' },
                kinds: ['task'],
                callSite: 'search'
              })
              .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))
          )

          expect(Exit.isFailure(failedExit)).toBe(true)

          const afterFail = yield* db
            .select()
            .from(similarImpressions)
            .where(eq(similarImpressions.workspaceId, fx.workspaceId))

          expect(afterFail).toHaveLength(0)

          // Person-facing call records impression with unit, arm, mode, and ranked refs
          const recorded = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(fx.ownerId),
              scope: 'workspace',
              to: { kind: 'task', id: t1.id },
              kinds: ['task'],
              callSite: 'related',
              arm: 'treatment-a'
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

          expect(recorded.impressionId).toBeDefined()
          const impressionId = requireDefined(recorded.impressionId, 'impressionId')

          const [impRow] = yield* db.select().from(similarImpressions).where(eq(similarImpressions.id, impressionId))

          expect(impRow).toMatchObject({
            id: impressionId,
            workspaceId: fx.workspaceId,
            actorType: 'human',
            actorId: fx.ownerId,
            callSite: 'related',
            unitKind: 'task',
            unitId: t1.id,
            arm: 'treatment-a',
            mode: 'lexical_only',
            lexicalReason: 'no_embedder'
          })
          expect(impRow?.returnedRefsJson).toEqual([{ kind: 'task', id: t2.id, rank: 1 }])

          // First click succeeds with recorded: true
          const firstClick = yield* similar.recordClick({
            workspaceId: fx.workspaceId,
            actor: asHumanActor(fx.ownerId),
            impressionId,
            ref: { kind: 'task', id: t2.id },
            rank: 1
          })

          expect(firstClick.recorded).toBe(true)

          // Repeated click on same (impressionId, ref) is stored once with recorded: false
          const secondClick = yield* similar.recordClick({
            workspaceId: fx.workspaceId,
            actor: asHumanActor(fx.ownerId),
            impressionId,
            ref: { kind: 'task', id: t2.id },
            rank: 1
          })

          expect(secondClick.recorded).toBe(false)
          expect(secondClick.click.id).toBe(firstClick.click.id)

          const clickRows = yield* db.select().from(similarClicks).where(eq(similarClicks.impressionId, impressionId))

          expect(clickRows).toHaveLength(1)

          // Another actor in the same workspace is refused with forbidden (403)
          const wrongActorExit = yield* Effect.exit(
            similar.recordClick({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(fx.memberId),
              impressionId,
              ref: { kind: 'task', id: t2.id },
              rank: 1
            })
          )

          expect(Exit.isFailure(wrongActorExit)).toBe(true)

          if (Exit.isFailure(wrongActorExit)) {
            const err = Cause.findError(wrongActorExit.cause)

            expect(Result.isSuccess(err)).toBe(true)

            if (Result.isSuccess(err)) {
              expect(err.success).toBeInstanceOf(ApplicationError)
              expect(err.success instanceof ApplicationError ? err.success.code : undefined).toBe('forbidden')
            }
          }

          // Cross-workspace click is refused with not_found (404)
          const crossWsExit = yield* Effect.exit(
            similar.recordClick({
              workspaceId: otherFx.workspaceId,
              actor: asHumanActor(fx.ownerId),
              impressionId,
              ref: { kind: 'task', id: t2.id },
              rank: 1
            })
          )

          expect(Exit.isFailure(crossWsExit)).toBe(true)

          if (Exit.isFailure(crossWsExit)) {
            const err = Cause.findError(crossWsExit.cause)

            expect(Result.isSuccess(err)).toBe(true)

            if (Result.isSuccess(err)) expect(err.success).toBeInstanceOf(ApplicationNotFoundError)
          }

          // Empty result impression is still recorded (no-click denominator)
          const emptyRes = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(fx.ownerId),
              scope: 'workspace',
              to: { text: 'zzznomatchtokenzzz' },
              kinds: ['task'],
              callSite: 'search'
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

          expect(emptyRes.items).toEqual([])
          expect(emptyRes.impressionId).toBeDefined()
        })
      )
  )
})
