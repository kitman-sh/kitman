import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, mintStepCredential, type RunDisplayState, type RunnerExecutionBackend } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  auditEvents,
  changeRequests,
  members,
  notifications,
  organizations,
  questions,
  repoBindings,
  runnerReplicas,
  runners,
  runs,
  stepAttempts,
  teamDeliverySettings,
  teamMembers,
  users,
  workUnits
} from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTeam } from '@kitman/db/test-tasks'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, asc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import { KitStore, KitStoreLive } from './kit.store'
import { NeverBlockedHosts, NetworkHostStore, NetworkHostStoreLive } from './network-host.store'
import { ProgramRunStore, ProgramRunStoreLive, type ClaimedOrchestration, type ProgramLease } from './program-run.store'
import { occupiedIn } from './run-idle'
import { RunOperations, RunOperationsLive } from './run-operations'
import { RunService, RunServiceLive } from './run.service'
import { steersOf } from './steering'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `host-request-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const runnerId = `${id}-runner`

const loopId = `${id}-loop`

const repositoryLoopId = `${id}-repository-loop`

const repositoryId = `${id}-repository`

/** One Kitman opens no ChangeRequest on. */
const plainRepositoryId = `${id}-plain-repository`

const secret = 'host-request-step-secret'

const person = (name: string, workspaceRole: string) => {
  const userId = `${id}-${name}`

  return { actorType: 'human' as const, actorId: userId, userId, workspaceRole }
}

/** Requests every Run here, and is a member of its Team. */
const member = person('member', 'member')

/** Requests a Run without being a member of its Team. */
const outsider = person('outsider', 'member')

const admin = person('admin', 'admin')

const backends: RunnerExecutionBackend[] = ['host', 'srt', 'docker', 'vm']

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* seedTeam(db, { workspaceId, teamId, key: 'NHR' })

  for (const { userId, workspaceRole } of [member, outsider, admin]) {
    yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.com` })
    yield* db
      .insert(members)
      .values({ id: `${userId}-member`, organizationId: workspaceId, userId, role: workspaceRole, createdAt: now })
  }

  yield* db.insert(teamMembers).values({ id: `${id}-in-team`, teamId, userId: member.userId, createdAt: now })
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
      sandboxBackends: backends,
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
})

contract("An agent's request for a host, against Postgres", () => {
  const client = scratchDatabase('network-host-requests')
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))

  const runtime = ManagedRuntime.make(
    Layer.provideMerge(
      RunOperationsLive,
      Layer.mergeAll(
        ProgramRunStoreLive,
        RunServiceLive,
        KitStoreLive,
        NetworkHostStoreLive.pipe(Layer.provide(Layer.succeed(NeverBlockedHosts, { kitman: [], modelsOf: () => [] })))
      ).pipe(Layer.provideMerge(database))
    ).pipe(Layer.provideMerge(client))
  )

  type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

  const run = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

  const refusal = <A>(effect: Effect.Effect<A, Error, Services>) =>
    run(Effect.flip(effect)).pipe(
      Effect.map(error => ({
        code: error instanceof ApplicationError ? error.code : undefined,
        message: error.message
      }))
    )

  const deployed = Effect.gen(function* () {
    const bytes = crypto.getRandomValues(new Uint8Array(64))
    const digest = digestSha256(bytes, 'hex')
    const store = yield* KitStore
    yield* store.uploadBundle({ bundle: bytes, digest })
    yield* store.deploy({
      workspaceId,
      name: `@acme/${id}`,
      digest,
      declarations: {
        loops: [
          { id: loopId, checkout: 'none' as const, capabilities: ['agent_work', 'ask'] },
          { id: repositoryLoopId, checkout: 'read' as const, capabilities: ['agent_work', 'ask'] },
          { id: 'allow-host', checkout: 'write' as const, capabilities: ['agent_work', 'verify', 'change_request'] }
        ].map(loop => ({
          ...loop,
          title: loop.id,
          input: { type: 'object' },
          output: {},
          agents: { writer: 'writer' },
          when: [],
          offers: [],
          secrets: []
        })),
        agents: {}
      },
      protocolVersion: 1,
      provenance: { clean: true },
      expectedVersion: null,
      actor: admin
    })
  })

  type Launch = {
    readonly ranIn?: RunnerExecutionBackend | null
    readonly questions?: 'refuse'
    readonly steers?: 'leave'
  }

  const claimer = {
    workspaceId,
    teamIds: [teamId],
    runnerId,
    runnerReplicaId: `${runnerId}-replica`
  }

  const claimStep = (stepAttemptId: string) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore

      const claim = (pool: 'io' | 'compute') =>
        store.claimAgentStep({
          ...claimer,
          pool,
          readsProfiles: true,
          capacitySlot: `slot-${createId()}`,
          idempotencyKey: createId(),
          harnesses: ['pi'],
          defaultHarness: 'pi',
          sandboxBackends: backends
        })

      const step = (yield* claim('io')) ?? (yield* claim('compute'))

      if (step?.attempt.id !== stepAttemptId || step.unit.leaseId === null || step.unit.fencingToken === null)
        return yield* Effect.die('the agent Step was not claimed')

      return {
        steering: step.steering,
        stepLease: {
          workUnitId: step.unit.id,
          leaseOwnerId: step.unit.leaseOwnerId ?? '',
          runnerReplicaId: step.unit.leaseRunnerReplicaId ?? '',
          leaseId: step.unit.leaseId,
          attempt: 1,
          fencingToken: step.unit.fencingToken,
          capacitySlot: step.unit.capacitySlot ?? ''
        }
      }
    })

  /** A running agent Step `name` of the Run, whose Harness its Runner started in `ranIn`. */
  const agentStepOf = (
    { runId, lease }: { readonly runId: string; readonly lease: ProgramLease },
    name: string,
    { ranIn = 'vm', ...launch }: Launch = {}
  ) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore

      const { stepAttemptId } = yield* store.startAgentStep(lease, {
        step: name,
        deferredName: `agent_work/${name}`,
        role: 'writer',
        agentId: 'writer',
        prompt: 'Research',
        outputSchema: { type: 'object' },
        ...launch
      })

      const { stepLease } = yield* claimStep(stepAttemptId)

      if (ranIn !== null) yield* store.heartbeatAgentStep(stepLease, undefined, { ranIn })

      const credential = mintStepCredential(secret, {
        stepAttemptId,
        leaseId: stepLease.leaseId,
        fencingToken: stepLease.fencingToken
      })

      return {
        runId,
        lease,
        stepLease,
        stepAttemptId,
        request: (host: string, reason = 'It holds the API reference.') =>
          RunService.use(service =>
            service.requestNetworkHost === undefined
              ? Effect.die('requestNetworkHost is not available')
              : service.requestNetworkHost({ attemptId: stepAttemptId, credential, secret, host, reason })
          )
      }
    })

  /** The running agent Step `research` of a new Run. */
  const agentStep = ({
    requester = member,
    repoBindingId,
    ...launch
  }: Launch & { readonly requester?: typeof member; readonly repoBindingId?: string } = {}) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore

      const admitted = yield* store.admit({
        workspaceId,
        teamId,
        loop: repoBindingId === undefined ? loopId : repositoryLoopId,
        input: repoBindingId === undefined ? {} : { repoBindingId },
        actor: { actorType: 'human', actorId: requester.userId },
        requestedByUserId: requester.userId
      })

      let claimed: ClaimedOrchestration | undefined

      for (let slot = 0; slot < 30 && claimed?.runId !== admitted.id; slot += 1)
        claimed = yield* store.claimOrchestration({
          ...claimer,
          capacitySlot: `slot-${createId()}`,
          idempotencyKey: createId()
        })

      if (claimed?.runId !== admitted.id) return yield* Effect.die('the Run was not claimed')

      return yield* agentStepOf(
        { runId: admitted.id, lease: { workUnitId: claimed.id, ...claimed.lease } },
        'research',
        launch
      )
    })

  type Step = Effect.Success<ReturnType<typeof agentStep>>

  const questionsOf = (runId: string) =>
    KitmanDb.use(db =>
      db.select().from(questions).where(eq(questions.runId, runId)).orderBy(asc(questions.createdAt), asc(questions.id))
    )

  const onlyQuestionOf = (runId: string) =>
    Effect.flatMap(questionsOf(runId), ([question, ...others]) =>
      question === undefined || others.length > 0
        ? Effect.die(`expected one Question, found ${question === undefined ? 0 : others.length + 1}`)
        : Effect.succeed(question)
    )

  const answer = (questionId: string, value: string, by: typeof member, asAgent = false) =>
    ProgramRunStore.use(store =>
      store.answerQuestion({
        questionId,
        value,
        answeredByUserId: by.userId,
        ...(asAgent ? { byAgent: true as const } : undefined),
        idempotencyKey: createId()
      })
    )

  /** What a Run of the Team may reach; another one than any here when none is given. */
  const allowedFor = (runId = 'another-run', team: string | null = teamId) =>
    Effect.map(
      NetworkHostStore.use(store => store.allowed({ workspaceId, teamId: team, runId })),
      ({ allowed }) => allowed
    )

  const notesTo = ({ stepAttemptId }: Step) =>
    Effect.map(
      ProgramRunStore.use(store => store.pendingSteers(stepAttemptId)),
      notes => notes.map(({ text }) => text)
    )

  const settle = ({ stepAttemptId }: Step) =>
    KitmanDb.use(db =>
      Effect.gen(function* () {
        yield* db.update(stepAttempts).set({ status: 'completed' }).where(eq(stepAttempts.id, stepAttemptId))
        yield* db.update(workUnits).set({ status: 'completed' }).where(eq(workUnits.id, stepAttemptId))
      })
    )

  beforeAll(() => runtime.runPromise(Effect.andThen(seed, deployed)))

  afterAll(() => runtime.dispose())

  it.live('leaves the Step running, not parked, and asks a person', () =>
    run(
      Effect.gen(function* () {
        const step = yield* agentStep()

        expect(yield* step.request('docs.example.com')).toEqual({ result: 'requested' })

        const beat = yield* ProgramRunStore.use(store => store.heartbeatAgentStep(step.stepLease))
        expect(beat).toMatchObject({ settled: false, questionOpen: false })

        const db = yield* KitmanDb

        const [held] = yield* db
          .select({ status: stepAttempts.status, run: runs.status })
          .from(stepAttempts)
          .innerJoin(runs, eq(runs.id, stepAttempts.runId))
          .where(eq(stepAttempts.id, step.stepAttemptId))

        expect(held).toEqual({ status: 'waiting', run: 'running' })

        const question = yield* onlyQuestionOf(step.runId)
        expect(question).toMatchObject({
          stepKey: 'research',
          options: ['This Run', 'This Team', 'This Workspace', 'Refuse'],
          recommended: 'This Run',
          humanOnly: true,
          freeText: false,
          defaultValue: null,
          defaultAt: null,
          status: 'open'
        })
        expect(question.recommendationReason).not.toBeNull()

        for (const shown of ['docs.example.com', 'It holds the API reference.', 'research'])
          expect(question.prompt).toContain(shown)
      })
    )
  )

  it.live('shows the Run as working while the host is asked for, on its page and in the list of Runs', () =>
    run(
      Effect.gen(function* () {
        const step = yield* agentStep()
        yield* step.request('working.example.com', ' It holds\nthe API reference. ')
        const operations = yield* RunOperations

        const shown = yield* operations.show(step.runId)
        expect(shown.display.state).toBe('running')
        expect(shown.waiting.map(({ kind }) => kind)).not.toContain('question')
        expect(shown.questions).toMatchObject([
          { status: 'open', networkHost: { host: 'working.example.com', reason: 'It holds the API reference.' } }
        ])

        const listed = (states: readonly RunDisplayState[]) =>
          Effect.map(operations.list({ workspaceId, states, limit: 100 }), ({ items }) =>
            items.map(item => item.run.id)
          )

        expect(yield* listed(['running'])).toContain(step.runId)
        expect(yield* listed(['needs_you'])).not.toContain(step.runId)

        const db = yield* KitmanDb
        expect(
          yield* db
            .select({ payload: notifications.payloadJson })
            .from(notifications)
            .where(eq(notifications.subjectId, step.runId))
        ).toMatchObject([{ payload: { requestedHost: 'working.example.com' } }])
      })
    )
  )

  it.live('allows the host for the Run alone on "This Run" and tells the agent', () =>
    run(
      Effect.gen(function* () {
        const step = yield* agentStep()
        yield* step.request('Run.example.com')
        const { id: questionId } = yield* onlyQuestionOf(step.runId)

        expect(yield* answer(questionId, 'This Run', member)).toMatchObject({ status: 'answered' })

        expect(yield* allowedFor(step.runId)).toEqual(['run.example.com'])
        expect(yield* allowedFor()).toEqual([])
        expect(yield* notesTo(step)).toEqual([expect.stringMatching(/allowed run\.example\.com for this Run/u)])

        const db = yield* KitmanDb
        expect(yield* steersOf(db, step.runId)).toMatchObject([
          { step: 'research', sender: { actorType: 'human', actorId: member.userId } }
        ])
        expect(yield* db.select().from(auditEvents).where(eq(auditEvents.entityId, step.runId))).toMatchObject([
          { action: 'network_host.added', actorId: member.userId, metadataJson: { host: 'run.example.com' } }
        ])
        expect(yield* step.request('run.example.com')).toEqual({ result: 'already_allowed' })
      })
    )
  )

  it.live('keeps the Question open in a full-auto Team until a person answers, and refuses an agent', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        yield* db.insert(teamDeliverySettings).values({ teamId, workspaceId, delivery: 'auto' })

        yield* Effect.gen(function* () {
          const step = yield* agentStep()
          yield* step.request('auto.example.com')
          const { id: questionId } = yield* onlyQuestionOf(step.runId)

          yield* ProgramRunStore.use(store =>
            store.answerDueDefaults(toDate(wallClockMillis() + 10 * 365 * 86_400_000))
          )
          expect(yield* onlyQuestionOf(step.runId)).toMatchObject({ status: 'open' })

          expect(yield* Effect.flip(answer(questionId, 'This Run', member, true))).toMatchObject({ code: 'HumanOnly' })
          expect(yield* onlyQuestionOf(step.runId)).toMatchObject({ status: 'open' })
          expect(yield* allowedFor(step.runId)).toEqual([])

          yield* answer(questionId, 'This Run', member)
          expect(yield* allowedFor(step.runId)).toEqual(['auto.example.com'])
        }).pipe(
          Effect.ensuring(Effect.orDie(db.delete(teamDeliverySettings).where(eq(teamDeliverySettings.teamId, teamId))))
        )
      })
    )
  )

  it.live('takes "This Workspace" from an owner or admin alone, and says so', () =>
    Effect.gen(function* () {
      const step = yield* run(agentStep())
      yield* run(step.request('workspace.example.com'))
      const { id: questionId } = yield* run(onlyQuestionOf(step.runId))

      expect(yield* refusal(answer(questionId, 'This Workspace', member))).toEqual({
        code: 'forbidden',
        message: "Only a Workspace owner or admin may change the Workspace's network hosts"
      })
      expect(yield* run(onlyQuestionOf(step.runId))).toMatchObject({ status: 'open' })
      expect(yield* run(allowedFor())).toEqual([])
      expect(yield* run(notesTo(step))).toEqual([])

      yield* run(answer(questionId, 'This Workspace', admin))
      expect(yield* run(allowedFor('another-run', null))).toEqual(['workspace.example.com'])
      expect(yield* run(notesTo(step))).toEqual([expect.stringContaining('for this Workspace')])
      yield* run(
        NetworkHostStore.use(store =>
          store.remove({ workspaceId, level: 'workspace', host: 'workspace.example.com', actor: admin })
        )
      )
    })
  )

  it.live('takes "This Team" from its members, and not from who only requested the Run', () =>
    Effect.gen(function* () {
      const theirs = yield* run(agentStep({ requester: outsider }))
      yield* run(theirs.request('team.example.com'))
      const { id: refusedId } = yield* run(onlyQuestionOf(theirs.runId))

      expect(yield* refusal(answer(refusedId, 'This Team', outsider))).toEqual({
        code: 'forbidden',
        message: "Only a member of the Team, or a Workspace owner or admin, may change the Team's network hosts"
      })

      const ours = yield* run(agentStep())
      yield* run(ours.request('team.example.com'))
      yield* run(Effect.flatMap(onlyQuestionOf(ours.runId), question => answer(question.id, 'This Team', member)))

      expect(yield* run(allowedFor())).toEqual(['team.example.com'])
      expect(yield* run(allowedFor('another-run', null))).toEqual([])
      yield* run(
        NetworkHostStore.use(store => store.remove({ workspaceId, teamId, host: 'team.example.com', actor: member }))
      )
    })
  )

  it.live('takes no answer from someone who may not answer the Run', () =>
    Effect.gen(function* () {
      const step = yield* run(agentStep())
      yield* run(step.request('stranger.example.com'))
      const { id: questionId } = yield* run(onlyQuestionOf(step.runId))

      for (const value of ['This Run', 'Refuse'])
        expect(yield* refusal(answer(questionId, value, outsider))).toMatchObject({ code: 'forbidden' })
      expect(yield* run(onlyQuestionOf(step.runId))).toMatchObject({ status: 'open' })
    })
  )

  it.live('has one Question for one host, however often and at once it is asked for', () =>
    run(
      Effect.gen(function* () {
        const step = yield* agentStep()

        const answers = yield* Effect.forEach(
          ['twice.example.com', 'Twice.Example.com', 'twice.example.com:443'],
          host => step.request(host),
          { concurrency: 'unbounded' }
        )

        expect(answers).toEqual(answers.map(() => ({ result: 'requested' })))
        expect(yield* step.request('twice.example.com')).toEqual({ result: 'requested' })

        expect(yield* questionsOf(step.runId)).toHaveLength(1)

        yield* step.request('other.example.com')
        expect(yield* questionsOf(step.runId)).toHaveLength(2)
      })
    )
  )

  it.live.each(['This Run', 'Refuse'])('tells every agent that asked for the host of "%s"', value =>
    run(
      Effect.gen(function* () {
        const first = yield* agentStep()
        const second = yield* agentStepOf(first, 'write', { steers: 'leave' })
        const bystander = yield* agentStepOf(first, 'other')

        for (const step of [first, second, second])
          expect(yield* step.request('both.example.com')).toEqual({ result: 'requested' })

        yield* answer((yield* onlyQuestionOf(first.runId)).id, value, member)

        for (const step of [first, second])
          expect(yield* notesTo(step)).toEqual([expect.stringContaining('both.example.com')])
        expect(yield* notesTo(bystander)).toEqual([])
        expect(yield* steersOf(yield* KitmanDb, first.runId)).toHaveLength(2)
      })
    )
  )

  it.live('tells a later agent that asked while it runs, though the first to ask has ended', () =>
    run(
      Effect.gen(function* () {
        const first = yield* agentStep()
        yield* first.request('later.example.com')
        yield* settle(first)
        const later = yield* agentStepOf(first, 'write', { steers: 'leave' })
        expect(yield* later.request('later.example.com')).toEqual({ result: 'requested' })

        yield* answer((yield* onlyQuestionOf(first.runId)).id, 'This Run', member)

        expect(yield* notesTo(later)).toEqual([expect.stringContaining('later.example.com')])
        expect(yield* steersOf(yield* KitmanDb, first.runId)).toHaveLength(1)
      })
    )
  )

  it.live('tells the agent that runs when each that asked has ended', () =>
    run(
      Effect.gen(function* () {
        const first = yield* agentStep()
        yield* first.request('ended.example.com')
        yield* settle(first)
        const running = yield* agentStepOf(first, 'write')

        yield* answer((yield* onlyQuestionOf(first.runId)).id, 'This Run', member)

        expect(yield* notesTo(running)).toEqual([expect.stringContaining('ended.example.com')])
      })
    )
  )

  it.live.each([undefined, 'leave'] as const)(
    'gives an agent that is parked meanwhile the answer as it goes on, with steers %s',
    steers =>
      run(
        Effect.gen(function* () {
          const store = yield* ProgramRunStore
          const live = yield* agentStep()
          const parked = yield* agentStepOf(live, 'write', steers === undefined ? {} : { steers })
          yield* live.request('parked.example.com')
          yield* parked.request('parked.example.com')
          yield* store.releaseAgentStep(parked.stepLease)

          yield* answer((yield* onlyQuestionOf(live.runId)).id, 'This Run', member)

          expect(yield* notesTo(live)).toHaveLength(1)
          expect((yield* claimStep(parked.stepAttemptId)).steering).toEqual([
            expect.stringContaining('parked.example.com')
          ])
          expect(yield* notesTo(parked)).toEqual([])
        })
      )
  )

  it.live('asks people for a limited number of hosts at a time', () =>
    Effect.gen(function* () {
      const step = yield* run(agentStep())
      const hosts = Array.from({ length: 10 }, (_, index) => `many-${index}.example.com`)

      for (const host of hosts) expect(yield* run(step.request(host))).toEqual({ result: 'requested' })

      expect(yield* refusal(step.request('one-more.example.com'))).toEqual({
        code: 'too_many_network_host_questions',
        message: expect.stringContaining('Go on with other work')
      })
      expect(yield* run(step.request('many-0.example.com'))).toEqual({ result: 'requested' })

      const [oldest] = yield* run(questionsOf(step.runId))
      yield* run(answer(oldest?.id ?? '', 'Refuse', member))
      expect(yield* run(step.request('one-more.example.com'))).toEqual({ result: 'requested' })
    })
  )

  it.live.each([
    ['refused.example.com:443', 'refused.example.com'],
    ['*.refused.example', 'a.refused.example'],
    ['a.refused.example', '*.refused.example']
  ] as const)('does not ask for a host that overlaps a refused one: %s, then %s', ([refused, host]) =>
    run(
      Effect.gen(function* () {
        const step = yield* agentStep()
        yield* step.request(refused)
        yield* answer((yield* onlyQuestionOf(step.runId)).id, 'Refuse', member)

        expect(yield* step.request(host)).toEqual({ result: 'refused' })
        expect(yield* questionsOf(step.runId)).toHaveLength(1)
        expect(yield* step.request('unrelated.example.com')).toEqual({ result: 'requested' })
      })
    )
  )

  it.live('tells the agent of a refusal, and does not ask for that host again in the Run', () =>
    run(
      Effect.gen(function* () {
        const step = yield* agentStep()
        yield* step.request('refused.example.com')
        const { id: questionId } = yield* onlyQuestionOf(step.runId)

        yield* answer(questionId, 'Refuse', member)

        expect(yield* allowedFor(step.runId)).toEqual([])
        expect(yield* notesTo(step)).toEqual([expect.stringMatching(/refused refused\.example\.com/u)])
        expect(yield* step.request('refused.example.com')).toEqual({ result: 'refused' })
        expect(yield* step.request('refused.example.com:8443')).toEqual({ result: 'refused' })
        expect(yield* questionsOf(step.runId)).toHaveLength(1)

        const next = yield* agentStep()
        expect(yield* next.request('refused.example.com')).toEqual({ result: 'requested' })
      })
    )
  )

  it.live.each(['srt', 'docker', 'host', null] as const)('is not available to a Step in %s', ranIn =>
    run(
      Effect.gen(function* () {
        const step = yield* agentStep({ ranIn })

        expect(yield* step.request('docs.example.com')).toEqual({ result: 'not_available' })
        expect(yield* questionsOf(step.runId)).toEqual([])
      })
    )
  )

  it.live('asks nobody for a Step that may ask nobody, and leaves it running', () =>
    run(
      Effect.gen(function* () {
        const step = yield* agentStep({ questions: 'refuse' })

        expect(yield* step.request('docs.example.com')).toEqual({ result: 'not_available' })
        expect(yield* questionsOf(step.runId)).toEqual([])
        expect(yield* ProgramRunStore.use(store => store.heartbeatAgentStep(step.stepLease))).toMatchObject({
          settled: false
        })
      })
    )
  )

  it.live('names the level that blocks a host, and what the Step may reach already, without asking', () =>
    run(
      Effect.gen(function* () {
        const step = yield* agentStep()
        const store = yield* NetworkHostStore
        const team = { workspaceId, teamId, actor: member }
        const workspace = { workspaceId, level: 'workspace' as const, actor: admin }
        yield* store.add({ ...team, host: '*.team-blocked.example', effect: 'block' })
        yield* store.add({ ...workspace, host: 'workspace-blocked.example', effect: 'block' })
        yield* store.add({ ...team, host: '*.team-allowed.example' })

        expect(yield* step.request('a.team-blocked.example')).toEqual({ result: 'blocked', level: 'team' })
        expect(yield* step.request('workspace-blocked.example')).toEqual({ result: 'blocked', level: 'workspace' })
        expect(yield* step.request('a.team-allowed.example')).toEqual({ result: 'already_allowed' })
        expect(yield* step.request('registry.npmjs.org')).toEqual({ result: 'already_allowed' })
        expect(yield* questionsOf(step.runId)).toEqual([])
      })
    )
  )

  it.live('takes no approval of a host blocked since it was asked for, only a refusal', () =>
    Effect.gen(function* () {
      const step = yield* run(agentStep())
      yield* run(step.request('since.example.com'))
      const { id: questionId } = yield* run(onlyQuestionOf(step.runId))
      const block = { workspaceId, teamId, host: 'since.example.com', effect: 'block' as const, actor: member }
      yield* run(NetworkHostStore.use(store => store.add(block)))

      expect(yield* refusal(answer(questionId, 'This Run', member))).toEqual({
        code: 'validation_failed',
        message: expect.stringContaining('the Team blocks since.example.com')
      })
      expect(yield* run(answer(questionId, 'Refuse', member))).toMatchObject({ status: 'answered' })
    })
  )

  it.live('closes the Question as its Run settles, for good', () =>
    run(
      Effect.gen(function* () {
        const step = yield* agentStep()
        yield* step.request('settled.example.com')
        yield* ProgramRunStore.use(store => store.stop(step.runId))

        expect(yield* onlyQuestionOf(step.runId)).toMatchObject({ status: 'no_longer_needed' })

        yield* RunOperations.use(operations => operations.resume(step.runId))
        expect(yield* onlyQuestionOf(step.runId)).toMatchObject({ status: 'no_longer_needed' })
        yield* ProgramRunStore.use(store => store.stop(step.runId))
      })
    )
  )

  it.live('does not keep a Run from being idle that nothing else will move', () =>
    run(
      Effect.gen(function* () {
        const step = yield* agentStep()
        yield* step.request('idle.example.com')
        const db = yield* KitmanDb
        yield* db.update(stepAttempts).set({ status: 'completed' }).where(eq(stepAttempts.runId, step.runId))
        yield* db.update(workUnits).set({ status: 'completed' }).where(eq(workUnits.runId, step.runId))

        expect(yield* onlyQuestionOf(step.runId)).toMatchObject({ status: 'open' })
        expect(yield* db.transaction(tx => occupiedIn(tx, step.runId, toDate(wallClockMillis())))).toBe(false)
      })
    )
  )

  it.live('tells an agent that asked though its Step leaves steers', () =>
    run(
      Effect.gen(function* () {
        const step = yield* agentStep({ steers: 'leave' })
        yield* step.request('leaves.example.com')
        yield* Effect.flatMap(onlyQuestionOf(step.runId), question => answer(question.id, 'This Run', member))

        expect(yield* notesTo(step)).toEqual([expect.stringContaining('leaves.example.com')])
      })
    )
  )

  describe('for its repository', () => {
    beforeAll(() =>
      runtime.runPromise(
        KitmanDb.use(db =>
          Effect.gen(function* () {
            const now = toDate(wallClockMillis())
            yield* db.insert(repoBindings).values(
              [
                { id: repositoryId, provider: 'github' as const, name: 'app' },
                { id: plainRepositoryId, provider: 'generic_git' as const, name: 'plain' }
              ].map(repository => ({
                ...repository,
                workspaceId,
                teamId,
                host: 'code.example.com',
                owner: id,
                defaultTargetBranch: 'main',
                createdAt: now,
                updatedAt: now
              }))
            )
          })
        )
      )
    )

    const proposalsOf = (host: string) =>
      KitmanDb.use(db =>
        Effect.map(
          db
            .select()
            .from(runs)
            .where(and(eq(runs.workspaceId, workspaceId), eq(runs.loopId, 'allow-host')))
            .orderBy(asc(runs.createdAt)),
          found => found.filter(({ inputJson }) => JSON.stringify(inputJson).includes(`"${host}"`))
        )
      )

    /** A Run on the repository whose agent asked for `host`, and its Question. */
    const asking = (host: string, reason?: string) =>
      Effect.gen(function* () {
        const step = yield* agentStep({ repoBindingId: repositoryId })
        expect(yield* step.request(host, reason)).toEqual({ result: 'requested' })

        return { step, question: yield* onlyQuestionOf(step.runId) }
      })

    /** The ChangeRequest an `allow-host` Run opened, and the Run settled. */
    const opened = (runId: string) =>
      KitmanDb.use(db =>
        Effect.gen(function* () {
          const now = toDate(wallClockMillis())
          const changeRequest = { id: createId(), url: `https://code.example.com/${runId}` }

          yield* db.insert(changeRequests).values({
            ...changeRequest,
            workspaceId,
            teamId,
            repoBindingId: repositoryId,
            provider: 'github',
            host: 'code.example.com',
            owner: id,
            repositoryName: 'app',
            providerRepositoryId: '42',
            externalId: changeRequest.id,
            title: 'Allow a host',
            sourceBranch: `kitman/run/${runId}`,
            targetBranch: 'main',
            status: 'open',
            lastObservedAt: now,
            createdByActorType: 'agent',
            createdByActorId: `run:${runId}`,
            createdAt: now,
            updatedAt: now
          })
          yield* db.update(runs).set({ status: 'completed' }).where(eq(runs.id, runId))

          return changeRequest
        })
      )

    it.live('starts an allow-host Run as the person who answers "This repository", and allows this Run the host', () =>
      run(
        Effect.gen(function* () {
          const { step, question } = yield* asking('Repo.example.com', 'It holds  the\nAPI reference.')

          expect(question.options).toEqual(['This Run', 'This repository', 'This Team', 'This Workspace', 'Refuse'])
          expect(question.optionDescriptionsJson).toMatchObject({
            'This repository': expect.stringContaining('ChangeRequest')
          })
          expect(question.recommended).toBe('This Run')

          const answered = yield* answer(question.id, 'This repository', member)
          const [proposal, ...others] = yield* proposalsOf('repo.example.com')

          expect(others).toEqual([])
          expect(proposal).toMatchObject({
            repoBindingId: repositoryId,
            taskId: null,
            parentRunId: null,
            branch: `kitman/run/${proposal?.id}`,
            inputJson: {
              host: 'repo.example.com',
              reason: 'It holds the API reference.',
              askedByRunId: step.runId,
              approvedBy: member.userId
            },
            triggerJson: { metadata: { requestedByUserId: member.userId } }
          })
          expect(answered).toMatchObject({ status: 'answered', networkHostProposal: { runId: proposal?.id } })
          expect(yield* allowedFor(step.runId)).toContain('repo.example.com')
          expect(yield* allowedFor()).not.toContain('repo.example.com')
          expect(yield* notesTo(step)).toEqual([
            expect.stringMatching(/allowed repo\.example\.com for this Run, and a ChangeRequest proposes it/u)
          ])
        })
      )
    )

    it.live('links a second approval of the host to the Run that proposes it, then to its open ChangeRequest', () =>
      run(
        Effect.gen(function* () {
          const first = yield* asking('second.example.com')
          yield* answer(first.question.id, 'This repository', member)
          const [proposal] = yield* proposalsOf('second.example.com')
          const runId = proposal?.id ?? ''

          const whileRunning = yield* asking('second.example.com')
          expect(yield* answer(whileRunning.question.id, 'This repository', member)).toMatchObject({
            networkHostProposal: { runId }
          })

          const changeRequest = yield* opened(runId)
          const onceOpen = yield* asking('second.example.com')
          expect(yield* answer(onceOpen.question.id, 'This repository', member)).toMatchObject({
            networkHostProposal: { runId, changeRequest }
          })

          expect(yield* proposalsOf('second.example.com')).toHaveLength(1)

          for (const { step } of [whileRunning, onceOpen])
            expect(yield* allowedFor(step.runId)).toContain('second.example.com')

          yield* KitmanDb.use(db =>
            db.update(changeRequests).set({ status: 'closed' }).where(eq(changeRequests.id, changeRequest.id))
          )
          const onceClosed = yield* asking('second.example.com')
          yield* answer(onceClosed.question.id, 'This repository', member)
          expect(yield* proposalsOf('second.example.com')).toHaveLength(2)
        })
      )
    )

    it.live('starts one Run for two approvals of the host at once', () =>
      run(
        Effect.gen(function* () {
          const asked = [yield* asking('at-once.example.com'), yield* asking('at-once.example.com')]

          yield* Effect.forEach(asked, ({ question }) => answer(question.id, 'This repository', member), {
            concurrency: 'unbounded'
          })

          expect(yield* proposalsOf('at-once.example.com')).toHaveLength(1)
        })
      )
    )

    it.live('starts nothing when the person allows the host for the Run alone', () =>
      run(
        Effect.gen(function* () {
          const { question } = yield* asking('run-only.example.com')
          const answered = yield* answer(question.id, 'This Run', member)

          expect(answered).not.toHaveProperty('networkHostProposal')
          expect(yield* proposalsOf('run-only.example.com')).toEqual([])
        })
      )
    )

    it.live('is not offered where Kitman opens no ChangeRequest', () =>
      run(
        Effect.gen(function* () {
          const step = yield* agentStep({ repoBindingId: plainRepositoryId })
          yield* step.request('plain.example.com')

          expect((yield* onlyQuestionOf(step.runId)).options).toEqual([
            'This Run',
            'This Team',
            'This Workspace',
            'Refuse'
          ])
        })
      )
    )

    it.live('has nobody but Kitman start the Loop', () =>
      Effect.gen(function* () {
        expect(
          yield* refusal(
            ProgramRunStore.use(store =>
              store.admit({
                workspaceId,
                teamId,
                loop: 'allow-host',
                input: { host: 'own.example.com', reason: 'Mine', repoBindingId: repositoryId },
                actor: { actorType: 'human', actorId: member.userId },
                requestedByUserId: member.userId
              })
            )
          )
        ).toMatchObject({ code: 'loop_not_startable' })
      })
    )
  })
})
