import { ApplicationError, RunOperations, type RunOperationsValue } from '@kitman/application'
import type { ChangeRequestReview, Run, RunShow } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import { ForbiddenError } from '../http-error'
import { ChangeRequestService, type ChangeRequestServiceValue } from '../services/change-request.service'
import { TeamService } from '../services/team-context.service'
import { RunService } from '../services/run.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'

const run = (status: Run['status']): Run => ({
  id: 'run-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  taskId: 'task-1',
  loopId: 'build',
  resourceVersion: 1,
  status,
  trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: '2026-10-25T00:00:00.000Z', metadata: {} },
  state: { stepStates: [], resultMetadata: {} },
  createdAt: '2026-10-25T00:00:00.000Z',
  updatedAt: '2026-10-25T00:00:00.000Z'
})

const words = "Show given-up deliveries on the Task's timeline, not only in the log."

const recorded = (changeRequestId: string, summary: string): ChangeRequestReview => ({
  id: 'review-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  changeRequestId,
  reviewerActorType: 'human',
  reviewerActorId: 'user-1',
  outcome: 'changes_requested',
  summary,
  providerActionRefs: [],
  createdAt: '2026-10-25T01:00:00.000Z',
  updatedAt: '2026-10-25T01:00:00.000Z'
})

/** Requests changes on `run-1` as `user-1`, recording what the route asked of the review and Run services. */
const requestChanges = (status: Run['status'], options: { readonly member?: boolean; readonly held?: boolean } = {}) =>
  Effect.gen(function* () {
    const reviews: { readonly changeRequestId: string; readonly outcome: string; readonly summary: string }[] = []
    const assigned: Parameters<RunOperationsValue['assign']>[0][] = []

    const operations: Partial<RunOperationsValue> = {
      // SAFETY: test double; the route reads only the header's ChangeRequest.
      show: () =>
        Effect.succeed({
          header: { loopTitle: 'Build', changeRequest: { id: 'cr-1', title: '!482', url: 'https://gitlab.com/mr/482' } }
        } as RunShow),
      checkHold: () =>
        options.held === true
          ? Effect.fail(new ApplicationError('task_blocked', 'KIT-142 is waiting on KIT-141'))
          : Effect.void,
      assign: input =>
        Effect.sync(() => {
          assigned.push(input)

          return {
            run: { ...run('running'), id: 'run-2' },
            task: { id: 'task-1', taskKey: 'KIT-142' },
            inferred: { trackerKeys: [] }
          }
        })
    }

    const changeRequests: Partial<ChangeRequestServiceValue> = {
      recordReview: (_actor, changeRequestId, input) =>
        Effect.sync(() => {
          reviews.push({ changeRequestId, outcome: input.outcome, summary: input.summary })

          return recorded(changeRequestId, input.summary)
        })
    }

    const app = yield* createApp({
      context: Context.empty().pipe(
        Context.add(
          WorkspaceAccessService,
          WorkspaceAccessService.of({
            requireWorkspaceMember: () =>
              options.member === false
                ? Effect.fail(new ForbiddenError('Workspace membership required'))
                : Effect.succeed({ workspaceRole: 'member' })
          })
        ),
        // SAFETY: test double; only the members this test exercises are provided.
        Context.add(RunService, RunService.of({ get: () => Effect.succeed(run(status)) } as never)),
        // SAFETY: test double; only the members this test exercises are provided.
        Context.add(RunOperations, operations as RunOperationsValue),
        // SAFETY: test double; only the members this test exercises are provided.
        Context.add(ChangeRequestService, changeRequests as ChangeRequestServiceValue),
        // SAFETY: test double; only the members this test exercises are provided.
        Context.add(TeamService, TeamService.of({ get: () => Effect.die('not used') } as never))
      ),
      config: {
        // SAFETY: test double; only the members this test exercises are provided.
        postgresUrl: '<redacted>' as never,
        // SAFETY: test double; only the members this test exercises are provided.
        betterAuthSecret: '<redacted>' as never,
        betterAuthUrl: 'http://localhost:3000',
        cliOauthClientId: 'kitman-cli',
        corsOrigins: [],
        port: 3000
      },
      // SAFETY: test double; only the members this test exercises are provided.
      auth: {
        handler: () => new Response('auth'),
        api: {
          getSession: () =>
            Promise.resolve({ user: { id: 'user-1' }, session: { activeOrganizationId: 'workspace-1' } }),
          getAgentSession: () => Promise.resolve(null)
        }
      } as never
    })

    const response = yield* Effect.promise(() =>
      app.handle(
        new Request('http://localhost/v1/runs/run-1/request-changes', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: encodeJsonStringSync({ text: words })
        })
      )
    )

    return { status: response.status, body: yield* Effect.promise(() => response.json()), reviews, assigned }
  })

describe('Request changes', () => {
  it.effect(
    "on a settled Run records the person's review and starts one next Run of its Loop on the Task, owned by them and carrying the review",
    () =>
      Effect.gen(function* () {
        const result = yield* requestChanges('completed')

        expect(result.status).toBe(200)
        expect(result.reviews).toEqual([{ changeRequestId: 'cr-1', outcome: 'changes_requested', summary: words }])
        expect(result.assigned).toEqual([
          expect.objectContaining({
            workspaceId: 'workspace-1',
            task: 'task-1',
            loop: 'build',
            actor: { actorType: 'human', actorId: 'user-1' },
            requestedByUserId: 'user-1',
            review: 'review-1'
          })
        ])
        expect(result.body).toMatchObject({
          review: { id: 'review-1', outcome: 'changes_requested', summary: words },
          next: { run: { id: 'run-2', loopId: 'build', taskId: 'task-1' } }
        })
      })
  )

  it.effect('is refused on a running Run, and records nothing', () =>
    Effect.gen(function* () {
      const result = yield* requestChanges('running')

      expect(result.status).toBe(409)
      expect(result.body).toMatchObject({ error: { message: 'The Run is still working; ask the agent instead' } })
      expect(result.reviews).toEqual([])
      expect(result.assigned).toEqual([])
    })
  )

  it.effect('is refused on a Task its blockers hold, before anything is recorded', () =>
    Effect.gen(function* () {
      const result = yield* requestChanges('completed', { held: true })

      expect(result.status).toBe(409)
      expect(result.body).toMatchObject({ error: { code: 'task_blocked', message: 'KIT-142 is waiting on KIT-141' } })
      expect(result.reviews).toEqual([])
      expect(result.assigned).toEqual([])
    })
  )

  it.effect("is refused to someone who can't see the Run", () =>
    Effect.gen(function* () {
      const result = yield* requestChanges('completed', { member: false })

      expect(result.status).toBe(403)
      expect(result.reviews).toEqual([])
      expect(result.assigned).toEqual([])
    })
  )
})
