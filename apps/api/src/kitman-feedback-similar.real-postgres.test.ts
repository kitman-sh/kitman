import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  claimEmbeddingIn,
  completeEmbeddingIn,
  EmbedderIndex,
  EmbedderIndexLive,
  EmbeddingSourceRegistry,
  EmbeddingSourceRegistryLive,
  KITMAN_FEEDBACK_SOURCE_TYPE,
  KitmanDb,
  makeKitmanFeedbackEmbeddingSource,
  runEmbedderLifecyclePass,
  SimilarService
} from '@kitman/application'
import { createId, embedderSpaceKey } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  contextEmbeddings,
  embedderKindEnumerations,
  embedders,
  embeddingSources,
  kitmanFeedback,
  members,
  organizations,
  runnerReplicas,
  runners,
  tasks,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import { TeamReader } from '@kitman/db/team-reader'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTeam } from '@kitman/db/test-tasks'
import { and, eq, sql } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import type { ActorContext } from './auth/actor-context'
import { teamReaderOf } from './auth/actor-context'
import { AppConfig, AppConfigLive } from './infra/config'
import { PgClientLive } from './infra/db'
import { AppLayer } from './layer'
import { KitmanFeedbackService } from './services/kitman-feedback.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `kitman-feedback-similar-${process.pid}-${wallClockMillis()}-${createId()}`

const kitmanWorkspace = `${id}-kitman`

const triageTeam = `${id}-triage-team`

const openTeam = `${id}-open-team`

const senderWorkspace = `${id}-sender-ws`

const triagerId = `${id}-triager`

const senderId = `${id}-sender`

const outsiderMemberId = `${id}-outsider-member`

const taskReaderId = `${id}-task-reader`

const otherWorkspaceUserId = `${id}-other-ws-user`

const embedderId = `${id}-embedder`

const backfillingEmbedderId = `${id}-embedder-backfill`

const runnerId = `${id}-runner`

const replicaId = `${id}-replica`

const spaceKey = embedderSpaceKey({ model: 'stub-embedder', revision: 'v1', dimensions: 3 })

const TestEmbedderIndexLive = EmbedderIndexLive.pipe(Layer.provide(PgClientLive.pipe(Layer.provide(AppConfigLive))))

const TestEmbeddingSourceRegistryLive = EmbeddingSourceRegistryLive([
  makeKitmanFeedbackEmbeddingSource({ destination: { workspaceId: kitmanWorkspace, teamId: triageTeam } })
])

const runtime = ManagedRuntime.make(
  Layer.mergeAll(AppLayer, AppConfigLive, TestEmbedderIndexLive, TestEmbeddingSourceRegistryLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'http://localhost:3000',
          KITMAN_HOSTING: 'cloud',
          KITMAN_VERSION: '0.12.3',
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`,
          NPM_CONFIG_REGISTRY: 'http://127.0.0.1:9',
          KITMAN_FEEDBACK_WORKSPACE_ID: kitmanWorkspace,
          KITMAN_FEEDBACK_TEAM_ID: triageTeam
        })
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

/** Sign-in stubbed: the bearer token is the person's id. */
const stubAuth = {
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

const started = Effect.runSync(
  Effect.cached(
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const context = yield* Effect.context<never>()

          // SAFETY: the stub covers the auth calls the routes under test make.
          return yield* createApp({ context, config: yield* AppConfig, auth: stubAuth as never })
        })
      )
    )
  )
)

const getTaskFeedbackHttp = (userId: string, taskId: string) =>
  Effect.promise(() =>
    Effect.runPromise(started).then(app =>
      app.handle(
        new Request(`http://kitman.test/v1/tasks/${encodeURIComponent(taskId)}/feedback`, {
          headers: { authorization: `Bearer ${userId}` }
        })
      )
    )
  )

const db = <A, E>(fn: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => inApp(Effect.flatMap(KitmanDb, fn))

const human = (userId: string): ActorContext => ({
  actorType: 'human',
  actorId: userId,
  userId
})

const autonomousAgent = (workspaceId: string, idOverride?: string): ActorContext => ({
  actorType: 'agent',
  actorId: idOverride ?? `${workspaceId}-agent`,
  agentId: idOverride ?? `${workspaceId}-agent`,
  workspaceId,
  activeWorkspaceId: workspaceId
})

const sendPersonIdea = (actor: ActorContext, workspaceId: string, text: string) =>
  inApp(
    Effect.gen(function* () {
      const feedback = yield* KitmanFeedbackService
      const preview = yield* feedback.preview(actor, workspaceId, { kind: 'idea', text })

      return yield* feedback.send(actor, workspaceId, { previewToken: preview.previewToken })
    })
  )

/** Stub Runner: claims pending `kitman_feedback` embedding units and completes them with deterministic 3D vectors. */
const drainWithStubRunner = (vectorForText: (text: string) => readonly number[]) =>
  inApp(
    Effect.gen(function* () {
      const kitmanDb = yield* KitmanDb
      const registry = yield* EmbeddingSourceRegistry
      const seen: { sourceType: string; sourceId: string; text: string }[] = []

      for (;;) {
        const claim = yield* kitmanDb.transaction(tx =>
          claimEmbeddingIn(
            tx,
            {
              runnerId,
              runnerReplicaId: replicaId,
              workspaceId: kitmanWorkspace,
              teamIds: [triageTeam],
              wholeWorkspace: true,
              spaceKeys: [spaceKey],
              maxInputs: 20
            },
            registry
          )
        )

        const unit = claim.workUnit

        if (unit === undefined) return seen

        const results = (unit.sources ?? []).flatMap(source =>
          source.slices.map(slice => {
            seen.push({ sourceType: source.sourceType, sourceId: source.sourceId, text: slice.text })

            return {
              sourceType: source.sourceType,
              sourceId: source.sourceId,
              sliceId: slice.sliceId,
              vector: vectorForText(slice.text)
            }
          })
        )

        yield* kitmanDb.transaction(tx =>
          completeEmbeddingIn(
            tx,
            {
              unitId: unit.id,
              fencingToken: unit.fencingToken,
              results,
              refused: [],
              usage: { inputTokens: results.length * 4 }
            },
            registry
          )
        )
      }
    })
  )

const findSimilarAs = (
  actor: ActorContext,
  input: Omit<Parameters<SimilarService['Service']['find']>[0], 'actor' | 'workspaceId'>
) =>
  inApp(
    Effect.gen(function* () {
      const similar = yield* SimilarService

      return yield* similar.find({
        ...input,
        workspaceId: kitmanWorkspace,
        actor: {
          actorType: actor.actorType,
          actorId: actor.actorId,
          ...(actor.actorType === 'delegated_agent' ? { delegatedByUserId: actor.delegatedByUserId } : undefined)
        }
      })
    }).pipe(Effect.provideService(TeamReader, teamReaderOf(actor)))
  )

const seeded = Effect.runSync(
  Effect.cached(
    db(d =>
      Effect.gen(function* () {
        const now = toDate(wallClockMillis())

        yield* d.insert(organizations).values([
          { id: kitmanWorkspace, name: 'Kitman', slug: kitmanWorkspace, createdAt: now },
          { id: senderWorkspace, name: 'Sender Co', slug: senderWorkspace, createdAt: now }
        ])

        yield* d.insert(users).values(
          [triagerId, senderId, outsiderMemberId, taskReaderId, otherWorkspaceUserId].map(userId => ({
            id: userId,
            name: userId,
            email: `${userId}@example.test`,
            emailVerified: true,
            createdAt: now,
            updatedAt: now
          }))
        )

        yield* d.insert(members).values([
          { id: `${triagerId}-m`, organizationId: kitmanWorkspace, userId: triagerId, role: 'member', createdAt: now },
          { id: `${senderId}-m`, organizationId: senderWorkspace, userId: senderId, role: 'owner', createdAt: now },
          {
            id: `${otherWorkspaceUserId}-m`,
            organizationId: senderWorkspace,
            userId: otherWorkspaceUserId,
            role: 'member',
            createdAt: now
          },
          {
            id: `${senderId}-km`,
            organizationId: kitmanWorkspace,
            userId: senderId,
            role: 'member',
            createdAt: now
          },
          {
            id: `${outsiderMemberId}-m`,
            organizationId: kitmanWorkspace,
            userId: outsiderMemberId,
            role: 'member',
            createdAt: now
          },
          {
            id: `${taskReaderId}-m`,
            organizationId: kitmanWorkspace,
            userId: taskReaderId,
            role: 'member',
            createdAt: now
          }
        ])

        // Destination triage Team is PRIVATE so only triagers (or linked-Task readers) may read its Feedback.
        yield* seedTeam(d, { workspaceId: kitmanWorkspace, teamId: triageTeam, key: 'KFS' })
        yield* d.update(teams).set({ visibility: 'private' }).where(eq(teams.id, triageTeam))
        yield* d.insert(teamMembers).values({ id: `${triagerId}-tm`, teamId: triageTeam, userId: triagerId })

        // An open Team in Kitman's Workspace for testing linked-Task reader access when a Feedback Task is moved.
        yield* seedTeam(d, { workspaceId: kitmanWorkspace, teamId: openTeam, key: 'KFO' })

        // Stub Runner serving the destination workspace.
        const hostId = `${runnerId}-host`
        const agentId = `${runnerId}-agent`

        yield* d.insert(agentHosts).values({
          id: hostId,
          name: 'Stub Host',
          status: 'active',
          createdAt: now,
          updatedAt: now
        })

        yield* d.insert(agents).values({
          id: agentId,
          name: 'Stub Runner Agent',
          hostId,
          status: 'active',
          mode: 'autonomous',
          publicKey: '{}',
          createdAt: now,
          updatedAt: now
        })

        yield* d.insert(runners).values({
          id: runnerId,
          workspaceId: kitmanWorkspace,
          agentIdentityId: agentId,
          name: 'Stub Embedding Runner',
          scopeKind: 'workspace',
          teamAccessMode: 'all',
          status: 'active',
          credentialProvisionedAt: now,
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

        yield* d.insert(runnerReplicas).values({
          id: replicaId,
          workspaceId: kitmanWorkspace,
          runnerId,
          name: 'primary',
          status: 'active',
          healthStatus: 'healthy',
          capacityJson: { ioConcurrency: 1, computeConcurrency: 1 },
          lastHeartbeatAt: now,
          createdAt: now,
          updatedAt: now
        })

        // Already-active Embedder with no `kitman_feedback` enumeration record yet.
        yield* d.insert(embedders).values({
          id: embedderId,
          workspaceId: kitmanWorkspace,
          spaceKey,
          model: 'stub-embedder',
          revision: 'v1',
          dimensions: 3,
          state: 'active',
          createdBy: triagerId,
          createdAt: now
        })
      })
    )
  )
)

contract('KIT-887: kitman_feedback duplicate candidates on real PostgreSQL', () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(seeded)))

  afterAll(() =>
    runtime
      .runPromise(
        Effect.gen(function* () {
          const index = yield* EmbedderIndex

          yield* index.drop({ embedderId }).pipe(Effect.ignore)
          yield* index.drop({ embedderId: backfillingEmbedderId }).pipe(Effect.ignore)
        })
      )
      .finally(() => runtime.dispose())
  )

  it.effect(
    'queues pre-existing Feedback via enumeration for an active Embedder and matches by meaning without shared words',
    () =>
      Effect.gen(function* () {
        yield* seeded

        // 1. Insert a Feedback item directly (simulating Feedback filed BEFORE `kitman_feedback` was registered).
        const preExistingId = `${id}-preexisting-fb`
        const preExistingTaskId = `${id}-preexisting-task`
        const preExistingText = 'Export dashboard reports as CSV spreadsheets'

        yield* db(d =>
          Effect.gen(function* () {
            const [state] = yield* d.select({ id: teams.id }).from(teams).where(eq(teams.id, triageTeam)).limit(1)

            expect(state).toBeDefined()

            const stateRow = yield* d.execute<{ id: string }>(
              sql`SELECT id FROM workflow_states WHERE team_id = ${triageTeam} AND category = 'triage' LIMIT 1`
            )

            const typeRow = yield* d.execute<{ id: string }>(
              sql`SELECT id FROM task_types WHERE workspace_id = ${kitmanWorkspace} LIMIT 1`
            )

            const stateId = stateRow.rows[0]?.id
            const typeId = typeRow.rows[0]?.id

            if (stateId === undefined || typeId === undefined) throw new Error('Expected seeded state and task type')

            yield* d.insert(tasks).values({
              id: preExistingTaskId,
              workspaceId: kitmanWorkspace,
              teamId: triageTeam,
              taskKey: 'KFS-901',
              number: 901,
              title: 'Idea from Kitman Feedback',
              description: encodeJsonStringSync({ kind: 'idea', text: preExistingText }),
              typeId,
              stateId,
              stateCategory: 'triage',
              priority: 0,
              creatorActorType: 'system',
              creatorActorId: 'kitman_feedback',
              originJson: { kind: 'manual' },
              acceptanceCriteriaJson: [],
              outOfScopeJson: [],
              plannedPathsJson: [],
              sortKey: '0000000901',
              revision: 1
            })

            yield* d.insert(kitmanFeedback).values({
              id: preExistingId,
              submissionId: `${id}-preexisting-sub`,
              kind: 'idea',
              payload: { kind: 'idea', text: preExistingText, kitmanVersion: '0.12.3', hosting: 'cloud' },
              senderWorkspaceId: senderWorkspace,
              senderType: 'person',
              senderId,
              taskId: preExistingTaskId,
              status: 'received'
            })
          })
        )

        // Confirm no embedding source exists yet before enumeration.
        const beforeRows = yield* db(d =>
          d
            .select()
            .from(embeddingSources)
            .where(
              and(
                eq(embeddingSources.embedderId, embedderId),
                eq(embeddingSources.sourceType, KITMAN_FEEDBACK_SOURCE_TYPE),
                eq(embeddingSources.sourceId, preExistingId)
              )
            )
        )

        expect(beforeRows).toHaveLength(0)

        // Run embedder lifecycle pass on the ALREADY-ACTIVE Embedder: enumerates `kitman_feedback`!
        const pass = yield* inApp(runEmbedderLifecyclePass({ workspaceId: kitmanWorkspace }))

        expect(pass.enumeratedPages).toBeGreaterThanOrEqual(1)

        const enumRows = yield* db(d =>
          d
            .select()
            .from(embedderKindEnumerations)
            .where(
              and(
                eq(embedderKindEnumerations.embedderId, embedderId),
                eq(embedderKindEnumerations.kind, KITMAN_FEEDBACK_SOURCE_TYPE)
              )
            )
        )

        expect(enumRows[0]?.completedAt).not.toBeNull()

        const queuedRows = yield* db(d =>
          d
            .select()
            .from(embeddingSources)
            .where(
              and(
                eq(embeddingSources.embedderId, embedderId),
                eq(embeddingSources.sourceType, KITMAN_FEEDBACK_SOURCE_TYPE),
                eq(embeddingSources.sourceId, preExistingId)
              )
            )
        )

        expect(queuedRows).toHaveLength(1)
        expect(queuedRows[0]?.ownerTeamId).toBe(triageTeam)
        expect(queuedRows[0]?.parentType).toBe(KITMAN_FEEDBACK_SOURCE_TYPE)
        expect(queuedRows[0]?.parentId).toBe(preExistingId)

        // 2. Also file a new idea via KitmanFeedbackService (no overlapping words with pre-existing idea).
        const newIdeaText = 'Download analytics tables for Excel'
        const newIdea = yield* sendPersonIdea(human(senderId), senderWorkspace, newIdeaText)

        // Verify agent bug payloads (no person text) are ineligible.
        const agentBugId = `${id}-agent-bug-fb`

        yield* db(d =>
          d.insert(kitmanFeedback).values({
            id: agentBugId,
            submissionId: `${id}-agent-bug-sub`,
            kind: 'bug',
            payload: {
              kind: 'bug',
              evidence: { failures: [] },
              kitmanVersion: '0.12.3',
              hosting: 'cloud'
            },
            senderWorkspaceId: senderWorkspace,
            senderType: 'agent',
            senderId: `${senderWorkspace}-agent`,
            status: 'received'
          })
        )

        const agentBugRead = yield* db(d =>
          d.transaction(tx =>
            makeKitmanFeedbackEmbeddingSource({
              destination: { workspaceId: kitmanWorkspace, teamId: triageTeam }
            }).read(tx, agentBugId)
          )
        )

        expect(agentBugRead).toMatchObject({ status: 'found', eligible: false, slices: [] })

        // 3. Stub Runner embeds both ideas with cosine-close vectors (no shared words!), plus an unrelated idea far away.
        const unrelatedIdeaText = 'Dark mode toggle for settings'
        yield* sendPersonIdea(human(senderId), senderWorkspace, unrelatedIdeaText)

        const embedded = yield* drainWithStubRunner(text => {
          if (text === preExistingText) return [1, 0, 0]

          if (text === newIdeaText) return [0.99, 0.14, 0]

          return [0, 0, 1]
        })

        // Only the person's own text is sent to the stub Runner (never the JSON envelope or metadata).
        expect(embedded.map(item => item.text)).toEqual(
          expect.arrayContaining([preExistingText, newIdeaText, unrelatedIdeaText])
        )

        for (const item of embedded) {
          expect(item.sourceType).toBe(KITMAN_FEEDBACK_SOURCE_TYPE)
          expect(item.text).not.toContain('kitmanVersion')
        }

        // Verify stored vectors carry owner_team_id = triageTeam and parent = the item itself.
        const stored = yield* db(d =>
          d
            .select({
              sourceId: contextEmbeddings.sourceId,
              ownerTeamId: contextEmbeddings.ownerTeamId,
              parentType: contextEmbeddings.parentType,
              parentId: contextEmbeddings.parentId
            })
            .from(contextEmbeddings)
            .where(
              and(
                eq(contextEmbeddings.embedderId, embedderId),
                eq(contextEmbeddings.sourceType, KITMAN_FEEDBACK_SOURCE_TYPE),
                eq(contextEmbeddings.sourceId, preExistingId)
              )
            )
        )

        expect(stored).toEqual([
          {
            sourceId: preExistingId,
            ownerTeamId: triageTeam,
            parentType: KITMAN_FEEDBACK_SOURCE_TYPE,
            parentId: preExistingId
          }
        ])

        // 4. Triager queries similar(to: { kind: 'kitman_feedback', id: newIdea.id }, kinds: ['kitman_feedback', 'task'], scope: triageTeam).
        const result = yield* findSimilarAs(human(triagerId), {
          scope: { teamId: triageTeam },
          to: { kind: 'kitman_feedback', id: newIdea.id },
          kinds: ['kitman_feedback', 'task']
        })

        expect(result.mode).toBe('hybrid')
        const match = result.items.find(item => item.kind === 'kitman_feedback' && item.id === preExistingId)

        expect(match).toBeDefined()
        expect(match?.matchedBy).toBe('vector')
        expect(match?.title).toBe(preExistingText)
        expect(match?.link).toBe('/work/tasks/KFS-901')
        expect(match?.owner).toEqual({ kind: 'team', teamId: triageTeam })
      })
  )

  it.effect(
    'refuses sender, non-triager Workspace member, and autonomous agent; allows triager and linked-Task reader',
    () =>
      Effect.gen(function* () {
        yield* seeded

        const secretIdea = yield* sendPersonIdea(
          human(senderId),
          senderWorkspace,
          'Automate weekly billing reconciliation invoices'
        )

        const [secretRow] = yield* db(d =>
          d.select({ taskId: kitmanFeedback.taskId }).from(kitmanFeedback).where(eq(kitmanFeedback.id, secretIdea.id))
        )

        const secretTaskId = secretRow?.taskId

        if (secretTaskId === undefined || secretTaskId === null) throw new Error('Expected secret idea taskId')

        // Embed so both vector and lexical legs have the item.
        yield* drainWithStubRunner(() => [0.5, 0.5, 0.7])

        // Sender (even though also a Workspace member in kitmanWorkspace!) reads nothing through `kitman_feedback`.
        const senderScopedExit = yield* Effect.exit(
          findSimilarAs(human(senderId), {
            scope: { teamId: triageTeam },
            to: { kind: 'kitman_feedback', id: secretIdea.id },
            kinds: ['kitman_feedback', 'task']
          })
        )

        expect(Exit.isFailure(senderScopedExit)).toBe(true)

        const senderWorkspaceSeedExit = yield* Effect.exit(
          findSimilarAs(human(senderId), {
            scope: 'workspace',
            to: { kind: 'kitman_feedback', id: secretIdea.id },
            kinds: ['kitman_feedback', 'task']
          })
        )

        expect(Exit.isFailure(senderWorkspaceSeedExit)).toBe(true)

        const senderTextQuery = yield* findSimilarAs(human(senderId), {
          scope: 'workspace',
          to: { text: 'billing reconciliation invoices' },
          kinds: ['kitman_feedback']
        })

        expect(senderTextQuery.items).toEqual([])

        // Other Workspace member (not a triager, cannot read private triage Team Task) reads nothing.
        const outsiderSeedExit = yield* Effect.exit(
          findSimilarAs(human(outsiderMemberId), {
            scope: 'workspace',
            to: { kind: 'kitman_feedback', id: secretIdea.id },
            kinds: ['kitman_feedback', 'task']
          })
        )

        expect(Exit.isFailure(outsiderSeedExit)).toBe(true)

        const outsiderTextQuery = yield* findSimilarAs(human(outsiderMemberId), {
          scope: 'workspace',
          to: { text: 'billing reconciliation invoices' },
          kinds: ['kitman_feedback']
        })

        expect(outsiderTextQuery.items).toEqual([])

        // Autonomous agent (even a Workspace Runner's agent identity!) reads nothing through `kitman_feedback`.
        const agentActor = autonomousAgent(kitmanWorkspace, `${runnerId}-agent`)

        const agentSeedExit = yield* Effect.exit(
          findSimilarAs(agentActor, {
            scope: 'workspace',
            to: { kind: 'kitman_feedback', id: secretIdea.id },
            kinds: ['kitman_feedback', 'task']
          })
        )

        expect(Exit.isFailure(agentSeedExit)).toBe(true)

        const agentTextQuery = yield* findSimilarAs(agentActor, {
          scope: 'workspace',
          to: { text: 'billing reconciliation invoices' },
          kinds: ['kitman_feedback']
        })

        expect(agentTextQuery.items).toEqual([])

        const triagerHttp = yield* getTaskFeedbackHttp(triagerId, secretTaskId)

        expect(triagerHttp.status).toBe(200)
        expect(yield* Effect.promise(() => triagerHttp.json())).toEqual({
          id: secretIdea.id,
          kind: 'idea',
          teamId: triageTeam
        })

        expect((yield* getTaskFeedbackHttp(senderId, secretTaskId)).status).toBe(404)
        expect((yield* getTaskFeedbackHttp(outsiderMemberId, secretTaskId)).status).toBe(404)
        expect((yield* getTaskFeedbackHttp(otherWorkspaceUserId, secretTaskId)).status).toBe(404)

        expect(
          yield* inApp(
            Effect.flatMap(KitmanFeedbackService, feedback =>
              feedback.taskFeedback(autonomousAgent(kitmanWorkspace), secretTaskId)
            )
          )
        ).toBeUndefined()

        // Move the linked Task to an open Team: now `taskReaderId` (NOT a triager!) IS a linked-Task reader.
        yield* db(d =>
          Effect.gen(function* () {
            const openState = yield* d.execute<{ id: string }>(
              sql`SELECT id FROM workflow_states WHERE team_id = ${openTeam} AND category = 'triage' LIMIT 1`
            )

            const openStateId = openState.rows[0]?.id

            if (openStateId === undefined) throw new Error('Expected open team triage state')

            yield* d.update(tasks).set({ teamId: openTeam, stateId: openStateId }).where(eq(tasks.id, secretTaskId))
          })
        )

        // A caller who is NOT a member of kitmanWorkspace still gets 404 even when the Task is in an open Team.
        expect((yield* getTaskFeedbackHttp(otherWorkspaceUserId, secretTaskId)).status).toBe(404)

        expect(
          yield* inApp(
            Effect.flatMap(KitmanFeedbackService, feedback =>
              feedback.taskFeedback(human(otherWorkspaceUserId), secretTaskId)
            )
          )
        ).toBeUndefined()

        const readerHttp = yield* getTaskFeedbackHttp(taskReaderId, secretTaskId)

        expect(readerHttp.status).toBe(200)
        expect(yield* Effect.promise(() => readerHttp.json())).toEqual({
          id: secretIdea.id,
          kind: 'idea',
          teamId: triageTeam
        })

        const triagerOpenHttp = yield* getTaskFeedbackHttp(triagerId, secretTaskId)

        expect(triagerOpenHttp.status).toBe(200)
        expect(yield* Effect.promise(() => triagerOpenHttp.json())).toEqual({
          id: secretIdea.id,
          kind: 'idea',
          teamId: triageTeam
        })

        const readerRef = yield* inApp(
          Effect.flatMap(KitmanFeedbackService, feedback => feedback.taskFeedback(human(taskReaderId), secretTaskId))
        )

        expect(readerRef).toEqual({ id: secretIdea.id, kind: 'idea', teamId: triageTeam })

        const readerQuery = yield* findSimilarAs(human(taskReaderId), {
          scope: 'workspace',
          to: { text: 'billing reconciliation invoices' },
          kinds: ['kitman_feedback']
        })

        expect(readerQuery.items.map(item => item.id)).toContain(secretIdea.id)

        // Feedback items whose Tasks stayed in the private triage Team remain invisible to `taskReaderId`.
        const readerIds = new Set(readerQuery.items.map(item => item.id))

        const stillPrivate = yield* db(d =>
          d.select({ id: kitmanFeedback.id, taskId: kitmanFeedback.taskId }).from(kitmanFeedback)
        )

        for (const row of stillPrivate) {
          if (row.taskId !== secretTaskId) expect(readerIds.has(row.id)).toBe(false)
        }
      })
  )

  it.effect('backfilling Embedder also enumerates kitman_feedback before swap', () =>
    Effect.gen(function* () {
      yield* seeded

      const now = toDate(wallClockMillis())

      yield* db(d =>
        d.insert(embedders).values({
          id: backfillingEmbedderId,
          workspaceId: kitmanWorkspace,
          spaceKey,
          model: 'stub-embedder',
          revision: 'v2',
          dimensions: 3,
          state: 'backfilling',
          createdBy: triagerId,
          createdAt: now
        })
      )

      yield* inApp(runEmbedderLifecyclePass({ workspaceId: kitmanWorkspace }))

      const queued = yield* db(d =>
        d
          .select({ sourceId: embeddingSources.sourceId })
          .from(embeddingSources)
          .where(
            and(
              eq(embeddingSources.embedderId, backfillingEmbedderId),
              eq(embeddingSources.sourceType, KITMAN_FEEDBACK_SOURCE_TYPE)
            )
          )
      )

      expect(queued.length).toBeGreaterThanOrEqual(1)

      const enumRow = yield* db(d =>
        d
          .select({ completedAt: embedderKindEnumerations.completedAt })
          .from(embedderKindEnumerations)
          .where(
            and(
              eq(embedderKindEnumerations.embedderId, backfillingEmbedderId),
              eq(embedderKindEnumerations.kind, KITMAN_FEEDBACK_SOURCE_TYPE)
            )
          )
      )

      expect(enumRow[0]?.completedAt).not.toBeNull()
    })
  )

  it.effect('ignores blank-text Feedback in taskFeedback and skips unfiled rows in enumerate', () =>
    Effect.gen(function* () {
      yield* seeded

      const blankTaskId = `${id}-blank-task`
      const blankFeedbackId = `${id}-blank-fb`
      const unfiledFeedbackId = `${id}-unfiled-fb`

      yield* db(d =>
        Effect.gen(function* () {
          const stateRow = yield* d.execute<{ id: string }>(
            sql`SELECT id FROM workflow_states WHERE team_id = ${triageTeam} AND category = 'triage' LIMIT 1`
          )

          const typeRow = yield* d.execute<{ id: string }>(
            sql`SELECT id FROM task_types WHERE workspace_id = ${kitmanWorkspace} LIMIT 1`
          )

          const stateId = stateRow.rows[0]?.id
          const typeId = typeRow.rows[0]?.id

          if (stateId === undefined || typeId === undefined) throw new Error('Expected seeded state and task type')

          yield* d.insert(tasks).values({
            id: blankTaskId,
            workspaceId: kitmanWorkspace,
            teamId: triageTeam,
            taskKey: 'KFS-902',
            number: 902,
            title: 'Idea from Kitman Feedback',
            description: '   ',
            typeId,
            stateId,
            stateCategory: 'triage',
            priority: 0,
            creatorActorType: 'system',
            creatorActorId: 'kitman_feedback',
            originJson: { kind: 'manual' },
            acceptanceCriteriaJson: [],
            outOfScopeJson: [],
            plannedPathsJson: [],
            sortKey: '0000000902',
            revision: 1
          })

          yield* d.insert(kitmanFeedback).values([
            {
              id: blankFeedbackId,
              submissionId: `${id}-blank-sub`,
              kind: 'idea',
              payload: { kind: 'idea', text: '   ', kitmanVersion: '0.12.3', hosting: 'cloud' },
              senderWorkspaceId: senderWorkspace,
              senderType: 'person',
              senderId,
              taskId: blankTaskId,
              status: 'received'
            },
            {
              id: unfiledFeedbackId,
              submissionId: `${id}-unfiled-sub`,
              kind: 'idea',
              payload: {
                kind: 'idea',
                text: 'Forwarded idea not yet filed',
                kitmanVersion: '0.12.3',
                hosting: 'cloud'
              },
              senderWorkspaceId: senderWorkspace,
              senderType: 'person',
              senderId,
              taskId: null,
              forwardState: 'pending',
              status: 'received'
            }
          ])
        })
      )

      expect((yield* getTaskFeedbackHttp(triagerId, blankTaskId)).status).toBe(404)

      const source = makeKitmanFeedbackEmbeddingSource({
        destination: { workspaceId: kitmanWorkspace, teamId: triageTeam }
      })

      const enumerate = source.enumerate

      if (enumerate === undefined) throw new Error('Expected enumerate on kitman_feedback embedding source')

      const page = yield* db(d => d.transaction(tx => enumerate(tx, kitmanWorkspace, undefined)))

      expect(page.ids).not.toContain(unfiledFeedbackId)
    })
  )
})
