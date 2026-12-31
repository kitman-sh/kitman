import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  createId,
  DefaultRunnerHeartbeatStaleAfterSeconds,
  embedderSpaceKey,
  type RunnerCapabilities,
  type RunnerEmbedderReport
} from '@kitman/core'
import { currentDate, toDate, wallClockMillis } from '@kitman/core/time'
import {
  agents,
  members,
  organizations,
  runnerEmbedderReports,
  runnerReplicas,
  runners,
  users,
  workspaceEmbedderSpaces
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError } from '../http-error'
import { Db, DbLive } from '../infra/db'
import { Notifications } from '@kitman/tasks/application'
import { ContextPackService } from './context-pack.service'
import { LiveEventFanoutNoop } from './live-event-fanout.service'
import { LiveEventServiceLive } from './live-event.service'
import { RunService } from './run.service'
import { RunnerService, RunnerServiceLive } from './runner.service'
import { WorkspaceAccessService } from './workspace-access.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `re-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const workspaceA = `${prefix}-ws-a`

const workspaceB = `${prefix}-ws-b`

const ownerUser = `${prefix}-owner`

const memberUser = `${prefix}-member`

const outsiderUser = `${prefix}-outsider`

const humanOwner: ActorContext = {
  actorType: 'human',
  actorId: ownerUser,
  userId: ownerUser
}

const humanMember: ActorContext = {
  actorType: 'human',
  actorId: memberUser,
  userId: memberUser
}

const humanOutsider: ActorContext = {
  actorType: 'human',
  actorId: outsiderUser,
  userId: outsiderUser
}

// SAFETY: test double; embedder tests trigger no notification delivery.
const silentNotifications: typeof Notifications.Service = {
  notify: () => Effect.void,
  send: () => Effect.void
} as never

const dbLayer = DbLive.pipe(
  Layer.provide(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') }))
)

const emptyTeamIds: readonly string[] = []

const accessRoleFor = (userId: string, workspaceId: string): 'owner' | 'member' | undefined => {
  if (userId === ownerUser && (workspaceId === workspaceA || workspaceId === workspaceB)) return 'owner'

  if (userId === memberUser && workspaceId === workspaceA) return 'member'

  if (userId === outsiderUser && workspaceId === workspaceB) return 'owner'

  return undefined
}

const accessSnapshotFor = (
  actor: ActorContext,
  workspaceId: string
): Effect.Effect<
  {
    readonly userId: string
    readonly workspaceId: string
    readonly workspaceRole: 'owner' | 'member'
    readonly membershipRole: 'owner' | 'member'
    readonly accessibleTeamIds: readonly string[]
  },
  ForbiddenError
> => {
  const userId = actor.actorType === 'human' ? actor.userId : undefined
  const role = userId === undefined ? undefined : accessRoleFor(userId, workspaceId)

  if (userId === undefined || role === undefined)
    return Effect.fail(new ForbiddenError('Workspace membership required'))

  return Effect.succeed({
    userId,
    workspaceId,
    workspaceRole: role,
    membershipRole: role,
    accessibleTeamIds: emptyTeamIds
  })
}

// SAFETY: test double; embedder tests enforce per-user Workspace membership/roles across workspaceA and workspaceB.
const workspaceAccessLayer = Layer.succeed(WorkspaceAccessService, {
  requireWorkspaceMember: accessSnapshotFor,
  requireWorkspaceOperatorAccess: accessSnapshotFor,
  requireWorkspaceAdmin: (actor: ActorContext, workspaceId: string) =>
    accessSnapshotFor(actor, workspaceId).pipe(
      Effect.filterOrFail(
        snapshot => snapshot.workspaceRole === 'owner',
        () => new ForbiddenError('Workspace admin required')
      )
    )
} as never)

const liveEventsLayer = LiveEventServiceLive.pipe(
  Layer.provide(Layer.mergeAll(dbLayer, workspaceAccessLayer, LiveEventFanoutNoop))
)

// SAFETY: test doubles; embedder tests invoke no RunService or ContextPackService methods.
const stubRunService = {} as never

// SAFETY: test doubles; embedder tests invoke no RunService or ContextPackService methods.
const stubContextPackService = {} as never

const runnerServiceLayer = RunnerServiceLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      dbLayer,
      liveEventsLayer,
      workspaceAccessLayer,
      Layer.succeed(Notifications, silentNotifications),
      Layer.succeed(RunService, stubRunService),
      Layer.succeed(ContextPackService, stubContextPackService)
    )
  )
)

const runtime = ManagedRuntime.make(Layer.mergeAll(dbLayer, runnerServiceLayer))

const run = <A, E>(effect: Effect.Effect<A, E, Db | RunnerService>) => runtime.runPromise(effect)

const baseCapabilities = (embedders?: readonly RunnerEmbedderReport[]): RunnerCapabilities => ({
  harnesses: ['claude'],
  configWriters: [],
  sandboxBackends: [],
  deliveryTools: [],
  bun: { available: true },
  secretProviderTypes: [],
  ...(embedders === undefined ? undefined : { embedders })
})

const embedder = (
  model: string,
  revision: string,
  dimensions: number,
  overrides: Partial<RunnerEmbedderReport> = {}
): RunnerEmbedderReport => ({
  spaceKey: embedderSpaceKey({ model, revision, dimensions }),
  model,
  revision,
  dimensions,
  maxInputs: 128,
  route: { kind: 'runner_host', host: '127.0.0.1' },
  status: 'available',
  ...overrides
})

const runnerActor = (runnerId: string, agentIdentityId: string, workspaceId: string): ActorContext => ({
  actorType: 'agent',
  actorId: agentIdentityId,
  agentId: agentIdentityId,
  runnerId,
  workspaceId,
  activeWorkspaceId: workspaceId
})

contract('runner embedder reports and workspace catalogue (real Postgres)', () => {
  beforeAll(() =>
    run(
      Effect.gen(function* () {
        const db = yield* Db
        const now = yield* currentDate

        yield* db.insert(users).values([
          {
            id: ownerUser,
            name: ownerUser,
            email: `${ownerUser}@example.test`,
            createdAt: now,
            updatedAt: now
          },
          {
            id: memberUser,
            name: memberUser,
            email: `${memberUser}@example.test`,
            createdAt: now,
            updatedAt: now
          },
          {
            id: outsiderUser,
            name: outsiderUser,
            email: `${outsiderUser}@example.test`,
            createdAt: now,
            updatedAt: now
          }
        ])
        yield* db.insert(organizations).values([
          { id: workspaceA, name: workspaceA, slug: workspaceA, createdAt: now },
          { id: workspaceB, name: workspaceB, slug: workspaceB, createdAt: now }
        ])
        yield* db.insert(members).values([
          { id: `${prefix}-m-a`, organizationId: workspaceA, userId: ownerUser, role: 'owner', createdAt: now },
          { id: `${prefix}-m-b`, organizationId: workspaceB, userId: ownerUser, role: 'owner', createdAt: now },
          {
            id: `${prefix}-m-a-member`,
            organizationId: workspaceA,
            userId: memberUser,
            role: 'member',
            createdAt: now
          },
          {
            id: `${prefix}-m-b-outsider`,
            organizationId: workspaceB,
            userId: outsiderUser,
            role: 'owner',
            createdAt: now
          }
        ])
      })
    )
  )

  afterAll(() =>
    run(
      Effect.gen(function* () {
        const db = yield* Db
        yield* db.delete(runners).where(eq(runners.workspaceId, workspaceA))
        yield* db.delete(runners).where(eq(runners.workspaceId, workspaceB))
        yield* db.delete(organizations).where(eq(organizations.id, workspaceA))
        yield* db.delete(organizations).where(eq(organizations.id, workspaceB))
        yield* db.delete(users).where(eq(users.id, ownerUser))
        yield* db.delete(users).where(eq(users.id, memberUser))
        yield* db.delete(users).where(eq(users.id, outsiderUser))
      })
    ).then(() => runtime.dispose())
  )

  it('replaces a replica’s rows on heartbeat, marks stale replicas offline, shares space keys across Runners, keeps catalogue while offline, and drops it when the last attached Runner is removed', () =>
    run(
      Effect.gen(function* () {
        const db = yield* Db
        const service = yield* RunnerService

        // AC 4: registration without embedders succeeds and stores no report.
        const r1 = yield* service.register(humanOwner, workspaceA, {
          name: `${prefix}-r1`,
          ownership: { kind: 'personal', ownerUserId: ownerUser, teamAccess: 'all' },
          capabilities: baseCapabilities()
        })

        const r1Actor = runnerActor(r1.runner.id, r1.runner.agentIdentityId, workspaceA)
        yield* db.update(agents).set({ status: 'active' }).where(eq(agents.id, r1.runner.agentIdentityId))

        const rep1 = yield* service.registerReplica(r1Actor, r1.runner.id, { name: 'replica-1' })

        expect(
          yield* db.select().from(runnerEmbedderReports).where(eq(runnerEmbedderReports.replicaId, rep1.id))
        ).toEqual([])

        // AC 3: two embedders, one shared space with Runner 2, one with a different revision.
        const sharedSpace = embedder('nomic-embed-text', 'sha256:v1', 768)
        const droppedSpace = embedder('nomic-embed-text', 'sha256:v2', 768)
        expect(sharedSpace.spaceKey).not.toBe(droppedSpace.spaceKey)

        // AC 1/5: too-wide (>4000) embedder is reported as unavailable and not catalogued.
        const tooWide = embedder('huge-model', 'v1', 4096, {
          status: 'unavailable',
          reason: 'Dimensions 4096 exceed the HNSW halfvec limit of 4000'
        })

        yield* service.heartbeat(r1Actor, r1.runner.id, {
          runnerReplicaId: rep1.id,
          capabilities: baseCapabilities([sharedSpace, droppedSpace, tooWide])
        })
        yield* service.heartbeatReplica(r1Actor, r1.runner.id, rep1.id, { healthStatus: 'healthy' })

        // AC 2: heartbeat dropping `droppedSpace` removes its report row for rep1.
        yield* service.heartbeat(r1Actor, r1.runner.id, {
          runnerReplicaId: rep1.id,
          capabilities: baseCapabilities([sharedSpace])
        })

        const { listEmbedders, attachWorkspace, remove } = service

        expect(listEmbedders).toBeDefined()
        expect(attachWorkspace).toBeDefined()
        expect(remove).toBeDefined()

        if (listEmbedders === undefined || attachWorkspace === undefined || remove === undefined) return

        const statusFresh = yield* listEmbedders(humanOwner, r1.runner.id)
        expect(statusFresh.replicas).toHaveLength(1)
        expect(statusFresh.replicas[0]?.online).toBe(true)
        expect(statusFresh.replicas[0]?.embedders.map(e => e.spaceKey)).toEqual([sharedSpace.spaceKey])

        // Too-wide space must never appear in workspace catalogue.
        const catalogueBeforeDetach = yield* db
          .select()
          .from(workspaceEmbedderSpaces)
          .where(eq(workspaceEmbedderSpaces.workspaceId, workspaceA))

        expect(catalogueBeforeDetach.map(row => row.spaceKey)).not.toContain(tooWide.spaceKey)
        expect(catalogueBeforeDetach.map(row => row.spaceKey)).toContain(sharedSpace.spaceKey)

        // Attach r1 to workspaceB: catalogue on workspaceB picks up r1's currently reported space.
        yield* attachWorkspace(humanOwner, r1.runner.id, { workspaceId: workspaceB })

        const wsBCatalogue = yield* db
          .select()
          .from(workspaceEmbedderSpaces)
          .where(eq(workspaceEmbedderSpaces.workspaceId, workspaceB))

        expect(wsBCatalogue.map(row => row.spaceKey)).toEqual([sharedSpace.spaceKey])

        // AC 2 + AC 6: replica goes past heartbeat staleness -> not listed as online, catalogue stays!
        const now = yield* currentDate
        const staleAt = toDate(now.getTime() - (DefaultRunnerHeartbeatStaleAfterSeconds + 30) * 1000)
        yield* db.update(runnerReplicas).set({ lastHeartbeatAt: staleAt }).where(eq(runnerReplicas.id, rep1.id))

        const statusStale = yield* listEmbedders(humanOwner, r1.runner.id)
        expect(statusStale.replicas[0]?.online).toBe(false)
        expect(statusStale.replicas[0]?.embedders).toHaveLength(1)

        expect(
          (yield* db
            .select()
            .from(workspaceEmbedderSpaces)
            .where(eq(workspaceEmbedderSpaces.workspaceId, workspaceB))).map(row => row.spaceKey)
        ).toEqual([sharedSpace.spaceKey])

        // Second Runner in workspaceB reports the exact same (model, revision, dimensions) -> same spaceKey.
        const r2 = yield* service.register(humanOwner, workspaceB, {
          name: `${prefix}-r2`,
          ownership: { kind: 'workspace', teamAccess: 'all' },
          capabilities: baseCapabilities()
        })

        const r2Actor = runnerActor(r2.runner.id, r2.runner.agentIdentityId, workspaceB)
        const rep2 = yield* service.registerReplica(r2Actor, r2.runner.id, { name: 'replica-2' })

        const sharedFromR2 = embedder('nomic-embed-text', 'sha256:v1', 768, {
          route: { kind: 'network', host: 'embed.internal' }
        })

        expect(sharedFromR2.spaceKey).toBe(sharedSpace.spaceKey)

        yield* service.heartbeat(r2Actor, r2.runner.id, {
          runnerReplicaId: rep2.id,
          capabilities: baseCapabilities([sharedFromR2])
        })

        // Removing r1 drops workspaceA's catalogue entry (no runner left reporting it there),
        // while workspaceB keeps sharedSpace because r2 still reports it.
        yield* remove(humanOwner, r1.runner.id)

        expect(
          yield* db.select().from(runnerEmbedderReports).where(eq(runnerEmbedderReports.replicaId, rep1.id))
        ).toEqual([])

        expect(
          yield* db.select().from(workspaceEmbedderSpaces).where(eq(workspaceEmbedderSpaces.workspaceId, workspaceA))
        ).toEqual([])

        expect(
          (yield* db
            .select()
            .from(workspaceEmbedderSpaces)
            .where(eq(workspaceEmbedderSpaces.workspaceId, workspaceB))).map(row => row.spaceKey)
        ).toEqual([sharedSpace.spaceKey])

        // Removing the last attached Runner (r2) drops sharedSpace from workspaceB's catalogue.
        yield* remove(humanOwner, r2.runner.id)

        expect(
          yield* db.select().from(workspaceEmbedderSpaces).where(eq(workspaceEmbedderSpaces.workspaceId, workspaceB))
        ).toEqual([])

        // Confirm runners table cleanup.
        expect(yield* db.select().from(runners).where(eq(runners.id, r2.runner.id))).toEqual([])
      })
    ))

  it('clears reports on empty embedders heartbeat, reconciles on detachWorkspace and rescope, and rejects unauthorized embedder reads', () =>
    run(
      Effect.gen(function* () {
        const db = yield* Db
        const service = yield* RunnerService
        const { listEmbedders, attachWorkspace, detachWorkspace, rescope, remove } = service

        expect(listEmbedders).toBeDefined()
        expect(attachWorkspace).toBeDefined()
        expect(detachWorkspace).toBeDefined()
        expect(rescope).toBeDefined()
        expect(remove).toBeDefined()

        if (
          listEmbedders === undefined ||
          attachWorkspace === undefined ||
          detachWorkspace === undefined ||
          rescope === undefined ||
          remove === undefined
        )
          return

        const r3 = yield* service.register(humanOwner, workspaceA, {
          name: `${prefix}-r3`,
          ownership: { kind: 'personal', ownerUserId: ownerUser, teamAccess: 'all' },
          capabilities: baseCapabilities()
        })

        const r3Actor = runnerActor(r3.runner.id, r3.runner.agentIdentityId, workspaceA)
        yield* db.update(agents).set({ status: 'active' }).where(eq(agents.id, r3.runner.agentIdentityId))

        const rep3 = yield* service.registerReplica(r3Actor, r3.runner.id, { name: 'replica-3' })
        const space = embedder('bge-small-en', 'v1', 384)

        yield* service.heartbeat(r3Actor, r3.runner.id, {
          runnerReplicaId: rep3.id,
          capabilities: baseCapabilities([space])
        })

        // Auth checks: non-owner member in workspaceA, cross-workspace owner in workspaceB, and cross-workspace runner.
        const memberError = yield* Effect.flip(listEmbedders(humanMember, r3.runner.id))
        expect(memberError).toBeInstanceOf(ForbiddenError)

        const outsiderError = yield* Effect.flip(listEmbedders(humanOutsider, r3.runner.id))
        expect(outsiderError).toBeInstanceOf(ForbiddenError)

        const otherRunnerActor = runnerActor(`${prefix}-other-runner`, `${prefix}-other-agent`, workspaceB)
        const otherRunnerError = yield* Effect.flip(listEmbedders(otherRunnerActor, r3.runner.id))
        expect(otherRunnerError).toBeInstanceOf(ForbiddenError)

        // Attach r3 to workspaceB -> workspaceB catalogue includes space.
        yield* attachWorkspace(humanOwner, r3.runner.id, { workspaceId: workspaceB })
        expect(
          (yield* db
            .select()
            .from(workspaceEmbedderSpaces)
            .where(eq(workspaceEmbedderSpaces.workspaceId, workspaceB))).map(row => row.spaceKey)
        ).toEqual([space.spaceKey])

        // detachWorkspace drops space when the last attached Runner reporting it is detached.
        yield* detachWorkspace(humanOwner, r3.runner.id, workspaceB)
        expect(
          yield* db.select().from(workspaceEmbedderSpaces).where(eq(workspaceEmbedderSpaces.workspaceId, workspaceB))
        ).toEqual([])
        expect(
          (yield* db
            .select()
            .from(workspaceEmbedderSpaces)
            .where(eq(workspaceEmbedderSpaces.workspaceId, workspaceA))).map(row => row.spaceKey)
        ).toEqual([space.spaceKey])

        // Re-attach, then rescope personal -> workspace (!keepsAttachments): drops space from detached workspaceB.
        yield* attachWorkspace(humanOwner, r3.runner.id, { workspaceId: workspaceB })
        expect(
          (yield* db
            .select()
            .from(workspaceEmbedderSpaces)
            .where(eq(workspaceEmbedderSpaces.workspaceId, workspaceB))).map(row => row.spaceKey)
        ).toEqual([space.spaceKey])

        yield* rescope(humanOwner, r3.runner.id, {
          ownership: { kind: 'workspace', teamAccess: 'all' }
        })
        expect(
          yield* db.select().from(workspaceEmbedderSpaces).where(eq(workspaceEmbedderSpaces.workspaceId, workspaceB))
        ).toEqual([])
        expect(
          (yield* db
            .select()
            .from(workspaceEmbedderSpaces)
            .where(eq(workspaceEmbedderSpaces.workspaceId, workspaceA))).map(row => row.spaceKey)
        ).toEqual([space.spaceKey])

        // Heartbeat with embedders: [] clears the replica's runner_embedder_reports rows.
        yield* service.heartbeat(r3Actor, r3.runner.id, {
          runnerReplicaId: rep3.id,
          capabilities: baseCapabilities([])
        })
        expect(
          yield* db.select().from(runnerEmbedderReports).where(eq(runnerEmbedderReports.replicaId, rep3.id))
        ).toEqual([])

        yield* remove(humanOwner, r3.runner.id)
        expect(
          yield* db.select().from(workspaceEmbedderSpaces).where(eq(workspaceEmbedderSpaces.workspaceId, workspaceA))
        ).toEqual([])
      })
    ))
})
