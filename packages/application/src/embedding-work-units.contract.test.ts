import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId, embedderSpaceKey } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  contextEmbeddings,
  embedders,
  embeddingSources,
  embeddingTurns,
  embeddingUsage,
  members,
  organizations,
  runnerReplicas,
  runners,
  teamMembers,
  teams,
  users,
  workspaceEmbedderSelection,
  workUnits
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import {
  cancelEmbeddingIn,
  claimEmbeddingIn,
  completeEmbeddingIn,
  enqueueQueryEmbeddingIn,
  makeEmbeddingSourceRegistry,
  type EmbeddingSourceReadResult
} from './embedding-work-units'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { replicaLooksFull } from './program-run/shared'
import { secretKeyringFrom } from './secret-keyring'
import { newTestKey } from './secret-keyring.fixture'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `ewu-${process.pid}-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const space3 = embedderSpaceKey({ model: 'fixture-embed-3', revision: 'v1', dimensions: 3 })

const spaceOther = embedderSpaceKey({ model: 'fixture-embed-other', revision: 'v1', dimensions: 3 })

type FixtureRecord = EmbeddingSourceReadResult

const requireDefined = <Value>(value: Value | undefined, label: string): Value => {
  if (value === undefined) throw new Error(`Expected ${label} to be defined`)

  return value
}

contract('Embedding Work Units on real Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const keyring = secretKeyringFrom(Redacted.make(newTestKey))
  const notifications = NotificationsPgLive.pipe(Layer.provide(client))
  const admission = TaskEventAdmissionLive.pipe(Layer.provide(Layer.merge(database, notifications)))
  const tasksLayer = TasksLive.pipe(Layer.provide(admission), Layer.provideMerge(client))

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      database,
      keyring,
      client,
      tasksLayer,
      ProgramRunStoreLive.pipe(Layer.provide(Layer.mergeAll(database, keyring, tasksLayer)))
    )
  )

  const fixtures = new Map<string, FixtureRecord>()

  const registry = makeEmbeddingSourceRegistry([
    {
      kind: 'fixture',
      read: (_tx, sourceId) => Effect.succeed(fixtures.get(sourceId) ?? { status: 'missing' })
    }
  ])

  const makeRunner = (workspaceId: string, label: string, options?: { ownerUserId?: string; teamId?: string }) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const now = toDate(wallClockMillis())
      const runnerId = `${prefix}-r-${label}-${createId().slice(0, 5)}`
      const hostId = `${runnerId}-host`
      const agentId = `${runnerId}-agent`
      const replicaId = `${runnerId}-rep`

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
        scopeKind:
          options?.ownerUserId !== undefined ? 'personal' : options?.teamId !== undefined ? 'team' : 'workspace',
        scopeTeamId: options?.teamId ?? null,
        ownerUserId: options?.ownerUserId ?? null,
        teamAccessMode: options?.teamId !== undefined ? null : 'all',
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

      return { runnerId, replicaId }
    })

  const makeWorkspaceWithEmbedder = (label: string, state: 'backfilling' | 'active' | 'retired' = 'active') =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const now = toDate(wallClockMillis())
      const workspaceId = `${prefix}-ws-${label}-${createId().slice(0, 5)}`
      const embedderId = `${prefix}-emb-${label}-${createId().slice(0, 5)}`

      yield* db.insert(organizations).values({
        id: workspaceId,
        name: `WS ${label}`,
        slug: workspaceId,
        createdAt: now
      })

      yield* db.insert(embedders).values({
        id: embedderId,
        workspaceId,
        spaceKey: space3,
        model: 'fixture-embed-3',
        revision: 'v1',
        dimensions: 3,
        state,
        createdBy: 'test-user',
        createdAt: now,
        updatedAt: now
      })

      yield* db.insert(workspaceEmbedderSelection).values({
        workspaceId,
        embedderId,
        savedBy: 'test-user',
        savedAt: now
      })

      return { workspaceId, embedderId }
    })

  const makeTeam = (workspaceId: string, label: string, visibility: 'workspace' | 'private' = 'workspace') =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const teamId = `${prefix}-t-${label}-${createId().slice(0, 5)}`

      yield* db.insert(teams).values({
        id: teamId,
        organizationId: workspaceId,
        name: `Team ${label}`,
        visibility,
        createdAt: toDate(wallClockMillis())
      })

      return teamId
    })

  const enqueueSource = (params: {
    workspaceId: string
    embedderId: string
    sourceId: string
    ownerTeamId: string | null
    status?: 'pending' | 'stale' | 'active' | 'failed'
    generation?: bigint
    enqueuedAt?: Date
    slices?: readonly { sliceKind: string; sliceId: string; contentHash: string; text: string }[]
    eligible?: boolean
    effectiveTeamId?: string | null
    missing?: boolean
  }) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb

      if (params.missing === true) {
        fixtures.delete(params.sourceId)
      } else {
        fixtures.set(params.sourceId, {
          status: 'found',
          effectiveTeamId: params.effectiveTeamId === undefined ? params.ownerTeamId : params.effectiveTeamId,
          eligible: params.eligible ?? true,
          parent: { parentType: 'fixture_parent', parentId: `p-${params.sourceId}` },
          slicerVersion: 'slicer-v2',
          slices: params.slices ?? [
            {
              sliceKind: 'body',
              sliceId: 's0',
              contentHash: `h-${params.sourceId}`,
              text: `SECRET_TEXT_${params.sourceId}`
            }
          ]
        })
      }

      yield* db.insert(embeddingSources).values({
        workspaceId: params.workspaceId,
        embedderId: params.embedderId,
        sourceType: 'fixture',
        sourceId: params.sourceId,
        parentType: 'fixture_parent',
        parentId: `p-${params.sourceId}`,
        ownerTeamId: params.ownerTeamId,
        status: params.status ?? 'pending',
        generation: params.generation ?? 1n,
        enqueuedAt: params.enqueuedAt ?? toDate(wallClockMillis())
      })
    })

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | ProgramRunStore>) =>
    Effect.promise(() => runtime.runPromise(effect))

  afterAll(() => runtime.dispose())

  it.effect(
    'serves query units first (oldest first), stores no source text, clears query text on settle/error/expire/cancel, and takes no capacity slot',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const { workspaceId, embedderId } = yield* makeWorkspaceWithEmbedder('qfirst')
          const { runnerId, replicaId } = yield* makeRunner(workspaceId, 'qfirst')
          const t0 = toDate('2026-12-31T10:00:00.000Z')
          const t1 = toDate('2026-12-31T10:01:00.000Z')

          yield* enqueueSource({ workspaceId, embedderId, sourceId: 'idx-1', ownerTeamId: null, enqueuedAt: t0 })

          const q1 = yield* db.transaction(tx =>
            enqueueQueryEmbeddingIn(tx, {
              workspaceId,
              teamId: null,
              embedderId,
              spaceKey: space3,
              query: 'sensitive query 1',
              now: t0
            })
          )

          const q2 = yield* db.transaction(tx =>
            enqueueQueryEmbeddingIn(tx, {
              workspaceId,
              teamId: null,
              embedderId,
              spaceKey: space3,
              query: 'sensitive query 2',
              now: t1
            })
          )

          // Runner with no spaces gets nothing.
          const none = yield* db.transaction(tx =>
            claimEmbeddingIn(
              tx,
              {
                runnerId,
                runnerReplicaId: replicaId,
                workspaceId,
                teamIds: [],
                wholeWorkspace: true,
                spaceKeys: [],
                maxInputs: 4,
                now: t1
              },
              registry
            )
          )

          expect(none.workUnit).toBeUndefined()

          // First claim gets oldest query unit (q1).
          const c1 = yield* db.transaction(tx =>
            claimEmbeddingIn(
              tx,
              {
                runnerId,
                runnerReplicaId: replicaId,
                workspaceId,
                teamIds: [],
                wholeWorkspace: true,
                spaceKeys: [space3],
                maxInputs: 4,
                now: t1
              },
              registry
            )
          )

          expect(c1.workUnit?.id).toBe(q1)
          expect(c1.workUnit?.purpose).toBe('query')
          expect(c1.workUnit?.query).toBe('sensitive query 1')

          // Active embedding unit has run_id = NULL, capacity_slot = NULL, and does NOT fill Run capacity slots.
          const [q1Row] = yield* db.select().from(workUnits).where(eq(workUnits.id, q1))
          expect(q1Row?.runId).toBeNull()
          expect(q1Row?.capacitySlot).toBeNull()
          expect(yield* replicaLooksFull(db, { runnerReplicaId: replicaId, pool: 'io' }, t1)).toBe(false)

          const c1Unit = requireDefined(c1.workUnit, 'c1.workUnit')

          // Settling q1 clears query text and records usage.
          const settled1 = yield* db.transaction(tx =>
            completeEmbeddingIn(tx, {
              unitId: q1,
              fencingToken: c1Unit.fencingToken,
              results: [{ sourceType: 'query', sourceId: q1, sliceId: 'q', vector: [1, 0, 0] }],
              refused: [],
              usage: { inputTokens: 12 },
              now: t1
            })
          )

          expect(settled1).toEqual({ settled: true, status: 'completed' })
          const [q1After] = yield* db.select().from(workUnits).where(eq(workUnits.id, q1))

          expect(q1After?.status).toBe('completed')
          expect(encodeJsonStringSync(q1After?.payloadJson ?? null)).not.toContain('sensitive query 1')

          // Cancel clears query text on q2.
          const canceled = yield* db.transaction(tx => cancelEmbeddingIn(tx, q2, t1))

          expect(canceled).toBe(true)
          const [q2After] = yield* db.select().from(workUnits).where(eq(workUnits.id, q2))

          expect(q2After?.status).toBe('canceled')
          expect(encodeJsonStringSync(q2After?.payloadJson ?? null)).not.toContain('sensitive query 2')

          // Now index unit is claimed, and its payload NEVER holds source text.
          const cIdx = yield* db.transaction(tx =>
            claimEmbeddingIn(
              tx,
              {
                runnerId,
                runnerReplicaId: replicaId,
                workspaceId,
                teamIds: [],
                wholeWorkspace: true,
                spaceKeys: [space3],
                maxInputs: 4,
                now: t1
              },
              registry
            )
          )

          const cIdxUnit = requireDefined(cIdx.workUnit, 'cIdx.workUnit')

          expect(cIdxUnit.purpose).toBe('index')
          expect(cIdxUnit.sources?.[0]?.slices[0]?.text).toBe('SECRET_TEXT_idx-1')

          const [idxUnit] = yield* db.select().from(workUnits).where(eq(workUnits.id, cIdxUnit.id))

          expect(idxUnit?.runId).toBeNull()
          expect(idxUnit?.capacitySlot).toBeNull()
          expect(encodeJsonStringSync(idxUnit?.payloadJson ?? null)).not.toContain('SECRET_TEXT_idx-1')

          // Check query usage row.
          const usageRows = yield* db
            .select()
            .from(embeddingUsage)
            .where(and(eq(embeddingUsage.embedderId, embedderId), eq(embeddingUsage.purpose, 'query')))

          expect(usageRows).toHaveLength(1)
          expect(usageRows[0]).toMatchObject({ day: '2026-12-31', requests: 1, inputTokens: 12, unreportedRequests: 0 })
        })
      )
  )

  it.effect('uses embedding_turns for fair Workspace ordering (never-claimed first)', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const wsA = yield* makeWorkspaceWithEmbedder('fair-a')
        const wsB = yield* makeWorkspaceWithEmbedder('fair-b')
        const { runnerId, replicaId } = yield* makeRunner(wsA.workspaceId, 'fair')
        const t0 = toDate('2026-12-31T10:00:00.000Z')
        const t1 = toDate('2026-12-31T10:01:00.000Z')
        const t2 = toDate('2026-12-31T10:02:00.000Z')

        yield* enqueueSource({
          workspaceId: wsA.workspaceId,
          embedderId: wsA.embedderId,
          sourceId: 'fa-1',
          ownerTeamId: null,
          enqueuedAt: t0
        })
        yield* enqueueSource({
          workspaceId: wsA.workspaceId,
          embedderId: wsA.embedderId,
          sourceId: 'fa-2',
          ownerTeamId: null,
          enqueuedAt: t1
        })
        yield* enqueueSource({
          workspaceId: wsB.workspaceId,
          embedderId: wsB.embedderId,
          sourceId: 'fb-1',
          ownerTeamId: null,
          enqueuedAt: t1
        })

        // Pre-seed wsA as recently claimed; wsB was never claimed -> wsB goes first!
        yield* db.insert(embeddingTurns).values({ workspaceId: wsA.workspaceId, lastClaimedAt: t0 })

        const claim1 = yield* db.transaction(tx =>
          claimEmbeddingIn(
            tx,
            {
              runnerId,
              runnerReplicaId: replicaId,
              workspaceId: wsA.workspaceId,
              workspaceIds: [wsA.workspaceId, wsB.workspaceId],
              teamIds: [],
              wholeWorkspace: true,
              spaceKeys: [space3],
              maxInputs: 1,
              now: t1
            },
            registry
          )
        )

        expect(claim1.workUnit?.workspaceId).toBe(wsB.workspaceId)

        // Now wsA has older lastClaimedAt (t0) than wsB (t1) -> wsA goes next!
        const claim2 = yield* db.transaction(tx =>
          claimEmbeddingIn(
            tx,
            {
              runnerId,
              runnerReplicaId: replicaId,
              workspaceId: wsA.workspaceId,
              workspaceIds: [wsA.workspaceId, wsB.workspaceId],
              teamIds: [],
              wholeWorkspace: true,
              spaceKeys: [space3],
              maxInputs: 1,
              now: t2
            },
            registry
          )
        )

        expect(claim2.workUnit?.workspaceId).toBe(wsA.workspaceId)
      })
    )
  )

  it.effect(
    'enforces TeamReach, one-Team-per-unit invariant, effective-team drift, missing/ineligible removal, and no empty unit',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const { workspaceId, embedderId } = yield* makeWorkspaceWithEmbedder('reach')
          const retired = yield* makeWorkspaceWithEmbedder('retired', 'retired')
          const teamA = yield* makeTeam(workspaceId, 'a')
          const teamB = yield* makeTeam(workspaceId, 'b')
          const privTeam = yield* makeTeam(workspaceId, 'priv', 'private')
          const ownerId = `${prefix}-owner`
          const outsiderId = `${prefix}-outsider`

          yield* db.insert(users).values([
            { id: ownerId, name: 'Owner', email: `${ownerId}@example.test` },
            { id: outsiderId, name: 'Outsider', email: `${outsiderId}@example.test` }
          ])
          yield* db.insert(members).values([
            {
              id: createId(),
              organizationId: workspaceId,
              userId: ownerId,
              role: 'member',
              createdAt: toDate(wallClockMillis())
            },
            {
              id: createId(),
              organizationId: workspaceId,
              userId: outsiderId,
              role: 'member',
              createdAt: toDate(wallClockMillis())
            }
          ])
          yield* db.insert(teamMembers).values({ id: createId(), teamId: privTeam, userId: ownerId })

          const wholeRunner = yield* makeRunner(workspaceId, 'whole')
          const teamARunner = yield* makeRunner(workspaceId, 'teamA', { teamId: teamA })
          const personalOutsider = yield* makeRunner(workspaceId, 'outsider', { ownerUserId: outsiderId })
          const t0 = toDate('2026-12-31T10:00:00.000Z')
          const t1 = toDate('2026-12-31T10:01:00.000Z')
          const t2 = toDate('2026-12-31T10:02:00.000Z')
          const t3 = toDate('2026-12-31T10:03:00.000Z')
          const t4 = toDate('2026-12-31T10:04:00.000Z')

          // Retired embedder source is never claimed.
          yield* enqueueSource({
            workspaceId: retired.workspaceId,
            embedderId: retired.embedderId,
            sourceId: 'ret-1',
            ownerTeamId: null
          })

          const retiredClaim = yield* db.transaction(tx =>
            claimEmbeddingIn(
              tx,
              {
                runnerId: wholeRunner.runnerId,
                runnerReplicaId: wholeRunner.replicaId,
                workspaceId: retired.workspaceId,
                teamIds: [],
                wholeWorkspace: true,
                spaceKeys: [space3],
                maxInputs: 4,
                now: t0
              },
              registry
            )
          )

          expect(retiredClaim.workUnit).toBeUndefined()

          // Only missing/ineligible sources -> removed and NO empty unit created.
          yield* enqueueSource({
            workspaceId,
            embedderId,
            sourceId: 'miss-1',
            ownerTeamId: teamA,
            missing: true,
            enqueuedAt: t0
          })
          yield* enqueueSource({
            workspaceId,
            embedderId,
            sourceId: 'inelig-1',
            ownerTeamId: teamA,
            eligible: false,
            enqueuedAt: t1
          })

          const emptyClaim = yield* db.transaction(tx =>
            claimEmbeddingIn(
              tx,
              {
                runnerId: teamARunner.runnerId,
                runnerReplicaId: teamARunner.replicaId,
                workspaceId,
                teamIds: [teamA],
                spaceKeys: [space3],
                maxInputs: 4,
                now: t1
              },
              registry
            )
          )

          expect(emptyClaim.workUnit).toBeUndefined()

          const remainingBad = yield* db
            .select()
            .from(embeddingSources)
            .where(eq(embeddingSources.embedderId, embedderId))

          expect(remainingBad).toHaveLength(0)

          // Personal outsider cannot see private Team or Workspace-owned (null) sources.
          yield* enqueueSource({ workspaceId, embedderId, sourceId: 'priv-1', ownerTeamId: privTeam, enqueuedAt: t0 })
          yield* enqueueSource({ workspaceId, embedderId, sourceId: 'ws-null-1', ownerTeamId: null, enqueuedAt: t1 })

          const outsiderClaim = yield* db.transaction(tx =>
            claimEmbeddingIn(
              tx,
              {
                runnerId: personalOutsider.runnerId,
                runnerReplicaId: personalOutsider.replicaId,
                workspaceId,
                teamIds: [],
                everyTeam: true,
                personalOwnerUserId: outsiderId,
                spaceKeys: [space3],
                maxInputs: 4,
                now: t2
              },
              registry
            )
          )

          expect(outsiderClaim.workUnit).toBeUndefined()

          // Mix of teamA, teamA drifted to teamB, teamB, and workspace-owned.
          yield* enqueueSource({ workspaceId, embedderId, sourceId: 'ta-good', ownerTeamId: teamA, enqueuedAt: t2 })
          yield* enqueueSource({
            workspaceId,
            embedderId,
            sourceId: 'ta-drifted',
            ownerTeamId: teamA,
            effectiveTeamId: teamB,
            enqueuedAt: t3
          })
          yield* enqueueSource({ workspaceId, embedderId, sourceId: 'ta-good-2', ownerTeamId: teamA, enqueuedAt: t4 })

          const mixedClaim = yield* db.transaction(tx =>
            claimEmbeddingIn(
              tx,
              {
                runnerId: teamARunner.runnerId,
                runnerReplicaId: teamARunner.replicaId,
                workspaceId,
                teamIds: [teamA],
                spaceKeys: [space3],
                maxInputs: 10,
                now: t4
              },
              registry
            )
          )

          expect(mixedClaim.workUnit?.teamId).toBe(teamA)
          expect(mixedClaim.workUnit?.sources?.map(s => s.sourceId)).toEqual(['ta-good', 'ta-good-2'])

          // Drifted source stays queued and unleased.
          const [driftedRow] = yield* db
            .select()
            .from(embeddingSources)
            .where(and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.sourceId, 'ta-drifted')))

          expect(driftedRow?.leaseWorkUnitId).toBeNull()
          expect(driftedRow?.status).toBe('pending')

          // Non-matching spaceKey gets nothing.
          const otherSpace = yield* db.transaction(tx =>
            claimEmbeddingIn(
              tx,
              {
                runnerId: wholeRunner.runnerId,
                runnerReplicaId: wholeRunner.replicaId,
                workspaceId,
                teamIds: [],
                wholeWorkspace: true,
                spaceKeys: [spaceOther],
                maxInputs: 4,
                now: t4
              },
              registry
            )
          )

          expect(otherSpace.workUnit).toBeUndefined()
        })
      )
  )

  it.effect('batches up to maxInputs slices and sends an oversized source alone', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const { workspaceId, embedderId } = yield* makeWorkspaceWithEmbedder('batch')
        const { runnerId, replicaId } = yield* makeRunner(workspaceId, 'batch')
        const t0 = toDate('2026-12-31T10:00:00.000Z')
        const t1 = toDate('2026-12-31T10:01:00.000Z')
        const t2 = toDate('2026-12-31T10:02:00.000Z')

        const makeSlices = (count: number, tag: string) =>
          Array.from({ length: count }, (_, i) => ({
            sliceKind: 'chunk',
            sliceId: `s${i}`,
            contentHash: `${tag}-${i}`,
            text: `text-${tag}-${i}`
          }))

        yield* enqueueSource({
          workspaceId,
          embedderId,
          sourceId: 'b-big',
          ownerTeamId: null,
          enqueuedAt: t0,
          slices: makeSlices(5, 'big')
        })
        yield* enqueueSource({
          workspaceId,
          embedderId,
          sourceId: 'b-s1',
          ownerTeamId: null,
          enqueuedAt: t1,
          slices: makeSlices(2, 's1')
        })
        yield* enqueueSource({
          workspaceId,
          embedderId,
          sourceId: 'b-s2',
          ownerTeamId: null,
          enqueuedAt: t2,
          slices: makeSlices(2, 's2')
        })

        // Oversized source goes alone even when maxInputs = 4.
        const first = yield* db.transaction(tx =>
          claimEmbeddingIn(
            tx,
            {
              runnerId,
              runnerReplicaId: replicaId,
              workspaceId,
              teamIds: [],
              wholeWorkspace: true,
              spaceKeys: [space3],
              maxInputs: 4,
              now: t2
            },
            registry
          )
        )

        expect(first.workUnit?.sources?.map(s => s.sourceId)).toEqual(['b-big'])
        expect(first.workUnit?.sources?.[0]?.slices).toHaveLength(5)

        // Remaining two fit together (2 + 2 = 4).
        const second = yield* db.transaction(tx =>
          claimEmbeddingIn(
            tx,
            {
              runnerId,
              runnerReplicaId: replicaId,
              workspaceId,
              teamIds: [],
              wholeWorkspace: true,
              spaceKeys: [space3],
              maxInputs: 4,
              now: t2
            },
            registry
          )
        )

        expect(second.workUnit?.sources?.map(s => s.sourceId)).toEqual(['b-s1', 'b-s2'])
      })
    )
  )

  it.effect(
    'handles fenced completion, replay no-op, deleted/bumped-generation drops, refused sources, dimension mismatch, usage accounting, error release, and expired-lease sweep',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const store = yield* ProgramRunStore
          const { workspaceId, embedderId } = yield* makeWorkspaceWithEmbedder('complete')
          const { runnerId, replicaId } = yield* makeRunner(workspaceId, 'complete')
          const t0 = toDate('2026-12-31T10:00:00.000Z')
          const t1 = toDate('2026-12-31T10:01:00.000Z')

          yield* enqueueSource({ workspaceId, embedderId, sourceId: 'c-ok', ownerTeamId: null, enqueuedAt: t0 })
          yield* enqueueSource({ workspaceId, embedderId, sourceId: 'c-del', ownerTeamId: null, enqueuedAt: t0 })
          yield* enqueueSource({ workspaceId, embedderId, sourceId: 'c-gen', ownerTeamId: null, enqueuedAt: t0 })
          yield* enqueueSource({ workspaceId, embedderId, sourceId: 'c-ref', ownerTeamId: null, enqueuedAt: t0 })

          const claim = yield* db.transaction(tx =>
            claimEmbeddingIn(
              tx,
              {
                runnerId,
                runnerReplicaId: replicaId,
                workspaceId,
                teamIds: [],
                wholeWorkspace: true,
                spaceKeys: [space3],
                maxInputs: 10,
                now: t0
              },
              registry
            )
          )

          const unit = requireDefined(claim.workUnit, 'claim.workUnit')

          expect(unit.sources).toHaveLength(4)

          // Mutate before completion: delete c-del, bump generation on c-gen.
          yield* db
            .delete(embeddingSources)
            .where(and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.sourceId, 'c-del')))
          yield* db
            .update(embeddingSources)
            .set({ generation: 2n })
            .where(and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.sourceId, 'c-gen')))

          // Wrong fencingToken is a no-op.
          const wrongFence = yield* db.transaction(tx =>
            completeEmbeddingIn(tx, {
              unitId: unit.id,
              fencingToken: 'wrong-token',
              results: [],
              refused: [],
              usage: null,
              now: t1
            })
          )

          expect(wrongFence).toEqual({ settled: false })

          // Valid completion with unreported usage (null).
          const ok = yield* db.transaction(tx =>
            completeEmbeddingIn(tx, {
              unitId: unit.id,
              fencingToken: unit.fencingToken,
              results: [
                { sourceType: 'fixture', sourceId: 'c-ok', sliceId: 's0', vector: [0.1, 0.2, 0.3] },
                { sourceType: 'fixture', sourceId: 'c-del', sliceId: 's0', vector: [0.4, 0.5, 0.6] },
                { sourceType: 'fixture', sourceId: 'c-gen', sliceId: 's0', vector: [0.7, 0.8, 0.9] }
              ],
              refused: [{ sourceType: 'fixture', sourceId: 'c-ref', reason: 'too noisy' }],
              usage: null,
              now: t1
            })
          )

          expect(ok).toEqual({ settled: true, status: 'completed' })

          // Replay is a no-op.
          const replay = yield* db.transaction(tx =>
            completeEmbeddingIn(tx, {
              unitId: unit.id,
              fencingToken: unit.fencingToken,
              results: [{ sourceType: 'fixture', sourceId: 'c-ok', sliceId: 's0', vector: [1, 1, 1] }],
              refused: [],
              usage: { inputTokens: 999 },
              now: t1
            })
          )

          expect(replay).toEqual({ settled: false })

          // Verify stored vectors: only c-ok!
          const stored = yield* db
            .select({ sourceId: contextEmbeddings.sourceId })
            .from(contextEmbeddings)
            .where(eq(contextEmbeddings.embedderId, embedderId))

          expect(stored.map(r => r.sourceId)).toEqual(['c-ok'])

          // Verify source statuses.
          const sourceRows = yield* db
            .select()
            .from(embeddingSources)
            .where(eq(embeddingSources.embedderId, embedderId))

          const byId = new Map(sourceRows.map(r => [r.sourceId, r]))
          expect(byId.get('c-ok')?.status).toBe('active')
          expect(byId.get('c-ok')?.leaseWorkUnitId).toBeNull()
          expect(byId.get('c-gen')?.status).toBe('pending')
          expect(byId.get('c-gen')?.leaseWorkUnitId).toBeNull()
          expect(byId.get('c-ref')?.status).toBe('failed')
          expect(byId.get('c-ref')?.error).toBe('too noisy')

          // Error release on c-gen returns it queued with no failure and leaves Embedder/Workspace untouched.
          const cErr = yield* db.transaction(tx =>
            claimEmbeddingIn(
              tx,
              {
                runnerId,
                runnerReplicaId: replicaId,
                workspaceId,
                teamIds: [],
                wholeWorkspace: true,
                spaceKeys: [space3],
                maxInputs: 4,
                now: t1
              },
              registry
            )
          )

          const cErrUnit = requireDefined(cErr.workUnit, 'cErr.workUnit')

          const errRes = yield* db.transaction(tx =>
            completeEmbeddingIn(tx, {
              unitId: cErrUnit.id,
              fencingToken: cErrUnit.fencingToken,
              results: [],
              refused: [],
              usage: null,
              error: { code: 'rate_limited', reason: '429' },
              now: t1
            })
          )

          expect(errRes).toEqual({ settled: true, status: 'failed', reason: 'rate_limited' })

          const [genAfterErr] = yield* db
            .select()
            .from(embeddingSources)
            .where(and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.sourceId, 'c-gen')))

          expect(genAfterErr?.status).toBe('pending')
          expect(genAfterErr?.error).toBeNull()
          expect(genAfterErr?.leaseWorkUnitId).toBeNull()

          const [embState] = yield* db.select().from(embedders).where(eq(embedders.id, embedderId))
          expect(embState?.state).toBe('active')

          const [wsSel] = yield* db
            .select()
            .from(workspaceEmbedderSelection)
            .where(eq(workspaceEmbedderSelection.workspaceId, workspaceId))

          expect(wsSel?.embedderId).toBe(embedderId)

          // Dimension mismatch fails the unit and leaves source queued with no vectors written.
          const cDim = yield* db.transaction(tx =>
            claimEmbeddingIn(
              tx,
              {
                runnerId,
                runnerReplicaId: replicaId,
                workspaceId,
                teamIds: [],
                wholeWorkspace: true,
                spaceKeys: [space3],
                maxInputs: 4,
                now: t1
              },
              registry
            )
          )

          const cDimUnit = requireDefined(cDim.workUnit, 'cDim.workUnit')

          const dimRes = yield* db.transaction(tx =>
            completeEmbeddingIn(tx, {
              unitId: cDimUnit.id,
              fencingToken: cDimUnit.fencingToken,
              results: [{ sourceType: 'fixture', sourceId: 'c-gen', sliceId: 's0', vector: [0.1, 0.2] }],
              refused: [],
              usage: { inputTokens: 7 },
              now: t1
            })
          )

          expect(dimRes).toEqual({ settled: true, status: 'failed', reason: 'dimension_mismatch' })

          const [genAfterDim] = yield* db
            .select()
            .from(embeddingSources)
            .where(and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.sourceId, 'c-gen')))

          expect(genAfterDim?.status).toBe('pending')
          expect(genAfterDim?.leaseWorkUnitId).toBeNull()

          // Usage totals: 3 index requests (2 unreported, 1 reported with 7 tokens).
          const usage = yield* db
            .select()
            .from(embeddingUsage)
            .where(and(eq(embeddingUsage.embedderId, embedderId), eq(embeddingUsage.purpose, 'index')))

          expect(usage[0]).toMatchObject({ day: '2026-12-31', requests: 3, inputTokens: 7, unreportedRequests: 2 })

          // Expired-lease sweep settles expired index & query units as failed, returns sources to queued, clears query text.
          const cExp = yield* db.transaction(tx =>
            claimEmbeddingIn(
              tx,
              {
                runnerId,
                runnerReplicaId: replicaId,
                workspaceId,
                teamIds: [],
                wholeWorkspace: true,
                spaceKeys: [space3],
                maxInputs: 4,
                leaseDurationSeconds: 10,
                now: t1
              },
              registry
            )
          )

          const qExpId = yield* db.transaction(tx =>
            enqueueQueryEmbeddingIn(tx, {
              workspaceId,
              teamId: null,
              embedderId,
              spaceKey: space3,
              query: 'expire me secret',
              now: t1
            })
          )

          const cQExp = yield* db.transaction(tx =>
            claimEmbeddingIn(
              tx,
              {
                runnerId,
                runnerReplicaId: replicaId,
                workspaceId,
                teamIds: [],
                wholeWorkspace: true,
                spaceKeys: [space3],
                maxInputs: 4,
                leaseDurationSeconds: 10,
                now: t1
              },
              registry
            )
          )

          expect(cQExp.workUnit?.id).toBe(qExpId)

          const later = toDate('2026-12-31T10:05:00.000Z')
          const swept = yield* store.reofferExpiredLeases(later)
          expect(swept).toBeGreaterThanOrEqual(2)

          const cExpUnit = requireDefined(cExp.workUnit, 'cExp.workUnit')
          const [expIdxRow] = yield* db.select().from(workUnits).where(eq(workUnits.id, cExpUnit.id))

          expect(expIdxRow?.status).toBe('failed')

          const [genAfterExp] = yield* db
            .select()
            .from(embeddingSources)
            .where(and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.sourceId, 'c-gen')))

          expect(genAfterExp?.leaseWorkUnitId).toBeNull()

          const [expQRow] = yield* db.select().from(workUnits).where(eq(workUnits.id, qExpId))

          expect(expQRow?.status).toBe('failed')
          expect(encodeJsonStringSync(expQRow?.payloadJson ?? null)).not.toContain('expire me secret')

          // Late completion after expiry is a no-op.
          const late = yield* db.transaction(tx =>
            completeEmbeddingIn(tx, {
              unitId: cExpUnit.id,
              fencingToken: cExpUnit.fencingToken,
              results: [{ sourceType: 'fixture', sourceId: 'c-gen', sliceId: 's0', vector: [1, 2, 3] }],
              refused: [],
              usage: { inputTokens: 100 },
              now: later
            })
          )

          expect(late).toEqual({ settled: false })
        })
      )
  )
})
