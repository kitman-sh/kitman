import { afterAll, describe, expect, it } from '@effect/vitest'
import {
  createId,
  embedderSpaceKey,
  FindingFatesRequest,
  FindingFatesResult,
  journalSuccess,
  SimilarResult as SimilarResultSchema,
  type SimilarResult as SimilarResultType
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  embedders,
  members,
  organizations,
  repoBindings,
  reviewFindingTexts,
  runArtifacts,
  runJournalActivities,
  runnerReplicas,
  runners,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import {
  formatReviewFindingSourceId,
  REVIEW_FINDING_ARTIFACT_KIND,
  REVIEW_FINDING_SOURCE_TYPE,
  RUN_ARTIFACT_PARENT_TYPE
} from '@kitman/db/embeddings'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import {
  type MissionGate,
  type Notifications,
  type TaskCommands,
  type TaskProgress,
  TeamCommands
} from '@kitman/tasks/application'
import { TeamKey, UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { FindingFatesStep } from '@kitman-sh/sdk/loop'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { KitmanDb, KitmanDbLive } from '../db'
import { deployedLoop } from '../deployed-loop.test-support'
import { EmbeddingStore, EmbeddingStoreLive } from '../embedding-store'
import {
  findingFatesJournalName,
  findingFatesStore,
  ProgramRunStore,
  ProgramRunStoreLive,
  readFindingFates,
  similarJournalName
} from '../program-run.store'
import { type ProgramLease, storeContext } from './shared'
import { makeSimilarKindRegistry, makeSimilarService } from '../similar'
import { makeReviewFindingSimilarHandler } from '../similar-review-finding'
import { TaskEventAdmissionLive } from '../task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `ff-${process.pid}-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const cursorSecret = 'test-finding-fates-cursor-secret-0123456789'

const space = embedderSpaceKey({ model: 'ff-embed', revision: 'v1', dimensions: 3 })

const randomTeamKey = (lead: string) =>
  TeamKey.make(
    `${lead}${createId()
      .slice(0, 4)
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, 'X')}`
  )

const encodeSimilarJson = (page: SimilarResultType) =>
  Schema.encodeEffect(Schema.toCodecJson(SimilarResultSchema))(page)

const encodeFatesJson = (res: FindingFatesResult) => Schema.encodeEffect(Schema.toCodecJson(FindingFatesResult))(res)

describe('FindingFatesStep SDK contract', () => {
  it('uses @kitman/core FindingFatesRequest and FindingFatesResult directly', () => {
    expect(FindingFatesStep.id).toBe('findingFates')
    expect(FindingFatesStep.kind).toBe('finding_fates')
    expect(FindingFatesStep.capability).toBeUndefined()
    expect(FindingFatesStep.request).toBe(FindingFatesRequest)
    expect(FindingFatesStep.result).toBe(FindingFatesResult)
  })
})

contract('KIT-888 review_finding filter and findingFates on real Postgres', () => {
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
      | KitmanDb
      | TeamCommands
      | EmbeddingStore
      | ProgramRunStore
      | TaskCommands
      | MissionGate
      | Notifications
      | TaskProgress
    >
  ) => runtime.runPromise(effect)

  afterAll(() => runtime.dispose())

  const seedFixture = (label: string) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const teamCommands = yield* TeamCommands
      const embeddingStore = yield* EmbeddingStore
      const store = yield* ProgramRunStore

      const now = toDate('2026-12-31T19:00:00.000Z')
      const workspaceId = `${prefix}-ws-${label}-${createId().slice(0, 5)}`
      const ada = `${workspaceId}-ada`
      const grace = `${workspaceId}-grace`
      const loopId = `${workspaceId}-loop`
      const hostId = `${workspaceId}-host`
      const runnerId = `${workspaceId}-runner`
      const replicaId = `${workspaceId}-replica`
      const agentId = `${workspaceId}-agent`
      const repoA = `${workspaceId}-repoA`
      const repoB = `${workspaceId}-repoB`
      const embedderId = `${workspaceId}-emb`

      yield* db.insert(organizations).values({
        id: workspaceId,
        name: `KIT-888 Test WS ${label}`,
        slug: workspaceId,
        createdAt: now
      })

      for (const userId of [ada, grace]) {
        yield* db.insert(users).values({
          id: userId,
          name: userId,
          email: `${userId}@example.test`,
          emailVerified: true,
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(members).values({
          id: `${userId}-mem`,
          organizationId: workspaceId,
          userId,
          role: userId === ada ? 'member' : 'owner',
          createdAt: now
        })
      }

      const graceActor: Actor = { type: 'human', id: UserId.make(grace) }

      const publicTeam = yield* teamCommands.create({
        workspaceId,
        key: randomTeamKey('P'),
        name: `Public ${label}`,
        creator: UserId.make(grace),
        actor: graceActor
      })

      const privateTeam = yield* teamCommands.create({
        workspaceId,
        key: randomTeamKey('S'),
        name: `Private ${label}`,
        creator: UserId.make(grace),
        actor: graceActor
      })

      yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeam.id))

      yield* db.insert(teamMembers).values({
        id: `${publicTeam.id}-${ada}`,
        teamId: publicTeam.id,
        userId: ada,
        createdAt: now
      })

      yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now })
      yield* db.insert(agents).values({
        id: agentId,
        name: agentId,
        hostId,
        mode: 'autonomous',
        publicKey: '{}',
        metadata: encodeJsonStringSync({ workspaceId, runnerId }),
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runners).values({
        id: runnerId,
        workspaceId,
        agentIdentityId: agentId,
        scopeKind: 'workspace',
        teamAccessMode: 'all',
        name: runnerId,
        status: 'active',
        capabilitiesJson: {
          harnesses: [],
          configWriters: [],
          sandboxBackends: [],
          deliveryTools: [],
          bun: { available: true },
          secretProviderTypes: [],
          resourceLimits: {},
          profile: true
        },
        lastHeartbeatAt: now,
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runnerReplicas).values({
        id: replicaId,
        workspaceId,
        runnerId,
        name: replicaId,
        status: 'active' as const,
        healthStatus: 'healthy' as const,
        drainState: 'accepting' as const,
        capacityJson: { ioConcurrency: 2, computeConcurrency: 2 },
        lastHeartbeatAt: now,
        createdAt: now,
        updatedAt: now
      })

      yield* deployedLoop({
        workspaceId,
        digest: digestSha256(loopId, 'hex'),
        loopSlug: loopId,
        manifest: {
          id: loopId,
          capabilities: [],
          checkout: 'none'
        },
        bundle: 'finding-fates-test'
      })

      yield* db.insert(repoBindings).values([
        {
          id: repoA,
          workspaceId,
          teamId: publicTeam.id,
          provider: 'github',
          host: 'github.com',
          owner: 'acme',
          name: 'repo-a',
          defaultTargetBranch: 'master',
          status: 'active',
          createdAt: now,
          updatedAt: now
        },
        {
          id: repoB,
          workspaceId,
          teamId: publicTeam.id,
          provider: 'github',
          host: 'github.com',
          owner: 'acme',
          name: 'repo-b',
          defaultTargetBranch: 'master',
          status: 'active',
          createdAt: now,
          updatedAt: now
        }
      ])

      yield* db.insert(embedders).values({
        id: embedderId,
        workspaceId,
        spaceKey: space,
        model: 'ff-embed',
        revision: 'v1',
        dimensions: 3,
        state: 'active',
        createdBy: grace,
        createdAt: now
      })

      const admitAndClaim = (input: {
        readonly userId: string
        readonly teamId: string
        readonly repoBindingId: string
      }) =>
        Effect.gen(function* () {
          const admitted = yield* store.admit({
            workspaceId,
            teamId: input.teamId,
            loop: loopId,
            input: { repoBindingId: input.repoBindingId },
            actor: { actorType: 'human', actorId: input.userId },
            requestedByUserId: input.userId
          })

          const claimed = yield* store.claimOrchestration({
            workspaceId,
            teamIds: [input.teamId],
            runnerId,
            runnerReplicaId: replicaId,
            capacitySlot: 'slot-1',
            idempotencyKey: createId(),
            leaseDurationSeconds: 60
          })

          if (claimed === undefined || claimed.runId !== admitted.id) {
            return yield* Effect.die(`Expected to claim orchestration for ${admitted.id}`)
          }

          const lease: ProgramLease = {
            workUnitId: claimed.id,
            leaseOwnerId: claimed.lease.leaseOwnerId,
            runnerReplicaId: claimed.lease.runnerReplicaId,
            leaseId: claimed.lease.leaseId,
            attempt: claimed.lease.attempt,
            fencingToken: claimed.lease.fencingToken,
            capacitySlot: claimed.lease.capacitySlot
          }

          return { runId: admitted.id, lease }
        })

      return {
        db,
        embeddingStore,
        store,
        workspaceId,
        ada,
        grace,
        publicTeamId: publicTeam.id,
        privateTeamId: privateTeam.id,
        repoA,
        repoB,
        embedderId,
        admitAndClaim
      }
    })

  const insertFindingArtifact = (
    db: KitmanDb['Service'],
    input: {
      readonly workspaceId: string
      readonly teamId: string
      readonly runId: string
      readonly rootRunId: string
      readonly step: string
      readonly createdAt: Date
      readonly data: JsonValue
      readonly texts?: readonly { readonly findingId: string; readonly detail: string; readonly ordinal: number }[]
    }
  ) =>
    Effect.gen(function* () {
      const artifactId = `${prefix}-art-${createId()}`

      yield* db.insert(runArtifacts).values({
        id: artifactId,
        workspaceId: input.workspaceId,
        teamId: input.teamId,
        runId: input.runId,
        rootRunId: input.rootRunId,
        step: input.step,
        kind: REVIEW_FINDING_ARTIFACT_KIND,
        title: 'Review findings',
        text: 'Review findings',
        dataJson: input.data,
        fileIds: [],
        createdAt: input.createdAt
      })

      if (input.texts !== undefined && input.texts.length > 0) {
        yield* db.insert(reviewFindingTexts).values(
          input.texts.map(entry => ({
            artifactId,
            findingId: entry.findingId,
            ordinal: entry.ordinal,
            detail: entry.detail
          }))
        )
      }

      return artifactId
    })

  const recordJournal = (
    db: KitmanDb['Service'],
    input: { readonly runId: string; readonly name: string; readonly value: Schema.Json; readonly attempt?: number }
  ) =>
    db.insert(runJournalActivities).values({
      runId: input.runId,
      name: input.name,
      attempt: input.attempt ?? 1,
      exitJson: journalSuccess(input.value)
    })

  it('filters review_finding in both lexical and vector legs before ranking/paging and keeps similar() free of fate', () =>
    run(
      Effect.gen(function* () {
        const fx = yield* seedFixture('filter')

        const runRepoA = yield* fx.admitAndClaim({ userId: fx.ada, teamId: fx.publicTeamId, repoBindingId: fx.repoA })
        const runRepoB = yield* fx.admitAndClaim({ userId: fx.ada, teamId: fx.publicTeamId, repoBindingId: fx.repoB })
        const currentRun = yield* fx.admitAndClaim({ userId: fx.ada, teamId: fx.publicTeamId, repoBindingId: fx.repoA })

        const artRepoA = yield* insertFindingArtifact(fx.db, {
          workspaceId: fx.workspaceId,
          teamId: fx.publicTeamId,
          runId: runRepoA.runId,
          rootRunId: runRepoA.runId,
          step: 'judged/findings',
          createdAt: toDate('2026-12-30T10:00:00.000Z'),
          data: {
            findings: [
              {
                id: 'src/auth.ts:12',
                severity: 'major',
                file: 'src/auth.ts',
                line: 12,
                detail: 'Missing session timeout guard on login token validation',
                seats: ['code-review']
              }
            ],
            followUps: []
          },
          texts: [
            {
              findingId: 'src/auth.ts:12',
              ordinal: 0,
              detail: 'Missing session timeout guard on login token validation'
            }
          ]
        })

        const artRepoB = yield* insertFindingArtifact(fx.db, {
          workspaceId: fx.workspaceId,
          teamId: fx.publicTeamId,
          runId: runRepoB.runId,
          rootRunId: runRepoB.runId,
          step: 'judged/findings',
          createdAt: toDate('2026-12-30T11:00:00.000Z'),
          data: {
            findings: [
              {
                id: 'src/auth.ts:99',
                severity: 'blocker',
                file: 'src/auth.ts',
                line: 99,
                detail:
                  'Missing session timeout guard on login token validation missing session timeout guard login token validation',
                seats: ['code-review']
              }
            ],
            followUps: []
          },
          texts: [
            {
              findingId: 'src/auth.ts:99',
              ordinal: 0,
              detail:
                'Missing session timeout guard on login token validation missing session timeout guard login token validation'
            }
          ]
        })

        const artSameLineage = yield* insertFindingArtifact(fx.db, {
          workspaceId: fx.workspaceId,
          teamId: fx.publicTeamId,
          runId: currentRun.runId,
          rootRunId: currentRun.runId,
          step: 'judged/findings',
          createdAt: toDate('2026-12-30T12:00:00.000Z'),
          data: {
            findings: [
              {
                id: 'src/auth.ts:1',
                severity: 'blocker',
                file: 'src/auth.ts',
                line: 1,
                detail:
                  'Missing session timeout guard on login token validation missing session timeout guard login token validation',
                seats: ['code-review']
              }
            ],
            followUps: []
          },
          texts: [
            {
              findingId: 'src/auth.ts:1',
              ordinal: 0,
              detail:
                'Missing session timeout guard on login token validation missing session timeout guard login token validation'
            }
          ]
        })

        const refRepoA = formatReviewFindingSourceId(artRepoA, 'src/auth.ts:12')
        const refRepoB = formatReviewFindingSourceId(artRepoB, 'src/auth.ts:99')
        const refSameLineage = formatReviewFindingSourceId(artSameLineage, 'src/auth.ts:1')

        // Vector leg: repoB & sameLineage are CLOSER ([1,0,0]) than repoA ([0.8,0.6,0]).
        yield* fx.embeddingStore.replaceSlices(
          {
            workspaceId: fx.workspaceId,
            sourceType: REVIEW_FINDING_SOURCE_TYPE,
            sourceId: refRepoA,
            parentType: RUN_ARTIFACT_PARENT_TYPE,
            parentId: artRepoA,
            ownerTeamId: fx.publicTeamId
          },
          { embedderId: fx.embedderId, dimensions: 3, slicerVersion: 'v1' },
          [{ sliceKind: 'detail', sliceId: 'detail', contentHash: 'h1', embedding: [0.8, 0.6, 0] }]
        )
        yield* fx.embeddingStore.replaceSlices(
          {
            workspaceId: fx.workspaceId,
            sourceType: REVIEW_FINDING_SOURCE_TYPE,
            sourceId: refRepoB,
            parentType: RUN_ARTIFACT_PARENT_TYPE,
            parentId: artRepoB,
            ownerTeamId: fx.publicTeamId
          },
          { embedderId: fx.embedderId, dimensions: 3, slicerVersion: 'v1' },
          [{ sliceKind: 'detail', sliceId: 'detail', contentHash: 'h2', embedding: [1, 0, 0] }]
        )
        yield* fx.embeddingStore.replaceSlices(
          {
            workspaceId: fx.workspaceId,
            sourceType: REVIEW_FINDING_SOURCE_TYPE,
            sourceId: refSameLineage,
            parentType: RUN_ARTIFACT_PARENT_TYPE,
            parentId: artSameLineage,
            ownerTeamId: fx.publicTeamId
          },
          { embedderId: fx.embedderId, dimensions: 3, slicerVersion: 'v1' },
          [{ sliceKind: 'detail', sliceId: 'detail', contentHash: 'h3', embedding: [1, 0, 0] }]
        )

        const service = makeSimilarService({
          db: fx.db,
          registry: makeSimilarKindRegistry([makeReviewFindingSimilarHandler({ db: fx.db })]),
          embeddingStore: fx.embeddingStore,
          queryEmbedding: {
            embed: () =>
              Effect.succeed({
                ok: true as const,
                embedderId: fx.embedderId,
                spaceKey: space,
                dimensions: 3,
                unitId: 'q',
                vector: [1, 0, 0]
              })
          },
          cursorSecret
        })

        // Unfiltered limit 1 returns closer repoB / sameLineage finding, losing repoA.
        const unfiltered = yield* Effect.provideService(
          service.find({
            workspaceId: fx.workspaceId,
            actor: { actorType: 'human', actorId: fx.ada },
            scope: 'workspace',
            to: { text: 'Missing session timeout guard on login token validation' },
            kinds: ['review_finding'],
            limit: 1
          }),
          TeamReader,
          { person: fx.ada }
        )

        expect(unfiltered.items[0]?.id).not.toBe(refRepoA)

        // Filtered limit 1 returns repoA directly in hybrid mode (both legs filtered before ranking/paging).
        const filtered = yield* Effect.provideService(
          service.find({
            workspaceId: fx.workspaceId,
            actor: { actorType: 'human', actorId: fx.ada },
            scope: 'workspace',
            to: { text: 'Missing session timeout guard on login token validation' },
            kinds: ['review_finding'],
            filter: { repoBindingId: fx.repoA, excludeRootRunId: currentRun.runId },
            limit: 1
          }),
          TeamReader,
          { person: fx.ada }
        )

        expect(filtered.mode).toBe('hybrid')
        expect(filtered.items.map(item => item.id)).toEqual([refRepoA])
        expect('fate' in (filtered.items[0] ?? {})).toBe(false)

        // Reject filter on non-review_finding kind.
        const invalidKind = yield* Effect.flip(
          Effect.provideService(
            service.find({
              workspaceId: fx.workspaceId,
              actor: { actorType: 'human', actorId: fx.ada },
              scope: 'workspace',
              to: { text: 'timeout' },
              kinds: ['task'],
              filter: { repoBindingId: fx.repoA }
            }),
            TeamReader,
            { person: fx.ada }
          )
        )

        expect(invalidKind).toMatchObject({ code: 'invalid_similar_input' })
      })
    ))

  it('returns dismissed, fixed, open, unknown for 4 lineages, refuses unjournaled refs, returns not-found for unreadable artifacts, and replays without re-reading', () =>
    run(
      Effect.gen(function* () {
        const fx = yield* seedFixture('fates')

        const caller = yield* fx.admitAndClaim({ userId: fx.ada, teamId: fx.publicTeamId, repoBindingId: fx.repoA })

        const otherCaller = yield* fx.admitAndClaim({
          userId: fx.ada,
          teamId: fx.publicTeamId,
          repoBindingId: fx.repoA
        })

        // 1. dismissed lineage (even when a fresh finding shares the same id in the later artifact)
        const rDismissed = yield* fx.admitAndClaim({ userId: fx.ada, teamId: fx.publicTeamId, repoBindingId: fx.repoA })

        const artDismissed1 = yield* insertFindingArtifact(fx.db, {
          workspaceId: fx.workspaceId,
          teamId: fx.publicTeamId,
          runId: rDismissed.runId,
          rootRunId: rDismissed.runId,
          step: 's1',
          createdAt: toDate('2026-12-30T01:00:00.000Z'),
          data: { findings: [{ id: 'src/d.ts:1', detail: 'd' }], followUps: [] }
        })

        yield* insertFindingArtifact(fx.db, {
          workspaceId: fx.workspaceId,
          teamId: fx.publicTeamId,
          runId: rDismissed.runId,
          rootRunId: rDismissed.runId,
          step: 's2',
          createdAt: toDate('2026-12-30T02:00:00.000Z'),
          data: {
            findings: [{ id: 'src/d.ts:1', detail: 'fresh same id' }],
            followUps: [],
            withdrawn: [{ findingId: 'src/d.ts:1', reason: 'not a bug' }]
          }
        })

        // 2. fixed lineage
        const rFixed = yield* fx.admitAndClaim({ userId: fx.ada, teamId: fx.publicTeamId, repoBindingId: fx.repoA })

        const artFixed1 = yield* insertFindingArtifact(fx.db, {
          workspaceId: fx.workspaceId,
          teamId: fx.publicTeamId,
          runId: rFixed.runId,
          rootRunId: rFixed.runId,
          step: 's1',
          createdAt: toDate('2026-12-30T01:00:00.000Z'),
          data: { findings: [{ id: 'src/f.ts:2', detail: 'f' }], followUps: [] }
        })

        yield* insertFindingArtifact(fx.db, {
          workspaceId: fx.workspaceId,
          teamId: fx.publicTeamId,
          runId: rFixed.runId,
          rootRunId: rFixed.runId,
          step: 's2',
          createdAt: toDate('2026-12-30T02:00:00.000Z'),
          data: { findings: [], followUps: [{ id: 'src/f.ts:2', status: 'fixed' }] }
        })

        // 3. open lineage
        const rOpen = yield* fx.admitAndClaim({ userId: fx.ada, teamId: fx.publicTeamId, repoBindingId: fx.repoA })

        const artOpen1 = yield* insertFindingArtifact(fx.db, {
          workspaceId: fx.workspaceId,
          teamId: fx.publicTeamId,
          runId: rOpen.runId,
          rootRunId: rOpen.runId,
          step: 's1',
          createdAt: toDate('2026-12-30T01:00:00.000Z'),
          data: { findings: [{ id: 'src/o.ts:3', detail: 'o' }], followUps: [] }
        })

        // 4. unknown lineage (vanished without withdrawn or fixed followUp)
        const rUnknown = yield* fx.admitAndClaim({ userId: fx.ada, teamId: fx.publicTeamId, repoBindingId: fx.repoA })

        const artUnknown1 = yield* insertFindingArtifact(fx.db, {
          workspaceId: fx.workspaceId,
          teamId: fx.publicTeamId,
          runId: rUnknown.runId,
          rootRunId: rUnknown.runId,
          step: 's1',
          createdAt: toDate('2026-12-30T01:00:00.000Z'),
          data: { findings: [{ id: 'src/u.ts:4', detail: 'u' }], followUps: [] }
        })

        const artUnknown2 = yield* insertFindingArtifact(fx.db, {
          workspaceId: fx.workspaceId,
          teamId: fx.publicTeamId,
          runId: rUnknown.runId,
          rootRunId: rUnknown.runId,
          step: 's2',
          createdAt: toDate('2026-12-30T02:00:00.000Z'),
          data: { findings: [], followUps: [] }
        })

        // 5. unreadable artifact (Private Team that ada cannot read)
        const rPrivate = yield* fx.admitAndClaim({
          userId: fx.grace,
          teamId: fx.privateTeamId,
          repoBindingId: fx.repoA
        })

        const artPrivate = yield* insertFindingArtifact(fx.db, {
          workspaceId: fx.workspaceId,
          teamId: fx.privateTeamId,
          runId: rPrivate.runId,
          rootRunId: rPrivate.runId,
          step: 's1',
          createdAt: toDate('2026-12-30T01:00:00.000Z'),
          data: { findings: [{ id: 'src/p.ts:5', detail: 'secret' }], followUps: [] }
        })

        const refDismissed = formatReviewFindingSourceId(artDismissed1, 'src/d.ts:1')
        const refFixed = formatReviewFindingSourceId(artFixed1, 'src/f.ts:2')
        const refOpen = formatReviewFindingSourceId(artOpen1, 'src/o.ts:3')
        const refUnknown = formatReviewFindingSourceId(artUnknown1, 'src/u.ts:4')
        const refPrivate = formatReviewFindingSourceId(artPrivate, 'src/p.ts:5')
        const refOtherRunOnly = formatReviewFindingSourceId(artOpen1, 'src/other.ts:9')

        // Journal similar step on caller returning the 5 refs.
        const page: SimilarResultType = {
          items: [refDismissed, refFixed, refOpen, refUnknown, refPrivate].map((id, idx) => ({
            kind: 'review_finding' as const,
            id,
            title: id,
            owner: { kind: 'team' as const, teamId: fx.publicTeamId },
            link: `/runs/x?artifact=y#finding-${idx}`,
            matchedBy: 'lexical' as const,
            rank: idx + 1
          })),
          mode: 'lexical_only',
          lexicalReason: 'no_embedder',
          pageInfo: { limit: 24, hasNextPage: false }
        }

        yield* recordJournal(fx.db, {
          runId: caller.runId,
          name: similarJournalName('judged/similar-finding-1'),
          value: yield* encodeSimilarJson(page)
        })

        // Journal a different ref ONLY on otherCaller.
        yield* recordJournal(fx.db, {
          runId: otherCaller.runId,
          name: similarJournalName('judged/similar-finding-1'),
          value: yield* encodeSimilarJson({
            ...page,
            items: [
              {
                kind: 'review_finding',
                id: refOtherRunOnly,
                title: 'other',
                owner: { kind: 'team', teamId: fx.publicTeamId },
                link: '/runs/x',
                matchedBy: 'lexical',
                rank: 1
              }
            ]
          })
        })

        // Real store resolves all 4 fates + not-found for private artifact.
        const resolved = yield* fx.store.findingFates(caller.lease, {
          step: 'judged/finding-fates',
          input: { refs: [refDismissed, refFixed, refOpen, refUnknown, refPrivate] }
        })

        expect(resolved).toEqual({
          fates: [
            { ref: refDismissed, fate: 'dismissed' },
            { ref: refFixed, fate: 'fixed' },
            { ref: refOpen, fate: 'open' },
            { ref: refUnknown, fate: 'unknown' },
            { ref: refPrivate, fate: 'not-found' }
          ]
        })

        // Refuses fabricated ref and ref returned only by another Run's similar step.
        const refusedFake = yield* Effect.flip(
          fx.store.findingFates(caller.lease, { step: 'bad-1', input: { refs: ['no-such-art:src/x.ts:1'] } })
        )

        const refusedOtherRun = yield* Effect.flip(
          fx.store.findingFates(caller.lease, { step: 'bad-2', input: { refs: [refOtherRunOnly] } })
        )

        expect(refusedFake).toMatchObject({ code: 'step_refused' })
        expect(refusedOtherRun).toMatchObject({ code: 'step_refused' })

        // Stale lease is refused.
        const staleError = yield* Effect.flip(
          fx.store.findingFates(
            { ...caller.lease, fencingToken: `${caller.lease.fencingToken}-stale` },
            { step: 'stale', input: { refs: [refOpen] } }
          )
        )

        expect(staleError).toMatchObject({ code: 'stale_lease' })

        // Journal the result, mutate the unknown lineage artifact to withdraw it, and verify replay uses journal without calling reader spy.
        yield* recordJournal(fx.db, {
          runId: caller.runId,
          name: findingFatesJournalName('judged/finding-fates'),
          value: yield* encodeFatesJson(resolved)
        })

        yield* fx.db
          .update(runArtifacts)
          .set({ dataJson: { findings: [], followUps: [], withdrawn: [{ findingId: 'src/u.ts:4', reason: 'later' }] } })
          .where(eq(runArtifacts.id, artUnknown2))

        let readerCalls = 0
        const ctx = yield* storeContext

        const spied = findingFatesStore(ctx, {
          readFates: (db, input) => {
            readerCalls += 1

            return readFindingFates(db, input)
          }
        })

        const replayed = yield* spied.findingFates(caller.lease, {
          step: 'judged/finding-fates',
          input: { refs: [refDismissed, refFixed, refOpen, refUnknown, refPrivate] }
        })

        expect(readerCalls).toBe(0)
        expect(replayed).toEqual(resolved)
      })
    ))
})
