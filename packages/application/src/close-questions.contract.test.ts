import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, JournalQuestionClosed, journalFailure } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  events,
  members,
  organizations,
  questions,
  runJournalDeferreds,
  runnerReplicas,
  runners,
  runs,
  stepAttempts,
  users,
  workUnits
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Path from 'effect/Path'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { makeLocalObjectStorage, ObjectStorage } from './object-storage'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { RunService, RunServiceLive } from './run.service'
import { mintStepCredential } from '@kitman/core/step-brief'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const workspaceId = `close-questions-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const notifications = NotificationsPgLive.pipe(Layer.provide(client))

const admission = TaskEventAdmissionLive.pipe(Layer.provide(Layer.merge(database, notifications)))

const objects = Layer.effect(ObjectStorage)(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-close-questions-' })

    return makeLocalObjectStorage(fs, yield* Path.Path, { baseUrl: 'http://localhost:3000', rootDir, maxBytes: 1024 })
  })
).pipe(Layer.provide(BunServices.layer))

const runtime = ManagedRuntime.make(
  Layer.provideMerge(
    Layer.mergeAll(ProgramRunStoreLive, RunServiceLive),
    Layer.mergeAll(database, TasksLive.pipe(Layer.provide(admission)), notifications, objects)
  ).pipe(Layer.provideMerge(client))
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

const ada = UserId.make(`${workspaceId}-ada`)

const actor: Actor = { type: 'human', id: ada }

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: ada, name: 'Ada', email: `${ada}@example.com` })
  yield* db.insert(members).values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, createdAt: now })
  yield* db.insert(agentHosts).values({
    id: `${workspaceId}-host`,
    name: `${workspaceId}-host`,
    status: 'active',
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(agents).values({
    id: `${workspaceId}-runner-identity`,
    name: `${workspaceId}-runner`,
    hostId: `${workspaceId}-host`,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId, runnerId: `${workspaceId}-runner` }),
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: `${workspaceId}-runner`,
    workspaceId,
    agentIdentityId: `${workspaceId}-runner-identity`,
    scopeKind: 'workspace',
    teamAccessMode: 'all',
    name: `${workspaceId}-runner`,
    status: 'active',
    capabilitiesJson: {
      harnesses: [],
      configWriters: [],
      sandboxBackends: [],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: [],
      resourceLimits: {},
      profile: true
    },
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runnerReplicas).values({
    id: `${workspaceId}-replica`,
    workspaceId,
    runnerId: `${workspaceId}-runner`,
    name: 'replica',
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
    digest: digestSha256(`${workspaceId}:build`, 'hex'),
    loopSlug: 'build',
    manifest: {
      id: 'build',
      capabilities: ['ask', 'agent_work'],
      checkout: 'none',
      input: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] },
      intent: 'task'
    },
    bundle: 'build'
  })

  return yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name: 'Closers', member: ada, actor })
})

let team: Effect.Success<typeof seed>

const makeTask = (title: string) =>
  Effect.flatMap(TaskCommands, tasks =>
    tasks.create({
      workspaceId,
      teamId: team.id,
      title,
      acceptanceCriteria: ['Done'],
      origin: { kind: 'manual' },
      actor
    })
  )

const admitBuild = (taskId: string) =>
  Effect.flatMap(ProgramRunStore, store =>
    store.admit({
      workspaceId,
      teamId: team.id,
      loop: 'build',
      input: { taskId },
      actor: { actorType: 'human', actorId: ada },
      requestedByUserId: ada,
      taskId
    })
  )

const questionOf = (id: string) =>
  Effect.flatMap(KitmanDb, db =>
    db
      .select({ status: questions.status, closedBecause: questions.closedBecause, resolvedAt: questions.resolvedAt })
      .from(questions)
      .where(eq(questions.id, id))
      .pipe(Effect.map(([row]) => row))
  )

const claimBuild = (runId: string) =>
  Effect.flatMap(ProgramRunStore, store =>
    store.claimOrchestration({
      workspaceId,
      teamIds: [team.id],
      runnerId: `${workspaceId}-runner`,
      runnerReplicaId: `${workspaceId}-replica`,
      capacitySlot: runId,
      idempotencyKey: createId(),
      leaseDurationSeconds: 60
    })
  ).pipe(
    Effect.flatMap(claimed =>
      claimed !== undefined && claimed.runId === runId
        ? Effect.succeed({
            workUnitId: claimed.id,
            leaseId: claimed.lease.leaseId,
            leaseOwnerId: claimed.lease.leaseOwnerId,
            runnerReplicaId: claimed.lease.runnerReplicaId,
            attempt: claimed.lease.attempt,
            fencingToken: claimed.lease.fencingToken,
            capacitySlot: claimed.lease.capacitySlot
          })
        : Effect.die(`Expected to claim ${runId}, got ${claimed === undefined ? 'undefined' : claimed.runId}`)
    )
  )

contract('Closing Questions as no_longer_needed', () => {
  beforeAll(() => runtime.runPromise(seed.pipe(Effect.tap(created => Effect.sync(() => (team = created))))))
  afterAll(() => runtime.dispose())

  it.live('stopping a Run closes its open Question with run_ended in the same transaction', () =>
    run(
      Effect.gen(function* () {
        const task = yield* makeTask('Stop closes questions')
        const build = yield* admitBuild(task.id)
        const lease = yield* claimBuild(build.id)

        const opened = yield* Effect.flatMap(ProgramRunStore, store =>
          store.openQuestion(lease, 'deploy', {
            prompt: 'Deploy now?',
            options: ['Yes', 'No'],
            recommended: 'Yes',
            recommendationReason: 'Checks passed.'
          })
        )

        yield* Effect.flatMap(ProgramRunStore, store => store.stop(build.id, 'Stopped by test', ada))

        const [storedRun] = yield* Effect.flatMap(KitmanDb, db =>
          db.select({ status: runs.status }).from(runs).where(eq(runs.id, build.id))
        )

        expect(storedRun?.status).toBe('canceled')
        expect(yield* questionOf(opened.questionId)).toMatchObject({
          status: 'no_longer_needed',
          closedBecause: 'run_ended'
        })

        const settled = yield* Effect.flatMap(KitmanDb, db =>
          db
            .select({ payload: events.payloadJson })
            .from(events)
            .where(and(eq(events.eventType, 'question.settled'), eq(events.workspaceId, workspaceId)))
        )

        expect(settled.map(row => row.payload)).toContainEqual({
          questionId: opened.questionId,
          runId: build.id,
          name: 'deploy',
          status: 'no_longer_needed',
          closedBecause: 'run_ended'
        })
      })
    )
  )

  it.live(
    'starting a new Build on a Task closes open Questions of earlier unsettled Builds on that Task with run_replaced and leaves other Tasks open',
    () =>
      run(
        Effect.gen(function* () {
          const taskA = yield* makeTask('Task A')
          const taskB = yield* makeTask('Task B')

          const buildA1 = yield* admitBuild(taskA.id)
          const leaseA1 = yield* claimBuild(buildA1.id)

          const questionA1 = yield* Effect.flatMap(ProgramRunStore, store =>
            store.putQuestion(leaseA1, {
              step: 'confirm-a',
              deferredName: 'ask/confirm-a',
              prompt: 'Proceed with A?',
              options: ['Yes', 'No'],
              recommended: 'Yes',
              recommendationReason: 'Ready.'
            })
          )

          const buildB1 = yield* admitBuild(taskB.id)
          const leaseB1 = yield* claimBuild(buildB1.id)

          const questionB1 = yield* Effect.flatMap(ProgramRunStore, store =>
            store.putQuestion(leaseB1, {
              step: 'confirm-b',
              deferredName: 'ask/confirm-b',
              prompt: 'Proceed with B?',
              options: ['Yes', 'No'],
              recommended: 'Yes',
              recommendationReason: 'Ready.'
            })
          )

          // Starting a second top-level Build on Task A replaces buildA1's open Question only.
          yield* admitBuild(taskA.id)

          expect(yield* questionOf(questionA1.id)).toMatchObject({
            status: 'no_longer_needed',
            closedBecause: 'run_replaced'
          })
          expect(yield* questionOf(questionB1.id)).toMatchObject({
            status: 'open',
            closedBecause: null
          })

          const [deferredA1] = yield* Effect.flatMap(KitmanDb, db =>
            db
              .select({ exit: runJournalDeferreds.exitJson })
              .from(runJournalDeferreds)
              .where(and(eq(runJournalDeferreds.runId, buildA1.id), eq(runJournalDeferreds.name, 'ask/confirm-a')))
          )

          expect(deferredA1?.exit).toEqual(
            journalFailure(JournalQuestionClosed.make({ step: 'confirm-a', closedBecause: 'run_replaced' }))
          )
        })
      )
  )

  it.live('agent withdrawStepQuestion closes its own Question and refuses another Run’s Question', () =>
    run(
      Effect.gen(function* () {
        const taskA = yield* makeTask('Agent task A')
        const taskB = yield* makeTask('Agent task B')
        const buildA = yield* admitBuild(taskA.id)
        const buildB = yield* admitBuild(taskB.id)
        const db = yield* KitmanDb
        const now = toDate(wallClockMillis())
        const secret = 'test-step-secret'

        const makeAttempt = (runId: string) =>
          Effect.gen(function* () {
            const attemptId = createId()
            const leaseId = createId()
            const fencingToken = '1'

            yield* db.insert(stepAttempts).values({
              id: attemptId,
              workspaceId,
              teamId: team.id,
              runId,
              stepKey: 'implement',
              sequence: 1,
              required: false,
              outputRejections: 0,
              reviewEvidenceJson: [],
              attempt: 1,
              status: 'waiting',
              inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
              executionJson: { agent: { id: 'builder' }, metadata: {} },
              checkout: 'none',
              deferredName: 'agent_work/implement',
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(workUnits).values({
              id: attemptId,
              workspaceId,
              teamId: team.id,
              runId,
              kind: 'agent_step',
              status: 'active',
              leaseId,
              leaseOwnerId: `${workspaceId}-runner`,
              fencingToken,
              leaseExpiresAt: toDate(wallClockMillis() + 60_000),
              lastHeartbeatAt: now,
              createdAt: now,
              updatedAt: now
            })

            return {
              attemptId,
              credential: mintStepCredential(secret, { stepAttemptId: attemptId, leaseId, fencingToken }),
              secret
            }
          })

        const stepA = yield* makeAttempt(buildA.id)
        const stepB = yield* makeAttempt(buildB.id)
        const runService = yield* RunService

        if (runService.askFromStep === undefined || runService.withdrawStepQuestion === undefined)
          return yield* Effect.die('step question operations missing')

        const askedA = yield* runService.askFromStep({
          ...stepA,
          prompt: 'Keep helper?',
          options: ['Yes', 'No'],
          recommended: 'Yes',
          recommendationReason: 'Cleaner.'
        })

        const refused = yield* Effect.flip(runService.withdrawStepQuestion({ ...stepB, questionId: askedA.id }))

        expect(refused).toMatchObject({ code: 'not_found' })
        expect(yield* questionOf(askedA.id)).toMatchObject({ status: 'open', closedBecause: null })

        const withdrawn = yield* runService.withdrawStepQuestion({ ...stepA, questionId: askedA.id })

        expect(withdrawn).toMatchObject({ id: askedA.id, status: 'no_longer_needed', closedBecause: 'withdrawn' })
      })
    )
  )
})
