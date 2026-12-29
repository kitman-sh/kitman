import { beforeAll, describe, expect, it } from '@effect/vitest'
import { FeedbackForwarder, FeedbackForwarderFromConfig, KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { kitmanFeedback, members, organizations, users } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { afterAll } from 'vitest'
import type { ActorContext } from './auth/actor-context'
import { AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import { KitmanFeedbackService } from './services/kitman-feedback.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `kitman-feedback-forwarding-${process.pid}-${wallClockMillis()}-${createId()}`

const senderWorkspace = `${id}-sender`

const ada = `${id}-ada`

const person: ActorContext = { actorType: 'human', actorId: ada, userId: ada }

type Answer = { readonly status: number; readonly body: Schema.Json }

/** A stub public intake answering only this test's submissions; others' get 503 and back off. */
type IntakeStub = {
  readonly scripts: Map<string, Answer[]>
  readonly statuses: Map<string, Schema.Json>
  readonly received: Map<string, Schema.Json>
  readonly statusReads: string[]
}

const intake: IntakeStub = { scripts: new Map(), received: new Map(), statuses: new Map(), statusReads: [] }

const SubmissionBody = Schema.Struct({ submissionId: Schema.String })

const reply = (answer: Answer) => Response.json(answer.body, { status: answer.status })

const answerSubmission = (body: Schema.Json) => {
  if (!Schema.is(SubmissionBody)(body)) return reply({ status: 400, body: {} })

  const answer = intake.scripts.get(body.submissionId)?.shift()

  if (answer === undefined) return reply({ status: 503, body: {} })

  intake.received.set(body.submissionId, body)

  return reply(answer)
}

const answerStatus = (request: Request) => {
  const receiptId = /\/v1\/feedback\/intake\/([^/?]+)$/.exec(new URL(request.url).pathname)?.[1] ?? ''
  const status = intake.statuses.get(receiptId)

  intake.statusReads.push(receiptId)

  return reply(status === undefined ? { status: 403, body: {} } : { status: 200, body: status })
}

const server = Bun.serve({
  port: 0,
  fetch: request =>
    request.method === 'POST'
      ? request
          .json()
          .then(body => (Schema.is(Schema.Json)(body) ? answerSubmission(body) : reply({ status: 400, body: {} })))
      : Promise.resolve(answerStatus(request))
})

const intakeUrl = `http://127.0.0.1:${server.port}`

const runtimeOf = () =>
  ManagedRuntime.make(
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
            KITMAN_FEEDBACK_INTAKE_URL: intakeUrl
          })
        )
      )
    )
  )

const runtime = runtimeOf()

/** The worker's forwarder, sending to the stub intake. */
const workerForwarder = FeedbackForwarderFromConfig.pipe(
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ KITMAN_FEEDBACK_INTAKE_URL: intakeUrl })))
)

afterAll(() => Promise.all([runtime.dispose(), server.stop(true)]))

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

const db = <A, E>(change: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => inApp(Effect.flatMap(KitmanDb, change))

const feedback = <A, E>(use: (service: KitmanFeedbackService['Service']) => Effect.Effect<A, E>) =>
  inApp(Effect.flatMap(KitmanFeedbackService, use))

const rowOf = (feedbackId: string) =>
  db(d => d.select().from(kitmanFeedback).where(eq(kitmanFeedback.id, feedbackId))).pipe(Effect.map(([row]) => row))

/** Runs the worker's forwarding job once this Feedback is due, whatever another test's job did to it meanwhile. */
const forward = (feedbackId: string) =>
  Effect.gen(function* () {
    yield* db(d =>
      d
        .update(kitmanFeedback)
        .set({ forwardAfter: null, createdAt: toDate(0) })
        .where(eq(kitmanFeedback.id, feedbackId))
    )
    yield* inApp(
      Effect.flatMap(FeedbackForwarder, forwarder => forwarder.forward).pipe(Effect.provide(workerForwarder))
    )
  })

const seeded = Effect.runSync(
  Effect.cached(
    db(d =>
      Effect.gen(function* () {
        const now = toDate(wallClockMillis())

        yield* d
          .insert(organizations)
          .values({ id: senderWorkspace, name: 'Sender', slug: senderWorkspace, createdAt: now })
        yield* d.insert(users).values({ id: ada, name: ada, email: `${ada}@example.test` })
        yield* d
          .insert(members)
          .values({ id: `${ada}-member`, organizationId: senderWorkspace, userId: ada, role: 'member', createdAt: now })
      })
    )
  )
)

const sendPreviewed = (text: string) =>
  feedback(service =>
    Effect.gen(function* () {
      const preview = yield* service.preview(person, senderWorkspace, { kind: 'bug', text })
      const receipt = yield* service.send(person, senderWorkspace, { previewToken: preview.previewToken })

      return { preview, receipt }
    })
  )

contract("forwarding Kitman Feedback from a control plane without Kitman's Workspace on real PostgreSQL", () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(seeded)))

  it.live(
    'stores a sent Feedback, forwards exactly its previewed payload, and reads its status when its sender reads it',
    () =>
      Effect.gen(function* () {
        yield* seeded

        const { preview, receipt } = yield* sendPreviewed('Sync hangs after a restart')
        const stored = yield* rowOf(receipt.id)

        expect(stored).toMatchObject({ forwardState: 'pending', taskId: null, payload: preview.payload })

        intake.scripts.set(stored?.submissionId ?? '', [
          { status: 200, body: { receiptId: `${id}-receipt`, statusToken: 'token' } }
        ])

        yield* forward(receipt.id)

        expect(intake.received.get(stored?.submissionId ?? '')).toEqual({
          submissionId: stored?.submissionId,
          senderKey: expect.any(String),
          ...preview.payload
        })
        expect(yield* rowOf(receipt.id)).toMatchObject({ forwardState: 'forwarded', intakeReceiptId: `${id}-receipt` })

        intake.statuses.set(`${id}-receipt`, { status: 'triaged', statusVersion: 'v1' })

        expect(yield* feedback(service => service.get(person, senderWorkspace, receipt.id))).toMatchObject({
          status: 'triaged'
        })

        intake.statuses.set(`${id}-receipt`, {
          status: 'resolved',
          resolution: 'Fixed in the sync worker',
          fixReleaseTag: '0.12.4',
          statusVersion: 'v2'
        })

        const listed = yield* feedback(service => service.list(person, senderWorkspace))

        expect(listed.items.find(item => item.id === receipt.id)).toMatchObject({
          status: 'resolved',
          resolution: 'Fixed in the sync worker',
          fixReleaseTag: '0.12.4'
        })
        expect(intake.statusReads.filter(read => read === `${id}-receipt`)).toHaveLength(2)

        // A settled receipt is not read again.
        yield* feedback(service => service.get(person, senderWorkspace, receipt.id))
        expect(intake.statusReads.filter(read => read === `${id}-receipt`)).toHaveLength(2)
      })
  )

  it.live('reads the status of only the Feedback a page shows, not the one after it', () =>
    Effect.gen(function* () {
      yield* seeded

      const sentAt = wallClockMillis() + 24 * 60 * 60_000
      const older = yield* sendPreviewed('The board is slow on Mondays')
      const newer = yield* sendPreviewed('The board is slow on Tuesdays')

      for (const [index, { receipt }] of [older, newer].entries()) {
        const stored = yield* rowOf(receipt.id)
        const receiptId = `${id}-page-${index}`

        intake.scripts.set(stored?.submissionId ?? '', [{ status: 200, body: { receiptId, statusToken: 'token' } }])
        intake.statuses.set(receiptId, { status: 'triaged', statusVersion: 'v1' })

        yield* forward(receipt.id)
        yield* db(d =>
          d
            .update(kitmanFeedback)
            .set({ createdAt: toDate(sentAt + index) })
            .where(eq(kitmanFeedback.id, receipt.id))
        )
      }

      const listed = yield* feedback(service => service.list(person, senderWorkspace, { limit: 1 }))

      expect(listed.items.map(item => item.id)).toEqual([newer.receipt.id])
      expect(intake.statusReads).toContain(`${id}-page-1`)
      expect(intake.statusReads).not.toContain(`${id}-page-0`)
    })
  )

  it.live('shows its sender a Feedback the intake rejected as failed, with the reason', () =>
    Effect.gen(function* () {
      yield* seeded

      const { receipt } = yield* sendPreviewed('The board is slow')
      const stored = yield* rowOf(receipt.id)

      intake.scripts.set(stored?.submissionId ?? '', [
        {
          status: 422,
          body: { error: { code: 'invalid_feedback_intake', message: 'Field text is missing or invalid' } }
        }
      ])

      yield* forward(receipt.id)

      expect(yield* feedback(service => service.get(person, senderWorkspace, receipt.id))).toMatchObject({
        status: 'failed',
        failureReason: 'Field text is missing or invalid'
      })
    })
  )
})
