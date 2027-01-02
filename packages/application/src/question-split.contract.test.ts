import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  buildWholeAnswer,
  createId,
  mintStepCredential,
  splitAnswer,
  splitOptionId,
  type SplitEntry
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  organizations,
  questions,
  runFiles,
  runnerReplicas,
  runners,
  runs,
  taskRelations,
  tasks,
  teamDeliverySettings,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import { KitStore, KitStoreLive } from './kit.store'
import { ProgramRunStore, ProgramRunStoreLive, type ClaimedOrchestration } from './program-run.store'
import { RunService, RunServiceLive, type StepQuestion } from './run.service'
import { taskSplitOf } from './task-split'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `question-split-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const privateTeamId = `${id}-private`

const ownerId = `${id}-owner`

const runnerId = `${id}-runner`

const loopId = `${id}-loop`

const taskId = `${id}-task`

const privateTaskId = `${id}-private-task`

const paddedTaskId = `${id}-padded-task`

const raceTaskId = `${id}-race-task`

const answeredTaskId = `${id}-answered-task`

const ungrantedTaskId = `${id}-ungranted-task`

const longCriterion = `${'c'.repeat(4_000)}.`

const stepCredentialSecret = 'question-split-step-secret'

const owner = { actorType: 'human' as const, actorId: ownerId, userId: ownerId, workspaceRole: 'owner' }

const criteria = [
  'An agent can ask with a split.',
  'Kitman refuses a split that names no criterion of the Task.',
  'The web form shows the split.'
]

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: ownerId, name: ownerId, email: `${ownerId}@example.com` })
  yield* db
    .insert(members)
    .values({ id: `${ownerId}-member`, organizationId: workspaceId, userId: ownerId, role: 'owner', createdAt: now })
  yield* seedTeam(db, { workspaceId, teamId, key: 'SPL' })
  yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'SPP' })
  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
  yield* seedTask(db, { id: taskId, workspaceId, teamId, key: 'SPL', number: 1, acceptanceCriteria: criteria })
  yield* seedTask(db, {
    id: privateTaskId,
    workspaceId,
    teamId: privateTeamId,
    key: 'SPP',
    number: 1,
    acceptanceCriteria: criteria
  })
  yield* seedTask(db, {
    id: paddedTaskId,
    workspaceId,
    teamId,
    key: 'SPL',
    number: 2,
    acceptanceCriteria: ['  Padded criterion.  ', '', '   ', longCriterion]
  })
  yield* seedTask(db, {
    id: raceTaskId,
    workspaceId,
    teamId,
    key: 'SPL',
    number: 3,
    acceptanceCriteria: ['Race one.', 'Race two.']
  })
  yield* seedTask(db, {
    id: answeredTaskId,
    workspaceId,
    teamId,
    key: 'SPL',
    number: 4,
    acceptanceCriteria: criteria
  })
  yield* seedTask(db, {
    id: ungrantedTaskId,
    workspaceId,
    teamId,
    key: 'SPL',
    number: 5,
    acceptanceCriteria: criteria
  })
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
})

const entry: SplitEntry = {
  title: '  Refuse a split that names no criterion  ',
  promise: ' Kitman refuses such a split. ',
  criteria: [' Kitman refuses a split that names no criterion of the Task. ']
}

const entries: readonly SplitEntry[] = [entry]

const splitQuestion = (split: readonly SplitEntry[] = entries) => ({
  prompt: '# Split?\n\n- one\n- two',
  options: [splitAnswer, buildWholeAnswer],
  recommended: splitAnswer,
  recommendationReason: 'The criteria serve two promises.',
  split
})

const splitDecision = (split: readonly SplitEntry[] = entries) => ({
  question: 'Split this Task?',
  options: [
    { id: 'split', label: splitAnswer, consequence: 'The rest becomes a new Task.' },
    { id: 'whole', label: buildWholeAnswer, consequence: 'This Task keeps every criterion.' }
  ],
  recommendation: { option: 'split', why: 'The criteria serve two promises.' },
  split
})

const layoutDecision = {
  question: 'Which layout ships?',
  options: [
    { id: 'new', label: 'New layout', consequence: 'Every page changes.' },
    { id: 'old', label: 'Old layout', consequence: 'Nothing changes.' }
  ],
  recommendation: { option: 'new', why: 'It takes fewer taps.' }
}

contract('An agent Question with a split, against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      database,
      ProgramRunStoreLive.pipe(Layer.provide(database)),
      RunServiceLive.pipe(Layer.provide(database)),
      KitStoreLive.pipe(Layer.provide(database))
    )
  )

  type Services = KitmanDb | ProgramRunStore | RunService | KitStore

  const run = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

  const refusal = <A>(effect: Effect.Effect<A, Error, Services>) =>
    run(Effect.flip(effect)).pipe(
      Effect.map(error => ({
        code: error instanceof ApplicationError ? error.code : undefined,
        message: error.message
      }))
    )

  const kit = Effect.gen(function* () {
    const bytes = crypto.getRandomValues(new Uint8Array(64))
    const digest = digestSha256(bytes, 'hex')
    yield* KitStore.use(store => store.uploadBundle({ bundle: bytes, digest }))

    return {
      workspaceId,
      name: `@acme/${id}`,
      digest,
      declarations: {
        loops: [
          {
            id: loopId,
            title: loopId,
            input: { type: 'object' },
            output: {},
            agents: { writer: 'writer' },
            checkout: 'none',
            when: [],
            offers: [],
            capabilities: ['agent_work', 'create_tasks'],
            secrets: []
          }
        ],
        agents: {}
      },
      protocolVersion: 1,
      provenance: { clean: true },
      expectedVersion: null,
      actor: owner
    }
  })

  const leaseOf = (claimed: ClaimedOrchestration) => ({
    workUnitId: claimed.id,
    leaseOwnerId: claimed.lease.leaseOwnerId,
    runnerReplicaId: claimed.lease.runnerReplicaId,
    leaseId: claimed.lease.leaseId,
    attempt: claimed.lease.attempt,
    fencingToken: claimed.lease.fencingToken,
    capacitySlot: claimed.lease.capacitySlot
  })

  const agentStep = (options: {
    readonly task?: string
    readonly runTeam?: string
    readonly unattended?: boolean
    readonly capabilities?: readonly string[]
  }) =>
    Effect.gen(function* () {
      const runTeam = options.runTeam ?? teamId

      const admitted = yield* run(
        ProgramRunStore.use(store =>
          store.admit({
            workspaceId,
            teamId: runTeam,
            ...(options.task === undefined ? undefined : { taskId: options.task }),
            loop: loopId,
            input: {},
            actor: { actorType: 'human', actorId: ownerId },
            requestedByUserId: ownerId
          })
        )
      )

      const { capabilities } = options

      if (capabilities !== undefined)
        yield* run(
          KitmanDb.use(db =>
            db
              .update(runs)
              .set({ grantedCapabilities: [...capabilities] })
              .where(eq(runs.id, admitted.id))
          )
        )

      if (options.unattended === true)
        yield* run(
          KitmanDb.use(db =>
            db
              .update(runs)
              .set({
                triggerJson: {
                  event: 'schedule.fired',
                  eventId: createId(),
                  occurredAt: toIso(wallClockMillis()),
                  metadata: {}
                }
              })
              .where(eq(runs.id, admitted.id))
          )
        )

      let claimed: ClaimedOrchestration | undefined

      for (let slot = 0; slot < 8 && claimed?.runId !== admitted.id; slot += 1)
        claimed = yield* run(
          ProgramRunStore.use(store =>
            store.claimOrchestration({
              workspaceId,
              teamIds: [teamId, privateTeamId],
              runnerId,
              runnerReplicaId: `${runnerId}-replica`,
              capacitySlot: `slot-${createId()}`,
              idempotencyKey: createId()
            })
          )
        )

      if (claimed?.runId !== admitted.id) return yield* Effect.die('the Run was not claimed')
      const lease = leaseOf(claimed)

      const { stepAttemptId } = yield* run(
        ProgramRunStore.use(store =>
          store.startAgentStep(lease, {
            step: 'ask',
            deferredName: 'agent_work/ask',
            role: 'writer',
            agentId: 'writer',
            prompt: 'Ask',
            outputSchema: { type: 'object' }
          })
        )
      )

      const step = yield* run(
        ProgramRunStore.use(store =>
          store.claimAgentStep({
            workspaceId,
            pool: 'io',
            teamIds: [teamId, privateTeamId],
            runnerId,
            runnerReplicaId: `${runnerId}-replica`,
            capacitySlot: `slot-${createId()}`,
            idempotencyKey: createId(),
            harnesses: ['pi'],
            defaultHarness: 'pi',
            sandboxBackends: ['host']
          })
        )
      )

      if (step?.attempt.id !== stepAttemptId || step.unit.leaseId === null || step.unit.fencingToken === null)
        return yield* Effect.die('the agent Step was not claimed')

      const credential = mintStepCredential(stepCredentialSecret, {
        stepAttemptId,
        leaseId: step.unit.leaseId,
        fencingToken: step.unit.fencingToken
      })

      return {
        runId: admitted.id,
        lease,
        ask: (question: StepQuestion) =>
          RunService.use(service =>
            service.askFromStep === undefined
              ? Effect.die('askFromStep is not available')
              : service.askFromStep({ attemptId: stepAttemptId, credential, secret: stepCredentialSecret, ...question })
          )
      }
    })

  const questionsOf = (runId: string) =>
    run(KitmanDb.use(db => db.select().from(questions).where(eq(questions.runId, runId))))

  const answer = (questionId: string, value: string, idempotencyKey = createId()) =>
    run(
      ProgramRunStore.use(store =>
        store.answerQuestion({ questionId, value, answeredByUserId: ownerId, idempotencyKey })
      )
    )

  /** The Tasks split off `source`, with what blocks each. */
  const splitOffsOf = (source: string) =>
    run(
      KitmanDb.use(db =>
        db
          .select({
            id: tasks.id,
            title: tasks.title,
            acceptanceCriteria: tasks.acceptanceCriteriaJson,
            blockedBy: taskRelations.taskId,
            relation: taskRelations.kind
          })
          .from(tasks)
          .leftJoin(taskRelations, eq(taskRelations.relatedTaskId, tasks.id))
          .where(sql`${tasks.originJson} ->> 'sourceTaskId' = ${source}`)
      )
    )

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        yield* seed
        yield* KitStore.use(store => Effect.flatMap(kit, store.deploy))
      })
    )
  )

  afterAll(() => runtime.dispose())

  it.live('puts a Question that records the trimmed split and its Task, under the agent’s own prompt', () =>
    Effect.gen(function* () {
      const step = yield* agentStep({ task: taskId })
      const asked = yield* run(step.ask(splitQuestion()))

      expect(asked.prompt).toBe('# Split?\n\n- one\n- two')
      expect(asked.split).toEqual({
        taskId,
        entries: [
          {
            title: 'Refuse a split that names no criterion',
            promise: 'Kitman refuses such a split.',
            criteria: ['Kitman refuses a split that names no criterion of the Task.']
          }
        ]
      })
      expect(asked.status).toBe('open')
      expect(asked.humanOnly).toBe(true)
      expect(asked.default).toBeUndefined()

      const read = yield* run(RunService.use(service => service.getQuestion(asked.id)))

      expect(read.split).toEqual(asked.split)
      expect(read.prompt).toBe('# Split?\n\n- one\n- two')
    })
  )

  it.live('accepts the two options in either order', () =>
    Effect.gen(function* () {
      const step = yield* agentStep({ task: taskId })
      const asked = yield* run(step.ask({ ...splitQuestion(), options: [buildWholeAnswer, splitAnswer] }))

      expect(asked.options).toEqual([buildWholeAnswer, splitAnswer])
      expect(asked.default).toBeUndefined()
    })
  )

  it.live("matches the Task's criteria trimmed, and takes one as long as the Task's", () =>
    Effect.gen(function* () {
      const step = yield* agentStep({ task: paddedTaskId })
      const asked = yield* run(step.ask(splitQuestion([{ ...entry, criteria: [longCriterion] }])))

      expect(asked.split?.entries[0]?.criteria).toEqual([longCriterion])

      const padded = yield* agentStep({ task: paddedTaskId })
      const named = yield* run(padded.ask(splitQuestion([{ ...entry, criteria: ['Padded criterion.'] }])))

      expect(named.split?.entries[0]?.criteria).toEqual(['Padded criterion.'])
    })
  )

  it.live('checks the split against a Task edit that commits while the Question is being put', () =>
    Effect.gen(function* () {
      const step = yield* agentStep({ task: raceTaskId })

      const editing = yield* Effect.forkChild(
        run(
          KitmanDb.use(db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                yield* tx
                  .update(tasks)
                  .set({ acceptanceCriteriaJson: ['Race two.', 'Race three.'] })
                  .where(eq(tasks.id, raceTaskId))
                yield* Effect.sleep('500 millis')
              })
            )
          )
        )
      )

      yield* Effect.sleep('100 millis')
      const refused = yield* refusal(step.ask(splitQuestion([{ ...entry, criteria: ['Race one.'] }])))
      yield* Fiber.join(editing)

      expect(refused.message).toMatch(/criterion 1: not one of the Task's acceptance criteria/u)
      expect(yield* questionsOf(step.runId)).toEqual([])
    })
  )

  it.live('accepts a title of 240 characters as given', () =>
    Effect.gen(function* () {
      const step = yield* agentStep({ task: taskId })
      const title = 'x'.repeat(240)
      const asked = yield* run(step.ask(splitQuestion([{ ...entry, title }])))

      expect(asked.split?.entries[0]?.title).toBe(title)
    })
  )

  const refusals: readonly (readonly [
    string,
    Parameters<typeof agentStep>[0],
    ReturnType<typeof splitQuestion>,
    RegExp
  ])[] = [
    [
      'a criterion that is not one of the Task’s',
      { task: taskId },
      splitQuestion([{ ...entry, criteria: ['Something else.'] }]),
      /^Question not asked\. Entry 1 of `split`, criterion 1: not one of the Task's acceptance criteria/u
    ],
    [
      'a criterion in two entries',
      { task: taskId },
      splitQuestion([
        entry,
        { title: 'Again', promise: 'Again.', criteria: ['Kitman refuses a split that names no criterion of the Task.'] }
      ]),
      /Entry 2 of `split`, criterion 1: already in entry 1, as its criterion 1/u
    ],
    [
      'a criterion twice in one entry',
      { task: taskId },
      splitQuestion([{ ...entry, criteria: [...entry.criteria, entry.criteria[0] ?? ''] }]),
      /Entry 1 of `split`, criterion 2: repeats criterion 1 of the same entry/u
    ],
    [
      'entries that hold every substantive criterion, leaving only blank ones',
      { task: paddedTaskId },
      splitQuestion([{ ...entry, criteria: ['Padded criterion.', longCriterion] }]),
      /hold every acceptance criterion/u
    ],
    [
      'a Promise of two sentences',
      { task: taskId },
      splitQuestion([{ ...entry, promise: 'The form shows the proposal. The CLI prints the proposal.' }]),
      /its Promise is more than one sentence/u
    ],
    [
      'a title Kitman cannot store',
      { task: taskId },
      splitQuestion([{ ...entry, title: 'Nul\u0000 title' }]),
      /its title holds a NUL character or an unpaired surrogate/u
    ],
    [
      'a Promise that reads as a credential',
      { task: taskId },
      splitQuestion([{ ...entry, promise: `Use token ghp_${'a'.repeat(36)} to sign in.` }]),
      /its Promise holds text that reads as a credential/u
    ],
    [
      'entries that hold every criterion of the Task',
      { task: taskId },
      splitQuestion([{ title: 'All', promise: 'All of it.', criteria }]),
      /hold every acceptance criterion/u
    ],
    [
      'options other than Split and Build it whole',
      { task: taskId },
      { ...splitQuestion(), options: [splitAnswer, 'Later'] },
      /exactly the options "Split" and "Build it whole"/u
    ],
    ['a Run with no Task', {}, splitQuestion(), /has no Task/u],
    [
      'a title of 241 characters',
      { task: taskId },
      splitQuestion([{ ...entry, title: 'x'.repeat(241) }]),
      /title of 241 characters; a Task's title holds at most 240/u
    ],
    ['a Task of a private Team', { task: privateTaskId, runTeam: privateTeamId }, splitQuestion(), /private Team/u]
  ]

  for (const [name, setup, question, message] of refusals)
    it.live(`refuses ${name}, and puts no Question`, () =>
      Effect.gen(function* () {
        const step = yield* agentStep(setup)
        const refused = yield* refusal(step.ask(question))

        expect(refused.code).toBe('question_split_invalid')
        expect(refused.message).toMatch(message)
        expect(yield* questionsOf(step.runId)).toEqual([])
      })
    )

  it.live('leaves a split open for a person in a Run nobody attends, gated or full auto', () =>
    Effect.gen(function* () {
      for (const delivery of ['gated', 'auto'] as const) {
        yield* run(
          KitmanDb.use(db =>
            db
              .insert(teamDeliverySettings)
              .values({ teamId, workspaceId, delivery })
              .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { delivery } })
          )
        )

        const step = yield* agentStep({ task: taskId, unattended: true })
        const asked = yield* run(step.ask(splitQuestion()))

        expect(asked.status).toBe('open')
        expect(asked.answer).toBeUndefined()
      }
    }).pipe(
      Effect.ensuring(
        run(KitmanDb.use(db => db.delete(teamDeliverySettings).where(eq(teamDeliverySettings.teamId, teamId))))
      )
    )
  )

  it.live('records a person’s Split with who answered it', () =>
    Effect.gen(function* () {
      const step = yield* agentStep({ task: taskId })
      const asked = yield* run(step.ask(splitQuestion()))

      const answered = yield* run(
        ProgramRunStore.use(store =>
          store.answerQuestion({
            questionId: asked.id,
            value: splitAnswer,
            answeredByUserId: ownerId,
            idempotencyKey: createId()
          })
        )
      )

      expect(answered.answer).toMatchObject({ value: splitAnswer, answeredByUserId: ownerId })
      expect(answered.split).toEqual(asked.split)
    })
  )

  it.live('shows a split asked in the decision schema as a table of the new Tasks, and records its approval', () =>
    Effect.gen(function* () {
      const step = yield* agentStep({ task: taskId, unattended: true })
      const asked = yield* run(step.ask(splitDecision()))

      expect(asked).toMatchObject({ status: 'open', humanOnly: true, prompt: 'Split this Task?' })
      expect(asked.split?.entries).toHaveLength(1)
      expect(asked.decision?.unattendedAuto).toBeUndefined()
      expect(asked.decision?.options?.map(option => option.id)).toEqual(['split', 'whole'])
      expect(asked.decision?.blocks).toEqual([
        {
          kind: 'table',
          columns: ['New Task', 'Promise', 'Criterion that moves'],
          rows: [
            [
              'Refuse a split that names no criterion',
              'Kitman refuses such a split.',
              'Kitman refuses a split that names no criterion of the Task.'
            ]
          ]
        }
      ])

      const answer = (value: string) =>
        ProgramRunStore.use(store =>
          store.answerQuestion({
            questionId: asked.id,
            value,
            answeredByUserId: ownerId,
            idempotencyKey: createId()
          })
        )

      expect((yield* refusal(answer(splitAnswer))).code).toBe('answer_not_accepted')
      expect((yield* run(answer(splitOptionId))).answer).toMatchObject({
        value: splitOptionId,
        answeredByUserId: ownerId
      })
    })
  )

  it.live("reads a criterion longer than a table's cell back whole", () =>
    Effect.gen(function* () {
      const step = yield* agentStep({ task: paddedTaskId })
      const asked = yield* run(step.ask(splitDecision([{ ...entry, criteria: [longCriterion] }])))
      const [table] = asked.decision?.blocks ?? []

      expect(table?.kind === 'table' ? table.rows.map(row => row[2]).join('') : undefined).toBe(longCriterion)
    })
  )

  it.live('refuses a split in the decision schema that its Task does not allow, and puts no Question', () =>
    Effect.gen(function* () {
      const step = yield* agentStep({ task: taskId })
      const unknown = yield* refusal(step.ask(splitDecision([{ ...entry, criteria: ['Something else.'] }])))
      const answered = yield* refusal(step.ask({ ...splitDecision(), options: layoutDecision.options }))

      expect(unknown).toMatchObject({
        code: 'question_split_invalid',
        message: expect.stringContaining("not one of the Task's acceptance criteria")
      })
      expect(answered.code).toBe('question_split_invalid')
      expect(yield* questionsOf(step.runId)).toEqual([])
    })
  )

  const attachedTo = (runId: string) =>
    Effect.gen(function* () {
      const fileId = createId()
      const now = toDate(wallClockMillis())

      yield* run(
        KitmanDb.use(db =>
          db.insert(runFiles).values({
            id: fileId,
            workspaceId,
            teamId,
            runId,
            step: 'ask',
            madeBy: 'agent',
            name: `${fileId}.png`,
            contentType: 'image/png',
            kind: 'image',
            byteSize: 10,
            sha256: 'a'.repeat(64),
            status: 'available',
            objectKey: `run-files/${fileId}`,
            slotExpiresAt: now,
            createdAt: now,
            updatedAt: now
          })
        )
      )

      return fileId
    })

  it.live("checks an agent's decision as a Loop's: its own Run Files are shown, another Run's refused", () =>
    Effect.gen(function* () {
      const other = yield* agentStep({ task: taskId })
      const step = yield* agentStep({ task: taskId })
      const [before, after] = [yield* attachedTo(step.runId), yield* attachedTo(step.runId)]
      const foreign = yield* attachedTo(other.runId)

      const refused = yield* refusal(
        step.ask({ ...layoutDecision, body: [{ kind: 'image', runFileId: foreign, caption: 'After' }] })
      )

      expect(refused.code).toBe('decision_run_file_outside_run')
      expect(yield* questionsOf(step.runId)).toEqual([])

      const body = [
        { kind: 'before-after' as const, pairs: [{ target: 'Inbox', variant: 'phone', before, after }] },
        { kind: 'table' as const, columns: ['Layout', 'Taps'], rows: [['New', '2']] }
      ]

      const asked = yield* run(step.ask({ ...layoutDecision, body }))
      const read = yield* run(RunService.use(service => service.getQuestion(asked.id)))

      expect(read).toMatchObject({
        status: 'open',
        prompt: layoutDecision.question,
        decision: { options: layoutDecision.options, recommendation: layoutDecision.recommendation, blocks: body }
      })
      expect(read.default).toBeUndefined()
    })
  )

  const inFullAuto = <A, E>(effect: Effect.Effect<A, E>) =>
    run(
      KitmanDb.use(db =>
        db
          .insert(teamDeliverySettings)
          .values({ teamId, workspaceId, delivery: 'auto' })
          .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { delivery: 'auto' } })
      )
    ).pipe(
      Effect.andThen(effect),
      Effect.ensuring(
        run(KitmanDb.use(db => db.delete(teamDeliverySettings).where(eq(teamDeliverySettings.teamId, teamId))))
      )
    )

  const named = {
    question: 'What is the branch called?',
    answerSchema: { type: 'string' as const },
    recommendation: { value: 'main', why: 'The ChangeRequest targets it.' }
  }

  it.live('takes an agent’s recommendation in full auto only while nobody attends the Run', () =>
    inFullAuto(
      Effect.gen(function* () {
        const askIn = (unattended: boolean, question: StepQuestion) =>
          Effect.flatMap(agentStep({ task: taskId, unattended }), step => run(step.ask(question)))

        expect(yield* askIn(true, layoutDecision)).toMatchObject({
          status: 'answered',
          answer: { value: 'new', byAuto: true }
        })
        expect(yield* askIn(true, named)).toMatchObject({
          status: 'answered',
          answer: { value: '"main"', byAuto: true }
        })
        expect(yield* askIn(false, layoutDecision)).toMatchObject({ status: 'open' })

        for (const waiting of [
          { ...layoutDecision, humanOnly: true },
          { ...layoutDecision, kind: 'irreversible' as const },
          { ...layoutDecision, unanswered: { waits: true as const } }
        ])
          expect(yield* askIn(true, waiting)).toMatchObject({ status: 'open' })

        // Nothing to take and nobody to ask, so the Step ends rather than wait for ever.
        expect(
          yield* askIn(true, { ...named, recommendation: { informationOnly: true, why: 'Only you know it.' } })
        ).toMatchObject({ status: 'no_longer_needed', closedBecause: 'withdrawn' })
      })
    )
  )

  it.live('leaves an agent’s decision to a person in a gated Team’s Run nobody attends', () =>
    Effect.gen(function* () {
      const step = yield* agentStep({ task: taskId, unattended: true })

      expect(yield* run(step.ask(layoutDecision))).toMatchObject({ status: 'open' })
    })
  )

  it.live('files the split-off Task when a person answers Split, once, and a later splitOff finds it', () =>
    Effect.gen(function* () {
      const whole = yield* agentStep({ task: answeredTaskId })
      yield* answer((yield* run(whole.ask(splitQuestion()))).id, buildWholeAnswer)

      expect(yield* splitOffsOf(answeredTaskId)).toEqual([])

      const step = yield* agentStep({ task: answeredTaskId })
      const asked = yield* run(step.ask(splitQuestion()))
      const idempotencyKey = createId()

      yield* answer(asked.id, splitAnswer, idempotencyKey)
      yield* answer(asked.id, splitAnswer, idempotencyKey)

      const filed = yield* splitOffsOf(answeredTaskId)

      expect(filed).toEqual([
        {
          id: expect.any(String),
          title: 'Refuse a split that names no criterion',
          acceptanceCriteria: ['Kitman refuses a split that names no criterion of the Task.'],
          blockedBy: answeredTaskId,
          relation: 'blocks'
        }
      ])

      const descriptionOf = (taskId: string | undefined) =>
        Effect.map(
          run(
            KitmanDb.use(db =>
              db
                .select({ description: tasks.description })
                .from(tasks)
                .where(eq(tasks.id, taskId ?? ''))
            )
          ),
          ([task]) => task?.description
        )

      expect(yield* descriptionOf(filed[0]?.id)).toBe(
        `A person approved splitting this off its Task in Run ${step.runId}.`
      )

      const found = yield* run(
        ProgramRunStore.use(store =>
          store.splitOff(step.lease, {
            step: 'split-filed[1]/file',
            criteria: ['Kitman refuses a split that names no criterion of the Task.'],
            body: 'Moved off the Task.'
          })
        )
      )

      expect(found).toMatchObject({ taskId: filed[0]?.id, created: false })
      expect(yield* splitOffsOf(answeredTaskId)).toHaveLength(1)

      expect(yield* descriptionOf(filed[0]?.id)).toBe('Moved off the Task.')

      // The Build reads what the answer filed, so it counts the criterion split whichever Step asked.
      expect(yield* run(ProgramRunStore.use(store => store.taskSplit(step.lease)))).toEqual({
        taskSplit: [{ taskId: filed[0]?.id, taskKey: expect.any(String), criteria: [criteria[1]] }],
        taskSplitAsked: []
      })

      // A Review admitted from now on is told the criterion moved, so it never flags it for another Question.
      expect(yield* run(KitmanDb.use(db => taskSplitOf(db, workspaceId, { id: answeredTaskId, criteria })))).toEqual({
        taskSplit: [{ taskId: filed[0]?.id, taskKey: expect.any(String), criteria: [criteria[1]] }],
        taskSplitAsked: []
      })
    })
  )

  it.live('files nothing on a Split answer in a Run not granted create_tasks', () =>
    Effect.gen(function* () {
      const step = yield* agentStep({ task: ungrantedTaskId, capabilities: ['agent_work'] })

      yield* answer((yield* run(step.ask(splitQuestion()))).id, splitAnswer)

      expect(yield* splitOffsOf(ungrantedTaskId)).toEqual([])
    })
  )
})
