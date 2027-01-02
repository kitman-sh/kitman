import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  KitmanDb,
  noReplyWords,
  ProgramRunStore,
  type ClaimedAgentStep,
  type ClaimedOrchestration,
  type ProgramLease
} from '@kitman/application'
import { deployedLoop } from '@kitman/application/deployed-loop'
import {
  createId,
  LiveEventTypes,
  mintStepCredential,
  type AskerReplyCreate,
  type DecisionRef,
  type LiveEvent,
  type LiveScope,
  type StepDecisionAsk
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  organizations,
  questionMessages,
  questions,
  runnerReplicas,
  runners,
  stepAttempts,
  users,
  workUnits
} from '@kitman/db'
import { scratchDatabaseUrl } from '@kitman/db/migration-test-support'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTeam } from '@kitman/db/test-tasks'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { asc, eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import { LiveEventService } from './services/live-event.service'
import { stepCredentialSecret } from './services/runner.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `reply-turns-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const ada = `${id}-ada`

const teamId = `${id}-team`

const runnerId = `${id}-runner`

const replicaId = `${runnerId}-replica`

const loopId = 'reply-turn-loop'

const runtime = ManagedRuntime.make(
  Layer.unwrap(
    Effect.map(scratchDatabaseUrl('question-reply-turns'), url =>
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

const asAda = new KitmanEffectClient({
  baseUrl: 'http://kitman.test',
  headers: { authorization: `Bearer ${ada}` },
  fetch: Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) =>
      Effect.runPromise(started).then(api => api.handle(new Request(input, init))),
    { preconnect: () => {} }
  )
})

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: 'Reply Turns', slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: ada, name: ada, email: `${ada}@example.test` })
  yield* db.insert(members).values({
    id: `${ada}-member`,
    organizationId: workspaceId,
    userId: ada,
    role: 'owner',
    createdAt: now
  })
  yield* seedTeam(db, { workspaceId, teamId, key: 'RPL' })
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
      harnesses: ['claude', 'opencode', 'unkept'],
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
    id: replicaId,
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
    manifest: { id: loopId, capabilities: ['agent_work', 'ask'], checkout: 'none', input: { type: 'object' } },
    bundle: loopId
  })
})

const orchLeaseOf = (claimed: ClaimedOrchestration): ProgramLease => ({
  workUnitId: claimed.id,
  leaseOwnerId: claimed.lease.leaseOwnerId,
  runnerReplicaId: claimed.lease.runnerReplicaId,
  leaseId: claimed.lease.leaseId,
  attempt: claimed.lease.attempt,
  fencingToken: claimed.lease.fencingToken,
  capacitySlot: claimed.lease.capacitySlot
})

const stepLeaseOf = (claimed: ClaimedAgentStep): ProgramLease => ({
  workUnitId: claimed.attempt.id,
  leaseOwnerId: claimed.unit.leaseOwnerId ?? '',
  runnerReplicaId: claimed.unit.leaseRunnerReplicaId ?? '',
  leaseId: claimed.unit.leaseId ?? '',
  attempt: claimed.attempt.attempt,
  fencingToken: claimed.unit.fencingToken ?? '',
  capacitySlot: claimed.unit.capacitySlot ?? ''
})

const claimStep = (harnesses: readonly string[] = ['claude', 'opencode']) =>
  inApp(
    ProgramRunStore.use(store =>
      store.claimAgentStep({
        workspaceId,
        teamIds: [teamId],
        runnerId,
        runnerReplicaId: replicaId,
        pool: 'io',
        capacitySlot: `slot-${createId()}`,
        idempotencyKey: createId(),
        harnesses,
        sandboxBackends: ['host'],
        readsProfiles: true
      })
    )
  )

/** Admits a Run, starts an agent Step on `harness`, and claims it. */
const startedStep = (harness: 'claude' | 'opencode' | 'unkept') =>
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

    const orch = yield* inApp(
      ProgramRunStore.use(store =>
        store.claimOrchestration({
          workspaceId,
          teamIds: [teamId],
          runnerId,
          runnerReplicaId: replicaId,
          capacitySlot: `orch-${createId()}`,
          idempotencyKey: createId()
        })
      )
    )

    if (orch === undefined || orch.runId !== admitted.id) return yield* Effect.die('expected orchestration claim')

    const { stepAttemptId } = yield* inApp(
      ProgramRunStore.use(store =>
        store.startAgentStep(orchLeaseOf(orch), {
          step: 'implement',
          deferredName: `step/${createId()}`,
          role: 'engineer',
          agentId: `agent-${harness}`,
          prompt: 'Do the work.',
          outputSchema: { type: 'object' }
        })
      )
    )

    // Pin the harness choice directly before claiming so tests control claude vs opencode deterministically.
    yield* inDb(db =>
      db
        .update(stepAttempts)
        .set({
          launchJson: {
            role: 'engineer',
            agentId: `agent-${harness}`,
            harness,
            prompt: 'Do the work.',
            outputSchema: { type: 'object' }
          }
        })
        .where(eq(stepAttempts.id, stepAttemptId))
    )

    const claimed = yield* claimStep([harness])

    if (claimed === undefined || claimed.attempt.id !== stepAttemptId) return yield* Effect.die('expected step claim')

    return { runId: admitted.id, stepAttemptId, claimed }
  })

const stepApi = (claimed: ClaimedAgentStep) =>
  Effect.gen(function* () {
    const secret = yield* inApp(stepCredentialSecret)
    const leaseId = claimed.unit.leaseId ?? ''

    const credential = mintStepCredential(secret, {
      stepAttemptId: claimed.attempt.id,
      leaseId,
      fencingToken: claimed.unit.fencingToken ?? ''
    })

    const post = (path: string, body: JsonValue) =>
      Effect.gen(function* () {
        const api = yield* started

        const response = yield* Effect.promise(() =>
          api.handle(
            new Request(`http://kitman.test/v1/step-attempts/${claimed.attempt.id}${path}`, {
              method: 'POST',
              headers: { 'x-kitman-step-credential': credential, 'content-type': 'application/json' },
              body: encodeJsonStringSync(body)
            })
          )
        )

        return {
          status: response.status,
          // SAFETY: API responses are JSON payloads.
          body: (yield* Effect.promise(() => response.json())) as JsonValue
        }
      })

    return {
      ask: (ask: StepDecisionAsk) => post('/questions', ask),
      withdraw: (questionId: string) => post(`/questions/${questionId}/withdraw`, {}),
      reply: (
        questionId: string,
        reply: Omit<AskerReplyCreate, 'idempotencyKey'> & { readonly idempotencyKey?: string }
      ) => post(`/questions/${questionId}/replies`, { idempotencyKey: createId(), ...reply })
    }
  })

const decisionAsk: StepDecisionAsk = {
  question: 'Which layout ships?',
  options: [
    { id: 'new', label: 'New layout', consequence: 'Ships the mobile-first layout.' },
    { id: 'old', label: 'Old layout', consequence: 'Keeps the current layout.' }
  ],
  recommendation: { option: 'new', why: 'Fits phones without horizontal scrolling.' }
}

const say = (words: string) => ({ words, idempotencyKey: createId() })

const person = (userId: string) => ({ actorType: 'human' as const, actorId: userId, userId, workspaceRole: 'owner' })

const subscribe = (decision: DecisionRef) =>
  Effect.gen(function* () {
    const events: LiveEvent[] = []
    const scope: LiveScope = { kind: 'decision', workspaceId, decision }

    yield* inApp(
      LiveEventService.use(
        live => live.subscribe?.(person(ada), { scope }, { deliver: event => void events.push(event) }) ?? Effect.void
      )
    )

    return { events, unsubscribe: () => Promise.resolve() }
  })

const until = (done: () => boolean) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 50 && !done(); attempt += 1) yield* Effect.sleep('20 millis')
  })

const readMessages = (questionId: string) =>
  inDb(db =>
    db
      .select()
      .from(questionMessages)
      .where(eq(questionMessages.questionId, questionId))
      .orderBy(asc(questionMessages.sequence))
  )

const readQuestion = (questionId: string) =>
  inDb(db => Effect.map(db.select().from(questions).where(eq(questions.id, questionId)).limit(1), ([row]) => row))

const readWorkUnit = (workUnitId: string) =>
  inDb(db => Effect.map(db.select().from(workUnits).where(eq(workUnits.id, workUnitId)).limit(1), ([row]) => row))

const writingStates = (events: readonly LiveEvent[]) =>
  events.flatMap(event =>
    event.type === LiveEventTypes.DecisionAskerWriting &&
    RuntimeType.isJsonObject(event.data) &&
    RuntimeType.isString(event.data.state)
      ? [event.data.state]
      : []
  )

const responseId = (body: JsonValue) => (RuntimeType.isJsonObject(body) && RuntimeType.isString(body.id) ? body.id : '')

const draftedOptionIdOf = (body: JsonValue) =>
  RuntimeType.isJsonObject(body) && RuntimeType.isString(body.draftedOptionId) ? body.draftedOptionId : undefined

contract('agent mid-Step reply turns', () => {
  beforeAll(() => Effect.runPromise(inApp(seed)))
  afterAll(() => runtime.dispose())

  it.live(
    'AC 1 & AC 2: parks on ask, delivers a reply in one resumed turn without incrementing attempt, records reply_to_question, emits asker_writing started/ended, and parks again holding no slot',
    () =>
      Effect.gen(function* () {
        const { runId, stepAttemptId, claimed } = yield* startedStep('claude')
        const api = yield* stepApi(claimed)
        const asked = yield* api.ask(decisionAsk)
        const questionId = responseId(asked.body)

        expect(asked.status).toBe(200)

        const { events, unsubscribe } = yield* subscribe({ ref: 'question', id: questionId })

        try {
          // Park the Step — holding no slot.
          yield* inApp(ProgramRunStore.use(store => store.releaseAgentStep(stepLeaseOf(claimed))))
          expect((yield* readWorkUnit(stepAttemptId))?.leaseId).toBeNull()
          expect(yield* claimStep(['claude'])).toBeUndefined()

          // Person replies -> question.replied recorded and Step becomes claimable for a reply turn.
          const personReply = yield* asAda.replyToQuestion(runId, questionId, say('What about tablets?'))

          const eventsRead = yield* inDb(db =>
            db.select({ id: questions.id }).from(questions).where(eq(questions.id, questionId))
          )

          expect(eventsRead).toHaveLength(1)
          expect(personReply.author).toEqual({ kind: 'person', userId: ada })

          // Claim resumes the SAME stepAttemptId and attempt number for one reply turn.
          const replyTurn = yield* claimStep(['claude'])

          expect(replyTurn).toBeDefined()

          if (replyTurn === undefined) return
          expect(replyTurn.attempt.id).toBe(stepAttemptId)
          expect(replyTurn.attempt.attempt).toBe(claimed.attempt.attempt)
          expect(replyTurn.questionReply).toEqual({
            questionId,
            messageId: personReply.id,
            prompt: decisionAsk.question,
            words: 'What about tablets?',
            acceptsDrafts: true
          })
          expect(replyTurn.steering).toEqual([])
          expect(replyTurn.lastQuestion).toBeUndefined()

          yield* until(() => writingStates(events).includes('started'))
          expect((yield* readQuestion(questionId))?.askerWriting).toBe(true)

          // Agent answers via reply_to_question endpoint.
          const turnApi = yield* stepApi(replyTurn)
          const answered = yield* turnApi.reply(questionId, { words: 'Tablets use the two-column layout.' })

          expect(answered.status).toBe(200)

          // Heartbeat reports replyTurnDone: true so the executor ends the turn immediately.
          const beat = yield* inApp(ProgramRunStore.use(store => store.heartbeatAgentStep(stepLeaseOf(replyTurn))))

          expect(beat).toMatchObject({ settled: false, questionOpen: true, replyTurnDone: true })

          // Release parks the Step again holding no slot and emits asker_writing ended.
          yield* inApp(ProgramRunStore.use(store => store.releaseAgentStep(stepLeaseOf(replyTurn))))

          yield* until(() => writingStates(events).length >= 2)
          expect(writingStates(events)).toEqual(['started', 'ended'])
          expect((yield* readQuestion(questionId))?.askerWriting).toBe(false)
          expect((yield* readQuestion(questionId))?.status).toBe('open')
          expect((yield* readWorkUnit(stepAttemptId))?.leaseId).toBeNull()
          expect(yield* claimStep(['claude'])).toBeUndefined()

          const messages = yield* readMessages(questionId)

          expect(messages.map(m => [m.userId !== null, m.words])).toEqual([
            [true, 'What about tablets?'],
            [false, 'Tablets use the two-column layout.']
          ])
        } finally {
          yield* Effect.promise(() => Promise.resolve(unsubscribe()))
        }
      })
  )

  it.live(
    'AC 3: reply_to_question with a draft adds a drafted option, and answering it resumes the Step with the drafted answer',
    () =>
      Effect.gen(function* () {
        const { runId, stepAttemptId, claimed } = yield* startedStep('claude')
        const api = yield* stepApi(claimed)
        const asked = yield* api.ask(decisionAsk)
        const questionId = responseId(asked.body)

        yield* inApp(ProgramRunStore.use(store => store.releaseAgentStep(stepLeaseOf(claimed))))
        yield* asAda.replyToQuestion(runId, questionId, say('Can we put the new layout behind a flag?'))

        const replyTurn = yield* claimStep(['claude'])

        if (replyTurn === undefined) return yield* Effect.die('expected reply turn')

        const turnApi = yield* stepApi(replyTurn)

        const draft = {
          label: 'Ship behind flag',
          consequence: 'Ships dark behind the layout flag for a week.'
        }

        const replied = yield* turnApi.reply(questionId, { words: 'Good idea, drafted that option.', draft })

        expect(replied.status).toBe(200)
        expect(draftedOptionIdOf(replied.body)).toBe('draft-1')

        yield* inApp(ProgramRunStore.use(store => store.releaseAgentStep(stepLeaseOf(replyTurn))))
        expect((yield* readWorkUnit(stepAttemptId))?.leaseId).toBeNull()

        // Answer the Question with the drafted option id.
        const settled = yield* inApp(
          ProgramRunStore.use(store =>
            store.answerQuestion({ questionId, value: 'draft-1', answeredByUserId: ada, idempotencyKey: createId() })
          )
        )

        expect(settled.status).toBe('answered')
        expect(settled.answer?.drafted).toEqual({
          optionId: 'draft-1',
          label: draft.label,
          consequence: draft.consequence
        })

        // Claiming resumes the Step normally (not as a reply turn) with the drafted answer in lastQuestion.
        const resumed = yield* claimStep(['claude'])

        if (resumed === undefined) return yield* Effect.die('expected resumed Step')
        expect(resumed.attempt.id).toBe(stepAttemptId)
        expect(resumed.questionReply).toBeUndefined()
        expect(resumed.lastQuestion?.answer).toBe(`${draft.label}: ${draft.consequence}`)
      })
  )

  it.live('AC 4: two replies arriving during one turn queue and produce two turns in order', () =>
    Effect.gen(function* () {
      const { runId, stepAttemptId, claimed } = yield* startedStep('claude')
      const api = yield* stepApi(claimed)
      const asked = yield* api.ask(decisionAsk)
      const questionId = responseId(asked.body)

      yield* inApp(ProgramRunStore.use(store => store.releaseAgentStep(stepLeaseOf(claimed))))

      // First reply starts Turn 1.
      yield* asAda.replyToQuestion(runId, questionId, say('First reply'))
      const turn1 = yield* claimStep(['claude'])

      if (turn1 === undefined) return yield* Effect.die('expected turn 1')
      expect(turn1.questionReply?.words).toBe('First reply')

      // Two more replies arrive DURING Turn 1.
      yield* asAda.replyToQuestion(runId, questionId, say('Second reply'))
      yield* asAda.replyToQuestion(runId, questionId, say('Third reply'))

      // Answer and release Turn 1.
      yield* (yield* stepApi(turn1)).reply(questionId, { words: 'Answer 1' })
      yield* inApp(ProgramRunStore.use(store => store.releaseAgentStep(stepLeaseOf(turn1))))

      // Turn 2 delivers Second reply.
      const turn2 = yield* claimStep(['claude'])

      if (turn2 === undefined) return yield* Effect.die('expected turn 2')
      expect(turn2.attempt.id).toBe(stepAttemptId)
      expect(turn2.attempt.attempt).toBe(claimed.attempt.attempt)
      expect(turn2.questionReply?.words).toBe('Second reply')
      yield* (yield* stepApi(turn2)).reply(questionId, { words: 'Answer 2' })
      yield* inApp(ProgramRunStore.use(store => store.releaseAgentStep(stepLeaseOf(turn2))))

      // Turn 3 delivers Third reply.
      const turn3 = yield* claimStep(['claude'])

      if (turn3 === undefined) return yield* Effect.die('expected turn 3')
      expect(turn3.attempt.id).toBe(stepAttemptId)
      expect(turn3.attempt.attempt).toBe(claimed.attempt.attempt)
      expect(turn3.questionReply?.words).toBe('Third reply')
      yield* (yield* stepApi(turn3)).reply(questionId, { words: 'Answer 3' })
      yield* inApp(ProgramRunStore.use(store => store.releaseAgentStep(stepLeaseOf(turn3))))

      // No more turns; Step is parked holding no slot.
      expect((yield* readWorkUnit(stepAttemptId))?.leaseId).toBeNull()
      expect(yield* claimStep(['claude'])).toBeUndefined()
    })
  )

  it.live(
    'AC 5 & AC 2 (failure): turn ending without reply_to_question stores a no-reply asker message, emits asker_writing started then ended, and keeps Question open',
    () =>
      Effect.gen(function* () {
        const { runId, stepAttemptId, claimed } = yield* startedStep('claude')
        const api = yield* stepApi(claimed)
        const asked = yield* api.ask(decisionAsk)
        const questionId = responseId(asked.body)

        const { events, unsubscribe } = yield* subscribe({ ref: 'question', id: questionId })

        try {
          yield* inApp(ProgramRunStore.use(store => store.releaseAgentStep(stepLeaseOf(claimed))))
          yield* asAda.replyToQuestion(runId, questionId, say('Will this break IE11?'))

          const turn = yield* claimStep(['claude'])

          if (turn === undefined) return yield* Effect.die('expected reply turn')

          yield* until(() => writingStates(events).includes('started'))
          expect((yield* readQuestion(questionId))?.askerWriting).toBe(true)

          // Turn fails / ends without calling reply_to_question -> executor releases Step.
          yield* inApp(ProgramRunStore.use(store => store.releaseAgentStep(stepLeaseOf(turn))))

          yield* until(() => writingStates(events).length >= 2)
          expect(writingStates(events)).toEqual(['started', 'ended'])
          expect((yield* readQuestion(questionId))?.askerWriting).toBe(false)
          expect((yield* readQuestion(questionId))?.status).toBe('open')
          expect((yield* readWorkUnit(stepAttemptId))?.leaseId).toBeNull()
          expect(yield* claimStep(['claude'])).toBeUndefined()

          const messages = yield* readMessages(questionId)

          expect(messages.map(m => [m.userId !== null, m.words])).toEqual([
            [true, 'Will this break IE11?'],
            [false, noReplyWords]
          ])
        } finally {
          yield* Effect.promise(() => Promise.resolve(unsubscribe()))
        }
      })
  )

  it.live('does not queue a reply turn for a Harness whose session Kitman does not keep', () =>
    Effect.gen(function* () {
      const { runId, stepAttemptId, claimed } = yield* startedStep('unkept')
      const api = yield* stepApi(claimed)
      const asked = yield* api.ask(decisionAsk)
      const questionId = responseId(asked.body)

      yield* inApp(ProgramRunStore.use(store => store.releaseAgentStep(stepLeaseOf(claimed))))
      yield* asAda.replyToQuestion(runId, questionId, say('Hello?'))

      expect((yield* readWorkUnit(stepAttemptId))?.leaseId).toBeNull()
      expect(yield* claimStep(['unkept'])).toBeUndefined()
      expect(yield* claimStep(['claude'])).toBeUndefined()
    })
  )

  it.live('clears askerWriting and emits ended when an open Question is withdrawn mid-reply-turn', () =>
    Effect.gen(function* () {
      const { runId, claimed } = yield* startedStep('claude')
      const api = yield* stepApi(claimed)
      const asked = yield* api.ask(decisionAsk)
      const questionId = responseId(asked.body)
      const { events, unsubscribe } = yield* subscribe({ ref: 'question', id: questionId })

      try {
        yield* inApp(ProgramRunStore.use(store => store.releaseAgentStep(stepLeaseOf(claimed))))
        yield* asAda.replyToQuestion(runId, questionId, say('Actually wait'))

        const turn = yield* claimStep(['claude'])

        if (turn === undefined) return yield* Effect.die('expected reply turn')
        yield* until(() => writingStates(events).includes('started'))
        expect((yield* readQuestion(questionId))?.askerWriting).toBe(true)

        const withdrawn = yield* (yield* stepApi(turn)).withdraw(questionId)

        expect(withdrawn.status).toBe(200)
        yield* until(() => writingStates(events).length >= 2)
        expect(writingStates(events)).toEqual(['started', 'ended'])

        const row = yield* readQuestion(questionId)

        expect(row).toMatchObject({
          status: 'no_longer_needed',
          closedBecause: 'withdrawn',
          askerWriting: false,
          replyTurnLeaseId: null,
          replyTurnSequence: null,
          replyTurnReplied: false
        })
      } finally {
        yield* Effect.promise(() => Promise.resolve(unsubscribe()))
      }
    })
  )

  it.live('clears askerWriting and emits ended when closeOpenQuestionsIn runs mid-reply-turn', () =>
    Effect.gen(function* () {
      const { runId, claimed } = yield* startedStep('claude')
      const api = yield* stepApi(claimed)
      const asked = yield* api.ask(decisionAsk)
      const questionId = responseId(asked.body)
      const { events, unsubscribe } = yield* subscribe({ ref: 'question', id: questionId })

      try {
        yield* inApp(ProgramRunStore.use(store => store.releaseAgentStep(stepLeaseOf(claimed))))
        yield* asAda.replyToQuestion(runId, questionId, say('Still needed?'))

        const turn = yield* claimStep(['claude'])

        if (turn === undefined) return yield* Effect.die('expected reply turn')
        yield* until(() => writingStates(events).includes('started'))
        expect((yield* readQuestion(questionId))?.askerWriting).toBe(true)

        // Closing/stopping the Run ends its open Questions via closeOpenQuestionsIn -> closeQuestionsIn.
        yield* inApp(ProgramRunStore.use(store => store.stop(runId, 'stopped mid-reply', ada)))

        yield* until(() => writingStates(events).length >= 2)
        expect(writingStates(events)).toEqual(['started', 'ended'])

        const row = yield* readQuestion(questionId)

        expect(row).toMatchObject({
          status: 'no_longer_needed',
          closedBecause: 'run_ended',
          askerWriting: false,
          replyTurnLeaseId: null,
          replyTurnSequence: null,
          replyTurnReplied: false
        })
      } finally {
        yield* Effect.promise(() => Promise.resolve(unsubscribe()))
      }
    })
  )
})
