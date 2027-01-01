import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, embedderSpaceKey } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  EmbeddingSourceRegistryLive,
  KitmanDb,
  KitmanDbLive,
  ProgramRunStoreLive,
  secretKeyringFrom
} from '@kitman/application'
import {
  agentHosts,
  agents,
  contextEmbeddings,
  embedders,
  embeddingSources,
  organizations,
  runnerEmbedderReports,
  runnerReplicas,
  runners,
  users,
  workspaceEmbedderSelection
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { Notifications } from '@kitman/tasks/application'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { TaskEventAdmissionLive } from '@kitman/application'
import { newTestKey } from '../../../../packages/application/src/secret-keyring.fixture'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import type { ActorContext } from '../auth/actor-context'
import { Db, DbLive } from '../infra/db'
import { ContextPackService } from './context-pack.service'
import { LiveEventFanoutNoop } from './live-event-fanout.service'
import { LiveEventServiceLive } from './live-event.service'
import { RunService } from './run.service'
import { RunnerService, RunnerServiceLive } from './runner.service'
import { WorkspaceAccessService } from './workspace-access.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `api-ewu-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const workspaceId = `${prefix}-ws`

const embedderId = `${prefix}-emb`

const userId = `${prefix}-user`

const space3 = embedderSpaceKey({ model: 'api-fixture-3', revision: 'v1', dimensions: 3 })

const spaceUnreported = embedderSpaceKey({ model: 'api-unreported', revision: 'v1', dimensions: 3 })

const registryLayer = EmbeddingSourceRegistryLive([
  {
    kind: 'fixture',
    read: (_tx, sourceId) =>
      Effect.succeed({
        status: 'found' as const,
        effectiveTeamId: null,
        eligible: true,
        parent: { parentType: 'fixture_parent', parentId: `p-${sourceId}` },
        slices: [{ sliceKind: 'body', sliceId: 's0', contentHash: `h-${sourceId}`, text: `API_TEXT_${sourceId}` }]
      })
  }
])

const clientLayer = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const dbLayer = DbLive.pipe(Layer.provide(clientLayer))

const kitmanDbLayer = KitmanDbLive.pipe(Layer.provide(clientLayer))

const keyringLayer = secretKeyringFrom(Redacted.make(newTestKey))

const notificationsLayer = NotificationsPgLive.pipe(Layer.provide(clientLayer))

const admissionLayer = TaskEventAdmissionLive.pipe(Layer.provide(Layer.merge(kitmanDbLayer, notificationsLayer)))

const tasksLayer = TasksLive.pipe(Layer.provide(admissionLayer), Layer.provideMerge(clientLayer))

const programsLayer = ProgramRunStoreLive.pipe(
  Layer.provide(Layer.mergeAll(kitmanDbLayer, keyringLayer, tasksLayer, registryLayer))
)

// SAFETY: test double; embedding route tests check runner-credential access only.
const workspaceAccessLayer = Layer.succeed(WorkspaceAccessService, {} as never)

const liveEventsLayer = LiveEventServiceLive.pipe(
  Layer.provide(Layer.mergeAll(dbLayer, workspaceAccessLayer, LiveEventFanoutNoop))
)

// SAFETY: test doubles; embedding claim/complete tests invoke no RunService or ContextPackService methods.
const runnerServiceLayer = RunnerServiceLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      dbLayer,
      programsLayer,
      liveEventsLayer,
      workspaceAccessLayer,
      notificationsLayer,
      Layer.succeed(RunService, {} as never),
      Layer.succeed(ContextPackService, {} as never)
    )
  )
)

// SAFETY: test double; embedding claim/complete tests invoke no Notifications methods.
const notificationsStubLayer = Layer.succeed(Notifications, {} as never)

const runtime = ManagedRuntime.make(Layer.mergeAll(dbLayer, kitmanDbLayer, runnerServiceLayer, notificationsStubLayer))

const requireDefined = <Value>(value: Value | undefined, label: string): Value => {
  if (value === undefined) throw new Error(`Expected ${label} to be defined`)

  return value
}

contract('RunnerService embedding claim & completion on real Postgres', () => {
  const runnerNoSpaces = `${prefix}-r-none`
  const replicaNoSpaces = `${runnerNoSpaces}-rep`

  const actorNoSpaces: ActorContext = {
    actorType: 'agent',
    actorId: `${runnerNoSpaces}-agent`,
    agentId: `${runnerNoSpaces}-agent`,
    runnerId: runnerNoSpaces,
    workspaceId,
    activeWorkspaceId: workspaceId
  }

  const runnerAvail = `${prefix}-r-avail`
  const replicaAvail = `${runnerAvail}-rep`

  const actorAvail: ActorContext = {
    actorType: 'agent',
    actorId: `${runnerAvail}-agent`,
    agentId: `${runnerAvail}-agent`,
    runnerId: runnerAvail,
    workspaceId,
    activeWorkspaceId: workspaceId
  }

  const runnerUnavail = `${prefix}-r-unavail`
  const replicaUnavail = `${runnerUnavail}-rep`

  const actorUnavail: ActorContext = {
    actorType: 'agent',
    actorId: `${runnerUnavail}-agent`,
    agentId: `${runnerUnavail}-agent`,
    runnerId: runnerUnavail,
    workspaceId,
    activeWorkspaceId: workspaceId
  }

  const seedRunner = (
    runnerId: string,
    replicaId: string,
    agentId: string,
    reportStatus?: 'available' | 'unavailable',
    maxInputs = 16
  ) =>
    Effect.gen(function* () {
      const db = yield* Db
      const now = toDate(wallClockMillis())
      const hostId = `${runnerId}-host`

      yield* db.insert(agentHosts).values({
        id: hostId,
        name: hostId,
        status: 'active',
        createdAt: now,
        updatedAt: now
      })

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
        lastHeartbeatAt: now,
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

      if (reportStatus !== undefined) {
        yield* db.insert(runnerEmbedderReports).values({
          id: createId(),
          replicaId,
          workspaceId,
          spaceKey: space3,
          model: 'api-fixture-3',
          revision: 'v1',
          dimensions: 3,
          maxInputs,
          routeKind: 'runner_host',
          routeHost: '127.0.0.1',
          status: reportStatus,
          reportedAt: now
        })
      }
    })

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* Db
        const now = toDate(wallClockMillis())

        yield* db
          .insert(organizations)
          .values({ id: workspaceId, name: 'API EWU WS', slug: workspaceId, createdAt: now })
        yield* db.insert(users).values({ id: userId, name: 'User', email: `${userId}@example.test` })
        yield* db.insert(embedders).values({
          id: embedderId,
          workspaceId,
          spaceKey: space3,
          model: 'api-fixture-3',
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

        yield* seedRunner(runnerNoSpaces, replicaNoSpaces, actorNoSpaces.actorId)
        yield* seedRunner(runnerUnavail, replicaUnavail, actorUnavail.actorId, 'unavailable')
        yield* seedRunner(runnerAvail, replicaAvail, actorAvail.actorId, 'available')

        yield* db.insert(embeddingSources).values({
          workspaceId,
          embedderId,
          sourceType: 'fixture',
          sourceId: 'api-src-1',
          parentType: 'fixture_parent',
          parentId: 'p-api-src-1',
          ownerTeamId: null,
          status: 'pending',
          generation: 1n,
          enqueuedAt: now
        })
      })
    )
  )

  afterAll(() => runtime.dispose())

  it.effect(
    'never offers embedding units to Runners with no available reported space, and completes via available Runner',
    () =>
      Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const service = yield* RunnerService
            const db = yield* KitmanDb

            const claimEmbedding = requireDefined(service.claimEmbedding, 'service.claimEmbedding')
            const completeEmbedding = requireDefined(service.completeEmbedding, 'service.completeEmbedding')

            const fromNone = yield* claimEmbedding(actorNoSpaces, runnerNoSpaces, {
              runnerReplicaId: replicaNoSpaces,
              spaceKeys: [space3],
              maxInputs: 4
            })

            expect(fromNone.workUnit).toBeUndefined()

            const fromUnavail = yield* claimEmbedding(actorUnavail, runnerUnavail, {
              runnerReplicaId: replicaUnavail,
              spaceKeys: [space3],
              maxInputs: 4
            })

            expect(fromUnavail.workUnit).toBeUndefined()

            // Asking for a spaceKey the replica never reported returns empty.
            const fromUnreported = yield* claimEmbedding(actorAvail, runnerAvail, {
              runnerReplicaId: replicaAvail,
              spaceKeys: [spaceUnreported],
              maxInputs: 4
            })

            expect(fromUnreported.workUnit).toBeUndefined()

            // Mismatched runner credential is rejected.
            const authExit = yield* Effect.exit(
              claimEmbedding(actorNoSpaces, runnerAvail, {
                runnerReplicaId: replicaAvail,
                spaceKeys: [space3],
                maxInputs: 4
              })
            )

            expect(authExit._tag).toBe('Failure')

            const claimed = yield* claimEmbedding(actorAvail, runnerAvail, {
              runnerReplicaId: replicaAvail,
              spaceKeys: [space3],
              maxInputs: 4
            })

            const claimedUnit = requireDefined(claimed.workUnit, 'claimed.workUnit')

            expect(claimedUnit.purpose).toBe('index')
            expect(claimedUnit.sources?.[0]?.slices[0]?.text).toBe('API_TEXT_api-src-1')

            const completed = yield* completeEmbedding(actorAvail, runnerAvail, {
              unitId: claimedUnit.id,
              fencingToken: claimedUnit.fencingToken,
              results: [{ sourceType: 'fixture', sourceId: 'api-src-1', sliceId: 's0', vector: [1, 0, 0] }],
              refused: [],
              usage: { inputTokens: 5 }
            })

            expect(completed).toEqual({ settled: true, status: 'completed' })

            const stored = yield* db
              .select({ sourceId: contextEmbeddings.sourceId })
              .from(contextEmbeddings)
              .where(eq(contextEmbeddings.embedderId, embedderId))

            expect(stored.map(row => row.sourceId)).toEqual(['api-src-1'])
          })
        )
      )
  )

  it.effect('clamps claim maxInputs to the replica reported maxInputs', () =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const db = yield* Db
          const service = yield* RunnerService
          const claimEmbedding = requireDefined(service.claimEmbedding, 'service.claimEmbedding')
          const now = toDate(wallClockMillis())
          const clampedRunner = `${prefix}-r-clamped`
          const clampedReplica = `${clampedRunner}-rep`

          const clampedActor: ActorContext = {
            actorType: 'agent',
            actorId: `${clampedRunner}-agent`,
            agentId: `${clampedRunner}-agent`,
            runnerId: clampedRunner,
            workspaceId,
            activeWorkspaceId: workspaceId
          }

          yield* seedRunner(clampedRunner, clampedReplica, clampedActor.actorId, 'available', 1)

          yield* db.insert(embeddingSources).values([
            {
              workspaceId,
              embedderId,
              sourceType: 'fixture',
              sourceId: 'api-clamp-1',
              parentType: 'fixture_parent',
              parentId: 'p-api-clamp-1',
              ownerTeamId: null,
              status: 'pending',
              generation: 1n,
              enqueuedAt: now
            },
            {
              workspaceId,
              embedderId,
              sourceType: 'fixture',
              sourceId: 'api-clamp-2',
              parentType: 'fixture_parent',
              parentId: 'p-api-clamp-2',
              ownerTeamId: null,
              status: 'pending',
              generation: 1n,
              enqueuedAt: now
            }
          ])

          const claimed = yield* claimEmbedding(clampedActor, clampedRunner, {
            runnerReplicaId: clampedReplica,
            spaceKeys: [space3],
            maxInputs: 10
          })

          const unit = requireDefined(claimed.workUnit, 'claimed.workUnit')

          expect(unit.sources).toHaveLength(1)
        })
      )
    )
  )
})
