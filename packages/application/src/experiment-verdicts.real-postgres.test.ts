import { afterAll, describe, expect, it } from '@effect/vitest'
import {
  bettingConfidenceSequence,
  computeAAFloor,
  createId,
  type ChoiceRecord,
  type ReviewPairedReferenceEntry
} from '@kitman/core'
import { currentDate, toDate } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  experimentFindingPairings,
  experimentPairElements,
  experimentRevisions,
  experiments,
  experimentSideAttempts,
  members,
  organizations,
  reviewFindings,
  runnerReplicas,
  runners,
  runs,
  stepAttempts,
  teamMembers,
  teams,
  users,
  workUnits
} from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Result from 'effect/Result'
import { KitmanDb, KitmanDbLive } from './db'
import { UnchangedDeployFiles } from './deploy-approvals.test-support'
import { createExperiment, showExperiment, startExperiment } from './experiment'
import { ApplicationError } from './errors'
import { drawReplaySample } from './experiment-replay'
import {
  evaluateAutoStopForExperimentIds,
  evaluateAutoStopForRunCluster,
  evaluateExperimentAutoStop
} from './experiment-verdicts'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'

const client = scratchDatabase('exp-verdicts')

const database = KitmanDbLive.pipe(Layer.provideMerge(client))

const tasks = TasksLive.pipe(Layer.provide(database))

const notifications = NotificationsPgLive.pipe(Layer.provide(database))

const base = Layer.mergeAll(database, tasks, notifications, UnchangedDeployFiles)

const store = ProgramRunStoreLive.pipe(Layer.provide(base))

const appLayer = Layer.mergeAll(base, store)

const runtime = ManagedRuntime.make(appLayer)

const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | ProgramRunStore>) =>
  Effect.promise(() => runtime.runPromiseExit(effect)).pipe(
    Effect.flatMap(exit => (Exit.isSuccess(exit) ? Effect.succeed(exit.value) : Effect.failCause(exit.cause)))
  )

afterAll(() => runtime.dispose())

const baseTime = toDate(Date.parse('2027-01-01T12:00:00.000Z'))

const atOffset = (minutes: number) => toDate(baseTime.getTime() + minutes * 60_000)

const seedRunnerReplica = (db: typeof KitmanDb.Service, workspaceId: string) =>
  Effect.gen(function* () {
    const hostId = `host-${createId()}`
    const agentIdentityId = `agent-${createId()}`
    const runnerId = `runner-${createId()}`
    const replicaId = `replica-${createId()}`

    yield* db.insert(agentHosts).values({ id: hostId, createdAt: baseTime, updatedAt: baseTime })
    yield* db.insert(agents).values({
      id: agentIdentityId,
      hostId,
      name: `agent-${agentIdentityId}`,
      mode: 'autonomous',
      publicKey: '{}',
      metadata: '{}',
      createdAt: baseTime,
      updatedAt: baseTime
    })
    yield* db.insert(runners).values({
      id: runnerId,
      workspaceId,
      agentIdentityId,
      scopeKind: 'workspace',
      teamAccessMode: 'all',
      name: `runner-${runnerId}`,
      status: 'active',
      lastHeartbeatAt: baseTime,
      capabilitiesJson: {
        harnesses: ['claude', 'pi', 'codex'],
        configWriters: [],
        sandboxBackends: ['host'],
        deliveryTools: [],
        bun: { available: true },
        secretProviderTypes: [],
        resourceLimits: {},
        profile: true
      },
      createdAt: baseTime,
      updatedAt: baseTime
    })
    yield* db.insert(runnerReplicas).values({
      id: replicaId,
      workspaceId,
      runnerId,
      name: replicaId,
      status: 'active',
      healthStatus: 'healthy',
      drainState: 'accepting',
      capacityJson: { ioConcurrency: 4, computeConcurrency: 4 },
      lastHeartbeatAt: baseTime,
      createdAt: baseTime,
      updatedAt: baseTime
    })

    return { runnerId, replicaId }
  })

const seedOwner = () =>
  KitmanDb.use(db =>
    Effect.gen(function* () {
      const workspaceId = `ws-${createId()}`
      const teamId = `team-${createId()}`
      const userId = `user-${createId()}`

      yield* db.insert(organizations).values({
        id: workspaceId,
        name: `WS ${workspaceId}`,
        slug: workspaceId,
        createdAt: baseTime
      })
      yield* db.insert(users).values({
        id: userId,
        name: 'Owner',
        email: `${userId}@example.test`,
        emailVerified: true,
        createdAt: baseTime,
        updatedAt: baseTime
      })
      yield* db.insert(members).values({
        id: `mem-${createId()}`,
        organizationId: workspaceId,
        userId,
        role: 'owner',
        createdAt: baseTime
      })
      yield* db.insert(teams).values({
        id: teamId,
        name: `Team ${teamId}`,
        organizationId: workspaceId,
        createdAt: baseTime
      })
      yield* db.insert(teamMembers).values({
        id: `tm-${createId()}`,
        teamId,
        userId,
        createdAt: baseTime
      })

      return { workspaceId, teamId, userId, owner: { workspaceId, teamId } }
    })
  )

const makeChoiceRecord = (input: {
  readonly experimentId: string
  readonly arm: string | null
  readonly design: 'paired' | 'shadow' | 'replay'
  readonly chosenIndex: number
  readonly claimedAt: Date
  readonly unavailableReason?: 'arm_unavailable'
}): ChoiceRecord => ({
  version: 1,
  agent: { id: 'reviewer', kit: 'test-kit', kitVersion: '1.0.0', extendsChain: [] },
  candidates: [],
  classifiers: [],
  arm: {
    experimentId: input.experimentId,
    arm: input.arm,
    design: input.design,
    role: input.arm === null ? (input.design === 'shadow' ? 'baseline_live' : 'live_not_arm') : 'side',
    ...(input.unavailableReason === undefined ? undefined : { unavailableReason: input.unavailableReason })
  },
  claim: {
    runnerId: 'runner-1',
    chosenIndex: input.chosenIndex,
    chosen: { harness: 'pi', model: 'claude-sonnet-4-5', effort: 'medium' },
    claimedAt: input.claimedAt.toISOString(),
    skipped:
      input.chosenIndex > 0
        ? Array.from({ length: input.chosenIndex }, (_, idx) => ({
            harness: 'pi',
            model: `model-${idx}`,
            reason: 'out_of_quota' as const
          }))
        : []
  }
})

const seedRun = (
  db: typeof KitmanDb.Service,
  input: {
    readonly id?: string
    readonly workspaceId: string
    readonly teamId: string
    readonly status: 'running' | 'completed' | 'failed' | 'canceled'
    readonly parentRunId?: string
    readonly continuesRunId?: string
    readonly completedAt?: Date
    readonly updatedAt?: Date
  }
) => {
  const id = input.id ?? `run-${createId()}`
  const when = input.updatedAt ?? input.completedAt ?? baseTime

  return db
    .insert(runs)
    .values({
      id,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      loopId: 'review',
      role: 'review',
      resourceVersion: 1,
      claimable: false,
      status: input.status,
      // SAFETY: minimal manual trigger payload satisfying the jsonb column shape for tests.
      triggerJson: {
        event: 'manual.requested',
        source: 'manual',
        receivedAt: baseTime.toISOString(),
        metadata: {}
      } as never,
      // SAFETY: minimal run state satisfying the jsonb column shape for tests.
      stateJson: {} as never,
      parentRunId: input.parentRunId ?? null,
      continuesRunId: input.continuesRunId ?? null,
      completedAt: input.completedAt ?? null,
      createdAt: baseTime,
      updatedAt: when
    })
    .pipe(Effect.as(id))
}

const seedSideElement = (
  db: typeof KitmanDb.Service,
  input: {
    readonly experimentId: string
    readonly workspaceId: string
    readonly teamId: string
    readonly runId: string
    readonly rootRunId: string
    readonly pairElementId: string
    readonly arm: string
    readonly design: 'paired' | 'shadow' | 'replay'
    readonly status?: 'completed' | 'failed' | 'canceled' | 'queued'
    readonly inputTokens: number
    readonly outputTokens?: number
    readonly latencyMs: number
    readonly chosenIndex?: number
    readonly references?: readonly ReviewPairedReferenceEntry[]
    readonly seat?: string
    readonly round?: number
    readonly when: Date
  }
) =>
  Effect.gen(function* () {
    const attemptId = `att-${createId()}`
    const sideId = `side-${createId()}`
    const claimedAt = toDate(input.when.getTime() - input.latencyMs)
    const status = input.status ?? 'completed'
    const chosenIndex = input.chosenIndex ?? 0

    yield* db.insert(stepAttempts).values({
      id: attemptId,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      runId: input.runId,
      stepKey: `experiment:${input.experimentId}:${input.arm}:${input.pairElementId}`,
      sequence: 0,
      required: false,
      attempt: 1,
      deferredName: `experiment/${input.experimentId}/${sideId}`,
      status: status === 'queued' ? 'waiting' : status,
      inputManifestJson: { manifestVersion: 1, assembledAt: claimedAt.toISOString(), entries: [] },
      executionJson: { metadata: {} },
      reviewEvidenceJson: [],
      choiceRecordJson: makeChoiceRecord({
        experimentId: input.experimentId,
        arm: input.arm,
        design: input.design,
        chosenIndex,
        claimedAt,
        ...(chosenIndex > 0 ? { unavailableReason: 'arm_unavailable' as const } : undefined)
      }),
      tokensReported: status === 'completed',
      inputTokens: status === 'completed' ? input.inputTokens : null,
      outputTokens: status === 'completed' ? (input.outputTokens ?? 100) : null,
      cachedTokens: status === 'completed' ? 0 : null,
      startedAt: claimedAt,
      completedAt: status === 'queued' ? null : input.when,
      createdAt: claimedAt,
      updatedAt: input.when
    })

    yield* db.insert(experimentSideAttempts).values({
      id: sideId,
      experimentId: input.experimentId,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      runId: input.runId,
      stepAttemptId: attemptId,
      arm: input.arm,
      pairElementId: input.pairElementId,
      pinnedCommitSha: 'a'.repeat(40),
      checkout: 'read',
      status,
      attemptNumber: 1,
      outputJson: status === 'completed' ? { findings: [] } : null,
      tokensReported: status === 'completed',
      inputTokens: status === 'completed' ? input.inputTokens : null,
      outputTokens: status === 'completed' ? (input.outputTokens ?? 100) : null,
      cachedTokens: status === 'completed' ? 0 : null,
      overhead: false,
      createdAt: claimedAt,
      updatedAt: input.when,
      completedAt: status === 'queued' ? null : input.when
    })

    if (input.references !== undefined && status === 'completed') {
      const foundCount = input.references.filter(ref => ref.status === 'found').length

      yield* db.insert(experimentFindingPairings).values({
        id: `pair-${createId()}`,
        experimentId: input.experimentId,
        workspaceId: input.workspaceId,
        teamId: input.teamId,
        sideAttemptId: sideId,
        referenceRunId: input.runId,
        rootRunId: input.rootRunId,
        pairElementId: input.pairElementId,
        arm: input.arm,
        seat: input.seat ?? null,
        round: input.round ?? null,
        referenceCount: input.references.length,
        foundCount,
        unmatchedCount: 0,
        referencesJson: input.references,
        unmatchedJson: [],
        pairedAt: input.when,
        updatedAt: input.when
      })
    }

    return { attemptId, sideId }
  })

const seedPairElement = (
  db: typeof KitmanDb.Service,
  input: {
    readonly experimentId: string
    readonly workspaceId: string
    readonly teamId: string
    readonly runId: string
    readonly pairElementId: string
    readonly when: Date
  }
) =>
  Effect.gen(function* () {
    const liveStepAttemptId = `live-${createId()}`

    yield* db.insert(stepAttempts).values({
      id: liveStepAttemptId,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      runId: input.runId,
      stepKey: `review:${input.pairElementId}`,
      sequence: 1,
      required: true,
      attempt: 1,
      status: 'completed',
      inputManifestJson: { manifestVersion: 1, assembledAt: input.when.toISOString(), entries: [] },
      executionJson: { metadata: {} },
      reviewEvidenceJson: [],
      createdAt: baseTime,
      completedAt: input.when,
      updatedAt: input.when
    })

    yield* db.insert(experimentPairElements).values({
      id: `pe-${createId()}`,
      experimentId: input.experimentId,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      runId: input.runId,
      liveStepAttemptId,
      pairElementId: input.pairElementId,
      design: 'paired',
      status: 'complete',
      liveArmUnavailable: false,
      liveHasOutput: true,
      expectedArmsJson: ['control', 'chal-a', 'chal-b'],
      createdAt: baseTime,
      updatedAt: input.when,
      completedAt: input.when
    })
  })

const refEntry = (
  findingId: string,
  status: 'found' | 'missed',
  reviewLineage = 'lin-1'
): ReviewPairedReferenceEntry => ({
  findingId,
  reviewLineage,
  file: 'src/a.ts',
  line: 10,
  status
})

describe('KIT-841 Experiment verdicts, A/A floor, and auto stop (real Postgres)', () => {
  it.live(
    'AC3: aggregates root-Run seats and rounds into one cluster, excludes fallbacks from quality/latency while counting them in served, and splits errorRate by Bonferroni',
    () =>
      Effect.gen(function* () {
        const fx = yield* run(seedOwner())

        // Seed a concluded A/A on the same match and baseline so the quality A/B can start.
        yield* run(
          KitmanDb.use(db =>
            db.insert(experiments).values({
              id: `aa-${createId()}`,
              workspaceId: fx.workspaceId,
              teamId: fx.teamId,
              name: 'Concluded AA',
              matchJson: { agent: 'reviewer' },
              armsJson: [
                { name: 'control', set: {} },
                { name: 'copy', set: {} }
              ],
              baseline: 'control',
              design: 'paired',
              unit: 'run',
              measureJson: { signals: ['tokens.input'], quality: 'finding_fates' },
              errorRate: 0.05,
              stop: 'auto',
              status: 'concluded',
              revision: 3,
              startedAt: baseTime,
              stoppedAt: baseTime,
              aaFloor: 0.25,
              aaErrorRate: 0.05,
              concludedReason: 'sample_exhausted',
              createdBy: fx.userId,
              createdAt: baseTime,
              updatedAt: baseTime,
              deletedAt: null
            })
          )
        )

        // 2 challengers x 3 measures (latency.ms, served, finding_fates) => Bonferroni denominator = 6.
        const exp = yield* run(
          KitmanDb.use(db =>
            Effect.flatMap(
              createExperiment(db, fx.owner, {
                name: 'Multi-challenger paired',
                match: { agent: 'reviewer' },
                arms: [
                  { name: 'control', set: {} },
                  { name: 'chal-a', set: { effort: 'high' } },
                  { name: 'chal-b', set: { effort: 'low' } }
                ],
                baseline: 'control',
                design: 'paired',
                unit: 'run',
                measure: { signals: ['latency.ms', 'served'], quality: 'finding_fates' },
                errorRate: 0.06,
                userId: fx.userId
              }),
              created => startExperiment(db, fx.owner, created.id, { userId: fx.userId })
            )
          )
        )

        yield* run(
          KitmanDb.use(db =>
            Effect.gen(function* () {
              // Cluster 1 (settled): root Run with a child Review Run and two seats/rounds.
              const root1 = yield* seedRun(db, {
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                status: 'completed',
                completedAt: atOffset(10)
              })

              const child1 = yield* seedRun(db, {
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                status: 'completed',
                parentRunId: root1,
                completedAt: atOffset(9)
              })

              // Pair element 1 (seat correctness, round 1): complete on all 3 arms.
              yield* seedPairElement(db, {
                experimentId: exp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: root1,
                pairElementId: 'pe-c1-r1',
                when: atOffset(5)
              })
              yield* seedSideElement(db, {
                experimentId: exp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: root1,
                rootRunId: root1,
                pairElementId: 'pe-c1-r1',
                arm: 'control',
                design: 'paired',
                inputTokens: 1000,
                latencyMs: 5000,
                references: [refEntry('f1', 'found'), refEntry('f2', 'missed')],
                seat: 'correctness',
                round: 1,
                when: atOffset(5)
              })
              yield* seedSideElement(db, {
                experimentId: exp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: root1,
                rootRunId: root1,
                pairElementId: 'pe-c1-r1',
                arm: 'chal-a',
                design: 'paired',
                inputTokens: 800,
                latencyMs: 3000,
                references: [refEntry('f1', 'found'), refEntry('f2', 'found')],
                seat: 'correctness',
                round: 1,
                when: atOffset(5)
              })
              yield* seedSideElement(db, {
                experimentId: exp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: root1,
                rootRunId: root1,
                pairElementId: 'pe-c1-r1',
                arm: 'chal-b',
                design: 'paired',
                inputTokens: 1100,
                latencyMs: 6000,
                references: [refEntry('f1', 'missed'), refEntry('f2', 'missed')],
                seat: 'correctness',
                round: 1,
                when: atOffset(5)
              })

              // Pair element 2 (child Run, seat security, round 2): same root cluster!
              yield* seedPairElement(db, {
                experimentId: exp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: child1,
                pairElementId: 'pe-c1-r2',
                when: atOffset(8)
              })
              yield* seedSideElement(db, {
                experimentId: exp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: child1,
                rootRunId: root1,
                pairElementId: 'pe-c1-r2',
                arm: 'control',
                design: 'paired',
                inputTokens: 1000,
                latencyMs: 5000,
                references: [refEntry('f3', 'missed')],
                seat: 'security',
                round: 2,
                when: atOffset(8)
              })
              yield* seedSideElement(db, {
                experimentId: exp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: child1,
                rootRunId: root1,
                pairElementId: 'pe-c1-r2',
                arm: 'chal-a',
                design: 'paired',
                inputTokens: 800,
                latencyMs: 3000,
                references: [refEntry('f3', 'found')],
                seat: 'security',
                round: 2,
                when: atOffset(8)
              })
              yield* seedSideElement(db, {
                experimentId: exp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: child1,
                rootRunId: root1,
                pairElementId: 'pe-c1-r2',
                arm: 'chal-b',
                design: 'paired',
                inputTokens: 1100,
                latencyMs: 6000,
                references: [refEntry('f3', 'missed')],
                seat: 'security',
                round: 2,
                when: atOffset(8)
              })

              // Pair element 3 (same root1): chal-a fell back (`chosenIndex: 1`).
              // Must be excluded from quality & latency, and counted as served=0 against chal-a!
              yield* seedPairElement(db, {
                experimentId: exp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: root1,
                pairElementId: 'pe-c1-fallback',
                when: atOffset(9)
              })
              yield* seedSideElement(db, {
                experimentId: exp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: root1,
                rootRunId: root1,
                pairElementId: 'pe-c1-fallback',
                arm: 'control',
                design: 'paired',
                inputTokens: 1000,
                latencyMs: 5000,
                references: [refEntry('f4', 'found')],
                when: atOffset(9)
              })
              yield* seedSideElement(db, {
                experimentId: exp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: root1,
                rootRunId: root1,
                pairElementId: 'pe-c1-fallback',
                arm: 'chal-a',
                design: 'paired',
                inputTokens: 100,
                latencyMs: 100,
                chosenIndex: 1,
                references: [refEntry('f4', 'found')],
                when: atOffset(9)
              })
              yield* seedSideElement(db, {
                experimentId: exp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: root1,
                rootRunId: root1,
                pairElementId: 'pe-c1-fallback',
                arm: 'chal-b',
                design: 'paired',
                inputTokens: 1100,
                latencyMs: 6000,
                references: [refEntry('f4', 'found')],
                when: atOffset(9)
              })

              // Cluster 2 (still running!): must NOT enter observations while Experiment is running.
              const root2 = yield* seedRun(db, {
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                status: 'running',
                updatedAt: atOffset(12)
              })

              yield* seedPairElement(db, {
                experimentId: exp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: root2,
                pairElementId: 'pe-c2-open-run',
                when: atOffset(12)
              })
              yield* seedSideElement(db, {
                experimentId: exp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: root2,
                rootRunId: root2,
                pairElementId: 'pe-c2-open-run',
                arm: 'control',
                design: 'paired',
                inputTokens: 1000,
                latencyMs: 5000,
                references: [refEntry('f5', 'found')],
                when: atOffset(12)
              })
              yield* seedSideElement(db, {
                experimentId: exp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: root2,
                rootRunId: root2,
                pairElementId: 'pe-c2-open-run',
                arm: 'chal-a',
                design: 'paired',
                inputTokens: 800,
                latencyMs: 3000,
                references: [refEntry('f5', 'found')],
                when: atOffset(12)
              })
              yield* seedSideElement(db, {
                experimentId: exp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: root2,
                rootRunId: root2,
                pairElementId: 'pe-c2-open-run',
                arm: 'chal-b',
                design: 'paired',
                inputTokens: 1100,
                latencyMs: 6000,
                references: [refEntry('f5', 'found')],
                when: atOffset(12)
              })
            })
          )
        )

        const shown = yield* run(KitmanDb.use(db => showExperiment(db, fx.owner, exp.id)))

        // Bonferroni: 0.06 / (3 * 2) = 0.01.
        expect(shown.perInterval).toBeCloseTo(0.01, 12)
        expect(shown.verdicts?.perInterval).toBeCloseTo(0.01, 12)

        const chalAQuality = shown.verdicts?.measures.find(
          m => m.challenger === 'chal-a' && m.measure === 'finding_fates'
        )

        const chalALatency = shown.verdicts?.measures.find(m => m.challenger === 'chal-a' && m.measure === 'latency.ms')

        const chalAServed = shown.verdicts?.measures.find(m => m.challenger === 'chal-a' && m.measure === 'served')

        // Root1's two complete seats/rounds aggregate into ONE cluster; root2 is still running so excluded.
        expect(chalAQuality?.nClusters).toBe(1)
        expect(chalALatency?.nClusters).toBe(1)
        expect(chalAServed?.nClusters).toBe(1)

        // Fallback pair is excluded from quality & latency, NOT from served.
        expect(chalAQuality?.excluded.armUnavailable).toBe(1)
        expect(chalALatency?.excluded.armUnavailable).toBe(1)
        expect(chalAServed?.excluded.armUnavailable).toBe(0)

        // Running root2 is skipped before incrementing excluded.incomplete in both quality and signal series (#5).
        expect(chalAQuality?.excluded.incomplete).toBe(0)
        expect(chalALatency?.excluded.incomplete).toBe(0)
        expect(chalAServed?.excluded.incomplete).toBe(0)

        // Verify interval matches Bonferroni perInterval = 0.01 on single cluster q = (3 - 1) / 3 = 2/3.
        const expectedQCi = bettingConfidenceSequence([2 / 3], { alpha: 0.01, domain: 'signed' })

        expect(chalAQuality?.interval.low).toBeCloseTo(expectedQCi.low, 4)
        expect(chalAQuality?.interval.high).toBeCloseTo(expectedQCi.high, 4)

        // In served (ITT), chal-a served 2/3 while control served 3/3 -> d = -1/3.
        const expectedServedCi = bettingConfidenceSequence([-1 / 3], { alpha: 0.01, domain: 'signed' })

        expect(chalAServed?.interval.low).toBeCloseTo(expectedServedCi.low, 4)
        expect(chalAServed?.interval.high).toBeCloseTo(expectedServedCi.high, 4)
      })
  )

  it.live(
    'AC4: refuses quality A/B without a concluded A/A, allows non-quality A/B and A/A, reports A/A floor and errorRate, yields not_worse, and lower A/A errorRate gives >= floor',
    () =>
      Effect.gen(function* () {
        const fx = yield* run(seedOwner())

        // Non-quality Experiment (tokens only) starts with NO A/A.
        const tokensOnly = yield* run(
          KitmanDb.use(db =>
            Effect.flatMap(
              createExperiment(db, fx.owner, {
                name: 'Tokens only',
                match: { agent: 'tokens-agent' },
                arms: [
                  { name: 'control', set: {} },
                  { name: 'chal', set: { effort: 'low' } }
                ],
                baseline: 'control',
                design: 'paired',
                unit: 'run',
                measure: { signals: ['tokens.input'] },
                userId: fx.userId
              }),
              created => startExperiment(db, fx.owner, created.id, { userId: fx.userId })
            )
          )
        )

        expect(tokensOnly.status).toBe('running')

        // Quality A/B without a concluded A/A is refused.
        const abDraft = yield* run(
          KitmanDb.use(db =>
            createExperiment(db, fx.owner, {
              name: 'Quality AB',
              match: { agent: 'reviewer' },
              arms: [
                { name: 'control', set: { effort: 'medium' } },
                { name: 'chal', set: { effort: 'high' } }
              ],
              baseline: 'control',
              design: 'paired',
              unit: 'run',
              measure: { signals: [], quality: 'finding_fates' },
              userId: fx.userId
            })
          )
        )

        const blocked = yield* Effect.exit(
          run(KitmanDb.use(db => startExperiment(db, fx.owner, abDraft.id, { userId: fx.userId })))
        )

        expect(Exit.isFailure(blocked)).toBe(true)

        if (Exit.isFailure(blocked)) {
          const failure = Cause.findError(blocked.cause)

          expect(Result.isSuccess(failure)).toBe(true)

          if (Result.isSuccess(failure)) {
            const err = failure.success

            expect('code' in err ? err.code : undefined).toBe('experiment_aa_required')
          }
        }

        // Start two A/A experiments with identical clusters at errorRate 0.05 and 0.01 (different owners to avoid overlap).
        const fx01 = yield* run(seedOwner())

        const seedAAWithClusters = (
          targetFx: {
            readonly workspaceId: string
            readonly teamId: string
            readonly userId: string
            readonly owner: { readonly workspaceId: string; readonly teamId: string }
          },
          errorRate: number
        ) =>
          Effect.gen(function* () {
            const aa = yield* run(
              KitmanDb.use(db =>
                Effect.flatMap(
                  createExperiment(db, targetFx.owner, {
                    name: `AA ${errorRate}`,
                    match: { agent: 'reviewer' },
                    arms: [
                      { name: 'control', set: { effort: 'medium' } },
                      { name: 'copy', set: { effort: 'medium' } }
                    ],
                    baseline: 'control',
                    design: 'replay',
                    sample: { since: '2026-01-01T00:00:00.000Z', limit: 20 },
                    unit: 'run',
                    measure: { signals: [], quality: 'finding_fates' },
                    errorRate,
                    userId: targetFx.userId
                  }),
                  created =>
                    startExperiment(db, targetFx.owner, created.id, { userId: targetFx.userId, deferReplayDraw: true })
                )
              )
            )

            // Seed 20 settled clusters with |q| = 0 on 18 and 0.2 on 2.
            const absQs: number[] = []

            yield* run(
              KitmanDb.use(db =>
                Effect.gen(function* () {
                  for (let i = 0; i < 20; i++) {
                    const runId = yield* seedRun(db, {
                      workspaceId: targetFx.workspaceId,
                      teamId: targetFx.teamId,
                      status: 'completed',
                      completedAt: atOffset(i + 1)
                    })

                    const noisy = i === 3 || i === 11

                    absQs.push(noisy ? 0.2 : 0)

                    yield* seedSideElement(db, {
                      experimentId: aa.id,
                      workspaceId: targetFx.workspaceId,
                      teamId: targetFx.teamId,
                      runId,
                      rootRunId: runId,
                      pairElementId: `aa-pe-${i}`,
                      arm: 'control',
                      design: 'replay',
                      inputTokens: 100,
                      latencyMs: 1000,
                      references: [
                        refEntry('f1', 'found'),
                        refEntry('f2', 'found'),
                        refEntry('f3', 'found'),
                        refEntry('f4', 'found'),
                        refEntry('f5', 'found')
                      ],
                      when: atOffset(i + 1)
                    })
                    yield* seedSideElement(db, {
                      experimentId: aa.id,
                      workspaceId: targetFx.workspaceId,
                      teamId: targetFx.teamId,
                      runId,
                      rootRunId: runId,
                      pairElementId: `aa-pe-${i}`,
                      arm: 'copy',
                      design: 'replay',
                      inputTokens: 100,
                      latencyMs: 1000,
                      references: [
                        refEntry('f1', 'found'),
                        refEntry('f2', 'found'),
                        refEntry('f3', 'found'),
                        refEntry('f4', 'found'),
                        refEntry('f5', noisy ? 'missed' : 'found')
                      ],
                      when: atOffset(i + 1)
                    })
                  }

                  // Mark replay sample drawn so auto-stop concludes it with sample_exhausted.
                  yield* db
                    .update(experiments)
                    .set({ sampleDrawnAt: atOffset(25) })
                    .where(eq(experiments.id, aa.id))
                })
              )
            )

            const evaluated = yield* run(
              KitmanDb.use(db => evaluateExperimentAutoStop(db, targetFx.owner, aa.id, { now: atOffset(30) }))
            )

            expect(evaluated.concluded).toBe(true)
            expect(evaluated.reason).toBe('sample_exhausted')
            expect(evaluated.experiment.aaFloor).toBeCloseTo(computeAAFloor(absQs, errorRate), 4)
            expect(evaluated.experiment.aaErrorRate).toBe(errorRate)

            return evaluated.experiment
          })

        const aa05 = yield* seedAAWithClusters(fx, 0.05)
        const aa01 = yield* seedAAWithClusters(fx01, 0.01)

        expect(aa01.aaFloor).toBeDefined()
        expect(aa05.aaFloor).toBeDefined()
        expect(aa01.aaFloor ?? -1).toBeGreaterThanOrEqual(aa05.aaFloor ?? 2)

        // Now starting the quality A/B succeeds and freezes the A/A floor and errorRate.
        const abStarted = yield* run(
          KitmanDb.use(db => startExperiment(db, fx.owner, abDraft.id, { userId: fx.userId }))
        )

        expect(abStarted.status).toBe('running')
        expect(abStarted.aaExperimentId).toBe(aa05.id)
        expect(abStarted.aaFloor).toBeCloseTo(aa05.aaFloor ?? -1, 6)
        expect(abStarted.aaErrorRate).toBe(0.05)

        // Seed 60 identical-quality clusters (q = 0) so the two-sided 0.05 interval shrinks inside [-floor, 1] -> not_worse!
        yield* run(
          KitmanDb.use(db =>
            Effect.gen(function* () {
              for (let i = 0; i < 60; i++) {
                const runId = yield* seedRun(db, {
                  workspaceId: fx.workspaceId,
                  teamId: fx.teamId,
                  status: 'completed',
                  completedAt: atOffset(40 + i)
                })

                yield* seedSideElement(db, {
                  experimentId: abStarted.id,
                  workspaceId: fx.workspaceId,
                  teamId: fx.teamId,
                  runId,
                  rootRunId: runId,
                  pairElementId: `ab-pe-${i}`,
                  arm: 'control',
                  design: 'paired',
                  inputTokens: 100,
                  latencyMs: 1000,
                  references: [refEntry('f1', 'found'), refEntry('f2', 'found')],
                  when: atOffset(40 + i)
                })
                yield* seedSideElement(db, {
                  experimentId: abStarted.id,
                  workspaceId: fx.workspaceId,
                  teamId: fx.teamId,
                  runId,
                  rootRunId: runId,
                  pairElementId: `ab-pe-${i}`,
                  arm: 'chal',
                  design: 'paired',
                  inputTokens: 100,
                  latencyMs: 1000,
                  references: [refEntry('f1', 'found'), refEntry('f2', 'found')],
                  when: atOffset(40 + i)
                })
              }
            })
          )
        )

        const abShown = yield* run(KitmanDb.use(db => showExperiment(db, fx.owner, abStarted.id)))
        const qVerdict = abShown.verdicts?.measures.find(m => m.measure === 'finding_fates')

        expect(qVerdict?.floor?.floor).toBeCloseTo(aa05.aaFloor ?? -1, 6)
        expect(qVerdict?.floor?.errorRate).toBe(0.05)
        expect(qVerdict?.floor?.nClusters).toBe(20)
        expect(abShown.verdicts?.aaFloor?.nClusters).toBe(20)
        expect(qVerdict?.verdict).toBe('not_worse')
      })
  )

  it.live(
    'AC5: auto-stops when every measure is decided (canceling remaining side attempts) and when replay sample is exhausted',
    () =>
      Effect.gen(function* () {
        const fx = yield* run(seedOwner())

        // 1. Auto-stop on all_decided.
        const decidedExp = yield* run(
          KitmanDb.use(db =>
            Effect.flatMap(
              createExperiment(db, fx.owner, {
                name: 'Auto stop all decided',
                match: { agent: 'fast-agent' },
                arms: [
                  { name: 'control', set: {} },
                  { name: 'chal', set: { effort: 'low' } }
                ],
                baseline: 'control',
                design: 'paired',
                unit: 'run',
                measure: { signals: ['tokens.input'] },
                errorRate: 0.05,
                userId: fx.userId
              }),
              created => startExperiment(db, fx.owner, created.id, { userId: fx.userId })
            )
          )
        )

        yield* run(
          KitmanDb.use(db =>
            Effect.gen(function* () {
              // 20 settled clusters where challenger strictly wins every time -> crosses 0.5 well before n=20.
              for (let i = 0; i < 20; i++) {
                const runId = yield* seedRun(db, {
                  workspaceId: fx.workspaceId,
                  teamId: fx.teamId,
                  status: 'completed',
                  completedAt: atOffset(i + 1)
                })

                yield* seedSideElement(db, {
                  experimentId: decidedExp.id,
                  workspaceId: fx.workspaceId,
                  teamId: fx.teamId,
                  runId,
                  rootRunId: runId,
                  pairElementId: `d-pe-${i}`,
                  arm: 'control',
                  design: 'paired',
                  inputTokens: 1000,
                  latencyMs: 2000,
                  when: atOffset(i + 1)
                })
                yield* seedSideElement(db, {
                  experimentId: decidedExp.id,
                  workspaceId: fx.workspaceId,
                  teamId: fx.teamId,
                  runId,
                  rootRunId: runId,
                  pairElementId: `d-pe-${i}`,
                  arm: 'chal',
                  design: 'paired',
                  inputTokens: 500,
                  latencyMs: 1000,
                  when: atOffset(i + 1)
                })
              }

              // Add one still-queued side attempt; auto-stop must cancel it.
              const pendingRunId = yield* seedRun(db, {
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                status: 'running',
                updatedAt: atOffset(25)
              })

              yield* seedSideElement(db, {
                experimentId: decidedExp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: pendingRunId,
                rootRunId: pendingRunId,
                pairElementId: 'd-pe-pending',
                arm: 'chal',
                design: 'paired',
                status: 'queued',
                inputTokens: 0,
                latencyMs: 0,
                when: atOffset(25)
              })
            })
          )
        )

        const stopRes = yield* run(
          KitmanDb.use(db => evaluateExperimentAutoStop(db, fx.owner, decidedExp.id, { now: atOffset(30) }))
        )

        expect(stopRes.concluded).toBe(true)
        expect(stopRes.reason).toBe('all_decided')
        expect(stopRes.experiment.status).toBe('concluded')
        expect(stopRes.experiment.concludedReason).toBe('all_decided')
        expect(stopRes.verdicts.measures[0]?.verdict).toBe('better')

        const [revisions, queuedSides] = yield* run(
          KitmanDb.use(db =>
            Effect.all([
              db
                .select({ action: experimentRevisions.action, status: experimentRevisions.status })
                .from(experimentRevisions)
                .where(eq(experimentRevisions.experimentId, decidedExp.id)),
              db
                .select({ status: experimentSideAttempts.status })
                .from(experimentSideAttempts)
                .where(eq(experimentSideAttempts.experimentId, decidedExp.id))
            ])
          )
        )

        expect(revisions.some(r => r.action === 'concluded' && r.status === 'concluded')).toBe(true)
        expect(queuedSides.every(s => s.status !== 'queued' && s.status !== 'running')).toBe(true)

        // 2. Auto-stop on replay sample exhaustion (0 qualifying candidates).
        const replayExp = yield* run(
          KitmanDb.use(db =>
            Effect.flatMap(
              createExperiment(db, fx.owner, {
                name: 'Exhausted replay',
                match: { agent: 'nobody' },
                arms: [
                  { name: 'control', set: {} },
                  { name: 'chal', set: { effort: 'low' } }
                ],
                baseline: 'control',
                design: 'replay',
                sample: { since: '2026-01-01T00:00:00.000Z', limit: 5 },
                unit: 'run',
                measure: { signals: ['tokens.input'] },
                userId: fx.userId
              }),
              created =>
                startExperiment(db, fx.owner, created.id, { userId: fx.userId, deferReplayDraw: true }).pipe(
                  Effect.tap(() => drawReplaySample(db, fx.owner, created.id, { now: atOffset(40) }))
                )
            )
          )
        )

        const replayShown = yield* run(KitmanDb.use(db => showExperiment(db, fx.owner, replayExp.id)))

        expect(replayShown.status).toBe('concluded')
        expect(replayShown.concludedReason).toBe('sample_exhausted')
        expect(replayShown.verdicts?.concludedReason).toBe('sample_exhausted')
      })
  )

  it.live('regression #1: 0-cluster concluded A/A persists aaFloor=null and cannot unblock a quality A/B start', () =>
    Effect.gen(function* () {
      const fx = yield* run(seedOwner())

      // Replay A/A with 0 qualifying candidates concludes with sample_exhausted and 0 clusters.
      const emptyAA = yield* run(
        KitmanDb.use(db =>
          Effect.flatMap(
            createExperiment(db, fx.owner, {
              name: 'Empty AA',
              match: { agent: 'empty-aa-agent' },
              arms: [
                { name: 'control', set: { effort: 'medium' } },
                { name: 'copy', set: { effort: 'medium' } }
              ],
              baseline: 'control',
              design: 'replay',
              sample: { since: '2026-01-01T00:00:00.000Z', limit: 5 },
              unit: 'run',
              measure: { signals: [], quality: 'finding_fates' },
              errorRate: 0.05,
              userId: fx.userId
            }),
            created =>
              startExperiment(db, fx.owner, created.id, { userId: fx.userId, deferReplayDraw: true }).pipe(
                Effect.tap(() => drawReplaySample(db, fx.owner, created.id, { now: atOffset(10) }))
              )
          )
        )
      )

      const [aaRow] = yield* run(
        KitmanDb.use(db => db.select().from(experiments).where(eq(experiments.id, emptyAA.id)))
      )

      expect(aaRow?.status).toBe('concluded')
      expect(aaRow?.concludedReason).toBe('sample_exhausted')
      expect(aaRow?.aaFloor).toBeNull()
      expect(aaRow?.aaErrorRate).toBeNull()

      const abDraft = yield* run(
        KitmanDb.use(db =>
          createExperiment(db, fx.owner, {
            name: 'Blocked quality AB',
            match: { agent: 'empty-aa-agent' },
            arms: [
              { name: 'control', set: { effort: 'medium' } },
              { name: 'chal', set: { effort: 'high' } }
            ],
            baseline: 'control',
            design: 'paired',
            unit: 'run',
            measure: { signals: [], quality: 'finding_fates' },
            userId: fx.userId
          })
        )
      )

      const blocked = yield* Effect.exit(
        run(KitmanDb.use(db => startExperiment(db, fx.owner, abDraft.id, { userId: fx.userId })))
      )

      expect(Exit.isFailure(blocked)).toBe(true)

      if (Exit.isFailure(blocked)) {
        const failure = Cause.findError(blocked.cause)

        expect(Result.isSuccess(failure)).toBe(true)

        if (Result.isSuccess(failure)) {
          const err = failure.success

          expect('code' in err ? err.code : undefined).toBe('experiment_aa_required')
        }
      }
    })
  )

  it.live(
    'regression #2: auto-stops automatically on root-Run finish (all_decided) and last replay side-attempt completion (sample_exhausted) without manual evaluation',
    () =>
      Effect.gen(function* () {
        const fx = yield* run(seedOwner())

        // (a) all_decided triggered purely by ProgramRunStore.finish on the 20th root Run.
        const decidedExp = yield* run(
          KitmanDb.use(db =>
            Effect.flatMap(
              createExperiment(db, fx.owner, {
                name: 'Auto stop on finish',
                match: { agent: 'auto-finish-agent' },
                arms: [
                  { name: 'control', set: {} },
                  { name: 'chal', set: { effort: 'low' } }
                ],
                baseline: 'control',
                design: 'paired',
                unit: 'run',
                measure: { signals: ['tokens.input'] },
                errorRate: 0.05,
                userId: fx.userId
              }),
              created => startExperiment(db, fx.owner, created.id, { userId: fx.userId })
            )
          )
        )

        const finalRunId = yield* run(
          KitmanDb.use(db =>
            Effect.gen(function* () {
              for (let i = 0; i < 19; i++) {
                const runId = yield* seedRun(db, {
                  workspaceId: fx.workspaceId,
                  teamId: fx.teamId,
                  status: 'completed',
                  completedAt: atOffset(i + 1)
                })

                yield* seedSideElement(db, {
                  experimentId: decidedExp.id,
                  workspaceId: fx.workspaceId,
                  teamId: fx.teamId,
                  runId,
                  rootRunId: runId,
                  pairElementId: `auto-pe-${i}`,
                  arm: 'control',
                  design: 'paired',
                  inputTokens: 1000,
                  latencyMs: 2000,
                  when: atOffset(i + 1)
                })
                yield* seedSideElement(db, {
                  experimentId: decidedExp.id,
                  workspaceId: fx.workspaceId,
                  teamId: fx.teamId,
                  runId,
                  rootRunId: runId,
                  pairElementId: `auto-pe-${i}`,
                  arm: 'chal',
                  design: 'paired',
                  inputTokens: 500,
                  latencyMs: 1000,
                  when: atOffset(i + 1)
                })
              }

              const lastRunId = yield* seedRun(db, {
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                status: 'running',
                updatedAt: atOffset(25)
              })

              yield* seedSideElement(db, {
                experimentId: decidedExp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: lastRunId,
                rootRunId: lastRunId,
                pairElementId: 'auto-pe-19',
                arm: 'control',
                design: 'paired',
                inputTokens: 1000,
                latencyMs: 2000,
                when: atOffset(24)
              })
              yield* seedSideElement(db, {
                experimentId: decidedExp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: lastRunId,
                rootRunId: lastRunId,
                pairElementId: 'auto-pe-19',
                arm: 'chal',
                design: 'paired',
                inputTokens: 500,
                latencyMs: 1000,
                when: atOffset(24)
              })

              const { runnerId, replicaId } = yield* seedRunnerReplica(db, fx.workspaceId)
              const leaseId = `lease-${createId()}`
              const fencingToken = `fence-${createId()}`
              const wuId = `wu-${createId()}`

              const now = yield* currentDate

              yield* db.insert(workUnits).values({
                id: wuId,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: lastRunId,
                kind: 'orchestration',
                status: 'active',
                resourceClass: 'io',
                leaseOwnerId: runnerId,
                leaseRunnerReplicaId: replicaId,
                leaseId,
                fencingToken,
                capacitySlot: 'slot-0',
                leaseExpiresAt: toDate(now.getTime() + 3_600_000),
                createdAt: baseTime,
                updatedAt: atOffset(25)
              })

              return { lastRunId, wuId, runnerId, replicaId, leaseId, fencingToken }
            })
          )
        )

        yield* run(
          Effect.flatMap(ProgramRunStore, s =>
            s.finish(
              {
                workUnitId: finalRunId.wuId,
                leaseOwnerId: finalRunId.runnerId,
                runnerReplicaId: finalRunId.replicaId,
                leaseId: finalRunId.leaseId,
                attempt: 1,
                fencingToken: finalRunId.fencingToken,
                capacitySlot: 'slot-0'
              },
              { status: 'completed', output: {} }
            )
          )
        )

        const shownAfterFinish = yield* run(KitmanDb.use(db => showExperiment(db, fx.owner, decidedExp.id)))

        expect(shownAfterFinish.status).toBe('concluded')
        expect(shownAfterFinish.concludedReason).toBe('all_decided')
        expect(shownAfterFinish.verdicts?.measures[0]?.verdict).toBe('better')

        // (b) replay sample_exhausted triggered purely by ProgramRunStore.completeAgentStep on the last queued side attempt.
        const replayExp = yield* run(
          KitmanDb.use(db =>
            Effect.flatMap(
              createExperiment(db, fx.owner, {
                name: 'Auto stop replay on side settle',
                match: { agent: 'auto-replay-agent' },
                arms: [
                  { name: 'control', set: {} },
                  { name: 'chal', set: { effort: 'low' } }
                ],
                baseline: 'control',
                design: 'replay',
                sample: { since: '2026-01-01T00:00:00.000Z', limit: 5 },
                unit: 'run',
                measure: { signals: ['tokens.input'] },
                errorRate: 0.05,
                userId: fx.userId
              }),
              created => startExperiment(db, fx.owner, created.id, { userId: fx.userId, deferReplayDraw: true })
            )
          )
        )

        const sideLease = yield* run(
          KitmanDb.use(db =>
            Effect.gen(function* () {
              const rId = yield* seedRun(db, {
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                status: 'completed',
                completedAt: atOffset(30)
              })

              const seeded = yield* seedSideElement(db, {
                experimentId: replayExp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: rId,
                rootRunId: rId,
                pairElementId: 'rp-pe-1',
                arm: 'chal',
                design: 'replay',
                status: 'queued',
                inputTokens: 0,
                latencyMs: 0,
                when: atOffset(31)
              })

              const { runnerId, replicaId } = yield* seedRunnerReplica(db, fx.workspaceId)
              const leaseId = `lease-${createId()}`
              const fencingToken = `fence-${createId()}`

              const now = yield* currentDate

              yield* db
                .update(stepAttempts)
                .set({
                  // SAFETY: minimal launch payload carrying the experimentSide linkage required by completeAgentStep.
                  launchJson: {
                    harness: 'pi',
                    model: 'claude-sonnet-4-5',
                    effort: 'low',
                    experimentSide: {
                      experimentId: replayExp.id,
                      sideAttemptId: seeded.sideId,
                      arm: 'chal',
                      pairElementId: 'rp-pe-1'
                    }
                  } as never
                })
                .where(eq(stepAttempts.id, seeded.attemptId))

              yield* db
                .update(experimentSideAttempts)
                .set({ outputJson: { summary: 'ok', findings: [] } })
                .where(eq(experimentSideAttempts.id, seeded.sideId))

              yield* db.insert(workUnits).values({
                id: seeded.attemptId,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: rId,
                kind: 'agent_step',
                status: 'active',
                resourceClass: 'io',
                leaseOwnerId: runnerId,
                leaseRunnerReplicaId: replicaId,
                leaseId,
                fencingToken,
                capacitySlot: 'slot-0',
                leaseExpiresAt: toDate(now.getTime() + 3_600_000),
                createdAt: baseTime,
                updatedAt: atOffset(31)
              })

              yield* db
                .update(experiments)
                .set({ sampleDrawnAt: atOffset(30) })
                .where(eq(experiments.id, replayExp.id))

              return {
                workUnitId: seeded.attemptId,
                leaseOwnerId: runnerId,
                runnerReplicaId: replicaId,
                leaseId,
                attempt: 1,
                fencingToken,
                capacitySlot: 'slot-0'
              }
            })
          )
        )

        yield* run(Effect.flatMap(ProgramRunStore, s => s.completeAgentStep(sideLease, { status: 'completed' })))

        const replayShown = yield* run(KitmanDb.use(db => showExperiment(db, fx.owner, replayExp.id)))

        expect(replayShown.status).toBe('concluded')
        expect(replayShown.concludedReason).toBe('sample_exhausted')
      })
  )

  it.live(
    'regression #3: shadow quality Experiment resolves live baseline findings from review_findings and computes q instead of missingData',
    () =>
      Effect.gen(function* () {
        const fx = yield* run(seedOwner())

        // Seed a concluded A/A so the shadow quality A/B can start.
        yield* run(
          KitmanDb.use(db =>
            db.insert(experiments).values({
              id: `aa-${createId()}`,
              workspaceId: fx.workspaceId,
              teamId: fx.teamId,
              name: 'Shadow AA',
              matchJson: { agent: 'shadow-reviewer' },
              armsJson: [
                { name: 'control', set: {} },
                { name: 'copy', set: {} }
              ],
              baseline: 'control',
              design: 'shadow',
              unit: 'run',
              measureJson: { signals: [], quality: 'finding_fates' },
              errorRate: 0.05,
              stop: 'auto',
              status: 'concluded',
              revision: 3,
              startedAt: baseTime,
              stoppedAt: baseTime,
              aaFloor: 0.25,
              aaErrorRate: 0.05,
              concludedReason: 'sample_exhausted',
              createdBy: fx.userId,
              createdAt: baseTime,
              updatedAt: baseTime,
              deletedAt: null
            })
          )
        )

        const shadowExp = yield* run(
          KitmanDb.use(db =>
            Effect.flatMap(
              createExperiment(db, fx.owner, {
                name: 'Shadow quality AB',
                match: { agent: 'shadow-reviewer' },
                arms: [
                  { name: 'control', set: {} },
                  { name: 'chal', set: { effort: 'high' } }
                ],
                baseline: 'control',
                design: 'shadow',
                unit: 'run',
                measure: { signals: [], quality: 'finding_fates' },
                errorRate: 0.05,
                userId: fx.userId
              }),
              created => startExperiment(db, fx.owner, created.id, { userId: fx.userId })
            )
          )
        )

        yield* run(
          KitmanDb.use(db =>
            Effect.gen(function* () {
              const rId = yield* seedRun(db, {
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                status: 'completed',
                completedAt: atOffset(10)
              })

              const liveAttemptId = `live-${createId()}`
              const otherAttemptId = `other-${createId()}`

              yield* db.insert(stepAttempts).values([
                {
                  id: liveAttemptId,
                  workspaceId: fx.workspaceId,
                  teamId: fx.teamId,
                  runId: rId,
                  stepKey: 'review:security',
                  sequence: 1,
                  required: true,
                  attempt: 1,
                  status: 'completed',
                  inputManifestJson: { manifestVersion: 1, assembledAt: baseTime.toISOString(), entries: [] },
                  executionJson: { metadata: { seat: 'security' } },
                  reviewEvidenceJson: [],
                  createdAt: baseTime,
                  completedAt: atOffset(10),
                  updatedAt: atOffset(10)
                },
                {
                  id: otherAttemptId,
                  workspaceId: fx.workspaceId,
                  teamId: fx.teamId,
                  runId: rId,
                  stepKey: 'review:logic',
                  sequence: 2,
                  required: true,
                  attempt: 1,
                  status: 'completed',
                  inputManifestJson: { manifestVersion: 1, assembledAt: baseTime.toISOString(), entries: [] },
                  executionJson: { metadata: { seat: 'logic' } },
                  reviewEvidenceJson: [],
                  createdAt: baseTime,
                  completedAt: atOffset(10),
                  updatedAt: atOffset(10)
                }
              ])

              // Live baseline raised f1 only; f2 was raised by another seat (live missed f2).
              yield* db.insert(reviewFindings).values([
                {
                  reviewLineage: 'lin-shadow',
                  findingId: 'f1',
                  workspaceId: fx.workspaceId,
                  reviewRunId: rId,
                  raisedBy: [liveAttemptId],
                  seats: ['security'],
                  severity: 'major',
                  blocking: true,
                  fate: 'open',
                  fateHistoryJson: [{ fate: 'open', at: baseTime.toISOString(), source: rId }],
                  createdAt: baseTime,
                  updatedAt: baseTime
                },
                {
                  reviewLineage: 'lin-shadow',
                  findingId: 'f2',
                  workspaceId: fx.workspaceId,
                  reviewRunId: rId,
                  raisedBy: [otherAttemptId],
                  seats: ['security'],
                  severity: 'major',
                  blocking: true,
                  fate: 'open',
                  fateHistoryJson: [{ fate: 'open', at: baseTime.toISOString(), source: rId }],
                  createdAt: baseTime,
                  updatedAt: baseTime
                }
              ])

              yield* db.insert(experimentPairElements).values({
                id: `pe-${createId()}`,
                experimentId: shadowExp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: rId,
                liveStepAttemptId: liveAttemptId,
                pairElementId: liveAttemptId,
                design: 'shadow',
                status: 'complete',
                liveArmUnavailable: false,
                liveHasOutput: true,
                expectedArmsJson: ['chal'],
                createdAt: baseTime,
                updatedAt: atOffset(10),
                completedAt: atOffset(10)
              })

              // Challenger found both f1 and f2 => found_A = 1, found_B = 2, union = 2 => q = +0.5!
              yield* seedSideElement(db, {
                experimentId: shadowExp.id,
                workspaceId: fx.workspaceId,
                teamId: fx.teamId,
                runId: rId,
                rootRunId: rId,
                pairElementId: liveAttemptId,
                arm: 'chal',
                design: 'shadow',
                inputTokens: 900,
                latencyMs: 1200,
                references: [refEntry('f1', 'found', 'lin-shadow'), refEntry('f2', 'found', 'lin-shadow')],
                seat: 'security',
                round: 1,
                when: atOffset(10)
              })
            })
          )
        )

        const shown = yield* run(KitmanDb.use(db => showExperiment(db, fx.owner, shadowExp.id)))
        const qVerdict = shown.verdicts?.measures.find(m => m.measure === 'finding_fates')
        const expectedCi = bettingConfidenceSequence([0.5], { alpha: 0.05, domain: 'signed' })

        expect(qVerdict?.nClusters).toBe(1)
        expect(qVerdict?.excluded.missingData).toBe(0)
        expect(qVerdict?.interval.low).toBeCloseTo(expectedCi.low, 4)
        expect(qVerdict?.interval.high).toBeCloseTo(expectedCi.high, 4)
      })
  )

  it.live(
    'post-tx auto-stop helpers swallow and log transient errors while direct evaluateExperimentAutoStop propagates them',
    () =>
      Effect.gen(function* () {
        const fx = yield* run(seedOwner())

        const exp = yield* run(
          KitmanDb.use(db =>
            Effect.flatMap(
              createExperiment(db, fx.owner, {
                name: 'Auto-stop error handling',
                match: { agent: 'auto-stop-error-agent' },
                arms: [
                  { name: 'control', set: {} },
                  { name: 'chal', set: { effort: 'low' } }
                ],
                baseline: 'control',
                design: 'paired',
                unit: 'run',
                measure: { signals: ['tokens.input'] },
                errorRate: 0.05,
                userId: fx.userId
              }),
              created => startExperiment(db, fx.owner, created.id, { userId: fx.userId })
            )
          )
        )

        const runId = yield* run(
          KitmanDb.use(db =>
            seedRun(db, {
              workspaceId: fx.workspaceId,
              teamId: fx.teamId,
              status: 'completed',
              completedAt: atOffset(5)
            })
          )
        )

        const warnings: unknown[] = []

        const captureLogger = Logger.layer(
          [
            Logger.make(({ logLevel, message }) => {
              if (logLevel === 'Warn') warnings.push(message)
            })
          ],
          { mergeWithExisting: false }
        )

        const transientTxError = new ApplicationError('transient_failure', 'transient auto-stop transaction failure')
        const transientExecuteError = new ApplicationError('transient_failure', 'transient auto-stop execute failure')

        const failMethod = (db: typeof KitmanDb.Service, method: 'transaction' | 'execute', error: ApplicationError) =>
          new Proxy(db, {
            get(target, prop) {
              if (prop === method) return () => Effect.fail(error)

              if (prop === 'select') return target.select.bind(target)

              if (prop === 'selectDistinct') return target.selectDistinct.bind(target)

              if (prop === 'execute') return target.execute.bind(target)

              if (prop === 'transaction') return target.transaction.bind(target)

              return undefined
            }
          })

        // Direct evaluateExperimentAutoStop must still propagate non-NotFound errors.
        const directExit = yield* run(
          KitmanDb.use(db =>
            Effect.exit(evaluateExperimentAutoStop(failMethod(db, 'transaction', transientTxError), fx.owner, exp.id))
          )
        )

        expect(Exit.isFailure(directExit)).toBe(true)

        if (Exit.isFailure(directExit)) {
          expect(Cause.squash(directExit.cause)).toBe(transientTxError)
        }

        // evaluateAutoStopForExperimentIds swallows and logs non-NotFound errors per Experiment.
        const idResults = yield* run(
          KitmanDb.use(db =>
            evaluateAutoStopForExperimentIds(failMethod(db, 'transaction', transientTxError), fx.workspaceId, [
              exp.id
            ]).pipe(Effect.provide(captureLogger))
          )
        )

        expect(idResults).toEqual([])
        expect(warnings).toContainEqual([
          'experiment_auto_stop_failed',
          { workspaceId: fx.workspaceId, experimentId: exp.id },
          'transient auto-stop transaction failure'
        ])

        warnings.length = 0

        // evaluateAutoStopForRunCluster swallows and logs query failures without rejecting.
        const clusterResults = yield* run(
          KitmanDb.use(db =>
            evaluateAutoStopForRunCluster(failMethod(db, 'execute', transientExecuteError), fx.workspaceId, runId).pipe(
              Effect.provide(captureLogger)
            )
          )
        )

        expect(clusterResults).toEqual([])
        expect(warnings).toContainEqual([
          'experiment_auto_stop_failed',
          { workspaceId: fx.workspaceId, runId },
          'transient auto-stop execute failure'
        ])
      })
  )
})
