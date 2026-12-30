import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  ApplicationError,
  KitmanDb,
  ProgramRunStore,
  type ClaimedOrchestration,
  type ProgramLease
} from '@kitman/application'
import { deployedLoop } from '@kitman/application/deployed-loop'
import {
  createId,
  LiveEventTypes,
  mintStepCredential,
  questionRepliedEvent,
  type AskerReplyCreate,
  type DecisionDeclaration,
  type DecisionRef,
  type LiveEvent,
  type LiveScope
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  organizations,
  proposals,
  questions,
  runJournalDeferreds,
  runnerReplicas,
  runners,
  stepAttempts,
  teamMembers,
  teams,
  users,
  visions,
  workUnits
} from '@kitman/db'
import { scratchDatabaseUrl } from '@kitman/db/migration-test-support'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTeam } from '@kitman/db/test-tasks'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { and, eq } from 'drizzle-orm'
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

const id = `thread-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

/** Started every Run here, so she may answer its Questions; in the private Team. */
const ada = `${id}-ada`

/** A member who may see the Runs of visible Teams, and answer nothing of them. */
const bea = `${id}-bea`

const teamId = `${id}-team`

const privateTeamId = `${id}-private`

const runnerId = `${id}-runner`

const loopId = 'decide'

const runtime = ManagedRuntime.make(
  Layer.unwrap(
    Effect.map(scratchDatabaseUrl('question-thread'), url =>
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

/** Sign-in stubbed: the bearer token is the person's id. */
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

const asPerson = (person: string) =>
  new KitmanEffectClient({
    baseUrl: 'http://kitman.test',
    headers: { authorization: `Bearer ${person}` },
    fetch: Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) =>
        Effect.runPromise(started).then(api => api.handle(new Request(input, init))),
      { preconnect: () => {} }
    )
  })

const asAda = asPerson(ada)

const asBea = asPerson(bea)

const inDb = <A, E>(effect: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => inApp(KitmanDb.use(effect))

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: 'Threads', slug: workspaceId, createdAt: now })

  for (const person of [ada, bea]) {
    yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.test` })
    yield* db.insert(members).values({
      id: `${person}-member`,
      organizationId: workspaceId,
      userId: person,
      role: person === ada ? 'owner' : 'member',
      createdAt: now
    })
  }

  yield* seedTeam(db, { workspaceId, teamId, key: 'THR' })
  yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'PRV' })
  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
  yield* db.insert(teamMembers).values({ id: `${ada}-private`, teamId: privateTeamId, userId: ada, createdAt: now })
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

const leaseOf = (claimed: ClaimedOrchestration): ProgramLease => ({
  workUnitId: claimed.id,
  leaseOwnerId: claimed.lease.leaseOwnerId,
  runnerReplicaId: claimed.lease.runnerReplicaId,
  leaseId: claimed.lease.leaseId,
  attempt: claimed.lease.attempt,
  fencingToken: claimed.lease.fencingToken,
  capacitySlot: claimed.lease.capacitySlot
})

/** A running Run of the decide Loop that Ada started, and the lease its program asks with. */
const asking = Effect.gen(function* () {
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

  let claimed: ClaimedOrchestration | undefined

  for (let slot = 0; slot < 8 && claimed?.runId !== admitted.id; slot += 1)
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

  if (claimed?.runId !== admitted.id) return yield* Effect.die('the Run was not claimed')

  return { runId: admitted.id, lease: leaseOf(claimed) }
})

/** An agent Step of the Run holding a live lease, and what it sends with its credential. */
const agentStep = (runId: string) =>
  Effect.gen(function* () {
    const attemptId = createId()
    const lease = { leaseId: createId(), fencingToken: '1' }
    const now = toDate(wallClockMillis())

    yield* inDb(db =>
      Effect.gen(function* () {
        yield* db.insert(stepAttempts).values({
          id: attemptId,
          workspaceId,
          teamId,
          runId,
          stepKey: 'plan',
          sequence: 1,
          required: true,
          attempt: 1,
          // SAFETY: a program Step's attempt; nothing here reads its manifest.
          inputManifestJson: {} as never,
          // SAFETY: nor its execution.
          executionJson: {} as never,
          status: 'waiting',
          deferredName: `step/${attemptId}`,
          checkout: 'none',
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(workUnits).values({
          id: attemptId,
          workspaceId,
          teamId,
          runId,
          kind: 'agent_step',
          leaseOwnerId: runnerId,
          leaseExpiresAt: toDate(wallClockMillis() + 60_000),
          ...lease,
          createdAt: now,
          updatedAt: now
        })
      })
    )

    const credential = mintStepCredential(yield* inApp(stepCredentialSecret), { stepAttemptId: attemptId, ...lease })

    const post = (path: string, body: JsonValue) =>
      Effect.gen(function* () {
        const api = yield* started

        const response = yield* Effect.promise(() =>
          api.handle(
            new Request(`http://kitman.test/v1/step-attempts/${attemptId}${path}`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-kitman-step-credential': credential },
              body: encodeJsonStringSync(body)
            })
          )
        )

        const read = yield* Effect.promise(() => response.json())

        return { status: response.status, body: read }
      })

    return {
      ask: post('/questions', {
        prompt: 'Which path?',
        options: ['Narrow', 'Wide'],
        recommended: 'Narrow',
        recommendationReason: 'It is faster.'
      }).pipe(Effect.map(asked => String(asked.body.id))),
      reply: (
        questionId: string,
        reply: Omit<AskerReplyCreate, 'idempotencyKey'> & { readonly idempotencyKey?: string }
      ) => post(`/questions/${questionId}/replies`, { idempotencyKey: createId(), ...reply })
    }
  })

const merge = {
  options: [
    { id: 'merge', label: 'Merge it', consequence: 'The change lands.' },
    { id: 'hold', label: 'Hold it', consequence: 'Nothing lands until you say so.' }
  ],
  recommendation: { option: 'merge', why: 'Review approved it.' }
} satisfies DecisionDeclaration

const drafting = {
  ...merge,
  drafts: { schema: { type: 'object', properties: {}, required: [], additionalProperties: false } }
} satisfies DecisionDeclaration

const codeAsk = (lease: ProgramLease, decision: DecisionDeclaration, step: string = createId()) =>
  inApp(
    ProgramRunStore.use(store =>
      store.putQuestion(lease, { step, prompt: 'Merge the change?', deferredName: `ask/${step}`, decision })
    )
  )

const flag = {
  label: 'Ship behind a flag',
  consequence: 'It lands, and nobody sees it until the flag is on.',
  preview: { kind: 'table', columns: ['Flag'], rows: [['carts']] }
} satisfies NonNullable<AskerReplyCreate['draft']>

const say = (words: string) => ({ words, idempotencyKey: createId() })

const readQuestion = (runId: string, questionId: string) =>
  Effect.map(asAda.showRun(runId), shown => shown.questions.find(question => question.id === questionId))

const answering = (questionId: string, value: string) =>
  ProgramRunStore.use(store =>
    store.answerQuestion({ questionId, value, answeredByUserId: ada, idempotencyKey: createId() })
  )

const answer = (questionId: string, value: string) => inApp(answering(questionId, value))

const recordWriting = (decision: DecisionRef, state: 'started' | 'ended') =>
  inApp(ProgramRunStore.use(store => store.recordAskerWriting(decision, state)))

/** A Proposal of the Team waiting on a person. */
const proposalIn = (team: string, target: Pick<typeof proposals.$inferInsert, 'targetType' | 'targetId'>) =>
  Effect.gen(function* () {
    const proposalId = createId()
    const now = toDate(wallClockMillis())

    yield* inDb(db =>
      db.insert(proposals).values({
        id: proposalId,
        workspaceId,
        teamId: team,
        ...target,
        title: 'Remember',
        summary: 'Remember this.',
        riskLevel: 'low',
        approvalPolicyJson: {
          mode: 'require_workspace_owner_or_admin',
          autonomousAgentApprovalAllowed: false,
          deniedViolationCodes: []
        },
        proposedByActorType: 'agent',
        proposedByActorId: 'run:pm',
        createdAt: now,
        updatedAt: now
      })
    )

    return proposalId
  })

const person = (userId: string) => ({ actorType: 'human' as const, actorId: userId, userId, workspaceRole: 'member' })

/** What a live subscriber of `scope` receives, first to last. */
const following = (userId: string, scope: LiveScope) =>
  Effect.gen(function* () {
    const events: LiveEvent[] = []

    yield* LiveEventService.use(
      live => live.subscribe?.(person(userId), { scope }, { deliver: event => void events.push(event) }) ?? Effect.void
    )

    return events
  }).pipe(inApp)

const until = (holds: () => boolean) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 100 && !holds(); tries += 1) yield* Effect.sleep('50 millis')
  })

const writing = (events: readonly LiveEvent[]) =>
  events.flatMap(event => (event.type === LiveEventTypes.DecisionAskerWriting ? [event.data] : []))

contract("A Question's conversation, against Postgres", () => {
  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  it.live("stores a person's replies in order and tells the Run that asked, as question.replied", () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* asking
      const asked = yield* codeAsk(lease, merge)
      const first = say('Why merge it now?')

      const sent = yield* asAda.replyToQuestion(runId, asked.id, first)
      const again = yield* asAda.replyToQuestion(runId, asked.id, first)
      yield* asAda.replyToQuestion(runId, asked.id, say('And what if it fails?'))
      yield* asAda.replyToQuestion(runId, asked.id, say('Who is on call?'))

      expect(sent).toMatchObject({ author: { kind: 'person', userId: ada }, words: first.words })
      expect(again).toEqual(sent)

      const page = yield* asAda.listQuestionMessages(runId, asked.id, { limit: 2 })
      const { nextCursor } = page

      const rest = yield* asAda.listQuestionMessages(
        runId,
        asked.id,
        nextCursor === undefined ? {} : { cursor: nextCursor }
      )

      expect(page.items.map(message => message.words)).toEqual(['Why merge it now?', 'And what if it fails?'])
      expect(rest.items.map(message => message.words)).toEqual(['Who is on call?'])
      expect(rest.nextCursor).toBeUndefined()

      const read = yield* inApp(
        ProgramRunStore.use(store =>
          store.readEvents(lease, { step: 'replies', types: [questionRepliedEvent], correlate: { runId }, after: 0 })
        )
      )

      expect(read.events).toHaveLength(3)
      expect(read.events[0]).toMatchObject({
        type: 'question.replied',
        correlation: { runId },
        data: {
          questionId: asked.id,
          runId,
          name: asked.stepKey,
          messageId: sent.id,
          words: 'Why merge it now?',
          userId: ada
        }
      })
    })
  )

  it.live("wakes the asking Run's open wait for a reply", () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* asking
      const asked = yield* codeAsk(lease, merge)
      const deferredName = 'events/replies'

      const settledWait = inDb(db =>
        db
          .select({ name: runJournalDeferreds.name })
          .from(runJournalDeferreds)
          .where(and(eq(runJournalDeferreds.runId, runId), eq(runJournalDeferreds.name, deferredName)))
      )

      yield* inApp(
        ProgramRunStore.use(store =>
          store.readEvents(lease, {
            step: 'replies',
            types: [questionRepliedEvent],
            correlate: { runId },
            after: 0,
            wait: { deferredName }
          })
        )
      )
      expect(yield* settledWait).toEqual([])

      yield* asAda.replyToQuestion(runId, asked.id, say('Why now?'))

      expect(yield* settledWait).toEqual([{ name: deferredName }])
    })
  )

  it.live('refuses a reply on a closed Question, from a person or its asker', () =>
    Effect.gen(function* () {
      const { runId } = yield* asking
      const agent = yield* agentStep(runId)
      const questionId = yield* agent.ask

      yield* answer(questionId, 'Narrow')

      expect(yield* Effect.flip(asAda.replyToQuestion(runId, questionId, say('Wait, why?')))).toMatchObject({
        status: 409,
        code: 'question_not_open'
      })
      expect(yield* agent.reply(questionId, { words: 'Too late?' })).toMatchObject({
        status: 409,
        body: { error: { code: 'question_not_open' } }
      })
      expect((yield* asAda.listQuestionMessages(runId, questionId)).items).toEqual([])
    })
  )

  it.live('refuses a reply from a person who may not answer the Question, though they may read its conversation', () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* asking
      const asked = yield* codeAsk(lease, merge)
      yield* asAda.replyToQuestion(runId, asked.id, say('Why now?'))

      expect(yield* Effect.flip(asBea.replyToQuestion(runId, asked.id, say('Let me decide')))).toMatchObject({
        status: 403
      })
      expect((yield* asBea.listQuestionMessages(runId, asked.id)).items.map(message => message.words)).toEqual([
        'Why now?'
      ])
    })
  )

  it.live("adds the option an agent drafts in its reply to its Question, and settles it with that option's words", () =>
    Effect.gen(function* () {
      const { runId } = yield* asking
      const agent = yield* agentStep(runId)
      const questionId = yield* agent.ask

      yield* asAda.replyToQuestion(runId, questionId, say('Can we hide it first?'))

      const drafted = yield* agent.reply(questionId, {
        words: 'Yes, behind a flag.',
        draft: flag,
        idempotencyKey: 'one'
      })

      expect(drafted).toMatchObject({
        status: 200,
        body: { author: { kind: 'asker', runId, stepKey: 'plan' }, draftedOptionId: 'draft-1' }
      })
      expect(
        yield* agent.reply(questionId, { words: 'Yes, behind a flag.', draft: flag, idempotencyKey: 'one' })
      ).toEqual(drafted)

      expect(yield* readQuestion(runId, questionId)).toMatchObject({
        options: ['Narrow', 'Wide'],
        draftedOptions: [{ id: 'draft-1', ...flag, drafted: { fromMessageId: drafted.body.id } }]
      })
      expect((yield* asAda.listQuestionMessages(runId, questionId)).items.map(message => message.author.kind)).toEqual([
        'person',
        'asker'
      ])

      expect(yield* inApp(Effect.flip(answering(questionId, 'Flag')))).toMatchObject({
        code: 'answer_not_offered',
        message: 'Answer must be one of: Narrow, Wide, draft-1'
      })

      const settled = yield* answer(questionId, 'draft-1')

      expect(settled).toMatchObject({
        status: 'answered',
        answer: {
          value: 'draft-1',
          drafted: { optionId: 'draft-1', label: flag.label, consequence: flag.consequence },
          answeredByUserId: ada
        }
      })
    })
  )

  it.live('resolves a code ask that declares drafts with the typed drafted answer', () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* asking
      const asked = yield* codeAsk(lease, drafting, 'merge')
      const replier = yield* agentStep(runId)

      yield* replier.reply(asked.id, { words: 'Behind a flag, then.', draft: flag })

      const options = (yield* readQuestion(runId, asked.id))?.decision?.options

      expect(options?.map(option => [option.id, option.drafted === undefined])).toEqual([
        ['merge', true],
        ['hold', true],
        ['draft-1', false]
      ])

      yield* answer(asked.id, 'draft-1')

      const [journaled] = yield* inDb(db =>
        db
          .select({ exit: runJournalDeferreds.exitJson })
          .from(runJournalDeferreds)
          .where(and(eq(runJournalDeferreds.runId, runId), eq(runJournalDeferreds.name, 'ask/merge')))
      )

      expect(journaled?.exit).toMatchObject({
        value: { drafted: { optionId: 'draft-1', label: flag.label, consequence: flag.consequence } }
      })
    })
  )

  it.live('refuses a draft on a code ask without drafts, recording neither the option nor the message', () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* asking
      const asked = yield* codeAsk(lease, merge)
      const replier = yield* agentStep(runId)

      expect(yield* replier.reply(asked.id, { words: 'Behind a flag?', draft: flag })).toMatchObject({
        status: 409,
        body: { error: { code: 'drafts_not_accepted' } }
      })
      expect((yield* asAda.listQuestionMessages(runId, asked.id)).items).toEqual([])

      yield* replier.reply(asked.id, { words: 'It passed every check.' })

      expect((yield* asAda.listQuestionMessages(runId, asked.id)).items.map(message => message.words)).toEqual([
        'It passed every check.'
      ])
      expect((yield* readQuestion(runId, asked.id))?.decision?.options).toHaveLength(2)
    })
  )

  it.live("refuses a draft past the Workspace's option limit, or showing a Run File of another Run", () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* asking

      const options = Array.from({ length: 9 }, (_, index) => ({
        ...merge.options[0],
        id: `option-${index}`,
        label: 'One',
        consequence: 'It.'
      }))

      const full = yield* codeAsk(lease, {
        ...drafting,
        options,
        recommendation: { option: 'option-0', why: 'First.' }
      })

      const roomy = yield* codeAsk(lease, drafting)
      const replier = yield* agentStep(runId)

      expect(yield* replier.reply(full.id, { words: 'One more.', draft: flag })).toMatchObject({
        status: 400,
        body: { error: { code: 'decision_too_many_options' } }
      })
      expect(
        yield* replier.reply(roomy.id, {
          words: 'Like this.',
          draft: { ...flag, preview: { kind: 'image', runFileId: createId(), caption: 'Theirs.' } }
        })
      ).toMatchObject({ status: 400, body: { error: { code: 'decision_run_file_outside_run' } } })
    })
  )

  it.live("refuses an asker's idempotency key sent again with the same words and another draft", () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* asking
      const asked = yield* codeAsk(lease, drafting)
      const replier = yield* agentStep(runId)
      const plain = { words: 'It passed every check.', idempotencyKey: 'plain' }
      const withDraft = { words: 'Behind a flag, then.', draft: flag, idempotencyKey: 'drafted' }
      const conflict = { status: 409, body: { error: { code: 'idempotency_conflict' } } }

      yield* replier.reply(asked.id, plain)
      yield* replier.reply(asked.id, withDraft)

      expect(yield* replier.reply(asked.id, { ...plain, draft: flag })).toMatchObject(conflict)
      expect(
        yield* replier.reply(asked.id, { words: withDraft.words, idempotencyKey: withDraft.idempotencyKey })
      ).toMatchObject(conflict)
      expect(
        yield* replier.reply(asked.id, { ...withDraft, draft: { ...flag, consequence: 'Something else.' } })
      ).toMatchObject(conflict)
      expect((yield* readQuestion(runId, asked.id))?.decision?.options).toHaveLength(3)
    })
  )

  it.live('reads askerWriting false once the Question settled, though its asker never said it ended', () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* asking
      const asked = yield* codeAsk(lease, merge)

      yield* recordWriting({ ref: 'question', id: asked.id }, 'started')
      yield* answer(asked.id, 'merge')

      expect((yield* readQuestion(runId, asked.id))?.askerWriting).toBe(false)
    })
  )

  it.live('refuses a reply from a Step of a Run that did not ask the Question', () =>
    Effect.gen(function* () {
      const { lease } = yield* asking
      const asked = yield* codeAsk(lease, drafting)
      const stranger = yield* agentStep((yield* asking).runId)

      expect(yield* stranger.reply(asked.id, { words: 'I would hold it.' })).toMatchObject({ status: 404 })
    })
  )

  it.live("reads acceptsDrafts for an agent's Question and a code ask with drafts, and not for one without", () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* asking
      const agents = yield* (yield* agentStep(runId)).ask
      const withDrafts = yield* codeAsk(lease, drafting)
      const without = yield* codeAsk(lease, merge)

      expect((yield* readQuestion(runId, agents))?.acceptsDrafts).toBe(true)
      expect((yield* readQuestion(runId, withDrafts.id))?.acceptsDrafts).toBe(true)
      expect((yield* readQuestion(runId, without.id))?.acceptsDrafts).toBe(false)
    })
  )

  it.live("publishes an asker's writing state on the Question's live scope alone, and reads it until it ended", () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* asking
      const asked = yield* codeAsk(lease, merge)
      const decision: DecisionRef = { ref: 'question', id: asked.id }
      const mine = yield* following(ada, { kind: 'decision', workspaceId, decision })
      const wide = yield* following(ada, { kind: 'workspace', workspaceId })

      yield* recordWriting(decision, 'started')
      yield* until(() => writing(mine).length > 0)

      expect(writing(mine)).toEqual([
        { kind: 'decision_asker_writing', operation: 'changed', workspaceId, teamId, decision, state: 'started' }
      ])
      expect((yield* readQuestion(runId, asked.id))?.askerWriting).toBe(true)

      yield* recordWriting(decision, 'ended')
      const reply = yield* asAda.replyToQuestion(runId, asked.id, say('Thanks'))
      yield* until(() => mine.length > 2)

      expect(writing(mine)).toMatchObject([{ state: 'started' }, { state: 'ended' }])
      expect(mine.at(-1)).toMatchObject({
        type: LiveEventTypes.DecisionMessageCreated,
        data: { kind: 'decision_message', decision, messageId: reply.id }
      })
      expect((yield* readQuestion(runId, asked.id))?.askerWriting).toBe(false)
      expect(wide.filter(event => event.source === 'kitman.decision')).toEqual([])
    })
  )

  it.live('ignores a late recordRunAskerWriting started once the Question is already answered', () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* asking
      const asked = yield* codeAsk(lease, merge)
      const decision: DecisionRef = { ref: 'question', id: asked.id }
      const mine = yield* following(ada, { kind: 'decision', workspaceId, decision })

      yield* answer(asked.id, 'merge')
      yield* inApp(ProgramRunStore.use(store => store.recordRunAskerWriting(lease, decision, 'started')))

      const [stored] = yield* inDb(db =>
        db.select({ askerWriting: questions.askerWriting }).from(questions).where(eq(questions.id, asked.id))
      )

      expect(stored?.askerWriting).toBe(false)
      expect((yield* readQuestion(runId, asked.id))?.askerWriting).toBe(false)
      expect(writing(mine)).toEqual([])
    })
  )

  it.live("publishes a PM's writing state on its Proposal's live scope, which only those who see it may follow", () =>
    Effect.gen(function* () {
      const proposalId = yield* proposalIn(privateTeamId, { targetType: 'memory' })
      const decision: DecisionRef = { ref: 'proposal', id: proposalId }
      const scope: LiveScope = { kind: 'decision', workspaceId, decision }
      const mine = yield* following(ada, scope)

      yield* recordWriting(decision, 'started')
      yield* until(() => mine.length > 0)

      expect(mine.map(event => event.data)).toEqual([
        {
          kind: 'decision_asker_writing',
          operation: 'changed',
          workspaceId,
          teamId: privateTeamId,
          decision,
          state: 'started'
        }
      ])

      const [stored] = yield* inDb(db =>
        db.select({ askerWriting: proposals.askerWriting }).from(proposals).where(eq(proposals.id, proposalId))
      )

      expect(stored?.askerWriting).toBe(true)

      const refusal = (userId: string, refused: LiveScope) =>
        inApp(Effect.flip(LiveEventService.use(live => live.replay(person(userId), { scope: refused }))))

      expect(yield* refusal(bea, scope)).toMatchObject({ status: 404 })
      expect(yield* refusal(ada, { ...scope, decision: { ref: 'question', id: proposalId } })).toMatchObject({
        status: 404
      })

      const error = yield* inApp(
        Effect.flip(
          ProgramRunStore.use(store => store.recordAskerWriting({ ref: 'proposal', id: createId() }, 'started'))
        )
      )

      expect(error).toBeInstanceOf(ApplicationError)
    })
  )

  it.live(
    "shows a mission Proposal's writing state to whoever sees its Vision, though its Team is hidden from them",
    () =>
      Effect.gen(function* () {
        const visionId = createId()

        yield* inDb(db => db.insert(visions).values({ id: visionId, workspaceId, name: 'Carts', status: 'active' }))

        const decision: DecisionRef = {
          ref: 'proposal',
          id: yield* proposalIn(privateTeamId, { targetType: 'mission', targetId: visionId })
        }

        const scope: LiveScope = { kind: 'decision', workspaceId, decision }

        const replay = LiveEventService.use(live => live.replay(person(bea), { scope }))

        yield* recordWriting(decision, 'started')

        expect(writing(yield* inApp(replay))).toMatchObject([{ decision, state: 'started' }])

        yield* inDb(db => db.update(visions).set({ visibility: 'private' }).where(eq(visions.id, visionId)))

        expect(yield* inApp(Effect.flip(replay))).toMatchObject({ status: 404 })
      })
  )
})
