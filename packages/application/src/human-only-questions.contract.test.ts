import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { buildWholeAnswer, createId, mintStepCredential, splitAnswer, type SplitEntry } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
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
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import { KitStore, KitStoreLive } from './kit.store'
import { ProgramRunStore, ProgramRunStoreLive, type ClaimedOrchestration } from './program-run.store'
import { RunService, RunServiceLive, type StepQuestion } from './run.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `human-only-${process.pid}-${wallClockMillis()}-${createId()}`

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

const longCriterion = `${'c'.repeat(4_000)}.`

const stepCredentialSecret = 'human-only-step-secret'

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
  yield* seedTeam(db, { workspaceId, teamId, key: 'HOQ' })
  yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'HOP' })
  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
  yield* seedTask(db, { id: taskId, workspaceId, teamId, key: 'HOQ', number: 1, acceptanceCriteria: criteria })
  yield* seedTask(db, {
    id: privateTaskId,
    workspaceId,
    teamId: privateTeamId,
    key: 'HOP',
    number: 1,
    acceptanceCriteria: criteria
  })
  yield* seedTask(db, {
    id: paddedTaskId,
    workspaceId,
    teamId,
    key: 'HOQ',
    number: 2,
    acceptanceCriteria: ['  Padded criterion.  ', '', '   ', longCriterion]
  })
  yield* seedTask(db, {
    id: raceTaskId,
    workspaceId,
    teamId,
    key: 'HOQ',
    number: 3,
    acceptanceCriteria: ['Race one.', 'Race two.']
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

contract('Human-only Questions, against Postgres', () => {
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
            capabilities: ['agent_work', 'ask'],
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

  const agentStep = (options: { readonly task?: string; readonly runTeam?: string; readonly unattended?: boolean }) =>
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

      const attempt = { attemptId: stepAttemptId, credential, secret: stepCredentialSecret }

      return {
        runId: admitted.id,
        lease,
        ask: (question: StepQuestion) =>
          RunService.use(service =>
            service.askFromStep === undefined
              ? Effect.die('askFromStep is not available')
              : service.askFromStep({ ...attempt, ...question })
          ),
        refused: (operation: string) =>
          RunService.use(service =>
            service.recordStepRefusal === undefined
              ? Effect.die('recordStepRefusal is not available')
              : service.recordStepRefusal({ ...attempt, operation })
          )
      }
    })

  const humanOnlyOf = (questionId: string) =>
    run(
      KitmanDb.use(db =>
        db
          .select({ humanOnly: questions.humanOnly, refusedOperation: questions.refusedOperation })
          .from(questions)
          .where(eq(questions.id, questionId))
      )
    ).pipe(Effect.map(([row]) => row))

  const agentAnswer = (questionId: string) =>
    refusal(
      ProgramRunStore.use(store =>
        store.answerQuestion({
          questionId,
          value: 'Approve',
          answeredByUserId: ownerId,
          byAgent: true,
          idempotencyKey: createId()
        })
      )
    )

  const approval = {
    prompt: 'Approve it?',
    options: ['Approve', 'Reject'],
    recommended: 'Approve',
    recommendationReason: 'It is proved.'
  }

  const fullAuto = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      yield* run(
        KitmanDb.use(db =>
          db
            .insert(teamDeliverySettings)
            .values({ teamId, workspaceId, delivery: 'auto' })
            .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { delivery: 'auto' } })
        )
      )

      return yield* effect
    }).pipe(
      Effect.ensuring(
        run(KitmanDb.use(db => db.delete(teamDeliverySettings).where(eq(teamDeliverySettings.teamId, teamId))))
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

  it.live('persists human_only for a declared program ask and refuses an agent answer', () =>
    Effect.gen(function* () {
      const step = yield* agentStep({ task: taskId })

      const asked = yield* run(
        ProgramRunStore.use(store =>
          store.putQuestion(step.lease, { step: 'approve', ...approval, humanOnly: true, deferredName: 'ask/approve' })
        )
      )

      expect(yield* humanOnlyOf(asked.id)).toEqual({ humanOnly: true, refusedOperation: null })
      expect(asked.humanOnly).toBe(true)
      expect((yield* agentAnswer(asked.id)).code).toBe('HumanOnly')
    })
  )

  it.live('persists human_only for a verification approval not declared human-only, and refuses an agent answer', () =>
    Effect.gen(function* () {
      const step = yield* agentStep({ task: taskId })

      const asked = yield* run(
        ProgramRunStore.use(store =>
          store.putQuestion(step.lease, {
            step: 'approve-check',
            ...approval,
            verification: { name: 'lint', command: 'bun run lint' },
            deferredName: 'ask/approve-check'
          })
        )
      )

      expect(yield* humanOnlyOf(asked.id)).toEqual({ humanOnly: true, refusedOperation: null })
      expect((yield* agentAnswer(asked.id)).code).toBe('HumanOnly')
    })
  )

  it.live('persists human_only for a declared MCP ask and refuses an agent answer', () =>
    Effect.gen(function* () {
      const step = yield* agentStep({ task: taskId })
      const asked = yield* run(step.ask({ ...approval, humanOnly: true }))

      expect(yield* humanOnlyOf(asked.id)).toEqual({ humanOnly: true, refusedOperation: null })
      expect((yield* agentAnswer(asked.id)).code).toBe('HumanOnly')
    })
  )

  it.live('persists human_only for an MCP ask with split and refuses an agent answer', () =>
    Effect.gen(function* () {
      const step = yield* agentStep({ task: taskId })

      const asked = yield* run(
        step.ask({
          prompt: 'Split?',
          options: [splitAnswer, buildWholeAnswer],
          recommended: splitAnswer,
          recommendationReason: 'The criteria serve two promises.',
          split: [{ title: 'Split one', promise: 'One.', criteria: [criteria[0] ?? ''] }] satisfies SplitEntry[]
        })
      )

      expect(yield* humanOnlyOf(asked.id)).toEqual({ humanOnly: true, refusedOperation: null })
      expect((yield* agentAnswer(asked.id)).code).toBe('HumanOnly')
    })
  )

  it.live('takes a person’s answer to a human-only Question', () =>
    Effect.gen(function* () {
      const step = yield* agentStep({ task: taskId })
      const asked = yield* run(step.ask({ ...approval, humanOnly: true }))

      const answered = yield* run(
        ProgramRunStore.use(store =>
          store.answerQuestion({
            questionId: asked.id,
            value: 'Approve',
            answeredByUserId: ownerId,
            idempotencyKey: createId()
          })
        )
      )

      expect(answered.answer).toMatchObject({ value: 'Approve', answeredByUserId: ownerId })
    })
  )

  it.live(
    'makes an MCP ask human-only, naming the operation, after its Step attempt was refused one with PeopleOnly',
    () =>
      Effect.gen(function* () {
        const refusedStep = yield* agentStep({ task: taskId })
        yield* run(refusedStep.refused('POST /workspaces/:workspaceId/missions/:missionId/updates'))
        yield* run(refusedStep.refused('POST /workspaces/:workspaceId/missions/:missionId/updates'))

        const afterRefusal = yield* run(
          refusedStep.ask({
            prompt: 'May I post the Update?',
            recommended: 'Yes',
            recommendationReason: 'It is drafted.'
          })
        )

        expect(yield* humanOnlyOf(afterRefusal.id)).toEqual({
          humanOnly: true,
          refusedOperation: 'POST /workspaces/:workspaceId/missions/:missionId/updates'
        })
        expect(afterRefusal.refusedOperation).toBe('POST /workspaces/:workspaceId/missions/:missionId/updates')
        expect(afterRefusal.default).toBeUndefined()

        const plainStep = yield* agentStep({ task: taskId })

        const plain = yield* run(
          plainStep.ask({ prompt: 'Which name?', recommended: 'ada', recommendationReason: 'It is the convention.' })
        )

        expect(yield* humanOnlyOf(plain.id)).toEqual({ humanOnly: false, refusedOperation: null })
      })
  )

  it.live('leaves a human-only Question open in a full-auto Run, where a plain Question is answered by default', () =>
    fullAuto(
      Effect.gen(function* () {
        const program = yield* agentStep({ task: taskId, unattended: true })

        const plainProgram = yield* run(
          ProgramRunStore.use(store =>
            store.putQuestion(program.lease, { step: 'plain', ...approval, auto: 'Approve', deferredName: 'ask/plain' })
          )
        )

        const humanProgram = yield* run(
          ProgramRunStore.use(store =>
            store.putQuestion(program.lease, {
              step: 'release',
              ...approval,
              humanOnly: true,
              default: 'Approve',
              auto: 'Approve',
              deferredName: 'ask/release'
            })
          )
        )

        expect(plainProgram.answer).toMatchObject({ value: 'Approve', byAuto: true })
        expect(humanProgram.status).toBe('open')
        expect(humanProgram.answer).toBeUndefined()

        const plainAgent = yield* run((yield* agentStep({ task: taskId, unattended: true })).ask(approval))

        const humanAgent = yield* run(
          (yield* agentStep({ task: taskId, unattended: true })).ask({ ...approval, humanOnly: true })
        )

        expect(plainAgent.answer).toMatchObject({ value: 'Approve', byDefault: true })
        expect(humanAgent.status).toBe('open')
        expect(humanAgent.answer).toBeUndefined()

        yield* run(ProgramRunStore.use(store => store.answerDueDefaults(toDate(wallClockMillis() + 86_400_000))))

        expect((yield* run(RunService.use(service => service.getQuestion(humanProgram.id)))).status).toBe('open')
        expect((yield* run(RunService.use(service => service.getQuestion(humanAgent.id)))).status).toBe('open')
      })
    )
  )
})
