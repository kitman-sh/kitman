import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  createId,
  defaultRunnerCapabilities,
  embedderSpaceKey,
  WorkspaceEmbedderStatus,
  WorkspaceEmbedderUsage
} from '@kitman/core'
import { currentDate, toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents as betterAuthAgents,
  embedderKindEnumerations,
  embedders,
  embeddingSources,
  embeddingUsage,
  members,
  organizations,
  runnerEmbedderReports,
  runnerReplicas,
  runners,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Schema from 'effect/Schema'
import { tmpdir } from 'node:os'
import { createApp } from '../app'
import { AppConfig, AppConfigLive } from '../infra/config'
import { Db } from '../infra/db'
import { AppLayer } from '../layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `workspace-embedder-status-${process.pid}-${wallClockMillis()}-${createId()}`

const ownerId = `${id}-owner`

const adminId = `${id}-admin`

const privateMemberId = `${id}-private-member`

const outsiderId = `${id}-outsider`

const workspaceId = `${id}-ws`

const emptyWorkspaceId = `${id}-empty-ws`

const openTeamId = `${id}-open-team`

const privateTeamId = `${id}-private-team`

const activeSpaceKey = embedderSpaceKey({ model: 'nomic-embed-text', revision: 'v1.5', dimensions: 768 })

const backfillingSpaceKey = embedderSpaceKey({ model: 'bge-large-en', revision: 'v1.5', dimensions: 1024 })

const activeEmbedderId = `${id}-emb-active`

const backfillingEmbedderId = `${id}-emb-backfilling`

const retiredEmbedderId = `${id}-emb-retired`

const decodeStatus = Schema.decodeUnknownEffect(WorkspaceEmbedderStatus)

const decodeUsage = Schema.decodeUnknownEffect(WorkspaceEmbedderUsage)

const auth = {
  handler: () => new Response('auth'),
  api: {
    oauth2UserInfo: ({ headers }: { readonly headers: Headers }) => {
      const userId = headers.get('authorization')?.replace('Bearer ', '')

      return Promise.resolve(userId === undefined ? null : { sub: userId, name: userId })
    },
    getSession: () => Promise.resolve(null),
    getAgentSession: () => Promise.resolve(null)
  }
}

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'http://localhost:3000',
          KITMAN_HOSTING: 'self_hosted',
          KITMAN_VERSION: '0.12.3',
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`,
          NPM_CONFIG_REGISTRY: 'http://127.0.0.1:9',
          KITMAN_FEEDBACK_INTAKE_URL: 'none'
        })
      )
    )
  )
)

let app: Awaited<ReturnType<typeof startApp>>

const startApp = () =>
  runtime.runPromise(
    Effect.gen(function* () {
      const context = yield* Effect.context<never>()

      // SAFETY: the stub covers the auth calls the routes under test make.
      return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
    })
  )

const decodeJsonUnknown = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))

const readJsonResponse = (request: Request) =>
  Effect.gen(function* () {
    const response = yield* Effect.promise(() => app.handle(request))
    const text = yield* Effect.promise(() => response.text())
    const json = yield* decodeJsonUnknown(text)

    return { status: response.status, text, json }
  })

const getStatus = (userId: string, wsId: string) =>
  readJsonResponse(
    new Request(`http://kitman.test/v1/workspaces/${wsId}/embedder/status`, {
      headers: { authorization: `Bearer ${userId}` }
    })
  )

const getUsage = (userId: string, wsId: string, since?: string) => {
  const query = since === undefined ? '' : `?since=${encodeURIComponent(since)}`

  return readJsonResponse(
    new Request(`http://kitman.test/v1/workspaces/${wsId}/embedder/usage${query}`, {
      headers: { authorization: `Bearer ${userId}` }
    })
  )
}

const seedRunnerWithReplica = (input: {
  readonly runnerId: string
  readonly replicaId: string
  readonly workspaceId: string
  readonly spaceKey: string
  readonly model: string
  readonly revision: string
  readonly dimensions: number
  readonly runnerHeartbeatAt: Date
  readonly replicaHeartbeatAt: Date
  readonly replicaStatus?: 'active' | 'stopped' | 'disabled'
  readonly healthStatus?: 'healthy' | 'degraded' | 'unhealthy' | 'unknown'
  readonly drainState?: 'accepting' | 'draining'
  readonly reportStatus?: 'available' | 'unavailable'
  readonly role?: 'deploy' | null
}) =>
  Effect.gen(function* () {
    const db = yield* Db
    const now = yield* currentDate
    const hostId = `${input.runnerId}-host`
    const agentIdentityId = `${input.runnerId}-agent`

    yield* db.insert(agentHosts).values({
      id: hostId,
      userId: ownerId,
      name: hostId,
      status: 'active',
      createdAt: now,
      updatedAt: now
    })

    yield* db.insert(betterAuthAgents).values({
      id: agentIdentityId,
      name: agentIdentityId,
      userId: ownerId,
      hostId,
      publicKey: '{}',
      status: 'active',
      createdAt: now,
      updatedAt: now
    })

    yield* db.insert(runners).values({
      id: input.runnerId,
      workspaceId: input.workspaceId,
      agentIdentityId,
      name: input.runnerId,
      scopeKind: 'workspace',
      teamAccessMode: 'all',
      role: input.role ?? null,
      capabilitiesJson: defaultRunnerCapabilities(),
      status: 'active',
      lastHeartbeatAt: input.runnerHeartbeatAt,
      createdAt: now,
      updatedAt: now
    })

    yield* db.insert(runnerReplicas).values({
      id: input.replicaId,
      runnerId: input.runnerId,
      workspaceId: input.workspaceId,
      name: input.replicaId,
      status: input.replicaStatus ?? 'active',
      healthStatus: input.healthStatus ?? 'healthy',
      drainState: input.drainState ?? 'accepting',
      lastHeartbeatAt: input.replicaHeartbeatAt,
      createdAt: now,
      updatedAt: now
    })

    yield* db.insert(runnerEmbedderReports).values({
      id: createId(),
      replicaId: input.replicaId,
      workspaceId: input.workspaceId,
      spaceKey: input.spaceKey,
      model: input.model,
      revision: input.revision,
      dimensions: input.dimensions,
      maxInputs: 64,
      routeKind: 'runner_host',
      routeHost: '127.0.0.1',
      status: input.reportStatus ?? 'available',
      reason: null,
      reportedAt: now
    })
  })

const seedSource = (input: {
  readonly embedderId: string
  readonly sourceType: string
  readonly sourceId: string
  readonly ownerTeamId: string | null
  readonly status: 'pending' | 'active' | 'stale' | 'failed'
  readonly error?: string | null
}) =>
  Effect.gen(function* () {
    const db = yield* Db

    yield* db.insert(embeddingSources).values({
      workspaceId,
      embedderId: input.embedderId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      parentType: input.sourceType,
      parentId: input.sourceId,
      ownerTeamId: input.ownerTeamId,
      status: input.status,
      error: input.error ?? null
    })
  })

contract('workspace embedder status and usage API (real Postgres)', () => {
  beforeAll(() =>
    startApp().then(started => {
      app = started

      return runtime.runPromise(
        Effect.gen(function* () {
          const db = yield* Db
          const now = yield* currentDate

          yield* db.insert(users).values([
            {
              id: ownerId,
              name: 'Owner',
              email: `${ownerId}@kitman.test`,
              emailVerified: true,
              createdAt: now,
              updatedAt: now
            },
            {
              id: adminId,
              name: 'Admin',
              email: `${adminId}@kitman.test`,
              emailVerified: true,
              createdAt: now,
              updatedAt: now
            },
            {
              id: privateMemberId,
              name: 'Private Member',
              email: `${privateMemberId}@kitman.test`,
              emailVerified: true,
              createdAt: now,
              updatedAt: now
            },
            {
              id: outsiderId,
              name: 'Outsider',
              email: `${outsiderId}@kitman.test`,
              emailVerified: true,
              createdAt: now,
              updatedAt: now
            }
          ])

          yield* db.insert(organizations).values([
            { id: workspaceId, name: 'Embedder Status WS', slug: workspaceId, createdAt: now },
            { id: emptyWorkspaceId, name: 'Empty WS', slug: emptyWorkspaceId, createdAt: now }
          ])

          yield* db.insert(members).values([
            { id: `${id}-m-owner`, organizationId: workspaceId, userId: ownerId, role: 'owner', createdAt: now },
            { id: `${id}-m-admin`, organizationId: workspaceId, userId: adminId, role: 'admin', createdAt: now },
            {
              id: `${id}-m-private`,
              organizationId: workspaceId,
              userId: privateMemberId,
              role: 'member',
              createdAt: now
            },
            { id: `${id}-m-empty`, organizationId: emptyWorkspaceId, userId: ownerId, role: 'owner', createdAt: now }
          ])

          yield* db.insert(teams).values([
            {
              id: openTeamId,
              name: 'Open Team',
              organizationId: workspaceId,
              visibility: 'workspace',
              createdAt: now,
              updatedAt: now
            },
            {
              id: privateTeamId,
              name: 'Secret Team',
              organizationId: workspaceId,
              visibility: 'private',
              createdAt: now,
              updatedAt: now
            }
          ])

          // ONLY privateMemberId belongs to the Private Team; Workspace owner and admin are NOT members.
          yield* db.insert(teamMembers).values({
            id: `${id}-tm-private`,
            teamId: privateTeamId,
            userId: privateMemberId,
            createdAt: now
          })

          yield* db.insert(embedders).values([
            {
              id: activeEmbedderId,
              workspaceId,
              spaceKey: activeSpaceKey,
              model: 'nomic-embed-text',
              revision: 'v1.5',
              dimensions: 768,
              state: 'active',
              createdBy: ownerId,
              createdAt: toDate(now.getTime() - 60_000),
              updatedAt: now
            },
            {
              id: backfillingEmbedderId,
              workspaceId,
              spaceKey: backfillingSpaceKey,
              model: 'bge-large-en',
              revision: 'v1.5',
              dimensions: 1024,
              state: 'backfilling',
              createdBy: ownerId,
              createdAt: now,
              updatedAt: now
            },
            {
              id: retiredEmbedderId,
              workspaceId,
              spaceKey: embedderSpaceKey({ model: 'old-model', revision: 'v1', dimensions: 384 }),
              model: 'old-model',
              revision: 'v1',
              dimensions: 384,
              state: 'retired',
              createdBy: ownerId,
              createdAt: toDate(now.getTime() - 120_000),
              updatedAt: now
            }
          ])

          // Active Embedder sources: Workspace + open Team + Private Team (which non-members must NEVER see).
          yield* seedSource({
            embedderId: activeEmbedderId,
            sourceType: 'task',
            sourceId: `${id}-a-t1`,
            ownerTeamId: null,
            status: 'active'
          })
          yield* seedSource({
            embedderId: activeEmbedderId,
            sourceType: 'task',
            sourceId: `${id}-a-t2`,
            ownerTeamId: openTeamId,
            status: 'pending'
          })
          yield* seedSource({
            embedderId: activeEmbedderId,
            sourceType: 'task',
            sourceId: `${id}-a-t3`,
            ownerTeamId: openTeamId,
            status: 'failed',
            error: 'secret failure detail should never appear'
          })
          yield* seedSource({
            embedderId: activeEmbedderId,
            sourceType: 'memory',
            sourceId: `${id}-a-m1`,
            ownerTeamId: null,
            status: 'stale'
          })
          // Private Team ONLY source kind ('decision') + extra 'task' + 'memory' rows:
          yield* seedSource({
            embedderId: activeEmbedderId,
            sourceType: 'task',
            sourceId: `${id}-a-pt1`,
            ownerTeamId: privateTeamId,
            status: 'active'
          })
          yield* seedSource({
            embedderId: activeEmbedderId,
            sourceType: 'decision',
            sourceId: `${id}-a-pd1`,
            ownerTeamId: privateTeamId,
            status: 'failed',
            error: 'private team secret failure'
          })

          // Backfilling Embedder sources:
          yield* seedSource({
            embedderId: backfillingEmbedderId,
            sourceType: 'task',
            sourceId: `${id}-b-t1`,
            ownerTeamId: null,
            status: 'pending'
          })
          yield* seedSource({
            embedderId: backfillingEmbedderId,
            sourceType: 'task',
            sourceId: `${id}-b-t2`,
            ownerTeamId: openTeamId,
            status: 'active'
          })
          yield* seedSource({
            embedderId: backfillingEmbedderId,
            sourceType: 'decision',
            sourceId: `${id}-b-pd1`,
            ownerTeamId: privateTeamId,
            status: 'pending'
          })

          // Retired Embedder source (must not appear anywhere in status):
          yield* seedSource({
            embedderId: retiredEmbedderId,
            sourceType: 'task',
            sourceId: `${id}-r-t1`,
            ownerTeamId: null,
            status: 'active'
          })

          // Enumeration progress (cursors must NOT be exposed in API output):
          yield* db.insert(embedderKindEnumerations).values([
            { embedderId: activeEmbedderId, kind: 'task', cursor: `${id}-a-pt1`, completedAt: now },
            { embedderId: activeEmbedderId, kind: 'memory', cursor: null, completedAt: now },
            { embedderId: backfillingEmbedderId, kind: 'task', cursor: `${id}-b-t2`, completedAt: null },
            { embedderId: backfillingEmbedderId, kind: 'memory', cursor: null, completedAt: null }
          ])

          // Online Runner for active space ONLY; backfilling space has only offline/draining/unhealthy/role-bound replicas.
          yield* seedRunnerWithReplica({
            runnerId: `${id}-r-active-online`,
            replicaId: `${id}-rep-active-online`,
            workspaceId,
            spaceKey: activeSpaceKey,
            model: 'nomic-embed-text',
            revision: 'v1.5',
            dimensions: 768,
            runnerHeartbeatAt: now,
            replicaHeartbeatAt: now
          })
          yield* seedRunnerWithReplica({
            runnerId: `${id}-r-backfill-draining`,
            replicaId: `${id}-rep-backfill-draining`,
            workspaceId,
            spaceKey: backfillingSpaceKey,
            model: 'bge-large-en',
            revision: 'v1.5',
            dimensions: 1024,
            runnerHeartbeatAt: now,
            replicaHeartbeatAt: now,
            drainState: 'draining'
          })
          yield* seedRunnerWithReplica({
            runnerId: `${id}-r-backfill-unhealthy`,
            replicaId: `${id}-rep-backfill-unhealthy`,
            workspaceId,
            spaceKey: backfillingSpaceKey,
            model: 'bge-large-en',
            revision: 'v1.5',
            dimensions: 1024,
            runnerHeartbeatAt: now,
            replicaHeartbeatAt: now,
            healthStatus: 'unhealthy'
          })
          yield* seedRunnerWithReplica({
            runnerId: `${id}-r-backfill-stale`,
            replicaId: `${id}-rep-backfill-stale`,
            workspaceId,
            spaceKey: backfillingSpaceKey,
            model: 'bge-large-en',
            revision: 'v1.5',
            dimensions: 1024,
            runnerHeartbeatAt: toDate(now.getTime() - 600_000),
            replicaHeartbeatAt: toDate(now.getTime() - 600_000)
          })
          yield* seedRunnerWithReplica({
            runnerId: `${id}-r-backfill-deploy-role`,
            replicaId: `${id}-rep-backfill-deploy-role`,
            workspaceId,
            spaceKey: backfillingSpaceKey,
            model: 'bge-large-en',
            revision: 'v1.5',
            dimensions: 1024,
            runnerHeartbeatAt: now,
            replicaHeartbeatAt: now,
            role: 'deploy'
          })

          // Daily usage across multiple Embedders (active + retired on same day/purpose must aggregate cleanly).
          yield* db.insert(embeddingUsage).values([
            {
              workspaceId,
              embedderId: activeEmbedderId,
              day: '2026-12-20',
              purpose: 'index',
              requests: 10,
              inputTokens: 1500,
              unreportedRequests: 2
            },
            {
              workspaceId,
              embedderId: retiredEmbedderId,
              day: '2026-12-20',
              purpose: 'index',
              requests: 5,
              inputTokens: 700,
              unreportedRequests: 1
            },
            {
              workspaceId,
              embedderId: activeEmbedderId,
              day: '2026-12-20',
              purpose: 'query',
              requests: 3,
              inputTokens: 120,
              unreportedRequests: 0
            },
            {
              workspaceId,
              embedderId: activeEmbedderId,
              day: '2026-12-10',
              purpose: 'index',
              requests: 4,
              inputTokens: 400,
              unreportedRequests: 1
            }
          ])
        })
      )
    })
  )

  afterAll(() => runtime.dispose())

  it.live(
    'returns authorized counts per status and kind for active and backfilling Embedders without leaking failed-source details',
    () =>
      Effect.promise(() =>
        runtime
          .runPromise(
            Effect.gen(function* () {
              // privateMemberId sees Workspace + open Team + Private Team sources.
              const memberResp = yield* getStatus(privateMemberId, workspaceId)
              expect(memberResp.status).toBe(200)
              const raw = memberResp.text
              expect(raw).not.toContain('secret failure detail')
              expect(raw).not.toContain('private team secret failure')
              expect(raw).not.toContain(`${id}-a-pt1`)
              expect(raw).not.toContain(`${id}-b-t2`)

              const status = yield* decodeStatus(memberResp.json)
              expect(status.runnerOnline).toBe(true)
              expect(status.onlineRunnerCount).toBe(1)
              expect(status.runnerStatus).toBe('online')

              expect(status.active?.embedderId).toBe(activeEmbedderId)
              expect(status.active?.runnerOnline).toBe(true)
              expect(status.active?.counts).toEqual({ pending: 1, active: 2, stale: 1, failed: 2, total: 6 })
              expect(status.active?.byKind).toEqual([
                { sourceType: 'decision', pending: 0, active: 0, stale: 0, failed: 1, total: 1 },
                { sourceType: 'memory', pending: 0, active: 0, stale: 1, failed: 0, total: 1 },
                { sourceType: 'task', pending: 1, active: 2, stale: 0, failed: 1, total: 4 }
              ])
              expect(
                status.active?.enumerations.map(entry => ({
                  kind: entry.kind,
                  status: entry.status,
                  completed: entry.completed
                }))
              ).toEqual([
                { kind: 'memory', status: 'completed', completed: true },
                { kind: 'task', status: 'completed', completed: true }
              ])

              expect(status.backfilling?.embedderId).toBe(backfillingEmbedderId)
              expect(status.backfilling?.runnerOnline).toBe(false)
              expect(status.backfilling?.runnerStatus).toBe('no_runner_online')
              expect(status.backfilling?.counts).toEqual({ pending: 2, active: 1, stale: 0, failed: 0, total: 3 })
              expect(status.backfilling?.byKind).toEqual([
                { sourceType: 'decision', pending: 1, active: 0, stale: 0, failed: 0, total: 1 },
                { sourceType: 'task', pending: 1, active: 1, stale: 0, failed: 0, total: 2 }
              ])
              expect(
                status.backfilling?.enumerations.map(entry => ({
                  kind: entry.kind,
                  status: entry.status,
                  completed: entry.completed
                }))
              ).toEqual([
                { kind: 'memory', status: 'pending', completed: false },
                { kind: 'task', status: 'in_progress', completed: false }
              ])
            })
          )
          .then(() => undefined)
      )
  )

  it.live('Private Team sources contribute zero to every count for non-member Workspace owner and admin', () =>
    Effect.promise(() =>
      runtime
        .runPromise(
          Effect.gen(function* () {
            for (const caller of [ownerId, adminId]) {
              const resp = yield* getStatus(caller, workspaceId)
              expect(resp.status).toBe(200)
              const status = yield* decodeStatus(resp.json)

              // Private Team 'decision' kind disappears entirely; private 'task' row is excluded.
              expect(status.active?.counts).toEqual({ pending: 1, active: 1, stale: 1, failed: 1, total: 4 })
              expect(status.active?.byKind).toEqual([
                { sourceType: 'memory', pending: 0, active: 0, stale: 1, failed: 0, total: 1 },
                { sourceType: 'task', pending: 1, active: 1, stale: 0, failed: 1, total: 3 }
              ])

              expect(status.backfilling?.counts).toEqual({ pending: 1, active: 1, stale: 0, failed: 0, total: 2 })
              expect(status.backfilling?.byKind).toEqual([
                { sourceType: 'task', pending: 1, active: 1, stale: 0, failed: 0, total: 2 }
              ])
            }

            const outsiderStatus = yield* getStatus(outsiderId, workspaceId)
            expect(outsiderStatus.status).toBe(403)
          })
        )
        .then(() => undefined)
    )
  )

  it.live('reports no online Runner when no reporting replica passes takesWork(now)', () =>
    Effect.promise(() =>
      runtime
        .runPromise(
          Effect.gen(function* () {
            const emptyResp = yield* getStatus(ownerId, emptyWorkspaceId)
            expect(emptyResp.status).toBe(200)
            const emptyStatus = yield* decodeStatus(emptyResp.json)
            expect(emptyStatus).toEqual({
              active: null,
              backfilling: null,
              onlineRunnerCount: 0,
              runnerOnline: false,
              runnerStatus: 'no_runner_online'
            })

            // In the main Workspace, the backfilling space only has draining, unhealthy, stale, and deploy-role replicas.
            const resp = yield* getStatus(ownerId, workspaceId)
            const status = yield* decodeStatus(resp.json)
            expect(status.backfilling?.runnerOnline).toBe(false)
            expect(status.backfilling?.onlineRunnerCount).toBe(0)
            expect(status.backfilling?.runnerStatus).toBe('no_runner_online')
          })
        )
        .then(() => undefined)
    )
  )

  it.live(
    'returns daily usage tokens, requests, and unreported requests per day and purpose with cost as unknown and supports since filter',
    () =>
      Effect.promise(() =>
        runtime
          .runPromise(
            Effect.gen(function* () {
              const allResp = yield* getUsage(ownerId, workspaceId)
              expect(allResp.status).toBe(200)
              const allUsage = yield* decodeUsage(allResp.json)
              expect(allUsage).toEqual({
                since: null,
                rows: [
                  {
                    day: '2026-12-20',
                    purpose: 'index',
                    requests: 15,
                    inputTokens: 2200,
                    unreportedRequests: 3,
                    cost: 'unknown'
                  },
                  {
                    day: '2026-12-20',
                    purpose: 'query',
                    requests: 3,
                    inputTokens: 120,
                    unreportedRequests: 0,
                    cost: 'unknown'
                  },
                  {
                    day: '2026-12-10',
                    purpose: 'index',
                    requests: 4,
                    inputTokens: 400,
                    unreportedRequests: 1,
                    cost: 'unknown'
                  }
                ],
                totals: { requests: 22, inputTokens: 2720, unreportedRequests: 4, cost: 'unknown' }
              })

              const filteredResp = yield* getUsage(ownerId, workspaceId, '2026-12-15')
              expect(filteredResp.status).toBe(200)
              const filteredUsage = yield* decodeUsage(filteredResp.json)
              expect(filteredUsage).toEqual({
                since: '2026-12-15',
                rows: [
                  {
                    day: '2026-12-20',
                    purpose: 'index',
                    requests: 15,
                    inputTokens: 2200,
                    unreportedRequests: 3,
                    cost: 'unknown'
                  },
                  {
                    day: '2026-12-20',
                    purpose: 'query',
                    requests: 3,
                    inputTokens: 120,
                    unreportedRequests: 0,
                    cost: 'unknown'
                  }
                ],
                totals: { requests: 18, inputTokens: 2320, unreportedRequests: 3, cost: 'unknown' }
              })

              const invalidDate = yield* getUsage(ownerId, workspaceId, '2026-02-30')
              expect(invalidDate.status).toBe(400)

              const outsiderUsage = yield* getUsage(outsiderId, workspaceId)
              expect(outsiderUsage.status).toBe(403)
            })
          )
          .then(() => undefined)
      )
  )
})
