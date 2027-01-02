import { afterAll, describe, expect, it } from '@effect/vitest'
import { ClassifierNeeds, createId, type ChoiceRecord } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate } from '@kitman/core/time'
import {
  experimentAssignments,
  experimentRevisions,
  experiments,
  members,
  notifications,
  organizations,
  runs,
  stepAttempts,
  tasks,
  taskTeams,
  taskTypes,
  teamMembers,
  teams,
  users,
  workflowStates
} from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { and, asc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { KitmanDb, KitmanDbLive } from './db'
import {
  advanceExperiment,
  assignExperimentArm,
  createExperiment,
  experimentUnitKey,
  resolveLiveTrafficExperimentIn,
  resolveVetoRedirectForRetryIn,
  startExperiment,
  updateExperiment
} from './experiment'
import { experimentShareBucket } from './experiment-assignment'
import {
  buildWithinStepPairs,
  computeLiveTrafficSeries,
  evaluateExperimentGuardrails,
  evaluateGuardrailsForRun,
  liveTrafficGuardrailTargetOf,
  loadLiveTrafficDataIn
} from './experiment-traffic'
import { evaluateExperimentAutoStop } from './experiment-verdicts'
import { applyLiveTrafficArmIn } from './program-run/model-routing'

const client = scratchDatabase('exp-traffic')

const database = KitmanDbLive.pipe(Layer.provideMerge(client))

const runtime = ManagedRuntime.make(database)

const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb>) =>
  Effect.promise(() => runtime.runPromiseExit(effect)).pipe(
    Effect.flatMap(exit => (Exit.isSuccess(exit) ? Effect.succeed(exit.value) : Effect.failCause(exit.cause)))
  )

afterAll(() => runtime.dispose())

const baseTime = toDate(Date.parse('2027-01-02T00:00:00.000Z'))

const atOffset = (minutes: number) => toDate(baseTime.getTime() + minutes * 60_000)

const twoArms = [
  { name: 'baseline', set: { candidates: [{ harness: 'claude', model: 'claude-sonnet-4-5' }] } },
  { name: 'challenger', set: { candidates: [{ harness: 'codex', model: 'gpt-5' }] } }
] as const

const threeArms = [...twoArms, { name: 'third', set: { candidates: [{ harness: 'pi', model: 'pi-1' }] } }] as const

const seedWorkspace = (
  db: typeof KitmanDb.Service,
  options?: { readonly privateTeam?: boolean; readonly notificationsEnabled?: boolean }
) =>
  Effect.gen(function* () {
    const suffix = createId()
    const workspaceId = `ws-${suffix}`
    const ownerId = `owner-${suffix}`
    const adminId = `admin-${suffix}`
    const memberId = `member-${suffix}`
    const teamId = `team-${suffix}`

    yield* db.insert(users).values([
      { id: ownerId, name: 'Owner', email: `${ownerId}@example.com`, emailVerified: true },
      { id: adminId, name: 'Admin', email: `${adminId}@example.com`, emailVerified: true },
      { id: memberId, name: 'Member', email: `${memberId}@example.com`, emailVerified: true }
    ])

    yield* db.insert(organizations).values({
      id: workspaceId,
      name: `WS ${suffix}`,
      slug: `ws-${suffix}`,
      createdAt: baseTime,
      metadata:
        options?.notificationsEnabled === false
          ? encodeJsonStringSync({ notificationPreferences: { decisionsRequiringAttention: false } })
          : null
    })

    yield* db.insert(members).values([
      { id: createId(), organizationId: workspaceId, userId: ownerId, role: 'owner', createdAt: baseTime },
      { id: createId(), organizationId: workspaceId, userId: adminId, role: 'admin', createdAt: baseTime },
      { id: createId(), organizationId: workspaceId, userId: memberId, role: 'member', createdAt: baseTime }
    ])

    yield* db.insert(teams).values({
      id: teamId,
      name: `Team ${suffix}`,
      organizationId: workspaceId,
      visibility: options?.privateTeam === true ? 'private' : 'workspace',
      createdAt: baseTime
    })

    yield* db.insert(teamMembers).values([{ id: createId(), teamId, userId: ownerId, createdAt: baseTime }])

    return { workspaceId, ownerId, adminId, memberId, teamId }
  })

const seedLiveUnitAttempt = (
  db: typeof KitmanDb.Service,
  input: {
    readonly workspaceId: string
    readonly teamId: string | null
    readonly experimentId: string
    readonly design: 'split' | 'canary'
    readonly unitKey: string
    readonly runId?: string
    readonly arm: string
    readonly stepIndex: number
    readonly status: 'completed' | 'failed'
    readonly completedAt: Date
    readonly unavailableReason?: 'arm_unavailable'
    readonly chosenIndex?: number
    readonly latencyMs?: number
    readonly vetoed?: true
    readonly assignedArm?: string
  }
) =>
  Effect.gen(function* () {
    const runId = input.runId ?? `run-${createId()}`
    const attemptId = `att-${createId()}`
    const claimedAt = toDate(input.completedAt.getTime() - (input.latencyMs ?? 1000))

    yield* db.insert(runs).values({
      id: runId,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      taskId: null,
      loopId: 'build',
      role: null,
      resourceVersion: 1,
      claimable: false,
      status: 'completed',
      // SAFETY: minimal manual trigger payload satisfying the jsonb column shape for tests.
      triggerJson: {
        event: 'manual.requested',
        source: 'manual',
        receivedAt: claimedAt.toISOString(),
        metadata: {}
      } as never,
      // SAFETY: minimal run state satisfying the jsonb column shape for tests.
      stateJson: {} as never,
      createdAt: claimedAt,
      updatedAt: input.completedAt,
      completedAt: input.completedAt
    })

    const choiceRecord: ChoiceRecord = {
      version: 1,
      agent: { id: 'builder', kit: 'se', kitVersion: '1.0.0', extendsChain: ['builder'] },
      candidates: [
        {
          harness: 'claude',
          model: 'claude-sonnet-4-5',
          source: { kind: 'experiment_arm', experimentId: input.experimentId, arm: input.arm }
        }
      ],
      arm: {
        experimentId: input.experimentId,
        arm: input.arm,
        design: input.design,
        role: 'live_arm',
        stepIndex: input.stepIndex,
        ...(input.unavailableReason === undefined ? undefined : { unavailableReason: input.unavailableReason }),
        ...(input.vetoed === true ? { vetoed: true as const } : undefined),
        ...(input.assignedArm === undefined ? undefined : { assignedArm: input.assignedArm })
      },
      claim: {
        chosenIndex: input.chosenIndex ?? (input.unavailableReason === 'arm_unavailable' ? 1 : 0),
        chosen: { harness: 'claude', model: 'claude-sonnet-4-5' },
        skipped: [],
        runnerId: 'runner-1',
        claimedAt: claimedAt.toISOString()
      }
    }

    yield* db.insert(stepAttempts).values({
      id: attemptId,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      taskId: null,
      runId,
      stepKey: 'build',
      sequence: 1,
      required: true,
      attempt: 1,
      status: input.status,
      choiceRecordJson: choiceRecord,
      inputManifestJson: { manifestVersion: 1, assembledAt: claimedAt.toISOString(), entries: [] },
      executionJson: { metadata: {} },
      reviewEvidenceJson: [],
      startedAt: claimedAt,
      completedAt: input.completedAt,
      createdAt: claimedAt,
      updatedAt: input.completedAt
    })

    return { runId, attemptId }
  })

describe('KIT-847 split and canary Experiments (real Postgres)', () => {
  it.live(
    'AC1: split 80/20 assigns deterministically and sticks; invalid shares refused at create, update, start',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const fx = yield* seedWorkspace(db)
          const owner = { workspaceId: fx.workspaceId }

          const badSharesCases = [
            { label: 'sum != 100', shares: { baseline: 70, challenger: 20 } },
            { label: 'missing arm', shares: { baseline: 100 } },
            { label: 'zero share', shares: { baseline: 100, challenger: 0 } }
          ]

          for (const testCase of badSharesCases) {
            const exit = yield* Effect.exit(
              createExperiment(db, owner, {
                name: `Bad ${testCase.label}`,
                match: { agent: 'builder' },
                arms: twoArms,
                baseline: 'baseline',
                design: 'split',
                shares: testCase.shares,
                guardrails: [{ signal: 'served', margin: 0.1 }],
                unit: 'task',
                measure: { signals: ['latency.ms'] },
                userId: fx.ownerId,
                now: baseTime
              })
            )

            expect(Exit.isFailure(exit), `expected create failure for ${testCase.label}`).toBe(true)
          }

          const draft = yield* createExperiment(db, owner, {
            name: 'Split 80/20',
            match: { agent: 'builder' },
            arms: twoArms,
            baseline: 'baseline',
            design: 'split',
            shares: { baseline: 80, challenger: 20 },
            guardrails: [{ signal: 'served', margin: 0.1 }],
            unit: 'task',
            measure: { signals: ['latency.ms'] },
            userId: fx.ownerId,
            now: baseTime
          })

          // Invalid update is refused.
          const badUpdate = yield* Effect.exit(
            updateExperiment(db, owner, draft.id, {
              shares: { baseline: 90, challenger: 0 },
              userId: fx.ownerId,
              now: atOffset(1)
            })
          )

          expect(Exit.isFailure(badUpdate)).toBe(true)

          // Direct DB corruption before start is still refused by startExperiment.
          yield* db
            .update(experiments)
            .set({ sharesJson: { baseline: 80, challenger: 10 } })
            .where(eq(experiments.id, draft.id))

          const badStart = yield* Effect.exit(
            startExperiment(db, owner, draft.id, { userId: fx.ownerId, now: atOffset(2) })
          )

          expect(Exit.isFailure(badStart)).toBe(true)

          // Restore valid shares and start.
          yield* db
            .update(experiments)
            .set({ sharesJson: { baseline: 80, challenger: 20 } })
            .where(eq(experiments.id, draft.id))
          const started = yield* startExperiment(db, owner, draft.id, { userId: fx.ownerId, now: atOffset(3) })

          expect(started.status).toBe('running')
          expect(started.shares).toEqual({ baseline: 80, challenger: 20 })

          // Assign 200 units and confirm deterministic hash matches bucket & stickiness.
          let baselineCount = 0
          let challengerCount = 0

          for (let i = 0; i < 200; i++) {
            const unitKey = experimentUnitKey('task', { taskId: `task-${i}` })
            const first = yield* assignExperimentArm(db, { experimentId: started.id, unitKey, now: atOffset(4) })
            const second = yield* assignExperimentArm(db, { experimentId: started.id, unitKey, now: atOffset(5) })

            expect(second.arm).toBe(first.arm)
            expect(first.stepIndex).toBe(0)

            const expectedArm = experimentShareBucket(started.id, unitKey) < 80 ? 'baseline' : 'challenger'

            expect(first.arm).toBe(expectedArm)

            if (first.arm === 'baseline') baselineCount++
            else challengerCount++
          }

          expect(baselineCount).toBeGreaterThan(130)
          expect(challengerCount).toBeGreaterThan(15)
          expect(baselineCount + challengerCount).toBe(200)
        })
      )
  )

  it.live('AC2: canary refuses invalid configs, starts at step 0, advances step by step, refuses past last step', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const fx = yield* seedWorkspace(db)
        const owner = { workspaceId: fx.workspaceId }

        const invalidCases = [
          {
            label: 'non-increasing steps',
            arms: twoArms,
            steps: [30, 30],
            guardrails: [{ signal: 'served', margin: 0.1 }]
          },
          {
            label: 'three arms',
            arms: threeArms,
            steps: [10, 50],
            guardrails: [{ signal: 'served', margin: 0.1 }]
          },
          {
            label: 'guardrail on failed.reason',
            arms: twoArms,
            steps: [10, 50],
            guardrails: [{ signal: 'failed.reason', margin: 0.1 }]
          },
          {
            label: 'guardrail on finding.fate',
            arms: twoArms,
            steps: [10, 50],
            guardrails: [{ signal: 'finding.fate', margin: 0.1 }]
          }
        ]

        for (const testCase of invalidCases) {
          const exit = yield* Effect.exit(
            createExperiment(db, owner, {
              name: testCase.label,
              match: { agent: 'builder' },
              arms: testCase.arms,
              baseline: 'baseline',
              design: 'canary',
              steps: testCase.steps,
              guardrails: testCase.guardrails,
              unit: 'task',
              measure: { signals: ['latency.ms'] },
              userId: fx.ownerId,
              now: baseTime
            })
          )

          expect(Exit.isFailure(exit), `expected failure for ${testCase.label}`).toBe(true)
        }

        const draft = yield* createExperiment(db, owner, {
          name: 'Canary 10->50->100',
          match: { agent: 'builder' },
          arms: twoArms,
          baseline: 'baseline',
          design: 'canary',
          steps: [10, 50, 100],
          guardrails: [{ signal: 'served', margin: 0.1 }],
          unit: 'task',
          measure: { signals: ['latency.ms'] },
          userId: fx.ownerId,
          now: baseTime
        })

        expect(draft.currentStepIndex).toBe(0)

        // Cannot advance a draft.
        const draftAdvance = yield* Effect.exit(
          advanceExperiment(db, owner, draft.id, { userId: fx.ownerId, now: atOffset(1) })
        )

        expect(Exit.isFailure(draftAdvance)).toBe(true)

        const started = yield* startExperiment(db, owner, draft.id, { userId: fx.ownerId, now: atOffset(2) })

        expect(started.currentStepIndex).toBe(0)

        const step1 = yield* advanceExperiment(db, owner, started.id, { userId: fx.ownerId, now: atOffset(3) })

        expect(step1.currentStepIndex).toBe(1)

        const step2 = yield* advanceExperiment(db, owner, started.id, { userId: fx.ownerId, now: atOffset(4) })

        expect(step2.currentStepIndex).toBe(2)

        const pastLast = yield* Effect.exit(
          advanceExperiment(db, owner, started.id, { userId: fx.ownerId, now: atOffset(5) })
        )

        expect(Exit.isFailure(pastLast)).toBe(true)

        const revs = yield* db
          .select({ action: experimentRevisions.action, step: experimentRevisions.currentStepIndex })
          .from(experimentRevisions)
          .where(eq(experimentRevisions.experimentId, started.id))
          .orderBy(asc(experimentRevisions.revision))

        expect(revs.map(r => r.action)).toEqual(['created', 'started', 'advanced', 'advanced'])
        expect(revs.map(r => r.step)).toEqual([0, 0, 1, 2])
      })
    )
  )

  it.live(
    'AC3: guardrail veto fires on worse served rate beyond margin, redirects new and existing units, notifies editors once',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const fx = yield* seedWorkspace(db, { privateTeam: true })
          const owner = { workspaceId: fx.workspaceId, teamId: fx.teamId }

          const draft = yield* createExperiment(db, owner, {
            name: 'Veto served guardrail',
            match: { agent: 'builder' },
            arms: twoArms,
            baseline: 'baseline',
            design: 'split',
            shares: { baseline: 50, challenger: 50 },
            guardrails: [{ signal: 'served', margin: 0.1 }],
            unit: 'run',
            measure: { signals: ['latency.ms'] },
            errorRate: 0.05,
            userId: fx.ownerId,
            now: baseTime
          })

          const started = yield* startExperiment(db, owner, draft.id, { userId: fx.ownerId, now: atOffset(1) })

          // Simulate 40 pairs: baseline served 100%, challenger served 0% (diff = -1.0 < -0.1 margin).
          let existingChallengerRunId = ''
          let lastRunId = ''

          for (let k = 0; k < 40; k++) {
            const baseRunId = `run-base-${createId()}`
            const chalRunId = `run-chal-${createId()}`
            const baseUnitKey = experimentUnitKey('run', { runId: baseRunId })
            const chalUnitKey = experimentUnitKey('run', { runId: chalRunId })

            existingChallengerRunId = chalRunId

            yield* assignExperimentArm(db, {
              experimentId: started.id,
              unitKey: baseUnitKey,
              preferredArm: 'baseline',
              now: atOffset(2)
            })
            yield* assignExperimentArm(db, {
              experimentId: started.id,
              unitKey: chalUnitKey,
              preferredArm: 'challenger',
              now: atOffset(2)
            })

            yield* seedLiveUnitAttempt(db, {
              workspaceId: fx.workspaceId,
              teamId: fx.teamId,
              experimentId: started.id,
              design: 'split',
              unitKey: baseUnitKey,
              runId: baseRunId,
              arm: 'baseline',
              stepIndex: 0,
              status: 'completed',
              completedAt: atOffset(10 + k)
            })

            const chalAttempt = yield* seedLiveUnitAttempt(db, {
              workspaceId: fx.workspaceId,
              teamId: fx.teamId,
              experimentId: started.id,
              design: 'split',
              unitKey: chalUnitKey,
              runId: chalRunId,
              arm: 'challenger',
              stepIndex: 0,
              status: 'failed',
              completedAt: atOffset(10 + k)
            })

            lastRunId = chalAttempt.runId
          }

          // First evaluation fires veto via post-tx helper.
          const vetoResults = yield* evaluateGuardrailsForRun(db, fx.workspaceId, lastRunId, { now: atOffset(60) })

          expect(vetoResults.length).toBe(1)
          expect(vetoResults[0]?.vetoed).toBe(true)
          expect(vetoResults[0]?.veto?.signal).toBe('served')
          expect(vetoResults[0]?.veto?.challenger).toBe('challenger')
          expect(vetoResults[0]?.veto?.interval.high).toBeLessThan(-0.1)

          // Experiment stays running with veto metadata recorded.
          const [expRow] = yield* db.select().from(experiments).where(eq(experiments.id, started.id)).limit(1)

          expect(expRow?.status).toBe('running')
          expect(expRow?.vetoJson?.signal).toBe('served')

          // Second evaluation + auto-stop evaluation are idempotent and do NOT duplicate notifications or conclude.
          const secondEval = yield* evaluateExperimentGuardrails(db, owner, started.id, { now: atOffset(61) })

          expect(secondEval.vetoed).toBe(true)

          const autoStop = yield* evaluateExperimentAutoStop(db, owner, started.id, { now: atOffset(62) })

          expect(autoStop.concluded).toBe(false)
          expect(autoStop.verdicts.measures).toEqual([])

          // Private Team isolation: ONLY ownerId (in the private Team) receives ONE notification.
          const sent = yield* db
            .select()
            .from(notifications)
            .where(and(eq(notifications.subjectKind, 'experiment'), eq(notifications.subjectId, started.id)))

          expect(sent.length).toBe(1)
          expect(sent[0]?.recipientUserId).toBe(fx.ownerId)
          expect(sent[0]?.kind).toBe('experiment_vetoed')

          // New unit after veto goes straight to baseline and records vetoedAt.
          const newUnitKey = experimentUnitKey('run', { runId: `after-veto-new-${createId()}` })

          const newAssignment = yield* assignExperimentArm(db, {
            experimentId: started.id,
            unitKey: newUnitKey,
            now: atOffset(63)
          })

          expect(newAssignment.arm).toBe('baseline')
          expect(newAssignment.vetoedAt).toBeDefined()

          // Existing challenger unit moves to baseline on its later Step and records vetoed + assignedArm.
          const redirected = yield* db.transaction(tx =>
            resolveLiveTrafficExperimentIn(tx, {
              workspaceId: fx.workspaceId,
              teamId: fx.teamId,
              runId: existingChallengerRunId,
              taskId: null,
              stepKey: 'review',
              target: { agent: { id: 'builder', extendsChain: ['builder'] } },
              facts: {},
              now: atOffset(64)
            })
          )

          expect(redirected?.vetoed).toBe(true)
          expect(redirected?.effectiveArm.name).toBe('baseline')
          expect(redirected?.choiceRecordArm.arm).toBe('baseline')
          expect(redirected?.choiceRecordArm.vetoed).toBe(true)
          expect(redirected?.choiceRecordArm.assignedArm).toBe('challenger')

          // Retry redirect helper also redirects challenger -> baseline with vetoed: true.
          const retryRedirect = yield* db.transaction(tx =>
            resolveVetoRedirectForRetryIn(tx, fx.workspaceId, {
              experimentId: started.id,
              arm: 'challenger',
              design: 'split',
              role: 'live_arm',
              stepIndex: 0
            })
          )

          expect(retryRedirect?.effectiveArm.name).toBe('baseline')
          expect(retryRedirect?.choiceRecordArm.vetoed).toBe(true)
          expect(retryRedirect?.choiceRecordArm.assignedArm).toBe('challenger')

          // Original assignment stays sticky on challenger for intention-to-treat audit history.
          const [origRow] = yield* db
            .select()
            .from(experimentAssignments)
            .where(
              and(
                eq(experimentAssignments.experimentId, started.id),
                eq(experimentAssignments.unitKey, experimentUnitKey('run', { runId: existingChallengerRunId }))
              )
            )
            .limit(1)

          expect(origRow?.arm).toBe('challenger')
        })
      )
  )

  it.live('AC4: pairs units only within the same canary step, and arm_unavailable counts under its assigned arm', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const fx = yield* seedWorkspace(db)
        const owner = { workspaceId: fx.workspaceId }

        const draft = yield* createExperiment(db, owner, {
          name: 'Canary within-step pairing',
          match: { agent: 'builder' },
          arms: twoArms,
          baseline: 'baseline',
          design: 'canary',
          steps: [25, 75],
          guardrails: [{ signal: 'served', margin: 0.2 }],
          unit: 'run',
          measure: { signals: ['served'] },
          userId: fx.ownerId,
          now: baseTime
        })

        const started = yield* startExperiment(db, owner, draft.id, { userId: fx.ownerId, now: atOffset(1) })

        // Step 0: 3 baseline + 1 challenger (arm_unavailable) -> 1 pair!
        const s0BaseRunIds: string[] = []

        for (let i = 0; i < 3; i++) {
          const runId = `run-s0-b-${i}-${createId()}`

          s0BaseRunIds.push(runId)
          const unitKey = experimentUnitKey('run', { runId })

          yield* assignExperimentArm(db, {
            experimentId: started.id,
            unitKey,
            preferredArm: 'baseline',
            now: atOffset(2)
          })
          yield* seedLiveUnitAttempt(db, {
            workspaceId: fx.workspaceId,
            teamId: null,
            experimentId: started.id,
            design: 'canary',
            unitKey,
            runId,
            arm: 'baseline',
            stepIndex: 0,
            status: 'completed',
            completedAt: atOffset(5 + i)
          })
        }

        const s0ChalRunId = `run-s0-c-0-${createId()}`
        const s0ChalKey = experimentUnitKey('run', { runId: s0ChalRunId })

        yield* assignExperimentArm(db, {
          experimentId: started.id,
          unitKey: s0ChalKey,
          preferredArm: 'challenger',
          now: atOffset(2)
        })
        yield* seedLiveUnitAttempt(db, {
          workspaceId: fx.workspaceId,
          teamId: null,
          experimentId: started.id,
          design: 'canary',
          unitKey: s0ChalKey,
          runId: s0ChalRunId,
          arm: 'challenger',
          stepIndex: 0,
          status: 'completed',
          unavailableReason: 'arm_unavailable',
          chosenIndex: 1,
          completedAt: atOffset(9)
        })

        // Advance to step 1: 1 baseline + 3 challenger -> 1 pair!
        yield* advanceExperiment(db, owner, started.id, { userId: fx.ownerId, now: atOffset(15) })

        const s1BaseRunId = `run-s1-b-0-${createId()}`
        const s1BaseKey = experimentUnitKey('run', { runId: s1BaseRunId })

        yield* assignExperimentArm(db, {
          experimentId: started.id,
          unitKey: s1BaseKey,
          preferredArm: 'baseline',
          now: atOffset(16)
        })
        yield* seedLiveUnitAttempt(db, {
          workspaceId: fx.workspaceId,
          teamId: null,
          experimentId: started.id,
          design: 'canary',
          unitKey: s1BaseKey,
          runId: s1BaseRunId,
          arm: 'baseline',
          stepIndex: 1,
          status: 'completed',
          completedAt: atOffset(20)
        })

        const s1ChalRunIds: string[] = []

        for (let i = 0; i < 3; i++) {
          const runId = `run-s1-c-${i}-${createId()}`

          s1ChalRunIds.push(runId)
          const unitKey = experimentUnitKey('run', { runId })

          yield* assignExperimentArm(db, {
            experimentId: started.id,
            unitKey,
            preferredArm: 'challenger',
            now: atOffset(16)
          })
          yield* seedLiveUnitAttempt(db, {
            workspaceId: fx.workspaceId,
            teamId: null,
            experimentId: started.id,
            design: 'canary',
            unitKey,
            runId,
            arm: 'challenger',
            stepIndex: 1,
            status: 'completed',
            completedAt: atOffset(21 + i)
          })
        }

        const [expRow] = yield* db.select().from(experiments).where(eq(experiments.id, started.id)).limit(1)

        expect(expRow).toBeDefined()

        if (expRow === undefined) return

        const loaded = yield* loadLiveTrafficDataIn(db, owner, expRow)
        const pairs = buildWithinStepPairs(loaded.completedUnits, 'baseline', 'challenger')

        // Strictly within-step pairing: min(3,1) + min(1,3) = 2 pairs, NOT 4!
        expect(pairs.length).toBe(2)
        expect(pairs[0]?.stepIndex).toBe(0)
        expect(pairs[0]?.baseline.unitKey).toBe(experimentUnitKey('run', { runId: s0BaseRunIds[0] }))
        expect(pairs[0]?.challenger.unitKey).toBe(s0ChalKey)
        expect(pairs[1]?.stepIndex).toBe(1)
        expect(pairs[1]?.baseline.unitKey).toBe(s1BaseKey)
        expect(pairs[1]?.challenger.unitKey).toBe(experimentUnitKey('run', { runId: s1ChalRunIds[0] }))

        // Intention-to-treat: arm_unavailable unit in step 0 counts under challenger with served=0 (diff = 0 - 1 = -1),
        // while step 1 both served=1 (diff = 1 - 1 = 0).
        const series = computeLiveTrafficSeries(loaded, 'baseline', 'challenger', 'served')

        expect(series.stats).toEqual([-1, 0])
      })
    )
  )

  it.live(
    'numeric guardrail (latency.ms) vetoes when challenger is slower beyond margin, and respects notification preferences',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const fx = yield* seedWorkspace(db, { notificationsEnabled: false })
          const owner = { workspaceId: fx.workspaceId }

          const draft = yield* createExperiment(db, owner, {
            name: 'Latency guardrail veto',
            match: { agent: 'builder' },
            arms: twoArms,
            baseline: 'baseline',
            design: 'split',
            shares: { baseline: 50, challenger: 50 },
            guardrails: [{ signal: 'latency.ms', margin: 0.1 }],
            unit: 'run',
            measure: { signals: ['latency.ms'] },
            errorRate: 0.05,
            userId: fx.ownerId,
            now: baseTime
          })

          const started = yield* startExperiment(db, owner, draft.id, { userId: fx.ownerId, now: atOffset(1) })

          for (let k = 0; k < 40; k++) {
            const baseRunId = `run-lat-b-${createId()}`
            const chalRunId = `run-lat-c-${createId()}`
            const baseKey = experimentUnitKey('run', { runId: baseRunId })
            const chalKey = experimentUnitKey('run', { runId: chalRunId })

            yield* assignExperimentArm(db, {
              experimentId: started.id,
              unitKey: baseKey,
              preferredArm: 'baseline',
              now: atOffset(2)
            })
            yield* assignExperimentArm(db, {
              experimentId: started.id,
              unitKey: chalKey,
              preferredArm: 'challenger',
              now: atOffset(2)
            })

            yield* seedLiveUnitAttempt(db, {
              workspaceId: fx.workspaceId,
              teamId: null,
              experimentId: started.id,
              design: 'split',
              unitKey: baseKey,
              runId: baseRunId,
              arm: 'baseline',
              stepIndex: 0,
              status: 'completed',
              latencyMs: 500,
              completedAt: atOffset(10 + k)
            })

            yield* seedLiveUnitAttempt(db, {
              workspaceId: fx.workspaceId,
              teamId: null,
              experimentId: started.id,
              design: 'split',
              unitKey: chalKey,
              runId: chalRunId,
              arm: 'challenger',
              stepIndex: 0,
              status: 'completed',
              latencyMs: 5000,
              completedAt: atOffset(10 + k)
            })
          }

          const evalResult = yield* evaluateExperimentGuardrails(db, owner, started.id, { now: atOffset(60) })

          expect(evalResult.vetoed).toBe(true)
          expect(evalResult.veto?.signal).toBe('latency.ms')
          expect(evalResult.veto?.interval.high).toBeLessThan(0.4)

          // Disabled workspace preference suppresses Inbox Notification.
          const sent = yield* db
            .select()
            .from(notifications)
            .where(and(eq(notifications.subjectKind, 'experiment'), eq(notifications.subjectId, started.id)))

          expect(sent.length).toBe(0)
        })
      )
  )

  it.live(
    'Blocking #1: applyLiveTrafficArmIn marks armUnavailable when arm candidates are policy-rejected or unrunnable',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const fx = yield* seedWorkspace(db)
          const owner = { workspaceId: fx.workspaceId }

          const fallbackChoices = [{ harness: 'claude', model: 'claude-sonnet-4-5' }] as const

          // 1) Policy-rejected arm candidate (requires workspace provider acceptance)
          const policyRejectedArm = {
            name: 'challenger',
            set: { candidates: [{ harness: 'opencode' as const, model: 'google-ai-plan/gemini-4-neon' }] }
          }

          const policyResult = yield* db.transaction(tx =>
            applyLiveTrafficArmIn(tx, {
              workspaceId: fx.workspaceId,
              experimentId: 'exp-policy',
              arm: policyRejectedArm,
              agent: { id: 'builder', extendsChain: ['builder'] },
              agentId: 'builder',
              choices: fallbackChoices
            })
          )

          expect(policyResult.armUnavailable).toBe(true)
          expect(policyResult.choices).toEqual(fallbackChoices)

          // 2) Unrunnable arm candidate for toolless step (codex cannot run toolless)
          const unrunnableArm = {
            name: 'challenger',
            set: { candidates: [{ harness: 'codex' as const, model: 'gpt-5' }] }
          }

          const unrunnableResult = yield* db.transaction(tx =>
            applyLiveTrafficArmIn(tx, {
              workspaceId: fx.workspaceId,
              experimentId: 'exp-unrunnable',
              arm: unrunnableArm,
              agent: { id: 'classifier', extendsChain: ['classifier'] },
              agentId: 'classifier',
              choices: fallbackChoices,
              needs: ClassifierNeeds
            })
          )

          expect(unrunnableResult.armUnavailable).toBe(true)
          expect(unrunnableResult.choices).toEqual(fallbackChoices)

          // When propagated onto choiceRecordJson.arm.unavailableReason, loadLiveTrafficDataIn counts served=0 under challenger.
          const draft = yield* createExperiment(db, owner, {
            name: 'Arm unavailable ITT',
            match: { agent: 'builder' },
            arms: twoArms,
            baseline: 'baseline',
            design: 'split',
            shares: { baseline: 50, challenger: 50 },
            guardrails: [{ signal: 'served', margin: 0.1 }],
            unit: 'run',
            measure: { signals: ['served'] },
            errorRate: 0.05,
            userId: fx.ownerId,
            now: baseTime
          })

          const started = yield* startExperiment(db, owner, draft.id, { userId: fx.ownerId, now: atOffset(1) })
          const baseRunId = `run-itt-b-${createId()}`
          const chalRunId = `run-itt-c-${createId()}`
          const baseKey = experimentUnitKey('run', { runId: baseRunId })
          const chalKey = experimentUnitKey('run', { runId: chalRunId })

          yield* assignExperimentArm(db, {
            experimentId: started.id,
            unitKey: baseKey,
            preferredArm: 'baseline',
            now: atOffset(2)
          })
          yield* assignExperimentArm(db, {
            experimentId: started.id,
            unitKey: chalKey,
            preferredArm: 'challenger',
            now: atOffset(2)
          })

          yield* seedLiveUnitAttempt(db, {
            workspaceId: fx.workspaceId,
            teamId: null,
            experimentId: started.id,
            design: 'split',
            unitKey: baseKey,
            runId: baseRunId,
            arm: 'baseline',
            stepIndex: 0,
            status: 'completed',
            completedAt: atOffset(10)
          })

          yield* seedLiveUnitAttempt(db, {
            workspaceId: fx.workspaceId,
            teamId: null,
            experimentId: started.id,
            design: 'split',
            unitKey: chalKey,
            runId: chalRunId,
            arm: 'challenger',
            stepIndex: 0,
            status: 'completed',
            chosenIndex: 0,
            ...(unrunnableResult.armUnavailable === true
              ? { unavailableReason: 'arm_unavailable' as const }
              : undefined),
            completedAt: atOffset(10)
          })

          const [expRow] = yield* db.select().from(experiments).where(eq(experiments.id, started.id)).limit(1)

          if (expRow === undefined) return yield* Effect.die('expected experiment row')
          const loaded = yield* loadLiveTrafficDataIn(db, owner, expRow)
          const series = computeLiveTrafficSeries(loaded, 'baseline', 'challenger', 'served')

          expect(series.stats).toEqual([-1])
          expect(series.excluded.armUnavailable).toBe(0)
        })
      )
  )

  it.live('Major #2: refuses measure.quality finding_fates on split and canary at create, update, and start', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const fx = yield* seedWorkspace(db)
        const owner = { workspaceId: fx.workspaceId }

        const createSplitErr = yield* Effect.flip(
          createExperiment(db, owner, {
            name: 'Bad split quality',
            match: { agent: 'builder' },
            arms: twoArms,
            baseline: 'baseline',
            design: 'split',
            shares: { baseline: 50, challenger: 50 },
            guardrails: [{ signal: 'served', margin: 0.1 }],
            unit: 'run',
            measure: { signals: [], quality: 'finding_fates' },
            userId: fx.ownerId,
            now: baseTime
          })
        )

        expect(createSplitErr.message).toMatch(/finding_fates/)

        const createCanaryErr = yield* Effect.flip(
          createExperiment(db, owner, {
            name: 'Bad canary quality',
            match: { agent: 'builder' },
            arms: twoArms,
            baseline: 'baseline',
            design: 'canary',
            steps: [10, 50],
            guardrails: [{ signal: 'served', margin: 0.1 }],
            unit: 'run',
            measure: { signals: [], quality: 'finding_fates' },
            userId: fx.ownerId,
            now: baseTime
          })
        )

        expect(createCanaryErr.message).toMatch(/finding_fates/)

        // Partial update adding measure.quality to a split draft is refused.
        const validSplit = yield* createExperiment(db, owner, {
          name: 'Valid split draft',
          match: { agent: 'builder' },
          arms: twoArms,
          baseline: 'baseline',
          design: 'split',
          shares: { baseline: 50, challenger: 50 },
          guardrails: [{ signal: 'served', margin: 0.1 }],
          unit: 'run',
          measure: { signals: ['latency.ms'] },
          userId: fx.ownerId,
          now: baseTime
        })

        const updateErr = yield* Effect.flip(
          updateExperiment(db, owner, validSplit.id, {
            measure: { signals: [], quality: 'finding_fates' },
            userId: fx.ownerId,
            now: atOffset(1)
          })
        )

        expect(updateErr.message).toMatch(/finding_fates/)

        // Partial update changing design to split on a paired draft with measure.quality is refused.
        const validPaired = yield* createExperiment(db, owner, {
          name: 'Paired quality draft',
          match: { agent: 'builder' },
          arms: twoArms,
          baseline: 'baseline',
          design: 'paired',
          unit: 'run',
          measure: { signals: [], quality: 'finding_fates' },
          userId: fx.ownerId,
          now: baseTime
        })

        const switchDesignErr = yield* Effect.flip(
          updateExperiment(db, owner, validPaired.id, {
            design: 'split',
            shares: { baseline: 50, challenger: 50 },
            guardrails: [{ signal: 'served', margin: 0.1 }],
            userId: fx.ownerId,
            now: atOffset(2)
          })
        )

        expect(switchDesignErr.message).toMatch(/finding_fates/)

        // Pre-existing split draft row with measure.quality is refused on startExperiment.
        yield* db
          .update(experiments)
          .set({ measureJson: { signals: [], quality: 'finding_fates' } })
          .where(eq(experiments.id, validSplit.id))

        const startErr = yield* Effect.flip(
          startExperiment(db, owner, validSplit.id, { userId: fx.ownerId, now: atOffset(3) })
        )

        expect(startErr.message).toMatch(/finding_fates/)
      })
    )
  )

  it.live('Major #3 & Minor #5: liveTrafficGuardrailTargetOf and unit:task pairing stability across runs', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const fx = yield* seedWorkspace(db)
        const owner = { workspaceId: fx.workspaceId }

        expect(
          liveTrafficGuardrailTargetOf({
            workspaceId: fx.workspaceId,
            runId: 'r-1',
            choiceRecordJson: { arm: { design: 'canary' } },
            launchJson: null
          })
        ).toEqual({ workspaceId: fx.workspaceId, runId: 'r-1' })

        expect(
          liveTrafficGuardrailTargetOf({
            workspaceId: fx.workspaceId,
            runId: 'r-2',
            choiceRecordJson: null,
            launchJson: { arm: { design: 'split' } }
          })
        ).toEqual({ workspaceId: fx.workspaceId, runId: 'r-2' })

        expect(
          liveTrafficGuardrailTargetOf({
            workspaceId: fx.workspaceId,
            runId: 'r-3',
            choiceRecordJson: { arm: { design: 'paired' } },
            launchJson: null
          })
        ).toBeUndefined()

        const draft = yield* createExperiment(db, owner, {
          name: 'Task unit stability',
          match: { agent: 'builder' },
          arms: twoArms,
          baseline: 'baseline',
          design: 'split',
          shares: { baseline: 50, challenger: 50 },
          guardrails: [{ signal: 'served', margin: 0.1 }],
          unit: 'task',
          measure: { signals: ['served'] },
          errorRate: 0.05,
          userId: fx.ownerId,
          now: baseTime
        })

        const started = yield* startExperiment(db, owner, draft.id, { userId: fx.ownerId, now: atOffset(1) })
        const taskA = `task-a-${createId()}`
        const taskB = `task-b-${createId()}`
        const chalTask = `task-c-${createId()}`
        const keyA = experimentUnitKey('task', { taskId: taskA })
        const keyB = experimentUnitKey('task', { taskId: taskB })
        const keyChal = experimentUnitKey('task', { taskId: chalTask })

        const stateId = `state-${createId()}`
        const typeId = `type-${createId()}`

        yield* db.insert(taskTeams).values({
          teamId: fx.teamId,
          workspaceId: fx.workspaceId,
          key: 'EXP',
          defaultStateId: stateId
        })
        yield* db.insert(workflowStates).values({
          id: stateId,
          teamId: fx.teamId,
          name: 'Todo',
          category: 'unstarted',
          position: 0,
          color: '#000'
        })
        yield* db.insert(taskTypes).values({
          id: typeId,
          workspaceId: fx.workspaceId,
          name: 'Task',
          color: '#000',
          position: 0
        })
        yield* db.insert(tasks).values(
          [
            { id: taskA, number: 1 },
            { id: taskB, number: 2 },
            { id: chalTask, number: 3 }
          ].map(({ id, number }) => ({
            id,
            workspaceId: fx.workspaceId,
            teamId: fx.teamId,
            number,
            taskKey: `EXP-${number}`,
            title: `Task ${number}`,
            typeId,
            stateId,
            stateCategory: 'unstarted' as const,
            priority: 0,
            creatorActorType: 'human' as const,
            creatorActorId: fx.ownerId,
            originJson: { kind: 'manual' },
            sortKey: `${number}`
          }))
        )

        yield* assignExperimentArm(db, {
          experimentId: started.id,
          unitKey: keyA,
          preferredArm: 'baseline',
          now: atOffset(2)
        })
        yield* assignExperimentArm(db, {
          experimentId: started.id,
          unitKey: keyB,
          preferredArm: 'baseline',
          now: atOffset(2)
        })
        yield* assignExperimentArm(db, {
          experimentId: started.id,
          unitKey: keyChal,
          preferredArm: 'challenger',
          now: atOffset(2)
        })

        const seedTaskRun = (input: {
          readonly taskId: string
          readonly arm: string
          readonly status: 'completed' | 'running'
          readonly attemptStatus: 'completed' | 'waiting'
          readonly at: Date
        }) =>
          Effect.gen(function* () {
            const runId = `run-${createId()}`

            yield* db.insert(runs).values({
              id: runId,
              workspaceId: fx.workspaceId,
              teamId: null,
              taskId: input.taskId,
              loopId: 'build',
              role: null,
              resourceVersion: 1,
              claimable: false,
              status: input.status,
              // SAFETY: minimal trigger json for test fixture.
              triggerJson: {
                event: 'manual.requested',
                source: 'manual',
                receivedAt: input.at.toISOString(),
                metadata: {}
              } as never,
              // SAFETY: minimal state json for test fixture.
              stateJson: {} as never,
              createdAt: atOffset(5),
              updatedAt: input.at,
              completedAt: input.status === 'completed' ? input.at : null
            })

            yield* db.insert(stepAttempts).values({
              id: `att-${createId()}`,
              workspaceId: fx.workspaceId,
              teamId: null,
              taskId: input.taskId,
              runId,
              stepKey: 'build',
              sequence: 1,
              required: true,
              attempt: 1,
              status: input.attemptStatus,
              choiceRecordJson: {
                version: 1,
                agent: { id: 'builder', kit: 'se', kitVersion: '1.0.0', extendsChain: ['builder'] },
                candidates: [
                  {
                    harness: 'claude',
                    model: 'claude-sonnet-4-5',
                    source: { kind: 'experiment_arm', experimentId: started.id, arm: input.arm }
                  }
                ],
                arm: {
                  experimentId: started.id,
                  arm: input.arm,
                  design: 'split',
                  role: 'live_arm',
                  stepIndex: 0
                }
              },
              inputManifestJson: { manifestVersion: 1, assembledAt: input.at.toISOString(), entries: [] },
              executionJson: { metadata: {} },
              reviewEvidenceJson: [],
              startedAt: atOffset(5),
              completedAt: input.attemptStatus === 'completed' ? input.at : null,
              createdAt: atOffset(5),
              updatedAt: input.at
            })
          })

        // Task A finishes first at +10, Task B finishes second at +20, Challenger finishes at +15.
        yield* seedTaskRun({
          taskId: taskA,
          arm: 'baseline',
          status: 'completed',
          attemptStatus: 'completed',
          at: atOffset(10)
        })
        yield* seedTaskRun({
          taskId: taskB,
          arm: 'baseline',
          status: 'completed',
          attemptStatus: 'completed',
          at: atOffset(20)
        })
        yield* seedTaskRun({
          taskId: chalTask,
          arm: 'challenger',
          status: 'completed',
          attemptStatus: 'completed',
          at: atOffset(15)
        })

        // A later second Run starts for Task A and completes later at +30.
        yield* seedTaskRun({
          taskId: taskA,
          arm: 'baseline',
          status: 'running',
          attemptStatus: 'waiting',
          at: atOffset(25)
        })
        yield* seedTaskRun({
          taskId: taskA,
          arm: 'baseline',
          status: 'completed',
          attemptStatus: 'completed',
          at: atOffset(30)
        })

        const [expRow] = yield* db.select().from(experiments).where(eq(experiments.id, started.id)).limit(1)

        if (expRow === undefined) return yield* Effect.die('expected experiment row')
        const loaded = yield* loadLiveTrafficDataIn(db, owner, expRow)
        const pairs = buildWithinStepPairs(loaded.completedUnits, 'baseline', 'challenger')

        // Task A must remain anchored to its first terminal Run (+10), ahead of Task B (+20).
        expect(pairs.length).toBe(1)
        expect(pairs[0]?.baseline.unitKey).toBe(keyA)
        expect(pairs[0]?.baseline.completedAtMs).toBe(atOffset(10).getTime())
        expect(pairs[0]?.baseline.attempts.length).toBe(1)
      })
    )
  )
})
