import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId, journalSuccess, SimilarInput, SimilarResult } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  organizations,
  runnerReplicas,
  runners,
  runs,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { MissionGate, TaskCommands, TaskRepository, TeamCommands } from '@kitman/tasks/application'
import { TeamId, TeamKey, UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import {
  defineLoop,
  similar,
  SimilarStep,
  StepFailed,
  testLoop,
  type SimilarResult as SimilarResultType
} from '@kitman-sh/sdk/loop'
import { executeLoop, hostStepImplementations, loopWorkflow } from '@kitman-sh/sdk/loop/internal'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { WorkflowEngine } from 'effect/workflow'
import { KitmanDb, KitmanDbLive } from '../db'
import { deployedLoop } from '../deployed-loop.test-support'
import { ApplicationError } from '../errors'
import { journaledSimilarRefs, ProgramRunStore, ProgramRunStoreLive, type ProgramLease } from '../program-run.store'
import { makeSimilarKindRegistry, makeSimilarService, SimilarService } from '../similar'
import { makeTaskSimilarHandler } from '../similar-task'
import { TaskEventAdmissionLive } from '../task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `prsim-${process.pid}-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const cursorSecret = 'test-program-run-similar-secret-0123456789'

const randomTeamKey = (lead: string) =>
  TeamKey.make(
    `${lead}${createId()
      .slice(0, 4)
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, 'X')}`
  )

const findSimilarLoop = defineLoop({
  id: 'find-similar',
  title: 'Find similar',
  input: Schema.Struct({
    seedTaskId: Schema.String
  }),
  output: SimilarResult,
  agents: {},
  checkout: 'none',
  capabilities: [],
  run: ({ seedTaskId }) =>
    similar('find-dupes', {
      scope: 'workspace',
      to: { kind: 'task', id: seedTaskId },
      kinds: ['task']
    })
})

describe('SimilarStep SDK contract (AC 5)', () => {
  it('uses @kitman/core SimilarInput and SimilarResult directly as its schemas', () => {
    expect(SimilarStep.id).toBe('similar')
    expect(SimilarStep.kind).toBe('similar')
    expect(SimilarStep.capability).toBeUndefined()
    expect(SimilarStep.request).toBe(SimilarInput)
    expect(SimilarStep.result).toBe(SimilarResult)
  })
})

contract('similar() host step on real Postgres (KIT-884)', () => {
  let spyCalls = 0

  let directFind:
    | ((input: Parameters<SimilarService['Service']['find']>[0]) => Effect.Effect<SimilarResultType, Error>)
    | undefined

  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const notifications = NotificationsPgLive.pipe(Layer.provide(client))
  const admission = TaskEventAdmissionLive.pipe(Layer.provide(Layer.merge(database, notifications)))
  const tasksLayer = TasksLive.pipe(Layer.provide(admission), Layer.provideMerge(client))

  const realSimilarLayer = Layer.effect(
    SimilarService,
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const tasks = yield* TaskRepository

      const real = makeSimilarService({
        db,
        registry: makeSimilarKindRegistry([makeTaskSimilarHandler({ db, tasks })]),
        embeddingStore: {
          nearest: () => Effect.succeed({ slices: [], exhausted: true, cursor: undefined }),
          replaceSlices: () => Effect.void,
          deleteSource: () => Effect.void,
          retarget: () => Effect.succeed(0)
        },
        queryEmbedding: {
          embed: () => Effect.succeed({ ok: false as const, reason: 'no_embedder' as const })
        },
        cursorSecret
      })

      directFind = real.find

      return SimilarService.of({
        find: input =>
          Effect.suspend(() => {
            spyCalls += 1

            return real.find(input)
          }),
        recordClick: real.recordClick
      })
    })
  ).pipe(Layer.provide(Layer.mergeAll(database, tasksLayer)))

  const encodeSimilarJson = (page: SimilarResultType) => Schema.encodeEffect(Schema.toCodecJson(SimilarResult))(page)

  // SAFETY: findSimilarLoop calls only the `similar` host step, never MissionGate.
  const missionGateStub = Layer.succeed(MissionGate, {
    check: () => Effect.void
  } as never)

  const programRunStoreLayer = ProgramRunStoreLive.pipe(
    Layer.provide(Layer.mergeAll(database, tasksLayer, notifications, missionGateStub, realSimilarLayer))
  )

  const appLayer = Layer.mergeAll(database, client, tasksLayer, realSimilarLayer, programRunStoreLayer)
  const runtime = ManagedRuntime.make(appLayer)

  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      KitmanDb | TaskCommands | TeamCommands | TaskRepository | SimilarService | ProgramRunStore
    >
  ) => Effect.promise(() => runtime.runPromise(effect))

  afterAll(() => runtime.dispose())

  const setupFixture = (label: string) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const teamCommands = yield* TeamCommands
      const taskCommands = yield* TaskCommands
      const store = yield* ProgramRunStore
      const now = toDate(wallClockMillis())
      const workspaceId = `${prefix}-ws-${label}-${createId().slice(0, 5)}`
      const ada = `${workspaceId}-ada`
      const grace = `${workspaceId}-grace`
      const loopId = `${workspaceId}-loop`
      const runnerId = `${workspaceId}-runner`
      const replicaId = `${workspaceId}-replica`
      const hostId = `${workspaceId}-host`
      const agentId = `${workspaceId}-agent`

      yield* db.insert(organizations).values({
        id: workspaceId,
        name: `WS ${label}`,
        slug: workspaceId,
        createdAt: now
      })

      for (const userId of [ada, grace]) {
        yield* db.insert(users).values({
          id: userId,
          name: userId,
          email: `${userId}@example.test`,
          emailVerified: true,
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(members).values({
          id: `${userId}-mem`,
          organizationId: workspaceId,
          userId,
          role: userId === ada ? 'member' : 'owner',
          createdAt: now
        })
      }

      const graceActor: Actor = { type: 'human', id: UserId.make(grace) }

      const publicTeam = yield* teamCommands.create({
        workspaceId,
        name: `Public ${label}`,
        key: randomTeamKey('P'),
        creator: UserId.make(grace),
        actor: graceActor
      })

      const privateTeam = yield* teamCommands.create({
        workspaceId,
        name: `Private ${label}`,
        key: randomTeamKey('S'),
        creator: UserId.make(grace),
        actor: graceActor
      })

      yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeam.id))

      yield* db.insert(teamMembers).values({
        id: `${publicTeam.id}-${ada}`,
        teamId: publicTeam.id,
        userId: ada,
        createdAt: now
      })

      yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now })
      yield* db.insert(agents).values({
        id: agentId,
        name: agentId,
        hostId,
        mode: 'autonomous',
        publicKey: '{}',
        metadata: encodeJsonStringSync({ workspaceId, runnerId }),
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runners).values({
        id: runnerId,
        workspaceId,
        agentIdentityId: agentId,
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
          resourceLimits: {},
          profile: true
        },
        lastHeartbeatAt: now,
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runnerReplicas).values({
        id: replicaId,
        workspaceId,
        runnerId,
        name: replicaId,
        status: 'active' as const,
        healthStatus: 'healthy' as const,
        drainState: 'accepting' as const,
        capacityJson: { ioConcurrency: 2, computeConcurrency: 2 },
        lastHeartbeatAt: now,
        createdAt: now,
        updatedAt: now
      })

      yield* deployedLoop({
        workspaceId,
        digest: digestSha256(loopId, 'hex'),
        loopSlug: loopId,
        manifest: {
          id: loopId,
          capabilities: [],
          checkout: 'none'
        },
        bundle: 'similar-test'
      })

      const seedTask = yield* taskCommands.create({
        workspaceId,
        teamId: TeamId.make(publicTeam.id),
        title: 'Retry payment webhook timeout handler',
        description: 'Deduplicate webhook timeout retries for billing invoices',
        origin: { kind: 'manual' },
        actor: graceActor
      })

      const readableTask = yield* taskCommands.create({
        workspaceId,
        teamId: TeamId.make(publicTeam.id),
        title: 'Payment webhook retry backoff logic',
        description: 'Invoice billing webhook retries on timeout',
        origin: { kind: 'manual' },
        actor: graceActor
      })

      const privateTask = yield* taskCommands.create({
        workspaceId,
        teamId: TeamId.make(privateTeam.id),
        title: 'Retry payment webhook timeout handler duplicate',
        description: 'Exact private duplicate webhook timeout retry for billing invoices',
        origin: { kind: 'manual' },
        actor: graceActor
      })

      const admitAndClaim = (userId: string) =>
        Effect.gen(function* () {
          const admitted = yield* store.admit({
            workspaceId,
            teamId: publicTeam.id,
            loop: loopId,
            input: {},
            actor: { actorType: 'human', actorId: userId },
            requestedByUserId: userId
          })

          const claimed = yield* store.claimOrchestration({
            workspaceId,
            teamIds: [publicTeam.id],
            runnerId,
            runnerReplicaId: replicaId,
            capacitySlot: 'slot-1',
            idempotencyKey: createId(),
            leaseDurationSeconds: 60
          })

          if (claimed === undefined || claimed.runId !== admitted.id) {
            return yield* Effect.die(`Expected to claim orchestration for ${admitted.id}`)
          }

          const lease: ProgramLease = {
            workUnitId: claimed.id,
            leaseOwnerId: claimed.lease.leaseOwnerId,
            runnerReplicaId: claimed.lease.runnerReplicaId,
            leaseId: claimed.lease.leaseId,
            attempt: claimed.lease.attempt,
            fencingToken: claimed.lease.fencingToken,
            capacitySlot: claimed.lease.capacitySlot
          }

          return { runId: admitted.id, lease }
        })

      return {
        db,
        taskCommands,
        store,
        workspaceId,
        ada,
        grace,
        graceActor,
        publicTeamId: publicTeam.id,
        privateTeamId: privateTeam.id,
        seedTask,
        readableTask,
        privateTask,
        admitAndClaim
      }
    })

  /** Executes a Loop once through `executeLoop` with a real `store.similar` + `store.recordActivity` journal. */
  const runWithRealSimilar = (lease: ProgramLease, store: ProgramRunStore['Service'], seedTaskId: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const workflow = loopWorkflow(findSimilarLoop)

        const baseSteps = hostStepImplementations(
          step => () => Effect.fail(new StepFailed({ step: step.id, reason: 'unexpected host step' }))
        )

        const execute = executeLoop(findSimilarLoop, {
          // SAFETY: findSimilarLoop takes only `similar`; no LoopHost method is called.
          host: {
            startAgentStep: () => Effect.die('unused'),
            startVerification: () => Effect.die('unused'),
            putQuestion: () => Effect.die('unused'),
            awaitEvent: () => Effect.die('unused'),
            claimResource: () => Effect.die('unused'),
            releaseResource: () => Effect.die('unused'),
            stopLaunches: () => Effect.die('unused'),
            startCommand: () => Effect.die('unused'),
            startDeploy: () => Effect.die('unused'),
            startVersions: () => Effect.die('unused'),
            startCompare: () => Effect.die('unused'),
            startProfileChange: () => Effect.die('unused'),
            startReleaseBuild: () => Effect.die('unused'),
            startTrain: () => Effect.die('unused'),
            readProfile: () => Effect.die('unused'),
            resolveRevisions: () => Effect.die('unused'),
            recordMeasure: () => Effect.die('unused')
          } as never,
          hostSteps: {
            ...baseSteps,
            similar: (request, step) =>
              store.similar(lease, { step, input: request }).pipe(
                Effect.tap(page =>
                  Effect.flatMap(encodeSimilarJson(page), encoded =>
                    store.recordActivity(lease, {
                      name: SimilarStep.journalName(step),
                      attempt: 1,
                      exit: journalSuccess(encoded)
                    })
                  )
                ),
                Effect.mapError(error => new StepFailed({ step, reason: error.message }))
              )
          },
          granted: new Set(),
          // SAFETY: findSimilarLoop does not read RunContext.
          context: {} as never
        })

        return yield* workflow
          .execute({ input: { seedTaskId } })
          .pipe(Effect.provide(workflow.toLayer(execute).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))))
      })
    )

  it.effect(
    'authorizes like similar(), replays without re-calling, fences stale lease, and exposes journaledSimilarRefs (AC 1-4)',
    () =>
      run(
        Effect.gen(function* () {
          const fx = yield* setupFixture('all-acs')
          const run1 = yield* fx.admitAndClaim(fx.ada)
          const run2 = yield* fx.admitAndClaim(fx.ada)

          if (directFind === undefined) return yield* Effect.die('SimilarService not initialized')

          // Sanity check: grace (member of private team) DOES see the private task via similar().
          const graceDirect = yield* Effect.provideService(
            directFind({
              workspaceId: fx.workspaceId,
              actor: { actorType: 'human', actorId: fx.grace },
              scope: 'workspace',
              to: { kind: 'task', id: fx.seedTask.id },
              kinds: ['task']
            }),
            TeamReader,
            { person: fx.grace }
          )

          expect(graceDirect.items.map(item => item.id)).toContain(fx.privateTask.id)

          // Direct baseline under ada's actor and TeamReader (without incrementing spy).
          const adaDirect = yield* Effect.provideService(
            directFind({
              workspaceId: fx.workspaceId,
              actor: { actorType: 'human', actorId: fx.ada },
              scope: 'workspace',
              to: { kind: 'task', id: fx.seedTask.id },
              kinds: ['task']
            }),
            TeamReader,
            { person: fx.ada }
          )

          expect(adaDirect.items.map(item => item.id)).toContain(fx.readableTask.id)
          expect(adaDirect.items.map(item => item.id)).not.toContain(fx.privateTask.id)

          // AC 1: Executing the Loop with the real store.similar() returns the exact authorized page with no score.
          spyCalls = 0
          const loopResult = yield* runWithRealSimilar(run1.lease, fx.store, fx.seedTask.id)

          expect(loopResult).toEqual(adaDirect)
          expect(spyCalls).toBe(1)
          expect(loopResult.items.map(item => item.id)).not.toContain(fx.privateTask.id)

          for (const item of loopResult.items) {
            expect('score' in item).toBe(false)
          }

          // AC 1 (testLoop): A testLoop program calling similar() returns the ranked references and replays from journal.
          const firstTestLoop = yield* testLoop(findSimilarLoop, {
            input: { seedTaskId: fx.seedTask.id },
            hostSteps: { 'find-dupes': yield* encodeSimilarJson(adaDirect) }
          })

          expect(firstTestLoop.result).toEqual(Exit.succeed(adaDirect))
          expect(firstTestLoop.activities).toEqual([SimilarStep.journalName('find-dupes')])

          // AC 4: journaledSimilarRefs returns Run 1's journaled refs, and [] for Run 2 or unknown step.
          const refsRun1 = yield* journaledSimilarRefs(run1.runId, 'find-dupes')
          const refsRun1Store = yield* fx.store.journaledSimilarRefs(run1.runId, 'find-dupes')
          const refsRun2 = yield* journaledSimilarRefs(run2.runId, 'find-dupes')
          const refsMissing = yield* journaledSimilarRefs(run1.runId, 'other-step')

          expect(refsRun1).toEqual(adaDirect.items)
          expect(refsRun1Store).toEqual(adaDirect.items)
          expect(refsRun2).toEqual([])
          expect(refsMissing).toEqual([])

          // Mutate ranking by adding a much closer readable task in the public team.
          const newerBetterTask = yield* fx.taskCommands.create({
            workspaceId: fx.workspaceId,
            teamId: TeamId.make(fx.publicTeamId),
            title: 'Retry payment webhook timeout handler exact match',
            description: 'Deduplicate webhook timeout retries for billing invoices exact match',
            origin: { kind: 'manual' },
            actor: fx.graceActor
          })

          const adaAfterChange = yield* Effect.provideService(
            directFind({
              workspaceId: fx.workspaceId,
              actor: { actorType: 'human', actorId: fx.ada },
              scope: 'workspace',
              to: { kind: 'task', id: fx.seedTask.id },
              kinds: ['task']
            }),
            TeamReader,
            { person: fx.ada }
          )

          expect(adaAfterChange.items.map(item => item.id)).toContain(newerBetterTask.id)

          // AC 2a: Replaying testLoop with the recorded journal returns the original page and executes nothing again.
          const replayedTestLoop = yield* testLoop(findSimilarLoop, {
            input: { seedTaskId: fx.seedTask.id },
            journal: firstTestLoop.journal,
            hostSteps: { 'find-dupes': yield* encodeSimilarJson(adaAfterChange) }
          })

          expect(replayedTestLoop.result).toEqual(Exit.succeed(adaDirect))
          expect(replayedTestLoop.activities).toEqual([])

          // AC 2b: Calling store.similar() directly after journal row exists returns the journaled page without calling similar().
          const replayedDirect = yield* fx.store.similar(run1.lease, {
            step: 'find-dupes',
            input: {
              scope: 'workspace',
              to: { kind: 'task', id: fx.seedTask.id },
              kinds: ['task']
            }
          })

          expect(replayedDirect).toEqual(adaDirect)
          expect(spyCalls).toBe(1)

          // AC 3: Stale lease is refused exactly as storeArtifact refuses it, without calling similar().
          const staleLease: ProgramLease = { ...run1.lease, fencingToken: `${run1.lease.fencingToken}-stale` }

          const artifactError = yield* Effect.flip(
            fx.store.storeArtifact(staleLease, { step: 'art', kind: 'plan', title: 'T', text: 'body' })
          )

          const similarError = yield* Effect.flip(
            fx.store.similar(staleLease, {
              step: 'after-loss',
              input: {
                scope: 'workspace',
                to: { kind: 'task', id: fx.seedTask.id },
                kinds: ['task']
              }
            })
          )

          expect(similarError).toBeInstanceOf(ApplicationError)
          expect(artifactError).toBeInstanceOf(ApplicationError)

          if (similarError instanceof ApplicationError && artifactError instanceof ApplicationError) {
            expect(Option.some(similarError.code)).toEqual(Option.some(artifactError.code))
            expect(similarError.code).toBe('stale_lease')
          }

          expect(spyCalls).toBe(1)

          // Fail closed when a Run has no requester.
          yield* fx.db
            .update(runs)
            .set({
              triggerJson: {
                event: 'manual.requested',
                eventId: createId(),
                occurredAt: toDate(wallClockMillis()).toISOString(),
                metadata: {}
              }
            })
            .where(eq(runs.id, run2.runId))

          const noPersonError = yield* Effect.flip(
            fx.store.similar(run2.lease, {
              step: 'no-person',
              input: {
                scope: 'workspace',
                to: { kind: 'task', id: fx.seedTask.id },
                kinds: ['task']
              }
            })
          )

          expect(noPersonError).toBeInstanceOf(ApplicationError)

          if (noPersonError instanceof ApplicationError) {
            expect(noPersonError.code).toBe('no_person')
          }

          expect(spyCalls).toBe(1)
        })
      )
  )
})
