import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId, mintStepCredential, type AgentStepWorkUnit } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  experimentSideAttempts,
  kits,
  kitVersions,
  members,
  organizations,
  repoBindings,
  runJournalDeferreds,
  runnerReplicas,
  runners,
  runs,
  signals,
  stepAttempts,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { TeamReader } from '@kitman/db/team-reader'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, desc, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { UnchangedDeployFiles } from './deploy-approvals.test-support'
import { createExperiment, startExperiment, stopExperiment } from './experiment'
import {
  enqueueExperimentSideAttempt,
  experimentOverheadTokens,
  experimentSideGrantFor,
  experimentStepPrefix,
  isExperimentSideAttempt,
  listExperimentSideAttempts,
  listExperimentSideOutputs
} from './experiment-side-attempts'
import { createModelProfile, updateModelProfile } from './model-profile'
import { insertAgentStepUnit } from './program-journal'
import { claimInOrder, ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { runDisplays } from './run-displays'
import { RunService, RunServiceLive } from './run.service'

const testSecret = 'test-step-credential-secret-kit-837'

const client = scratchDatabase('exp-side')

describe('experiment side attempts (KIT-837)', () => {
  const database = KitmanDbLive.pipe(Layer.provideMerge(client))
  const tasks = TasksLive.pipe(Layer.provide(database))
  const notifications = NotificationsPgLive.pipe(Layer.provide(database))
  const base = Layer.mergeAll(database, tasks, notifications, UnchangedDeployFiles)
  const store = ProgramRunStoreLive.pipe(Layer.provide(base))
  const runService = RunServiceLive.pipe(Layer.provide(base))
  const appLayer = Layer.mergeAll(base, store, runService)
  const runtime = ManagedRuntime.make(appLayer)

  afterAll(() => runtime.dispose())

  const leaseOf = (unit: {
    readonly id: string
    readonly leaseOwnerId: string | null
    readonly leaseRunnerReplicaId: string | null
    readonly leaseId: string | null
    readonly fencingToken: string | null
    readonly capacitySlot: string | null
  }) => {
    if (
      unit.leaseOwnerId === null ||
      unit.leaseRunnerReplicaId === null ||
      unit.leaseId === null ||
      unit.fencingToken === null ||
      unit.capacitySlot === null
    )
      throw new Error('Expected leased work unit')

    return {
      workUnitId: unit.id,
      leaseOwnerId: unit.leaseOwnerId,
      runnerReplicaId: unit.leaseRunnerReplicaId,
      leaseId: unit.leaseId,
      attempt: 1,
      fencingToken: unit.fencingToken,
      capacitySlot: unit.capacitySlot
    }
  }

  const requiredClaimed = <W extends { readonly claimed: { readonly unit: U } }, U>(work: W | undefined) => {
    if (work === undefined) throw new Error('Expected claimed work unit')

    return work.claimed.unit
  }

  const requiredService = <T>(value: T | undefined, name: string): T => {
    if (value === undefined) throw new Error(`Expected ${name}`)

    return value
  }

  const run = <A, E>(
    effect: Effect.Effect<A, E, KitmanDb | ProgramRunStore | RunService>,
    reader?: { readonly person: string | undefined; readonly runner?: string }
  ) =>
    Effect.promise(() =>
      runtime.runPromise(reader === undefined ? effect : effect.pipe(Effect.provideService(TeamReader, reader)))
    )

  const hoursAgo = (hours: number) => toDate(wallClockMillis() - hours * 3_600_000)

  const seedFixture = (options?: {
    readonly privateTeam?: boolean
    readonly maxConcurrentRuns?: number
    readonly withRepo?: boolean
    readonly runStatus?: 'running' | 'completed'
    readonly runCreatedAt?: Date
  }) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const workspaceId = createId()
      const ownerUserId = createId()
      const outsiderUserId = createId()
      const kitVersionId = createId()
      const hostId = createId()
      const agentId = createId()
      const runnerId = createId()
      const replicaId = createId()
      const now = toDate(wallClockMillis())

      yield* db.insert(users).values([
        { id: ownerUserId, name: 'Owner', email: `${ownerUserId}@example.test`, createdAt: now, updatedAt: now },
        {
          id: outsiderUserId,
          name: 'Outsider',
          email: `${outsiderUserId}@example.test`,
          createdAt: now,
          updatedAt: now
        }
      ])

      yield* db.insert(organizations).values({
        id: workspaceId,
        name: `Workspace ${workspaceId}`,
        slug: `ws-${workspaceId}`,
        createdAt: now
      })

      yield* db.insert(members).values([
        { id: createId(), organizationId: workspaceId, userId: ownerUserId, role: 'owner', createdAt: now },
        { id: createId(), organizationId: workspaceId, userId: outsiderUserId, role: 'member', createdAt: now }
      ])

      const teamId = createId()
      const teamKey = `T${teamId.slice(-4).toUpperCase()}`

      yield* seedTeam(db, { workspaceId, teamId, key: teamKey })

      if (options?.privateTeam === true)
        yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, teamId))

      yield* db.insert(teamMembers).values({
        id: createId(),
        teamId,
        userId: ownerUserId,
        createdAt: now
      })

      const taskId = createId()

      yield* seedTask(db, { id: taskId, workspaceId, teamId, key: teamKey, number: 1 })

      yield* deployedLoop({
        workspaceId,
        digest: digestSha256(workspaceId, 'hex'),
        loopSlug: 'build',
        manifest: { id: 'build', capabilities: ['verify', 'measure', 'ask'], checkout: 'none' },
        bundle: workspaceId
      })

      const [version] = yield* db
        .select({ id: kitVersions.id })
        .from(kitVersions)
        .innerJoin(kits, eq(kits.id, kitVersions.kitId))
        .where(eq(kits.workspaceId, workspaceId))

      const resolvedKitVersionId = version?.id ?? kitVersionId

      yield* db.insert(agentHosts).values({
        id: hostId,
        createdAt: now,
        updatedAt: now
      })

      yield* db.insert(agents).values({
        id: agentId,
        hostId,
        name: `agent-${agentId}`,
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
        name: `runner-${runnerId}`,
        status: 'active',
        lastHeartbeatAt: now,
        capabilitiesJson: {
          harnesses: ['pi', 'codex'],
          configWriters: [],
          sandboxBackends: ['host'],
          deliveryTools: [],
          bun: { available: true },
          secretProviderTypes: [],
          resourceLimits: {},
          profile: true
        },
        createdAt: now,
        updatedAt: now
      })

      const concurrency = options?.maxConcurrentRuns

      const capacityJson =
        concurrency === undefined ? {} : { ioConcurrency: concurrency, computeConcurrency: concurrency }

      yield* db.insert(runnerReplicas).values({
        id: replicaId,
        workspaceId,
        runnerId,
        name: replicaId,
        status: 'active',
        healthStatus: 'healthy',
        drainState: 'accepting',
        capacityJson,
        lastHeartbeatAt: now,
        createdAt: now,
        updatedAt: now
      })

      let repoBindingId: string | null = null

      if (options?.withRepo === true) {
        repoBindingId = createId()
        yield* db.insert(repoBindings).values({
          id: repoBindingId,
          workspaceId,
          teamId,
          provider: 'github',
          host: 'github.com',
          owner: 'kitman',
          name: `repo-${repoBindingId}`,
          defaultTargetBranch: 'main',
          status: 'active'
        })
      }

      const runId = createId()
      const runCreatedAt = options?.runCreatedAt ?? hoursAgo(4)

      yield* db.insert(runs).values({
        id: runId,
        workspaceId,
        teamId,
        taskId,
        loopId: 'build',
        resourceVersion: 1,
        claimable: false,
        kitVersionId: resolvedKitVersionId,
        kitBundleDigest: digestSha256(workspaceId, 'hex'),
        repoBindingId,
        headRevision: 'aaa000',
        status: options?.runStatus ?? 'running',
        // SAFETY: minimal run state satisfying the jsonb column shape for tests.
        stateJson: {} as never,
        // SAFETY: minimal capability list for test fixture runs.
        grantedCapabilities: ['verify', 'measure', 'ask'] as never,
        // SAFETY: minimal manual trigger payload satisfying the jsonb column shape for tests.
        triggerJson: {
          event: 'manual.requested',
          source: 'manual',
          receivedAt: runCreatedAt.toISOString(),
          metadata: { requestedByUserId: ownerUserId }
        } as never,
        createdAt: runCreatedAt,
        updatedAt: runCreatedAt
      })

      const claimant = {
        workspaceId,
        teamIds: [teamId],
        everyTeam: true,
        wholeWorkspace: true,
        runnerId,
        runnerReplicaId: replicaId,
        pool: 'io' as const,
        capacitySlot: 'slot-1',
        harnesses: ['pi', 'codex'],
        sandboxBackends: ['host'],
        measures: true,
        readsProfiles: true
      }

      return {
        workspaceId,
        teamId,
        ownerUserId,
        outsiderUserId,
        taskId,
        kitVersionId: resolvedKitVersionId,
        runnerId,
        replicaId,
        repoBindingId,
        runId,
        claimant
      }
    })

  const seedRunningExperiment = (
    owner: { readonly workspaceId: string; readonly teamId?: string },
    userId: string,
    options?: {
      readonly pinnedProfileName?: string
      readonly armSkills?: readonly string[]
      readonly armInstructions?: string
    }
  ) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const profileName = options?.pinnedProfileName ?? 'fast-pi'

      const profile = yield* createModelProfile(db, owner, {
        name: profileName,
        harness: 'pi',
        model: 'claude-sonnet-4-5',
        effort: 'medium',
        userId
      })

      const exp = yield* createExperiment(db, owner, {
        name: `exp-${createId()}`,
        match: { agent: 'reviewer' },
        arms: [
          { name: 'control', set: { candidates: [profileName] } },
          {
            name: 'challenger',
            set: {
              candidates: [{ harness: 'codex', model: 'gpt-5', effort: 'high' }],
              ...(options?.armSkills === undefined ? undefined : { skills: { add: [...options.armSkills] } }),
              ...(options?.armInstructions === undefined
                ? undefined
                : { instructions: [{ section: 'Guidance', mode: 'append' as const, text: options.armInstructions }] })
            }
          }
        ],
        baseline: 'control',
        design: 'paired',
        unit: 'step',
        measure: { signals: ['tokens.input'] },
        userId
      })

      const started = yield* startExperiment(db, owner, exp.id, { userId })

      // Edit the Profile AFTER starting: queued side attempts must still resolve the pinned revision (rev 1).
      yield* updateModelProfile(db, owner, profileName, {
        harness: 'codex',
        model: 'gpt-9-edited',
        userId
      })

      return { experiment: started, profile }
    })

  const seedLiveStep = (
    fixture: {
      readonly workspaceId: string
      readonly teamId: string
      readonly taskId: string
      readonly kitVersionId: string
    },
    createdAt: Date,
    options?: {
      readonly deferredName?: string
      readonly runStatus?: 'running' | 'completed'
      readonly priority?: number
    }
  ) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const runId = createId()
      const stepId = createId()

      yield* db.insert(runs).values({
        id: runId,
        workspaceId: fixture.workspaceId,
        teamId: fixture.teamId,
        taskId: fixture.taskId,
        loopId: 'build',
        resourceVersion: 1,
        claimable: false,
        kitVersionId: fixture.kitVersionId,
        kitBundleDigest: digestSha256(fixture.workspaceId, 'hex'),
        status: options?.runStatus ?? 'running',
        // SAFETY: minimal run state satisfying the jsonb column shape for tests.
        stateJson: {} as never,
        // SAFETY: minimal capability list for test fixture runs.
        grantedCapabilities: ['verify', 'measure', 'ask'] as never,
        // SAFETY: minimal manual trigger payload satisfying the jsonb column shape for tests.
        triggerJson: { event: 'manual.requested', source: 'manual', receivedAt: createdAt.toISOString() } as never,
        createdAt,
        updatedAt: createdAt
      })

      const launchJson = {
        role: 'builder',
        agentId: 'builder',
        harness: 'pi',
        prompt: 'Live work',
        outputSchema: { type: 'object' },
        resourceClass: 'io' as const
      }

      yield* db.insert(stepAttempts).values({
        id: stepId,
        workspaceId: fixture.workspaceId,
        teamId: fixture.teamId,
        taskId: fixture.taskId,
        runId,
        stepKey: 'build:1',
        sequence: 1,
        required: false,
        outputRejections: 0,
        reviewEvidenceJson: [],
        attempt: 1,
        status: 'waiting',
        deferredName: options?.deferredName ?? `agent_work/${createId()}`,
        checkout: 'none',
        inputManifestJson: { manifestVersion: 1, assembledAt: createdAt.toISOString(), entries: [] },
        // SAFETY: minimal agent execution payload satisfying the jsonb column shape for tests.
        executionJson: { agent: { id: 'builder' } } as never,
        launchJson,
        createdAt,
        updatedAt: createdAt
      })

      yield* insertAgentStepUnit(db, {
        id: stepId,
        workspaceId: fixture.workspaceId,
        teamId: fixture.teamId,
        runId,
        launchJson,
        createdAt
      })

      return { runId, stepId }
    })

  const claimNext = (claimant: {
    readonly workspaceId: string
    readonly teamIds: readonly string[]
    readonly everyTeam: boolean
    readonly wholeWorkspace: boolean
    readonly runnerId: string
    readonly runnerReplicaId: string
    readonly pool: 'io'
    readonly capacitySlot: string
    readonly harnesses: readonly string[]
    readonly sandboxBackends: readonly string[]
    readonly measures: boolean
    readonly readsProfiles: boolean
  }) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore
      const idempotencyKey = createId()

      type StepClaim = {
        readonly attempt: { readonly id: string }
        readonly unit: {
          readonly id: string
          readonly leaseOwnerId: string | null
          readonly leaseRunnerReplicaId: string | null
          readonly leaseId: string | null
          readonly fencingToken: string | null
          readonly capacitySlot: string | null
        }
        readonly steering: readonly string[]
        readonly intent?: string
      }

      type ClaimedEntry = {
        readonly kind:
          | 'agent_step'
          | 'finished_judgement'
          | 'experiment_side_attempt'
          | 'orchestration'
          | 'capture'
          | 'verification'
        readonly claimed: StepClaim
      }

      const asEmptyStep: StepClaim = {
        attempt: { id: '' },
        unit: {
          id: '',
          leaseOwnerId: null,
          leaseRunnerReplicaId: null,
          leaseId: null,
          fencingToken: null,
          capacitySlot: null
        },
        steering: []
      }

      return yield* claimInOrder<ClaimedEntry>(
        pass => store.claimOrder({ ...claimant, ...pass, idempotencyKey }),
        (kind, pass) => {
          if (kind === 'agent_step')
            return store
              .claimAgentStep({ ...claimant, ...pass, idempotencyKey })
              .pipe(Effect.map(claimed => (claimed === undefined ? undefined : { kind, claimed })))

          if (kind === 'finished_judgement')
            return store
              .claimAgentStep({ ...claimant, ...pass, idempotencyKey, finishedJudgement: true })
              .pipe(Effect.map(claimed => (claimed === undefined ? undefined : { kind, claimed })))

          if (kind === 'experiment_side_attempt')
            return store
              .claimAgentStep({ ...claimant, ...pass, idempotencyKey, experimentSideAttempt: true })
              .pipe(Effect.map(claimed => (claimed === undefined ? undefined : { kind, claimed })))

          if (kind === 'orchestration')
            return store
              .claimOrchestration({ ...claimant, ...pass, idempotencyKey })
              .pipe(Effect.map(claimed => (claimed === undefined ? undefined : { kind, claimed: asEmptyStep })))

          if (kind === 'capture')
            return store
              .claimCapture({ ...claimant, idempotencyKey, turn: pass.turn })
              .pipe(Effect.map(claimed => (claimed === undefined ? undefined : { kind, claimed: asEmptyStep })))

          return store
            .claimVerification({ ...claimant, ...pass, idempotencyKey })
            .pipe(Effect.map(claimed => (claimed === undefined ? undefined : { kind, claimed: asEmptyStep })))
        }
      )
    })

  it.live(
    'AC1: claims live work and finished Judgements before queued side attempts, pinning resolveWithArm brief',
    () =>
      Effect.gen(function* () {
        const fixture = yield* run(seedFixture({ runCreatedAt: hoursAgo(24) }))
        const owner = { workspaceId: fixture.workspaceId, teamId: fixture.teamId }

        const { experiment } = yield* run(
          seedRunningExperiment(owner, fixture.ownerUserId, {
            armSkills: ['strict-review'],
            armInstructions: 'Check edge cases'
          })
        )

        const queued = yield* run(
          KitmanDb.use(db =>
            enqueueExperimentSideAttempt(db, {
              owner,
              experimentId: experiment.id,
              runId: fixture.runId,
              arm: 'control',
              pairElementId: 'pair-1',
              pinnedCommitSha: '0123456789abcdef0123456789abcdef01234567',
              checkout: 'read',
              role: 'reviewer',
              prompt: 'Review the diff',
              outputSchema: { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] },
              step: {
                agent: { id: 'reviewer', extendsChain: ['reviewer'] },
                skills: ['base-skill'],
                instructions: '## Base\nBe thorough.'
              }
            })
          )
        )

        // Verify deferredName uses `experiment/` prefix and resolveWithArm pinned profile revision 1 (not edited rev 2).
        const [attemptRow] = yield* run(
          KitmanDb.use(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, queued.stepAttemptId)))
        )

        expect(attemptRow?.deferredName?.startsWith(experimentStepPrefix)).toBe(true)
        expect(isExperimentSideAttempt({ deferredName: attemptRow?.deferredName ?? null })).toBe(true)
        expect(attemptRow?.baseRevision).toBe('0123456789abcdef0123456789abcdef01234567')
        expect(attemptRow?.branch).toBeNull()
        expect(attemptRow?.launchJson?.choices).toEqual([
          { harness: 'pi', model: 'claude-sonnet-4-5', effort: 'medium' }
        ])
        expect(attemptRow?.choiceRecordJson?.arm).toMatchObject({
          experimentId: experiment.id,
          arm: 'control',
          role: 'side'
        })

        // Live step and finished Judgement are YOUNGER than the side attempt's Run.
        const judgement = yield* run(
          seedLiveStep(fixture, hoursAgo(2), { deferredName: 'judgement/final', runStatus: 'completed' })
        )

        const live = yield* run(seedLiveStep(fixture, hoursAgo(1)))

        // Live step claim alone NEVER picks up a side attempt.
        const onlyLiveClaim = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.claimAgentStep({
              ...fixture.claimant,
              capacitySlot: 'slot-live',
              idempotencyKey: createId()
            })
          )
        )

        expect(onlyLiveClaim?.attempt.id).toBe(live.stepId)

        // Claim order puts finished Judgement ahead of experiment side attempt.
        const second = yield* run(claimNext({ ...fixture.claimant, capacitySlot: 'slot-2' }))
        expect(second.kinds).toEqual(['finished_judgement', 'experiment_side_attempt'])
        expect(second.work?.kind).toBe('finished_judgement')
        expect(second.work?.claimed.attempt.id).toBe(judgement.stepId)

        // Now that no live work or finished Judgement remains, the side attempt is claimed.
        const third = yield* run(claimNext({ ...fixture.claimant, capacitySlot: 'slot-3' }))
        expect(third.kinds).toEqual(['experiment_side_attempt'])
        expect(third.work?.kind).toBe('experiment_side_attempt')
        expect(third.work?.claimed.attempt.id).toBe(queued.stepAttemptId)
        expect(third.work?.claimed.steering).toEqual([])
        expect(third.work?.claimed.intent).toBeUndefined()

        // Its side attempt row transitions to `running`.
        const [sideRow] = yield* run(
          KitmanDb.use(db =>
            db
              .select()
              .from(experimentSideAttempts)
              .where(eq(experimentSideAttempts.stepAttemptId, queued.stepAttemptId))
          )
        )

        expect(sideRow?.status).toBe('running')
      })
  )

  it.live(
    'AC2: running side attempt yields on full replica when live work waits, records overhead tokens, and re-queues',
    () =>
      Effect.gen(function* () {
        const fixture = yield* run(seedFixture({ maxConcurrentRuns: 1 }))
        const owner = { workspaceId: fixture.workspaceId, teamId: fixture.teamId }
        const { experiment } = yield* run(seedRunningExperiment(owner, fixture.ownerUserId))

        const queued = yield* run(
          KitmanDb.use(db =>
            enqueueExperimentSideAttempt(db, {
              owner,
              experimentId: experiment.id,
              runId: fixture.runId,
              arm: 'challenger',
              pairElementId: 'pair-yield-1',
              pinnedCommitSha: 'abcdef0123456789abcdef0123456789abcdef01',
              checkout: 'read',
              role: 'reviewer',
              prompt: 'Review commit',
              outputSchema: { type: 'object' },
              step: {
                agent: { id: 'reviewer', extendsChain: ['reviewer'] }
              }
            })
          )
        )

        const claimed = yield* run(claimNext(fixture.claimant))
        expect(claimed.work?.kind).toBe('experiment_side_attempt')
        const lease = leaseOf(requiredClaimed(claimed.work))

        // While no live work waits, the side attempt keeps its slot.
        const yieldedEmpty = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.yieldExperimentSideAttempt(lease, Effect.succeed(fixture.claimant))
          )
        )

        expect(yieldedEmpty).toBe(false)

        // Now live work waits and the replica has no free slot -> yield!
        const live = yield* run(seedLiveStep(fixture, hoursAgo(1)))

        const yieldedNow = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.yieldExperimentSideAttempt(lease, Effect.succeed(fixture.claimant))
          )
        )

        expect(yieldedNow).toBe(true)

        // Late token report from Runner after yield still counts as Experiment overhead and never enters signals!
        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.completeAgentStep(lease, {
              status: 'canceled',
              failureSummary: 'It gave its Runner slot to waiting live work',
              tokens: { input: 1200, output: 300, cached: 100 }
            })
          )
        )

        const [firstAttempt] = yield* run(
          KitmanDb.use(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, queued.stepAttemptId)))
        )

        expect(firstAttempt?.status).toBe('canceled')

        const allSide = yield* run(
          KitmanDb.use(db => listExperimentSideAttempts(db, owner, experiment.id)),
          { person: fixture.ownerUserId }
        )

        expect(allSide).toHaveLength(2)
        const [firstSide, requeuedSide] = allSide

        if (firstSide === undefined || requeuedSide === undefined)
          return yield* Effect.die('Expected yielded and re-queued side attempts')

        expect(firstSide).toMatchObject({
          status: 'yielded',
          overhead: true,
          attemptNumber: 1,
          tokensReported: true,
          inputTokens: 1200,
          outputTokens: 300,
          cachedTokens: 100
        })

        expect(requeuedSide).toMatchObject({
          status: 'queued',
          overhead: false,
          attemptNumber: 2,
          pairElementId: 'pair-yield-1',
          arm: 'challenger',
          pinnedCommitSha: 'abcdef0123456789abcdef0123456789abcdef01',
          yieldedFromAttemptId: firstSide.id
        })

        // Overhead is excluded from non-overhead pair views.
        const nonOverhead = yield* run(
          KitmanDb.use(db => listExperimentSideAttempts(db, owner, experiment.id, { includeOverhead: false })),
          { person: fixture.ownerUserId }
        )

        expect(nonOverhead.map(row => row.id)).toEqual([requeuedSide.id])

        // Overhead token summary includes the yielded attempt's tokens.
        const overhead = yield* run(
          KitmanDb.use(db => experimentOverheadTokens(db, owner, experiment.id)),
          { person: fixture.ownerUserId }
        )

        expect(overhead).toEqual({ yieldedCount: 1, input: 1200, output: 300, cached: 100 })

        // Yielded side attempt emitted NO Signals (never enters pair signals).
        const emittedSignals = yield* run(
          KitmanDb.use(db => db.select().from(signals).where(eq(signals.subjectId, queued.stepAttemptId)))
        )

        expect(emittedSignals).toHaveLength(0)

        // The freed slot now claims the waiting live step.
        const next = yield* run(claimNext(fixture.claimant))
        expect(next.work?.kind).toBe('agent_step')
        expect(next.work?.claimed.attempt.id).toBe(live.stepId)
      })
  )

  it.live('stop cancels queued and running side attempts, prevents re-queue on yield, and isolates workspaces', () =>
    Effect.gen(function* () {
      const f1 = yield* run(seedFixture({ maxConcurrentRuns: 1 }))
      const f2 = yield* run(seedFixture({ maxConcurrentRuns: 1 }))
      const o1 = { workspaceId: f1.workspaceId, teamId: f1.teamId }
      const o2 = { workspaceId: f2.workspaceId, teamId: f2.teamId }

      const { experiment: e1 } = yield* run(seedRunningExperiment(o1, f1.ownerUserId))
      const { experiment: e2 } = yield* run(seedRunningExperiment(o2, f2.ownerUserId))

      const runningSide = yield* run(
        KitmanDb.use(db =>
          enqueueExperimentSideAttempt(db, {
            owner: o1,
            experimentId: e1.id,
            runId: f1.runId,
            arm: 'control',
            pairElementId: 'stop-running',
            pinnedCommitSha: '1111111111111111111111111111111111111111',
            checkout: 'read',
            role: 'reviewer',
            prompt: 'Running',
            outputSchema: { type: 'object' },
            step: { agent: { id: 'reviewer', extendsChain: ['reviewer'] } }
          })
        )
      )

      const queuedSide = yield* run(
        KitmanDb.use(db =>
          enqueueExperimentSideAttempt(db, {
            owner: o1,
            experimentId: e1.id,
            runId: f1.runId,
            arm: 'challenger',
            pairElementId: 'stop-queued',
            pinnedCommitSha: '1111111111111111111111111111111111111111',
            checkout: 'read',
            role: 'reviewer',
            prompt: 'Queued',
            outputSchema: { type: 'object' },
            step: { agent: { id: 'reviewer', extendsChain: ['reviewer'] } }
          })
        )
      )

      const otherWorkspaceSide = yield* run(
        KitmanDb.use(db =>
          enqueueExperimentSideAttempt(db, {
            owner: o2,
            experimentId: e2.id,
            runId: f2.runId,
            arm: 'control',
            pairElementId: 'other-ws',
            pinnedCommitSha: '2222222222222222222222222222222222222222',
            checkout: 'read',
            role: 'reviewer',
            prompt: 'Other ws',
            outputSchema: { type: 'object' },
            step: { agent: { id: 'reviewer', extendsChain: ['reviewer'] } }
          })
        )
      )

      // Claim runningSide in workspace 1.
      const claimed = yield* run(claimNext(f1.claimant))
      expect(claimed.work?.claimed.attempt.id).toBe(runningSide.stepAttemptId)

      // Cross-workspace enqueue is rejected.
      const crossWsError = yield* run(
        KitmanDb.use(db =>
          enqueueExperimentSideAttempt(db, {
            owner: o1,
            experimentId: e1.id,
            runId: f2.runId,
            arm: 'control',
            pairElementId: 'cross-ws',
            pinnedCommitSha: '1111111111111111111111111111111111111111',
            checkout: 'read',
            role: 'reviewer',
            prompt: 'Cross ws',
            outputSchema: { type: 'object' },
            step: { agent: { id: 'reviewer', extendsChain: ['reviewer'] } }
          })
        ).pipe(Effect.flip)
      )

      expect(crossWsError.message).toContain('not found')

      // Stop experiment 1 -> cancels both running and queued side attempts without re-queueing!
      yield* run(KitmanDb.use(db => stopExperiment(db, o1, e1.id, { userId: f1.ownerUserId })))

      const sides1 = yield* run(
        KitmanDb.use(db => listExperimentSideAttempts(db, o1, e1.id)),
        { person: f1.ownerUserId }
      )

      expect(sides1).toHaveLength(2)
      expect(sides1.every(s => s.status === 'canceled' && s.overhead === false)).toBe(true)

      const stepStatuses = yield* run(
        KitmanDb.use(db =>
          db
            .select({ id: stepAttempts.id, status: stepAttempts.status })
            .from(stepAttempts)
            .where(eq(stepAttempts.runId, f1.runId))
        )
      )

      expect(stepStatuses.find(s => s.id === runningSide.stepAttemptId)?.status).toBe('canceled')
      expect(stepStatuses.find(s => s.id === queuedSide.stepAttemptId)?.status).toBe('canceled')

      // Workspace 2's side attempt is untouched.
      const sides2 = yield* run(
        KitmanDb.use(db => listExperimentSideAttempts(db, o2, e2.id)),
        { person: f2.ownerUserId }
      )

      expect(sides2).toHaveLength(1)
      expect(sides2[0]?.id).toBe(otherWorkspaceSide.sideAttempt.id)
      expect(sides2[0]?.status).toBe('queued')

      // Even if a side attempt yields after the Experiment status becomes `stopped`, it must NOT re-queue.
      const f3 = yield* run(seedFixture({ maxConcurrentRuns: 1 }))
      const o3 = { workspaceId: f3.workspaceId, teamId: f3.teamId }
      const { experiment: e3 } = yield* run(seedRunningExperiment(o3, f3.ownerUserId))

      yield* run(
        KitmanDb.use(db =>
          enqueueExperimentSideAttempt(db, {
            owner: o3,
            experimentId: e3.id,
            runId: f3.runId,
            arm: 'control',
            pairElementId: 'stopped-before-yield',
            pinnedCommitSha: '3333333333333333333333333333333333333333',
            checkout: 'read',
            role: 'reviewer',
            prompt: 'Yield after stop',
            outputSchema: { type: 'object' },
            step: { agent: { id: 'reviewer', extendsChain: ['reviewer'] } }
          })
        )
      )

      const claimed3 = yield* run(claimNext(f3.claimant))
      const lease3 = leaseOf(requiredClaimed(claimed3.work))

      // Flip experiment row to stopped directly (simulating race where lease wasn't canceled yet).
      yield* run(KitmanDb.use(db => db.update(runs).set({ status: 'running' }).where(eq(runs.id, f3.runId))))
      yield* run(
        KitmanDb.use(db =>
          db
            .update(experimentSideAttempts)
            .set({ status: 'running' })
            .where(eq(experimentSideAttempts.stepAttemptId, lease3.workUnitId))
        )
      )
      yield* run(seedLiveStep(f3, hoursAgo(1)))
      yield* run(KitmanDb.use(db => stopExperiment(db, o3, e3.id, { userId: f3.ownerUserId }).pipe(Effect.ignore)))

      // No replacement row exists for stopped experiment.
      const sides3 = yield* run(
        KitmanDb.use(db => listExperimentSideAttempts(db, o3, e3.id)),
        { person: f3.ownerUserId }
      )

      expect(sides3).toHaveLength(1)
      expect(sides3[0]?.status).toBe('canceled')
      expect(
        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.yieldExperimentSideAttempt(lease3, Effect.succeed(f3.claimant))
          )
        )
      ).toBe(false)
    })
  )

  it.live('AC3: write-capable side attempt grant refuses push, agent forge tokens, and Kitman writes', () =>
    Effect.gen(function* () {
      const fixture = yield* run(seedFixture({ withRepo: true }))
      const owner = { workspaceId: fixture.workspaceId, teamId: fixture.teamId }
      const { experiment } = yield* run(seedRunningExperiment(owner, fixture.ownerUserId))

      const queued = yield* run(
        KitmanDb.use(db =>
          enqueueExperimentSideAttempt(db, {
            owner,
            experimentId: experiment.id,
            runId: fixture.runId,
            arm: 'challenger',
            pairElementId: 'write-grant',
            pinnedCommitSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
            checkout: 'write',
            tools: ['browser'],
            role: 'builder',
            prompt: 'Edit code in scratch checkout',
            outputSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
            step: { agent: { id: 'builder', extendsChain: ['builder'] } }
          })
        )
      )

      const grant = experimentSideGrantFor({
        experimentId: experiment.id,
        arm: 'challenger',
        pairElementId: 'write-grant',
        pinnedCommitSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
        checkout: 'write',
        attemptNumber: 1
      })

      expect(grant).toMatchObject({
        kitmanGrant: 'read_only_output',
        allowPush: false,
        allowChangeRequest: false,
        discardWriteCheckout: true
      })

      const claimed = yield* run(claimNext(fixture.claimant))
      expect(claimed.work?.kind).toBe('experiment_side_attempt')
      const lease = leaseOf(requiredClaimed(claimed.work))

      // Forge access: fetch works, push and agent forge tokens are refused!
      const fetched = yield* run(Effect.flatMap(ProgramRunStore, store => store.leasedRepository(lease, 'fetch')))
      expect(fetched.id).toBe(fixture.repoBindingId)

      const pushRefused = yield* run(
        Effect.flatMap(ProgramRunStore, store => store.leasedRepository(lease, 'push')).pipe(Effect.flip)
      )

      expect(pushRefused.message).toContain('cannot push')

      const agentTokenRefused = yield* run(
        Effect.flatMap(ProgramRunStore, store => store.leasedRepository(lease, 'agent')).pipe(Effect.flip)
      )

      expect(agentTokenRefused.message).toContain('write scope')

      // Kitman writes through the step credential are refused!
      const credential = mintStepCredential(testSecret, {
        stepAttemptId: queued.stepAttemptId,
        leaseId: lease.leaseId,
        fencingToken: lease.fencingToken
      })

      const askRefused = yield* run(
        Effect.flatMap(RunService, rs =>
          requiredService(
            rs.askFromStep,
            'askFromStep'
          )({
            attemptId: queued.stepAttemptId,
            credential,
            secret: testSecret,
            prompt: 'Should I push?'
          })
        ).pipe(Effect.flip)
      )

      expect(askRefused.message).toContain('read-only')

      const updateRefused = yield* run(
        Effect.flatMap(RunService, rs =>
          requiredService(
            rs.recordStepSessionUpdate,
            'recordStepSessionUpdate'
          )({
            attemptId: queued.stepAttemptId,
            credential,
            secret: testSecret,
            kind: 'note',
            content: 'hello'
          })
        ).pipe(Effect.flip)
      )

      expect(updateRefused.message).toContain('read-only')

      const fileWriteRefused = yield* run(
        Effect.flatMap(RunService, rs =>
          requiredService(
            rs.stepFileScope,
            'stepFileScope'
          )({
            attemptId: queued.stepAttemptId,
            credential,
            secret: testSecret,
            write: true
          })
        ).pipe(Effect.flip)
      )

      expect(fileWriteRefused.message).toContain('read-only')

      // Read-only brief / file read still work.
      const readScope = yield* run(
        Effect.flatMap(RunService, rs =>
          requiredService(
            rs.stepFileScope,
            'stepFileScope'
          )({
            attemptId: queued.stepAttemptId,
            credential,
            secret: testSecret
          })
        )
      )

      expect(readScope.runId).toBe(fixture.runId)
    })
  )

  it.live(
    'AC4: side attempt Output is stored on Experiment only, never on Run, and follows Transcripts visibility',
    () =>
      Effect.gen(function* () {
        const fixture = yield* run(seedFixture({ privateTeam: true, withRepo: true }))
        const owner = { workspaceId: fixture.workspaceId, teamId: fixture.teamId }
        const { experiment } = yield* run(seedRunningExperiment(owner, fixture.ownerUserId))

        const queued = yield* run(
          KitmanDb.use(db =>
            enqueueExperimentSideAttempt(db, {
              owner,
              experimentId: experiment.id,
              runId: fixture.runId,
              arm: 'control',
              pairElementId: 'output-iso',
              pinnedCommitSha: 'feedfacefeedfacefeedfacefeedfacefeedface',
              checkout: 'read',
              role: 'reviewer',
              prompt: 'Review',
              outputSchema: { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] },
              step: { agent: { id: 'reviewer', extendsChain: ['reviewer'] } }
            })
          )
        )

        const claimed = yield* run(claimNext(fixture.claimant))
        const unitLease = leaseOf(requiredClaimed(claimed.work))

        // Record brief so submitStepOutput can validate against outputSchema.
        yield* run(
          Effect.flatMap(RunService, rs =>
            requiredService(
              rs.recordStepBrief,
              'recordStepBrief'
            )({
              attemptId: queued.stepAttemptId,
              brief: {
                stepAttemptId: queued.stepAttemptId,
                harness: 'pi',
                prompt: 'Review',
                outputSchema: { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] }
              }
            })
          )
        )

        const credential = mintStepCredential(testSecret, {
          stepAttemptId: queued.stepAttemptId,
          leaseId: unitLease.leaseId,
          fencingToken: unitLease.fencingToken
        })

        const submitResult = yield* run(
          Effect.flatMap(RunService, rs =>
            requiredService(
              rs.submitStepOutput,
              'submitStepOutput'
            )({
              attemptId: queued.stepAttemptId,
              credential,
              secret: testSecret,
              output: { verdict: 'approve' }
            })
          )
        )

        expect(submitResult).toEqual({ status: 'accepted' })

        // Stored on Experiment only; NEVER on step_attempts.submittedOutputJson, outputJson, or runs.outputJson!
        const [attemptAfter] = yield* run(
          KitmanDb.use(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, queued.stepAttemptId)))
        )

        expect(attemptAfter?.status).toBe('completed')
        expect(attemptAfter?.submittedOutputJson).toBeNull()
        expect(attemptAfter?.outputJson).toBeNull()
        expect(attemptAfter?.revision).toBeNull()

        const [runAfter] = yield* run(KitmanDb.use(db => db.select().from(runs).where(eq(runs.id, fixture.runId))))
        expect(runAfter?.outputJson).toBeNull()
        expect(runAfter?.status).toBe('running')
        expect(runAfter?.headRevision).toBe('aaa000')

        const deferreds = yield* run(
          KitmanDb.use(db => db.select().from(runJournalDeferreds).where(eq(runJournalDeferreds.runId, fixture.runId)))
        )

        expect(deferreds).toHaveLength(0)

        // Run display shows NO side-attempt step or retry.
        const displayNow = toDate(wallClockMillis())

        const fakeRun = {
          id: fixture.runId,
          workspaceId: fixture.workspaceId,
          teamId: fixture.teamId,
          taskId: fixture.taskId,
          loopId: 'build',
          status: 'running',
          trigger: { kind: 'manual' },
          createdAt: displayNow.toISOString(),
          updatedAt: displayNow.toISOString()
        }

        const { display } = yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const store = yield* ProgramRunStore
            // SAFETY: runDisplays reads only id/workspaceId/teamId/loopId/status/trigger on this test fixture.
            const shown = yield* runDisplays(db, store, [fakeRun as never], displayNow)

            // SAFETY: same fixture object passed to the returned lookup closure.
            return shown(fakeRun as never)
          })
        )

        expect(display.retried).toBe(false)
        expect(display.summary ?? '').not.toContain('experiment:')

        // Private Team member sees the Output; Workspace outsider (not in private Team) does NOT!
        const memberOutputs = yield* run(
          KitmanDb.use(db => listExperimentSideOutputs(db, owner, experiment.id)),
          { person: fixture.ownerUserId }
        )

        expect(memberOutputs).toHaveLength(1)
        expect(memberOutputs[0]?.output).toEqual({ verdict: 'approve' })

        const outsiderOutputs = yield* run(
          KitmanDb.use(db => listExperimentSideOutputs(db, owner, experiment.id)),
          { person: fixture.outsiderUserId }
        )

        expect(outsiderOutputs).toHaveLength(0)

        // Also verify write-checkout side attempt stores Output on Experiment and completes cleanly without touching Run.
        const writeQueued = yield* run(
          KitmanDb.use(db =>
            enqueueExperimentSideAttempt(db, {
              owner,
              experimentId: experiment.id,
              runId: fixture.runId,
              arm: 'challenger',
              pairElementId: 'write-output-iso',
              pinnedCommitSha: 'feedfacefeedfacefeedfacefeedfacefeedface',
              checkout: 'write',
              role: 'builder',
              prompt: 'Write experiment',
              outputSchema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] },
              step: { agent: { id: 'builder', extendsChain: ['builder'] } }
            })
          )
        )

        const writeClaimed = yield* run(claimNext({ ...fixture.claimant, capacitySlot: 'slot-w' }))
        const writeLease = leaseOf(requiredClaimed(writeClaimed.work))

        yield* run(
          Effect.flatMap(RunService, rs =>
            requiredService(
              rs.recordStepBrief,
              'recordStepBrief'
            )({
              attemptId: writeQueued.stepAttemptId,
              brief: {
                stepAttemptId: writeQueued.stepAttemptId,
                harness: 'pi',
                prompt: 'Write experiment',
                outputSchema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] }
              }
            })
          )
        )

        const writeCred = mintStepCredential(testSecret, {
          stepAttemptId: writeQueued.stepAttemptId,
          leaseId: writeLease.leaseId,
          fencingToken: writeLease.fencingToken
        })

        expect(
          yield* run(
            Effect.flatMap(RunService, rs =>
              requiredService(
                rs.submitStepOutput,
                'submitStepOutput'
              )({
                attemptId: writeQueued.stepAttemptId,
                credential: writeCred,
                secret: testSecret,
                output: { note: 'scratch only' }
              })
            )
          )
        ).toEqual({ status: 'accepted' })

        // Heartbeat reports outputSubmitted: true even though step_attempts.submittedOutputJson is NULL.
        const hb = yield* run(Effect.flatMap(ProgramRunStore, store => store.heartbeatAgentStep(writeLease)))
        expect(hb.outputSubmitted).toBe(true)

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.completeAgentStep(writeLease, { status: 'completed', revision: 'should-not-stick' })
          )
        )

        const [writeAttemptAfter] = yield* run(
          KitmanDb.use(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, writeQueued.stepAttemptId)))
        )

        expect(writeAttemptAfter?.status).toBe('completed')
        expect(writeAttemptAfter?.submittedOutputJson).toBeNull()
        expect(writeAttemptAfter?.revision).toBeNull()

        const [runAfterWrite] = yield* run(KitmanDb.use(db => db.select().from(runs).where(eq(runs.id, fixture.runId))))
        expect(runAfterWrite?.headRevision).toBe('aaa000')
        expect(runAfterWrite?.outputJson).toBeNull()

        // Failed side attempt never shows in Experiment outputs and never fails the Run.
        const writeOutputs = yield* run(
          KitmanDb.use(db => listExperimentSideOutputs(db, owner, experiment.id)),
          { person: fixture.ownerUserId }
        )

        expect(writeOutputs.map(item => item.output)).toEqual([{ verdict: 'approve' }, { note: 'scratch only' }])

        // Ensure AgentStepWorkUnit schema accepts the side attempt grant descriptor.
        const sampleWorkUnit: Pick<AgentStepWorkUnit, 'experimentSide'> = {
          experimentSide: experimentSideGrantFor({
            experimentId: experiment.id,
            arm: 'challenger',
            pairElementId: 'write-output-iso',
            pinnedCommitSha: 'feedfacefeedfacefeedfacefeedfacefeedface',
            checkout: 'write',
            attemptNumber: 1
          })
        }

        expect(sampleWorkUnit.experimentSide?.allowPush).toBe(false)
        expect(sampleWorkUnit.experimentSide?.allowChangeRequest).toBe(false)
        expect(sampleWorkUnit.experimentSide?.discardWriteCheckout).toBe(true)
      })
  )

  it.effect('hides side attempts from listStepAttempts and listTaskStepAttempts', () =>
    Effect.gen(function* () {
      const fixture = yield* run(seedFixture({ withRepo: true }))
      const owner = { workspaceId: fixture.workspaceId, teamId: fixture.teamId }
      const { experiment } = yield* run(seedRunningExperiment(owner, fixture.ownerUserId))

      yield* run(
        KitmanDb.use(db =>
          enqueueExperimentSideAttempt(db, {
            owner,
            experimentId: experiment.id,
            runId: fixture.runId,
            arm: 'challenger',
            pairElementId: 'hidden-from-list',
            pinnedCommitSha: 'feedfacefeedfacefeedfacefeedfacefeedface',
            checkout: 'read',
            role: 'builder',
            prompt: 'Hidden side attempt',
            outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
            step: { agent: { id: 'builder', extendsChain: ['builder'] } }
          })
        )
      )

      const runAttempts = yield* run(
        Effect.flatMap(RunService, rs => requiredService(rs.listStepAttempts, 'listStepAttempts')(fixture.runId))
      )

      const taskAttempts = yield* run(
        Effect.flatMap(RunService, rs =>
          requiredService(rs.listTaskStepAttempts, 'listTaskStepAttempts')(fixture.taskId, 50)
        )
      )

      expect(runAttempts.some(attempt => attempt.stepKey.startsWith('experiment:'))).toBe(false)
      expect(taskAttempts.some(attempt => attempt.stepKey.startsWith('experiment:'))).toBe(false)
    })
  )

  it.effect('clears outputJson when a write-checkout side attempt yields after submitting output', () =>
    Effect.gen(function* () {
      const fixture = yield* run(seedFixture({ withRepo: true, maxConcurrentRuns: 1 }))
      const owner = { workspaceId: fixture.workspaceId, teamId: fixture.teamId }
      const { experiment } = yield* run(seedRunningExperiment(owner, fixture.ownerUserId))

      const queued = yield* run(
        KitmanDb.use(db =>
          enqueueExperimentSideAttempt(db, {
            owner,
            experimentId: experiment.id,
            runId: fixture.runId,
            arm: 'challenger',
            pairElementId: 'yield-clears-output',
            pinnedCommitSha: 'feedfacefeedfacefeedfacefeedfacefeedface',
            checkout: 'write',
            role: 'builder',
            prompt: 'Write experiment then yield',
            outputSchema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] },
            step: { agent: { id: 'builder', extendsChain: ['builder'] } }
          })
        )
      )

      const claimed = yield* run(claimNext(fixture.claimant))
      const lease = leaseOf(requiredClaimed(claimed.work))

      yield* run(
        Effect.flatMap(RunService, rs =>
          requiredService(
            rs.recordStepBrief,
            'recordStepBrief'
          )({
            attemptId: queued.stepAttemptId,
            brief: {
              stepAttemptId: queued.stepAttemptId,
              harness: 'pi',
              prompt: 'Write experiment then yield',
              outputSchema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] }
            }
          })
        )
      )

      const credential = mintStepCredential(testSecret, {
        stepAttemptId: queued.stepAttemptId,
        leaseId: lease.leaseId,
        fencingToken: lease.fencingToken
      })

      expect(
        yield* run(
          Effect.flatMap(RunService, rs =>
            requiredService(
              rs.submitStepOutput,
              'submitStepOutput'
            )({
              attemptId: queued.stepAttemptId,
              credential,
              secret: testSecret,
              output: { note: 'partial before yield' }
            })
          )
        )
      ).toEqual({ status: 'accepted' })

      yield* run(seedLiveStep(fixture, toDate(wallClockMillis())))

      const yielded = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.yieldExperimentSideAttempt(lease, Effect.succeed(fixture.claimant))
        )
      )

      expect(yielded).toBe(true)

      const [sideRow] = yield* run(
        KitmanDb.use(db =>
          db.select().from(experimentSideAttempts).where(eq(experimentSideAttempts.stepAttemptId, queued.stepAttemptId))
        )
      )

      expect(sideRow?.status).toBe('yielded')
      expect(sideRow?.overhead).toBe(true)
      expect(sideRow?.outputJson).toBeNull()
    })
  )

  it.effect('handles concurrent stopExperiment and submitStepOutput without 40P01 deadlocks', () =>
    Effect.gen(function* () {
      const rounds = 8

      for (let round = 0; round < rounds; round++) {
        const fixture = yield* run(seedFixture({ withRepo: true }))
        const owner = { workspaceId: fixture.workspaceId, teamId: fixture.teamId }
        const { experiment } = yield* run(seedRunningExperiment(owner, fixture.ownerUserId))

        const queued = yield* run(
          KitmanDb.use(db =>
            enqueueExperimentSideAttempt(db, {
              owner,
              experimentId: experiment.id,
              runId: fixture.runId,
              arm: 'challenger',
              pairElementId: `race-${round}`,
              pinnedCommitSha: 'feedfacefeedfacefeedfacefeedfacefeedface',
              checkout: 'read',
              role: 'builder',
              prompt: 'Concurrent race test',
              outputSchema: { type: 'object', properties: { round: { type: 'number' } }, required: ['round'] },
              step: { agent: { id: 'builder', extendsChain: ['builder'] } }
            })
          )
        )

        const claimed = yield* run(claimNext(fixture.claimant))
        const lease = leaseOf(requiredClaimed(claimed.work))

        yield* run(
          Effect.flatMap(RunService, rs =>
            requiredService(
              rs.recordStepBrief,
              'recordStepBrief'
            )({
              attemptId: queued.stepAttemptId,
              brief: {
                stepAttemptId: queued.stepAttemptId,
                harness: 'pi',
                prompt: 'Concurrent race test',
                outputSchema: { type: 'object', properties: { round: { type: 'number' } }, required: ['round'] }
              }
            })
          )
        )

        const credential = mintStepCredential(testSecret, {
          stepAttemptId: queued.stepAttemptId,
          leaseId: lease.leaseId,
          fencingToken: lease.fencingToken
        })

        const [stopResult, submitResult] = yield* Effect.all(
          [
            Effect.promise(() =>
              runtime
                .runPromise(
                  KitmanDb.use(db => stopExperiment(db, owner, experiment.id, { userId: fixture.ownerUserId }))
                )
                .then(
                  () => ({ ok: true as const }),
                  error => ({ ok: false as const, error })
                )
            ),
            Effect.promise(() =>
              runtime
                .runPromise(
                  Effect.flatMap(RunService, rs =>
                    requiredService(
                      rs.submitStepOutput,
                      'submitStepOutput'
                    )({
                      attemptId: queued.stepAttemptId,
                      credential,
                      secret: testSecret,
                      output: { round }
                    })
                  )
                )
                .then(
                  () => ({ ok: true as const }),
                  error => ({ ok: false as const, error })
                )
            )
          ],
          { concurrency: 'unbounded' }
        )

        // stopExperiment always succeeds; submitStepOutput either succeeds or fails cleanly with stale_lease — never 40P01.
        expect(stopResult.ok).toBe(true)

        if (!submitResult.ok) {
          const message = String(submitResult.error)
          expect(message).not.toContain('40P01')
          expect(message).not.toContain('deadlock')
        }
      }
    })
  )

  it.live('emits and supersedes price.usd on settled side attempts and late ranModel with reused tokensLease', () =>
    Effect.gen(function* () {
      const fixture = yield* run(seedFixture({ maxConcurrentRuns: 1 }))
      const owner = { workspaceId: fixture.workspaceId, teamId: fixture.teamId }
      const { experiment } = yield* run(seedRunningExperiment(owner, fixture.ownerUserId))

      const activePrice = (subjectId: string) =>
        run(
          KitmanDb.use(db =>
            db
              .select()
              .from(signals)
              .where(
                and(
                  eq(signals.workspaceId, fixture.workspaceId),
                  eq(signals.subjectKind, 'attempt'),
                  eq(signals.subjectId, subjectId),
                  eq(signals.name, 'price.usd'),
                  sql`NOT EXISTS (SELECT 1 FROM signals s2 WHERE s2.supersedes = ${signals.id})`
                )
              )
              .orderBy(desc(signals.at), desc(signals.id))
              .limit(1)
              .pipe(Effect.map(rows => rows[0]))
          )
        )

      // 1. Non-overhead side attempt: complete without model -> unknown price.usd;
      //    then late report with SAME tokensLease (duplicate tokens) + ranModel -> priced!
      const queued = yield* run(
        KitmanDb.use(db =>
          enqueueExperimentSideAttempt(db, {
            owner,
            experimentId: experiment.id,
            runId: fixture.runId,
            arm: 'challenger',
            pairElementId: 'pair-price-1',
            pinnedCommitSha: 'abcdef0123456789abcdef0123456789abcdef01',
            checkout: 'read',
            role: 'reviewer',
            prompt: 'Review price signal emission',
            outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
            step: { agent: { id: 'reviewer', extendsChain: ['reviewer'] } }
          })
        )
      )

      const claimedSide = yield* run(claimNext(fixture.claimant))
      const sideLease = leaseOf(requiredClaimed(claimedSide.work))

      // Simulate a Harness-default execution with no chosen model recorded on claim.
      yield* run(
        KitmanDb.use(db =>
          db
            .update(stepAttempts)
            .set({
              choiceRecordJson: null,
              launchJson: {
                role: 'reviewer',
                agentId: 'reviewer',
                harness: 'codex',
                prompt: 'Review price signal emission',
                outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
                resourceClass: 'io'
              }
            })
            .where(eq(stepAttempts.id, queued.stepAttemptId))
        )
      )

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.completeAgentStep(sideLease, {
            status: 'completed',
            tokens: { input: 1_000_000, output: 1_000_000, cached: 0 }
          })
        )
      )

      const initialSidePrice = yield* activePrice(queued.stepAttemptId)

      expect(initialSidePrice?.valueKind).toBe('unknown')

      // Late report reusing the exact same tokensLease + newly discovered ranModel.
      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.completeAgentStep(sideLease, {
            status: 'completed',
            tokens: { input: 1_000_000, output: 1_000_000, cached: 0 },
            ranModel: 'gpt-6.3-astra'
          })
        )
      )

      const updatedSidePrice = yield* activePrice(queued.stepAttemptId)

      expect(updatedSidePrice?.valueKind).toBe('number')
      expect(updatedSidePrice?.valueNumber).toBeCloseTo(2.5 + 10.0, 10)

      // 2. Normal live attempt: same late ranModel with already-applied tokensLease.
      const live = yield* run(seedLiveStep(fixture, hoursAgo(1)))
      const claimedLive = yield* run(claimNext(fixture.claimant))
      const liveLease = leaseOf(requiredClaimed(claimedLive.work))

      yield* run(
        KitmanDb.use(db =>
          db
            .update(stepAttempts)
            .set({
              launchJson: {
                role: 'builder',
                agentId: 'builder',
                harness: 'codex',
                prompt: 'Live work',
                outputSchema: { type: 'object' },
                resourceClass: 'io'
              },
              choiceRecordJson: null
            })
            .where(eq(stepAttempts.id, live.stepId))
        )
      )

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.completeAgentStep(liveLease, {
            status: 'failed',
            failureSummary: 'done',
            tokens: { input: 1_000_000, output: 0, cached: 0 }
          })
        )
      )

      const initialLivePrice = yield* activePrice(live.stepId)

      expect(initialLivePrice?.valueKind).toBe('unknown')

      // Same tokensLease + late ranModel must still supersede price.usd.
      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.completeAgentStep(liveLease, {
            status: 'failed',
            failureSummary: 'done',
            tokens: { input: 1_000_000, output: 0, cached: 0 },
            ranModel: 'gpt-6.3-astra'
          })
        )
      )

      const updatedLivePrice = yield* activePrice(live.stepId)

      expect(updatedLivePrice?.valueKind).toBe('number')
      expect(updatedLivePrice?.valueNumber).toBeCloseTo(2.5, 10)
    })
  )
})
