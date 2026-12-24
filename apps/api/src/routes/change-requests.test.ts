import { encodeJsonStringSync } from '@kitman/core/json'
import { type ChangeRequest, type ChangeRequestReview, type TriggerIngress } from '@kitman/core'
import { EventService } from '@kitman/application'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError } from '../http-error'
import type { AppConfigValue } from '../infra/config'
import { ChangeRequestService } from '../services/change-request.service'
import { ForgeContentAccess } from '../services/forge-content-access.service'

const testConfig: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

function changeRequest(overrides: Partial<ChangeRequest> = {}): ChangeRequest {
  return {
    id: 'cr-1',
    workspaceId: 'ws-1',
    teamId: 'team-1',
    taskIds: ['task-1'],
    stepAttemptId: 'step-attempt-1',
    repoBindingId: 'repo-1',
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: 'acme/kitman',
    repositoryName: 'platform',
    providerRepositoryId: 'repository-1',
    url: 'https://gitlab.com/acme/kitman/platform/-/merge_requests/7',
    externalId: '7',
    title: 'Add feature',
    sourceBranch: 'feature/add-feature',
    targetBranch: 'master',
    status: 'open',
    draft: false,
    providerMetadata: { mergeable: true },
    lastObservedAt: '2026-06-07T12:00:00.000Z',
    createdByActorType: 'human',
    createdByActorId: 'user-1',
    createdAt: '2026-06-07T12:00:00.000Z',
    updatedAt: '2026-06-07T12:00:00.000Z',
    ...overrides
  }
}

function review(overrides: Partial<ChangeRequestReview> = {}): ChangeRequestReview {
  return {
    id: 'review-1',
    workspaceId: 'ws-1',
    teamId: 'team-1',
    changeRequestId: 'cr-1',
    reviewerActorType: 'human',
    reviewerActorId: 'user-1',
    outcome: 'approved',
    summary: 'Review approved safely.',
    providerActionRefs: [],
    createdAt: '2026-06-07T12:00:00.000Z',
    updatedAt: '2026-06-07T12:00:00.000Z',
    ...overrides
  }
}

function createTestApp(
  calls: string[],
  denyById = false,
  contentReadable = true,
  ingested: TriggerIngress[] = [],
  shown: Partial<ChangeRequest> = {},
  reviewer: Partial<ChangeRequestReview> = {}
) {
  const context = Context.empty().pipe(
    Context.add(
      EventService,
      EventService.of({
        ingest: input =>
          Effect.sync(() => {
            ingested.push(input.ingress)

            return { event: input.ingress.event, starts: [] }
          })
      })
    ),
    Context.add(ForgeContentAccess, ForgeContentAccess.of({ readable: () => Effect.succeed(contentReadable) })),
    Context.add(
      ChangeRequestService,
      ChangeRequestService.of({
        list: (_actor, teamId, options) =>
          Effect.sync(() => {
            calls.push(
              `list:${teamId}:${options?.status ?? 'all'}:${options?.taskId ?? 'all'}:${options?.runId ?? 'all'}:${options?.limit ?? 'default'}`
            )

            return { items: [changeRequest()] }
          }),
        get: (_actor, changeRequestId) =>
          denyById
            ? Effect.fail(new ForbiddenError('Workspace membership required'))
            : Effect.sync(() => {
                calls.push(`get:${changeRequestId}`)

                return changeRequest({ ...shown, id: changeRequestId })
              }),
        getReadiness: (_actor, changeRequestId) =>
          denyById
            ? Effect.fail(new ForbiddenError('Workspace membership required'))
            : Effect.sync(() => {
                calls.push(`readiness:${changeRequestId}`)

                return {
                  state: 'ready' as const,
                  headCommitSha: 'abcdef1234567890',
                  observedAt: '2026-06-07T12:00:00.000Z',
                  refreshDueAt: '2026-06-07T12:15:00.000Z',
                  freshness: 'current' as const,
                  permissionState: 'ready' as const,
                  providerUrl: 'https://gitlab.com/acme/kitman/platform/-/merge_requests/7',
                  // SAFETY: test double; only the members this test exercises are provided.
                  gates: Object.fromEntries(
                    [
                      'providerProtection',
                      'providerChecks',
                      'providerReview',
                      'taskAcceptance',
                      'verification',
                      'independence',
                      'authority',
                      'capability'
                    ].map(key => [key, { ready: true }])
                  ) as never,
                  reasons: [],
                  delivery: 'gated' as const
                }
              }),
        refresh: (_actor, changeRequestId) =>
          denyById
            ? Effect.fail(new ForbiddenError('Workspace membership required'))
            : Effect.sync(() => {
                calls.push(`refresh:${changeRequestId}`)

                return changeRequest({ id: changeRequestId, lastObservedAt: '2026-06-07T12:01:00.000Z' })
              }),
        reconcileDue: Effect.succeed({ refreshed: 0, failed: 0 }),
        create: (_actor: ActorContext, teamId, input) =>
          Effect.sync(() => {
            calls.push(`create:${teamId}:${input.externalId}:${input.taskId}`)

            return changeRequest({ teamId, externalId: input.externalId, title: input.title, taskIds: [input.taskId] })
          }),
        update: (_actor, changeRequestId, input) =>
          denyById
            ? Effect.fail(new ForbiddenError('Workspace membership required'))
            : Effect.sync(() => {
                calls.push(`update:${changeRequestId}:${input.status ?? 'unchanged'}`)

                return changeRequest({
                  id: changeRequestId,
                  ...(input.status === undefined ? undefined : { status: input.status })
                })
              }),
        linkTask: (_actor, changeRequestId, taskId) =>
          denyById
            ? Effect.fail(new ForbiddenError('Workspace membership required'))
            : Effect.sync(() => {
                calls.push(`link:${changeRequestId}:${taskId}`)

                return changeRequest({ id: changeRequestId, taskIds: ['task-1', taskId] })
              }),
        unlinkTask: (_actor, changeRequestId, taskId) =>
          denyById
            ? Effect.fail(new ForbiddenError('Workspace membership required'))
            : Effect.sync(() => {
                calls.push(`unlink:${changeRequestId}:${taskId}`)

                return changeRequest({ id: changeRequestId, taskIds: [] })
              }),
        listReviews: (_actor, changeRequestId, options) =>
          denyById
            ? Effect.fail(new ForbiddenError('Workspace membership required'))
            : Effect.sync(() => {
                calls.push(`reviews:${changeRequestId}:${options?.limit ?? 'default'}`)

                return { items: [review()] }
              }),
        files: (_actor, changeRequestId) =>
          Effect.sync(() => {
            calls.push(`files:${changeRequestId}`)

            return {
              forge: 'GitLab',
              url: 'https://gitlab.com/acme/kitman/platform/-/merge_requests/7',
              files: [{ path: 'src/intake.ts', status: 'modified' as const, patchState: 'omitted' as const }]
            }
          }),
        recordReview: (_actor, changeRequestId, input) =>
          denyById
            ? Effect.fail(new ForbiddenError('Workspace membership required'))
            : Effect.sync(() => {
                calls.push(`record-review:${changeRequestId}:${input.outcome}`)

                return review({
                  ...reviewer,
                  changeRequestId,
                  outcome: input.outcome,
                  summary: input.summary,
                  ...(input.headCommitSha === undefined ? undefined : { headCommitSha: input.headCommitSha })
                })
              }),
        listReviewComments: () => Effect.succeed({ items: [], notDelivered: [] }),
        resolveReviewComment: () => Effect.die('not used'),
        recordReviewDelivery: () => Effect.void,
        reviewDelivery: () => Effect.die('not used'),
        claimReviewDelivery: () => Effect.die('not used')
      })
    )
  )

  return createApp({
    context,
    config: testConfig,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: () => Promise.resolve({ user: { id: 'user-1' }, session: { activeOrganizationId: 'ws-1' } }),
        getAgentSession: () => Promise.resolve(null)
      }
    } as never
  })
}

const createBody = {
  taskId: 'task-1',
  stepAttemptId: 'step-attempt-1',
  repoBindingId: 'repo-1',
  provider: 'gitlab',
  host: 'gitlab.com',
  owner: 'acme/kitman',
  repositoryName: 'platform',
  providerRepositoryId: 'repository-1',
  url: 'https://gitlab.com/acme/kitman/platform/-/merge_requests/7',
  externalId: '7',
  title: 'Add feature',
  sourceBranch: 'feature/add-feature',
  targetBranch: 'master',
  status: 'open',
  providerMetadata: { mergeable: true }
}

describe('ChangeRequest routes', () => {
  it.effect('takes a locally run pipeline’s result as the same Event a forge pipeline makes', () =>
    Effect.gen(function* () {
      const ingested: TriggerIngress[] = []

      const post = (denied: boolean, body: Parameters<typeof encodeJsonStringSync>[0]) =>
        Effect.gen(function* () {
          const app = yield* createTestApp([], denied, true, ingested)

          return yield* Effect.promise(() =>
            app.handle(
              new Request('http://localhost/v1/change-requests/cr-1/pipeline-results', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: encodeJsonStringSync(body)
              })
            )
          )
        })

      const result = {
        head: '562E173BE03B8FF2EFB05345D12DF18815438A4B',
        status: 'failed',
        jobs: [{ name: 'platform:verify-local', status: 'failed' }]
      }

      expect((yield* post(false, result)).status).toBe(200)
      expect(
        ingested.map(ingress => [ingress.event.eventType, ingress.event.teamId, ingress.event.payload.data])
      ).toEqual([
        [
          'change_request.pipeline',
          'team-1',
          {
            changeRequestId: 'cr-1',
            head: '562e173be03b8ff2efb05345d12df18815438a4b',
            status: 'failed',
            passed: false,
            source: 'reported',
            jobs: [{ name: 'platform:verify-local', status: 'failed' }]
          }
        ]
      ])

      expect((yield* post(false, { ...result, status: 'flaky' })).status).toBe(400)
      expect((yield* post(true, result)).status).toBe(404)
      expect(ingested).toHaveLength(1)
    })
  )

  it.effect(
    'takes an independent approval of a head as the Event Conductor waits on, and the author’s as nothing',
    () =>
      Effect.gen(function* () {
        const ingested: TriggerIngress[] = []
        const head = 'a'.repeat(40)

        const approve = (createdByActorId: string) =>
          Effect.gen(function* () {
            const app = yield* createTestApp([], false, true, ingested, { createdByActorId })

            return yield* Effect.promise(() =>
              app.handle(
                new Request('http://localhost/v1/change-requests/cr-1/reviews', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: encodeJsonStringSync({
                    outcome: 'approved',
                    summary: 'Reviewed the head.',
                    headCommitSha: head
                  })
                })
              )
            )
          })

        expect((yield* approve('user-1')).status).toBe(200)
        expect(ingested).toEqual([])

        // A delegated tool may be a Step's Code Mode working in the Run that opened it.
        const app = yield* createTestApp(
          [],
          false,
          true,
          ingested,
          { createdByActorId: 'run:build-1' },
          {
            reviewerActorType: 'delegated_agent',
            reviewerActorId: 'tool-1'
          }
        )

        yield* Effect.promise(() =>
          app.handle(
            new Request('http://localhost/v1/change-requests/cr-1/reviews', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: encodeJsonStringSync({ outcome: 'approved', summary: 'Reviewed the head.', headCommitSha: head })
            })
          )
        )
        expect(ingested).toEqual([])

        expect((yield* approve('run:build-1')).status).toBe(200)
        expect(ingested.map(ingress => [ingress.event.eventType, ingress.event.payload.data])).toEqual([
          [
            'change_request.approval',
            expect.objectContaining({ changeRequestId: 'cr-1', head, approved: true, source: 'kitman' })
          ]
        ])
      })
  )

  it.effect("lists a ChangeRequest's files only to someone who may read its repository's content", () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const files = (contentReadable: boolean) =>
        Effect.gen(function* () {
          const app = yield* createTestApp(calls, false, contentReadable)

          const response = yield* Effect.promise(() =>
            app.handle(new Request('http://localhost/v1/change-requests/cr-1/files'))
          )

          return { status: response.status, body: yield* Effect.promise(() => response.json()) }
        })

      expect(yield* files(false)).toMatchObject({
        status: 403,
        body: { error: { message: "Reading a ChangeRequest's files needs access to its repository's content" } }
      })
      expect(calls.filter(call => call.startsWith('files:'))).toEqual([])
      expect(yield* files(true)).toMatchObject({
        status: 200,
        body: { forge: 'GitLab', files: [{ path: 'src/intake.ts' }] }
      })
      expect(calls.filter(call => call.startsWith('files:'))).toEqual(['files:cr-1'])
    })
  )

  it.effect('routes list, create, update, and review operations through ChangeRequestService', () =>
    Effect.gen(function* () {
      const calls: string[] = []
      const app = yield* createTestApp(calls)

      const listResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/teams/team-1/change-requests?status=open&taskId=task-1&runId=run-1&limit=25')
        )
      )

      const createResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/teams/team-1/change-requests', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync(createBody)
          })
        )
      )

      const getResponse = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/change-requests/cr-1'))
      )

      const readinessResponse = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/change-requests/cr-1/readiness'))
      )

      const refreshResponse = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/change-requests/cr-1/refresh', { method: 'POST' }))
      )

      const updateResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/change-requests/cr-1', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ status: 'merged' })
          })
        )
      )

      const linkResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/change-requests/cr-1/tasks', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ taskId: 'task-2' })
          })
        )
      )

      const unlinkResponse = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/change-requests/cr-1/tasks/task-1', { method: 'DELETE' }))
      )

      const reviewsResponse = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/change-requests/cr-1/reviews?limit=10'))
      )

      const recordReviewResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/change-requests/cr-1/reviews', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ outcome: 'approved', summary: 'Review approved safely.' })
          })
        )
      )

      expect([
        listResponse.status,
        createResponse.status,
        getResponse.status,
        readinessResponse.status,
        refreshResponse.status,
        updateResponse.status,
        linkResponse.status,
        unlinkResponse.status,
        reviewsResponse.status,
        recordReviewResponse.status
      ]).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 200, 200])
      yield* Effect.promise(() =>
        expect(listResponse.json()).resolves.toMatchObject({ items: [expect.objectContaining({ id: 'cr-1' })] })
      )
      yield* Effect.promise(() =>
        expect(createResponse.json()).resolves.toMatchObject({
          teamId: 'team-1',
          externalId: '7',
          taskIds: ['task-1']
        })
      )
      yield* Effect.promise(() =>
        expect(updateResponse.json()).resolves.toMatchObject({ id: 'cr-1', status: 'merged' })
      )
      yield* Effect.promise(() => expect(linkResponse.json()).resolves.toMatchObject({ taskIds: ['task-1', 'task-2'] }))
      yield* Effect.promise(() => expect(unlinkResponse.json()).resolves.toMatchObject({ taskIds: [] }))
      yield* Effect.promise(() =>
        expect(recordReviewResponse.json()).resolves.toMatchObject({ changeRequestId: 'cr-1', outcome: 'approved' })
      )
      expect(calls).toEqual([
        'list:team-1:open:task-1:run-1:25',
        'create:team-1:7:task-1',
        'get:cr-1',
        'readiness:cr-1',
        'refresh:cr-1',
        'update:cr-1:merged',
        'link:cr-1:task-2',
        'unlink:cr-1:task-1',
        'reviews:cr-1:10',
        'record-review:cr-1:approved',
        'get:cr-1'
      ])
    })
  )

  it.effect('hides by-ID ChangeRequest access denials as not found', () =>
    Effect.gen(function* () {
      const calls: string[] = []
      const app = yield* createTestApp(calls, true)

      const response = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/change-requests/cr-1')))

      const linkResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/change-requests/cr-1/tasks', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ taskId: 'task-2' })
          })
        )
      )

      const unlinkResponse = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/change-requests/cr-1/tasks/task-1', { method: 'DELETE' }))
      )

      expect(response.status).toBe(404)
      expect(linkResponse.status).toBe(404)
      expect(unlinkResponse.status).toBe(404)
      expect(calls).toEqual([])
    })
  )

  it.effect('rejects invalid provider metadata at the route boundary', () =>
    Effect.gen(function* () {
      const calls: string[] = []
      const app = yield* createTestApp(calls)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/teams/team-1/change-requests', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ ...createBody, providerMetadata: { headCommitSha: 'not-a-sha' } })
          })
        )
      )

      expect(response.status).toBe(400)
      expect(calls).toEqual([])
    })
  )
})
