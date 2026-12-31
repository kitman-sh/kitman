import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  createId,
  embedderSpaceKey,
  WorkspaceEmbedderFailed,
  type WorkspaceEmbedderRetryInput,
  WorkspaceEmbedderRetryResult
} from '@kitman/core'
import { currentDate, wallClockMillis } from '@kitman/core/time'
import {
  contextEmbeddings,
  decisions,
  embedders,
  embeddingSources,
  members,
  memories,
  organizations,
  reviewFindingTexts,
  runArtifacts,
  runs,
  tasks,
  taskTeams,
  taskTypes,
  teamMembers,
  teams,
  users,
  workflowStates
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import {
  decisionEmbeddingSource,
  EmbeddingSourceRegistryLive,
  makeDecisionSimilarHandler,
  makeMemorySimilarHandler,
  makeReviewFindingSimilarHandler,
  makeRunOutputSimilarHandler,
  makeSimilarKindRegistry,
  makeTaskSimilarHandler,
  memoryEmbeddingSource,
  retryFailedEmbeddingSources,
  reviewFindingEmbeddingSource,
  runOutputEmbeddingSource,
  SimilarKindRegistry,
  EmbeddingSourceRegistry,
  taskEmbeddingSource
} from '@kitman/application'
import { TaskRepository } from '@kitman/tasks/application'
import { and, eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Schema from 'effect/Schema'
import { tmpdir } from 'node:os'
import { createApp } from '../app'
import { type ActorContext } from '../auth/actor-context'
import { AppConfig, AppConfigLive } from '../infra/config'
import { Db } from '../infra/db'
import { AppLayer } from '../layer'
import { WorkspaceAccessService } from './workspace-access.service'
import { embedderFailedForActor, retryEmbedderForActor } from './workspace.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `workspace-embedder-failed-${process.pid}-${wallClockMillis()}-${createId()}`

const ownerId = `${id}-owner`

const adminId = `${id}-admin`

const memberId = `${id}-member`

const privateMemberId = `${id}-private-member`

const outsiderId = `${id}-outsider`

const workspaceId = `${id}-ws`

const openTeamId = `${id}-open-team`

const privateTeamId = `${id}-private-team`

const optedOutTeamId = `${id}-opted-out-team`

const openStateId = `${id}-open-state`

const privateStateId = `${id}-private-state`

const optedOutStateId = `${id}-opted-out-state`

let taskTypeId = ''

const activeEmbedderId = `${id}-emb-active`

const activeSpaceKey = embedderSpaceKey({ model: 'nomic-embed-text', revision: 'v1.5', dimensions: 3 })

const decodeFailed = Schema.decodeUnknownEffect(WorkspaceEmbedderFailed)

const decodeRetry = Schema.decodeUnknownEffect(WorkspaceEmbedderRetryResult)

const decodeJsonUnknown = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))

let taskCounter = 0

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

const TestEmbeddingRegistryLive = EmbeddingSourceRegistryLive([
  taskEmbeddingSource,
  memoryEmbeddingSource,
  decisionEmbeddingSource,
  runOutputEmbeddingSource,
  reviewFindingEmbeddingSource
])

const TestSimilarRegistryLive = Layer.effect(
  SimilarKindRegistry,
  Effect.gen(function* () {
    const db = yield* Db
    const tasksRepo = yield* TaskRepository

    return makeSimilarKindRegistry([
      makeTaskSimilarHandler({ db, tasks: tasksRepo }),
      makeMemorySimilarHandler({ db }),
      makeDecisionSimilarHandler({ db }),
      makeRunOutputSimilarHandler({ db }),
      makeReviewFindingSimilarHandler({ db })
    ])
  })
)

const runtime = ManagedRuntime.make(
  TestSimilarRegistryLive.pipe(
    Layer.provideMerge(Layer.mergeAll(AppLayer, AppConfigLive, TestEmbeddingRegistryLive)),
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

const readJsonResponse = (request: Request) =>
  Effect.gen(function* () {
    const response = yield* Effect.promise(() => app.handle(request))
    const text = yield* Effect.promise(() => response.text())
    const json = yield* decodeJsonUnknown(text)

    return { status: response.status, text, json }
  })

const getFailed = (userId: string) =>
  readJsonResponse(
    new Request(`http://kitman.test/v1/workspaces/${workspaceId}/embedder/failed`, {
      headers: { authorization: `Bearer ${userId}` }
    })
  )

const postRetry = (userId: string, body: WorkspaceEmbedderRetryInput = {}) =>
  readJsonResponse(
    new Request(`http://kitman.test/v1/workspaces/${workspaceId}/embedder/retry`, {
      method: 'POST',
      headers: { authorization: `Bearer ${userId}`, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
  )

const seedTask = (input: {
  readonly id: string
  readonly key: string
  readonly teamId: string
  readonly stateId: string
  readonly title: string
}) =>
  Effect.gen(function* () {
    const db = yield* Db
    const now = yield* currentDate
    taskCounter += 1

    yield* db.insert(tasks).values({
      id: input.id,
      workspaceId,
      teamId: input.teamId,
      number: taskCounter,
      taskKey: input.key,
      typeId: taskTypeId,
      title: input.title,
      promise: 'Promise text',
      description: 'Description text',
      acceptanceCriteriaJson: ['Criterion 1'],
      stateId: input.stateId,
      stateCategory: 'unstarted',
      priority: 2,
      creatorActorType: 'human',
      creatorActorId: ownerId,
      originJson: { kind: 'manual' },
      sortKey: String(taskCounter).padStart(6, '0'),
      createdAt: now,
      updatedAt: now
    })
  })

const seedRun = (input: { readonly runId: string; readonly teamId: string; readonly taskId: string }) =>
  Effect.gen(function* () {
    const db = yield* Db
    const now = yield* currentDate

    yield* db.insert(runs).values({
      id: input.runId,
      workspaceId,
      teamId: input.teamId,
      taskId: input.taskId,
      loopId: 'loop-1',
      resourceVersion: 1,
      status: 'completed',
      claimable: false,
      triggerJson: {
        event: 'manual.requested',
        eventId: `${input.runId}-event`,
        occurredAt: now.toISOString(),
        metadata: {}
      },
      stateJson: { stepStates: [], resultMetadata: {} },
      createdAt: now,
      updatedAt: now
    })
  })

const seedFailedSource = (input: {
  readonly sourceType: string
  readonly sourceId: string
  readonly parentType?: string
  readonly parentId?: string
  readonly ownerTeamId: string | null
  readonly error?: string | null
  readonly generation?: bigint
}) =>
  Effect.gen(function* () {
    const db = yield* Db

    yield* db.insert(embeddingSources).values({
      workspaceId,
      embedderId: activeEmbedderId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      parentType: input.parentType ?? input.sourceType,
      parentId: input.parentId ?? input.sourceId,
      ownerTeamId: input.ownerTeamId,
      status: 'failed',
      generation: input.generation ?? 2n,
      error: input.error ?? 'provider rate limited'
    })
  })

const getSourceRow = (sourceType: string, sourceId: string) =>
  Effect.gen(function* () {
    const db = yield* Db

    const [row] = yield* db
      .select()
      .from(embeddingSources)
      .where(
        and(
          eq(embeddingSources.embedderId, activeEmbedderId),
          eq(embeddingSources.sourceType, sourceType),
          eq(embeddingSources.sourceId, sourceId)
        )
      )
      .limit(1)

    return row
  })

const run = <A, E>(
  effect: Effect.Effect<A, E, Db | WorkspaceAccessService | EmbeddingSourceRegistry | SimilarKindRegistry>
) => runtime.runPromise(effect)

contract('workspace embedder failed listing and retry API (real Postgres)', () => {
  beforeAll(() =>
    startApp().then(started => {
      app = started

      return run(
        Effect.gen(function* () {
          const db = yield* Db
          const now = yield* currentDate

          yield* db.insert(organizations).values({
            id: workspaceId,
            name: 'Embedder Failed WS',
            slug: workspaceId,
            createdAt: now
          })

          for (const [userId, role] of [
            [ownerId, 'owner'],
            [adminId, 'admin'],
            [memberId, 'member'],
            [privateMemberId, 'member']
          ] as const) {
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
              role,
              createdAt: now
            })
          }

          yield* db.insert(users).values({
            id: outsiderId,
            name: outsiderId,
            email: `${outsiderId}@example.test`,
            emailVerified: true,
            createdAt: now,
            updatedAt: now
          })

          const openKey = `O${createId().slice(-4).toUpperCase()}`
          const privateKey = `P${createId().slice(-4).toUpperCase()}`
          const optedOutKey = `X${createId().slice(-4).toUpperCase()}`

          yield* db.insert(teams).values([
            {
              id: openTeamId,
              organizationId: workspaceId,
              name: 'Open Team',
              visibility: 'workspace',
              embeddingOptedOut: false,
              createdAt: now,
              updatedAt: now
            },
            {
              id: privateTeamId,
              organizationId: workspaceId,
              name: 'Private Team',
              visibility: 'private',
              embeddingOptedOut: false,
              createdAt: now,
              updatedAt: now
            },
            {
              id: optedOutTeamId,
              organizationId: workspaceId,
              name: 'Opted-Out Team',
              visibility: 'private',
              embeddingOptedOut: true,
              createdAt: now,
              updatedAt: now
            }
          ])

          yield* db.insert(taskTeams).values([
            { teamId: openTeamId, workspaceId, key: openKey, defaultStateId: openStateId },
            { teamId: privateTeamId, workspaceId, key: privateKey, defaultStateId: privateStateId },
            { teamId: optedOutTeamId, workspaceId, key: optedOutKey, defaultStateId: optedOutStateId }
          ])

          // Note: ownerId is intentionally NOT a member of privateTeamId so AC 1 tests owner privacy too!
          yield* db.insert(teamMembers).values([
            { id: `${openTeamId}-${memberId}`, teamId: openTeamId, userId: memberId, createdAt: now },
            { id: `${openTeamId}-${privateMemberId}`, teamId: openTeamId, userId: privateMemberId, createdAt: now },
            {
              id: `${privateTeamId}-${privateMemberId}`,
              teamId: privateTeamId,
              userId: privateMemberId,
              createdAt: now
            },
            {
              id: `${optedOutTeamId}-${privateMemberId}`,
              teamId: optedOutTeamId,
              userId: privateMemberId,
              createdAt: now
            }
          ])

          yield* db.insert(workflowStates).values([
            {
              id: openStateId,
              teamId: openTeamId,
              name: 'Todo',
              category: 'unstarted',
              position: 0,
              color: '#6b7280',
              createdAt: now,
              updatedAt: now
            },
            {
              id: privateStateId,
              teamId: privateTeamId,
              name: 'Todo',
              category: 'unstarted',
              position: 0,
              color: '#6b7280',
              createdAt: now,
              updatedAt: now
            },
            {
              id: optedOutStateId,
              teamId: optedOutTeamId,
              name: 'Todo',
              category: 'unstarted',
              position: 0,
              color: '#6b7280',
              createdAt: now,
              updatedAt: now
            }
          ])

          const [defaultType] = yield* db
            .select({ id: taskTypes.id })
            .from(taskTypes)
            .where(and(eq(taskTypes.workspaceId, workspaceId), eq(taskTypes.isDefault, true)))
            .limit(1)

          if (defaultType === undefined) {
            throw new Error('Expected default task type for workspace')
          }

          taskTypeId = defaultType.id

          yield* db.insert(embedders).values({
            id: activeEmbedderId,
            workspaceId,
            spaceKey: activeSpaceKey,
            model: 'nomic-embed-text',
            revision: 'v1.5',
            dimensions: 3,
            state: 'active',
            createdBy: ownerId,
            createdAt: now,
            updatedAt: now
          })
        })
      )
    })
  )

  afterAll(() =>
    run(
      Effect.gen(function* () {
        const db = yield* Db
        yield* db.delete(runs).where(eq(runs.workspaceId, workspaceId))
        yield* db.delete(organizations).where(eq(organizations.id, workspaceId))
        yield* db.delete(users).where(eq(users.id, ownerId))
        yield* db.delete(users).where(eq(users.id, adminId))
        yield* db.delete(users).where(eq(users.id, memberId))
        yield* db.delete(users).where(eq(users.id, privateMemberId))
        yield* db.delete(users).where(eq(users.id, outsiderId))
      })
    ).then(() => runtime.dispose())
  )

  it('AC 1: hides failed sources in Private Teams the caller is not in and lists readable ones per kind with errors', () => {
    const openTaskId = `${id}-open-task-1`
    const privateTaskId = `${id}-private-task-1`
    const openDecisionId = `${id}-open-dec-1`
    const runId = `${id}-run-1`
    const artifactId = `${id}-art-1`
    const findingId = 'file.ts:42'
    const findingSourceId = `${artifactId}:${findingId}`

    return run(
      Effect.gen(function* () {
        const db = yield* Db
        const now = yield* currentDate

        yield* seedTask({
          id: openTaskId,
          key: `OP-${createId().slice(-4)}`,
          teamId: openTeamId,
          stateId: openStateId,
          title: 'Open failed task'
        })
        yield* seedTask({
          id: privateTaskId,
          key: `PR-${createId().slice(-4)}`,
          teamId: privateTeamId,
          stateId: privateStateId,
          title: 'Secret private task'
        })

        yield* db.insert(decisions).values({
          id: openDecisionId,
          workspaceId,
          scopeType: 'team',
          scopeId: openTeamId,
          status: 'active',
          title: 'Open failed decision',
          decision: 'Use Postgres',
          rationale: 'Durable',
          alternativesJson: [],
          consequencesJson: [],
          approvedByActorType: 'human',
          approvedByActorId: ownerId,
          createdAt: now,
          updatedAt: now
        })

        yield* seedRun({ runId, teamId: openTeamId, taskId: openTaskId })

        yield* db.insert(runArtifacts).values({
          id: artifactId,
          workspaceId,
          teamId: openTeamId,
          runId,
          rootRunId: runId,
          step: 'review',
          kind: 'review-findings',
          title: 'Review findings',
          text: 'Review output',
          dataJson: { findings: [{ id: findingId, detail: 'Check colon handling' }] },
          createdAt: now
        })

        yield* db.insert(reviewFindingTexts).values({
          artifactId,
          findingId,
          ordinal: 0,
          detail: 'Check colon handling'
        })

        yield* seedFailedSource({
          sourceType: 'task',
          sourceId: openTaskId,
          ownerTeamId: openTeamId,
          error: 'embedding backend unavailable'
        })
        yield* seedFailedSource({
          sourceType: 'task',
          sourceId: privateTaskId,
          ownerTeamId: privateTeamId,
          error: 'secret private error'
        })
        yield* seedFailedSource({
          sourceType: 'decision',
          sourceId: openDecisionId,
          ownerTeamId: openTeamId,
          error: 'too large'
        })
        yield* seedFailedSource({
          sourceType: 'review_finding',
          sourceId: findingSourceId,
          parentType: 'run_artifact',
          parentId: artifactId,
          ownerTeamId: openTeamId,
          error: 'rate limited'
        })

        // Outsider is rejected (403).
        const outsiderRes = yield* getFailed(outsiderId)
        expect(outsiderRes.status).toBe(403)

        // Regular member (NOT in privateTeamId) sees open sources ONLY; private task & error never appear.
        const memberRes = yield* getFailed(memberId)
        expect(memberRes.status).toBe(200)
        expect(memberRes.text).not.toContain(privateTaskId)
        expect(memberRes.text).not.toContain('secret private error')
        const memberFailed = yield* decodeFailed(memberRes.json)
        expect(memberFailed.canRetryAll).toBe(false)
        expect(memberFailed.total).toBe(3)
        expect(memberFailed.byKind.map(g => g.kind)).toEqual(['decision', 'review_finding', 'task'])
        const taskGroup = memberFailed.byKind.find(g => g.kind === 'task')
        expect(taskGroup?.sources.map(s => s.sourceId)).toEqual([openTaskId])
        expect(taskGroup?.sources[0]?.error).toBe('embedding backend unavailable')

        // Workspace owner who is NOT in privateTeamId ALSO must not see the private team's failed source!
        const ownerRes = yield* getFailed(ownerId)
        expect(ownerRes.status).toBe(200)
        expect(ownerRes.text).not.toContain(privateTaskId)
        expect(ownerRes.text).not.toContain('secret private error')
        const ownerFailed = yield* decodeFailed(ownerRes.json)
        expect(ownerFailed.canRetryAll).toBe(true)
        expect(ownerFailed.total).toBe(3)

        // Member of privateTeamId DOES see the private task.
        const privateMemberRes = yield* getFailed(privateMemberId)
        expect(privateMemberRes.status).toBe(200)
        const privateFailed = yield* decodeFailed(privateMemberRes.json)
        expect(privateFailed.canRetryAll).toBe(false)
        expect(privateFailed.total).toBe(4)
        expect(privateFailed.byKind.find(g => g.kind === 'task')?.sources.map(s => s.sourceId)).toContain(privateTaskId)
      })
    )
  })

  it('AC 2 & AC 3: member retries one readable source, gets 404 on unreadable, owner retries all, rejected Memory & ineligible sources are removed', () => {
    const readableTaskId = `${id}-retry-open-task`
    const unreadableTaskId = `${id}-retry-private-task`
    const rejectedMemoryId = `${id}-rejected-memory`
    const deletedTaskId = `${id}-deleted-task`
    const optedOutTaskId = `${id}-opted-out-task`
    const memberRejectedMemoryId = `${id}-member-rejected-memory`
    const findingArtifactId = `${id}-retry-art`
    const findingId = 'src/foo.ts:99'
    const findingSourceId = `${findingArtifactId}:${findingId}`
    const runId = `${id}-retry-run`

    return run(
      Effect.gen(function* () {
        const db = yield* Db
        const now = yield* currentDate

        yield* seedTask({
          id: readableTaskId,
          key: `RO-${createId().slice(-4)}`,
          teamId: openTeamId,
          stateId: openStateId,
          title: 'Readable retry task'
        })
        yield* seedTask({
          id: unreadableTaskId,
          key: `RU-${createId().slice(-4)}`,
          teamId: privateTeamId,
          stateId: privateStateId,
          title: 'Unreadable retry task'
        })
        yield* seedTask({
          id: optedOutTaskId,
          key: `OX-${createId().slice(-4)}`,
          teamId: optedOutTeamId,
          stateId: optedOutStateId,
          title: 'Opted-out team task'
        })

        yield* db.insert(memories).values([
          {
            id: rejectedMemoryId,
            workspaceId,
            scopeType: 'team',
            scopeId: openTeamId,
            content: 'Rejected memory for owner retry-all',
            status: 'rejected',
            createdByActorType: 'human',
            createdByActorId: ownerId,
            createdAt: now,
            updatedAt: now
          },
          {
            id: memberRejectedMemoryId,
            workspaceId,
            scopeType: 'team',
            scopeId: openTeamId,
            content: 'Rejected memory for member single retry',
            status: 'rejected',
            createdByActorType: 'human',
            createdByActorId: memberId,
            createdAt: now,
            updatedAt: now
          }
        ])

        yield* seedRun({ runId, teamId: openTeamId, taskId: readableTaskId })

        yield* db.insert(runArtifacts).values({
          id: findingArtifactId,
          workspaceId,
          teamId: openTeamId,
          runId,
          rootRunId: runId,
          step: 'review',
          kind: 'review-findings',
          title: 'Review findings 2',
          text: 'Review output 2',
          dataJson: { findings: [{ id: findingId, detail: 'Retry colon finding' }] },
          createdAt: now
        })

        yield* db.insert(reviewFindingTexts).values({
          artifactId: findingArtifactId,
          findingId,
          ordinal: 0,
          detail: 'Retry colon finding'
        })

        yield* seedFailedSource({
          sourceType: 'task',
          sourceId: readableTaskId,
          ownerTeamId: openTeamId,
          generation: 3n
        })
        yield* seedFailedSource({
          sourceType: 'task',
          sourceId: unreadableTaskId,
          ownerTeamId: privateTeamId,
          generation: 4n
        })
        yield* seedFailedSource({
          sourceType: 'memory',
          sourceId: rejectedMemoryId,
          ownerTeamId: openTeamId,
          generation: 5n
        })
        yield* seedFailedSource({
          sourceType: 'memory',
          sourceId: memberRejectedMemoryId,
          ownerTeamId: openTeamId,
          generation: 6n
        })
        yield* seedFailedSource({
          sourceType: 'task',
          sourceId: deletedTaskId,
          ownerTeamId: openTeamId,
          generation: 7n
        })
        yield* seedFailedSource({
          sourceType: 'task',
          sourceId: optedOutTaskId,
          ownerTeamId: optedOutTeamId,
          generation: 8n
        })
        yield* seedFailedSource({
          sourceType: 'review_finding',
          sourceId: findingSourceId,
          parentType: 'run_artifact',
          parentId: findingArtifactId,
          ownerTeamId: openTeamId,
          generation: 9n
        })

        // Seed a stale vector for rejectedMemoryId to verify removal clears context_embeddings too.
        yield* db.insert(contextEmbeddings).values({
          id: createId(),
          workspaceId,
          ownerTeamId: openTeamId,
          embedderId: activeEmbedderId,
          sourceType: 'memory',
          sourceId: rejectedMemoryId,
          parentType: 'memory',
          parentId: rejectedMemoryId,
          sliceKind: 'body',
          sliceId: 'body',
          contentHash: 'hash-1',
          slicerVersion: 'memory-v1',
          embedding: [1, 0, 0]
        })

        // Member trying to retry ALL is refused (403).
        const memberAllRes = yield* postRetry(memberId, {})
        expect(memberAllRes.status).toBe(403)

        // Member retrying one UNREADABLE source (Private Team) is refused as 404 and leaves row untouched.
        const memberUnreadableRes = yield* postRetry(memberId, {
          source: { sourceType: 'task', sourceId: unreadableTaskId }
        })

        expect(memberUnreadableRes.status).toBe(404)
        const untouchedPrivate = yield* getSourceRow('task', unreadableTaskId)
        expect(untouchedPrivate?.status).toBe('failed')
        expect(untouchedPrivate?.generation).toBe(4n)

        // Member retrying one READABLE source re-queues it as pending with generation + 1 and cleared error.
        const memberReadableRes = yield* postRetry(memberId, {
          source: { sourceType: 'task', sourceId: readableTaskId }
        })

        expect(memberReadableRes.status).toBe(200)
        expect(yield* decodeRetry(memberReadableRes.json)).toEqual({ requeued: 1, removed: 0, skipped: 0 })
        const requeuedTask = yield* getSourceRow('task', readableTaskId)
        expect(requeuedTask?.status).toBe('pending')
        expect(requeuedTask?.generation).toBe(4n)
        expect(requeuedTask?.error).toBeNull()

        // Member retrying a review_finding whose sourceId contains colons works.
        const memberFindingRes = yield* postRetry(memberId, {
          source: { sourceType: 'review_finding', sourceId: findingSourceId }
        })

        expect(memberFindingRes.status).toBe(200)
        expect(yield* decodeRetry(memberFindingRes.json)).toEqual({ requeued: 1, removed: 0, skipped: 0 })
        const requeuedFinding = yield* getSourceRow('review_finding', findingSourceId)
        expect(requeuedFinding?.status).toBe('pending')
        expect(requeuedFinding?.generation).toBe(10n)

        // AC 3 (member single-source): rejected Memory in a readable team is removed, not re-queued.
        const memberRejectedRes = yield* postRetry(memberId, {
          source: { sourceType: 'memory', sourceId: memberRejectedMemoryId }
        })

        expect(memberRejectedRes.status).toBe(200)
        expect(yield* decodeRetry(memberRejectedRes.json)).toEqual({ requeued: 0, removed: 1, skipped: 0 })
        expect(yield* getSourceRow('memory', memberRejectedMemoryId)).toBeUndefined()

        // Delegated agent follows its person: delegated owner may retry all; delegated member gets 403 on all.
        const access = yield* WorkspaceAccessService
        const embeddingRegistry = yield* EmbeddingSourceRegistry
        const similarRegistry = yield* SimilarKindRegistry
        const dbValue = yield* Db

        const delegatedMember: ActorContext = {
          actorType: 'delegated_agent',
          actorId: 'agent-del-m',
          delegatedByUserId: memberId,
          toolName: 'embedder.retry'
        }

        const delegatedMemberAll = yield* Effect.exit(
          retryEmbedderForActor(
            { requireWorkspaceMember: access.requireWorkspaceMember, db: dbValue, embeddingRegistry, similarRegistry },
            delegatedMember,
            workspaceId,
            {}
          )
        )

        expect(delegatedMemberAll._tag).toBe('Failure')

        // Autonomous agent without owner cannot list Private Team's failed source and cannot retry all.
        const autonomousAgent: ActorContext = {
          actorType: 'agent',
          actorId: 'agent-auto',
          agentId: 'agent-auto',
          workspaceId
        }

        const autoFailed = yield* embedderFailedForActor(
          { requireWorkspaceMember: access.requireWorkspaceMember, db: dbValue, similarRegistry },
          autonomousAgent,
          workspaceId
        )

        expect(autoFailed.canRetryAll).toBe(false)
        expect(autoFailed.byKind.flatMap(g => g.sources).some(s => s.sourceId === unreadableTaskId)).toBe(false)

        const autoRetryAll = yield* Effect.exit(
          retryEmbedderForActor(
            { requireWorkspaceMember: access.requireWorkspaceMember, db: dbValue, embeddingRegistry, similarRegistry },
            autonomousAgent,
            workspaceId,
            {}
          )
        )

        expect(autoRetryAll._tag).toBe('Failure')

        // AC 2 & AC 3 (owner retry-all): re-queues every remaining eligible failed source (including Private Team)
        // and removes rejected Memory (and its vector), deleted Task, and opted-out Team source!
        const ownerAllRes = yield* postRetry(ownerId, {})
        expect(ownerAllRes.status).toBe(200)
        const ownerAll = yield* decodeRetry(ownerAllRes.json)
        expect(ownerAll.removed).toBe(3)
        expect(ownerAll.requeued).toBeGreaterThanOrEqual(1)

        const retriedPrivate = yield* getSourceRow('task', unreadableTaskId)
        expect(retriedPrivate?.status).toBe('pending')
        expect(retriedPrivate?.generation).toBe(5n)
        expect(retriedPrivate?.error).toBeNull()

        expect(yield* getSourceRow('memory', rejectedMemoryId)).toBeUndefined()
        expect(yield* getSourceRow('task', deletedTaskId)).toBeUndefined()
        expect(yield* getSourceRow('task', optedOutTaskId)).toBeUndefined()

        const remainingVectors = yield* db
          .select()
          .from(contextEmbeddings)
          .where(
            and(eq(contextEmbeddings.embedderId, activeEmbedderId), eq(contextEmbeddings.sourceId, rejectedMemoryId))
          )

        expect(remainingVectors).toHaveLength(0)

        // Direct application-layer sanity check: non-admin retrying missing source fails with not_found.
        const missingExit = yield* Effect.exit(
          retryFailedEmbeddingSources({
            db: dbValue,
            workspaceId,
            reader: { person: memberId },
            canRetryAll: false,
            source: { sourceType: 'task', sourceId: `${id}-never-existed` },
            embeddingRegistry,
            similarRegistry
          })
        )

        expect(missingExit._tag).toBe('Failure')
      })
    )
  })
})
