import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, defaultRunnerCapabilities, embedderSpaceKey, WorkspaceEmbedder } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { currentDate, toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents as betterAuthAgents,
  auditEvents,
  embedders,
  members,
  organizations,
  runnerEmbedderReports,
  runnerReplicas,
  runners,
  runnerWorkspaceAttachments,
  users,
  workspaceEmbedderSelection,
  workspaceEmbedderSpaces
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { eq } from 'drizzle-orm'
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

const id = `workspace-embedder-${process.pid}-${wallClockMillis()}-${createId()}`

const ownerId = `${id}-owner`

const adminId = `${id}-admin`

const memberId = `${id}-member`

const cloudWorkspace = `${id}-cloud-ws`

const selfHostedWorkspace = `${id}-self-ws`

const otherWorkspace = `${id}-other-ws`

const decodeEmbedder = Schema.decodeUnknownEffect(WorkspaceEmbedder)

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

const makeRuntime = (hosting: 'cloud' | 'self_hosted') =>
  ManagedRuntime.make(
    Layer.merge(AppLayer, AppConfigLive).pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
            BETTER_AUTH_SECRET: testBetterAuthSecret,
            BETTER_AUTH_URL: 'http://localhost:3000',
            KITMAN_HOSTING: hosting,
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

const startApp = (runtime: ReturnType<typeof makeRuntime>) =>
  runtime.runPromise(
    Effect.gen(function* () {
      const context = yield* Effect.context<never>()

      // SAFETY: the stub covers the auth calls the routes under test make.
      return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
    })
  )

const cloudRuntime = makeRuntime('cloud')

const selfHostedRuntime = makeRuntime('self_hosted')

let cloudApp: Awaited<ReturnType<typeof startApp>>

let selfHostedApp: Awaited<ReturnType<typeof startApp>>

const requestEmbedder = (
  app: Awaited<ReturnType<typeof startApp>>,
  userId: string,
  workspaceId: string,
  init?: { readonly method?: 'GET' | 'PUT'; readonly body?: { readonly spaceKey: string | null } }
) =>
  Effect.promise(() =>
    app
      .handle(
        new Request(`http://kitman.test/v1/workspaces/${workspaceId}/embedder`, {
          method: init?.method ?? 'GET',
          headers: {
            authorization: `Bearer ${userId}`,
            ...(init?.body === undefined ? undefined : { 'content-type': 'application/json' })
          },
          ...(init?.body === undefined ? undefined : { body: encodeJsonStringSync(init.body) })
        })
      )
      .then(response => response.json().then(json => ({ status: response.status, json })))
  )

const runInCloud = <A, E>(effect: Effect.Effect<A, E, Db>) => Effect.promise(() => cloudRuntime.runPromise(effect))

const seedSpace = (input: {
  readonly workspaceId: string
  readonly runnerOwnerWorkspaceId?: string
  readonly runnerId: string
  readonly runnerName: string
  readonly replicaId: string
  readonly model: string
  readonly revision: string
  readonly dimensions: number
  readonly routeKind: 'runner_host' | 'network'
  readonly routeHost: string
  readonly lastHeartbeatAt: Date
  readonly status?: 'available' | 'unavailable'
  readonly scopeKind?: 'workspace' | 'personal'
  readonly ownerUserId?: string | null
  readonly runnerStatus?: 'active' | 'disabled'
  readonly replicaStatus?: 'active' | 'stopped' | 'disabled'
}) =>
  runInCloud(
    Effect.gen(function* () {
      const db = yield* Db
      const now = yield* currentDate
      const spaceKey = embedderSpaceKey({ model: input.model, revision: input.revision, dimensions: input.dimensions })
      const runnerWorkspaceId = input.runnerOwnerWorkspaceId ?? input.workspaceId
      const hostId = `${input.runnerId}-host`
      const agentIdentityId = `${input.runnerId}-agent`

      yield* db.insert(agentHosts).values({
        id: hostId,
        name: `${input.runnerName}-host`,
        userId: ownerId,
        status: 'active',
        createdAt: now,
        updatedAt: now
      })

      yield* db.insert(betterAuthAgents).values({
        id: agentIdentityId,
        name: input.runnerName,
        userId: ownerId,
        hostId,
        publicKey: '{}',
        status: 'active',
        createdAt: now,
        updatedAt: now
      })

      yield* db.insert(runners).values({
        id: input.runnerId,
        workspaceId: runnerWorkspaceId,
        agentIdentityId,
        name: input.runnerName,
        scopeKind: input.scopeKind ?? 'workspace',
        ownerUserId: input.ownerUserId ?? null,
        teamAccessMode: 'all',
        capabilitiesJson: defaultRunnerCapabilities(),
        status: input.runnerStatus ?? 'active',
        createdAt: now,
        updatedAt: now
      })

      if (runnerWorkspaceId !== input.workspaceId) {
        yield* db.insert(runnerWorkspaceAttachments).values({
          runnerId: input.runnerId,
          workspaceId: input.workspaceId,
          createdAt: now
        })
      }

      yield* db.insert(runnerReplicas).values({
        id: input.replicaId,
        runnerId: input.runnerId,
        workspaceId: runnerWorkspaceId,
        name: `${input.replicaId}-name`,
        status: input.replicaStatus ?? 'active',
        lastHeartbeatAt: input.lastHeartbeatAt,
        createdAt: now,
        updatedAt: now
      })

      yield* db.insert(runnerEmbedderReports).values({
        id: createId(),
        replicaId: input.replicaId,
        workspaceId: runnerWorkspaceId,
        spaceKey,
        model: input.model,
        revision: input.revision,
        dimensions: input.dimensions,
        maxInputs: 64,
        routeKind: input.routeKind,
        routeHost: input.routeHost,
        status: input.status ?? 'available',
        reason: null,
        reportedAt: now
      })

      yield* db
        .insert(workspaceEmbedderSpaces)
        .values({
          workspaceId: input.workspaceId,
          spaceKey,
          model: input.model,
          revision: input.revision,
          dimensions: input.dimensions,
          firstSeenAt: now,
          lastSeenAt: now
        })
        .onConflictDoNothing()

      return spaceKey
    })
  )

contract('workspace embedder selection (real Postgres)', () => {
  const originalFetch = globalThis.fetch

  beforeAll(() =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* runInCloud(
          Effect.gen(function* () {
            const db = yield* Db
            const now = yield* currentDate

            yield* db.insert(users).values([
              {
                id: ownerId,
                name: 'Owner',
                email: `${ownerId}@example.test`,
                emailVerified: true,
                createdAt: now,
                updatedAt: now
              },
              {
                id: adminId,
                name: 'Admin',
                email: `${adminId}@example.test`,
                emailVerified: true,
                createdAt: now,
                updatedAt: now
              },
              {
                id: memberId,
                name: 'Member',
                email: `${memberId}@example.test`,
                emailVerified: true,
                createdAt: now,
                updatedAt: now
              }
            ])

            yield* db.insert(organizations).values([
              { id: cloudWorkspace, name: 'Cloud WS', slug: cloudWorkspace, createdAt: now },
              { id: selfHostedWorkspace, name: 'Self WS', slug: selfHostedWorkspace, createdAt: now },
              { id: otherWorkspace, name: 'Other WS', slug: otherWorkspace, createdAt: now }
            ])

            yield* db.insert(members).values([
              { id: createId(), organizationId: cloudWorkspace, userId: ownerId, role: 'owner', createdAt: now },
              { id: createId(), organizationId: cloudWorkspace, userId: adminId, role: 'admin', createdAt: now },
              { id: createId(), organizationId: cloudWorkspace, userId: memberId, role: 'member', createdAt: now },
              { id: createId(), organizationId: selfHostedWorkspace, userId: ownerId, role: 'owner', createdAt: now },
              { id: createId(), organizationId: otherWorkspace, userId: ownerId, role: 'owner', createdAt: now }
            ])
          })
        )

        cloudApp = yield* Effect.promise(() => startApp(cloudRuntime))
        selfHostedApp = yield* Effect.promise(() => startApp(selfHostedRuntime))
      })
    )
  )

  afterAll(() =>
    Effect.runPromise(
      Effect.gen(function* () {
        globalThis.fetch = originalFetch
        yield* Effect.promise(() => cloudRuntime.dispose())
        yield* Effect.promise(() => selfHostedRuntime.dispose())
      })
    )
  )

  it.live('AC1: reads a new Workspace as none with no row created on both cloud and self_hosted hosting', () =>
    Effect.gen(function* () {
      const empty = {
        selected: null,
        spaces: [],
        disclosure: {
          sourceKinds: ['decision', 'doc', 'kitman_feedback', 'memory', 'review_finding', 'run_output', 'task'],
          searchQueriesSent: false,
          runners: [],
          optOutNote:
            "Switching off stops new sends, and text already sent to a route before the switch is outside Kitman's reach."
        },
        optedOutPrivateTeams: []
      }

      const cloudRead = yield* requestEmbedder(cloudApp, ownerId, cloudWorkspace)
      expect(cloudRead.status).toBe(200)
      expect(cloudRead.json).toEqual(empty)

      const selfRead = yield* requestEmbedder(selfHostedApp, ownerId, selfHostedWorkspace)
      expect(selfRead.status).toBe(200)
      expect(selfRead.json).toEqual(empty)

      // Saving none on an unset Workspace also creates no row and no audit event.
      const clearUnset = yield* requestEmbedder(cloudApp, ownerId, cloudWorkspace, {
        method: 'PUT',
        body: { spaceKey: null }
      })

      expect(clearUnset.status).toBe(200)
      expect(clearUnset.json).toEqual(empty)

      const counts = yield* runInCloud(
        Effect.gen(function* () {
          const db = yield* Db

          const cloudSelections = yield* db
            .select()
            .from(workspaceEmbedderSelection)
            .where(eq(workspaceEmbedderSelection.workspaceId, cloudWorkspace))

          const selfSelections = yield* db
            .select()
            .from(workspaceEmbedderSelection)
            .where(eq(workspaceEmbedderSelection.workspaceId, selfHostedWorkspace))

          const cloudEmbedders = yield* db.select().from(embedders).where(eq(embedders.workspaceId, cloudWorkspace))

          const selfEmbedders = yield* db.select().from(embedders).where(eq(embedders.workspaceId, selfHostedWorkspace))

          const audits = yield* db.select().from(auditEvents).where(eq(auditEvents.workspaceId, cloudWorkspace))

          return { cloudSelections, selfSelections, cloudEmbedders, selfEmbedders, audits }
        })
      )

      expect(counts.cloudSelections).toHaveLength(0)
      expect(counts.selfSelections).toHaveLength(0)
      expect(counts.cloudEmbedders).toHaveLength(0)
      expect(counts.selfEmbedders).toHaveLength(0)
      expect(counts.audits).toHaveLength(0)
    })
  )

  it.live(
    'AC2–AC5 & AC7: manages selection lifecycle, offline spaces, unknown spaces, RBAC, auditing, and makes no outbound HTTP calls',
    () =>
      Effect.gen(function* () {
        let outboundCalls = 0

        globalThis.fetch = Object.assign(
          () => {
            outboundCalls += 1

            return Promise.reject(new Error('Unexpected outbound HTTP request'))
          },
          { preconnect: () => {} }
        )

        const now = yield* currentDate
        const staleHeartbeat = toDate(now.getTime() - 10 * 60 * 1000)

        const onlineSpaceKey = yield* seedSpace({
          workspaceId: cloudWorkspace,
          runnerId: `${id}-runner-online`,
          runnerName: 'online-runner',
          replicaId: `${id}-rep-online`,
          model: 'nomic-embed-text',
          revision: 'sha256:online',
          dimensions: 768,
          routeKind: 'runner_host',
          routeHost: '127.0.0.1',
          lastHeartbeatAt: now
        })

        const offlineSpaceKey = yield* seedSpace({
          workspaceId: cloudWorkspace,
          runnerOwnerWorkspaceId: otherWorkspace,
          runnerId: `${id}-runner-offline`,
          runnerName: 'offline-attached-runner',
          replicaId: `${id}-rep-offline`,
          model: 'bge-small-en',
          revision: 'v1.5',
          dimensions: 384,
          routeKind: 'network',
          routeHost: 'embed.internal',
          lastHeartbeatAt: staleHeartbeat,
          scopeKind: 'personal',
          ownerUserId: ownerId
        })

        const foreignOnlySpaceKey = yield* seedSpace({
          workspaceId: otherWorkspace,
          runnerId: `${id}-runner-other`,
          runnerName: 'other-runner',
          replicaId: `${id}-rep-other`,
          model: 'other-model',
          revision: 'v1',
          dimensions: 512,
          routeKind: 'network',
          routeHost: 'other.example.com',
          lastHeartbeatAt: now
        })

        // AC5: member can read, cannot write.
        const memberRead = yield* requestEmbedder(cloudApp, memberId, cloudWorkspace)
        expect(memberRead.status).toBe(200)
        expect((yield* decodeEmbedder(memberRead.json)).spaces).toHaveLength(2)

        const memberWrite = yield* requestEmbedder(cloudApp, memberId, cloudWorkspace, {
          method: 'PUT',
          body: { spaceKey: onlineSpaceKey }
        })

        expect(memberWrite.status).toBe(403)

        // AC3: unknown space key and foreign-workspace space key are refused with typed error and store nothing.
        const missingKey = 'f'.repeat(64)

        const unknownRes = yield* requestEmbedder(cloudApp, ownerId, cloudWorkspace, {
          method: 'PUT',
          body: { spaceKey: missingKey }
        })

        expect(unknownRes.status).toBe(400)
        expect(unknownRes.json).toMatchObject({ error: { code: 'embedder_space_not_in_catalogue' } })

        const foreignRes = yield* requestEmbedder(cloudApp, ownerId, cloudWorkspace, {
          method: 'PUT',
          body: { spaceKey: foreignOnlySpaceKey }
        })

        expect(foreignRes.status).toBe(400)
        expect(foreignRes.json).toMatchObject({ error: { code: 'embedder_space_not_in_catalogue' } })

        // AC2: saving online space creates an embedders row in backfilling and points selection at it.
        const firstSave = yield* requestEmbedder(cloudApp, ownerId, cloudWorkspace, {
          method: 'PUT',
          body: { spaceKey: onlineSpaceKey }
        })

        expect(firstSave.status).toBe(200)
        const firstBody = yield* decodeEmbedder(firstSave.json)

        expect(firstBody.selected).toMatchObject({
          spaceKey: onlineSpaceKey,
          model: 'nomic-embed-text',
          revision: 'sha256:online',
          dimensions: 768,
          state: 'backfilling',
          onlineRunnerCount: 1,
          runnerStatus: 'online',
          savedBy: ownerId
        })

        const firstEmbedderId = firstBody.selected?.embedderId
        expect(firstEmbedderId).toBeDefined()

        // Saving the same space again changes nothing (no new row, no extra audit event).
        const repeatSave = yield* requestEmbedder(cloudApp, adminId, cloudWorkspace, {
          method: 'PUT',
          body: { spaceKey: onlineSpaceKey }
        })

        expect(repeatSave.status).toBe(200)
        expect((yield* decodeEmbedder(repeatSave.json)).selected?.embedderId).toBe(firstEmbedderId)

        // AC4: saving an offline space (attached from another workspace) creates another row and reads as "no_runner_online".
        const offlineSave = yield* requestEmbedder(cloudApp, adminId, cloudWorkspace, {
          method: 'PUT',
          body: { spaceKey: offlineSpaceKey }
        })

        expect(offlineSave.status).toBe(200)
        const offlineBody = yield* decodeEmbedder(offlineSave.json)

        expect(offlineBody.selected).toMatchObject({
          spaceKey: offlineSpaceKey,
          model: 'bge-small-en',
          revision: 'v1.5',
          dimensions: 384,
          state: 'backfilling',
          onlineRunnerCount: 0,
          runnerStatus: 'no_runner_online',
          savedBy: adminId
        })

        const secondEmbedderId = offlineBody.selected?.embedderId
        expect(secondEmbedderId).toBeDefined()
        expect(secondEmbedderId).not.toBe(firstEmbedderId)

        // Verify catalogue includes the offline space with its route and offline runner.
        const offlineCatalogue = offlineBody.spaces.find(space => space.spaceKey === offlineSpaceKey)

        expect(offlineCatalogue).toMatchObject({
          runnerCount: 1,
          onlineRunnerCount: 0,
          runnerStatus: 'no_runner_online',
          routes: [{ kind: 'network', host: 'embed.internal' }]
        })
        expect(offlineCatalogue?.runners[0]).toMatchObject({
          runnerName: 'offline-attached-runner',
          online: false
        })

        // AC2: saving none clears the selection (embedder_id becomes null).
        const cleared = yield* requestEmbedder(cloudApp, ownerId, cloudWorkspace, {
          method: 'PUT',
          body: { spaceKey: null }
        })

        expect(cleared.status).toBe(200)
        expect((yield* decodeEmbedder(cleared.json)).selected).toBeNull()

        const dbState = yield* runInCloud(
          Effect.gen(function* () {
            const db = yield* Db
            const rows = yield* db.select().from(embedders).where(eq(embedders.workspaceId, cloudWorkspace))

            const selections = yield* db
              .select()
              .from(workspaceEmbedderSelection)
              .where(eq(workspaceEmbedderSelection.workspaceId, cloudWorkspace))

            const audits = yield* db.select().from(auditEvents).where(eq(auditEvents.workspaceId, cloudWorkspace))

            return { rows, selections, audits }
          })
        )

        expect(dbState.rows).toHaveLength(2)
        expect(dbState.rows.map(row => row.state)).toEqual(['retired', 'retired'])
        expect(dbState.selections).toHaveLength(1)
        expect(dbState.selections[0]?.embedderId).toBeNull()
        expect(dbState.audits.map(event => event.action)).toEqual([
          'workspace_embedder_changed',
          'workspace_embedder_changed',
          'workspace_embedder_changed'
        ])

        // AC7: no outbound HTTP request was made from the API process.
        expect(outboundCalls).toBe(0)
      })
  )

  it.live(
    'KIT-873: retires B when selecting C while B backfills (keeping A active), and retires all when saving none',
    () =>
      Effect.gen(function* () {
        const now = yield* currentDate

        const spaceA = yield* seedSpace({
          workspaceId: cloudWorkspace,
          runnerId: `${id}-bg-runner-a`,
          runnerName: 'bg-runner-a',
          replicaId: `${id}-bg-rep-a`,
          model: 'bg-model-a',
          revision: 'v1',
          dimensions: 3,
          routeKind: 'runner_host',
          routeHost: '127.0.0.1',
          lastHeartbeatAt: now
        })

        const spaceB = yield* seedSpace({
          workspaceId: cloudWorkspace,
          runnerId: `${id}-bg-runner-b`,
          runnerName: 'bg-runner-b',
          replicaId: `${id}-bg-rep-b`,
          model: 'bg-model-b',
          revision: 'v1',
          dimensions: 3,
          routeKind: 'runner_host',
          routeHost: '127.0.0.1',
          lastHeartbeatAt: now
        })

        const spaceC = yield* seedSpace({
          workspaceId: cloudWorkspace,
          runnerId: `${id}-bg-runner-c`,
          runnerName: 'bg-runner-c',
          replicaId: `${id}-bg-rep-c`,
          model: 'bg-model-c',
          revision: 'v1',
          dimensions: 3,
          routeKind: 'runner_host',
          routeHost: '127.0.0.1',
          lastHeartbeatAt: now
        })

        // Select A and promote A to active (simulating completed backfill).
        const saveA = yield* requestEmbedder(cloudApp, ownerId, cloudWorkspace, {
          method: 'PUT',
          body: { spaceKey: spaceA }
        })

        expect(saveA.status).toBe(200)
        const embedderAId = (yield* decodeEmbedder(saveA.json)).selected?.embedderId
        expect(embedderAId).toBeDefined()

        yield* runInCloud(
          Effect.gen(function* () {
            const db = yield* Db

            yield* db
              .update(embedders)
              .set({ state: 'active', updatedAt: now })
              .where(eq(embedders.id, embedderAId ?? ''))
          })
        )

        // Select B -> B backfills while A stays active.
        const saveB = yield* requestEmbedder(cloudApp, ownerId, cloudWorkspace, {
          method: 'PUT',
          body: { spaceKey: spaceB }
        })

        expect(saveB.status).toBe(200)
        const embedderBId = (yield* decodeEmbedder(saveB.json)).selected?.embedderId
        expect(embedderBId).toBeDefined()

        // Select C while B is backfilling -> B retires immediately, A stays active, C is backfilling.
        const saveC = yield* requestEmbedder(cloudApp, ownerId, cloudWorkspace, {
          method: 'PUT',
          body: { spaceKey: spaceC }
        })

        expect(saveC.status).toBe(200)
        const embedderCId = (yield* decodeEmbedder(saveC.json)).selected?.embedderId
        expect(embedderCId).toBeDefined()

        const statesAfterC = yield* runInCloud(
          Effect.gen(function* () {
            const db = yield* Db

            return yield* db
              .select({ id: embedders.id, state: embedders.state })
              .from(embedders)
              .where(eq(embedders.workspaceId, cloudWorkspace))
          })
        )

        const byIdAfterC = new Map(statesAfterC.map(row => [row.id, row.state]))
        expect(byIdAfterC.get(embedderAId ?? '')).toBe('active')
        expect(byIdAfterC.get(embedderBId ?? '')).toBe('retired')
        expect(byIdAfterC.get(embedderCId ?? '')).toBe('backfilling')

        // Re-selecting active A while C is backfilling retires C and points selection back to A.
        const reselectA = yield* requestEmbedder(cloudApp, ownerId, cloudWorkspace, {
          method: 'PUT',
          body: { spaceKey: spaceA }
        })

        expect(reselectA.status).toBe(200)
        const reselectedBody = yield* decodeEmbedder(reselectA.json)
        expect(reselectedBody.selected?.embedderId).toBe(embedderAId)
        expect(reselectedBody.selected?.state).toBe('active')

        const statesAfterReselectA = yield* runInCloud(
          Effect.gen(function* () {
            const db = yield* Db

            return yield* db
              .select({ id: embedders.id, state: embedders.state })
              .from(embedders)
              .where(eq(embedders.workspaceId, cloudWorkspace))
          })
        )

        const byIdAfterReselectA = new Map(statesAfterReselectA.map(row => [row.id, row.state]))
        expect(byIdAfterReselectA.get(embedderAId ?? '')).toBe('active')
        expect(byIdAfterReselectA.get(embedderBId ?? '')).toBe('retired')
        expect(byIdAfterReselectA.get(embedderCId ?? '')).toBe('retired')

        // Select D so both an active (A) and a backfilling (D) embedder exist, then save none.
        const saveD = yield* requestEmbedder(cloudApp, ownerId, cloudWorkspace, {
          method: 'PUT',
          body: { spaceKey: spaceB }
        })

        expect(saveD.status).toBe(200)
        const embedderDId = (yield* decodeEmbedder(saveD.json)).selected?.embedderId
        expect(embedderDId).toBeDefined()

        const saveNone = yield* requestEmbedder(cloudApp, ownerId, cloudWorkspace, {
          method: 'PUT',
          body: { spaceKey: null }
        })

        expect(saveNone.status).toBe(200)
        expect((yield* decodeEmbedder(saveNone.json)).selected).toBeNull()

        const statesAfterNone = yield* runInCloud(
          Effect.gen(function* () {
            const db = yield* Db

            return yield* db
              .select({ id: embedders.id, state: embedders.state })
              .from(embedders)
              .where(eq(embedders.workspaceId, cloudWorkspace))
          })
        )

        expect(statesAfterNone.every(row => row.state === 'retired')).toBe(true)
      })
  )

  it.live(
    'reports no_runner_online when the only fresh reporter is a disabled runner, stopped replica, or departed attached owner',
    () =>
      Effect.gen(function* () {
        const now = yield* currentDate
        const departedOwnerId = `${id}-departed-owner`

        yield* runInCloud(
          Effect.gen(function* () {
            const db = yield* Db

            yield* db.insert(users).values({
              id: departedOwnerId,
              name: 'Departed Owner',
              email: `${departedOwnerId}@example.test`,
              emailVerified: true,
              createdAt: now,
              updatedAt: now
            })

            yield* db.insert(members).values({
              id: createId(),
              organizationId: otherWorkspace,
              userId: departedOwnerId,
              role: 'owner',
              createdAt: now
            })
          })
        )

        const disabledRunnerSpaceKey = yield* seedSpace({
          workspaceId: cloudWorkspace,
          runnerId: `${id}-runner-disabled`,
          runnerName: 'disabled-runner',
          replicaId: `${id}-rep-disabled-runner`,
          model: 'disabled-runner-model',
          revision: 'v1',
          dimensions: 384,
          routeKind: 'runner_host',
          routeHost: '127.0.0.1',
          lastHeartbeatAt: now,
          runnerStatus: 'disabled'
        })

        const stoppedReplicaSpaceKey = yield* seedSpace({
          workspaceId: cloudWorkspace,
          runnerId: `${id}-runner-stopped-rep`,
          runnerName: 'stopped-replica-runner',
          replicaId: `${id}-rep-stopped`,
          model: 'stopped-replica-model',
          revision: 'v1',
          dimensions: 384,
          routeKind: 'runner_host',
          routeHost: '127.0.0.1',
          lastHeartbeatAt: now,
          replicaStatus: 'stopped'
        })

        const departedOwnerSpaceKey = yield* seedSpace({
          workspaceId: cloudWorkspace,
          runnerOwnerWorkspaceId: otherWorkspace,
          runnerId: `${id}-runner-departed`,
          runnerName: 'departed-owner-runner',
          replicaId: `${id}-rep-departed`,
          model: 'departed-owner-model',
          revision: 'v1',
          dimensions: 384,
          routeKind: 'network',
          routeHost: 'departed.internal',
          lastHeartbeatAt: now,
          scopeKind: 'personal',
          ownerUserId: departedOwnerId
        })

        const read = yield* requestEmbedder(cloudApp, ownerId, cloudWorkspace)
        expect(read.status).toBe(200)
        const body = yield* decodeEmbedder(read.json)

        for (const spaceKey of [disabledRunnerSpaceKey, stoppedReplicaSpaceKey, departedOwnerSpaceKey]) {
          expect(body.spaces.find(space => space.spaceKey === spaceKey)).toMatchObject({
            runnerCount: 0,
            onlineRunnerCount: 0,
            runnerStatus: 'no_runner_online',
            routes: [],
            runners: []
          })
        }
      })
  )
})
