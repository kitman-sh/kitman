import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { type AgentBugPayload, feedbackPayloadText, FeedbackRefused } from '@kitman/core/kitman-feedback'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  events,
  feedbackDrafts,
  kitmanFeedback,
  members,
  organizations,
  questions,
  runnerReplicas,
  runners,
  runs,
  teamDeliverySettings,
  teams,
  users
} from '@kitman/db'
import { encodeJsonStringSync } from '@kitman/core/json'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import type { Notifications } from '@kitman/tasks/application'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, sql } from 'drizzle-orm'
import { EffectDrizzleQueryError } from 'drizzle-orm/effect-core/errors'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { ConfirmedFeedbackFiler } from './confirmed-feedback-filer'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { openFeedbackConfirmQuestionIn } from './feedback-confirm-questions'
import { type ClaimedOrchestration, ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { RunOperations, RunOperationsLive } from './run-operations'
import type { ProgramLease } from './program-run/shared'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `feedback-confirm-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const privateTeamId = `${id}-private`

const leadId = `${id}-lead`

const otherId = `${id}-other`

const buildSlug = `${id}-build`

const runnerId = `${id}-runner`

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db.insert(teams).values([
    { id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now },
    {
      id: privateTeamId,
      organizationId: workspaceId,
      name: privateTeamId,
      visibility: 'private',
      createdAt: now,
      updatedAt: now
    }
  ])

  for (const userId of [leadId, otherId]) {
    yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.com` })
    yield* db
      .insert(members)
      .values({ id: `${userId}-member`, organizationId: workspaceId, userId, role: 'member', createdAt: now })
  }

  yield* db.insert(agentHosts).values({ id: `${id}-host`, createdAt: now, updatedAt: now })
  yield* db.insert(agents).values({
    id: `${runnerId}-agent`,
    name: 'runner',
    hostId: `${id}-host`,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId, runnerId }),
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: runnerId,
    workspaceId,
    agentIdentityId: `${runnerId}-agent`,
    scopeKind: 'workspace',
    teamAccessMode: 'all',
    name: runnerId,
    status: 'active',
    capabilitiesJson: {
      harnesses: [],
      configWriters: [],
      sandboxBackends: [],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: [],
      resourceLimits: {}
    },
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runnerReplicas).values({
    id: `${runnerId}-replica`,
    workspaceId,
    runnerId,
    name: runnerId,
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: {},
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(`${id}:build`, 'hex'),
    loopSlug: buildSlug,
    manifest: { id: buildSlug, capabilities: ['ask'], checkout: 'none', input: { type: 'object' }, when: [] },
    bundle: 'b'
  })
})

contract('A person confirms sending a prepared Kitman bug through a human-only Question', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))

  /** Set to make the next filing fail with it after writing its row, as a filing that broke partway would. */
  let nextFilingFailure: Error | undefined

  // Files as the control plane does: once per submission, as the person, in the caller's transaction.
  const filer = Layer.effect(
    ConfirmedFeedbackFiler,
    Effect.gen(function* () {
      const db = yield* KitmanDb

      return ConfirmedFeedbackFiler.of({
        configured: true,
        hosting: 'cloud',
        kitmanVersion: '0.10.67',
        file: feedback =>
          Effect.gen(function* () {
            yield* db
              .insert(kitmanFeedback)
              .values({
                id: feedback.id,
                submissionId: feedback.submissionId,
                kind: 'bug',
                payload: feedback.payload,
                senderWorkspaceId: feedback.workspaceId,
                senderType: feedback.sender.type,
                senderId: feedback.sender.id,
                status: 'received'
              })
              .onConflictDoNothing()
              .pipe(Effect.catchTag('EffectDrizzleQueryError', Effect.die))

            if (nextFilingFailure !== undefined) {
              const failure = nextFilingFailure
              nextFilingFailure = undefined

              return yield* Effect.fail(failure)
            }

            return { id: feedback.id }
          })
      })
    })
  ).pipe(Layer.provide(database))

  const store = ProgramRunStoreLive.pipe(Layer.provide(Layer.merge(database, filer)))
  const runtime = ManagedRuntime.make(Layer.provideMerge(RunOperationsLive, Layer.mergeAll(database, store)))

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | ProgramRunStore | RunOperations | Notifications>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const withDb = <A, E>(use: (db: KitmanDb['Service']) => Effect.Effect<A, E, Notifications>) =>
    run(Effect.flatMap(KitmanDb, use))

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  const leaseOf = (claimed: ClaimedOrchestration): ProgramLease => ({
    workUnitId: claimed.id,
    leaseOwnerId: claimed.lease.leaseOwnerId,
    runnerReplicaId: claimed.lease.runnerReplicaId,
    leaseId: claimed.lease.leaseId,
    attempt: claimed.lease.attempt,
    fencingToken: claimed.lease.fencingToken,
    capacitySlot: claimed.lease.capacitySlot
  })

  /** The orchestration lease of the Run, as its Runner holds it while its program runs. */
  const leaseOn = (runId: string) =>
    run(
      Effect.gen(function* () {
        const programs = yield* ProgramRunStore

        for (let tries = 0; tries < 20; tries++) {
          const claimed = yield* programs.claimOrchestration({
            workspaceId,
            teamIds: [teamId, privateTeamId],
            runnerId,
            runnerReplicaId: `${runnerId}-replica`,
            capacitySlot: `slot-${createId()}`,
            idempotencyKey: createId()
          })

          if (claimed === undefined) break

          if (claimed.runId === runId) return leaseOf(claimed)
          yield* programs.suspend(leaseOf(claimed))
        }

        return yield* Effect.die('the Run was not claimed')
      })
    )

  const admit = () =>
    run(
      Effect.flatMap(ProgramRunStore, programs =>
        programs.admit({
          workspaceId,
          teamId,
          loop: buildSlug,
          input: {},
          actor: { actorType: 'human', actorId: leadId },
          requestedByUserId: leadId
        })
      )
    )

  const payloadOn = (failedId: string): AgentBugPayload => ({
    kind: 'bug',
    evidence: {
      kitmanVersion: '0.10.67',
      failures: [{ runId: failedId, stepKind: 'agent', harnessKind: 'none', errorClass: 'unknown' }]
    },
    kitmanVersion: '0.10.67',
    hosting: 'cloud'
  })

  /** Opens the feedback_confirm Question for a draft on the Run that prepared it, as feedback.confirmQuestion does. */
  const confirm = (
    preparingId: string,
    draft: { readonly id: string; readonly payload: AgentBugPayload },
    to: string = leadId
  ) =>
    Effect.flatten(
      Effect.promise(() =>
        runtime.runPromiseExit(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx => openFeedbackConfirmQuestionIn(tx, preparingId, draft, to))
          )
        )
      )
    )

  /** A bug prepared from a PM's Run on the failure of another Run, and its feedback_confirm Question to the lead. */
  const preparedOn = Effect.fnUntraced(function* (preparing: { readonly id: string }) {
    const failed = yield* admit()
    const draftId = createId()

    const payload = payloadOn(failed.id)

    yield* withDb(db =>
      db
        .insert(feedbackDrafts)
        .values({ id: draftId, workspaceId, kind: 'bug', text: '', payload, runId: preparing.id })
    )

    const question = yield* confirm(preparing.id, { id: draftId, payload })

    return { preparingId: preparing.id, failedId: failed.id, draftId, payload, questionId: question.id }
  })

  const prepared = Effect.suspend(() => Effect.flatMap(admit(), preparedOn))

  const answer = (questionId: string, value: string, options: { by?: string; key?: string; byAgent?: true } = {}) =>
    Effect.flatten(
      Effect.promise(() =>
        runtime.runPromiseExit(
          Effect.flatMap(ProgramRunStore, programs =>
            programs.answerQuestion({
              questionId,
              value,
              answeredByUserId: options.by ?? leadId,
              ...(options.byAgent === undefined ? undefined : { byAgent: options.byAgent }),
              idempotencyKey: options.key ?? createId()
            })
          )
        )
      )
    )

  const refusal = (questionId: string, value: string, options: { by?: string; byAgent?: true } = {}) =>
    Effect.flip(answer(questionId, value, options))

  /** Answers through the Run, as its answer route does. */
  const answerRun = (runId: string, value: string, options: { question?: string; key?: string } = {}) =>
    run(
      Effect.flatMap(RunOperations, operations =>
        operations.answer({
          runId,
          value,
          ...(options.question === undefined ? undefined : { question: options.question }),
          answeredByUserId: leadId,
          idempotencyKey: options.key ?? createId(),
          authorize: () => Effect.void
        })
      )
    )

  const questionOf = (questionId: string) =>
    withDb(db => db.select().from(questions).where(eq(questions.id, questionId))).pipe(Effect.map(([row]) => row))

  const draftOf = (draftId: string) =>
    withDb(db => db.select().from(feedbackDrafts).where(eq(feedbackDrafts.id, draftId))).pipe(
      Effect.map(([row]) => row)
    )

  const sentFeedback = () =>
    withDb(db => db.select().from(kitmanFeedback).where(eq(kitmanFeedback.senderWorkspaceId, workspaceId)))

  const settledOf = (runId: string) =>
    withDb(db =>
      db
        .select({ data: events.payloadJson })
        .from(events)
        .where(and(eq(events.eventType, 'question.settled'), sql`${events.correlationJson}->>'runId' = ${runId}`))
    )

  it.live("opens a human-only Question showing the exact payload, with Send and Don't send, to the one person", () =>
    Effect.gen(function* () {
      const { questionId, draftId, payload } = yield* prepared
      const question = yield* questionOf(questionId)

      expect(question).toMatchObject({
        stepKey: 'feedback_confirm',
        humanOnly: true,
        status: 'open',
        options: ['Send', "Don't send"],
        confirmsFeedbackDraftId: draftId,
        confirmsFeedbackPayload: payload,
        responderPolicyJson: { eligibleMemberIds: [leadId], allowWorkspaceAdmins: false }
      })
      expect(question?.prompt).toContain(feedbackPayloadText(payload))
    })
  )

  it.live("sends exactly the shown payload as the answering person's Feedback on Send, once", () =>
    Effect.gen(function* () {
      const before = (yield* sentFeedback()).length
      const { questionId, draftId, payload, preparingId } = yield* prepared
      const key = createId()

      yield* answer(questionId, 'Send', { key })

      const draft = yield* draftOf(draftId)
      const feedbackId = draft?.sentFeedbackId
      expect(feedbackId).toEqual(expect.any(String))

      const filed = (yield* sentFeedback()).filter(row => row.id === feedbackId)
      expect(filed).toEqual([expect.objectContaining({ kind: 'bug', senderType: 'person', senderId: leadId, payload })])
      expect((yield* questionOf(questionId))?.answerJson).toMatchObject({ value: 'Send', feedbackId })
      expect(yield* settledOf(preparingId)).toEqual([
        { data: expect.objectContaining({ questionId, answer: 'Send', by: 'person', feedbackId }) }
      ])

      // A replay, and a second Send, return the same Feedback and send nothing more.
      const replayed = yield* answer(questionId, 'Send', { key })
      const again = yield* answer(questionId, 'Send')

      for (const result of [replayed, again]) expect(result.answer?.feedbackId).toBe(feedbackId)

      expect((yield* sentFeedback()).length).toBe(before + 1)
      expect((yield* draftOf(draftId))?.sentFeedbackId).toBe(feedbackId)

      // So does one through the Run, as people answer, once no Question is open.
      const throughRun = yield* answerRun(preparingId, 'Send')
      expect(throughRun.answer?.feedbackId).toBe(feedbackId)

      // And one once the Run is closed.
      yield* withDb(db =>
        db
          .update(runs)
          .set({
            latestClosureJson: {
              kind: 'complete',
              closedByUserId: leadId,
              closedAt: toDate(wallClockMillis()).toISOString()
            }
          })
          .where(eq(runs.id, preparingId))
      )
      expect((yield* answer(questionId, 'Send')).answer?.feedbackId).toBe(feedbackId)
      expect((yield* answerRun(preparingId, 'Send')).answer?.feedbackId).toBe(feedbackId)
      expect((yield* sentFeedback()).length).toBe(before + 1)
    })
  )

  it.live('returns the open Question to the same ask again, and refuses one to another person', () =>
    Effect.gen(function* () {
      const { questionId, draftId, payload, preparingId } = yield* prepared

      expect((yield* confirm(preparingId, { id: draftId, payload })).id).toBe(questionId)
      expect(yield* Effect.flip(confirm(preparingId, { id: draftId, payload }, otherId))).toMatchObject({
        code: 'feedback_confirm_pending'
      })
      expect((yield* questionOf(questionId))?.responderPolicyJson.eligibleMemberIds).toEqual([leadId])
    })
  )

  it.live("sends nothing on Don't send and keeps the draft, marked declined", () =>
    Effect.gen(function* () {
      const before = (yield* sentFeedback()).length
      const { questionId, draftId, preparingId } = yield* prepared

      yield* answer(questionId, "Don't send")

      const draft = yield* draftOf(draftId)
      expect(draft).toMatchObject({ sentFeedbackId: null, declinedAt: expect.any(Date) })
      expect((yield* sentFeedback()).length).toBe(before)
      expect(yield* settledOf(preparingId)).toEqual([
        { data: expect.not.objectContaining({ feedbackId: expect.anything() }) }
      ])
    })
  )

  it.live('refuses an agent answer, a default and a full-auto answer, and sends nothing', () =>
    Effect.gen(function* () {
      const before = (yield* sentFeedback()).length

      // The Team delivers in full auto before the Question opens.
      yield* withDb(db =>
        db
          .insert(teamDeliverySettings)
          .values({ teamId, workspaceId, delivery: 'auto' })
          .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { delivery: 'auto' } })
      )
      const { questionId, draftId, preparingId } = yield* prepared

      expect((yield* questionOf(questionId))?.status).toBe('open')

      // The preparing Run's program puts the same Question with Send as its full-auto answer, attended or not.
      const lease = yield* leaseOn(preparingId)

      const put = yield* run(
        Effect.flatMap(ProgramRunStore, programs =>
          programs.putQuestion(lease, {
            step: 'feedback_confirm',
            deferredName: `feedback_confirm/${draftId}`,
            prompt: 'Send it?',
            options: ['Send', "Don't send"],
            auto: 'Send',
            unattendedAuto: 'Send'
          })
        )
      )

      expect(put).toMatchObject({ id: questionId, status: 'open' })
      expect(put.answer).toBeUndefined()

      expect(yield* refusal(questionId, 'Send', { byAgent: true })).toMatchObject({ code: 'HumanOnly' })

      // A default due is never taken; due at an instant no other suite's Question is, so the sweep touches only it.
      yield* withDb(db =>
        db
          .update(questions)
          .set({ defaultValue: 'Send', defaultAt: toDate(0) })
          .where(eq(questions.id, questionId))
      )
      yield* run(Effect.flatMap(ProgramRunStore, programs => programs.answerDueDefaults(toDate(1_000))))

      yield* withDb(db =>
        db.update(teamDeliverySettings).set({ delivery: 'gated' }).where(eq(teamDeliverySettings.teamId, teamId))
      )

      expect((yield* questionOf(questionId))?.status).toBe('open')
      expect((yield* draftOf(draftId))?.sentFeedbackId).toBeNull()
      expect((yield* sentFeedback()).length).toBe(before)
    })
  )

  it.live('answers no later Question of the Run when an answer is retried under its idempotency key', () =>
    Effect.gen(function* () {
      for (const question of [undefined, 'feedback_confirm'])
        for (const value of ['Send', "Don't send"]) {
          const first = yield* prepared
          const retried = { key: createId(), ...(question === undefined ? undefined : { question }) }
          const answered = yield* answerRun(first.preparingId, value, retried)
          const before = (yield* sentFeedback()).length

          const second = yield* preparedOn({ id: first.preparingId })
          const replayed = yield* answerRun(first.preparingId, value, retried)

          expect(replayed.id).toBe(first.questionId)
          expect(replayed.answer).toEqual(answered.answer)
          expect((yield* questionOf(second.questionId))?.status).toBe('open')
          expect(yield* draftOf(second.draftId)).toMatchObject({ sentFeedbackId: null, declinedAt: null })
          expect((yield* sentFeedback()).length).toBe(before)

          // An answer under a new key is the later Question's own.
          expect((yield* answerRun(first.preparingId, value)).id).toBe(second.questionId)
        }
    })
  )

  it.live('files nothing, and leaves the Question open, when filing fails partway', () =>
    Effect.gen(function* () {
      const before = (yield* sentFeedback()).length
      const { questionId, draftId, preparingId } = yield* prepared

      // Kept as it is, so the API logs it and answers 500 without its text.
      const broken = new EffectDrizzleQueryError({
        query: 'insert into "tasks"',
        params: ['kitman-workspace'],
        cause: undefined
      })

      nextFilingFailure = broken

      expect(yield* refusal(questionId, 'Send')).toBe(broken)
      expect((yield* questionOf(questionId))?.status).toBe('open')
      expect((yield* draftOf(draftId))?.sentFeedbackId).toBeNull()
      expect((yield* sentFeedback()).length).toBe(before)
      expect(yield* settledOf(preparingId)).toEqual([])

      // Sent again, it is filed once, and the settled Question names Feedback that exists.
      const sent = yield* answer(questionId, 'Send')
      const filed = (yield* sentFeedback()).filter(row => row.id === sent.answer?.feedbackId)
      expect(filed).toHaveLength(1)
    })
  )

  it.live('gives the reason, and leaves the Question open, when filing refuses the bug', () =>
    Effect.gen(function* () {
      const { questionId, draftId } = yield* prepared
      const refusedFiling = new FeedbackRefused({ reason: 'forwarding_off' })

      nextFilingFailure = refusedFiling

      expect(yield* refusal(questionId, 'Send')).toMatchObject({
        code: 'feedback_confirm_refused',
        message: expect.stringContaining(refusedFiling.message)
      })
      expect((yield* questionOf(questionId))?.status).toBe('open')
      expect((yield* draftOf(draftId))?.sentFeedbackId).toBeNull()
    })
  )

  it.live('opens no Question showing evidence a reader of the preparing Run may not read', () =>
    Effect.gen(function* () {
      const preparing = yield* admit()
      const failed = yield* admit()
      const draftId = createId()
      const payload = payloadOn(failed.id)

      yield* withDb(db =>
        Effect.andThen(
          db
            .insert(feedbackDrafts)
            .values({ id: draftId, workspaceId, kind: 'bug', text: '', payload, runId: preparing.id }),
          db.update(runs).set({ teamId: privateTeamId }).where(eq(runs.id, failed.id))
        )
      )

      expect(yield* Effect.flip(confirm(preparing.id, { id: draftId, payload }))).toMatchObject({
        code: 'feedback_evidence_private',
        message: expect.stringContaining(`Evidence Run ${failed.id}`)
      })
      expect(yield* withDb(db => db.select().from(questions).where(eq(questions.runId, preparing.id)))).toEqual([])
    })
  )

  it.live('opens no Question on a Run that has settled', () =>
    Effect.gen(function* () {
      const preparing = yield* admit()
      const failed = yield* admit()
      const draftId = createId()
      const payload = payloadOn(failed.id)

      yield* withDb(db =>
        Effect.andThen(
          db
            .insert(feedbackDrafts)
            .values({ id: draftId, workspaceId, kind: 'bug', text: '', payload, runId: preparing.id }),
          db.update(runs).set({ status: 'completed' }).where(eq(runs.id, preparing.id))
        )
      )

      expect(yield* Effect.flip(confirm(preparing.id, { id: draftId, payload }))).toMatchObject({ code: 'run_settled' })
      expect(yield* withDb(db => db.select().from(questions).where(eq(questions.runId, preparing.id)))).toEqual([])
    })
  )

  it.live(
    'refuses Send by an addressee who may not read an evidence Run, leaving the Question open with the reason',
    () =>
      Effect.gen(function* () {
        const before = (yield* sentFeedback()).length
        const { questionId, draftId, failedId } = yield* prepared

        yield* withDb(db => db.update(runs).set({ teamId: privateTeamId }).where(eq(runs.id, failedId)))

        expect(yield* refusal(questionId, 'Send')).toMatchObject({
          code: 'feedback_confirm_refused',
          message: expect.stringContaining(`You may not read evidence Run ${failedId}`)
        })
        // Only the addressee answers it.
        expect(yield* refusal(questionId, 'Send', { by: otherId })).toMatchObject({
          code: 'question_responder_refused'
        })

        expect((yield* questionOf(questionId))?.status).toBe('open')
        expect((yield* draftOf(draftId))?.sentFeedbackId).toBeNull()
        expect((yield* sentFeedback()).length).toBe(before)
      })
  )

  it.live('refuses Send when the draft changed after its Question showed it', () =>
    Effect.gen(function* () {
      const { questionId, draftId, payload } = yield* prepared

      yield* withDb(db =>
        db
          .update(feedbackDrafts)
          .set({ payload: { ...payload, hosting: 'self_hosted' } })
          .where(eq(feedbackDrafts.id, draftId))
      )

      expect(yield* refusal(questionId, 'Send')).toMatchObject({
        code: 'feedback_confirm_refused',
        message: expect.stringContaining('changed after')
      })
      expect((yield* questionOf(questionId))?.status).toBe('open')
    })
  )

  it.live('refuses Send when the stored draft gained a field its Question did not show', () =>
    Effect.gen(function* () {
      for (const grow of [
        (payload: AgentBugPayload) => ({ ...payload, note: 'added' }),
        (payload: AgentBugPayload) => ({ ...payload, evidence: { ...payload.evidence, note: 'added' } })
      ]) {
        const { questionId, draftId, payload } = yield* prepared

        yield* withDb(db =>
          db
            .update(feedbackDrafts)
            .set({ payload: grow(payload) })
            .where(eq(feedbackDrafts.id, draftId))
        )

        expect(yield* refusal(questionId, 'Send')).toMatchObject({
          code: 'feedback_confirm_refused',
          message: expect.stringContaining('changed after')
        })
        expect((yield* draftOf(draftId))?.sentFeedbackId).toBeNull()
      }
    })
  )
})
