import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  createId,
  defaultRunnerCapabilities,
  embedderSpaceKey,
  EmbedderOptOutDisclosure,
  TeamEmbedder,
  WorkspaceEmbedder
} from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import { currentDate, toDate, wallClockMillis } from '@kitman/core/time'
import {
  claimEmbeddingIn,
  completeEmbeddingIn,
  decisionEmbeddingSource,
  enqueueQueryEmbeddingIn,
  makeEmbeddingSourceRegistry,
  memoryEmbeddingSource,
  Owners,
  taskEmbeddingSource
} from '@kitman/application'
import {
  agentHosts,
  agents as betterAuthAgents,
  auditEvents,
  contextEmbeddings,
  decisions,
  embedders,
  embeddingSources,
  members,
  memories,
  organizations,
  repoBindings,
  runnerEmbedderReports,
  runnerReplicas,
  runners,
  runnerTeamGrants,
  taskTeams,
  teamMembers,
  teams,
  users,
  workUnits,
  workspaceEmbedderSelection,
  workspaceEmbedderSpaces
} from '@kitman/db'
import { isTeamEmbeddingOptedOutIn } from '@kitman/db/embeddings'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { TeamId, UserId } from '@kitman/tasks/domain'
import { and, eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Schema from 'effect/Schema'
import { tmpdir } from 'node:os'
import { createApp } from '../app'
import { ForbiddenError } from '../http-error'
import { AppConfig, AppConfigLive } from '../infra/config'
import { Db } from '../infra/db'
import { AppLayer } from '../layer'
import { listAuditEvents } from './audit.service'
import { setTeamEmbedderForActor, teamEmbedderForActor } from './workspace.service'
import { WorkspaceAccessService } from './workspace-access.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `team-embedder-${process.pid}-${wallClockMillis()}-${createId()}`

const ownerId = `${id}-owner`

const memberId = `${id}-member`

const outsiderId = `${id}-outsider`

const workspaceId = `${id}-ws`

const registry = makeEmbeddingSourceRegistry([taskEmbeddingSource, memoryEmbeddingSource, decisionEmbeddingSource])

const decodeWorkspaceEmbedder = Schema.decodeUnknownEffect(WorkspaceEmbedder)

const decodeTeamEmbedder = Schema.decodeUnknownEffect(TeamEmbedder)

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

const run = <A, E>(effect: Effect.Effect<A, E, Db | Owners | TaskCommands | TeamCommands | WorkspaceAccessService>) =>
  Effect.promise(() => runtime.runPromise(effect))

const apiJson = (userId: string, path: string, init?: { readonly method?: 'GET' | 'PUT'; readonly body?: JsonValue }) =>
  Effect.promise(() =>
    app
      .handle(
        new Request(`http://kitman.test${path}`, {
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

const seedRunner = (input: {
  readonly runnerId: string
  readonly runnerName: string
  readonly spaceKey: string
  readonly model: string
  readonly revision: string
  readonly dimensions: number
  readonly routeKind: 'runner_host' | 'network'
  readonly routeHost: string
  readonly lastHeartbeatAt: Date
  readonly scopeKind: 'workspace' | 'team' | 'personal'
  readonly scopeTeamId?: string | null
  readonly teamAccessMode?: 'all' | 'selected' | null
  readonly ownerUserId?: string | null
  readonly role?: 'deploy' | null
  readonly grantedTeamId?: string
}) =>
  run(
    Effect.gen(function* () {
      const db = yield* Db
      const now = yield* currentDate
      const hostId = `${input.runnerId}-host`
      const replicaId = `${input.runnerId}-replica`
      const agentIdentityId = `${input.runnerId}-agent`

      yield* db.insert(agentHosts).values({
        id: hostId,
        name: `${input.runnerName}-host`,
        userId: input.ownerUserId ?? ownerId,
        status: 'active',
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(betterAuthAgents).values({
        id: agentIdentityId,
        name: input.runnerName,
        userId: input.ownerUserId ?? ownerId,
        hostId,
        status: 'active',
        publicKey: '{}',
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runners).values({
        id: input.runnerId,
        workspaceId,
        agentIdentityId,
        name: input.runnerName,
        scopeKind: input.scopeKind,
        scopeTeamId: input.scopeTeamId ?? null,
        ownerUserId: input.ownerUserId ?? null,
        teamAccessMode: input.teamAccessMode ?? null,
        role: input.role ?? null,
        status: 'active',
        capabilitiesJson: defaultRunnerCapabilities(),
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runnerReplicas).values({
        id: replicaId,
        runnerId: input.runnerId,
        workspaceId,
        name: 'primary',
        status: 'active',
        lastHeartbeatAt: input.lastHeartbeatAt,
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runnerEmbedderReports).values({
        id: `${input.runnerId}-report`,
        replicaId,
        workspaceId,
        spaceKey: input.spaceKey,
        model: input.model,
        revision: input.revision,
        dimensions: input.dimensions,
        maxInputs: 16,
        routeKind: input.routeKind,
        routeHost: input.routeHost,
        status: 'available',
        reason: null,
        reportedAt: now
      })

      if (input.grantedTeamId !== undefined) {
        yield* db.insert(runnerTeamGrants).values({
          id: `${input.runnerId}-grant-${input.grantedTeamId}`,
          runnerId: input.runnerId,
          teamId: input.grantedTeamId,
          workspaceId,
          createdAt: now
        })
      }
    })
  )

const humanActor = (userId: string) => ({ type: 'human' as const, id: userId })

contract('KIT-876 team embedder disclosure and Private Team opt-out (real Postgres)', () => {
  const spaceKey = embedderSpaceKey({ model: 'nomic-embed-text', revision: 'rev-1', dimensions: 3 })

  let embedderId = ''
  let openTeamId = ''
  let privateTeamId = ''
  let otherTeamId = ''

  beforeAll(() =>
    runtime
      .runPromise(
        Effect.gen(function* () {
          const db = yield* Db
          const teamCommands = yield* TeamCommands
          const now = yield* currentDate

          yield* db.insert(users).values([
            { id: ownerId, name: 'Owner', email: `${ownerId}@test.local`, emailVerified: true, createdAt: now },
            { id: memberId, name: 'Member', email: `${memberId}@test.local`, emailVerified: true, createdAt: now },
            { id: outsiderId, name: 'Outsider', email: `${outsiderId}@test.local`, emailVerified: true, createdAt: now }
          ])
          yield* db.insert(organizations).values({
            id: workspaceId,
            name: 'Embedder WS',
            slug: workspaceId,
            createdAt: now
          })
          yield* db.insert(members).values([
            { id: `${id}-m-owner`, organizationId: workspaceId, userId: ownerId, role: 'owner', createdAt: now },
            { id: `${id}-m-member`, organizationId: workspaceId, userId: memberId, role: 'member', createdAt: now },
            { id: `${id}-m-outsider`, organizationId: workspaceId, userId: outsiderId, role: 'member', createdAt: now }
          ])

          const openTeam = yield* teamCommands.create({
            workspaceId,
            name: 'Open Team',
            creator: UserId.make(ownerId),
            actor: humanActor(ownerId)
          })

          const privTeam = yield* teamCommands.create({
            workspaceId,
            name: 'Secret Team',
            creator: UserId.make(memberId),
            actor: humanActor(memberId)
          })

          const otherTeam = yield* teamCommands.create({
            workspaceId,
            name: 'Other Team',
            creator: UserId.make(ownerId),
            actor: humanActor(ownerId)
          })

          openTeamId = openTeam.id
          privateTeamId = privTeam.id
          otherTeamId = otherTeam.id

          // Make Secret Team private — starts opted in!
          yield* teamCommands.setVisibility({
            workspaceId,
            teamId: privTeam.id,
            visibility: 'private',
            actor: humanActor(memberId)
          })

          embedderId = createId()
          yield* db.insert(workspaceEmbedderSpaces).values({
            workspaceId,
            spaceKey,
            model: 'nomic-embed-text',
            revision: 'rev-1',
            dimensions: 3,
            firstSeenAt: now,
            lastSeenAt: now
          })
          yield* db.insert(embedders).values({
            id: embedderId,
            workspaceId,
            spaceKey,
            model: 'nomic-embed-text',
            revision: 'rev-1',
            dimensions: 3,
            state: 'active',
            createdBy: ownerId,
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(workspaceEmbedderSelection).values({
            workspaceId,
            embedderId,
            savedBy: ownerId,
            savedAt: now
          })

          return now
        })
      )
      .then(onlineAt =>
        startApp().then(started => {
          app = started
          const offlineAt = toDate(onlineAt.getTime() - 10 * 60 * 1000)

          return Promise.all([
            Effect.runPromise(
              seedRunner({
                runnerId: `${id}-ws-all`,
                runnerName: 'ws-all-runner',
                spaceKey,
                model: 'nomic-embed-text',
                revision: 'rev-1',
                dimensions: 3,
                routeKind: 'runner_host',
                routeHost: '127.0.0.1',
                lastHeartbeatAt: onlineAt,
                scopeKind: 'workspace',
                teamAccessMode: 'all'
              })
            ),
            Effect.runPromise(
              seedRunner({
                runnerId: `${id}-other-team`,
                runnerName: 'other-team-runner',
                spaceKey,
                model: 'nomic-embed-text',
                revision: 'rev-1',
                dimensions: 3,
                routeKind: 'network',
                routeHost: 'embed.other.internal',
                lastHeartbeatAt: offlineAt,
                scopeKind: 'team',
                scopeTeamId: otherTeamId
              })
            ),
            Effect.runPromise(
              seedRunner({
                runnerId: `${id}-member-personal`,
                runnerName: 'member-personal-runner',
                spaceKey,
                model: 'nomic-embed-text',
                revision: 'rev-1',
                dimensions: 3,
                routeKind: 'network',
                routeHost: 'embed.member.internal',
                lastHeartbeatAt: onlineAt,
                scopeKind: 'personal',
                ownerUserId: memberId,
                teamAccessMode: 'all'
              })
            ),
            Effect.runPromise(
              seedRunner({
                runnerId: `${id}-outsider-personal`,
                runnerName: 'outsider-personal-runner',
                spaceKey,
                model: 'nomic-embed-text',
                revision: 'rev-1',
                dimensions: 3,
                routeKind: 'network',
                routeHost: 'embed.outsider.internal',
                lastHeartbeatAt: onlineAt,
                scopeKind: 'personal',
                ownerUserId: outsiderId,
                teamAccessMode: 'all'
              })
            ),
            Effect.runPromise(
              seedRunner({
                runnerId: `${id}-role-runner`,
                runnerName: 'deploy-only-runner',
                spaceKey,
                model: 'nomic-embed-text',
                revision: 'rev-1',
                dimensions: 3,
                routeKind: 'network',
                routeHost: 'embed.role.internal',
                lastHeartbeatAt: onlineAt,
                scopeKind: 'workspace',
                teamAccessMode: 'all',
                role: 'deploy'
              })
            )
          ])
        })
      )
  )

  afterAll(() => runtime.dispose())

  it.effect(
    'discloses source kinds, query sending, all routes on Workspace view, and eligible routes on Team view',
    () =>
      Effect.gen(function* () {
        const wsRes = yield* apiJson(ownerId, `/v1/workspaces/${workspaceId}/embedder`)
        expect(wsRes.status).toBe(200)
        const ws = yield* decodeWorkspaceEmbedder(wsRes.json)

        expect(ws.disclosure.sourceKinds).toEqual([
          'decision',
          'doc',
          'kitman_feedback',
          'memory',
          'review_finding',
          'run_output',
          'task'
        ])
        expect(ws.disclosure.searchQueriesSent).toBe(true)
        expect(ws.disclosure.optOutNote).toBe(EmbedderOptOutDisclosure)
        expect(ws.disclosure.runners.map(runner => runner.runnerName)).toEqual([
          'deploy-only-runner',
          'member-personal-runner',
          'other-team-runner',
          'outsider-personal-runner',
          'ws-all-runner'
        ])
        expect(ws.disclosure.runners.find(runner => runner.runnerName === 'other-team-runner')?.online).toBe(false)

        // Team view for Secret Team (private, starts opted in) lists ONLY eligible Runners
        const secretRes = yield* apiJson(memberId, `/v1/workspaces/${workspaceId}/teams/${privateTeamId}/embedder`)
        expect(secretRes.status).toBe(200)
        const secret = yield* decodeTeamEmbedder(secretRes.json)

        expect(secret.visibility).toBe('private')
        expect(secret.optedOut).toBe(false)
        expect(secret.canChangeOptOut).toBe(true)
        expect(secret.disclosure.sourceKinds).toEqual([
          'decision',
          'doc',
          'kitman_feedback',
          'memory',
          'review_finding',
          'run_output',
          'task'
        ])
        expect(secret.disclosure.searchQueriesSent).toBe(true)
        expect(secret.disclosure.optOutNote).toBe(EmbedderOptOutDisclosure)
        expect(secret.disclosure.runners.map(runner => runner.runnerName)).toEqual([
          'member-personal-runner',
          'ws-all-runner'
        ])

        // Non-member (even Workspace owner!) gets 404 on Private Team embedder route (GET and PUT)
        const hiddenRes = yield* apiJson(ownerId, `/v1/workspaces/${workspaceId}/teams/${privateTeamId}/embedder`)
        expect(hiddenRes.status).toBe(404)

        const hiddenPutRes = yield* apiJson(ownerId, `/v1/workspaces/${workspaceId}/teams/${privateTeamId}/embedder`, {
          method: 'PUT',
          body: { optedOut: true }
        })

        expect(hiddenPutRes.status).toBe(404)

        // Shared Runner holding an active Work Unit in the Private Team sees canChangeOptOut: false and gets 403 on PUT
        yield* run(
          Effect.gen(function* () {
            const db = yield* Db
            const workspaceAccess = yield* WorkspaceAccessService
            const now = yield* currentDate
            const heldUnitId = createId()
            const sharedRunnerId = `${id}-ws-all`

            yield* db.insert(workUnits).values({
              id: heldUnitId,
              workspaceId,
              teamId: privateTeamId,
              runId: null,
              kind: 'embedding',
              resourceClass: 'io',
              status: 'active',
              leaseOwnerId: sharedRunnerId,
              payloadJson: { purpose: 'index', embedderId, spaceKey, sources: [] },
              capacitySlot: null,
              createdAt: now,
              updatedAt: now
            })

            const runnerActor = {
              actorType: 'agent' as const,
              actorId: `${sharedRunnerId}-agent`,
              agentId: `${sharedRunnerId}-agent`,
              runnerId: sharedRunnerId,
              workspaceId
            }

            const deps = {
              db,
              sourceKinds: registry.kinds(),
              requireWorkspaceMember: workspaceAccess.requireWorkspaceMember
            }

            const runnerView = yield* teamEmbedderForActor(deps, runnerActor, workspaceId, privateTeamId)
            expect(runnerView.canChangeOptOut).toBe(false)

            const runnerPutError = yield* Effect.flip(
              setTeamEmbedderForActor(deps, runnerActor, workspaceId, privateTeamId, { optedOut: true })
            )

            expect(runnerPutError).toBeInstanceOf(ForbiddenError)
            expect(runnerPutError).toMatchObject({ status: 403 })

            const [teamAfter] = yield* db
              .select({ embeddingOptedOut: teams.embeddingOptedOut })
              .from(teams)
              .where(eq(teams.id, privateTeamId))

            expect(teamAfter?.embeddingOptedOut).toBe(false)

            // Clean up synthetic unit so subsequent claim/opt-out assertions start fresh
            yield* db.delete(workUnits).where(eq(workUnits.id, heldUnitId))
          })
        )

        // Open Team view includes other non-role runners eligible for Open Team (excludes other-team-runner & build-only-runner)
        const openRes = yield* apiJson(ownerId, `/v1/workspaces/${workspaceId}/teams/${openTeamId}/embedder`)
        expect(openRes.status).toBe(200)
        const open = yield* decodeTeamEmbedder(openRes.json)

        expect(open.visibility).toBe('workspace')
        expect(open.canChangeOptOut).toBe(false)
        expect(open.disclosure.runners.map(runner => runner.runnerName)).toEqual([
          'member-personal-runner',
          'outsider-personal-runner',
          'ws-all-runner'
        ])

        // Open Team cannot opt out
        const refuseOpen = yield* apiJson(ownerId, `/v1/workspaces/${workspaceId}/teams/${openTeamId}/embedder`, {
          method: 'PUT',
          body: { optedOut: true }
        })

        expect(refuseOpen.status).toBe(400)

        // Other Team view includes offline team-scoped runner marked offline
        const otherRes = yield* apiJson(ownerId, `/v1/workspaces/${workspaceId}/teams/${otherTeamId}/embedder`)
        expect(otherRes.status).toBe(200)
        const other = yield* decodeTeamEmbedder(otherRes.json)

        expect(other.disclosure.runners.find(runner => runner.runnerName === 'other-team-runner')?.online).toBe(false)
      })
  )

  it.effect(
    'opts out atomically, hides opted-out Private Team from non-members, fences claims & completions, handles moves, and re-enqueues on opt-in and visibility change',
    () =>
      Effect.gen(function* () {
        const now = yield* currentDate

        // Seed a Task + accepted Memory + Decision in Secret Team, plus a control Task in Open Team
        const { secretTaskId, secretMemoryId, secretDecisionId, openTaskId } = yield* run(
          Effect.gen(function* () {
            const db = yield* Db
            const taskCommands = yield* TaskCommands

            const secretTask = yield* taskCommands.create({
              workspaceId,
              teamId: TeamId.make(privateTeamId),
              title: 'Secret task',
              description: 'Confidential plan',
              origin: { kind: 'manual' },
              actor: humanActor(memberId)
            })

            const openTask = yield* taskCommands.create({
              workspaceId,
              teamId: TeamId.make(openTeamId),
              title: 'Open task',
              description: 'Public plan',
              origin: { kind: 'manual' },
              actor: humanActor(ownerId)
            })

            const secretMemoryId = createId()
            const secretDecisionId = createId()

            yield* db.insert(memories).values({
              id: secretMemoryId,
              workspaceId,
              scopeType: 'task',
              scopeId: secretTask.id,
              content: 'Secret memory fact',
              status: 'accepted',
              createdByActorType: 'human',
              createdByActorId: memberId,
              approvedByUserId: memberId,
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(decisions).values({
              id: secretDecisionId,
              workspaceId,
              scopeType: 'task',
              scopeId: secretTask.id,
              title: 'Secret decision',
              decision: 'Keep secret',
              rationale: 'Private team',
              alternativesJson: [],
              consequencesJson: [],
              status: 'active',
              approvedByActorType: 'human',
              approvedByActorId: memberId,
              createdAt: now,
              updatedAt: now
            })
            // Queue the memory & decision and add a stored vector for secretTask
            yield* db
              .insert(embeddingSources)
              .values([
                {
                  workspaceId,
                  embedderId,
                  sourceType: 'memory',
                  sourceId: secretMemoryId,
                  parentType: 'memory',
                  parentId: secretMemoryId,
                  ownerTeamId: privateTeamId,
                  status: 'pending',
                  generation: 1n,
                  enqueuedAt: now
                },
                {
                  workspaceId,
                  embedderId,
                  sourceType: 'decision',
                  sourceId: secretDecisionId,
                  parentType: 'decision',
                  parentId: secretDecisionId,
                  ownerTeamId: privateTeamId,
                  status: 'pending',
                  generation: 1n,
                  enqueuedAt: now
                }
              ])
              .onConflictDoNothing()
            yield* db.insert(contextEmbeddings).values({
              id: createId(),
              workspaceId,
              ownerTeamId: privateTeamId,
              embedderId,
              sourceType: 'task',
              sourceId: secretTask.id,
              parentType: 'task',
              parentId: secretTask.id,
              sliceKind: 'title',
              sliceId: 'title',
              contentHash: 'hash-1',
              slicerVersion: 'task-v1',
              embedding: [1, 0, 0],
              createdAt: now,
              updatedAt: now
            })

            return {
              secretTaskId: secretTask.id,
              secretMemoryId,
              secretDecisionId,
              openTaskId: openTask.id
            }
          })
        )

        // Claim a leased index unit for Secret Team AND enqueue a query unit for Secret Team
        const leasedAndQuery = yield* run(
          Effect.gen(function* () {
            const db = yield* Db

            const claimed = yield* db.transaction(tx =>
              claimEmbeddingIn(
                tx,
                {
                  workspaceId,
                  runnerId: `${id}-ws-all`,
                  runnerReplicaId: `${id}-ws-all-replica`,
                  spaceKeys: [spaceKey],
                  maxInputs: 4,
                  wholeWorkspace: true,
                  everyTeam: true,
                  teamIds: [],
                  now
                },
                registry
              )
            )

            const queryUnitId = yield* db.transaction(tx =>
              enqueueQueryEmbeddingIn(tx, {
                workspaceId,
                teamId: privateTeamId,
                embedderId,
                spaceKey,
                query: 'top secret search text',
                now
              })
            )

            return { claimed: claimed.workUnit, queryUnitId }
          })
        )

        expect(leasedAndQuery.claimed?.teamId).toBe(privateTeamId)

        // Opt Secret Team OUT!
        const optOutRes = yield* apiJson(memberId, `/v1/workspaces/${workspaceId}/teams/${privateTeamId}/embedder`, {
          method: 'PUT',
          body: { optedOut: true }
        })

        expect(optOutRes.status).toBe(200)
        const optedOutState = yield* decodeTeamEmbedder(optOutRes.json)
        expect(optedOutState.optedOut).toBe(true)
        expect(optedOutState.disclosure.searchQueriesSent).toBe(false)

        // Opted-out Private Team is listed to member, NOT to non-member owner
        const wsAsMember = yield* decodeWorkspaceEmbedder(
          (yield* apiJson(memberId, `/v1/workspaces/${workspaceId}/embedder`)).json
        )

        expect(wsAsMember.optedOutPrivateTeams.map(team => team.teamId)).toEqual([privateTeamId])

        const wsAsOwner = yield* decodeWorkspaceEmbedder(
          (yield* apiJson(ownerId, `/v1/workspaces/${workspaceId}/embedder`)).json
        )

        expect(wsAsOwner.optedOutPrivateTeams).toEqual([])

        // Check DB invariants: helper, deleted vectors/statuses, canceled units with query text cleared, audit event
        yield* run(
          Effect.gen(function* () {
            const db = yield* Db

            expect(yield* isTeamEmbeddingOptedOutIn(db, workspaceId, privateTeamId)).toBe(true)
            expect(yield* isTeamEmbeddingOptedOutIn(db, workspaceId, openTeamId)).toBe(false)
            expect(yield* isTeamEmbeddingOptedOutIn(db, workspaceId, null)).toBe(false)
            expect(yield* isTeamEmbeddingOptedOutIn(db, workspaceId, 'missing-team-id')).toBe(true)

            const secretSources = yield* db
              .select()
              .from(embeddingSources)
              .where(
                and(eq(embeddingSources.workspaceId, workspaceId), eq(embeddingSources.ownerTeamId, privateTeamId))
              )

            expect(secretSources).toEqual([])

            const secretVectors = yield* db
              .select()
              .from(contextEmbeddings)
              .where(
                and(eq(contextEmbeddings.workspaceId, workspaceId), eq(contextEmbeddings.ownerTeamId, privateTeamId))
              )

            expect(secretVectors).toEqual([])

            const openSources = yield* db
              .select()
              .from(embeddingSources)
              .where(and(eq(embeddingSources.workspaceId, workspaceId), eq(embeddingSources.sourceId, openTaskId)))

            expect(openSources.length).toBe(1)

            const secretUnits = yield* db
              .select({ id: workUnits.id, status: workUnits.status, payloadJson: workUnits.payloadJson })
              .from(workUnits)
              .where(and(eq(workUnits.workspaceId, workspaceId), eq(workUnits.teamId, privateTeamId)))

            expect(secretUnits.length).toBeGreaterThanOrEqual(2)
            expect(secretUnits.every(unit => unit.status === 'canceled')).toBe(true)
            const queryUnit = secretUnits.find(unit => unit.id === leasedAndQuery.queryUnitId)
            expect(queryUnit?.payloadJson).not.toHaveProperty('query')

            const audits = yield* db
              .select({ action: auditEvents.action })
              .from(auditEvents)
              .where(and(eq(auditEvents.workspaceId, workspaceId), eq(auditEvents.entityId, privateTeamId)))

            expect(audits.some(event => event.action === 'team_embedder_opted_out')).toBe(true)

            // Audit log filters team_embedder events by readableTeam: non-member Workspace owner cannot see them, member can
            const ownerAudit = yield* listAuditEvents(db, {
              workspaceId,
              entityType: 'team_embedder',
              reader: { person: ownerId }
            })

            expect(ownerAudit.items.some(event => event.entityId === privateTeamId)).toBe(false)

            const memberAudit = yield* listAuditEvents(db, {
              workspaceId,
              entityType: 'team_embedder',
              reader: { person: memberId }
            })

            expect(
              memberAudit.items.some(
                event => event.entityId === privateTeamId && event.action === 'team_embedder_opted_out'
              )
            ).toBe(true)
          })
        )

        // Late completion on the canceled leased unit fails fencing and writes no vectors
        const lateUnit = leasedAndQuery.claimed

        if (lateUnit !== undefined) {
          const lateResult = yield* run(
            Effect.gen(function* () {
              const db = yield* Db

              return yield* db.transaction(tx =>
                completeEmbeddingIn(
                  tx,
                  {
                    unitId: lateUnit.id,
                    fencingToken: lateUnit.fencingToken,
                    runnerId: `${id}-ws-all`,
                    results: [
                      {
                        sourceType: 'task',
                        sourceId: secretTaskId,
                        sliceId: 'title',
                        vector: [0.5, 0.5, 0]
                      }
                    ],
                    refused: [],
                    usage: { inputTokens: 10 },
                    now
                  },
                  registry
                )
              )
            })
          )

          expect(lateResult.settled).toBe(false)
        }

        // Defense-in-depth: even if a stray row or query unit exists for the opted-out Team, claim skips it
        const strayClaim = yield* run(
          Effect.gen(function* () {
            const db = yield* Db

            yield* db.insert(embeddingSources).values({
              workspaceId,
              embedderId,
              sourceType: 'task',
              sourceId: secretTaskId,
              parentType: 'task',
              parentId: secretTaskId,
              ownerTeamId: privateTeamId,
              status: 'pending',
              generation: 1n,
              enqueuedAt: now
            })

            return yield* db.transaction(tx =>
              claimEmbeddingIn(
                tx,
                {
                  workspaceId,
                  runnerId: `${id}-member-personal`,
                  runnerReplicaId: `${id}-member-personal-replica`,
                  spaceKeys: [spaceKey],
                  maxInputs: 4,
                  personalOwnerUserId: memberId,
                  everyTeam: true,
                  teamIds: [],
                  now
                },
                registry
              )
            )
          })
        )
        // Must NOT claim secretTaskId (it may claim openTaskId instead)

        expect(strayClaim.workUnit?.teamId).not.toBe(privateTeamId)

        // Move a Task with accepted Memory/Decision and a Repository with Memory INTO opted-out Secret Team -> deletes vectors & cancels leased unit
        const movedIds = yield* run(
          Effect.gen(function* () {
            const db = yield* Db
            const taskCommands = yield* TaskCommands
            const owners = yield* Owners

            // Make owner a member of Secret Team so they can move resources into it
            yield* db.insert(teamMembers).values({
              id: `${id}-tm-owner-secret`,
              teamId: privateTeamId,
              userId: ownerId,
              createdAt: now
            })

            const movedTask = yield* taskCommands.create({
              workspaceId,
              teamId: TeamId.make(openTeamId),
              title: 'Will move into opted-out',
              origin: { kind: 'manual' },
              actor: humanActor(ownerId)
            })

            const movedRepoId = createId()
            const repoMemoryId = createId()

            yield* db.insert(repoBindings).values({
              id: movedRepoId,
              workspaceId,
              teamId: openTeamId,
              provider: 'github',
              host: 'github.com',
              owner: 'org',
              name: movedRepoId,
              defaultTargetBranch: 'main',
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(memories).values({
              id: repoMemoryId,
              workspaceId,
              scopeType: 'repository',
              scopeId: movedRepoId,
              content: 'Repo fact',
              status: 'accepted',
              createdByActorType: 'human',
              createdByActorId: ownerId,
              approvedByUserId: ownerId,
              createdAt: now,
              updatedAt: now
            })

            const leasedForMoveId = createId()
            yield* db.insert(workUnits).values({
              id: leasedForMoveId,
              workspaceId,
              teamId: openTeamId,
              runId: null,
              kind: 'embedding',
              resourceClass: 'io',
              status: 'active',
              payloadJson: { purpose: 'index', embedderId, spaceKey, sources: [] },
              capacitySlot: null,
              createdAt: now,
              updatedAt: now
            })
            yield* db
              .update(embeddingSources)
              .set({ leaseWorkUnitId: leasedForMoveId })
              .where(and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.sourceId, movedTask.id)))

            yield* taskCommands.moveToTeam({
              workspaceId,
              taskId: movedTask.id,
              teamId: TeamId.make(privateTeamId),
              actor: humanActor(ownerId)
            })

            const [afterMoveUnit] = yield* db
              .select({ status: workUnits.status })
              .from(workUnits)
              .where(eq(workUnits.id, leasedForMoveId))

            expect(afterMoveUnit?.status).toBe('canceled')

            const afterMoveSource = yield* db
              .select()
              .from(embeddingSources)
              .where(and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.sourceId, movedTask.id)))

            expect(afterMoveSource).toEqual([])

            yield* owners.move({
              workspaceId,
              ref: { kind: 'repository', id: movedRepoId },
              team: privateTeamId,
              actor: { actorType: 'human', actorId: ownerId, userId: ownerId, workspaceRole: 'owner' }
            })

            // Moving OUT of opted-out Secret Team re-enqueues the Task and Repository's accepted Memory!
            yield* taskCommands.moveToTeam({
              workspaceId,
              taskId: movedTask.id,
              teamId: TeamId.make(openTeamId),
              actor: humanActor(ownerId)
            })
            yield* owners.move({
              workspaceId,
              ref: { kind: 'repository', id: movedRepoId },
              team: openTeamId,
              actor: { actorType: 'human', actorId: ownerId, userId: ownerId, workspaceRole: 'owner' }
            })

            const reEnqueuedTask = yield* db
              .select()
              .from(embeddingSources)
              .where(and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.sourceId, movedTask.id)))

            expect(reEnqueuedTask.length).toBe(1)
            expect(reEnqueuedTask[0]?.ownerTeamId).toBe(openTeamId)

            const reEnqueuedRepoMem = yield* db
              .select()
              .from(embeddingSources)
              .where(and(eq(embeddingSources.embedderId, embedderId), eq(embeddingSources.sourceId, repoMemoryId)))

            expect(reEnqueuedRepoMem.length).toBe(1)
            expect(reEnqueuedRepoMem[0]?.ownerTeamId).toBe(openTeamId)

            return { movedTaskId: movedTask.id }
          })
        )

        expect(movedIds.movedTaskId).toBeTruthy()

        // Opting back IN enqueues Secret Team's sources (task, accepted memory, decision)
        const optInRes = yield* apiJson(memberId, `/v1/workspaces/${workspaceId}/teams/${privateTeamId}/embedder`, {
          method: 'PUT',
          body: { optedOut: false }
        })

        expect(optInRes.status).toBe(200)
        expect((yield* decodeTeamEmbedder(optInRes.json)).optedOut).toBe(false)

        yield* run(
          Effect.gen(function* () {
            const db = yield* Db

            const rows = yield* db
              .select({ sourceType: embeddingSources.sourceType, sourceId: embeddingSources.sourceId })
              .from(embeddingSources)
              .where(
                and(eq(embeddingSources.workspaceId, workspaceId), eq(embeddingSources.ownerTeamId, privateTeamId))
              )

            const keys = new Set(rows.map(row => `${row.sourceType}:${row.sourceId}`))
            expect(keys.has(`task:${secretTaskId}`)).toBe(true)
            expect(keys.has(`memory:${secretMemoryId}`)).toBe(true)
            expect(keys.has(`decision:${secretDecisionId}`)).toBe(true)
          })
        )

        // Opt out again, then switch visibility private -> workspace -> clears flag & enqueues all sources!
        expect(
          (yield* apiJson(memberId, `/v1/workspaces/${workspaceId}/teams/${privateTeamId}/embedder`, {
            method: 'PUT',
            body: { optedOut: true }
          })).status
        ).toBe(200)

        yield* run(
          Effect.gen(function* () {
            const db = yield* Db
            const teamCommands = yield* TeamCommands

            yield* teamCommands.setVisibility({
              workspaceId,
              teamId: TeamId.make(privateTeamId),
              visibility: 'workspace',
              actor: humanActor(memberId)
            })

            const [teamRow] = yield* db
              .select({ visibility: teams.visibility, embeddingOptedOut: teams.embeddingOptedOut })
              .from(teams)
              .where(eq(teams.id, privateTeamId))

            expect(teamRow).toEqual({ visibility: 'workspace', embeddingOptedOut: false })

            const rows = yield* db
              .select({ sourceType: embeddingSources.sourceType, sourceId: embeddingSources.sourceId })
              .from(embeddingSources)
              .where(
                and(eq(embeddingSources.workspaceId, workspaceId), eq(embeddingSources.ownerTeamId, privateTeamId))
              )

            const keys = new Set(rows.map(row => `${row.sourceType}:${row.sourceId}`))
            expect(keys.has(`task:${secretTaskId}`)).toBe(true)
            expect(keys.has(`memory:${secretMemoryId}`)).toBe(true)
            expect(keys.has(`decision:${secretDecisionId}`)).toBe(true)
          })
        )

        // Ensure taskTeams row exists for sanity
        yield* run(
          Effect.gen(function* () {
            const db = yield* Db
            const [row] = yield* db.select().from(taskTeams).where(eq(taskTeams.teamId, privateTeamId))
            expect(row).toBeDefined()
          })
        )
      })
  )

  it.effect('serializes concurrent opt-out against moves IN/OUT without leaking rows or dropping sources', () =>
    Effect.gen(function* () {
      const now = yield* currentDate

      // Seed a private team, a task starting inside openTeamId (to move INTO racePrivId),
      // and a standalone accepted memory starting inside racePrivId (to move OUT to openTeamId)
      const { racePrivId, intoTaskId, outMemoryId } = yield* run(
        Effect.gen(function* () {
          const db = yield* Db
          const taskCommands = yield* TaskCommands
          const teamCommands = yield* TeamCommands

          const racePriv = yield* teamCommands.create({
            workspaceId,
            name: 'Race Private Team',
            creator: UserId.make(ownerId),
            actor: humanActor(ownerId)
          })

          yield* teamCommands.setVisibility({
            workspaceId,
            teamId: TeamId.make(racePriv.id),
            visibility: 'private',
            actor: humanActor(ownerId)
          })

          const intoTask = yield* taskCommands.create({
            workspaceId,
            teamId: TeamId.make(openTeamId),
            title: 'Race into opted-out team',
            origin: { kind: 'manual' },
            actor: humanActor(ownerId)
          })

          const outMemoryId = createId()
          yield* db.insert(memories).values({
            id: outMemoryId,
            workspaceId,
            scopeType: 'team',
            scopeId: racePriv.id,
            content: 'Race out memory',
            status: 'accepted',
            createdByActorType: 'human',
            createdByActorId: ownerId,
            approvedByUserId: ownerId,
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(embeddingSources).values({
            workspaceId,
            embedderId,
            sourceType: 'memory',
            sourceId: outMemoryId,
            parentType: 'memory',
            parentId: outMemoryId,
            ownerTeamId: racePriv.id,
            status: 'pending',
            generation: 1n,
            enqueuedAt: now
          })

          return { racePrivId: racePriv.id, intoTaskId: intoTask.id, outMemoryId }
        })
      )

      // Fire opt-out, move INTO, and move OUT concurrently against real Postgres
      const [optOutRes] = yield* Effect.all(
        [
          apiJson(ownerId, `/v1/workspaces/${workspaceId}/teams/${racePrivId}/embedder`, {
            method: 'PUT',
            body: { optedOut: true }
          }),
          run(
            Effect.gen(function* () {
              const taskCommands = yield* TaskCommands
              yield* taskCommands.moveToTeam({
                workspaceId,
                taskId: intoTaskId,
                teamId: TeamId.make(racePrivId),
                actor: humanActor(ownerId)
              })
            })
          ),
          run(
            Effect.gen(function* () {
              const owners = yield* Owners
              yield* owners.move({
                workspaceId,
                ref: { kind: 'memory', id: outMemoryId },
                team: openTeamId,
                actor: { actorType: 'human', actorId: ownerId, userId: ownerId, workspaceRole: 'owner' }
              })
            })
          )
        ],
        { concurrency: 'unbounded' }
      )

      expect(optOutRes.status).toBe(200)

      yield* run(
        Effect.gen(function* () {
          const db = yield* Db

          // Invariant 1: NEVER leave any embedding_sources or context_embeddings under the opted-out Private Team
          const leakedSources = yield* db
            .select()
            .from(embeddingSources)
            .where(and(eq(embeddingSources.workspaceId, workspaceId), eq(embeddingSources.ownerTeamId, racePrivId)))

          expect(leakedSources).toEqual([])

          const leakedVectors = yield* db
            .select()
            .from(contextEmbeddings)
            .where(and(eq(contextEmbeddings.workspaceId, workspaceId), eq(contextEmbeddings.ownerTeamId, racePrivId)))

          expect(leakedVectors).toEqual([])

          // Invariant 2: Moved-out accepted Memory MUST remain queued under openTeamId (never silently dropped)
          const outSources = yield* db
            .select()
            .from(embeddingSources)
            .where(
              and(
                eq(embeddingSources.workspaceId, workspaceId),
                eq(embeddingSources.sourceType, 'memory'),
                eq(embeddingSources.sourceId, outMemoryId)
              )
            )

          expect(outSources.length).toBe(1)
          expect(outSources[0]?.ownerTeamId).toBe(openTeamId)
        })
      )
    })
  )

  it.effect('completeEmbeddingIn does not overwrite canceled status when unit is canceled mid-settlement', () =>
    Effect.gen(function* () {
      const now = yield* currentDate

      yield* run(
        Effect.gen(function* () {
          const db = yield* Db
          const taskCommands = yield* TaskCommands

          const task = yield* taskCommands.create({
            workspaceId,
            teamId: TeamId.make(openTeamId),
            title: 'Mid-settlement cancel check',
            origin: { kind: 'manual' },
            actor: humanActor(ownerId)
          })

          const claimed = yield* db.transaction(tx =>
            claimEmbeddingIn(
              tx,
              {
                workspaceId,
                runnerId: `${id}-ws-all`,
                runnerReplicaId: `${id}-ws-all-replica`,
                spaceKeys: [spaceKey],
                maxInputs: 4,
                wholeWorkspace: true,
                everyTeam: true,
                teamIds: [],
                now
              },
              registry
            )
          )

          const unit = claimed.workUnit
          expect(unit).toBeDefined()

          if (unit === undefined) return

          // Wrap registry so handler.read cancels unit.id inside the settlement transaction
          const cancelingRegistry = makeEmbeddingSourceRegistry([
            {
              ...taskEmbeddingSource,
              read: (tx, sourceId) =>
                Effect.gen(function* () {
                  yield* tx.update(workUnits).set({ status: 'canceled' }).where(eq(workUnits.id, unit.id))

                  return yield* taskEmbeddingSource.read(tx, sourceId)
                })
            },
            memoryEmbeddingSource,
            decisionEmbeddingSource
          ])

          const result = yield* db.transaction(tx =>
            completeEmbeddingIn(
              tx,
              {
                unitId: unit.id,
                fencingToken: unit.fencingToken,
                runnerId: `${id}-ws-all`,
                results: [
                  {
                    sourceType: 'task',
                    sourceId: task.id,
                    sliceId: 'title',
                    vector: [0.1, 0.2, 0.3]
                  }
                ],
                refused: [],
                usage: { inputTokens: 5 },
                now
              },
              cancelingRegistry
            )
          )

          expect(result.settled).toBe(false)

          const [unitAfter] = yield* db
            .select({ status: workUnits.status })
            .from(workUnits)
            .where(eq(workUnits.id, unit.id))

          expect(unitAfter?.status).toBe('canceled')
        })
      )
    })
  )
})
