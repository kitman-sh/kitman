import { describe, expect, it } from '@effect/vitest'
import { type FeedbackForwarder, FeedbackForwarderFromConfig, KitmanDb, KitmanDbLive } from '@kitman/application'
import { createId } from '@kitman/core'
import type { AgentBugPayload, PersonFeedbackPayload } from '@kitman/core/kitman-feedback'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { feedbackSenderKeys, kitmanFeedback, organizations } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { afterAll } from 'vitest'
import { forwardFeedback, refreshForwardedFeedbackStatus } from './index'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `feedback-forwarding-${process.pid}-${wallClockMillis()}-${createId()}`

type Answer = { readonly status: number; readonly body: Schema.Json }

/**
 * A stub public intake: answers each submission from its own script in turn, and Feedback other tests left pending with
 * 503, so they only back off; each status read is answered from `statuses`.
 */
type IntakeStub = {
  readonly scripts: Map<string, Answer[]>
  readonly statuses: Map<string, Schema.Json>
  readonly received: Schema.Json[]
  readonly statusReads: { readonly receiptId: string; readonly authorization: string | undefined }[]
}

const intake: IntakeStub = { scripts: new Map(), statuses: new Map(), received: [], statusReads: [] }

const SubmissionBody = Schema.Struct({ submissionId: Schema.String })

const reply = (answer: Answer) => Response.json(answer.body, { status: answer.status })

const answerSubmission = (body: Schema.Json) => {
  const script = Schema.is(SubmissionBody)(body) ? intake.scripts.get(body.submissionId) : undefined

  if (script === undefined) return reply({ status: 503, body: {} })

  intake.received.push(body)

  return reply(script.shift() ?? { status: 500, body: {} })
}

const answerStatus = (request: Request) => {
  const receiptId = /^\/v1\/feedback\/intake\/([^/?]+)$/.exec(new URL(request.url).pathname)?.[1] ?? ''

  intake.statusReads.push({ receiptId, authorization: request.headers.get('authorization') ?? undefined })

  const status = intake.statuses.get(receiptId)

  return reply(status === undefined ? { status: 403, body: {} } : { status: 200, body: status })
}

const server = Bun.serve({
  development: false,
  port: 0,
  fetch: request =>
    request.method === 'POST'
      ? request
          .json()
          .then(body => (Schema.is(Schema.Json)(body) ? answerSubmission(body) : reply({ status: 400, body: {} })))
      : Promise.resolve(answerStatus(request))
})

const db0 = KitmanDbLive.pipe(
  Layer.provide(
    kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused'), applicationName: id })
  )
)

const runtime = ManagedRuntime.make(
  Layer.merge(FeedbackForwarderFromConfig.pipe(Layer.provide([db0, FetchHttpClient.layer])), db0).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ KITMAN_FEEDBACK_INTAKE_URL: `http://127.0.0.1:${server.port}` })
      )
    )
  )
)

afterAll(() => Promise.all([runtime.dispose(), server.stop(true)]))

const inWorker = <A, E>(effect: Effect.Effect<A, E, FeedbackForwarder | KitmanDb>) =>
  Effect.promise(() => runtime.runPromise(effect))

const db = <A, E>(change: (db: KitmanDb['Service']) => Effect.Effect<A, E>) =>
  inWorker(Effect.flatMap(KitmanDb, change))

const rowOf = (feedbackId: string) =>
  db(d => d.select().from(kitmanFeedback).where(eq(kitmanFeedback.id, feedbackId))).pipe(Effect.map(([row]) => row))

const previewed = {
  kind: 'bug',
  text: 'Sync hangs after the Runner restarts',
  evidence: {
    kitmanVersion: '0.12.3',
    failures: [{ runId: createId(), stepKind: 'verify', harnessKind: 'none', errorClass: 'CheckFailed' }]
  },
  kitmanVersion: '0.12.3',
  hosting: 'self_hosted'
} as const

/** Stored as feedback.send stores it on a control plane without Kitman's Workspace. */
const stored = (workspaceId: string, payload: PersonFeedbackPayload | AgentBugPayload, sender: 'person' | 'agent') =>
  Effect.gen(function* () {
    const feedbackId = createId()

    yield* db(d =>
      d
        .insert(organizations)
        .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: toDate(wallClockMillis()) })
        .onConflictDoNothing()
    )
    const submissionId = `submission${createId().replaceAll('-', '')}`

    yield* db(d =>
      d.insert(kitmanFeedback).values({
        id: feedbackId,
        submissionId,
        kind: 'bug',
        // SAFETY: a payload is plain JSON by its schema.
        payload: payload as never,
        senderWorkspaceId: workspaceId,
        senderType: sender,
        senderId: `${workspaceId}-${sender}`,
        status: 'received',
        forwardState: 'pending'
      })
    )
    // Sent before other tests' Feedback, whatever they left pending.
    yield* db(d =>
      d
        .update(kitmanFeedback)
        .set({ createdAt: toDate(0) })
        .where(eq(kitmanFeedback.id, feedbackId))
    )

    return { feedbackId, submissionId }
  })

const due = (feedbackId: string) =>
  db(d =>
    d
      .update(kitmanFeedback)
      .set({ forwardAfter: toDate(0) })
      .where(eq(kitmanFeedback.id, feedbackId))
  )

const senderKeyOf = (workspaceId: string) =>
  db(d =>
    d
      .select({ senderKey: feedbackSenderKeys.senderKey })
      .from(feedbackSenderKeys)
      .where(eq(feedbackSenderKeys.workspaceId, workspaceId))
  ).pipe(Effect.map(([row]) => row?.senderKey))

contract('forwarding Kitman Feedback to the public intake on real PostgreSQL', () => {
  it.live(
    'forwards a stored Feedback exactly as previewed, retrying a failure until accepted, and records the receipt',
    () =>
      Effect.gen(function* () {
        const workspaceId = `${id}-workspace`
        const { feedbackId, submissionId } = yield* stored(workspaceId, previewed, 'person')

        intake.scripts.set(submissionId, [
          { status: 503, body: { error: { message: 'Down for maintenance' } } },
          { status: 200, body: { receiptId: 'receipt-1', statusToken: 'token-1' } }
        ])

        const sent = () =>
          intake.received.filter(body => Schema.is(SubmissionBody)(body) && body.submissionId === submissionId)

        yield* inWorker(forwardFeedback)

        const failed = yield* rowOf(feedbackId)

        expect(failed).toMatchObject({
          forwardState: 'pending',
          forwardAttempts: 1,
          forwardError: 'Down for maintenance'
        })
        expect(failed?.forwardAfter?.getTime()).toBeGreaterThan(wallClockMillis())

        // Not sent again before its backoff passes.
        yield* inWorker(forwardFeedback)
        expect(sent()).toHaveLength(1)

        yield* due(feedbackId)
        yield* inWorker(forwardFeedback)

        const senderKey = yield* senderKeyOf(workspaceId)

        expect(senderKey).toMatch(/^[A-Za-z0-9_-]{40,}$/)
        expect(senderKey).not.toContain(workspaceId)
        expect(sent()).toEqual([
          { submissionId, senderKey, ...previewed },
          { submissionId, senderKey, ...previewed }
        ])
        expect(yield* rowOf(feedbackId)).toMatchObject({
          forwardState: 'forwarded',
          intakeReceiptId: 'receipt-1',
          intakeStatusToken: 'token-1'
        })

        intake.statuses.set('receipt-1', {
          status: 'resolved',
          resolution: 'Fixed in the Runner',
          fixReleaseTag: '0.12.4',
          statusVersion: 'v2'
        })

        // As the worker does when the control plane starts.
        yield* inWorker(refreshForwardedFeedbackStatus)

        expect(intake.statusReads).toContainEqual({ receiptId: 'receipt-1', authorization: 'Bearer token-1' })
        expect(yield* rowOf(feedbackId)).toMatchObject({
          intakeStatus: 'resolved',
          intakeStatusVersion: 'v2',
          resolution: 'Fixed in the Runner',
          fixReleaseTag: '0.12.4'
        })
      })
  )

  it.live('forwards Feedback still pending when its Workspace is deleted, under the same sender key', () =>
    Effect.gen(function* () {
      const workspaceId = `${id}-deleted`
      const earlier = yield* stored(workspaceId, previewed, 'person')
      const pending = yield* stored(workspaceId, previewed, 'person')

      intake.scripts.set(earlier.submissionId, [
        { status: 200, body: { receiptId: 'receipt-deleted-1', statusToken: 'token-d1' } }
      ])
      intake.scripts.set(pending.submissionId, [
        { status: 503, body: {} },
        { status: 200, body: { receiptId: 'receipt-deleted-2', statusToken: 'token-d2' } }
      ])

      yield* inWorker(forwardFeedback)

      const senderKey = yield* senderKeyOf(workspaceId)

      yield* db(d => d.delete(organizations).where(eq(organizations.id, workspaceId)))
      yield* due(pending.feedbackId)
      yield* inWorker(forwardFeedback)

      expect(yield* rowOf(pending.feedbackId)).toMatchObject({
        forwardState: 'forwarded',
        intakeReceiptId: 'receipt-deleted-2'
      })
      expect(
        intake.received
          .filter(body => Schema.is(SubmissionBody)(body) && body.submissionId === pending.submissionId)
          .at(-1)
      ).toMatchObject({ senderKey })
    })
  )

  it.live("forwards an agent's bug as its evidence only, and marks a rejected one failed with the reason", () =>
    Effect.gen(function* () {
      const workspaceId = `${id}-agents`

      const agentBug: AgentBugPayload = {
        kind: 'bug',
        evidence: previewed.evidence,
        kitmanVersion: '0.12.3',
        hosting: 'self_hosted'
      }

      const accepted = yield* stored(workspaceId, agentBug, 'agent')
      const rejected = yield* stored(workspaceId, agentBug, 'agent')

      intake.scripts.set(accepted.submissionId, [
        { status: 200, body: { receiptId: 'receipt-2', statusToken: 'token-2' } }
      ])
      intake.scripts.set(rejected.submissionId, [
        { status: 422, body: { error: { message: 'Field evidence is missing or invalid' } } }
      ])

      yield* inWorker(forwardFeedback)

      const senderKey = yield* senderKeyOf(workspaceId)

      expect(intake.received).toContainEqual({
        submissionId: accepted.submissionId,
        senderKey,
        evidence: previewed.evidence,
        kitmanVersion: '0.12.3',
        hosting: 'self_hosted'
      })
      expect(yield* rowOf(rejected.feedbackId)).toMatchObject({
        forwardState: 'failed',
        forwardError: 'Field evidence is missing or invalid'
      })
    })
  )
})
