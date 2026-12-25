import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, mintStepCredential } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  notifications,
  organizations,
  questions,
  runnerReplicas,
  runners,
  runs,
  stepAttempts,
  teamDeliverySettings,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTeam } from '@kitman/db/test-tasks'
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
import { RunService, RunServiceLive } from './run.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `questions-refused-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const ownerId = `${id}-owner`

const runnerId = `${id}-runner`

const loopId = `${id}-loop`

const stepCredentialSecret = 'questions-refused-step-secret'

const owner = { actorType: 'human' as const, actorId: ownerId, userId: ownerId, workspaceRole: 'owner' }

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: ownerId, name: ownerId, email: `${ownerId}@example.com` })
  yield* db
    .insert(members)
    .values({ id: `${ownerId}-member`, organizationId: workspaceId, userId: ownerId, role: 'owner', createdAt: now })
  yield* seedTeam(db, { workspaceId, teamId, key: 'QRF' })
  yield* db.insert(teamDeliverySettings).values({ teamId, workspaceId, delivery: 'auto' })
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

contract('Questions of a Step that may ask nobody, against Postgres', () => {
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
            agents: { planner: 'planner' },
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

  /** A full-auto Run nobody attends, whose agent Step may ask nobody. */
  const refusingStep = Effect.gen(function* () {
    const admitted = yield* run(
      ProgramRunStore.use(store =>
        store.admit({
          workspaceId,
          teamId,
          loop: loopId,
          input: {},
          actor: { actorType: 'human', actorId: ownerId },
          requestedByUserId: ownerId
        })
      )
    )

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
            teamIds: [teamId],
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
          step: 'plan',
          deferredName: 'agent_work/plan',
          role: 'planner',
          agentId: 'planner',
          prompt: 'Plan',
          outputSchema: { type: 'object' },
          questions: 'refuse'
        })
      )
    )

    const step = yield* run(
      ProgramRunStore.use(store =>
        store.claimAgentStep({
          workspaceId,
          pool: 'io',
          teamIds: [teamId],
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

    return { runId: admitted.id, lease, stepAttemptId, credential }
  })

  const told = (runId: string) =>
    run(
      KitmanDb.use(db =>
        Effect.all({
          questions: db.select().from(questions).where(eq(questions.runId, runId)),
          notifications: db.select().from(notifications).where(eq(notifications.subjectId, runId))
        })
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

  it.live('records the refusal on the Step attempt it launches', () =>
    Effect.gen(function* () {
      const step = yield* refusingStep

      const [attempt] = yield* run(
        KitmanDb.use(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, step.stepAttemptId)))
      )

      expect(attempt?.launchJson?.questions).toBe('refuse')
    })
  )

  it.live(
    "refuses the agent's MCP ask with NeedsDecision before any Question, answer or notice, and fails the Step",
    () =>
      Effect.gen(function* () {
        const step = yield* refusingStep

        const refused = yield* refusal(
          RunService.use(service =>
            service.askFromStep === undefined
              ? Effect.die('askFromStep is not available')
              : service.askFromStep({
                  attemptId: step.stepAttemptId,
                  credential: step.credential,
                  secret: stepCredentialSecret,
                  prompt: 'Which identity provider?',
                  options: ['Okta', 'Entra'],
                  recommended: 'Okta',
                  recommendationReason: 'The admins use it.'
                })
          )
        )

        expect(refused).toEqual({ code: 'needs_decision', message: 'NeedsDecision: Which identity provider?' })
        expect(yield* told(step.runId)).toEqual({ questions: [], notifications: [] })

        const [attempt] = yield* run(
          KitmanDb.use(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, step.stepAttemptId)))
        )

        expect(attempt).toMatchObject({ status: 'failed', failureSummary: 'NeedsDecision: Which identity provider?' })
      })
  )

  it.live('fails, instead of asking a person, an agent whose Output Kitman refuses after its repair', () =>
    Effect.gen(function* () {
      const step = yield* refusingStep

      yield* run(
        RunService.use(
          service =>
            service.recordStepBrief?.({
              attemptId: step.stepAttemptId,
              brief: {
                stepAttemptId: step.stepAttemptId,
                harness: 'pi',
                prompt: 'Plan',
                outputSchema: { type: 'object', required: ['plan'], properties: { plan: { type: 'string' } } }
              }
            }) ?? Effect.die('recordStepBrief is not available')
        )
      )

      const submitted = () =>
        run(
          RunService.use(service =>
            service.submitStepOutput === undefined
              ? Effect.die('submitStepOutput is not available')
              : service.submitStepOutput({
                  attemptId: step.stepAttemptId,
                  credential: step.credential,
                  secret: stepCredentialSecret,
                  output: {}
                })
          )
        )

      expect(yield* submitted()).toMatchObject({ status: 'rejected' })
      expect(yield* submitted()).toMatchObject({ status: 'failed' })
      expect(yield* told(step.runId)).toEqual({ questions: [], notifications: [] })

      const [attempt] = yield* run(
        KitmanDb.use(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, step.stepAttemptId)))
      )

      expect(attempt?.status).toBe('failed')
    })
  )

  it.live('refuses a program ask with NeedsDecision before full auto, a default or a notice could take it', () =>
    Effect.gen(function* () {
      const step = yield* refusingStep

      const refused = yield* refusal(
        ProgramRunStore.use(store =>
          store.putQuestion(step.lease, {
            step: 'next',
            prompt: 'What next?',
            options: ['File', 'Finish'],
            recommended: 'File',
            recommendationReason: 'Filing keeps the plan.',
            default: 'File',
            auto: 'File',
            unattendedAuto: 'File',
            deferredName: 'answer/next',
            questions: 'refuse'
          })
        )
      )

      expect(refused).toEqual({ code: 'needs_decision', message: 'NeedsDecision: What next?' })
      expect(yield* told(step.runId)).toEqual({ questions: [], notifications: [] })
    })
  )
})
