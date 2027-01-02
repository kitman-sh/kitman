import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  ApplicationError,
  KitmanDb,
  ProgramRunStore,
  type ClaimedOrchestration,
  type ProgramLease
} from '@kitman/application'
import { deployedLoop } from '@kitman/application/deployed-loop'
import { createId, type DecisionDeclaration } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { questionSettledEvent } from '@kitman/core/event-reads'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  events,
  members,
  organizations,
  questions,
  runnerReplicas,
  runners,
  teamMembers,
  users
} from '@kitman/db'
import { scratchDatabaseUrl } from '@kitman/db/migration-test-support'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { and, eq, sql } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as RuntimeType from '@kitman/core/runtime-type'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `undo-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const ada = `${id}-ada`

const bea = `${id}-bea`

const teamId = `${id}-team`

const taskId = `${id}-task`

const runnerId = `${id}-runner`

const loopId = 'decide-undo'

const runtime = ManagedRuntime.make(
  Layer.unwrap(
    Effect.map(scratchDatabaseUrl('question-undo-window'), url =>
      Layer.merge(AppLayer, AppConfigLive).pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              POSTGRES_URL: url,
              BETTER_AUTH_SECRET: testBetterAuthSecret,
              BETTER_AUTH_URL: 'http://localhost:3000',
              KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
              KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
            })
          )
        )
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

const inDb = <A, E>(effect: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => inApp(KitmanDb.use(effect))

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

const started = Effect.runSync(
  Effect.cached(
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const context = yield* Effect.context<never>()

          // SAFETY: the stub covers the auth calls the routes under test make.
          return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
        })
      )
    )
  )
)

const clientOf = (person: string) =>
  new KitmanEffectClient({
    baseUrl: 'http://kitman.test',
    headers: { authorization: `Bearer ${person}` },
    fetch: Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) =>
        Effect.runPromise(started).then(api => api.handle(new Request(input, init))),
      { preconnect: () => {} }
    )
  })

const asAda = clientOf(ada)

const asBea = clientOf(bea)

const leaseOf = (claimed: ClaimedOrchestration): ProgramLease => ({
  workUnitId: claimed.id,
  leaseOwnerId: claimed.lease.leaseOwnerId,
  runnerReplicaId: claimed.lease.runnerReplicaId,
  leaseId: claimed.lease.leaseId,
  attempt: claimed.lease.attempt,
  fencingToken: claimed.lease.fencingToken,
  capacitySlot: claimed.lease.capacitySlot
})

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: 'Undo', slug: workspaceId, createdAt: now })

  for (const person of [ada, bea]) {
    yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.test` })
    yield* db
      .insert(members)
      .values({ id: `${person}-member`, organizationId: workspaceId, userId: person, role: 'owner', createdAt: now })
  }

  yield* seedTeam(db, { workspaceId, teamId, key: 'UND' })
  yield* db.insert(teamMembers).values([
    { id: `${ada}-team`, teamId, userId: ada, createdAt: now },
    { id: `${bea}-team`, teamId, userId: bea, createdAt: now }
  ])
  yield* seedTask(db, { id: taskId, workspaceId, teamId, key: 'UND', number: 1 })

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
      harnesses: ['pi'],
      configWriters: [],
      sandboxBackends: ['host'],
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
    digest: digestSha256(`${id}:${loopId}`, 'hex'),
    loopSlug: loopId,
    manifest: { id: loopId, capabilities: ['ask'], checkout: 'none', input: { type: 'object' } },
    bundle: loopId
  })
})

const claimOf = (runId: string) =>
  Effect.gen(function* () {
    let claimed: ClaimedOrchestration | undefined

    for (let slot = 0; slot < 8 && claimed?.runId !== runId; slot += 1)
      claimed = yield* inApp(
        ProgramRunStore.use(store =>
          store.claimOrchestration({
            workspaceId,
            teamIds: [teamId],
            runnerId,
            runnerReplicaId: `${runnerId}-replica`,
            capacitySlot: `slot-${createId()}`,
            idempotencyKey: createId()
          })
        )
      )

    return claimed?.runId === runId ? claimed : yield* Effect.die('the Run was not claimed')
  })

const openDecision = (options: { readonly decision?: DecisionDeclaration; readonly step?: string } = {}) =>
  Effect.gen(function* () {
    const admitted = yield* inApp(
      ProgramRunStore.use(store =>
        store.admit({
          workspaceId,
          teamId,
          loop: loopId,
          input: {},
          actor: { actorType: 'human', actorId: ada },
          requestedByUserId: ada
        })
      )
    )

    const runId = admitted.id
    const lease = leaseOf(yield* claimOf(runId))
    const step = options.step ?? `choice-${createId().slice(0, 8)}`

    const decision: DecisionDeclaration = options.decision ?? {
      options: [
        { id: 'ship', label: 'Ship it', consequence: 'Ships the change.' },
        { id: 'hold', label: 'Hold it', consequence: 'Waits for review.' }
      ],
      recommendation: { option: 'ship', why: 'All checks passed.' },
      unanswered: { waits: true }
    }

    const opened = yield* inApp(
      ProgramRunStore.use(store =>
        store.openQuestion(lease, step, {
          prompt: 'Which way?',
          decision
        })
      )
    )

    return { runId, lease, questionId: opened.questionId }
  })

const settledEventsOf = (questionId: string) =>
  inDb(db =>
    db
      .select({ data: events.payloadJson })
      .from(events)
      .where(
        and(eq(events.eventType, questionSettledEvent), sql`${events.payloadJson} ->> 'questionId' = ${questionId}`)
      )
  ).pipe(Effect.map(rows => rows.map(row => row.data)))

const appErrorCode = (effect: Effect.Effect<unknown, Error, Services>) =>
  inApp(
    effect.pipe(
      Effect.as(undefined),
      Effect.catchIf(
        error => error instanceof ApplicationError,
        error => Effect.succeed(error.code)
      )
    )
  )

const clientErrorCode = (error: { readonly body?: unknown; readonly code?: string }) => {
  if (error.code !== undefined) return error.code

  if (RuntimeType.isObject(error.body) && error.body !== null && 'error' in error.body) {
    const inner = error.body.error

    if (RuntimeType.isObject(inner) && inner !== null && 'code' in inner && RuntimeType.isString(inner.code))
      return inner.code
  }

  return undefined
}

contract('question undo window (real postgres)', () => {
  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  it.effect('reads default undoWindow (5s) and updates it via preferences API/SDK', () =>
    Effect.gen(function* () {
      const initial = yield* asAda.getMyPreferences()
      expect(initial).toEqual({ undoWindow: 5 })

      const updated = yield* asAda.updateMyPreferences({ undoWindow: 15 })
      expect(updated).toEqual({ undoWindow: 15 })

      const reread = yield* asAda.getMyPreferences()
      expect(reread).toEqual({ undoWindow: 15 })

      // Bea's preference stays at default independently.
      const beaPrefs = yield* asBea.getMyPreferences()
      expect(beaPrefs).toEqual({ undoWindow: 5 })

      yield* asAda.updateMyPreferences({ undoWindow: 5 })
    })
  )

  it.effect(
    'AC 1: holds an undoable answer open until settlesAt, then settles with the same Event as an immediate answer',
    () =>
      Effect.gen(function* () {
        yield* asAda.updateMyPreferences({ undoWindow: 30 })

        const immediate = yield* openDecision()

        const immediateAnswered = yield* inApp(
          ProgramRunStore.use(store =>
            store.answerQuestion({
              questionId: immediate.questionId,
              answeredByUserId: ada,
              value: 'ship',
              idempotencyKey: `imm-${createId()}`
            })
          )
        )

        expect(immediateAnswered.status).toBe('answered')

        const [immediateEvent] = yield* settledEventsOf(immediate.questionId)
        expect(immediateEvent).toBeDefined()

        const undoable = yield* openDecision()

        const pending = yield* inApp(
          ProgramRunStore.use(store =>
            store.answerQuestion({
              questionId: undoable.questionId,
              answeredByUserId: ada,
              value: 'ship',
              idempotencyKey: `pend-${createId()}`,
              undoable: true
            })
          )
        )

        expect(pending.status).toBe('open')
        expect(pending.answer).toBeUndefined()
        expect(pending.pendingAnswer).toBeDefined()
        expect(pending.pendingAnswer?.value).toBe('ship')
        expect(pending.pendingAnswer?.answeredByUserId).toBe(ada)

        // Ada sees pendingAnswer; Bea sees it as plain open with no pendingAnswer.
        const adaRun = yield* asAda.showRun(undoable.runId)
        const adaView = adaRun.questions.find(q => q.id === undoable.questionId)
        expect(adaView?.status).toBe('open')
        expect(adaView?.pendingAnswer?.value).toBe('ship')

        const beaRun = yield* asBea.showRun(undoable.runId)
        const beaView = beaRun.questions.find(q => q.id === undoable.questionId)
        expect(beaView?.status).toBe('open')
        expect(beaView?.pendingAnswer).toBeUndefined()

        // Before settlesAt, durable clock leaves it open with no settled event.
        const settlesAt = toDate(Date.parse(pending.pendingAnswer?.settlesAt ?? ''))
        yield* inApp(ProgramRunStore.use(store => store.answerDueDefaults(toDate(settlesAt.getTime() - 1_000))))
        expect(yield* settledEventsOf(undoable.questionId)).toHaveLength(0)

        // At settlesAt, durable clock settles it with the same Event payload as an immediate answer.
        yield* inApp(ProgramRunStore.use(store => store.answerDueDefaults(settlesAt)))

        const [pendingEvent] = yield* settledEventsOf(undoable.questionId)
        expect(pendingEvent).toBeDefined()
        expect(pendingEvent).toMatchObject({
          status: 'answered',
          answer: 'ship',
          by: 'person'
        })
        expect(immediateEvent).toMatchObject({
          status: 'answered',
          answer: 'ship',
          by: 'person'
        })

        const [settledRow] = yield* inDb(db => db.select().from(questions).where(eq(questions.id, undoable.questionId)))
        expect(settledRow?.status).toBe('answered')
        expect(settledRow?.pendingAnswerJson).toBeNull()
        expect(settledRow?.pendingAnswerSettlesAt).toBeNull()
        expect(settledRow?.answerJson?.value).toBe('ship')
        expect(settledRow?.answerJson?.answeredByUserId).toBe(ada)

        yield* asAda.updateMyPreferences({ undoWindow: 5 })
      })
  )

  it.effect(
    'AC 2: undoAnswer before settlesAt leaves Question open with no answer; after settlesAt refuses with AnswerSettled',
    () =>
      Effect.gen(function* () {
        yield* asAda.updateMyPreferences({ undoWindow: 30 })

        const first = yield* openDecision()

        const pending = yield* inApp(
          ProgramRunStore.use(store =>
            store.answerQuestion({
              questionId: first.questionId,
              answeredByUserId: ada,
              value: 'hold',
              idempotencyKey: `undo-ok-${createId()}`,
              undoable: true
            })
          )
        )

        expect(pending.pendingAnswer?.value).toBe('hold')

        // Bea cannot undo Ada's pending answer.
        const wrongUser = yield* asBea.undoAnswer(first.questionId).pipe(Effect.flip)
        expect(clientErrorCode(wrongUser)).toBe('not_pending_answer_owner')

        // Ada undoes before settlesAt -> open with no answer and no pending answer.
        const undone = yield* asAda.undoAnswer(first.questionId)
        expect(undone.status).toBe('open')
        expect(undone.pendingAnswer).toBeUndefined()
        expect(undone.answer).toBeUndefined()
        expect(yield* settledEventsOf(first.questionId)).toHaveLength(0)

        // Second question: move settlesAt into the past -> undo is refused with AnswerSettled even before clock runs.
        const second = yield* openDecision()
        yield* inApp(
          ProgramRunStore.use(store =>
            store.answerQuestion({
              questionId: second.questionId,
              answeredByUserId: ada,
              value: 'ship',
              idempotencyKey: `undo-late-${createId()}`,
              undoable: true
            })
          )
        )
        yield* inDb(db =>
          db
            .update(questions)
            .set({ pendingAnswerSettlesAt: toDate(wallClockMillis() - 1_000) })
            .where(eq(questions.id, second.questionId))
        )

        const lateUndo = yield* asAda.undoAnswer(second.questionId).pipe(Effect.flip)
        expect(clientErrorCode(lateUndo)).toBe('AnswerSettled')

        yield* asAda.updateMyPreferences({ undoWindow: 5 })
      })
  )

  it.effect(
    'AC 3: undoWindow of 0 settles at once; a second answer while one is pending is refused; runs.answer is never pending',
    () =>
      Effect.gen(function* () {
        // undoWindow = 0 settles immediately even with undoable: true.
        yield* asAda.updateMyPreferences({ undoWindow: 0 })

        const zero = yield* openDecision()

        const settled = yield* inApp(
          ProgramRunStore.use(store =>
            store.answerQuestion({
              questionId: zero.questionId,
              answeredByUserId: ada,
              value: 'ship',
              idempotencyKey: `zero-${createId()}`,
              undoable: true
            })
          )
        )

        expect(settled.status).toBe('answered')
        expect(settled.pendingAnswer).toBeUndefined()
        expect(settled.answer?.value).toBe('ship')

        // While pending, a second answer from anyone is refused.
        yield* asAda.updateMyPreferences({ undoWindow: 30 })

        const contested = yield* openDecision()
        yield* inApp(
          ProgramRunStore.use(store =>
            store.answerQuestion({
              questionId: contested.questionId,
              answeredByUserId: ada,
              value: 'ship',
              idempotencyKey: `first-${createId()}`,
              undoable: true
            })
          )
        )

        const secondFromBea = yield* appErrorCode(
          ProgramRunStore.use(store =>
            store.answerQuestion({
              questionId: contested.questionId,
              answeredByUserId: bea,
              value: 'hold',
              idempotencyKey: `second-bea-${createId()}`,
              undoable: true
            })
          )
        )

        expect(secondFromBea).toBe('question_answer_pending')

        const secondImmediateFromAda = yield* appErrorCode(
          ProgramRunStore.use(store =>
            store.answerQuestion({
              questionId: contested.questionId,
              answeredByUserId: ada,
              value: 'hold',
              idempotencyKey: `second-ada-${createId()}`
            })
          )
        )

        expect(secondImmediateFromAda).toBe('question_answer_pending')

        // runs.answer outside the Inbox is never pending even with undoWindow = 30.
        const viaRunsAnswer = yield* openDecision()

        const direct = yield* asAda.answerRun(viaRunsAnswer.runId, {
          question: viaRunsAnswer.questionId,
          value: 'ship',
          idempotencyKey: `runs-answer-${createId()}`
        })

        expect(direct.status).toBe('answered')
        expect(direct.pendingAnswer).toBeUndefined()

        yield* asAda.updateMyPreferences({ undoWindow: 5 })
      })
  )

  it.effect(
    'AC 4: closing a Question as no_longer_needed while an answer is pending drops the answer and records no settlement',
    () =>
      Effect.gen(function* () {
        yield* asAda.updateMyPreferences({ undoWindow: 30 })

        const opened = yield* openDecision()

        const pending = yield* inApp(
          ProgramRunStore.use(store =>
            store.answerQuestion({
              questionId: opened.questionId,
              answeredByUserId: ada,
              value: 'ship',
              idempotencyKey: `drop-${createId()}`,
              undoable: true
            })
          )
        )

        expect(pending.pendingAnswer?.value).toBe('ship')

        const withdrawn = yield* inApp(
          ProgramRunStore.use(store => store.withdrawQuestion(opened.lease, { questionId: opened.questionId }))
        )

        expect(withdrawn.withdrawn).toBe(true)

        const [row] = yield* inDb(db => db.select().from(questions).where(eq(questions.id, opened.questionId)))
        expect(row?.status).toBe('no_longer_needed')
        expect(row?.closedBecause).toBe('withdrawn')
        expect(row?.pendingAnswerJson).toBeNull()
        expect(row?.pendingAnswerSettlesAt).toBeNull()
        expect(row?.answerJson).toBeNull()

        // Even after original settlesAt passes, the clock records no answer settlement.
        const settlesAt = toDate(Date.parse(pending.pendingAnswer?.settlesAt ?? ''))
        yield* inApp(ProgramRunStore.use(store => store.answerDueDefaults(settlesAt)))

        const settled = yield* settledEventsOf(opened.questionId)
        expect(settled).toHaveLength(1)
        expect(settled[0]).toMatchObject({ status: 'no_longer_needed', closedBecause: 'withdrawn' })

        yield* asAda.updateMyPreferences({ undoWindow: 5 })
      })
  )

  it.effect('AC 5: an applies rule due during a pending answer waits for it, and applies at once when undone', () =>
    Effect.gen(function* () {
      yield* asAda.updateMyPreferences({ undoWindow: 30 })
      const soonIso = toIso(wallClockMillis() + 60_000)

      const ruleDecision: DecisionDeclaration = {
        options: [
          { id: 'ship', label: 'Ship it', consequence: 'Ships the change.' },
          { id: 'hold', label: 'Hold it', consequence: 'Waits for review.' }
        ],
        recommendation: { option: 'ship', why: 'All checks passed.' },
        unanswered: { applies: 'hold', on: soonIso }
      }

      // Case A: rule due while pending -> rule waits, pending answer settles the Question.
      const wins = yield* openDecision({ decision: ruleDecision })

      const pendingWins = yield* inApp(
        ProgramRunStore.use(store =>
          store.answerQuestion({
            questionId: wins.questionId,
            answeredByUserId: ada,
            value: 'ship',
            idempotencyKey: `wins-${createId()}`,
            undoable: true
          })
        )
      )

      const winsSettlesAt = toDate(Date.parse(pendingWins.pendingAnswer?.settlesAt ?? ''))
      // Move unansweredAt BEFORE settlesAt so the rule falls due while pending.
      const dueWhilePending = toDate(winsSettlesAt.getTime() - 10_000)
      yield* inDb(db =>
        db.update(questions).set({ unansweredAt: dueWhilePending }).where(eq(questions.id, wins.questionId))
      )

      // Sweep at dueWhilePending: rule MUST wait for the pending answer.
      yield* inApp(ProgramRunStore.use(store => store.answerDueDefaults(dueWhilePending)))

      const [stillPending] = yield* inDb(db => db.select().from(questions).where(eq(questions.id, wins.questionId)))
      expect(stillPending?.status).toBe('open')
      expect(stillPending?.pendingAnswerJson?.value).toBe('ship')

      // Sweep at settlesAt: pending answer settles it, NOT the unanswered rule.
      yield* inApp(ProgramRunStore.use(store => store.answerDueDefaults(winsSettlesAt)))

      const [settledByPerson] = yield* inDb(db => db.select().from(questions).where(eq(questions.id, wins.questionId)))
      expect(settledByPerson?.status).toBe('answered')
      expect(settledByPerson?.answerJson?.value).toBe('ship')
      expect(settledByPerson?.answerJson?.settledBy).toBeUndefined()
      expect(settledByPerson?.answerJson?.answeredByUserId).toBe(ada)

      // Case B: rule already due while pending -> undoing applies the rule AT ONCE in the undo call.
      const undoneApplies = yield* openDecision({ decision: ruleDecision })
      yield* inApp(
        ProgramRunStore.use(store =>
          store.answerQuestion({
            questionId: undoneApplies.questionId,
            answeredByUserId: ada,
            value: 'ship',
            idempotencyKey: `undone-applies-${createId()}`,
            undoable: true
          })
        )
      )
      yield* inDb(db =>
        db
          .update(questions)
          .set({ unansweredAt: toDate(wallClockMillis() - 1_000) })
          .where(eq(questions.id, undoneApplies.questionId))
      )

      const afterUndo = yield* asAda.undoAnswer(undoneApplies.questionId)
      expect(afterUndo.status).toBe('answered')
      expect(afterUndo.pendingAnswer).toBeUndefined()
      expect(afterUndo.answer?.value).toBe('hold')
      expect(afterUndo.answer?.settledBy).toBe('unanswered')

      yield* asAda.updateMyPreferences({ undoWindow: 5 })
    })
  )
})
