import { afterAll, describe, expect, it } from '@effect/vitest'
import { makeEmbeddingLaneState, superviseEmbeddingLane } from '@kitman/agent-runtime/embedding-lane'
import { makeReplicaSignals } from '@kitman/agent-runtime/runner-replica'
import { createId, embedderSpaceKey, type EmbeddingClaimInput, type EmbeddingCompleteInput } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  embedders,
  embeddingUsage,
  members,
  organizations,
  runnerEmbedderReports,
  runnerReplicas,
  runners,
  runnerTeamGrants,
  runs,
  teamMembers,
  teams,
  users,
  workUnits
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { WorkAvailable } from '@kitman/live/rpc/runner'
import { and, eq } from 'drizzle-orm'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { Client } from 'pg'
import { KitmanDb, KitmanDbLive } from './db'
import { embeddingWorkUnitsStore, makeEmbeddingSourceRegistry, makeQueryEmbeddingWaiters } from './embedding-work-units'
import { replicaLooksFull } from './program-run/shared'
import { makeQueryEmbedding, QueryEmbeddingWait, type QueryEmbeddingActor } from './query-embedding'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `qe-${process.pid}-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const space3 = embedderSpaceKey({ model: 'qe-embed-3', revision: 'v1', dimensions: 3 })

const spaceOther = embedderSpaceKey({ model: 'qe-embed-other', revision: 'v1', dimensions: 3 })

const humanActor: QueryEmbeddingActor = {
  actorType: 'human',
  actorId: `${prefix}-actor`
}

const requireDefined = <Value>(value: Value | undefined, label: string): Value => {
  if (value === undefined) throw new Error(`Expected ${label} to be defined`)

  return value
}

contract('QueryEmbedding on real Postgres (KIT-878)', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const runtime = ManagedRuntime.make(Layer.mergeAll(database, client))
  const emptyRegistry = makeEmbeddingSourceRegistry([])

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb>) => Effect.promise(() => runtime.runPromise(effect))

  const makeWorkspace = (label: string, embedderState?: 'active' | 'backfilling') =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const now = toDate(wallClockMillis())
      const workspaceId = `${prefix}-ws-${label}-${createId().slice(0, 5)}`

      yield* db.insert(organizations).values({
        id: workspaceId,
        name: `QE WS ${label}`,
        slug: workspaceId,
        createdAt: now
      })

      let embedderId: string | undefined

      if (embedderState !== undefined) {
        embedderId = `${prefix}-emb-${label}-${createId().slice(0, 5)}`
        yield* db.insert(embedders).values({
          id: embedderId,
          workspaceId,
          spaceKey: space3,
          model: 'qe-embed-3',
          revision: 'v1',
          dimensions: 3,
          state: embedderState,
          createdBy: humanActor.actorId,
          createdAt: now,
          updatedAt: now
        })
      }

      return { workspaceId, embedderId, now }
    })

  const makeUser = (label: string, workspaceId?: string) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const now = toDate(wallClockMillis())
      const userId = `${prefix}-u-${label}-${createId().slice(0, 5)}`

      yield* db.insert(users).values({
        id: userId,
        name: `User ${label}`,
        email: `${userId}@example.test`
      })

      if (workspaceId !== undefined) {
        yield* db.insert(members).values({
          id: createId(),
          organizationId: workspaceId,
          userId,
          role: 'member',
          createdAt: now
        })
      }

      return userId
    })

  const makeTeam = (
    workspaceId: string,
    label: string,
    options?: {
      readonly visibility?: 'workspace' | 'private'
      readonly embeddingOptedOut?: boolean
      readonly memberUserIds?: readonly string[]
    }
  ) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const now = toDate(wallClockMillis())
      const teamId = `${prefix}-team-${label}-${createId().slice(0, 5)}`

      yield* db.insert(teams).values({
        id: teamId,
        name: `Team ${label}`,
        organizationId: workspaceId,
        visibility: options?.visibility ?? 'workspace',
        embeddingOptedOut: options?.embeddingOptedOut ?? false,
        createdAt: now,
        updatedAt: now
      })

      for (const userId of options?.memberUserIds ?? []) {
        yield* db.insert(teamMembers).values({
          id: createId(),
          teamId,
          userId,
          createdAt: now
        })
      }

      return teamId
    })

  const makeRunner = (
    workspaceId: string,
    label: string,
    options?: {
      readonly scopeKind?: 'workspace' | 'team' | 'personal'
      readonly scopeTeamId?: string | null
      readonly teamAccessMode?: 'all' | 'selected' | null
      readonly ownerUserId?: string | null
      readonly role?: 'deploy' | null
      readonly grantedTeamIds?: readonly string[]
      readonly status?: 'active' | 'disabled'
      readonly drainState?: 'accepting' | 'draining'
      readonly healthStatus?: 'healthy' | 'degraded' | 'unhealthy'
      readonly heartbeatAt?: Date
      readonly report?: {
        readonly spaceKey: string
        readonly status: 'available' | 'unavailable'
        readonly model?: string
        readonly revision?: string
        readonly dimensions?: number
        readonly maxInputs?: number
      } | null
      readonly ioConcurrency?: number
      readonly computeConcurrency?: number
    }
  ) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const now = toDate(wallClockMillis())
      const heartbeatAt = options?.heartbeatAt ?? now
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

      const scopeKind = options?.scopeKind ?? 'workspace'

      const teamAccessMode =
        options?.teamAccessMode === undefined ? (scopeKind === 'team' ? null : 'all') : options.teamAccessMode

      yield* db.insert(runners).values({
        id: runnerId,
        workspaceId,
        agentIdentityId: agentId,
        name: `Runner ${label}`,
        scopeKind,
        scopeTeamId: options?.scopeTeamId ?? null,
        ownerUserId: options?.ownerUserId ?? null,
        teamAccessMode,
        role: options?.role ?? null,
        status: options?.status ?? 'active',
        capabilitiesJson: {
          harnesses: [],
          configWriters: [],
          sandboxBackends: [],
          deliveryTools: [],
          bun: { available: true },
          secretProviderTypes: []
        },
        lastHeartbeatAt: heartbeatAt,
        createdAt: now,
        updatedAt: now
      })

      yield* db.insert(runnerReplicas).values({
        id: replicaId,
        workspaceId,
        runnerId,
        name: 'primary',
        status: 'active',
        healthStatus: options?.healthStatus ?? 'healthy',
        drainState: options?.drainState ?? 'accepting',
        capacityJson: {
          ioConcurrency: options?.ioConcurrency ?? 1,
          computeConcurrency: options?.computeConcurrency ?? 1
        },
        lastHeartbeatAt: heartbeatAt,
        createdAt: now,
        updatedAt: now
      })

      for (const teamId of options?.grantedTeamIds ?? []) {
        yield* db.insert(runnerTeamGrants).values({
          id: createId(),
          runnerId,
          teamId,
          workspaceId,
          createdAt: now
        })
      }

      if (options?.report !== null) {
        const report = options?.report ?? { spaceKey: space3, status: 'available' as const }
        yield* db.insert(runnerEmbedderReports).values({
          id: createId(),
          replicaId,
          workspaceId,
          spaceKey: report.spaceKey,
          model: report.model ?? 'qe-embed-3',
          revision: report.revision ?? 'v1',
          dimensions: report.dimensions ?? 3,
          maxInputs: report.maxInputs ?? 16,
          routeKind: 'runner_host',
          routeHost: '127.0.0.1',
          status: report.status,
          reportedAt: now
        })
      }

      return {
        runnerId,
        replicaId,
        scopeKind,
        scopeTeamId: options?.scopeTeamId ?? null,
        teamAccessMode,
        ownerUserId: options?.ownerUserId ?? null
      }
    })

  afterAll(() => runtime.dispose())

  it.effect('uses a 5-second default QueryEmbeddingWait', () =>
    Effect.sync(() => {
      expect(Duration.toMillis(QueryEmbeddingWait)).toBe(5_000)
    })
  )

  it.effect(
    'acceptance 1: with a stub Runner online, returns a vector, clears query text, emits work signal, and records usage with purpose query',
    () =>
      run(
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const { workspaceId, embedderId } = yield* makeWorkspace('happy', 'active')
            const activeEmbedderId = requireDefined(embedderId, 'embedderId')
            const runner = yield* makeRunner(workspaceId, 'happy')
            const waiters = makeQueryEmbeddingWaiters()
            const store = embeddingWorkUnitsStore(db, emptyRegistry, waiters)

            // Verify the existing Postgres work_units_work_signal trigger fires kitman_work_signal_fanout.
            const listener = new Client({ connectionString: testPostgresUrl })
            const notifications: string[] = []
            const notified = yield* Deferred.make<string>()

            yield* Effect.acquireRelease(
              Effect.promise(() =>
                listener.connect().then(() => {
                  listener.on('notification', msg => {
                    if (msg.channel === 'kitman_work_signal_fanout' && msg.payload !== undefined) {
                      notifications.push(msg.payload)

                      if (msg.payload.includes(workspaceId)) {
                        Deferred.doneUnsafe(notified, Exit.succeed(msg.payload))
                      }
                    }
                  })

                  return listener.query('LISTEN kitman_work_signal_fanout')
                })
              ),
              () => Effect.promise(() => listener.end()).pipe(Effect.ignore)
            )

            const queryEmbedding = makeQueryEmbedding({
              db,
              waiters,
              wake: {
                wake: signal =>
                  Effect.gen(function* () {
                    expect(signal.workspaceId).toBe(workspaceId)
                    expect(signal.teamId).toBeNull()
                    expect(signal.spaceKey).toBe(space3)
                    expect(signal.runnerIds).toContain(runner.runnerId)

                    const claimed = yield* store.claimEmbedding({
                      workspaceId,
                      runnerId: runner.runnerId,
                      runnerReplicaId: runner.replicaId,
                      spaceKeys: [space3],
                      maxInputs: 4,
                      wholeWorkspace: true,
                      everyTeam: true,
                      teamIds: []
                    })

                    const unit = requireDefined(claimed.workUnit, 'claimed.workUnit')

                    expect(unit.id).toBe(signal.workUnitId)
                    expect(unit.purpose).toBe('query')
                    expect(unit.query).toBe('find similar architecture notes')

                    const completed = yield* store.completeEmbedding({
                      unitId: unit.id,
                      fencingToken: unit.fencingToken,
                      runnerId: runner.runnerId,
                      results: [
                        { sourceType: 'query', sourceId: unit.id, sliceId: 'query', vector: [0.25, 0.5, 0.75] }
                      ],
                      refused: [],
                      usage: { inputTokens: 7 }
                    })

                    expect(completed).toEqual({ settled: true, status: 'completed' })
                  }).pipe(Effect.orDie)
              }
            })

            const result = yield* queryEmbedding.embed({
              actor: humanActor,
              workspaceId,
              scope: 'workspace',
              text: 'find similar architecture notes'
            })

            expect(result).toEqual({
              ok: true,
              vector: [0.25, 0.5, 0.75],
              embedderId: activeEmbedderId,
              spaceKey: space3,
              dimensions: 3,
              unitId: expect.any(String)
            })

            if (!result.ok) return

            const signalPayload = yield* Effect.timeoutOption(Deferred.await(notified), Duration.seconds(2))

            expect(signalPayload._tag).toBe('Some')

            const [unitRow] = yield* db.select().from(workUnits).where(eq(workUnits.id, result.unitId))

            expect(unitRow?.status).toBe('completed')
            expect(unitRow?.runId).toBeNull()
            expect(unitRow?.capacitySlot).toBeNull()
            expect(encodeJsonStringSync(unitRow?.payloadJson ?? null)).not.toContain('find similar architecture notes')

            const usageRows = yield* db
              .select()
              .from(embeddingUsage)
              .where(and(eq(embeddingUsage.embedderId, activeEmbedderId), eq(embeddingUsage.purpose, 'query')))

            expect(usageRows).toHaveLength(1)
            expect(usageRows[0]?.requests).toBe(1)
            expect(usageRows[0]?.inputTokens).toBe(7)
          })
        )
      )
  )

  it.effect('acceptance 2a: returns no_embedder or no_runner immediately and creates no unit when unavailable', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const waiters = makeQueryEmbeddingWaiters()
        const queryEmbedding = makeQueryEmbedding({ db, waiters, wait: Duration.seconds(5) })

        // No active embedder at all.
        const wsNone = yield* makeWorkspace('no-emb')

        const noEmbResult = yield* queryEmbedding.embed({
          actor: humanActor,
          workspaceId: wsNone.workspaceId,
          scope: 'workspace',
          text: 'hello'
        })

        expect(noEmbResult).toEqual({ ok: false, reason: 'no_embedder' })
        expect(yield* db.select().from(workUnits).where(eq(workUnits.workspaceId, wsNone.workspaceId))).toHaveLength(0)

        // Only a backfilling embedder is not active yet.
        const wsBackfill = yield* makeWorkspace('backfilling', 'backfilling')
        yield* makeRunner(wsBackfill.workspaceId, 'bf')

        const bfResult = yield* queryEmbedding.embed({
          actor: humanActor,
          workspaceId: wsBackfill.workspaceId,
          scope: 'workspace',
          text: 'hello'
        })

        expect(bfResult).toEqual({ ok: false, reason: 'no_embedder' })
        expect(
          yield* db.select().from(workUnits).where(eq(workUnits.workspaceId, wsBackfill.workspaceId))
        ).toHaveLength(0)

        // Active embedder, but no capable online Runner reporting the space.
        const wsNoRunner = yield* makeWorkspace('no-runner', 'active')
        const staleAt = toDate(wallClockMillis() - 10 * 60_000)

        yield* makeRunner(wsNoRunner.workspaceId, 'offline', { heartbeatAt: staleAt })
        yield* makeRunner(wsNoRunner.workspaceId, 'unavailable', {
          report: { spaceKey: space3, status: 'unavailable' }
        })
        yield* makeRunner(wsNoRunner.workspaceId, 'wrong-space', {
          report: { spaceKey: spaceOther, status: 'available' }
        })
        yield* makeRunner(wsNoRunner.workspaceId, 'draining', { drainState: 'draining' })
        yield* makeRunner(wsNoRunner.workspaceId, 'deploy-role', { role: 'deploy' })

        const startedAt = wallClockMillis()

        const noRunnerResult = yield* queryEmbedding.embed({
          actor: humanActor,
          workspaceId: wsNoRunner.workspaceId,
          scope: 'workspace',
          text: 'do not store me'
        })

        const elapsedMs = wallClockMillis() - startedAt

        expect(noRunnerResult).toEqual({ ok: false, reason: 'no_runner' })
        expect(elapsedMs).toBeLessThan(1_500)
        expect(
          yield* db.select().from(workUnits).where(eq(workUnits.workspaceId, wsNoRunner.workspaceId))
        ).toHaveLength(0)
      })
    )
  )

  it.effect(
    'acceptance 2b: with a Runner that never completes, returns timed_out, cancels the unit, and clears its text',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const { workspaceId } = yield* makeWorkspace('timeout', 'active')
          const runner = yield* makeRunner(workspaceId, 'slow')
          const waiters = makeQueryEmbeddingWaiters()
          const store = embeddingWorkUnitsStore(db, emptyRegistry, waiters)
          let createdUnitId = ''

          const queryEmbedding = makeQueryEmbedding({
            db,
            waiters,
            wait: Duration.millis(120),
            wake: {
              wake: signal =>
                Effect.gen(function* () {
                  createdUnitId = signal.workUnitId
                  // Claim the unit so we verify cancel clears lease AND query text.
                  yield* store.claimEmbedding({
                    workspaceId,
                    runnerId: runner.runnerId,
                    runnerReplicaId: runner.replicaId,
                    spaceKeys: [space3],
                    maxInputs: 4,
                    wholeWorkspace: true,
                    everyTeam: true,
                    teamIds: []
                  })
                }).pipe(Effect.orDie)
            }
          })

          const result = yield* queryEmbedding.embed({
            actor: humanActor,
            workspaceId,
            scope: 'workspace',
            text: 'secret timed out query text'
          })

          expect(result).toEqual({ ok: false, reason: 'timed_out' })
          expect(createdUnitId).not.toBe('')

          const [row] = yield* db.select().from(workUnits).where(eq(workUnits.id, createdUnitId))
          expect(row?.status).toBe('canceled')
          expect(row?.leaseId).toBeNull()
          expect(encodeJsonStringSync(row?.payloadJson ?? null)).not.toContain('secret timed out query text')
        })
      )
  )

  it.effect('clears query text and cancels the unit when the waiting fiber is interrupted', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const { workspaceId } = yield* makeWorkspace('interrupt', 'active')
        yield* makeRunner(workspaceId, 'int')
        const waiters = makeQueryEmbeddingWaiters()
        const woken = yield* Deferred.make<string>()

        const queryEmbedding = makeQueryEmbedding({
          db,
          waiters,
          wait: Duration.seconds(5),
          wake: {
            wake: signal => Deferred.succeed(woken, signal.workUnitId).pipe(Effect.asVoid)
          }
        })

        const fiber = yield* Effect.forkChild(
          queryEmbedding.embed({
            actor: humanActor,
            workspaceId,
            scope: 'workspace',
            text: 'secret interrupted query text'
          })
        )

        const unitId = yield* Deferred.await(woken)
        yield* Fiber.interrupt(fiber)

        const [row] = yield* db.select().from(workUnits).where(eq(workUnits.id, unitId))
        expect(row?.status).toBe('canceled')
        expect(encodeJsonStringSync(row?.payloadJson ?? null)).not.toContain('secret interrupted query text')
      })
    )
  )

  it.effect('returns no_runner and clears text when a Runner completes a query unit with invalid (empty) results', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const { workspaceId, embedderId } = yield* makeWorkspace('invalid-res', 'active')
        const activeEmbedderId = requireDefined(embedderId, 'embedderId')
        const runner = yield* makeRunner(workspaceId, 'invalid-res')
        const waiters = makeQueryEmbeddingWaiters()
        const store = embeddingWorkUnitsStore(db, emptyRegistry, waiters)
        let createdUnitId = ''

        const queryEmbedding = makeQueryEmbedding({
          db,
          waiters,
          wake: {
            wake: signal =>
              Effect.gen(function* () {
                createdUnitId = signal.workUnitId

                const claimed = yield* store.claimEmbedding({
                  workspaceId,
                  runnerId: runner.runnerId,
                  runnerReplicaId: runner.replicaId,
                  spaceKeys: [space3],
                  maxInputs: 4,
                  wholeWorkspace: true,
                  everyTeam: true,
                  teamIds: []
                })

                const unit = requireDefined(claimed.workUnit, 'claimed.workUnit')

                const settled = yield* store.completeEmbedding({
                  unitId: unit.id,
                  fencingToken: unit.fencingToken,
                  runnerId: runner.runnerId,
                  results: [],
                  refused: [],
                  usage: { inputTokens: 2 }
                })

                expect(settled).toEqual({ settled: true, status: 'failed', reason: 'invalid_query_result' })
              }).pipe(Effect.orDie)
          }
        })

        const result = yield* queryEmbedding.embed({
          actor: humanActor,
          workspaceId,
          scope: 'workspace',
          text: 'secret invalid result query'
        })

        expect(result).toEqual({ ok: false, reason: 'no_runner' })

        const [row] = yield* db.select().from(workUnits).where(eq(workUnits.id, createdUnitId))
        expect(row?.status).toBe('failed')
        expect(encodeJsonStringSync(row?.payloadJson ?? null)).not.toContain('secret invalid result query')

        const usageRows = yield* db
          .select()
          .from(embeddingUsage)
          .where(and(eq(embeddingUsage.embedderId, activeEmbedderId), eq(embeddingUsage.purpose, 'query')))

        expect(usageRows[0]?.inputTokens).toBe(2)
      })
    )
  )

  it.effect(
    'acceptance 3: an opted-out Private Team (and missing/cross-workspace Team) returns opted_out and creates no unit',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const { workspaceId } = yield* makeWorkspace('optout', 'active')
          const otherWs = yield* makeWorkspace('optout-other', 'active')
          const memberUserId = yield* makeUser('optout-member')

          const privateOptedOutTeamId = yield* makeTeam(workspaceId, 'private-out', {
            visibility: 'private',
            embeddingOptedOut: true,
            memberUserIds: [memberUserId]
          })

          const otherWsTeamId = yield* makeTeam(otherWs.workspaceId, 'other-ws-team')
          yield* makeRunner(workspaceId, 'optout-ws-all')

          const waiters = makeQueryEmbeddingWaiters()
          let woke = false

          const queryEmbedding = makeQueryEmbedding({
            db,
            waiters,
            wake: {
              wake: () =>
                Effect.sync(() => {
                  woke = true
                })
            }
          })

          const optedOutResult = yield* queryEmbedding.embed({
            actor: humanActor,
            workspaceId,
            scope: { teamId: privateOptedOutTeamId },
            text: 'private opted out secret'
          })

          expect(optedOutResult).toEqual({ ok: false, reason: 'opted_out' })

          const crossWsResult = yield* queryEmbedding.embed({
            actor: humanActor,
            workspaceId,
            scope: { teamId: otherWsTeamId },
            text: 'cross workspace secret'
          })

          expect(crossWsResult).toEqual({ ok: false, reason: 'opted_out' })

          const missingTeamResult = yield* queryEmbedding.embed({
            actor: humanActor,
            workspaceId,
            scope: { teamId: 'nonexistent-team' },
            text: 'missing team secret'
          })

          expect(missingTeamResult).toEqual({ ok: false, reason: 'opted_out' })

          expect(woke).toBe(false)
          expect(yield* db.select().from(workUnits).where(eq(workUnits.workspaceId, workspaceId))).toHaveLength(0)
        })
      )
  )

  it.effect('acceptance 4: a Team-scoped query is never claimed by a Runner not allowed for that Team', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const { workspaceId } = yield* makeWorkspace('team-acl', 'active')
        const memberUserId = yield* makeUser('acl-member', workspaceId)
        const outsiderUserId = yield* makeUser('acl-outsider', workspaceId)

        const targetTeamId = yield* makeTeam(workspaceId, 'target-private', {
          visibility: 'private',
          embeddingOptedOut: false,
          memberUserIds: [memberUserId]
        })

        const otherTeamId = yield* makeTeam(workspaceId, 'other', {
          visibility: 'workspace'
        })

        const otherTeamRunner = yield* makeRunner(workspaceId, 'other-team', {
          scopeKind: 'team',
          scopeTeamId: otherTeamId
        })

        const selectedNoGrantRunner = yield* makeRunner(workspaceId, 'selected-nogrant', {
          scopeKind: 'workspace',
          teamAccessMode: 'selected',
          grantedTeamIds: [otherTeamId]
        })

        const outsiderPersonalRunner = yield* makeRunner(workspaceId, 'outsider-personal', {
          scopeKind: 'personal',
          teamAccessMode: 'all',
          ownerUserId: outsiderUserId
        })

        const waiters = makeQueryEmbeddingWaiters()
        const store = embeddingWorkUnitsStore(db, emptyRegistry, waiters)

        // With ONLY disallowed Runners online:
        // - Team-scoped query returns no_runner and creates NO unit.
        // - Workspace-scoped query also returns no_runner (none has wholeWorkspace).
        const queryEmbeddingNoAllowed = makeQueryEmbedding({ db, waiters })

        expect(
          yield* queryEmbeddingNoAllowed.embed({
            actor: humanActor,
            workspaceId,
            scope: { teamId: targetTeamId },
            text: 'team secret no allowed'
          })
        ).toEqual({ ok: false, reason: 'no_runner' })

        expect(
          yield* queryEmbeddingNoAllowed.embed({
            actor: humanActor,
            workspaceId,
            scope: 'workspace',
            text: 'workspace query no whole-ws runner'
          })
        ).toEqual({ ok: false, reason: 'no_runner' })

        expect(yield* db.select().from(workUnits).where(eq(workUnits.workspaceId, workspaceId))).toHaveLength(0)

        // Now bring an allowed Team-scoped Runner online.
        const allowedTeamRunner = yield* makeRunner(workspaceId, 'allowed-team', {
          scopeKind: 'team',
          scopeTeamId: targetTeamId
        })

        const queryEmbedding = makeQueryEmbedding({
          db,
          waiters,
          wake: {
            wake: signal =>
              Effect.gen(function* () {
                expect(signal.teamId).toBe(targetTeamId)
                expect(signal.runnerIds).toEqual([allowedTeamRunner.runnerId])

                // Every disallowed Runner tries to claim and receives nothing.
                const fromOtherTeam = yield* store.claimEmbedding({
                  workspaceId,
                  runnerId: otherTeamRunner.runnerId,
                  runnerReplicaId: otherTeamRunner.replicaId,
                  spaceKeys: [space3],
                  maxInputs: 4,
                  wholeWorkspace: false,
                  everyTeam: false,
                  teamIds: [otherTeamId]
                })

                expect(fromOtherTeam.workUnit).toBeUndefined()

                const fromSelected = yield* store.claimEmbedding({
                  workspaceId,
                  runnerId: selectedNoGrantRunner.runnerId,
                  runnerReplicaId: selectedNoGrantRunner.replicaId,
                  spaceKeys: [space3],
                  maxInputs: 4,
                  wholeWorkspace: false,
                  everyTeam: false,
                  teamIds: [otherTeamId]
                })

                expect(fromSelected.workUnit).toBeUndefined()

                const fromOutsiderPersonal = yield* store.claimEmbedding({
                  workspaceId,
                  runnerId: outsiderPersonalRunner.runnerId,
                  runnerReplicaId: outsiderPersonalRunner.replicaId,
                  spaceKeys: [space3],
                  maxInputs: 4,
                  wholeWorkspace: false,
                  everyTeam: true,
                  teamIds: [],
                  personalOwnerUserId: outsiderUserId
                })

                expect(fromOutsiderPersonal.workUnit).toBeUndefined()

                // Allowed Team Runner claims and completes.
                const fromAllowed = yield* store.claimEmbedding({
                  workspaceId,
                  runnerId: allowedTeamRunner.runnerId,
                  runnerReplicaId: allowedTeamRunner.replicaId,
                  spaceKeys: [space3],
                  maxInputs: 4,
                  wholeWorkspace: false,
                  everyTeam: false,
                  teamIds: [targetTeamId]
                })

                const unit = requireDefined(fromAllowed.workUnit, 'fromAllowed.workUnit')
                expect(unit.teamId).toBe(targetTeamId)

                yield* store.completeEmbedding({
                  unitId: unit.id,
                  fencingToken: unit.fencingToken,
                  runnerId: allowedTeamRunner.runnerId,
                  results: [{ sourceType: 'query', sourceId: unit.id, sliceId: 'query', vector: [1, 0, 0] }],
                  refused: [],
                  usage: { inputTokens: 4 }
                })
              }).pipe(Effect.orDie)
          }
        })

        const result = yield* queryEmbedding.embed({
          actor: humanActor,
          workspaceId,
          scope: { teamId: targetTeamId },
          text: 'team secret allowed'
        })

        expect(result.ok).toBe(true)

        if (result.ok) {
          expect(result.vector).toEqual([1, 0, 0])
          const [row] = yield* db.select().from(workUnits).where(eq(workUnits.id, result.unitId))
          expect(row?.teamId).toBe(targetTeamId)
        }
      })
    )
  )

  it.effect(
    'acceptance 5: a Loop program occupying a Runner only Run slot gets its query embedded by that same Runner',
    () =>
      run(
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const { workspaceId, embedderId, now } = yield* makeWorkspace('single-slot', 'active')
            const activeEmbedderId = requireDefined(embedderId, 'embedderId')

            const runner = yield* makeRunner(workspaceId, 'single-slot', {
              ioConcurrency: 1,
              computeConcurrency: 0
            })

            // Occupy the Runner's ONLY Run capacity slot (`io`) with an active Loop orchestration Work Unit.
            const runId = `${prefix}-run-${createId().slice(0, 5)}`
            const orchUnitId = `${prefix}-orch-${createId().slice(0, 5)}`
            const orchLeaseId = createId()

            yield* db.insert(runs).values({
              id: runId,
              workspaceId,
              loopId: 'fixture-loop',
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
              id: orchUnitId,
              workspaceId,
              teamId: null,
              runId,
              kind: 'orchestration',
              resourceClass: 'io',
              status: 'active',
              payloadJson: {},
              leaseOwnerId: runner.runnerId,
              leaseRunnerReplicaId: runner.replicaId,
              leaseId: orchLeaseId,
              fencingToken: 'fencing-orch-1',
              capacitySlot: 'io',
              leaseExpiresAt: toDate(now.getTime() + 60_000),
              lastHeartbeatAt: now,
              createdAt: now,
              updatedAt: now
            })

            // Confirm the Runner's sole Run slot is completely full.
            expect(yield* replicaLooksFull(db, { runnerReplicaId: runner.replicaId, pool: 'io' }, now)).toBe(true)

            // Start KIT-870's real `superviseEmbeddingLane` on that SAME Runner replica with a stub HTTP embeddings client.
            const httpClient = HttpClient.make(request =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(
                    JSON.stringify({
                      data: [{ index: 0, embedding: [0.1, 0.2, 0.7] }],
                      usage: { prompt_tokens: 9 }
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } }
                  )
                )
              )
            )

            const laneState = makeEmbeddingLaneState({ httpClient })
            laneState.updateFromDetection([
              {
                entry: {
                  label: 'local-stub',
                  endpoint: 'http://127.0.0.1:1',
                  embeddingsUrl: 'http://127.0.0.1:1/v1/embeddings',
                  model: 'qe-embed-3',
                  revision: 'v1',
                  maxInputs: 8,
                  route: { kind: 'runner_host', host: '127.0.0.1' }
                },
                report: {
                  spaceKey: space3,
                  model: 'qe-embed-3',
                  revision: 'v1',
                  dimensions: 3,
                  maxInputs: 8,
                  route: { kind: 'runner_host', host: '127.0.0.1' },
                  status: 'available'
                }
              }
            ])

            const signals = yield* makeReplicaSignals
            const waiters = makeQueryEmbeddingWaiters()
            const store = embeddingWorkUnitsStore(db, emptyRegistry, waiters)

            yield* Effect.forkScoped(
              superviseEmbeddingLane({
                runnerReplicaId: runner.replicaId,
                state: laneState,
                signals,
                idleRecheck: Duration.minutes(5),
                control: {
                  claimEmbedding: (input: EmbeddingClaimInput) =>
                    store.claimEmbedding({
                      workspaceId,
                      runnerId: runner.runnerId,
                      runnerReplicaId: input.runnerReplicaId,
                      spaceKeys: input.spaceKeys,
                      maxInputs: input.maxInputs,
                      wholeWorkspace: true,
                      everyTeam: true,
                      teamIds: []
                    }),
                  completeEmbedding: (input: EmbeddingCompleteInput) =>
                    store.completeEmbedding({
                      ...input,
                      runnerId: runner.runnerId
                    })
                }
              })
            )

            const queryEmbedding = makeQueryEmbedding({
              db,
              waiters,
              wake: {
                wake: () => signals.push(WorkAvailable.make({}))
              }
            })

            const result = yield* queryEmbedding.embed({
              actor: humanActor,
              workspaceId,
              scope: 'workspace',
              text: 'query while sole run slot is occupied'
            })

            expect(result).toEqual({
              ok: true,
              vector: [0.1, 0.2, 0.7],
              embedderId: activeEmbedderId,
              spaceKey: space3,
              dimensions: 3,
              unitId: expect.any(String)
            })

            // Loop's orchestration Work Unit still holds its Run slot uninterrupted.
            const [orchAfter] = yield* db.select().from(workUnits).where(eq(workUnits.id, orchUnitId))
            expect(orchAfter?.status).toBe('active')
            expect(orchAfter?.leaseId).toBe(orchLeaseId)
            expect(orchAfter?.capacitySlot).toBe('io')

            if (result.ok) {
              const [qAfter] = yield* db.select().from(workUnits).where(eq(workUnits.id, result.unitId))
              expect(qAfter?.status).toBe('completed')
              expect(qAfter?.capacitySlot).toBeNull()
              expect(qAfter?.runId).toBeNull()
              expect(encodeJsonStringSync(qAfter?.payloadJson ?? null)).not.toContain(
                'query while sole run slot is occupied'
              )
            }

            const usageRows = yield* db
              .select()
              .from(embeddingUsage)
              .where(and(eq(embeddingUsage.embedderId, activeEmbedderId), eq(embeddingUsage.purpose, 'query')))

            expect(usageRows[0]?.requests).toBe(1)
            expect(usageRows[0]?.inputTokens).toBe(9)
          })
        )
      )
  )
})
