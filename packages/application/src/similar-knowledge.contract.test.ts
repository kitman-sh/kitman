import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId, embedderSpaceKey, type RunContext } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  citedProposals,
  decisions,
  embedders,
  members,
  memories,
  missionMembers,
  missions,
  organizations,
  repoBindings,
  reviewFindingTexts,
  runArtifacts,
  runnerReplicas,
  runners,
  runs,
  teamMembers,
  teams,
  users,
  visionMembers,
  visions,
  workUnits
} from '@kitman/db'
import {
  formatReviewFindingSourceId,
  optOutTeamEmbeddingIn,
  REVIEW_FINDING_ARTIFACT_KIND,
  REVIEW_FINDING_SOURCE_TYPE,
  RUN_ARTIFACT_PARENT_TYPE,
  RUN_OUTPUT_SOURCE_TYPE
} from '@kitman/db/embeddings'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { databaseBefore, Migrations } from '@kitman/db/migration-test-support'
import { TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TaskRepository, TeamCommands } from '@kitman/tasks/application'
import { TeamId, TeamKey, UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { asc, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { EmbeddingStore, EmbeddingStoreLive } from './embedding-store'
import { ApplicationNotFoundError } from './errors'
import { type ProgramLease } from './program-run/shared'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { type QueryEmbeddingActor, type QueryEmbeddingValue } from './query-embedding'
import { makeSimilarKindRegistry, makeSimilarService, type SimilarSeedVectorReader } from './similar'
import { makeDecisionSimilarHandler } from './similar-decision'
import { makeMemorySimilarHandler } from './similar-memory'
import { makeReviewFindingSimilarHandler } from './similar-review-finding'
import { makeRunOutputSimilarHandler } from './similar-run-output'
import { makeTaskSimilarHandler } from './similar-task'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `simk-${process.pid}-${wallClockMillis().toString(36)}-${createId().slice(-6)}`

const spaceA = embedderSpaceKey({ model: 'simk-embed-a', revision: 'v1', dimensions: 3 })

const cursorSecret = 'test-similar-knowledge-cursor-secret-0123456789'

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

const vec = (angle: number): readonly number[] => [Math.cos(angle), Math.sin(angle), 0]

const makeStaticQueryEmbedding = (embedderId: string, vector: readonly number[]): QueryEmbeddingValue => ({
  embed: () =>
    Effect.succeed({
      ok: true as const,
      embedderId,
      spaceKey: spaceA,
      dimensions: 3,
      unitId: 'test-query-unit',
      vector
    })
})

const noRunnerQueryEmbedding: QueryEmbeddingValue = {
  embed: () => Effect.succeed({ ok: false as const, reason: 'no_runner' as const })
}

contract('similar() over Memory, Decisions, Run outputs, and Review findings (KIT-880)', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const notifications = NotificationsPgLive.pipe(Layer.provide(client))
  const admission = TaskEventAdmissionLive.pipe(Layer.provide(Layer.merge(database, notifications)))
  const tasksLayer = TasksLive.pipe(Layer.provide(admission), Layer.provideMerge(client))
  const embeddingStoreLayer = EmbeddingStoreLive.pipe(Layer.provide(database))
  const programRunLayer = ProgramRunStoreLive.pipe(Layer.provide(Layer.merge(database, tasksLayer)))

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(database, client, tasksLayer, embeddingStoreLayer, programRunLayer)
  )

  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      KitmanDb | TaskCommands | TeamCommands | TaskRepository | EmbeddingStore | ProgramRunStore
    >
  ) => Effect.promise(() => runtime.runPromise(effect))

  const buildSimilar = (options: {
    readonly db: KitmanDb['Service']
    readonly tasks: TaskRepository['Service']
    readonly embeddingStore: EmbeddingStore['Service']
    readonly queryEmbedding?: QueryEmbeddingValue
    readonly seedVectorReader?: SimilarSeedVectorReader
  }) =>
    makeSimilarService({
      db: options.db,
      registry: makeSimilarKindRegistry([
        makeTaskSimilarHandler({ db: options.db, tasks: options.tasks }),
        makeMemorySimilarHandler({ db: options.db }),
        makeDecisionSimilarHandler({ db: options.db }),
        makeRunOutputSimilarHandler({ db: options.db }),
        makeReviewFindingSimilarHandler({ db: options.db })
      ]),
      embeddingStore: options.embeddingStore,
      queryEmbedding: options.queryEmbedding ?? noRunnerQueryEmbedding,
      cursorSecret,
      seedVectorReader: options.seedVectorReader
    })

  const makeFixture = (label: string) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const teamCommands = yield* TeamCommands
      const now = toDate(wallClockMillis())
      const workspaceId = `${prefix}-ws-${label}-${createId().slice(-5)}`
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

      const privateTeam = yield* teamCommands.create({
        workspaceId,
        name: `Private ${label}`,
        key: randomTeamKey('S'),
        creator: UserId.make(ownerId),
        actor
      })

      yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeam.id))

      yield* db.insert(teamMembers).values([
        { id: `${publicTeam.id}-${memberId}`, teamId: publicTeam.id, userId: memberId, createdAt: now },
        { id: `${publicTeam.id}-${outsiderId}`, teamId: publicTeam.id, userId: outsiderId, createdAt: now },
        { id: `${privateTeam.id}-${memberId}`, teamId: privateTeam.id, userId: memberId, createdAt: now }
      ])

      const embedderId = `${workspaceId}-emb`
      yield* db.insert(embedders).values({
        id: embedderId,
        workspaceId,
        spaceKey: spaceA,
        model: 'simk-embed-a',
        revision: 'v1',
        dimensions: 3,
        state: 'active',
        createdBy: ownerId,
        createdAt: now,
        updatedAt: now
      })

      const hostId = `${workspaceId}-host`
      const agentId = `${workspaceId}-agent`
      const runnerId = `${workspaceId}-runner`
      const replicaId = `${workspaceId}-replica`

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
        capacityJson: { ioConcurrency: 2, computeConcurrency: 2 },
        lastHeartbeatAt: now,
        createdAt: now,
        updatedAt: now
      })

      return {
        workspaceId,
        ownerId,
        memberId,
        outsiderId,
        publicTeamId: publicTeam.id,
        privateTeamId: privateTeam.id,
        embedderId,
        runnerId,
        replicaId,
        now
      }
    })

  const insertRunWithLease = (input: {
    readonly workspaceId: string
    readonly teamId: string | null
    readonly taskId?: string | null
    readonly runnerId: string
    readonly replicaId: string
    readonly contextJson?: RunContext
    readonly now: Date
  }) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const runId = `${prefix}-run-${createId().slice(-8)}`
      const unitId = `${runId}-unit`
      const leaseId = `${prefix}-lease-${createId().slice(-8)}`
      const fencingToken = `${runId}-fence-1`

      yield* db.insert(runs).values({
        id: runId,
        workspaceId: input.workspaceId,
        teamId: input.teamId,
        taskId: input.taskId ?? null,
        loopId: 'build',
        loopVersion: '1.0.0',
        resourceVersion: 1,
        status: 'running',
        claimable: false,
        triggerJson: {
          event: 'manual.requested',
          eventId: `${runId}-event`,
          occurredAt: input.now.toISOString(),
          metadata: {}
        },
        stateJson: { stepStates: [], resultMetadata: {} },
        ...(input.contextJson === undefined ? undefined : { contextJson: input.contextJson }),
        createdAt: input.now,
        updatedAt: input.now
      })

      yield* db.insert(workUnits).values({
        id: unitId,
        workspaceId: input.workspaceId,
        teamId: input.teamId,
        runId,
        kind: 'orchestration',
        status: 'active',
        leaseOwnerId: input.runnerId,
        leaseRunnerReplicaId: input.replicaId,
        leaseId,
        fencingToken,
        capacitySlot: 'io-1',
        leaseAttempt: 1,
        leaseExpiresAt: toDate(input.now.getTime() + 60_000),
        lastHeartbeatAt: input.now,
        createdAt: input.now,
        updatedAt: input.now
      })

      const lease: ProgramLease = {
        workUnitId: unitId,
        leaseOwnerId: input.runnerId,
        runnerReplicaId: input.replicaId,
        leaseId,
        attempt: 1,
        fencingToken,
        capacitySlot: 'io-1'
      }

      return { runId, lease }
    })

  const putVector = (input: {
    readonly workspaceId: string
    readonly embedderId: string
    readonly sourceType: string
    readonly sourceId: string
    readonly parentType: string
    readonly parentId: string
    readonly ownerTeamId: string | null
    readonly sliceKind: string
    readonly sliceId: string
    readonly vector: readonly number[]
  }) =>
    Effect.gen(function* () {
      const store = yield* EmbeddingStore

      yield* store.replaceSlices(
        {
          workspaceId: input.workspaceId,
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          parentType: input.parentType,
          parentId: input.parentId,
          ownerTeamId: input.ownerTeamId
        },
        { embedderId: input.embedderId, dimensions: 3, slicerVersion: 'test-v1' },
        [
          {
            sliceKind: input.sliceKind,
            sliceId: input.sliceId,
            contentHash: createId(),
            embedding: input.vector
          }
        ]
      )
    })

  afterAll(() => runtime.dispose())

  it.effect(
    'AC1: returns each kind only when readable, including Memory about a private Mission and Vision, and re-authorizes vector hits',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const tasks = yield* TaskRepository
          const taskCommands = yield* TaskCommands
          const embeddingStore = yield* EmbeddingStore
          const programRuns = yield* ProgramRunStore
          const fx = yield* makeFixture('ac1')

          const token = `quartzbeacon${createId().slice(-6).toLowerCase()}`

          const publicTask = yield* taskCommands.create({
            workspaceId: fx.workspaceId,
            teamId: TeamId.make(fx.publicTeamId),
            title: `Public task ${token}`,
            origin: { kind: 'manual' },
            actor: { type: 'human', id: UserId.make(fx.ownerId) }
          })

          const privateTask = yield* taskCommands.create({
            workspaceId: fx.workspaceId,
            teamId: TeamId.make(fx.privateTeamId),
            title: `Private task ${token}`,
            origin: { kind: 'manual' },
            actor: { type: 'human', id: UserId.make(fx.ownerId) }
          })

          // Private Mission & Vision where only memberId is invited (outsiderId is not).
          const privateMissionId = `${fx.workspaceId}-mission-priv`
          const privateVisionId = `${fx.workspaceId}-vision-priv`

          yield* db.insert(missions).values({
            id: privateMissionId,
            workspaceId: fx.workspaceId,
            name: 'Secret Mission',
            status: 'active',
            visibility: 'private',
            createdAt: fx.now,
            updatedAt: fx.now
          })
          yield* db.insert(missionMembers).values({
            missionId: privateMissionId,
            userId: fx.memberId,
            createdAt: fx.now
          })

          yield* db.insert(visions).values({
            id: privateVisionId,
            workspaceId: fx.workspaceId,
            name: 'Secret Vision',
            status: 'active',
            visibility: 'private',
            ownerId: fx.memberId,
            createdAt: fx.now,
            updatedAt: fx.now
          })
          yield* db.insert(visionMembers).values({
            visionId: privateVisionId,
            userId: fx.memberId,
            createdAt: fx.now
          })

          const privateRepoId = `${fx.workspaceId}-repo-priv`
          yield* db.insert(repoBindings).values({
            id: privateRepoId,
            workspaceId: fx.workspaceId,
            teamId: fx.privateTeamId,
            provider: 'github',
            host: 'github.com',
            owner: 'acme',
            name: 'secret-repo',
            defaultTargetBranch: 'main',
            createdAt: fx.now,
            updatedAt: fx.now
          })

          // Memories: workspace, private team, private mission, private vision, private repo, cited private transcript.
          const memWs = `${fx.workspaceId}-mem-ws`
          const memTeamPriv = `${fx.workspaceId}-mem-team-priv`
          const memMissionPriv = `${fx.workspaceId}-mem-mission-priv`
          const memVisionPriv = `${fx.workspaceId}-mem-vision-priv`
          const memRepoPriv = `${fx.workspaceId}-mem-repo-priv`
          const memCitedPriv = `${fx.workspaceId}-mem-cited-priv`

          yield* db.insert(memories).values([
            {
              id: memWs,
              workspaceId: fx.workspaceId,
              scopeType: 'workspace',
              scopeId: fx.workspaceId,
              content: `Workspace memory mentions ${token}`,
              status: 'accepted',
              createdByActorType: 'human',
              createdByActorId: fx.ownerId,
              createdAt: fx.now,
              updatedAt: fx.now
            },
            {
              id: memTeamPriv,
              workspaceId: fx.workspaceId,
              scopeType: 'team',
              scopeId: fx.privateTeamId,
              content: `Private team memory mentions ${token}`,
              status: 'accepted',
              createdByActorType: 'human',
              createdByActorId: fx.ownerId,
              createdAt: fx.now,
              updatedAt: fx.now
            },
            {
              id: memMissionPriv,
              workspaceId: fx.workspaceId,
              scopeType: 'mission',
              scopeId: privateMissionId,
              content: `Private mission standing order mentions ${token}`,
              status: 'accepted',
              createdByActorType: 'human',
              createdByActorId: fx.memberId,
              createdAt: fx.now,
              updatedAt: fx.now
            },
            {
              id: memVisionPriv,
              workspaceId: fx.workspaceId,
              scopeType: 'vision',
              scopeId: privateVisionId,
              content: `Private vision standing order mentions ${token}`,
              status: 'accepted',
              createdByActorType: 'human',
              createdByActorId: fx.memberId,
              createdAt: fx.now,
              updatedAt: fx.now
            },
            {
              id: memRepoPriv,
              workspaceId: fx.workspaceId,
              scopeType: 'repository',
              scopeId: privateRepoId,
              content: `Private repo memory mentions ${token}`,
              status: 'accepted',
              createdByActorType: 'human',
              createdByActorId: fx.ownerId,
              createdAt: fx.now,
              updatedAt: fx.now
            },
            {
              id: memCitedPriv,
              workspaceId: fx.workspaceId,
              scopeType: 'workspace',
              scopeId: fx.workspaceId,
              content: `Workspace memory citing private run mentions ${token}`,
              status: 'accepted',
              createdByActorType: 'agent',
              createdByActorId: 'agent-1',
              createdAt: fx.now,
              updatedAt: fx.now
            }
          ])

          const pubRun = yield* insertRunWithLease({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            taskId: publicTask.id,
            runnerId: fx.runnerId,
            replicaId: fx.replicaId,
            now: fx.now
          })

          const privRun = yield* insertRunWithLease({
            workspaceId: fx.workspaceId,
            teamId: fx.privateTeamId,
            taskId: privateTask.id,
            runnerId: fx.runnerId,
            replicaId: fx.replicaId,
            now: fx.now
          })

          const privMissionRun = yield* insertRunWithLease({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            taskId: null,
            runnerId: fx.runnerId,
            replicaId: fx.replicaId,
            contextJson: {
              mission: { id: privateMissionId, name: 'Secret Mission' },
              startedBy: { kind: 'person', userId: fx.memberId, attended: true },
              releaseTrigger: { trigger: 'merge', layer: 'workspace' }
            },
            now: fx.now
          })

          yield* db.insert(citedProposals).values({
            id: `${fx.workspaceId}-cp-1`,
            workspaceId: fx.workspaceId,
            sourceRunId: privRun.runId,
            step: 'propose-1',
            subjectKind: 'memory',
            subjectId: memCitedPriv,
            citationsJson: [{ runId: privRun.runId, stepAttemptId: 'att-1', sequence: 1, teamId: fx.privateTeamId }],
            createdAt: fx.now
          })

          // Decisions: workspace, superseded workspace, private team, private task.
          const decWs = `${fx.workspaceId}-dec-ws`
          const decSuperseded = `${fx.workspaceId}-dec-sup`
          const decPrivTeam = `${fx.workspaceId}-dec-team-priv`
          const decPrivTask = `${fx.workspaceId}-dec-task-priv`

          yield* db.insert(decisions).values([
            {
              id: decWs,
              workspaceId: fx.workspaceId,
              scopeType: 'workspace',
              scopeId: fx.workspaceId,
              title: `Workspace decision ${token}`,
              status: 'active',
              decision: `Adopt ${token} everywhere`,
              rationale: 'Clear standard',
              alternativesJson: [],
              consequencesJson: [],
              approvedByActorType: 'human',
              approvedByActorId: fx.ownerId,
              createdAt: fx.now,
              updatedAt: fx.now
            },
            {
              id: decSuperseded,
              workspaceId: fx.workspaceId,
              scopeType: 'workspace',
              scopeId: fx.workspaceId,
              title: `Superseded decision ${token}`,
              status: 'superseded',
              decision: `Legacy ${token} choice`,
              rationale: 'Historical context',
              alternativesJson: [],
              consequencesJson: [],
              approvedByActorType: 'human',
              approvedByActorId: fx.ownerId,
              createdAt: fx.now,
              updatedAt: fx.now
            },
            {
              id: decPrivTeam,
              workspaceId: fx.workspaceId,
              scopeType: 'team',
              scopeId: fx.privateTeamId,
              title: `Private team decision ${token}`,
              status: 'active',
              decision: `Secret ${token} policy`,
              rationale: 'Private rationale',
              alternativesJson: [],
              consequencesJson: [],
              approvedByActorType: 'human',
              approvedByActorId: fx.ownerId,
              createdAt: fx.now,
              updatedAt: fx.now
            },
            {
              id: decPrivTask,
              workspaceId: fx.workspaceId,
              scopeType: 'task',
              scopeId: privateTask.id,
              title: `Private task decision ${token}`,
              status: 'active',
              decision: `Private task ${token} choice`,
              rationale: 'Private rationale',
              alternativesJson: [],
              consequencesJson: [],
              approvedByActorType: 'human',
              approvedByActorId: fx.ownerId,
              createdAt: fx.now,
              updatedAt: fx.now
            }
          ])

          // Run outputs & review findings written via ProgramRunStore (same writer that enqueues findings).
          const { artifactId: outPubId } = yield* programRuns.storeArtifact(pubRun.lease, {
            step: 'sum-pub',
            kind: 'summary',
            title: `Public summary ${token}`,
            text: `Detailed public summary covering ${token}.`
          })

          const { artifactId: outPrivId } = yield* programRuns.storeArtifact(privRun.lease, {
            step: 'sum-priv',
            kind: 'summary',
            title: `Private summary ${token}`,
            text: `Detailed private summary covering ${token}.`
          })

          const { artifactId: outPrivMissionId } = yield* programRuns.storeArtifact(privMissionRun.lease, {
            step: 'sum-pm',
            kind: 'summary',
            title: `Private mission run summary ${token}`,
            text: `Summary for private mission run covering ${token}.`
          })

          const { artifactId: rfPubId } = yield* programRuns.storeArtifact(pubRun.lease, {
            step: 'rf-pub',
            kind: REVIEW_FINDING_ARTIFACT_KIND,
            title: 'Public review findings',
            text: 'Findings summary',
            data: { findings: [{ id: 'f:1', detail: `Public finding about ${token}.` }] }
          })

          const { artifactId: rfPrivId } = yield* programRuns.storeArtifact(privRun.lease, {
            step: 'rf-priv',
            kind: REVIEW_FINDING_ARTIFACT_KIND,
            title: 'Private review findings',
            text: 'Findings summary',
            data: { findings: [{ id: 'f:2', detail: `Private finding about ${token}.` }] }
          })

          // Store vectors including a STALE owner_team_id = null on private sources to verify live reader re-auth!
          yield* putVector({
            workspaceId: fx.workspaceId,
            embedderId: fx.embedderId,
            sourceType: 'memory',
            sourceId: memWs,
            parentType: 'memory',
            parentId: memWs,
            ownerTeamId: null,
            sliceKind: 'body',
            sliceId: 'body',
            vector: vec(0.01)
          })
          yield* putVector({
            workspaceId: fx.workspaceId,
            embedderId: fx.embedderId,
            sourceType: 'memory',
            sourceId: memTeamPriv,
            parentType: 'memory',
            parentId: memTeamPriv,
            ownerTeamId: null,
            sliceKind: 'body',
            sliceId: 'body',
            vector: vec(0.02)
          })
          yield* putVector({
            workspaceId: fx.workspaceId,
            embedderId: fx.embedderId,
            sourceType: 'decision',
            sourceId: decPrivTeam,
            parentType: 'decision',
            parentId: decPrivTeam,
            ownerTeamId: null,
            sliceKind: 'title',
            sliceId: 'title',
            vector: vec(0.03)
          })
          yield* putVector({
            workspaceId: fx.workspaceId,
            embedderId: fx.embedderId,
            sourceType: RUN_OUTPUT_SOURCE_TYPE,
            sourceId: outPrivId,
            parentType: RUN_ARTIFACT_PARENT_TYPE,
            parentId: outPrivId,
            ownerTeamId: null,
            sliceKind: 'title',
            sliceId: 'title',
            vector: vec(0.04)
          })
          yield* putVector({
            workspaceId: fx.workspaceId,
            embedderId: fx.embedderId,
            sourceType: REVIEW_FINDING_SOURCE_TYPE,
            sourceId: formatReviewFindingSourceId(rfPrivId, 'f:2'),
            parentType: RUN_ARTIFACT_PARENT_TYPE,
            parentId: rfPrivId,
            ownerTeamId: null,
            sliceKind: 'detail',
            sliceId: 'detail',
            vector: vec(0.05)
          })

          const similar = buildSimilar({
            db,
            tasks,
            embeddingStore,
            queryEmbedding: makeStaticQueryEmbedding(fx.embedderId, vec(0.0))
          })

          const queryInput = {
            workspaceId: fx.workspaceId,
            scope: 'workspace' as const,
            to: { text: token },
            kinds: ['memory', 'decision', 'run_output', 'review_finding'] as const,
            limit: 50
          }

          const memberResult = yield* similar
            .find({ ...queryInput, actor: asHumanActor(fx.memberId) })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.memberId)))

          const memberIds = new Set(memberResult.items.map(item => `${item.kind}:${item.id}`))

          expect(memberResult.mode).toBe('hybrid')
          expect(memberIds.has(`memory:${memWs}`)).toBe(true)
          expect(memberIds.has(`memory:${memTeamPriv}`)).toBe(true)
          expect(memberIds.has(`memory:${memMissionPriv}`)).toBe(true)
          expect(memberIds.has(`memory:${memVisionPriv}`)).toBe(true)
          expect(memberIds.has(`memory:${memRepoPriv}`)).toBe(true)
          expect(memberIds.has(`memory:${memCitedPriv}`)).toBe(true)
          expect(memberIds.has(`decision:${decWs}`)).toBe(true)
          expect(memberIds.has(`decision:${decSuperseded}`)).toBe(true)
          expect(memberIds.has(`decision:${decPrivTeam}`)).toBe(true)
          expect(memberIds.has(`decision:${decPrivTask}`)).toBe(true)
          expect(memberIds.has(`run_output:${outPubId}`)).toBe(true)
          expect(memberIds.has(`run_output:${outPrivId}`)).toBe(true)
          expect(memberIds.has(`run_output:${outPrivMissionId}`)).toBe(true)
          expect(memberIds.has(`review_finding:${formatReviewFindingSourceId(rfPubId, 'f:1')}`)).toBe(true)
          expect(memberIds.has(`review_finding:${formatReviewFindingSourceId(rfPrivId, 'f:2')}`)).toBe(true)

          const outsiderResult = yield* similar
            .find({ ...queryInput, actor: asHumanActor(fx.outsiderId) })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.outsiderId)))

          const outsiderIds = new Set(outsiderResult.items.map(item => `${item.kind}:${item.id}`))

          expect(outsiderResult.mode).toBe('hybrid')
          expect(outsiderIds.has(`memory:${memWs}`)).toBe(true)
          expect(outsiderIds.has(`decision:${decWs}`)).toBe(true)
          expect(outsiderIds.has(`decision:${decSuperseded}`)).toBe(true)
          expect(outsiderIds.has(`run_output:${outPubId}`)).toBe(true)
          expect(outsiderIds.has(`review_finding:${formatReviewFindingSourceId(rfPubId, 'f:1')}`)).toBe(true)

          // Outsider MUST NOT see any private source via either lexical or vector leg.
          expect(outsiderIds.has(`memory:${memTeamPriv}`)).toBe(false)
          expect(outsiderIds.has(`memory:${memMissionPriv}`)).toBe(false)
          expect(outsiderIds.has(`memory:${memVisionPriv}`)).toBe(false)
          expect(outsiderIds.has(`memory:${memRepoPriv}`)).toBe(false)
          expect(outsiderIds.has(`memory:${memCitedPriv}`)).toBe(false)
          expect(outsiderIds.has(`decision:${decPrivTeam}`)).toBe(false)
          expect(outsiderIds.has(`decision:${decPrivTask}`)).toBe(false)
          expect(outsiderIds.has(`run_output:${outPrivId}`)).toBe(false)
          expect(outsiderIds.has(`run_output:${outPrivMissionId}`)).toBe(false)
          expect(outsiderIds.has(`review_finding:${formatReviewFindingSourceId(rfPrivId, 'f:2')}`)).toBe(false)

          // Private Mission Memory as seed: readable by member (falls back to lexical_only / no_vectors), not-found for outsider.
          const seedByMember = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              scope: 'workspace',
              to: { kind: 'memory', id: memMissionPriv },
              kinds: ['memory'],
              actor: asHumanActor(fx.memberId)
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.memberId)))

          expect(seedByMember.mode).toBe('lexical_only')
          expect(seedByMember.mode === 'lexical_only' && seedByMember.lexicalReason).toBe('no_vectors')

          const seedByOutsider = yield* Effect.exit(
            similar
              .find({
                workspaceId: fx.workspaceId,
                scope: 'workspace',
                to: { kind: 'memory', id: memMissionPriv },
                kinds: ['memory'],
                actor: asHumanActor(fx.outsiderId)
              })
              .pipe(Effect.provideService(TeamReader, asPerson(fx.outsiderId)))
          )

          expect(Exit.isFailure(seedByOutsider)).toBe(true)
          expect(
            Exit.isFailure(seedByOutsider) &&
              seedByOutsider.cause.reasons[0]?._tag === 'Fail' &&
              seedByOutsider.cause.reasons[0].error instanceof ApplicationNotFoundError
          ).toBe(true)
        })
      )
  )

  it.effect(
    'AC2: a stored transcripts artifact never appears via lexical or vector leg even when its text matches verbatim',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const tasks = yield* TaskRepository
          const embeddingStore = yield* EmbeddingStore
          const programRuns = yield* ProgramRunStore
          const fx = yield* makeFixture('ac2')

          const token = `transcriptneedle${createId().slice(-6).toLowerCase()}`

          const pubRun = yield* insertRunWithLease({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            runnerId: fx.runnerId,
            replicaId: fx.replicaId,
            now: fx.now
          })

          const { artifactId: allowedId } = yield* programRuns.storeArtifact(pubRun.lease, {
            step: 'sum-ok',
            kind: 'summary',
            title: `Allowed summary ${token}`,
            text: `Allowed text mentioning ${token}.`
          })

          const { artifactId: transcriptsId } = yield* programRuns.storeArtifact(pubRun.lease, {
            step: 'tr-1',
            kind: 'transcripts',
            title: token,
            text: `${token} ${token} ${token}`
          })

          const { artifactId: disallowedId } = yield* programRuns.storeArtifact(pubRun.lease, {
            step: 'other-1',
            kind: 'debug_trace',
            title: token,
            text: `${token} ${token} ${token}`
          })

          // Force rogue vectors for both disallowed artifacts into context_embeddings!
          yield* putVector({
            workspaceId: fx.workspaceId,
            embedderId: fx.embedderId,
            sourceType: RUN_OUTPUT_SOURCE_TYPE,
            sourceId: transcriptsId,
            parentType: RUN_ARTIFACT_PARENT_TYPE,
            parentId: transcriptsId,
            ownerTeamId: fx.publicTeamId,
            sliceKind: 'title',
            sliceId: 'title',
            vector: vec(0.0)
          })
          yield* putVector({
            workspaceId: fx.workspaceId,
            embedderId: fx.embedderId,
            sourceType: RUN_OUTPUT_SOURCE_TYPE,
            sourceId: disallowedId,
            parentType: RUN_ARTIFACT_PARENT_TYPE,
            parentId: disallowedId,
            ownerTeamId: fx.publicTeamId,
            sliceKind: 'title',
            sliceId: 'title',
            vector: vec(0.01)
          })
          yield* putVector({
            workspaceId: fx.workspaceId,
            embedderId: fx.embedderId,
            sourceType: RUN_OUTPUT_SOURCE_TYPE,
            sourceId: allowedId,
            parentType: RUN_ARTIFACT_PARENT_TYPE,
            parentId: allowedId,
            ownerTeamId: fx.publicTeamId,
            sliceKind: 'title',
            sliceId: 'title',
            vector: vec(0.5)
          })

          const similar = buildSimilar({
            db,
            tasks,
            embeddingStore,
            queryEmbedding: makeStaticQueryEmbedding(fx.embedderId, vec(0.0))
          })

          const result = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              scope: 'workspace',
              to: { text: token },
              kinds: ['run_output'],
              actor: asHumanActor(fx.memberId)
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.memberId)))

          expect(result.mode).toBe('hybrid')
          expect(result.items.map(item => item.id)).toEqual([allowedId])
          expect(result.items.some(item => item.id === transcriptsId)).toBe(false)
          expect(result.items.some(item => item.id === disallowedId)).toBe(false)

          // Also confirm lexical-only leg never returns transcripts or debug_trace.
          const lexSimilar = buildSimilar({ db, tasks, embeddingStore })

          const lexResult = yield* lexSimilar
            .find({
              workspaceId: fx.workspaceId,
              scope: 'workspace',
              to: { text: token },
              kinds: ['run_output'],
              actor: asHumanActor(fx.memberId)
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.memberId)))

          expect(lexResult.mode).toBe('lexical_only')
          expect(lexResult.items.map(item => item.id)).toEqual([allowedId])
        })
      )
  )

  it.effect(
    'AC3: ineligible seeds (rejected/proposed/deprecated Memory, transcripts artifact, missing/malformed finding) return not-found without touching vector store',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const tasks = yield* TaskRepository
          const embeddingStore = yield* EmbeddingStore
          const programRuns = yield* ProgramRunStore
          const fx = yield* makeFixture('ac3')

          const memRejected = `${fx.workspaceId}-mem-rej`
          const memProposed = `${fx.workspaceId}-mem-prop`
          const memDeprecated = `${fx.workspaceId}-mem-dep`

          yield* db.insert(memories).values([
            {
              id: memRejected,
              workspaceId: fx.workspaceId,
              scopeType: 'workspace',
              scopeId: fx.workspaceId,
              content: 'Rejected fact',
              status: 'rejected',
              createdByActorType: 'human',
              createdByActorId: fx.ownerId,
              createdAt: fx.now,
              updatedAt: fx.now
            },
            {
              id: memProposed,
              workspaceId: fx.workspaceId,
              scopeType: 'workspace',
              scopeId: fx.workspaceId,
              content: 'Proposed fact',
              status: 'proposed',
              createdByActorType: 'human',
              createdByActorId: fx.ownerId,
              createdAt: fx.now,
              updatedAt: fx.now
            },
            {
              id: memDeprecated,
              workspaceId: fx.workspaceId,
              scopeType: 'workspace',
              scopeId: fx.workspaceId,
              content: 'Deprecated fact',
              status: 'deprecated',
              createdByActorType: 'human',
              createdByActorId: fx.ownerId,
              createdAt: fx.now,
              updatedAt: fx.now
            }
          ])

          const pubRun = yield* insertRunWithLease({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            runnerId: fx.runnerId,
            replicaId: fx.replicaId,
            now: fx.now
          })

          const { artifactId: transcriptsId } = yield* programRuns.storeArtifact(pubRun.lease, {
            step: 'tr-seed',
            kind: 'transcripts',
            title: 'Transcripts',
            text: 'Transcripts body'
          })

          const { artifactId: summaryId } = yield* programRuns.storeArtifact(pubRun.lease, {
            step: 'sum-seed',
            kind: 'summary',
            title: 'Summary',
            text: 'Summary body'
          })

          const { artifactId: rfId } = yield* programRuns.storeArtifact(pubRun.lease, {
            step: 'rf-seed',
            kind: REVIEW_FINDING_ARTIFACT_KIND,
            title: 'Findings',
            text: 'Findings body',
            data: { findings: [{ id: 'real-1', detail: 'Real finding' }] }
          })

          let seedVectorReads = 0

          const spySeedVectorReader: SimilarSeedVectorReader = {
            readSeedVectors: () => {
              seedVectorReads += 1

              return Effect.succeed([])
            }
          }

          const similar = buildSimilar({
            db,
            tasks,
            embeddingStore,
            seedVectorReader: spySeedVectorReader
          })

          const ineligibleSeeds: readonly {
            readonly kind: 'memory' | 'run_output' | 'review_finding'
            readonly id: string
          }[] = [
            { kind: 'memory', id: memRejected },
            { kind: 'memory', id: memProposed },
            { kind: 'memory', id: memDeprecated },
            { kind: 'run_output', id: transcriptsId },
            { kind: 'review_finding', id: formatReviewFindingSourceId(rfId, 'missing-id') },
            { kind: 'review_finding', id: formatReviewFindingSourceId(summaryId, 'real-1') },
            { kind: 'review_finding', id: 'malformed-no-colon' }
          ]

          for (const seed of ineligibleSeeds) {
            const exit = yield* Effect.exit(
              similar
                .find({
                  workspaceId: fx.workspaceId,
                  scope: 'workspace',
                  to: seed,
                  kinds: [seed.kind],
                  actor: asHumanActor(fx.ownerId)
                })
                .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))
            )

            expect(Exit.isFailure(exit)).toBe(true)

            if (Exit.isFailure(exit)) {
              const reason = exit.cause.reasons[0]
              expect(reason?._tag).toBe('Fail')

              if (reason?._tag === 'Fail') {
                expect(reason.error).toBeInstanceOf(ApplicationNotFoundError)
              }
            }
          }

          expect(seedVectorReads).toBe(0)
        })
      )
  )

  it.effect(
    'AC4: mixed-kinds query fuses all 5 kinds into one RRF ranking, orders review_finding by ordinal, maintains texts for opted-out teams, and links findings to artifact and finding id',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const tasks = yield* TaskRepository
          const taskCommands = yield* TaskCommands
          const embeddingStore = yield* EmbeddingStore
          const programRuns = yield* ProgramRunStore
          const fx = yield* makeFixture('ac4')

          const token = `velvetprism${createId().slice(-6).toLowerCase()}`

          const task = yield* taskCommands.create({
            workspaceId: fx.workspaceId,
            teamId: TeamId.make(fx.publicTeamId),
            title: `Task about ${token}`,
            origin: { kind: 'manual' },
            actor: { type: 'human', id: UserId.make(fx.ownerId) }
          })

          const memId = `${fx.workspaceId}-mem-mix`
          yield* db.insert(memories).values({
            id: memId,
            workspaceId: fx.workspaceId,
            scopeType: 'workspace',
            scopeId: fx.workspaceId,
            content: `Memory rule about ${token}`,
            status: 'accepted',
            createdByActorType: 'human',
            createdByActorId: fx.ownerId,
            createdAt: fx.now,
            updatedAt: fx.now
          })

          const decId = `${fx.workspaceId}-dec-mix`
          yield* db.insert(decisions).values({
            id: decId,
            workspaceId: fx.workspaceId,
            scopeType: 'workspace',
            scopeId: fx.workspaceId,
            title: `Decision about ${token}`,
            status: 'active',
            decision: `Choose ${token}`,
            rationale: 'Best tradeoff',
            alternativesJson: [],
            consequencesJson: [],
            approvedByActorType: 'human',
            approvedByActorId: fx.ownerId,
            createdAt: fx.now,
            updatedAt: fx.now
          })

          const pubRun = yield* insertRunWithLease({
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeamId,
            taskId: task.id,
            runnerId: fx.runnerId,
            replicaId: fx.replicaId,
            now: fx.now
          })

          const { artifactId: outId } = yield* programRuns.storeArtifact(pubRun.lease, {
            step: 'sum-mix',
            kind: 'plan_spec',
            title: `Plan spec ${token}`,
            text: `Spec covering ${token}.`
          })

          // Intentionally put finding 'z-first' before 'a-second' with identical matching text to verify ordinal order!
          const { artifactId: rfId } = yield* programRuns.storeArtifact(pubRun.lease, {
            step: 'rf-mix',
            kind: REVIEW_FINDING_ARTIFACT_KIND,
            title: 'Mixed findings',
            text: 'Summary',
            data: {
              findings: [
                { id: 'z-first', detail: `Finding ${token} check` },
                { id: 'a-second', detail: `Finding ${token} check` }
              ]
            }
          })

          // Opted-out private team MUST still get review_finding_texts rows for lexical similar().
          yield* optOutTeamEmbeddingIn(db, fx.workspaceId, fx.privateTeamId, fx.now)

          const privRun = yield* insertRunWithLease({
            workspaceId: fx.workspaceId,
            teamId: fx.privateTeamId,
            runnerId: fx.runnerId,
            replicaId: fx.replicaId,
            now: fx.now
          })

          const { artifactId: privRfId } = yield* programRuns.storeArtifact(privRun.lease, {
            step: 'rf-optout',
            kind: REVIEW_FINDING_ARTIFACT_KIND,
            title: 'Opted-out findings',
            text: 'Summary',
            data: { findings: [{ id: 'opt-1', detail: `Opted out finding ${token}` }] }
          })

          const optedOutRows = yield* db
            .select({ findingId: reviewFindingTexts.findingId, ordinal: reviewFindingTexts.ordinal })
            .from(reviewFindingTexts)
            .where(eq(reviewFindingTexts.artifactId, privRfId))

          expect(optedOutRows).toEqual([{ findingId: 'opt-1', ordinal: 0 }])

          // Seed vectors for all 5 kinds so hybrid RRF fuses both legs.
          const findingOneSourceId = formatReviewFindingSourceId(rfId, 'z-first')
          yield* putVector({
            workspaceId: fx.workspaceId,
            embedderId: fx.embedderId,
            sourceType: 'task',
            sourceId: task.id,
            parentType: 'task',
            parentId: task.id,
            ownerTeamId: fx.publicTeamId,
            sliceKind: 'title',
            sliceId: 'title',
            vector: vec(0.1)
          })
          yield* putVector({
            workspaceId: fx.workspaceId,
            embedderId: fx.embedderId,
            sourceType: 'memory',
            sourceId: memId,
            parentType: 'memory',
            parentId: memId,
            ownerTeamId: null,
            sliceKind: 'body',
            sliceId: 'body',
            vector: vec(0.05)
          })
          yield* putVector({
            workspaceId: fx.workspaceId,
            embedderId: fx.embedderId,
            sourceType: 'decision',
            sourceId: decId,
            parentType: 'decision',
            parentId: decId,
            ownerTeamId: null,
            sliceKind: 'title',
            sliceId: 'title',
            vector: vec(0.2)
          })
          yield* putVector({
            workspaceId: fx.workspaceId,
            embedderId: fx.embedderId,
            sourceType: RUN_OUTPUT_SOURCE_TYPE,
            sourceId: outId,
            parentType: RUN_ARTIFACT_PARENT_TYPE,
            parentId: outId,
            ownerTeamId: fx.publicTeamId,
            sliceKind: 'title',
            sliceId: 'title',
            vector: vec(0.02)
          })
          yield* putVector({
            workspaceId: fx.workspaceId,
            embedderId: fx.embedderId,
            sourceType: REVIEW_FINDING_SOURCE_TYPE,
            sourceId: findingOneSourceId,
            parentType: RUN_ARTIFACT_PARENT_TYPE,
            parentId: rfId,
            ownerTeamId: fx.publicTeamId,
            sliceKind: 'detail',
            sliceId: 'detail',
            vector: vec(0.01)
          })

          const similar = buildSimilar({
            db,
            tasks,
            embeddingStore,
            queryEmbedding: makeStaticQueryEmbedding(fx.embedderId, vec(0.0))
          })

          const mixed = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              scope: 'workspace',
              to: { text: token },
              kinds: ['task', 'memory', 'decision', 'run_output', 'review_finding'],
              limit: 24,
              actor: asHumanActor(fx.memberId)
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.memberId)))

          expect(mixed.mode).toBe('hybrid')
          expect(new Set(mixed.items.map(item => item.kind))).toEqual(
            new Set(['task', 'memory', 'decision', 'run_output', 'review_finding'])
          )
          expect(mixed.items.map(item => item.rank)).toEqual(mixed.items.map((_, index) => index + 1))

          for (const item of mixed.items) {
            expect(item).not.toHaveProperty('score')
            expect(item).not.toHaveProperty('distance')
          }

          const findingItem = mixed.items.find(item => item.kind === 'review_finding' && item.id === findingOneSourceId)
          expect(findingItem?.link).toBe(
            `/runs/${encodeURIComponent(pubRun.runId)}?artifact=${encodeURIComponent(rfId)}#finding-${encodeURIComponent('z-first')}`
          )

          const memItem = mixed.items.find(item => item.kind === 'memory' && item.id === memId)
          expect(memItem?.link).toBe(`/knowledge?tab=memory#memory-${encodeURIComponent(memId)}`)

          const decItem = mixed.items.find(item => item.kind === 'decision' && item.id === decId)
          expect(decItem?.link).toBe(`/knowledge?tab=decisions#decision-${encodeURIComponent(decId)}`)

          const outItem = mixed.items.find(item => item.kind === 'run_output' && item.id === outId)
          expect(outItem?.link).toBe(`/runs/${encodeURIComponent(pubRun.runId)}#artifact-${encodeURIComponent(outId)}`)

          // Lexical-only check: ordinal ordering within one artifact (z-first at ordinal 0 before a-second at ordinal 1).
          const lexOnly = buildSimilar({ db, tasks, embeddingStore })

          const orderedFindings = yield* lexOnly
            .find({
              workspaceId: fx.workspaceId,
              scope: { teamId: fx.publicTeamId },
              to: { text: token },
              kinds: ['review_finding'],
              actor: asHumanActor(fx.memberId)
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.memberId)))

          expect(orderedFindings.items.map(item => item.id)).toEqual([
            formatReviewFindingSourceId(rfId, 'z-first'),
            formatReviewFindingSourceId(rfId, 'a-second')
          ])

          // Deleting the artifact cascades and removes review_finding_texts rows.
          yield* db.delete(runArtifacts).where(eq(runArtifacts.id, rfId))

          const afterDelete = yield* db
            .select({ findingId: reviewFindingTexts.findingId })
            .from(reviewFindingTexts)
            .where(eq(reviewFindingTexts.artifactId, rfId))

          expect(afterDelete).toEqual([])
        })
      )
  )
})

const migrationName = '20261231203304_similar_knowledge_search'

contract('similar_knowledge_search migration backfill (KIT-880)', () => {
  it.effect('backfills review_finding_texts with deduplicated trimmed findings and dense ordinals', () =>
    Effect.gen(function* () {
      const migrations = yield* Migrations
      const db = yield* KitmanDb
      const now = toDate(wallClockMillis())
      const workspaceId = `${prefix}-mig-ws`
      const runId = `${prefix}-mig-run`
      const rfArtifactId = `${prefix}-mig-rf`
      const summaryArtifactId = `${prefix}-mig-sum`

      yield* db.execute(
        sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, 'Mig WS', ${workspaceId}, ${now})`
      )
      yield* db.insert(runs).values({
        id: runId,
        workspaceId,
        loopId: 'review',
        loopVersion: '1.0.0',
        resourceVersion: 1,
        status: 'completed',
        claimable: false,
        triggerJson: {
          event: 'manual.requested',
          eventId: `${runId}-event`,
          occurredAt: now.toISOString(),
          metadata: {}
        },
        stateJson: { stepStates: [], resultMetadata: {} },
        createdAt: now,
        updatedAt: now
      })

      yield* migrations.script(`
        INSERT INTO run_artifacts (id, workspace_id, run_id, root_run_id, step, kind, title, text, data_json)
        VALUES
          ('${rfArtifactId}', '${workspaceId}', '${runId}', '${runId}', 'rf', 'review-findings', 'Findings', 'Text',
           '{"findings":[{"id":"  ","detail":"skip blank id"},{"id":"z:1","detail":"first\\r\\nline"},{"id":"z:1","detail":"duplicate skipped"},{"id":"a:2","detail":"   "},{"id":"b:3","detail":"  third finding  "}]}'::jsonb),
          ('${summaryArtifactId}', '${workspaceId}', '${runId}', '${runId}', 'sum', 'summary', 'Summary', 'Text',
           '{"findings":[{"id":"ignored","detail":"not a review-findings artifact"}]}'::jsonb);
      `)

      yield* migrations.apply(migrationName)

      const rows = yield* db
        .select({
          artifactId: reviewFindingTexts.artifactId,
          findingId: reviewFindingTexts.findingId,
          ordinal: reviewFindingTexts.ordinal,
          detail: reviewFindingTexts.detail
        })
        .from(reviewFindingTexts)
        .orderBy(asc(reviewFindingTexts.artifactId), asc(reviewFindingTexts.ordinal))

      expect(rows).toEqual([
        { artifactId: rfArtifactId, findingId: 'z:1', ordinal: 0, detail: 'first\nline' },
        { artifactId: rfArtifactId, findingId: 'b:3', ordinal: 1, detail: 'third finding' }
      ])
    }).pipe(Effect.provide(KitmanDbLive.pipe(Layer.provideMerge(databaseBefore(migrationName)))))
  )
})
