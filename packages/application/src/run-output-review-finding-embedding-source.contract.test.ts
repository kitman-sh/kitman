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
  members,
  organizations,
  runArtifacts,
  runFiles,
  runnerReplicas,
  runners,
  runs,
  teamMembers,
  teams,
  users,
  workUnits,
  workspaceEmbedderSelection
} from '@kitman/db'
import {
  ALLOWED_RUN_OUTPUT_ARTIFACT_KINDS,
  enqueueTeamEmbeddingSourcesIn,
  formatReviewFindingSourceId,
  MAX_EMBEDDING_SOURCE_ID_LENGTH,
  optOutTeamEmbeddingIn,
  REVIEW_FINDING_ARTIFACT_KIND,
  REVIEW_FINDING_SOURCE_TYPE,
  RUN_ARTIFACT_PARENT_TYPE,
  RUN_OUTPUT_SOURCE_TYPE
} from '@kitman/db/embeddings'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TeamCommands } from '@kitman/tasks/application'
import { TeamKey, UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, asc, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { EmbedderIndex } from './embedder-index'
import { runEmbedderLifecyclePass } from './embedder-lifecycle'
import {
  claimEmbeddingIn,
  completeEmbeddingIn,
  EmbeddingSourceRegistry,
  makeEmbeddingSourceRegistry
} from './embedding-work-units'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import type { ProgramLease } from './program-run/shared'
import { makeReviewFindingEmbeddingSource, reviewFindingEmbeddingSource } from './review-finding-embedding-source'
import { makeRunOutputEmbeddingSource, runOutputEmbeddingSource } from './run-output-embedding-source'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `rorf-${process.pid}-${wallClockMillis().toString(36)}-${createId().slice(-6)}`

const space3 = embedderSpaceKey({ model: 'rorf-fixture-3', revision: 'v1', dimensions: 3 })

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

contract('Run output and Review finding embedding sources on real Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const notifications = NotificationsPgLive.pipe(Layer.provide(client))
  const admission = TaskEventAdmissionLive.pipe(Layer.provide(Layer.merge(database, notifications)))
  const tasksLayer = TasksLive.pipe(Layer.provide(admission), Layer.provideMerge(client))
  const programRunLayer = ProgramRunStoreLive.pipe(Layer.provide(Layer.merge(database, tasksLayer)))

  const runtime = ManagedRuntime.make(Layer.mergeAll(database, client, tasksLayer, programRunLayer, noopEmbedderIndex))

  const registry = makeEmbeddingSourceRegistry([runOutputEmbeddingSource, reviewFindingEmbeddingSource])

  const makeFixture = (label: string, options?: { readonly withEmbedder?: boolean }) =>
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

      yield* db.insert(members).values({
        id: `${workspaceId}-member`,
        organizationId: workspaceId,
        userId,
        role: 'owner',
        createdAt: now
      })

      const publicTeam = yield* teamCommands.create({
        workspaceId,
        name: `Public ${label}`,
        key: TeamKey.make('PUB'),
        creator: UserId.make(userId),
        actor
      })

      const privateTeam = yield* teamCommands.create({
        workspaceId,
        name: `Private ${label}`,
        key: TeamKey.make('PRV'),
        creator: UserId.make(userId),
        actor
      })

      yield* teamCommands.setVisibility({
        workspaceId,
        teamId: privateTeam.id,
        visibility: 'private',
        actor
      })

      yield* db.insert(teamMembers).values([
        { id: `${workspaceId}-tm-pub`, teamId: publicTeam.id, userId, createdAt: now },
        { id: `${workspaceId}-tm-prv`, teamId: privateTeam.id, userId, createdAt: now }
      ])

      const hostId = `${workspaceId}-host`
      const runnerId = `${workspaceId}-runner`
      const replicaId = `${workspaceId}-replica`
      const agentId = `${workspaceId}-agent`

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

      const createRunWithLease = (teamId: string | null) =>
        Effect.gen(function* () {
          const runId = `${workspaceId}-run-${createId().slice(-8)}`
          const unitId = `${runId}-unit`
          const leaseId = `${runId}-lease`
          const fencingToken = `${runId}-fence-1`

          yield* db.insert(runs).values({
            id: runId,
            workspaceId,
            teamId,
            loopId: 'build',
            resourceVersion: 1,
            status: 'running',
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

          yield* db.insert(workUnits).values({
            id: unitId,
            workspaceId,
            teamId,
            runId,
            kind: 'orchestration',
            status: 'active',
            leaseOwnerId: runnerId,
            leaseRunnerReplicaId: replicaId,
            leaseId,
            fencingToken,
            capacitySlot: 'io-1',
            leaseAttempt: 1,
            leaseExpiresAt: toDate(now.getTime() + 60_000),
            lastHeartbeatAt: now,
            createdAt: now,
            updatedAt: now
          })

          const lease: ProgramLease = {
            workUnitId: unitId,
            leaseOwnerId: runnerId,
            runnerReplicaId: replicaId,
            leaseId,
            attempt: 1,
            fencingToken,
            capacitySlot: 'io-1'
          }

          return { runId, lease }
        })

      let embedderId: string | undefined

      if (options?.withEmbedder !== false) {
        embedderId = `${workspaceId}-emb`

        yield* db.insert(embedders).values({
          id: embedderId,
          workspaceId,
          spaceKey: space3,
          model: 'rorf-fixture-3',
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
      }

      const drainClaimAndComplete = (activeRegistry = registry) =>
        Effect.gen(function* () {
          let settled = 0

          for (let i = 0; i < 20; i += 1) {
            const claimed = yield* db.transaction(tx =>
              claimEmbeddingIn(
                tx,
                {
                  workspaceId,
                  runnerId,
                  runnerReplicaId: replicaId,
                  wholeWorkspace: true,
                  teamIds: [],
                  spaceKeys: [space3],
                  maxInputs: 50,
                  now
                },
                activeRegistry
              )
            )

            if (claimed.workUnit === undefined) break

            const unit = claimed.workUnit

            const results = (unit.sources ?? []).flatMap(source =>
              source.slices.map((slice, idx) => ({
                sourceType: source.sourceType,
                sourceId: source.sourceId,
                sliceId: slice.sliceId,
                vector: [1, idx + 0.1, source.sourceId.length % 7]
              }))
            )

            const completed = yield* db.transaction(tx =>
              completeEmbeddingIn(
                tx,
                {
                  unitId: unit.id,
                  fencingToken: unit.fencingToken,
                  runnerId,
                  results,
                  refused: [],
                  usage: { inputTokens: results.length * 10 },
                  now
                },
                activeRegistry
              )
            )

            expect(completed.settled).toBe(true)
            settled += 1
          }

          return settled
        })

      return {
        db,
        now,
        workspaceId,
        userId,
        publicTeam,
        privateTeam,
        runnerId,
        replicaId,
        embedderId,
        createRunWithLease,
        drainClaimAndComplete
      }
    })

  afterAll(() => runtime.dispose())

  it.live(
    'AC1: embeds a summary artifact and a review-findings artifact as three review_finding sources with artifact as parent',
    () =>
      Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const fx = yield* makeFixture('ac1')
            const store = yield* ProgramRunStore
            const { lease } = yield* fx.createRunWithLease(fx.publicTeam.id)

            const { artifactId: summaryId } = yield* store.storeArtifact(lease, {
              step: 'summary-step',
              kind: 'summary',
              title: 'Sprint summary',
              text: '## Highlights\nShipped embeddings.\n\n## Next\nEnable retrieval.'
            })

            const { artifactId: findingsId } = yield* store.storeArtifact(lease, {
              step: 'findings-step',
              kind: REVIEW_FINDING_ARTIFACT_KIND,
              title: 'Review findings',
              text: 'Three findings.',
              data: {
                findings: [
                  { id: 'src/a.ts:10', severity: 'major', file: 'src/a.ts', line: 10, detail: 'Missing lock order.' },
                  {
                    id: 'src/b.ts:24',
                    severity: 'blocker',
                    file: 'src/b.ts',
                    line: 24,
                    detail: 'Skips opt-out check.'
                  },
                  { id: 'src/c.ts:7', severity: 'minor', file: 'src/c.ts', line: 7, detail: 'Prefer explicit list.' }
                ]
              }
            })

            // Replay of the same step is idempotent and does not bump generation.
            const replay = yield* store.storeArtifact(lease, {
              step: 'summary-step',
              kind: 'summary',
              title: 'Sprint summary',
              text: '## Highlights\nShipped embeddings.\n\n## Next\nEnable retrieval.'
            })

            expect(replay.artifactId).toBe(summaryId)

            const beforeDrain = yield* fx.db
              .select()
              .from(embeddingSources)
              .where(eq(embeddingSources.workspaceId, fx.workspaceId))
              .orderBy(asc(embeddingSources.sourceType), asc(embeddingSources.sourceId))

            expect(
              beforeDrain.map(row => [row.sourceType, row.sourceId, row.parentType, row.parentId, row.generation])
            ).toEqual([
              [
                REVIEW_FINDING_SOURCE_TYPE,
                formatReviewFindingSourceId(findingsId, 'src/a.ts:10'),
                RUN_ARTIFACT_PARENT_TYPE,
                findingsId,
                1n
              ],
              [
                REVIEW_FINDING_SOURCE_TYPE,
                formatReviewFindingSourceId(findingsId, 'src/b.ts:24'),
                RUN_ARTIFACT_PARENT_TYPE,
                findingsId,
                1n
              ],
              [
                REVIEW_FINDING_SOURCE_TYPE,
                formatReviewFindingSourceId(findingsId, 'src/c.ts:7'),
                RUN_ARTIFACT_PARENT_TYPE,
                findingsId,
                1n
              ],
              [RUN_OUTPUT_SOURCE_TYPE, summaryId, RUN_ARTIFACT_PARENT_TYPE, summaryId, 1n]
            ])

            yield* fx.drainClaimAndComplete()

            const vectors = yield* fx.db
              .select({
                sourceType: contextEmbeddings.sourceType,
                sourceId: contextEmbeddings.sourceId,
                parentType: contextEmbeddings.parentType,
                parentId: contextEmbeddings.parentId,
                sliceKind: contextEmbeddings.sliceKind,
                sliceId: contextEmbeddings.sliceId,
                ownerTeamId: contextEmbeddings.ownerTeamId
              })
              .from(contextEmbeddings)
              .where(eq(contextEmbeddings.workspaceId, fx.workspaceId))
              .orderBy(
                asc(contextEmbeddings.sourceType),
                asc(contextEmbeddings.sourceId),
                asc(contextEmbeddings.sliceId)
              )

            const summaryVectors = vectors.filter(row => row.sourceType === RUN_OUTPUT_SOURCE_TYPE)
            const findingVectors = vectors.filter(row => row.sourceType === REVIEW_FINDING_SOURCE_TYPE)

            expect(summaryVectors.map(row => [row.sliceKind, row.sliceId, row.parentType, row.parentId])).toEqual([
              ['section', 'section:0', RUN_ARTIFACT_PARENT_TYPE, summaryId],
              ['section', 'section:1', RUN_ARTIFACT_PARENT_TYPE, summaryId],
              ['title', 'title', RUN_ARTIFACT_PARENT_TYPE, summaryId]
            ])

            expect(
              findingVectors.map(row => [row.sourceId, row.sliceKind, row.sliceId, row.parentType, row.parentId])
            ).toEqual([
              [
                formatReviewFindingSourceId(findingsId, 'src/a.ts:10'),
                'detail',
                'detail',
                RUN_ARTIFACT_PARENT_TYPE,
                findingsId
              ],
              [
                formatReviewFindingSourceId(findingsId, 'src/b.ts:24'),
                'detail',
                'detail',
                RUN_ARTIFACT_PARENT_TYPE,
                findingsId
              ],
              [
                formatReviewFindingSourceId(findingsId, 'src/c.ts:7'),
                'detail',
                'detail',
                RUN_ARTIFACT_PARENT_TYPE,
                findingsId
              ]
            ])

            // Deleting the parent review-findings artifact cascades to its review_finding sources and vectors via DB trigger.
            yield* fx.db.delete(runArtifacts).where(eq(runArtifacts.id, findingsId))

            const remainingFindingSources = yield* fx.db
              .select()
              .from(embeddingSources)
              .where(
                and(
                  eq(embeddingSources.workspaceId, fx.workspaceId),
                  eq(embeddingSources.sourceType, REVIEW_FINDING_SOURCE_TYPE)
                )
              )

            const remainingFindingVectors = yield* fx.db
              .select()
              .from(contextEmbeddings)
              .where(
                and(
                  eq(contextEmbeddings.workspaceId, fx.workspaceId),
                  eq(contextEmbeddings.sourceType, REVIEW_FINDING_SOURCE_TYPE)
                )
              )

            expect(remainingFindingSources).toEqual([])
            expect(remainingFindingVectors).toEqual([])
          })
        )
      )
  )

  it.live('AC2: never enqueues transcripts, disallowed artifact kinds, malformed findings, or run_files', () =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const fx = yield* makeFixture('ac2')
          const store = yield* ProgramRunStore
          const { runId, lease } = yield* fx.createRunWithLease(fx.publicTeam.id)

          const { artifactId: transcriptId } = yield* store.storeArtifact(lease, {
            step: 'tx-step',
            kind: 'transcripts',
            title: 'Transcripts',
            text: 'Other Runs tool output.'
          })

          yield* store.storeArtifact(lease, {
            step: 'review-step',
            kind: 'review',
            title: 'Raw review',
            text: 'Not in allowlist.'
          })

          yield* store.storeArtifact(lease, {
            step: 'gate-step',
            kind: 'gate_failure',
            title: 'Gate failure',
            text: 'Failed check output.'
          })

          const { artifactId: malformedId } = yield* store.storeArtifact(lease, {
            step: 'malformed-findings',
            kind: REVIEW_FINDING_ARTIFACT_KIND,
            title: 'Malformed findings',
            text: 'Mix of malformed and valid entries.',
            data: {
              findings: [
                { detail: 'missing id' },
                { id: '  ', detail: 'blank id' },
                { id: 'empty-detail', detail: '   ' },
                { id: `too-long-${'a'.repeat(MAX_EMBEDDING_SOURCE_ID_LENGTH)}`, detail: 'oversized' },
                { id: 'ok:1', detail: 'Only valid entry.' }
              ]
            }
          })

          yield* fx.db.insert(runFiles).values({
            id: `${fx.workspaceId}-file-1`,
            workspaceId: fx.workspaceId,
            teamId: fx.publicTeam.id,
            runId,
            step: 'evidence-step',
            madeBy: 'program',
            purpose: 'evidence',
            name: 'trace.txt',
            contentType: 'text/plain',
            kind: 'text',
            byteSize: 12,
            sha256: 'abc123',
            status: 'available',
            objectKey: `workspaces/${fx.workspaceId}/runs/${runId}/files/file-1`,
            slotExpiresAt: toDate(fx.now.getTime() + 60_000),
            createdAt: fx.now,
            updatedAt: fx.now
          })

          const sources = yield* fx.db
            .select()
            .from(embeddingSources)
            .where(eq(embeddingSources.workspaceId, fx.workspaceId))

          expect(sources.map(row => [row.sourceType, row.sourceId])).toEqual([
            [REVIEW_FINDING_SOURCE_TYPE, formatReviewFindingSourceId(malformedId, 'ok:1')]
          ])

          // Even a direct read on a disallowed artifact reports eligible: false.
          const directRead = yield* fx.db.transaction(tx => runOutputEmbeddingSource.read(tx, transcriptId))

          expect(directRead).toEqual({
            status: 'found',
            effectiveTeamId: null,
            eligible: false,
            parent: { parentType: RUN_ARTIFACT_PARENT_TYPE, parentId: transcriptId },
            slices: []
          })
        })
      )
    )
  )

  it.live('AC3: sets owner_team_id to the Run Team (including null) and respects Private Team opt-out and opt-in', () =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const fx = yield* makeFixture('ac3')
          const store = yield* ProgramRunStore
          const embedderId = requireDefined(fx.embedderId, 'embedderId')

          const teamRun = yield* fx.createRunWithLease(fx.publicTeam.id)
          const workspaceRun = yield* fx.createRunWithLease(null)
          const privateRun = yield* fx.createRunWithLease(fx.privateTeam.id)

          const { artifactId: teamSummaryId } = yield* store.storeArtifact(teamRun.lease, {
            step: 'team-summary',
            kind: 'summary',
            title: 'Team summary',
            text: 'Owned by PUB team.'
          })

          const { artifactId: wsSummaryId } = yield* store.storeArtifact(workspaceRun.lease, {
            step: 'ws-summary',
            kind: 'summary',
            title: 'Workspace summary',
            text: 'Owned by no team.'
          })

          const { artifactId: wsFindingsId } = yield* store.storeArtifact(workspaceRun.lease, {
            step: 'ws-findings',
            kind: REVIEW_FINDING_ARTIFACT_KIND,
            title: 'Workspace findings',
            text: 'Workspace finding.',
            data: { findings: [{ id: 'ws.ts:1', detail: 'No team finding.' }] }
          })

          const { artifactId: privateSummaryId } = yield* store.storeArtifact(privateRun.lease, {
            step: 'prv-summary',
            kind: 'summary',
            title: 'Private summary',
            text: 'Owned by PRV team.'
          })

          const { artifactId: privateFindingsId } = yield* store.storeArtifact(privateRun.lease, {
            step: 'prv-findings',
            kind: REVIEW_FINDING_ARTIFACT_KIND,
            title: 'Private findings',
            text: 'Private finding.',
            data: { findings: [{ id: 'prv.ts:2', detail: 'Private detail.' }] }
          })

          yield* fx.drainClaimAndComplete()

          const vectors = yield* fx.db
            .select({
              sourceType: contextEmbeddings.sourceType,
              sourceId: contextEmbeddings.sourceId,
              ownerTeamId: contextEmbeddings.ownerTeamId
            })
            .from(contextEmbeddings)
            .where(eq(contextEmbeddings.workspaceId, fx.workspaceId))

          const ownerBySource = new Map(vectors.map(row => [`${row.sourceType}:${row.sourceId}`, row.ownerTeamId]))

          expect(ownerBySource.get(`${RUN_OUTPUT_SOURCE_TYPE}:${teamSummaryId}`)).toBe(fx.publicTeam.id)
          expect(ownerBySource.get(`${RUN_OUTPUT_SOURCE_TYPE}:${wsSummaryId}`)).toBeNull()
          expect(
            ownerBySource.get(`${REVIEW_FINDING_SOURCE_TYPE}:${formatReviewFindingSourceId(wsFindingsId, 'ws.ts:1')}`)
          ).toBeNull()
          expect(ownerBySource.get(`${RUN_OUTPUT_SOURCE_TYPE}:${privateSummaryId}`)).toBe(fx.privateTeam.id)
          expect(
            ownerBySource.get(
              `${REVIEW_FINDING_SOURCE_TYPE}:${formatReviewFindingSourceId(privateFindingsId, 'prv.ts:2')}`
            )
          ).toBe(fx.privateTeam.id)

          // Opt out Private Team -> removes its run_output and review_finding sources and vectors.
          const optedOut = yield* fx.db.transaction(tx =>
            optOutTeamEmbeddingIn(tx, fx.workspaceId, fx.privateTeam.id, fx.now)
          )

          expect(optedOut.status).toBe('opted_out')

          const afterOptOut = yield* fx.db
            .select()
            .from(embeddingSources)
            .where(
              and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.ownerTeamId, fx.privateTeam.id))
            )

          expect(afterOptOut).toEqual([])

          // Storing new allowed artifacts for an opted-out Private Team enqueues nothing.
          yield* store.storeArtifact(privateRun.lease, {
            step: 'prv-after-opt-out',
            kind: 'summary',
            title: 'Must not enqueue',
            text: 'Private opted out.'
          })

          const stillEmpty = yield* fx.db
            .select()
            .from(embeddingSources)
            .where(
              and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.ownerTeamId, fx.privateTeam.id))
            )

          expect(stillEmpty).toEqual([])

          // Opt back in (clearing embeddingOptedOut, as the API opt-in route does) -> re-enqueues allowed run_output and review_finding rows.
          const reEnqueued = yield* fx.db.transaction(tx =>
            Effect.gen(function* () {
              yield* tx
                .update(teams)
                .set({ embeddingOptedOut: false, updatedAt: fx.now })
                .where(eq(teams.id, fx.privateTeam.id))

              return yield* enqueueTeamEmbeddingSourcesIn(tx, fx.workspaceId, fx.privateTeam.id, fx.now)
            })
          )

          expect(reEnqueued).toBe(3)

          const afterOptIn = yield* fx.db
            .select({ sourceType: embeddingSources.sourceType, sourceId: embeddingSources.sourceId })
            .from(embeddingSources)
            .where(
              and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.ownerTeamId, fx.privateTeam.id))
            )
            .orderBy(asc(embeddingSources.sourceType), asc(embeddingSources.sourceId))

          expect(afterOptIn.map(row => row.sourceType)).toEqual([
            REVIEW_FINDING_SOURCE_TYPE,
            RUN_OUTPUT_SOURCE_TYPE,
            RUN_OUTPUT_SOURCE_TYPE
          ])
        })
      )
    )
  )

  it.live(
    'AC4: selecting a new Embedder backfills existing allowed run_output artifacts and review findings across keyset pages scoped to the Workspace',
    () =>
      Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const fx = yield* makeFixture('ac4', { withEmbedder: false })
            const otherFx = yield* makeFixture('ac4-other', { withEmbedder: false })
            const store = yield* ProgramRunStore
            const { lease } = yield* fx.createRunWithLease(fx.publicTeam.id)
            const { lease: otherLease } = yield* otherFx.createRunWithLease(otherFx.publicTeam.id)

            const allowedIds: string[] = []

            for (const [idx, kind] of ALLOWED_RUN_OUTPUT_ARTIFACT_KINDS.entries()) {
              const stored = yield* store.storeArtifact(lease, {
                step: `allowed-${idx}`,
                kind,
                title: `Artifact ${kind}`,
                text: `Body for ${kind}.`
              })

              allowedIds.push(stored.artifactId)
            }

            // Disallowed artifact must never be backfilled.
            yield* store.storeArtifact(lease, {
              step: 'disallowed-tx',
              kind: 'transcripts',
              title: 'Transcripts',
              text: 'Must not backfill.'
            })

            // Existing review-findings artifacts across pages.
            const findingIds: string[] = []

            for (const idx of [0, 1, 2]) {
              const stored = yield* store.storeArtifact(lease, {
                step: `rf-${idx}`,
                kind: REVIEW_FINDING_ARTIFACT_KIND,
                title: `Review ${idx}`,
                text: `Review ${idx}.`,
                data: {
                  findings: [{ id: `f-${idx}:1`, detail: `Finding detail ${idx}.` }]
                }
              })

              findingIds.push(formatReviewFindingSourceId(stored.artifactId, `f-${idx}:1`))
            }

            // Artifact in another Workspace must never be backfilled into fx's Embedder.
            yield* store.storeArtifact(otherLease, {
              step: 'other-ws-summary',
              kind: 'summary',
              title: 'Other workspace',
              text: 'Must stay isolated.'
            })

            // No embedder exists yet, so nothing was enqueued on write.
            const beforeEmbedder = yield* fx.db
              .select()
              .from(embeddingSources)
              .where(eq(embeddingSources.workspaceId, fx.workspaceId))

            expect(beforeEmbedder).toEqual([])

            // Now select a new Embedder in backfilling state and run lifecycle pass with small pageSize=2.
            const newEmbedderId = `${fx.workspaceId}-backfill`

            yield* fx.db.insert(embedders).values({
              id: newEmbedderId,
              workspaceId: fx.workspaceId,
              spaceKey: space3,
              model: 'rorf-fixture-3',
              revision: 'v1',
              dimensions: 3,
              state: 'backfilling',
              createdBy: fx.userId,
              createdAt: fx.now,
              updatedAt: fx.now
            })

            const pagedRegistry = makeEmbeddingSourceRegistry([
              makeRunOutputEmbeddingSource({ pageSize: 2 }),
              makeReviewFindingEmbeddingSource({ pageSize: 2 })
            ])

            const pass = yield* runEmbedderLifecyclePass({
              workspaceId: fx.workspaceId,
              now: fx.now
            }).pipe(Effect.provideService(EmbeddingSourceRegistry, pagedRegistry))

            expect(pass.enumeratedPages).toBeGreaterThanOrEqual(6)

            const completions = yield* fx.db
              .select()
              .from(embedderKindEnumerations)
              .where(eq(embedderKindEnumerations.embedderId, newEmbedderId))
              .orderBy(asc(embedderKindEnumerations.kind))

            expect(completions.map(row => [row.kind, row.completedAt !== null])).toEqual([
              [REVIEW_FINDING_SOURCE_TYPE, true],
              [RUN_OUTPUT_SOURCE_TYPE, true]
            ])

            const queued = yield* fx.db
              .select({
                sourceType: embeddingSources.sourceType,
                sourceId: embeddingSources.sourceId,
                workspaceId: embeddingSources.workspaceId
              })
              .from(embeddingSources)
              .where(eq(embeddingSources.embedderId, newEmbedderId))

            expect(queued.every(row => row.workspaceId === fx.workspaceId)).toBe(true)

            const queuedRunOutputs = queued
              .filter(row => row.sourceType === RUN_OUTPUT_SOURCE_TYPE)
              .map(row => row.sourceId)
              .sort()

            const queuedFindings = queued
              .filter(row => row.sourceType === REVIEW_FINDING_SOURCE_TYPE)
              .map(row => row.sourceId)
              .sort()

            expect(queuedRunOutputs).toEqual([...allowedIds].sort())
            expect(queuedFindings).toEqual([...findingIds].sort())

            // Drain the queue and confirm the lifecycle pass swaps the Embedder to active.
            yield* fx.drainClaimAndComplete(pagedRegistry)

            yield* runEmbedderLifecyclePass({
              workspaceId: fx.workspaceId,
              now: fx.now
            }).pipe(Effect.provideService(EmbeddingSourceRegistry, pagedRegistry))

            const [embedderRow] = yield* fx.db
              .select({ state: embedders.state })
              .from(embedders)
              .where(and(eq(embedders.id, newEmbedderId), inArray(embedders.state, ['active', 'backfilling'])))

            expect(embedderRow?.state).toBe('active')
          })
        )
      )
  )
})
