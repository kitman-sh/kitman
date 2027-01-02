import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, embedderSpaceKey, type Memory, type ProposalApprovalPolicy } from '@kitman/core'
import { currentDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  contextEmbeddings,
  embedders,
  embeddingSources,
  members,
  missions,
  organizations,
  runnerReplicas,
  runners,
  users,
  workspaceEmbedderSelection
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { Notifications } from '@kitman/tasks/application'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import {
  claimEmbeddingIn,
  completeEmbeddingIn,
  decisionEmbeddingSource,
  KitmanDb,
  KitmanDbLive,
  makeEmbeddingSourceRegistry,
  memoryEmbeddingSource,
  TaskEventAdmissionLive
} from '@kitman/application'
import type { ActorContext } from '../auth/actor-context'
import { BetterAuthLive } from '../auth/auth'
import { AppConfig } from '../infra/config'
import { Db, DbLive } from '../infra/db'
import { silentNotifications } from '../notifications.test-support'
import { AuditServiceLive } from './audit.service'
import { DecisionService, DecisionServiceLive } from './decision.service'
import { LiveEventFanoutNoop } from './live-event-fanout.service'
import { LiveEventServiceLive } from './live-event.service'
import { MemoryService, MemoryServiceLive } from './memory.service'
import { ProposalService, ProposalServiceLive } from './proposal.service'
import { WorkspaceAccessServiceLive } from './workspace-access.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `api-mde-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const workspaceId = `${prefix}-ws`

const embedderId = `${prefix}-emb`

const runnerId = `${prefix}-runner`

const replicaId = `${prefix}-replica`

const space3 = embedderSpaceKey({ model: 'api-md-3', revision: 'v1', dimensions: 3 })

const admin: ActorContext = {
  actorType: 'human',
  actorId: `${prefix}-admin`,
  userId: `${prefix}-admin`,
  credentialType: 'human_session'
}

const member: ActorContext = {
  actorType: 'human',
  actorId: `${prefix}-member`,
  userId: `${prefix}-member`,
  credentialType: 'human_session'
}

const missionId = `${prefix}-mission`

const registry = makeEmbeddingSourceRegistry([memoryEmbeddingSource, decisionEmbeddingSource])

const clientLayer = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const dbLayer = DbLive.pipe(Layer.provide(clientLayer))

const kitmanDbLayer = KitmanDbLive.pipe(Layer.provide(clientLayer))

const configLayer = Layer.succeed(
  AppConfig,
  AppConfig.of({
    postgresUrl: Redacted.make(testPostgresUrl ?? 'postgres://unused'),
    betterAuthSecret: Redacted.make(testBetterAuthSecret),
    betterAuthUrl: 'http://localhost:3000',
    cliOauthClientId: 'kitman-cli',
    corsOrigins: [],
    port: 3000
  })
)

const accessLayer = WorkspaceAccessServiceLive.pipe(
  Layer.provide(Layer.mergeAll(dbLayer, BetterAuthLive.pipe(Layer.provide(configLayer))))
)

const auditLayer = AuditServiceLive.pipe(Layer.provide(dbLayer))

const liveEventsLayer = LiveEventServiceLive.pipe(
  Layer.provide(Layer.mergeAll(dbLayer, accessLayer, LiveEventFanoutNoop))
)

const notificationsLayer = Layer.succeed(Notifications, Notifications.of(silentNotifications))

const notificationsPgLayer = NotificationsPgLive.pipe(Layer.provide(clientLayer))

const admissionLayer = TaskEventAdmissionLive.pipe(Layer.provide(Layer.merge(kitmanDbLayer, notificationsPgLayer)))

const tasksLayer = TasksLive.pipe(Layer.provide(admissionLayer), Layer.provideMerge(clientLayer))

const memoryServiceLayer = MemoryServiceLive.pipe(
  Layer.provide(Layer.mergeAll(dbLayer, auditLayer, accessLayer, liveEventsLayer, notificationsLayer))
)

const proposalServiceLayer = ProposalServiceLive.pipe(
  Layer.provide(Layer.mergeAll(dbLayer, accessLayer, notificationsLayer, tasksLayer))
)

const decisionServiceLayer = DecisionServiceLive.pipe(
  Layer.provide(Layer.mergeAll(dbLayer, proposalServiceLayer, accessLayer))
)

const runtime = ManagedRuntime.make(
  Layer.mergeAll(dbLayer, kitmanDbLayer, memoryServiceLayer, proposalServiceLayer, decisionServiceLayer)
)

const approvalPolicy: ProposalApprovalPolicy = {
  mode: 'require_workspace_owner_or_admin',
  autonomousAgentApprovalAllowed: false,
  deniedViolationCodes: ['autonomous_self_approval']
}

const asMemory = (value: Memory | { readonly status: 'already_proposed' }): Memory => {
  if ('id' in value) return value
  throw new Error('Expected created Memory')
}

contract('MemoryService and DecisionService embedding hooks on real Postgres', () => {
  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* Db
        const now = yield* currentDate

        yield* db.insert(organizations).values({ id: workspaceId, name: 'API MDE', slug: workspaceId, createdAt: now })
        yield* db.insert(users).values([
          { id: admin.actorId, name: 'Admin', email: `${admin.actorId}@example.test`, createdAt: now, updatedAt: now },
          {
            id: member.actorId,
            name: 'Member',
            email: `${member.actorId}@example.test`,
            createdAt: now,
            updatedAt: now
          }
        ])
        yield* db.insert(members).values([
          {
            id: `${prefix}-m-admin`,
            organizationId: workspaceId,
            userId: admin.actorId,
            role: 'owner',
            createdAt: now
          },
          {
            id: `${prefix}-m-member`,
            organizationId: workspaceId,
            userId: member.actorId,
            role: 'member',
            createdAt: now
          }
        ])
        yield* db.insert(missions).values({
          id: missionId,
          workspaceId,
          name: 'Embeddable Mission',
          status: 'active',
          visibility: 'workspace'
        })
        yield* db.insert(embedders).values({
          id: embedderId,
          workspaceId,
          spaceKey: space3,
          model: 'api-md-3',
          revision: 'v1',
          dimensions: 3,
          state: 'active',
          createdBy: admin.actorId,
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(workspaceEmbedderSelection).values({
          workspaceId,
          embedderId,
          savedBy: admin.actorId,
          savedAt: now
        })

        const hostId = `${runnerId}-host`
        const agentId = `${runnerId}-agent`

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
      })
    )
  )

  afterAll(() => runtime.dispose())

  const claimAndCompleteAll = Effect.gen(function* () {
    const db = yield* KitmanDb
    const now = yield* currentDate

    const claimed = yield* db.transaction(tx =>
      claimEmbeddingIn(
        tx,
        {
          workspaceId,
          runnerId,
          runnerReplicaId: replicaId,
          teamIds: [],
          wholeWorkspace: true,
          spaceKeys: [space3],
          maxInputs: 32,
          now
        },
        registry
      )
    )

    if (claimed.workUnit === undefined || claimed.workUnit.purpose !== 'index') return claimed.workUnit

    const unit = claimed.workUnit

    yield* db.transaction(tx =>
      completeEmbeddingIn(
        tx,
        {
          unitId: unit.id,
          fencingToken: unit.fencingToken,
          runnerId,
          results: (unit.sources ?? []).flatMap(source =>
            source.slices.map(slice => ({
              sourceType: source.sourceType,
              sourceId: source.sourceId,
              sliceId: slice.sliceId,
              vector: [1, 0, 0]
            }))
          ),
          refused: [],
          usage: { inputTokens: 12 },
          now
        },
        registry
      )
    )

    return unit
  })

  it.live('enqueues Memory on accept and edit, embeds on claim, and deletes vectors on deprecate/reject', () =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const memoryService = yield* MemoryService
          const db = yield* KitmanDb

          // Proposed Memory (by non-reviewer member) is NOT queued.
          const proposed = asMemory(
            yield* memoryService.propose(member, workspaceId, {
              missionId,
              content: 'Initial mission insight'
            })
          )

          expect(
            yield* db
              .select()
              .from(embeddingSources)
              .where(and(eq(embeddingSources.sourceType, 'memory'), eq(embeddingSources.sourceId, proposed.id)))
          ).toEqual([])

          // Approve queues it; claim embeds it.
          yield* memoryService.approve(admin, proposed.id)

          const [queuedAfterApprove] = yield* db
            .select()
            .from(embeddingSources)
            .where(and(eq(embeddingSources.sourceType, 'memory'), eq(embeddingSources.sourceId, proposed.id)))

          expect(queuedAfterApprove?.status).toBe('pending')

          const unit = yield* claimAndCompleteAll

          expect(unit?.sources?.map(source => source.sourceId)).toContain(proposed.id)

          const [activeAfterEmbed] = yield* db
            .select()
            .from(embeddingSources)
            .where(and(eq(embeddingSources.sourceType, 'memory'), eq(embeddingSources.sourceId, proposed.id)))

          expect(activeAfterEmbed?.status).toBe('active')

          // Editing accepted Mission Memory marks it stale so claim re-embeds it.
          yield* memoryService.edit(admin, proposed.id, { content: 'Updated mission insight' })

          const [staleAfterEdit] = yield* db
            .select()
            .from(embeddingSources)
            .where(and(eq(embeddingSources.sourceType, 'memory'), eq(embeddingSources.sourceId, proposed.id)))

          expect(staleAfterEdit?.status).toBe('stale')

          const reembedUnit = yield* claimAndCompleteAll

          expect(reembedUnit?.sources?.map(source => source.sourceId)).toContain(proposed.id)

          // Deprecating removes both embedding_sources and context_embeddings rows.
          yield* memoryService.deprecate(admin, proposed.id)

          expect(
            yield* db
              .select()
              .from(embeddingSources)
              .where(and(eq(embeddingSources.sourceType, 'memory'), eq(embeddingSources.sourceId, proposed.id)))
          ).toEqual([])
          expect(
            yield* db
              .select()
              .from(contextEmbeddings)
              .where(and(eq(contextEmbeddings.sourceType, 'memory'), eq(contextEmbeddings.sourceId, proposed.id)))
          ).toEqual([])

          // Rejecting a proposed Memory also leaves no rows.
          const toReject = asMemory(
            yield* memoryService.propose(member, workspaceId, {
              scopeType: 'workspace',
              scopeId: workspaceId,
              content: 'Reject me'
            })
          )

          yield* memoryService.reject(admin, toReject.id)

          expect(
            yield* db
              .select()
              .from(embeddingSources)
              .where(and(eq(embeddingSources.sourceType, 'memory'), eq(embeddingSources.sourceId, toReject.id)))
          ).toEqual([])
        })
      )
    )
  )

  it.live('enqueues Decision on create and re-embeds on state change (deprecate and supersede)', () =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const decisionService = yield* DecisionService
          const proposals = yield* ProposalService
          const db = yield* KitmanDb

          const createProposal = yield* decisionService.proposeCreate(admin, {
            workspaceId,
            scopeType: 'workspace',
            scopeId: workspaceId,
            decision: {
              title: 'Use halfvec',
              decision: 'Store vectors as halfvec.',
              rationale: 'Lower index footprint.',
              alternatives: ['Use float4 vector'],
              consequences: ['2 bytes per dimension']
            },
            approvalPolicy
          })

          yield* proposals.approve(admin, createProposal.id)
          const created = yield* decisionService.applyProposal(admin, createProposal.id)

          const firstUnit = yield* claimAndCompleteAll

          expect(firstUnit?.sources?.map(source => source.sourceId)).toContain(created.id)

          const [afterCreate] = yield* db
            .select()
            .from(embeddingSources)
            .where(and(eq(embeddingSources.sourceType, 'decision'), eq(embeddingSources.sourceId, created.id)))

          expect(afterCreate?.status).toBe('active')
          const activeHash = afterCreate?.contentHash

          // Deprecating marks Decision stale with a new contentHash so claim actually re-embeds it.
          const deprecateProposal = yield* decisionService.proposeDeprecate(admin, {
            workspaceId,
            decisionId: created.id,
            expectedStatus: 'active',
            approvalPolicy
          })

          yield* proposals.approve(admin, deprecateProposal.id)
          yield* decisionService.applyProposal(admin, deprecateProposal.id)

          const [staleAfterDeprecate] = yield* db
            .select()
            .from(embeddingSources)
            .where(and(eq(embeddingSources.sourceType, 'decision'), eq(embeddingSources.sourceId, created.id)))

          expect(staleAfterDeprecate?.status).toBe('stale')

          const secondUnit = yield* claimAndCompleteAll

          expect(secondUnit?.sources?.map(source => source.sourceId)).toContain(created.id)

          const [afterDeprecate] = yield* db
            .select()
            .from(embeddingSources)
            .where(and(eq(embeddingSources.sourceType, 'decision'), eq(embeddingSources.sourceId, created.id)))

          expect(afterDeprecate?.status).toBe('active')
          expect(afterDeprecate?.contentHash).not.toBe(activeHash)

          // Supersede re-queues both the old Decision and the new Decision.
          const supersedeProposal = yield* decisionService.proposeSupersede(admin, {
            workspaceId,
            decisionId: created.id,
            expectedStatus: 'deprecated',
            decision: {
              title: 'Use halfvec v2',
              decision: 'Store vectors with iterative scan.',
              rationale: 'Preserves filtered recall.',
              alternatives: [],
              consequences: []
            },
            approvalPolicy
          })

          yield* proposals.approve(admin, supersedeProposal.id)
          const replacement = yield* decisionService.applyProposal(admin, supersedeProposal.id)

          const [oldRow] = yield* db
            .select()
            .from(embeddingSources)
            .where(and(eq(embeddingSources.sourceType, 'decision'), eq(embeddingSources.sourceId, created.id)))

          const [newRow] = yield* db
            .select()
            .from(embeddingSources)
            .where(and(eq(embeddingSources.sourceType, 'decision'), eq(embeddingSources.sourceId, replacement.id)))

          expect(oldRow?.status).toBe('stale')
          expect(newRow?.status).toBe('pending')
        })
      )
    )
  )
})
