import { beforeAll, beforeEach, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agentRules,
  agents,
  classifiers,
  members,
  organizations,
  runClassifications,
  runnerHarnessHolds,
  runnerReplicas,
  runners,
  runs,
  stepAttempts,
  users
} from '@kitman/db'
import { seedTask } from '@kitman/db/test-tasks'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { createAgentRule } from './agent-rule'
import { createClassifier } from './classifier'
import { deployedLoop } from './deployed-loop.test-support'
import { KitmanDb } from './db'
import { createExperiment, startExperiment, stopExperiment } from './experiment'
import { createModelProfile } from './model-profile'
import { settleAgentStep, type AgentStepResult } from './program-journal'
import { holdHarness } from './program-run/agent-steps'
import { ProgramRunStore } from './program-run.store'
import { contract, createProgramRunHarness, withDb } from './program-run.store.test-support'
import { classifierStepPrefix } from './run-classifications'

const { id, workspaceId, teamId, run } = createProgramRunHarness('classification-wait')

const userId = `${id}-user`

const hostId = `${id}-host`

const now = toDate(wallClockMillis())

let taskNumber = 0

const requireValue = <T>(value: T | undefined | null, label: string): T => {
  if (value === undefined || value === null) throw new Error(`Expected ${label} to be defined`)

  return value
}

const settleAttempt = (attempt: typeof stepAttempts.$inferSelect, outcome: AgentStepResult, at: Date = now) =>
  run(Effect.flatMap(KitmanDb, db => db.transaction(tx => settleAgentStep(tx, attempt, outcome, at))))

const seedRunner = (options: {
  readonly runnerId: string
  readonly toollessMode?: boolean
  readonly harnesses?: readonly string[]
  readonly toollessHarnesses?: readonly string[]
  readonly sandboxBackends?: readonly string[]
}) =>
  run(
    withDb(db =>
      Effect.gen(function* () {
        const agentIdentityId = `${options.runnerId}-agent`
        const harnesses = options.harnesses ?? ['claude', 'pi']

        yield* db
          .insert(agents)
          .values({
            id: agentIdentityId,
            name: options.runnerId,
            hostId,
            mode: 'autonomous',
            publicKey: '{}',
            metadata: encodeJsonStringSync({ workspaceId, runnerId: options.runnerId }),
            createdAt: now,
            updatedAt: now
          })
          .onConflictDoNothing()

        yield* db
          .insert(runners)
          .values({
            id: options.runnerId,
            workspaceId,
            agentIdentityId,
            scopeKind: 'workspace',
            teamAccessMode: 'all',
            scopeTeamId: null,
            ownerUserId: null,
            name: options.runnerId,
            status: 'active',
            capabilitiesJson: {
              harnesses: [...harnesses],
              configWriters: [],
              sandboxBackends: [...(options.sandboxBackends ?? ['srt'])],
              deliveryTools: [],
              bun: { available: true },
              secretProviderTypes: [],
              resourceLimits: {},
              ...(options.toollessMode === false
                ? undefined
                : { toollessMode: true, toollessHarnesses: [...(options.toollessHarnesses ?? harnesses)] })
            },
            lastHeartbeatAt: now,
            createdAt: now,
            updatedAt: now
          })
          .onConflictDoNothing()

        yield* db
          .insert(runnerReplicas)
          .values({
            id: `${options.runnerId}-replica`,
            runnerId: options.runnerId,
            workspaceId,
            name: options.runnerId,
            status: 'active',
            healthStatus: 'healthy',
            drainState: 'accepting',
            capacityJson: {},
            lastHeartbeatAt: now,
            createdAt: now,
            updatedAt: now
          })
          .onConflictDoNothing()
      })
    )
  )

const claimStep = (
  runnerId: string,
  options: {
    readonly harnesses?: readonly string[]
    readonly toollessMode?: boolean
    readonly toollessHarnesses?: readonly string[]
  } = {}
) =>
  run(
    Effect.flatMap(ProgramRunStore, store =>
      store.claimAgentStep({
        runnerId,
        runnerReplicaId: `${runnerId}-replica`,
        workspaceId,
        teamIds: [teamId],
        everyTeam: true,
        wholeWorkspace: true,
        pool: 'io',
        idempotencyKey: createId(),
        leaseDurationSeconds: 60,
        capacitySlot: 'io-claim',
        harnesses: [...(options.harnesses ?? ['claude', 'pi'])],
        sandboxBackends: ['srt'],
        ...(options.toollessMode === false
          ? undefined
          : {
              toollessMode: true,
              toollessHarnesses: [...(options.toollessHarnesses ?? options.harnesses ?? ['claude', 'pi'])]
            }),
        readsProfiles: true
      })
    )
  )

const seedTaskAndRun = (title: string, headRevision?: string) =>
  Effect.gen(function* () {
    const taskId = createId()

    taskNumber += 1

    yield* run(
      withDb(db =>
        seedTask(db, {
          id: taskId,
          workspaceId,
          teamId,
          key: 'CW',
          number: taskNumber,
          title
        })
      )
    )

    const admitted = yield* run(
      Effect.flatMap(ProgramRunStore, store =>
        store.admit({
          workspaceId,
          teamId,
          loop: `${id}-review`,
          input: {},
          actor: { actorType: 'human', actorId: userId },
          requestedByUserId: userId,
          taskId
        })
      )
    )

    if (headRevision !== undefined) {
      yield* run(withDb(db => db.update(runs).set({ headRevision }).where(eq(runs.id, admitted.id))))
    }

    return { taskId, run: admitted }
  })

const claimOrchestration = (runnerId: string, _runId: string) =>
  run(
    Effect.flatMap(ProgramRunStore, store =>
      store.claimOrchestration({
        runnerId,
        runnerReplicaId: `${runnerId}-replica`,
        workspaceId,
        teamIds: [teamId],
        everyTeam: true,
        wholeWorkspace: true,
        idempotencyKey: createId(),
        leaseDurationSeconds: 60,
        capacitySlot: 'io-1'
      })
    )
  )

const startSteps = (
  runnerId: string,
  runId: string,
  inputs: readonly {
    readonly step: string
    readonly agentId: string
    readonly role: string
    readonly deferredName: string
    readonly timeoutMillis?: number
  }[]
) =>
  Effect.gen(function* () {
    const leased = yield* claimOrchestration(runnerId, runId)
    const claimed = requireValue(leased, `orchestration lease for ${runId}`)
    const ids: string[] = []

    for (const input of inputs) {
      const started = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startAgentStep(
            {
              workUnitId: claimed.id,
              ...claimed.lease
            },
            {
              step: input.step,
              agentId: input.agentId,
              role: input.role,
              deferredName: input.deferredName,
              prompt: `Run ${input.step}`,
              outputSchema: { type: 'object' },
              ...(input.timeoutMillis === undefined ? undefined : { timeoutMillis: input.timeoutMillis })
            }
          )
        )
      )

      ids.push(started.stepAttemptId)
    }

    yield* run(
      Effect.flatMap(ProgramRunStore, store =>
        store.suspend({
          workUnitId: claimed.id,
          ...claimed.lease
        })
      )
    )

    return ids
  })

const startStep = (
  runnerId: string,
  runId: string,
  input: {
    readonly step: string
    readonly agentId: string
    readonly role: string
    readonly deferredName: string
    readonly timeoutMillis?: number
  }
) => startSteps(runnerId, runId, [input]).pipe(Effect.map(([first]) => requireValue(first, 'stepAttemptId')))

const readAttempt = (attemptId: string) =>
  run(withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, attemptId)).limit(1))).pipe(
    Effect.map(([row]) => requireValue(row, `stepAttempt ${attemptId}`))
  )

const readClassifierAttempts = (runId: string) =>
  run(
    withDb(db =>
      db
        .select()
        .from(stepAttempts)
        .where(and(eq(stepAttempts.runId, runId), sql`${stepAttempts.deferredName} LIKE ${`${classifierStepPrefix}%`}`))
    )
  )

const readClassifierAttempt = (runId: string) =>
  readClassifierAttempts(runId).pipe(Effect.map(([row]) => requireValue(row, `classifier attempt for ${runId}`)))

const readClassification = (runId: string) =>
  run(withDb(db => db.select().from(runClassifications).where(eq(runClassifications.runId, runId)).limit(1))).pipe(
    Effect.map(([row]) => requireValue(row, `run_classifications for ${runId}`))
  )

contract('KIT-829 classification wait: auto and provenance', () => {
  beforeAll(() =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* db
                .insert(users)
                .values({
                  id: userId,
                  name: 'Reviewer User',
                  email: `${userId}@example.test`,
                  emailVerified: true,
                  createdAt: now,
                  updatedAt: now
                })
                .onConflictDoNothing()

              yield* db
                .insert(organizations)
                .values({
                  id: workspaceId,
                  name: 'Classification Wait WS',
                  slug: workspaceId,
                  createdAt: now
                })
                .onConflictDoNothing()

              yield* db
                .insert(members)
                .values({
                  id: createId(),
                  organizationId: workspaceId,
                  userId,
                  role: 'owner',
                  createdAt: now
                })
                .onConflictDoNothing()

              yield* db
                .insert(agentHosts)
                .values({
                  id: hostId,
                  name: 'Classification Wait Host',
                  userId,
                  status: 'active',
                  createdAt: now,
                  updatedAt: now
                })
                .onConflictDoNothing()
            })
          )
        )

        yield* run(
          deployedLoop({
            workspaceId,
            digest: digestSha256(`${id}-review`, 'hex'),
            loopSlug: `${id}-review`,
            manifest: {
              id: `${id}-review`,
              capabilities: ['agent_work'],
              checkout: 'none'
            },
            bundle: 'classification-wait-loop',
            agents: {
              classifier: {
                role: 'judge',
                harness: 'claude',
                model: 'haiku',
                effort: 'low',
                toolless: true
              },
              'code-reviewer': {
                role: 'reviewer',
                harness: 'claude',
                model: 'sonnet',
                effort: 'medium'
              },
              'multi-reviewer': {
                role: 'reviewer',
                harness: 'claude',
                model: 'sonnet',
                effort: 'medium'
              },
              implementer: {
                role: 'developer',
                harness: 'claude',
                model: 'sonnet',
                effort: 'low'
              }
            }
          })
        )

        // Create stronger Model Profile for deep tasks.
        yield* run(
          withDb(db =>
            createModelProfile(
              db,
              { workspaceId },
              {
                name: 'strong-reviewer',
                harness: 'claude',
                model: 'opus',
                effort: 'high',
                userId,
                now
              }
            )
          )
        )

        // Create complexity Classifier: trivial | normal | deep with a live model stage.
        yield* run(
          withDb(db =>
            createClassifier(
              db,
              { workspaceId },
              {
                name: 'complexity',
                description: 'Classifies task complexity',
                cardinality: 'one',
                tags: [
                  { name: 'trivial', description: 'Single-line or trivial change' },
                  { name: 'normal', description: 'Standard change' },
                  { name: 'deep', description: 'Complex architectural change' }
                ],
                stages: [
                  { kind: 'human' },
                  { kind: 'static', entries: [] },
                  { kind: 'model', mode: 'live', inputs: ['task.title'] }
                ],
                userId,
                now
              }
            )
          )
        )

        // Rule: when tag.complexity is deep, use stronger Profile on code-reviewer.
        yield* run(
          withDb(db =>
            createAgentRule(
              db,
              { workspaceId },
              {
                match: {
                  agent: 'code-reviewer',
                  facts: { fact: 'tag.complexity', is: 'deep' }
                },
                set: {
                  candidates: ['strong-reviewer']
                },
                userId,
                now
              }
            )
          )
        )
      })
    )
  )

  beforeEach(() =>
    Effect.runPromise(
      run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.delete(runnerHarnessHolds).where(eq(runnerHarnessHolds.workspaceId, workspaceId))
            yield* db
              .update(runnerReplicas)
              .set({ status: 'disabled', drainState: 'drained' })
              .where(eq(runnerReplicas.workspaceId, workspaceId))
            yield* db.update(runners).set({ status: 'disabled' }).where(eq(runners.workspaceId, workspaceId))
          })
        )
      )
    )
  )

  it.live(
    'AC 1: Review seat waits for running classification, then launches stronger Profile with waited provenance',
    () =>
      Effect.gen(function* () {
        const runnerId = `${id}-runner-ac1`
        yield* seedRunner({ runnerId, toollessMode: true, harnesses: ['claude', 'pi'] })

        const headSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
        const { run: admitted } = yield* seedTaskAndRun('Deep refactor of scheduler state machine', headSha)
        const classifierAttempt = yield* readClassifierAttempt(admitted.id)
        const classificationRow = yield* readClassification(admitted.id)

        // Claim the classification Step so it is actively running.
        const claimedClassifier = yield* claimStep(runnerId)
        expect(claimedClassifier?.attempt.id).toBe(classifierAttempt.id)

        // Start Review seat whose rule reads tag.complexity.
        const reviewAttemptId = yield* startStep(runnerId, admitted.id, {
          step: 'review',
          agentId: 'code-reviewer',
          role: 'reviewer',
          deferredName: 'step/review'
        })

        // Verify waitingFor is recorded and Step is NOT claimable while waiting.
        const waitingReview = yield* readAttempt(reviewAttemptId)
        expect(waitingReview.waitingFor).toBe(classifierAttempt.id)
        expect(waitingReview.choiceRecordJson?.claim).toBeUndefined()
        expect(yield* claimStep(runnerId)).toBeUndefined()

        // Complete the classification Step with `deep`.
        yield* run(
          withDb(db =>
            db
              .update(stepAttempts)
              .set({
                launchJson: { ...requireValue(classifierAttempt.launchJson, 'launch'), ranModel: 'claude/haiku-test' }
              })
              .where(eq(stepAttempts.id, classifierAttempt.id))
          )
        )
        const latestClassifier = yield* readAttempt(classifierAttempt.id)
        yield* settleAttempt(latestClassifier, {
          status: 'completed',
          output: { tag: 'deep', reason: 'Touches core state machine concurrency.' }
        })

        // Waiting Review seat should now be woken (waitingFor cleared) and claimable with stronger Profile!
        const wokenReview = yield* readAttempt(reviewAttemptId)
        expect(wokenReview.waitingFor).toBeNull()
        const clfEntry = wokenReview.choiceRecordJson?.classifiers?.[0]
        expect(clfEntry).toBeDefined()
        expect(clfEntry?.waitOutcome).toBe('waited')
        expect(clfEntry?.tags).toEqual(['deep'])
        expect(clfEntry?.revision).toBe(1)
        expect(clfEntry?.headSha).toBe(headSha)
        expect(clfEntry?.model).toBe('claude/haiku-test')
        expect(clfEntry?.inputHash).toBe(classificationRow.inputHash)

        // Claim the Review seat and confirm it launches the stronger Profile (claude/opus, high effort).
        const claimedReview = yield* claimStep(runnerId)
        expect(claimedReview?.attempt.id).toBe(reviewAttemptId)
        expect(claimedReview?.launch.harness).toBe('claude')
        expect(claimedReview?.launch.model).toBe('opus')
        expect(claimedReview?.launch.effort).toBe('high')
        expect(claimedReview?.attempt.choiceRecordJson?.claim?.chosen).toMatchObject({
          harness: 'claude',
          model: 'opus',
          effort: 'high'
        })
      })
  )

  it.live('AC 2: does not wait and records no_runner when only Runner lacks toolless mode, and held when held', () =>
    Effect.gen(function* () {
      // Subcase 2a: only online Runner has no toolless mode -> no_runner.
      const plainRunner = `${id}-runner-plain`
      yield* seedRunner({ runnerId: plainRunner, toollessMode: false, harnesses: ['claude'] })

      const { run: runNoRunner } = yield* seedTaskAndRun('Task with no toolless runner')

      const reviewNoRunnerId = yield* startStep(plainRunner, runNoRunner.id, {
        step: 'review',
        agentId: 'code-reviewer',
        role: 'reviewer',
        deferredName: 'step/review'
      })

      const reviewNoRunner = yield* readAttempt(reviewNoRunnerId)
      expect(reviewNoRunner.waitingFor).toBeNull()
      expect(reviewNoRunner.choiceRecordJson?.classifiers?.[0]?.waitOutcome).toBe('no_runner')

      // Subcase 2b: toolless Runner online, but classification's choices are held by a Harness Hold -> held.
      const heldRunner = `${id}-runner-held`
      yield* seedRunner({ runnerId: heldRunner, toollessMode: true, harnesses: ['claude'] })

      const { run: runHeld } = yield* seedTaskAndRun('Task with held classifier harness')
      const heldClassifier = yield* readClassifierAttempt(runHeld.id)
      const classifierLaunch = requireValue(heldClassifier.launchJson, 'classifier launch')

      yield* run(
        withDb(db =>
          holdHarness(
            db,
            { runnerId: heldRunner, launch: { ...classifierLaunch, harness: 'claude', model: 'haiku' } },
            { reason: 'out_of_quota', until: toDate(now.getTime() + 60 * 60_000).toISOString() },
            now
          )
        )
      )

      // Also verify case where the only online Runner only offers `claude` (no pi fallback).
      const reviewHeldId = yield* startStep(heldRunner, runHeld.id, {
        step: 'review',
        agentId: 'code-reviewer',
        role: 'reviewer',
        deferredName: 'step/review'
      })

      const reviewHeld = yield* readAttempt(reviewHeldId)
      expect(reviewHeld.waitingFor).toBeNull()
      expect(reviewHeld.choiceRecordJson?.classifiers?.[0]?.waitOutcome).toBe('held')
    })
  )

  it.live('AC 3: failed classification wakes waiting Step with failed outcome and rule not matching', () =>
    Effect.gen(function* () {
      const runnerId = `${id}-runner-ac3`
      yield* seedRunner({ runnerId, toollessMode: true, harnesses: ['claude', 'pi'] })

      const { run: admitted } = yield* seedTaskAndRun('Task whose classifier fails')
      const classifierAttempt = yield* readClassifierAttempt(admitted.id)

      const claimedClassifier = yield* claimStep(runnerId)
      expect(claimedClassifier?.attempt.id).toBe(classifierAttempt.id)

      const reviewAttemptId = yield* startStep(runnerId, admitted.id, {
        step: 'review',
        agentId: 'code-reviewer',
        role: 'reviewer',
        deferredName: 'step/review'
      })

      expect((yield* readAttempt(reviewAttemptId)).waitingFor).toBe(classifierAttempt.id)

      const latestClassifier = yield* readAttempt(classifierAttempt.id)
      yield* settleAttempt(latestClassifier, { status: 'failed', reason: 'Provider returned 500' })

      const wokenReview = yield* readAttempt(reviewAttemptId)
      expect(wokenReview.waitingFor).toBeNull()
      expect(wokenReview.choiceRecordJson?.classifiers?.[0]?.waitOutcome).toBe('failed')
      expect(wokenReview.choiceRecordJson?.classifiers?.[0]?.tags).toBe('unknown')
      expect(wokenReview.choiceRecordJson?.rules?.find(rule => rule.matched === false)).toBeDefined()

      // Launches default Agent (sonnet/medium), NOT stronger Profile (opus/high).
      const claimedReview = yield* claimStep(runnerId)
      expect(claimedReview?.attempt.id).toBe(reviewAttemptId)
      expect(claimedReview?.launch.model).toBe('sonnet')
      expect(claimedReview?.launch.effort).toBe('medium')
    })
  )

  it.live(
    'AC 4: waiting Step with launch timeout ends with time_budget, and unrelated Step is claimed while it waits',
    () =>
      Effect.gen(function* () {
        const runnerId = `${id}-runner-ac4`
        yield* seedRunner({ runnerId, toollessMode: true, harnesses: ['claude', 'pi'] })

        const { run: admitted } = yield* seedTaskAndRun('Task with slow classification and unrelated step')
        const classifierAttempt = yield* readClassifierAttempt(admitted.id)

        // Claim classifier so it is actively running and slow.
        const claimedClassifier = yield* claimStep(runnerId)
        expect(claimedClassifier?.attempt.id).toBe(classifierAttempt.id)

        // Start Review seat with a 30s launch timeout and unrelated implement Step in the same Run.
        const [reviewAttemptId, implementAttemptId] = yield* startSteps(runnerId, admitted.id, [
          {
            step: 'review',
            agentId: 'code-reviewer',
            role: 'reviewer',
            deferredName: 'step/review',
            timeoutMillis: 30_000
          },
          {
            step: 'implement',
            agentId: 'implementer',
            role: 'developer',
            deferredName: 'step/implement'
          }
        ])

        const reviewId = requireValue(reviewAttemptId, 'reviewAttemptId')
        const implementId = requireValue(implementAttemptId, 'implementAttemptId')

        const waitingReview = yield* readAttempt(reviewId)
        expect(waitingReview.waitingFor).toBe(classifierAttempt.id)
        expect((yield* readAttempt(implementId)).waitingFor).toBeNull()

        // Unrelated Step IS claimed immediately while Review waits!
        const claimedImplement = yield* claimStep(runnerId)
        expect(claimedImplement?.attempt.id).toBe(implementId)

        // Just before the Review seat's timeoutMillis budget, it is still waiting.
        const waitStartedMs = Date.parse(
          requireValue(waitingReview.launchJson?.classificationWait?.startedAt, 'classificationWait.startedAt')
        )

        const beforeBudget = toDate(waitStartedMs + 29_000)

        yield* run(Effect.flatMap(ProgramRunStore, store => store.fireDueClocks(beforeBudget)))
        expect((yield* readAttempt(reviewId)).waitingFor).toBe(classifierAttempt.id)

        // Advance past the Review seat's timeoutMillis budget and run fireDueClocks.
        const afterBudget = toDate(waitStartedMs + 31_000)

        yield* run(Effect.flatMap(ProgramRunStore, store => store.fireDueClocks(afterBudget)))

        const wokenReview = yield* readAttempt(reviewId)
        expect(wokenReview.waitingFor).toBeNull()
        expect(wokenReview.choiceRecordJson?.classifiers?.[0]?.waitOutcome).toBe('time_budget')
        expect(wokenReview.choiceRecordJson?.classifiers?.[0]?.tags).toBe('unknown')

        // Step is now claimable with default Profile (rule did not match).
        const claimedReview = yield* claimStep(runnerId)
        expect(claimedReview?.attempt.id).toBe(reviewId)
        expect(claimedReview?.launch.model).toBe('sonnet')
      })
  )

  it.live('wakes an already-waiting Step as held when a Harness Hold lands, and records cached on reuse', () =>
    Effect.gen(function* () {
      // Subcase A: waiting Step wakes with `held` when holdHarness holds the classification's only choice.
      const heldRunner = `${id}-runner-hold-wake`
      yield* seedRunner({ runnerId: heldRunner, toollessMode: true, harnesses: ['claude'] })

      const { run: runWaitHold } = yield* seedTaskAndRun('Task held while waiting')
      const classifierAttempt = yield* readClassifierAttempt(runWaitHold.id)

      const reviewWaitHoldId = yield* startStep(heldRunner, runWaitHold.id, {
        step: 'review',
        agentId: 'code-reviewer',
        role: 'reviewer',
        deferredName: 'step/review'
      })

      expect((yield* readAttempt(reviewWaitHoldId)).waitingFor).toBe(classifierAttempt.id)

      yield* run(
        withDb(db =>
          holdHarness(
            db,
            {
              runnerId: heldRunner,
              launch: { ...requireValue(classifierAttempt.launchJson, 'launch'), harness: 'claude', model: 'haiku' }
            },
            { reason: 'rate_limited', until: toDate(now.getTime() + 10 * 60_000).toISOString() },
            now
          )
        )
      )

      const wokenHeld = yield* readAttempt(reviewWaitHoldId)
      expect(wokenHeld.waitingFor).toBeNull()
      expect(wokenHeld.choiceRecordJson?.classifiers?.[0]?.waitOutcome).toBe('held')

      // Subcase B: once classification is already stored as tags, a new Step does not wait and records `cached`.
      const cacheRunner = `${id}-runner-cached`
      yield* seedRunner({ runnerId: cacheRunner, toollessMode: true, harnesses: ['claude', 'pi'] })

      const { run: runCached } = yield* seedTaskAndRun('Task with cached classification')
      const cachedClassifier = yield* readClassifierAttempt(runCached.id)
      yield* settleAttempt(cachedClassifier, {
        status: 'completed',
        output: { tag: 'deep', reason: 'Already classified.' }
      })

      const reviewCachedId = yield* startStep(cacheRunner, runCached.id, {
        step: 'review',
        agentId: 'code-reviewer',
        role: 'reviewer',
        deferredName: 'step/review'
      })

      const reviewCached = yield* readAttempt(reviewCachedId)
      expect(reviewCached.waitingFor).toBeNull()
      expect(reviewCached.choiceRecordJson?.classifiers?.[0]?.waitOutcome).toBe('cached')
      expect(reviewCached.choiceRecordJson?.classifiers?.[0]?.tags).toEqual(['deep'])
    })
  )

  it.live(
    'records waitOutcome: waited (not failed) when a valid unsure classification completes while waited for',
    () =>
      Effect.gen(function* () {
        const runnerId = `${id}-runner-unsure`
        yield* seedRunner({ runnerId, toollessMode: true, harnesses: ['claude', 'pi'] })

        const { run: admitted } = yield* seedTaskAndRun('Ambiguous task for unsure classification')
        const classifierAttempt = yield* readClassifierAttempt(admitted.id)

        const claimedClassifier = yield* claimStep(runnerId)
        expect(claimedClassifier?.attempt.id).toBe(classifierAttempt.id)

        const reviewAttemptId = yield* startStep(runnerId, admitted.id, {
          step: 'review',
          agentId: 'code-reviewer',
          role: 'reviewer',
          deferredName: 'step/review'
        })

        expect((yield* readAttempt(reviewAttemptId)).waitingFor).toBe(classifierAttempt.id)

        const latestClassifier = yield* readAttempt(classifierAttempt.id)
        yield* settleAttempt(latestClassifier, {
          status: 'completed',
          output: { tag: 'unsure', reason: 'Inputs do not determine task complexity.' }
        })

        const wokenReview = yield* readAttempt(reviewAttemptId)
        expect(wokenReview.waitingFor).toBeNull()
        const clfEntry = wokenReview.choiceRecordJson?.classifiers?.[0]
        expect(clfEntry?.waitOutcome).toBe('waited')
        expect(clfEntry?.tags).toBe('unknown')
        expect(wokenReview.choiceRecordJson?.rules?.find(rule => rule.matched === false)).toBeDefined()

        const claimedReview = yield* claimStep(runnerId)
        expect(claimedReview?.attempt.id).toBe(reviewAttemptId)
        expect(claimedReview?.launch.model).toBe('sonnet')
        expect(claimedReview?.launch.effort).toBe('medium')
      })
  )

  it.live('wakes an already-waiting Step as no_runner via fireDueClocks when the eligible Runner goes offline', () =>
    Effect.gen(function* () {
      const runnerId = `${id}-runner-offline`
      yield* seedRunner({ runnerId, toollessMode: true, harnesses: ['claude', 'pi'] })

      const { run: admitted } = yield* seedTaskAndRun('Task whose only runner goes offline while waiting')
      const classifierAttempt = yield* readClassifierAttempt(admitted.id)

      // Do NOT claim the classifier — it is pending/claimable while the Runner is online.
      const reviewAttemptId = yield* startStep(runnerId, admitted.id, {
        step: 'review',
        agentId: 'code-reviewer',
        role: 'reviewer',
        deferredName: 'step/review'
      })

      expect((yield* readAttempt(reviewAttemptId)).waitingFor).toBe(classifierAttempt.id)

      // Take the only eligible Runner offline.
      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db
              .update(runnerReplicas)
              .set({ status: 'disabled', drainState: 'drained' })
              .where(eq(runnerReplicas.runnerId, runnerId))
            yield* db.update(runners).set({ status: 'disabled' }).where(eq(runners.id, runnerId))
          })
        )
      )

      yield* run(Effect.flatMap(ProgramRunStore, store => store.fireDueClocks(now)))

      const wokenReview = yield* readAttempt(reviewAttemptId)
      expect(wokenReview.waitingFor).toBeNull()
      expect(wokenReview.choiceRecordJson?.classifiers?.[0]?.waitOutcome).toBe('no_runner')
      expect(wokenReview.choiceRecordJson?.classifiers?.[0]?.tags).toBe('unknown')
    })
  )

  it.live('waits for multiple pending Classifiers in both completion orders (C1 then C2, and C2 then C1)', () =>
    Effect.gen(function* () {
      const riskClassifier = yield* run(
        withDb(db =>
          createClassifier(
            db,
            { workspaceId },
            {
              name: 'risk',
              description: 'Classifies task risk',
              cardinality: 'one',
              tags: [
                { name: 'low', description: 'Low risk' },
                { name: 'high', description: 'High risk' }
              ],
              stages: [
                { kind: 'human' },
                { kind: 'static', entries: [] },
                { kind: 'model', mode: 'live', inputs: ['task.title'] }
              ],
              userId,
              now
            }
          )
        )
      )

      const ruleComplexity = yield* run(
        withDb(db =>
          createAgentRule(
            db,
            { workspaceId },
            {
              match: {
                agent: 'multi-reviewer',
                facts: { fact: 'tag.complexity', is: 'deep' }
              },
              set: {
                candidates: ['strong-reviewer']
              },
              userId,
              now
            }
          )
        )
      )

      const ruleRisk = yield* run(
        withDb(db =>
          createAgentRule(
            db,
            { workspaceId },
            {
              match: {
                agent: 'multi-reviewer',
                facts: { fact: 'tag.risk', is: 'high' }
              },
              set: {
                instructions: [{ section: 'risk', mode: 'append', text: 'Apply extra scrutiny for high risk.' }]
              },
              userId,
              now
            }
          )
        )
      )

      yield* Effect.gen(function* () {
        const runnerId = `${id}-runner-multi`
        yield* seedRunner({ runnerId, toollessMode: true, harnesses: ['claude', 'pi'] })

        const readClassificationRows = (runId: string) =>
          run(withDb(db => db.select().from(runClassifications).where(eq(runClassifications.runId, runId))))

        const outputFor = (
          rows: readonly (typeof runClassifications.$inferSelect)[],
          attempt: typeof stepAttempts.$inferSelect
        ) => {
          const matched = rows.find(row => row.stepAttemptId === attempt.id)

          return matched?.classifierName === 'risk'
            ? { tag: 'high', reason: 'High production impact.' }
            : { tag: 'deep', reason: 'Complex architectural refactor.' }
        }

        // Subcase A: C1 finishes first -> chains waitingFor to C2 -> C2 finishes -> wakes with both waited.
        const { run: runC1First } = yield* seedTaskAndRun('Multi-classifier C1 then C2')
        const c1FirstAttempts = yield* readClassifierAttempts(runC1First.id)
        const c1FirstRows = yield* readClassificationRows(runC1First.id)
        expect(c1FirstAttempts).toHaveLength(2)

        const reviewC1FirstId = yield* startStep(runnerId, runC1First.id, {
          step: 'review',
          agentId: 'multi-reviewer',
          role: 'reviewer',
          deferredName: 'step/review'
        })

        const waitingA = yield* readAttempt(reviewC1FirstId)
        const aC1Id = requireValue(waitingA.waitingFor, 'C1 waitingFor')

        const aC1 = requireValue(
          c1FirstAttempts.find(row => row.id === aC1Id),
          'C1 attempt'
        )

        const aC2 = requireValue(
          c1FirstAttempts.find(row => row.id !== aC1Id),
          'C2 attempt'
        )

        yield* settleAttempt(aC1, { status: 'completed', output: outputFor(c1FirstRows, aC1) })

        const chainedA = yield* readAttempt(reviewC1FirstId)
        expect(chainedA.waitingFor).toBe(aC2.id)

        yield* settleAttempt(aC2, { status: 'completed', output: outputFor(c1FirstRows, aC2) })

        const wokenA = yield* readAttempt(reviewC1FirstId)
        expect(wokenA.waitingFor).toBeNull()
        const classifiersA = wokenA.choiceRecordJson?.classifiers ?? []
        expect(classifiersA).toHaveLength(2)
        expect(classifiersA.every(entry => entry.waitOutcome === 'waited')).toBe(true)
        expect(wokenA.launchJson?.model).toBe('opus')
        expect(wokenA.launchJson?.effort).toBe('high')
        expect(wokenA.launchJson?.instructions).toContain('Apply extra scrutiny for high risk.')

        // Subcase B: C2 finishes BEFORE C1 -> stays waiting on C1 -> C1 finishes -> wakes immediately with both waited.
        const { run: runC2First } = yield* seedTaskAndRun('Multi-classifier C2 then C1')
        const c2FirstAttempts = yield* readClassifierAttempts(runC2First.id)
        const c2FirstRows = yield* readClassificationRows(runC2First.id)
        expect(c2FirstAttempts).toHaveLength(2)

        const reviewC2FirstId = yield* startStep(runnerId, runC2First.id, {
          step: 'review',
          agentId: 'multi-reviewer',
          role: 'reviewer',
          deferredName: 'step/review'
        })

        const waitingB = yield* readAttempt(reviewC2FirstId)
        const bC1Id = requireValue(waitingB.waitingFor, 'C1 waitingFor')

        const bC1 = requireValue(
          c2FirstAttempts.find(row => row.id === bC1Id),
          'C1 attempt'
        )

        const bC2 = requireValue(
          c2FirstAttempts.find(row => row.id !== bC1Id),
          'C2 attempt'
        )

        yield* settleAttempt(bC2, { status: 'completed', output: outputFor(c2FirstRows, bC2) })

        const stillWaitingB = yield* readAttempt(reviewC2FirstId)
        expect(stillWaitingB.waitingFor).toBe(bC1.id)

        yield* settleAttempt(bC1, { status: 'completed', output: outputFor(c2FirstRows, bC1) })

        const wokenB = yield* readAttempt(reviewC2FirstId)
        expect(wokenB.waitingFor).toBeNull()
        const classifiersB = wokenB.choiceRecordJson?.classifiers ?? []
        expect(classifiersB).toHaveLength(2)
        expect(classifiersB.every(entry => entry.waitOutcome === 'waited')).toBe(true)
        expect(wokenB.launchJson?.model).toBe('opus')
        expect(wokenB.launchJson?.effort).toBe('high')
        expect(wokenB.launchJson?.instructions).toContain('Apply extra scrutiny for high risk.')
      }).pipe(
        Effect.ensuring(
          run(
            withDb(db =>
              Effect.gen(function* () {
                yield* db.delete(agentRules).where(eq(agentRules.id, ruleComplexity.id))
                yield* db.delete(agentRules).where(eq(agentRules.id, ruleRisk.id))
                yield* db.delete(classifiers).where(eq(classifiers.id, riskClassifier.id))
              })
            )
          )
        )
      )
    })
  )

  it.live('defers Experiment matching until classification completes, then matches using completed evalFacts', () =>
    Effect.gen(function* () {
      const runnerId = `${id}-runner-exp-wait`
      yield* seedRunner({ runnerId, toollessMode: true, harnesses: ['claude', 'pi'] })

      // Ungated Workspace shadow Experiment would match prematurely if matching ran while waitingFor !== null.
      const wsShadow = yield* run(
        withDb(db =>
          Effect.gen(function* () {
            const created = yield* createExperiment(
              db,
              { workspaceId },
              {
                name: 'Ungated Workspace shadow',
                match: { agent: 'code-reviewer' },
                arms: [
                  { name: 'control', set: {} },
                  { name: 'challenger', set: { effort: 'xhigh' } }
                ],
                baseline: 'control',
                design: 'shadow',
                unit: 'step',
                measure: { signals: ['latency.ms'] },
                userId,
                now
              }
            )

            return yield* startExperiment(db, { workspaceId }, created.id, { userId, now })
          })
        )
      )

      // Fact-gated Team paired Experiment only matches once `tag.complexity` is classified as `deep`.
      const teamPaired = yield* run(
        withDb(db =>
          Effect.gen(function* () {
            const created = yield* createExperiment(
              db,
              { workspaceId, teamId },
              {
                name: 'Deep Team paired',
                match: {
                  agent: 'code-reviewer',
                  facts: { fact: 'tag.complexity', is: 'deep' }
                },
                arms: [
                  { name: 'control', set: {} },
                  { name: 'challenger', set: { effort: 'xhigh' } }
                ],
                baseline: 'control',
                design: 'paired',
                unit: 'step',
                measure: { signals: ['latency.ms'] },
                userId,
                now
              }
            )

            return yield* startExperiment(db, { workspaceId, teamId }, created.id, { userId, now })
          })
        )
      )

      return yield* Effect.gen(function* () {
        const { run: admitted } = yield* seedTaskAndRun('Deep refactor awaiting classification for Experiment match')
        const classifierAttempt = yield* readClassifierAttempt(admitted.id)

        const claimedClassifier = yield* claimStep(runnerId)
        expect(claimedClassifier?.attempt.id).toBe(classifierAttempt.id)

        const reviewAttemptId = yield* startStep(runnerId, admitted.id, {
          step: 'review',
          agentId: 'code-reviewer',
          role: 'reviewer',
          deferredName: 'step/review'
        })

        // While waiting on classification, Experiment matching must NOT have run yet.
        const waitingReview = yield* readAttempt(reviewAttemptId)
        expect(waitingReview.waitingFor).toBe(classifierAttempt.id)
        expect(waitingReview.launchJson?.arm).toBeUndefined()
        expect(waitingReview.choiceRecordJson?.arm).toBeUndefined()

        // Complete classification as `deep`.
        const latestClassifier = yield* readAttempt(classifierAttempt.id)
        yield* settleAttempt(latestClassifier, {
          status: 'completed',
          output: { tag: 'deep', reason: 'Complex change requiring deep review.' }
        })

        // After classification completes, resolveWaitingStepIn matches with completed evalFacts so Team paired wins.
        const wokenReview = yield* readAttempt(reviewAttemptId)
        expect(wokenReview.waitingFor).toBeNull()
        expect(wokenReview.launchJson?.arm).toEqual({
          experimentId: teamPaired.id,
          arm: null,
          design: 'paired',
          role: 'live_not_arm'
        })
        expect(wokenReview.choiceRecordJson?.arm).toEqual({
          experimentId: teamPaired.id,
          arm: null,
          design: 'paired',
          role: 'live_not_arm'
        })
      }).pipe(
        Effect.ensuring(
          run(
            withDb(db =>
              Effect.gen(function* () {
                yield* stopExperiment(db, { workspaceId, teamId }, teamPaired.id, { userId, now })
                yield* stopExperiment(db, { workspaceId }, wsShadow.id, { userId, now })
              })
            )
          )
        )
      )
    })
  )
})
