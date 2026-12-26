import {
  ApplicationError,
  EventService,
  RunOperations,
  type ReviewRecipient,
  type RunOperationsValue
} from '@kitman/application'
import type {
  ChangeRequest,
  ChangeRequestReview,
  ChangeRequestReviewComment,
  ChangeRequestReviewSubmission,
  Run
} from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import { ConflictError } from '../http-error'
import {
  ChangeRequestService,
  type ChangeRequestServiceValue,
  type ReviewDeliveryRecord
} from '../services/change-request.service'
import { TeamService } from '../services/team-context.service'
import { RunService } from '../services/run.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'

const head = '0123456789abcdef0123456789abcdef01234567'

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

const changeRequest: ChangeRequest = {
  id: 'cr-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  taskIds: ['task-1'],
  repoBindingId: 'repo-1',
  provider: 'gitlab',
  host: 'gitlab.com',
  owner: 'acme',
  repositoryName: 'app',
  providerRepositoryId: '1',
  url: 'https://gitlab.com/acme/app/-/merge_requests/482',
  externalId: '482',
  title: 'KIT-142 Show given-up deliveries',
  sourceBranch: 'feature/KIT-142',
  targetBranch: 'master',
  status: 'open',
  draft: false,
  providerMetadata: { headCommitSha: head },
  lastObservedAt: '2026-10-25T00:00:00.000Z',
  createdByActorType: 'agent',
  createdByActorId: 'run:run-1',
  createdAt: '2026-10-25T00:00:00.000Z',
  updatedAt: '2026-10-25T00:00:00.000Z'
}

const comments = [
  {
    path: 'src/delivery.ts',
    side: 'head',
    startLine: 12,
    endLine: 14,
    headCommitSha: head,
    body: 'Retry with backoff.'
  },
  { path: 'src/old.ts', side: 'base', startLine: 3, endLine: 3, headCommitSha: head, body: 'Keep this check.' }
] as const

const writer = { id: 'run-1', workspaceId: 'workspace-1', loopId: 'build', repoBindingId: 'repo-2' }

type Options = {
  readonly outcome?: 'commented' | 'changes_requested' | 'approved'
  readonly recipient?: ReviewRecipient
  readonly held?: boolean
  readonly steerRefused?: boolean
  /** Finding where the note goes fails, as an unexpected error would. */
  readonly recipientFails?: boolean
  /** Where each steer went: the live Session, else the next Step. */
  readonly target?: 'session' | 'next_step'
  readonly body?: ChangeRequestReviewSubmission
  /** Posts to the review's deliveries instead, with the review's note delivered as this says. */
  readonly retry?: 'failed' | 'queued'
}

/** Submits a review of `cr-1` as `user-1`, its note going where `recipient` says, recording what it asked of each service. */
const submit = (options: Options = {}) =>
  Effect.gen(function* () {
    const reviews: { readonly outcome: string; readonly summary: string; readonly comments: number }[] = []
    const recordedCommentIds: (string | undefined)[] = []
    const assigned: Parameters<RunOperationsValue['assign']>[0][] = []
    const started: Parameters<RunOperationsValue['start']>[0][] = []

    const steered: {
      readonly runId: string
      readonly stepAttemptId?: string
      readonly text: string
      readonly idempotencyKey: string
    }[] = []

    const deliveries: ReviewDeliveryRecord[] = []
    const recipient = options.recipient ?? { kind: 'working', runId: 'run-1' }
    const startedRun = { run: { ...run('running'), id: 'run-2' }, inferred: { trackerKeys: [] } }

    const operations: Partial<RunOperationsValue> = {
      checkHold: () =>
        options.held === true
          ? Effect.fail(new ApplicationError('task_blocked', 'KIT-142 is waiting on KIT-141'))
          : Effect.void,
      reviewRecipient: () =>
        options.recipientFails === true
          ? Effect.fail(new ApplicationError('database_unavailable', 'The database did not answer'))
          : Effect.succeed(recipient),
      assign: input =>
        Effect.sync(() => {
          assigned.push(input)

          return { ...startedRun, task: { id: 'task-1', taskKey: 'KIT-142' } }
        }),
      start: input =>
        Effect.sync(() => {
          started.push(input)

          return startedRun
        }),
      steerBranchWriters: ({ parts, idempotencyKey, ...input }) =>
        options.steerRefused === true
          ? Effect.fail(
              new ApplicationError('run_not_running', 'Run run-1 is canceled; only a running Run can be steered')
            )
          : Effect.sync(() =>
              parts.map((text, index) => {
                steered.push({ ...input, text, idempotencyKey: `${idempotencyKey}:${index + 1}` })

                return {
                  steer: {
                    id: `steer-${steered.length}`,
                    text,
                    delivery: 'queued',
                    createdAt: '2026-10-25T01:00:00.000Z'
                  },
                  target: options.target ?? 'next_step'
                } as const
              })
            )
    }

    const recorded = (summary: string, outcome: ChangeRequestReview['outcome']): ChangeRequestReview => ({
      id: 'review-1',
      workspaceId: 'workspace-1',
      teamId: 'team-1',
      changeRequestId: 'cr-1',
      reviewerActorType: 'human',
      reviewerActorId: 'user-1',
      outcome,
      headCommitSha: head,
      summary,
      providerActionRefs: [],
      createdAt: '2026-10-25T01:00:00.000Z',
      updatedAt: '2026-10-25T01:00:00.000Z'
    })

    const shownComments = (): ChangeRequestReviewComment[] =>
      comments.map((comment, index) => ({
        ...comment,
        id: recordedCommentIds[index] ?? `comment-${index + 1}`,
        changeRequestId: 'cr-1',
        reviewId: 'review-1',
        status:
          deliveries[0] === undefined
            ? { state: 'not_sent' }
            : 'error' in deliveries[0]
              ? { state: 'not_delivered', reason: deliveries[0].error }
              : { state: 'queued', runId: deliveries[0].runId },
        createdAt: '2026-10-25T01:00:00.000Z'
      }))

    const changeRequests: Partial<ChangeRequestServiceValue> = {
      get: () => Effect.succeed(changeRequest),
      claimReviewDelivery: () =>
        options.retry === 'queued'
          ? Effect.fail(new ConflictError('The note is already queued for an agent'))
          : Effect.succeed(recorded('Requested changes in 2 comments.', 'changes_requested')),
      recordReview: (_actor, _id, input) =>
        Effect.sync(() => {
          reviews.push({ outcome: input.outcome, summary: input.summary, comments: input.comments?.length ?? 0 })
          recordedCommentIds.push(...(input.comments ?? []).map(comment => comment.id))

          return recorded(input.summary, input.outcome)
        }),
      recordReviewDelivery: (_actor, _reviewId, delivery) => Effect.sync(() => void deliveries.push(delivery)),
      listReviewComments: () => Effect.sync(() => ({ items: shownComments(), notDelivered: [] }))
    }

    const app = yield* createApp({
      context: Context.empty().pipe(
        Context.add(
          WorkspaceAccessService,
          // SAFETY: test double; only the members this test exercises are provided.
          WorkspaceAccessService.of({
            requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member' })
          } as never)
        ),
        // SAFETY: test double; only the members this test exercises are provided.
        Context.add(RunService, RunService.of({ get: () => Effect.succeed(run('running')) } as never)),
        // SAFETY: test double; only the members this test exercises are provided.
        Context.add(RunOperations, operations as RunOperationsValue),
        // SAFETY: test double; only the members this test exercises are provided.
        Context.add(ChangeRequestService, changeRequests as ChangeRequestServiceValue),
        // SAFETY: test double; only the members this test exercises are provided.
        Context.add(EventService, { ingest: () => Effect.die('not used') } as never),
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
        options.retry === undefined
          ? new Request('http://localhost/v1/change-requests/cr-1/review-submissions', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: encodeUnknownJsonStringSync(
                options.body ?? { outcome: options.outcome ?? 'changes_requested', headCommitSha: head, comments }
              )
            })
          : new Request('http://localhost/v1/change-requests/cr-1/reviews/review-1/deliveries', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{}'
            })
      )
    )

    return {
      status: response.status,
      body: yield* Effect.promise(() => response.json()),
      reviews,
      assigned,
      started,
      steered,
      deliveries,
      recordedCommentIds
    }
  })

describe('Submitting a review', () => {
  it.effect(
    'with Request changes records the review and its comments as changes_requested, and sends the Run working on the ChangeRequest one note of them all, for the Steps that write its branch',
    () =>
      Effect.gen(function* () {
        const result = yield* submit()

        expect(result.status).toBe(200)
        expect(result.reviews).toEqual([
          { outcome: 'changes_requested', summary: 'Requested changes in 2 comments.', comments: 2 }
        ])
        expect(result.assigned).toEqual([])
        expect(result.steered).toEqual([
          expect.objectContaining({
            runId: 'run-1',
            idempotencyKey: expect.stringMatching(/^review:review-1:.+:1$/u)
          })
        ])
        expect(result.steered[0]?.text).toContain('1. src/delivery.ts, lines 12-14 of the new version, at 0123456')
        expect(result.steered[0]?.text).toContain('2. src/old.ts, line 3 of the old version, at 0123456')
        expect(result.deliveries).toEqual([{ runId: 'run-1', messageIds: ['steer-1'] }])
        expect(result.body).toMatchObject({
          review: { id: 'review-1', outcome: 'changes_requested' },
          delivery: { state: 'queued', runId: 'run-1' },
          comments: [{ status: { state: 'queued', runId: 'run-1' } }, { status: { state: 'queued', runId: 'run-1' } }]
        })
      })
  )

  it.effect('records each comment with the id the checked note named, so the note sent is the one checked', () =>
    Effect.gen(function* () {
      const result = yield* submit()
      const [first, second] = result.recordedCommentIds

      expect(first).toEqual(expect.any(String))
      expect(second).toEqual(expect.any(String))
      expect(first).not.toEqual(second)
      expect(result.steered[0]?.text).toContain(`(comment ${first})`)
      expect(result.steered[0]?.text).toContain(`(comment ${second})`)
    })
  )

  it.effect('sends a review too long for one steer as numbered parts, each a steer that fits', () =>
    Effect.gen(function* () {
      const long = Array.from({ length: 100 }, (_, line) => `Line ${line} of a long comment.`)
        .join('\n')
        .slice(0, 4000)

      const result = yield* submit({
        body: {
          outcome: 'changes_requested',
          headCommitSha: head,
          summary: 'S'.repeat(4000),
          comments: comments.map(comment => ({ ...comment, body: long }))
        }
      })

      expect(result.status).toBe(200)
      expect(result.steered.length).toBeGreaterThan(2)
      expect(result.steered.every(steer => steer.text.length <= 4000)).toBe(true)
      expect(result.steered[0]?.text).toMatch(/^\(Part 1 of \d+ of this request for changes\.\)/u)
      expect(result.deliveries).toEqual([
        { runId: 'run-1', messageIds: result.steered.map((_, index) => `steer-${index + 1}`) }
      ])
    })
  )

  it.effect('says the note was sent when it went into the live Session of a Step writing the branch', () =>
    Effect.gen(function* () {
      const result = yield* submit({
        recipient: { kind: 'working', runId: 'run-1', stepAttemptId: 'attempt-1' },
        target: 'session'
      })

      expect(result.status).toBe(200)
      expect(result.steered).toEqual([expect.objectContaining({ runId: 'run-1', stepAttemptId: 'attempt-1' })])
      expect(result.body).toMatchObject({ delivery: { state: 'sent', runId: 'run-1' } })
    })
  )

  it.effect('refuses a note whose file path would carry what a steer cannot, before anything is recorded', () =>
    Effect.gen(function* () {
      const result = yield* submit({
        body: {
          outcome: 'changes_requested',
          headCommitSha: head,
          comments: [{ ...comments[0], path: 'docs/sk-abcdefghijklmnopqrstuvwxyz.md' }]
        }
      })

      expect(result.status).toBe(400)
      expect(result.reviews).toEqual([])
      expect(result.steered).toEqual([])
    })
  )

  it.effect('with Request changes refuses words a steer cannot carry, before anything is recorded', () =>
    Effect.gen(function* () {
      const result = yield* submit({
        body: {
          outcome: 'changes_requested',
          headCommitSha: head,
          comments: [{ ...comments[0], body: 'See https://example.com/page?token=1' }]
        }
      })

      expect(result.status).toBe(400)
      expect(result.reviews).toEqual([])
      expect(result.steered).toEqual([])
    })
  )

  it.effect(
    'with Request changes when nothing works on the ChangeRequest starts the writer’s Loop on its Task, pinned to the reviewed ChangeRequest and its repository',
    () =>
      Effect.gen(function* () {
        const result = yield* submit({ recipient: { kind: 'settled', writer: { ...writer, taskId: 'task-1' } } })

        expect(result.status).toBe(200)
        expect(result.assigned).toEqual([
          expect.objectContaining({
            task: 'task-1',
            loop: 'build',
            input: { changeRequestId: 'cr-1' },
            context: { repoBindingId: 'repo-2' },
            review: 'review-1',
            requestedByUserId: 'user-1'
          })
        ])
        expect(result.steered).toEqual([expect.objectContaining({ runId: 'run-2' })])
        expect(result.body).toMatchObject({ delivery: { state: 'queued', runId: 'run-2', started: true } })
      })
  )

  it.effect(
    'with Request changes on a ChangeRequest whose writer had no Task starts its Loop on the ChangeRequest',
    () =>
      Effect.gen(function* () {
        const result = yield* submit({
          recipient: {
            kind: 'settled',
            writer: {
              ...writer,
              teamId: 'team-1',
              input: { words: 'Show given-up deliveries', land: false },
              inputNotTheirs: true
            }
          }
        })

        expect(result.status).toBe(200)
        expect(result.assigned).toEqual([])
        expect(result.started).toEqual([
          expect.objectContaining({
            loop: 'build',
            teamId: 'team-1',
            input: { words: 'Show given-up deliveries', land: false, changeRequestId: 'cr-1' },
            inputNotTheirs: true,
            context: { repoBindingId: 'repo-2' },
            review: 'review-1'
          })
        ])
        expect(result.body).toMatchObject({ delivery: { state: 'queued', runId: 'run-2', started: true } })
      })
  )

  it.effect('with Request changes when the next Run’s Task is held is refused before anything is recorded', () =>
    Effect.gen(function* () {
      const result = yield* submit({
        recipient: { kind: 'settled', writer: { ...writer, taskId: 'task-1' } },
        held: true
      })

      expect(result.status).toBe(409)
      expect(result.body).toMatchObject({ error: { code: 'task_blocked' } })
      expect(result.reviews).toEqual([])
    })
  )

  it.effect('keeps the review and says why when the note reached no Run', () =>
    Effect.gen(function* () {
      const result = yield* submit({ steerRefused: true })

      expect(result.status).toBe(200)
      expect(result.reviews).toHaveLength(1)
      expect(result.deliveries).toEqual([
        { runId: 'run-1', error: 'Run run-1 is canceled; only a running Run can be steered' }
      ])
      expect(result.body).toMatchObject({
        delivery: { state: 'not_delivered', reason: 'Run run-1 is canceled; only a running Run can be steered' }
      })
    })
  )

  it.effect('says so when no Run of Kitman’s wrote the ChangeRequest', () =>
    Effect.gen(function* () {
      const result = yield* submit({
        recipient: { kind: 'none', reason: 'No Run of Kitman’s wrote this ChangeRequest' }
      })

      expect(result.status).toBe(200)
      expect(result.steered).toEqual([])
      expect(result.deliveries).toEqual([{ error: 'No Run of Kitman’s wrote this ChangeRequest' }])
      expect(result.body).toMatchObject({
        delivery: { state: 'not_delivered', reason: 'No Run of Kitman’s wrote this ChangeRequest' }
      })
    })
  )

  it.effect('with Comment records the comments and sends the Run nothing', () =>
    Effect.gen(function* () {
      const result = yield* submit({ outcome: 'commented' })

      expect(result.status).toBe(200)
      expect(result.reviews).toEqual([{ outcome: 'commented', summary: 'Commented in 2 comments.', comments: 2 }])
      expect(result.steered).toEqual([])
      expect(result.body.delivery).toBeUndefined()
      expect(result.body.comments[0].status).toEqual({ state: 'not_sent' })
    })
  )
})

describe('Sending a request for changes again', () => {
  it.effect('sends a note that reached no agent to where the ChangeRequest’s work is now', () =>
    Effect.gen(function* () {
      const result = yield* submit({
        retry: 'failed',
        recipient: { kind: 'settled', writer: { ...writer, taskId: 'task-1' } }
      })

      expect(result.status).toBe(200)
      expect(result.reviews).toEqual([])
      expect(result.assigned).toEqual([expect.objectContaining({ input: { changeRequestId: 'cr-1' } })])
      expect(result.deliveries).toEqual([{ runId: 'run-2', messageIds: ['steer-1'] }])
      expect(result.body).toMatchObject({ delivery: { state: 'queued', runId: 'run-2', started: true } })
    })
  )

  it.effect('records why when finding where the note goes fails', () =>
    Effect.gen(function* () {
      const result = yield* submit({ retry: 'failed', recipientFails: true })

      expect(result.status).not.toBe(200)
      expect(result.steered).toEqual([])
      expect(result.deliveries).toEqual([{ error: 'The database did not answer' }])
    })
  )

  it.effect('refuses a note still queued for an agent', () =>
    Effect.gen(function* () {
      const result = yield* submit({ retry: 'queued' })

      expect(result.status).toBe(409)
      expect(result.steered).toEqual([])
    })
  )
})
