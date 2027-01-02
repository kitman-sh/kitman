import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId, mintStepCredential } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  changeRequests,
  experimentFindingPairings,
  experiments,
  experimentSideAttempts,
  kits,
  kitVersions,
  members,
  organizations,
  repoBindings,
  runnerReplicas,
  runners,
  runs,
  stepAttempts,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { TeamReader } from '@kitman/db/team-reader'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { UnchangedDeployFiles } from './deploy-approvals.test-support'
import { createExperiment, startExperiment, stopExperiment } from './experiment'
import { listExperimentFindingPairings, summarizeExperimentFindingPairings } from './experiment-finding-pairings'
import { enqueueExperimentSideAttempt } from './experiment-side-attempts'
import { createModelProfile } from './model-profile'
import { insertAgentStepUnit } from './program-journal'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { indexReviewRunFindingsIn, settleChangeRequestFindingsIn } from './review-findings'
import { RunService, RunServiceLive } from './run.service'

const testSecret = 'test-step-credential-secret-kit-838'

const client = scratchDatabase('exp-pair')

const reviewSeatOutputSchema = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string' },
          file: { type: 'string' },
          line: { type: 'integer' },
          endLine: { type: 'integer' },
          rule: { type: 'string' },
          detail: { type: 'string' }
        },
        required: ['severity', 'file', 'line', 'detail']
      }
    }
  },
  required: ['summary', 'findings']
}

describe('experiment finding pairings (KIT-838)', () => {
  const database = KitmanDbLive.pipe(Layer.provideMerge(client))
  const tasks = TasksLive.pipe(Layer.provide(database))
  const notifications = NotificationsPgLive.pipe(Layer.provide(database))
  const base = Layer.mergeAll(database, tasks, notifications, UnchangedDeployFiles)
  const store = ProgramRunStoreLive.pipe(Layer.provide(base))
  const runService = RunServiceLive.pipe(Layer.provide(base))
  const appLayer = Layer.mergeAll(base, store, runService)
  const runtime = ManagedRuntime.make(appLayer)

  afterAll(() => runtime.dispose())

  const run = <A, E>(
    effect: Effect.Effect<A, E, KitmanDb | ProgramRunStore | RunService>,
    reader?: { readonly person: string | undefined; readonly runner?: string }
  ) =>
    Effect.promise(() =>
      runtime.runPromise(reader === undefined ? effect : effect.pipe(Effect.provideService(TeamReader, reader)))
    )

  const requiredService = <T>(value: T | undefined, name: string): T => {
    if (value === undefined) throw new Error(`Expected ${name}`)

    return value
  }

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

  const seedFixture = (options?: {
    readonly privateTeam?: boolean
    readonly runRole?: 'review' | 'build'
    readonly runStatus?: 'running' | 'completed'
    readonly withParentRun?: boolean
    readonly withChangeRequest?: boolean
    readonly maxConcurrentRuns?: number
  }) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const workspaceId = createId()
      const ownerUserId = createId()
      const outsiderUserId = createId()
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
      const teamKey = `P${teamId.slice(-4).toUpperCase()}`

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
        loopSlug: 'review',
        manifest: { id: 'review', capabilities: ['verify', 'measure', 'ask'], checkout: 'none' },
        bundle: workspaceId
      })

      const [version] = yield* db
        .select({ id: kitVersions.id })
        .from(kitVersions)
        .innerJoin(kits, eq(kits.id, kitVersions.kitId))
        .where(eq(kits.workspaceId, workspaceId))

      const kitVersionId = requiredService(version?.id, 'kitVersionId')

      yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now })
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

      yield* db.insert(runnerReplicas).values({
        id: replicaId,
        workspaceId,
        runnerId,
        name: replicaId,
        status: 'active',
        healthStatus: 'healthy',
        drainState: 'accepting',
        capacityJson: {
          ioConcurrency: options?.maxConcurrentRuns ?? 4,
          computeConcurrency: options?.maxConcurrentRuns ?? 4
        },
        lastHeartbeatAt: now,
        createdAt: now,
        updatedAt: now
      })

      let parentRunId: string | null = null

      if (options?.withParentRun === true) {
        parentRunId = createId()
        yield* db.insert(runs).values({
          id: parentRunId,
          workspaceId,
          teamId,
          taskId,
          loopId: 'build',
          role: null,
          resourceVersion: 1,
          claimable: false,
          kitVersionId,
          kitBundleDigest: digestSha256(workspaceId, 'hex'),
          headRevision: 'abc000',
          status: 'completed',
          // SAFETY: minimal run state satisfying the jsonb column shape for tests.
          stateJson: {} as never,
          // SAFETY: minimal capability list for test fixture runs.
          grantedCapabilities: ['verify', 'measure', 'ask'] as never,
          // SAFETY: minimal manual trigger payload satisfying the jsonb column shape for tests.
          triggerJson: {
            event: 'manual.requested',
            source: 'manual',
            receivedAt: now.toISOString(),
            metadata: { requestedByUserId: ownerUserId }
          } as never,
          createdAt: now,
          updatedAt: now
        })
      }

      let changeRequestId: string | undefined

      if (options?.withChangeRequest === true) {
        const repoId = createId()

        changeRequestId = createId()
        yield* db.insert(repoBindings).values({
          id: repoId,
          workspaceId,
          teamId,
          provider: 'github',
          host: 'github.com',
          owner: 'kitman',
          name: `repo-${repoId}`,
          defaultTargetBranch: 'main',
          status: 'active'
        })
        yield* db.insert(changeRequests).values({
          id: changeRequestId,
          workspaceId,
          teamId,
          repoBindingId: repoId,
          provider: 'github',
          host: 'github.com',
          owner: 'kitman',
          repositoryName: `repo-${repoId}`,
          providerRepositoryId: `ext-${repoId}`,
          externalId: changeRequestId,
          url: `https://example.test/pr/${changeRequestId}`,
          title: 'Test PR',
          sourceBranch: 'feature/test',
          targetBranch: 'main',
          status: 'open',
          lastObservedAt: now,
          createdByActorType: 'agent',
          createdByActorId: 'agent-1',
          createdAt: now,
          updatedAt: now
        })
      }

      const reviewRunId = createId()

      yield* db.insert(runs).values({
        id: reviewRunId,
        workspaceId,
        teamId,
        taskId,
        parentRunId,
        loopId: 'review',
        role: options?.runRole === 'build' ? null : 'review',
        resourceVersion: 1,
        claimable: false,
        kitVersionId,
        kitBundleDigest: digestSha256(workspaceId, 'hex'),
        headRevision: 'abc123',
        status: options?.runStatus ?? 'completed',
        inputJson: changeRequestId === undefined ? {} : { changeRequestId },
        // SAFETY: minimal run state satisfying the jsonb column shape for tests.
        stateJson: {} as never,
        // SAFETY: minimal capability list for test fixture runs.
        grantedCapabilities: ['verify', 'measure', 'ask'] as never,
        // SAFETY: minimal manual trigger payload satisfying the jsonb column shape for tests.
        triggerJson: {
          event: 'manual.requested',
          source: 'manual',
          receivedAt: now.toISOString(),
          metadata: { requestedByUserId: ownerUserId }
        } as never,
        createdAt: now,
        updatedAt: now
      })

      const claimant = {
        workspaceId,
        teamIds: [teamId],
        everyTeam: true,
        wholeWorkspace: true,
        runnerId,
        runnerReplicaId: replicaId,
        pool: 'io' as const,
        capacitySlot: `slot-${createId()}`,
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
        kitVersionId,
        runnerId,
        replicaId,
        reviewRunId,
        parentRunId,
        changeRequestId,
        claimant,
        now
      }
    })

  const seedRunningExperiment = (owner: { readonly workspaceId: string; readonly teamId: string }, userId: string) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const profileName = `pi-${createId().slice(0, 6)}`

      yield* createModelProfile(db, owner, {
        name: profileName,
        harness: 'pi',
        model: 'claude-sonnet-4-5',
        effort: 'medium',
        userId
      })

      const aaNow = toDate(Date.parse('2026-12-31T00:00:00.000Z'))

      yield* db.insert(experiments).values({
        id: createId(),
        workspaceId: owner.workspaceId,
        teamId: owner.teamId,
        name: `aa-${createId().slice(0, 6)}`,
        matchJson: { agent: 'reviewer' },
        armsJson: [
          { name: 'control', set: { candidates: [profileName] } },
          { name: 'copy', set: { candidates: [profileName] } }
        ],
        baseline: 'control',
        design: 'replay',
        sampleJson: { since: '2026-01-01T00:00:00.000Z', limit: 1 },
        unit: 'step',
        measureJson: { signals: ['tokens.input'], quality: 'finding_fates' },
        errorRate: 0.05,
        stop: 'auto',
        status: 'concluded',
        revision: 3,
        startedAt: aaNow,
        stoppedAt: aaNow,
        aaFloor: 0.1,
        aaErrorRate: 0.05,
        concludedReason: 'sample_exhausted',
        createdBy: userId,
        createdAt: aaNow,
        updatedAt: aaNow,
        deletedAt: null
      })

      const exp = yield* createExperiment(db, owner, {
        name: `exp-${createId()}`,
        match: { agent: 'reviewer' },
        arms: [
          { name: 'control', set: { candidates: [profileName] } },
          { name: 'challenger', set: { candidates: [{ harness: 'codex', model: 'gpt-5', effort: 'high' }] } }
        ],
        baseline: 'control',
        design: 'replay',
        sample: { since: '2026-01-01T00:00:00.000Z', limit: 1 },
        unit: 'step',
        measure: { signals: ['tokens.input'], quality: 'finding_fates' },
        userId
      })

      return yield* startExperiment(db, owner, exp.id, { userId, deferReplayDraw: true })
    })

  const seedIndexedReferenceReview = (
    fixture: {
      readonly workspaceId: string
      readonly teamId: string
      readonly taskId: string
      readonly reviewRunId: string
      readonly now: Date
    },
    outputJson: JsonObject,
    seatOutputs?: readonly { readonly seat: string; readonly findings: readonly JsonObject[] }[]
  ) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb

      for (const seatOutput of seatOutputs ?? []) {
        yield* db.insert(stepAttempts).values({
          id: createId(),
          workspaceId: fixture.workspaceId,
          teamId: fixture.teamId,
          taskId: fixture.taskId,
          runId: fixture.reviewRunId,
          stepKey: `seated[${seatOutput.seat}]/review`,
          sequence: 1,
          required: true,
          attempt: 1,
          status: 'completed',
          submittedOutputJson: {
            summary: `${seatOutput.seat} summary`,
            findings: seatOutput.findings
          },
          inputManifestJson: { manifestVersion: 1, assembledAt: fixture.now.toISOString(), entries: [] },
          executionJson: { metadata: { role: seatOutput.seat } },
          reviewEvidenceJson: [],
          createdAt: fixture.now,
          completedAt: fixture.now,
          updatedAt: fixture.now
        })
      }

      const [updatedRun] = yield* db
        .update(runs)
        .set({ status: 'completed', outputJson, updatedAt: fixture.now })
        .where(eq(runs.id, fixture.reviewRunId))
        .returning()

      const completedRun = requiredService(updatedRun, 'updated reference run')

      yield* db.transaction(tx => indexReviewRunFindingsIn(tx, completedRun, outputJson, fixture.now))

      return completedRun
    })

  const claimAndSubmitSideOutput = (
    fixture: {
      readonly workspaceId: string
      readonly claimant: {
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
      }
      readonly now: Date
    },
    stepAttemptId: string,
    output: JsonObject,
    outputSchema: JsonObject = reviewSeatOutputSchema
  ) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore

      const claimed = yield* store.claimAgentStep({
        ...fixture.claimant,
        capacitySlot: `slot-${createId()}`,
        idempotencyKey: createId(),
        experimentSideAttempt: true
      })

      const unitLease = leaseOf(requiredService(claimed?.unit, 'claimed side attempt unit'))

      expect(claimed?.attempt.id).toBe(stepAttemptId)

      const rs = yield* RunService

      yield* requiredService(
        rs.recordStepBrief,
        'recordStepBrief'
      )({
        attemptId: stepAttemptId,
        brief: {
          stepAttemptId,
          harness: 'pi',
          prompt: 'Side attempt review brief',
          outputSchema
        }
      })

      const credential = mintStepCredential(testSecret, {
        stepAttemptId,
        leaseId: unitLease.leaseId,
        fencingToken: unitLease.fencingToken
      })

      const submitResult = yield* requiredService(
        rs.submitStepOutput,
        'submitStepOutput'
      )({
        attemptId: stepAttemptId,
        credential,
        secret: testSecret,
        output
      })

      expect(submitResult).toEqual({ status: 'accepted' })

      return unitLease
    })

  it.live(
    'AC2: completed side attempt stores pairing against indexed reference Review findings, with multi-arm cluster summary and live fates',
    () =>
      Effect.gen(function* () {
        const fixture = yield* run(seedFixture({ withParentRun: true, withChangeRequest: true }))
        const owner = { workspaceId: fixture.workspaceId, teamId: fixture.teamId }
        const experiment = yield* run(seedRunningExperiment(owner, fixture.ownerUserId))

        yield* run(
          seedIndexedReferenceReview(
            fixture,
            {
              findings: [
                {
                  id: 'src/auth.ts:10',
                  severity: 'blocker',
                  file: 'src/auth.ts',
                  line: 10,
                  detail: '[no-plaintext-token] Do not log tokens.',
                  seats: ['code-review', 'quality']
                },
                {
                  id: 'src/auth.ts:20',
                  severity: 'major',
                  file: 'src/auth.ts',
                  line: 20,
                  detail: '[require-expiry] Missing expiry check.',
                  seats: ['code-review']
                },
                {
                  id: 'src/db.ts:5',
                  severity: 'minor',
                  file: 'src/db.ts',
                  line: 5,
                  detail: '[quality-only] Minor style issue.',
                  seats: ['quality']
                }
              ]
            },
            [
              {
                seat: 'code-review',
                findings: [
                  {
                    severity: 'blocker',
                    file: 'src/auth.ts',
                    line: 10,
                    endLine: 14,
                    rule: 'no-plaintext-token',
                    detail: 'Do not log tokens.'
                  },
                  {
                    severity: 'major',
                    file: 'src/auth.ts',
                    line: 20,
                    endLine: 24,
                    rule: 'require-expiry',
                    detail: 'Missing expiry check.'
                  }
                ]
              },
              {
                seat: 'quality',
                findings: [
                  {
                    severity: 'minor',
                    file: 'src/db.ts',
                    line: 5,
                    rule: 'quality-only',
                    detail: 'Minor style issue.'
                  }
                ]
              }
            ]
          )
        )

        // Arm 1: control (`code-review` seat) finds src/auth.ts:10 (overlapping lines + matching rule),
        // misses src/auth.ts:20 (different rule), and emits an extra unmatched finding.
        const controlQueued = yield* run(
          KitmanDb.use(db =>
            enqueueExperimentSideAttempt(db, {
              owner,
              experimentId: experiment.id,
              runId: fixture.reviewRunId,
              arm: 'control',
              pairElementId: 'review-r1-code-review',
              pinnedCommitSha: '0123456789abcdef0123456789abcdef01234567',
              checkout: 'read',
              role: 'reviewer',
              seat: 'code-review',
              round: 1,
              prompt: 'Review the diff',
              outputSchema: reviewSeatOutputSchema,
              step: { agent: { id: 'reviewer', extendsChain: ['reviewer'] } }
            })
          )
        )

        yield* run(
          claimAndSubmitSideOutput(fixture, controlQueued.stepAttemptId, {
            summary: 'Control review',
            findings: [
              {
                severity: 'blocker',
                file: './src/auth.ts',
                line: 12,
                endLine: 16,
                rule: 'no-plaintext-token',
                detail: 'Token logged.'
              },
              {
                severity: 'major',
                file: 'src/auth.ts',
                line: 21,
                endLine: 23,
                rule: 'other-rule',
                detail: 'Different rule.'
              },
              {
                severity: 'minor',
                file: 'src/extra.ts',
                line: 7,
                rule: 'extra-check',
                detail: 'New side finding.'
              }
            ]
          })
        )

        // Arm 2: challenger finds both `code-review` findings.
        const challengerQueued = yield* run(
          KitmanDb.use(db =>
            enqueueExperimentSideAttempt(db, {
              owner,
              experimentId: experiment.id,
              runId: fixture.reviewRunId,
              arm: 'challenger',
              pairElementId: 'review-r1-code-review',
              pinnedCommitSha: '0123456789abcdef0123456789abcdef01234567',
              checkout: 'read',
              role: 'reviewer',
              seat: 'code-review',
              round: 1,
              prompt: 'Review the diff',
              outputSchema: reviewSeatOutputSchema,
              step: { agent: { id: 'reviewer', extendsChain: ['reviewer'] } }
            })
          )
        )

        yield* run(
          claimAndSubmitSideOutput(fixture, challengerQueued.stepAttemptId, {
            summary: 'Challenger review',
            findings: [
              {
                severity: 'blocker',
                file: 'src/auth.ts',
                line: 11,
                endLine: 13,
                rule: 'no-plaintext-token',
                detail: 'Token logged.'
              },
              {
                severity: 'major',
                file: 'src/auth.ts',
                line: 20,
                endLine: 20,
                rule: 'require-expiry',
                detail: 'Missing expiry.'
              }
            ]
          })
        )

        // Verify stored pairings before fate settles (`open`).
        const ownerReader = { person: fixture.ownerUserId }

        const pairings = yield* run(
          KitmanDb.use(db => listExperimentFindingPairings(db, owner, experiment.id)),
          ownerReader
        )

        expect(pairings).toHaveLength(2)

        const control = requiredService(
          pairings.find(item => item.arm === 'control'),
          'control pairing'
        )

        const challenger = requiredService(
          pairings.find(item => item.arm === 'challenger'),
          'challenger pairing'
        )

        const expectedRootRunId = requiredService(fixture.parentRunId, 'parentRunId')
        const expectedCrId = requiredService(fixture.changeRequestId, 'changeRequestId')

        expect(control.rootRunId).toBe(expectedRootRunId)
        expect(control.referenceRunId).toBe(fixture.reviewRunId)
        expect(control.seat).toBe('code-review')
        expect(control.round).toBe(1)
        // Seat scoping excluded `src/db.ts:5` (raised only by `quality`).
        expect(control.referenceCount).toBe(2)
        expect(control.foundCount).toBe(1)
        expect(control.unmatchedCount).toBe(2)
        expect(control.foundShare).toBe(0.5)
        expect(control.reference.map(ref => ({ id: ref.findingId, status: ref.status, fate: ref.fate }))).toEqual([
          { id: 'src/auth.ts:10', status: 'found', fate: 'open' },
          { id: 'src/auth.ts:20', status: 'missed', fate: 'open' }
        ])

        expect(challenger.referenceCount).toBe(2)
        expect(challenger.foundCount).toBe(2)
        expect(challenger.unmatchedCount).toBe(0)
        expect(challenger.foundShare).toBe(1)

        // Now settle the ChangeRequest's open findings as `merged_unfixed` and verify the cluster summary
        // surfaces the live updated fate beside each reference finding.
        yield* run(
          KitmanDb.use(db =>
            db.transaction(tx =>
              settleChangeRequestFindingsIn(tx, {
                changeRequestId: expectedCrId,
                outcome: 'merged',
                source: 'pr-merge',
                now: fixture.now
              })
            )
          )
        )

        const summary = yield* run(
          KitmanDb.use(db => summarizeExperimentFindingPairings(db, owner, experiment.id)),
          ownerReader
        )

        expect(summary.clusters).toHaveLength(2)

        const controlCluster = requiredService(
          summary.clusters.find(cluster => cluster.arm === 'control'),
          'control cluster'
        )

        const challengerCluster = requiredService(
          summary.clusters.find(cluster => cluster.arm === 'challenger'),
          'challenger cluster'
        )

        expect(controlCluster).toMatchObject({
          rootRunId: expectedRootRunId,
          arm: 'control',
          referenceCount: 2,
          foundCount: 1,
          unmatchedCount: 2,
          foundShare: 0.5
        })
        expect(
          controlCluster.references.map(ref => ({ id: ref.findingId, status: ref.status, fate: ref.fate }))
        ).toEqual([
          { id: 'src/auth.ts:10', status: 'found', fate: 'merged_unfixed' },
          { id: 'src/auth.ts:20', status: 'missed', fate: 'merged_unfixed' }
        ])
        expect(challengerCluster.foundShare).toBe(1)
        expect(challengerCluster.references.every(ref => ref.fate === 'merged_unfixed')).toBe(true)
      })
  )

  it.live(
    'paired/shadow: side attempt finishing before live Review pairs automatically once live Review indexes findings',
    () =>
      Effect.gen(function* () {
        const fixture = yield* run(seedFixture({ runStatus: 'running' }))
        const owner = { workspaceId: fixture.workspaceId, teamId: fixture.teamId }
        const experiment = yield* run(seedRunningExperiment(owner, fixture.ownerUserId))

        const queued = yield* run(
          KitmanDb.use(db =>
            enqueueExperimentSideAttempt(db, {
              owner,
              experimentId: experiment.id,
              runId: fixture.reviewRunId,
              arm: 'control',
              pairElementId: 'shadow-r1',
              pinnedCommitSha: '0123456789abcdef0123456789abcdef01234567',
              checkout: 'read',
              role: 'reviewer',
              prompt: 'Review the diff',
              outputSchema: reviewSeatOutputSchema,
              step: { agent: { id: 'reviewer', extendsChain: ['reviewer'] } }
            })
          )
        )

        yield* run(
          claimAndSubmitSideOutput(fixture, queued.stepAttemptId, {
            summary: 'Early shadow output',
            findings: [
              {
                severity: 'major',
                file: 'src/app.ts',
                line: 42,
                rule: 'check-null',
                detail: 'Possible null deref.'
              }
            ]
          })
        )

        // Live Review has not finished yet, so no premature empty pairing row exists.
        const before = yield* run(
          KitmanDb.use(db => listExperimentFindingPairings(db, owner, experiment.id)),
          { person: fixture.ownerUserId }
        )

        expect(before).toHaveLength(0)

        // Now live Review finishes and indexes its findings.
        yield* run(
          seedIndexedReferenceReview(fixture, {
            findings: [
              {
                id: 'src/app.ts:42',
                severity: 'major',
                file: 'src/app.ts',
                line: 42,
                detail: '[check-null] Possible null deref.',
                seats: ['code-review']
              }
            ]
          })
        )

        const after = yield* run(
          KitmanDb.use(db => listExperimentFindingPairings(db, owner, experiment.id)),
          { person: fixture.ownerUserId }
        )

        expect(after).toHaveLength(1)
        expect(after[0]?.foundCount).toBe(1)
        expect(after[0]?.referenceCount).toBe(1)
        expect(after[0]?.foundShare).toBe(1)
        expect(after[0]?.rootRunId).toBe(fixture.reviewRunId)
      })
  )

  it.live('clean reference Review records foundShare null and extra side findings as unmatched', () =>
    Effect.gen(function* () {
      const fixture = yield* run(seedFixture())
      const owner = { workspaceId: fixture.workspaceId, teamId: fixture.teamId }
      const experiment = yield* run(seedRunningExperiment(owner, fixture.ownerUserId))

      yield* run(seedIndexedReferenceReview(fixture, { findings: [] }))

      const queued = yield* run(
        KitmanDb.use(db =>
          enqueueExperimentSideAttempt(db, {
            owner,
            experimentId: experiment.id,
            runId: fixture.reviewRunId,
            arm: 'control',
            pairElementId: 'clean-r1',
            pinnedCommitSha: '0123456789abcdef0123456789abcdef01234567',
            checkout: 'read',
            role: 'reviewer',
            prompt: 'Review the diff',
            outputSchema: reviewSeatOutputSchema,
            step: { agent: { id: 'reviewer', extendsChain: ['reviewer'] } }
          })
        )
      )

      yield* run(
        claimAndSubmitSideOutput(fixture, queued.stepAttemptId, {
          summary: 'Found one extra',
          findings: [{ severity: 'minor', file: 'src/clean.ts', line: 3, rule: 'nit', detail: 'Extra nit.' }]
        })
      )

      const pairings = yield* run(
        KitmanDb.use(db => listExperimentFindingPairings(db, owner, experiment.id)),
        { person: fixture.ownerUserId }
      )

      expect(pairings).toHaveLength(1)
      expect(pairings[0]).toMatchObject({
        referenceCount: 0,
        foundCount: 0,
        unmatchedCount: 1,
        foundShare: null
      })
    })
  )

  it.live(
    'excludes yielded/overhead attempts, skips non-review side attempts, and enforces private Team / Workspace isolation',
    () =>
      Effect.gen(function* () {
        const fixture = yield* run(seedFixture({ privateTeam: true, maxConcurrentRuns: 1 }))
        const owner = { workspaceId: fixture.workspaceId, teamId: fixture.teamId }
        const experiment = yield* run(seedRunningExperiment(owner, fixture.ownerUserId))

        yield* run(
          seedIndexedReferenceReview(fixture, {
            findings: [
              {
                id: 'src/priv.ts:1',
                severity: 'major',
                file: 'src/priv.ts',
                line: 1,
                detail: '[sec] Private finding.',
                seats: ['code-review']
              }
            ]
          })
        )

        // 1. Yielded side attempt produces no pairing row.
        const yieldedQueued = yield* run(
          KitmanDb.use(db =>
            enqueueExperimentSideAttempt(db, {
              owner,
              experimentId: experiment.id,
              runId: fixture.reviewRunId,
              arm: 'control',
              pairElementId: 'priv-r1',
              pinnedCommitSha: '0123456789abcdef0123456789abcdef01234567',
              checkout: 'read',
              role: 'reviewer',
              prompt: 'Review',
              outputSchema: reviewSeatOutputSchema,
              step: { agent: { id: 'reviewer', extendsChain: ['reviewer'] } }
            })
          )
        )

        const firstClaim = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.claimAgentStep({
              ...fixture.claimant,
              capacitySlot: `slot-${createId()}`,
              idempotencyKey: createId(),
              experimentSideAttempt: true
            })
          )
        )

        const yieldLease = leaseOf(requiredService(firstClaim?.unit, 'yielded side unit'))

        // Seed a waiting live step so the full replica has live work waiting and yields the side attempt.
        const liveRunId = createId()
        const liveStepId = createId()

        const liveLaunch = {
          role: 'builder',
          agentId: 'builder',
          harness: 'pi',
          resourceClass: 'io' as const,
          prompt: 'Live work waiting',
          outputSchema: { type: 'object' }
        }

        yield* run(
          KitmanDb.use(db =>
            Effect.gen(function* () {
              yield* db.insert(runs).values({
                id: liveRunId,
                workspaceId: fixture.workspaceId,
                teamId: fixture.teamId,
                taskId: fixture.taskId,
                loopId: 'review',
                role: null,
                resourceVersion: 1,
                claimable: false,
                kitVersionId: fixture.kitVersionId,
                kitBundleDigest: digestSha256(fixture.workspaceId, 'hex'),
                headRevision: 'abc123',
                status: 'running',
                // SAFETY: minimal run state satisfying the jsonb column shape for tests.
                stateJson: {} as never,
                // SAFETY: minimal capability list for test fixture runs.
                grantedCapabilities: ['verify', 'measure', 'ask'] as never,
                // SAFETY: minimal manual trigger payload satisfying the jsonb column shape for tests.
                triggerJson: {
                  event: 'manual.requested',
                  source: 'manual',
                  receivedAt: fixture.now.toISOString(),
                  metadata: { requestedByUserId: fixture.ownerUserId }
                } as never,
                createdAt: fixture.now,
                updatedAt: fixture.now
              })

              yield* db.insert(stepAttempts).values({
                id: liveStepId,
                workspaceId: fixture.workspaceId,
                teamId: fixture.teamId,
                taskId: fixture.taskId,
                runId: liveRunId,
                stepKey: 'live-build',
                sequence: 1,
                required: true,
                attempt: 1,
                status: 'waiting',
                deferredName: 'step/live-build',
                inputManifestJson: { manifestVersion: 1, assembledAt: fixture.now.toISOString(), entries: [] },
                executionJson: { metadata: { role: 'builder' } },
                launchJson: liveLaunch,
                reviewEvidenceJson: [],
                createdAt: fixture.now,
                updatedAt: fixture.now
              })

              yield* db.transaction(tx =>
                insertAgentStepUnit(tx, {
                  id: liveStepId,
                  workspaceId: fixture.workspaceId,
                  teamId: fixture.teamId,
                  runId: liveRunId,
                  launchJson: liveLaunch,
                  createdAt: fixture.now
                })
              )
            })
          )
        )

        const yielded = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.yieldExperimentSideAttempt(yieldLease, Effect.succeed(fixture.claimant))
          )
        )

        expect(yielded).toBe(true)

        // Original attempt is marked yielded/overhead and has no pairing row.
        const [yieldedRow] = yield* run(
          KitmanDb.use(db =>
            db.select().from(experimentSideAttempts).where(eq(experimentSideAttempts.id, yieldedQueued.sideAttempt.id))
          )
        )

        expect(yieldedRow?.status).toBe('yielded')
        expect(yieldedRow?.overhead).toBe(true)

        const pairingsAfterYield = yield* run(
          KitmanDb.use(db =>
            db
              .select()
              .from(experimentFindingPairings)
              .where(eq(experimentFindingPairings.sideAttemptId, yieldedQueued.sideAttempt.id))
          )
        )

        expect(pairingsAfterYield).toHaveLength(0)

        // Re-queued replacement completes and stores the sole pairing row.
        const [replacementRow] = yield* run(
          KitmanDb.use(db =>
            db
              .select()
              .from(experimentSideAttempts)
              .where(eq(experimentSideAttempts.yieldedFromAttemptId, yieldedQueued.sideAttempt.id))
          )
        )

        const replacement = requiredService(replacementRow, 'replacement side attempt row')

        yield* run(
          claimAndSubmitSideOutput(fixture, replacement.stepAttemptId, {
            summary: 'Replacement completed',
            findings: [{ severity: 'major', file: 'src/priv.ts', line: 1, rule: 'sec', detail: 'Matched.' }]
          })
        )

        // 2. Private Team member sees the pairing; outsider and cross-workspace caller do not.
        const memberPairings = yield* run(
          KitmanDb.use(db => listExperimentFindingPairings(db, owner, experiment.id)),
          { person: fixture.ownerUserId }
        )

        expect(memberPairings).toHaveLength(1)

        const outsiderPairings = yield* run(
          KitmanDb.use(db => listExperimentFindingPairings(db, owner, experiment.id)),
          { person: fixture.outsiderUserId }
        )

        expect(outsiderPairings).toHaveLength(0)

        const outsiderSummary = yield* run(
          KitmanDb.use(db => summarizeExperimentFindingPairings(db, owner, experiment.id)),
          { person: fixture.outsiderUserId }
        )

        expect(outsiderSummary.clusters).toHaveLength(0)

        const wrongWorkspace = yield* run(
          KitmanDb.use(db =>
            listExperimentFindingPairings(db, { workspaceId: createId(), teamId: fixture.teamId }, experiment.id)
          ).pipe(Effect.result),
          { person: fixture.ownerUserId }
        )

        expect(wrongWorkspace._tag).toBe('Failure')

        // 3. Stopping the experiment succeeds without deadlock.
        yield* run(KitmanDb.use(db => stopExperiment(db, owner, experiment.id, { userId: fixture.ownerUserId })))

        // 4. Non-review Run side attempt creates no pairing row.
        const buildFixture = yield* run(seedFixture({ runRole: 'build' }))
        const buildOwner = { workspaceId: buildFixture.workspaceId, teamId: buildFixture.teamId }
        const buildExp = yield* run(seedRunningExperiment(buildOwner, buildFixture.ownerUserId))

        const buildQueued = yield* run(
          KitmanDb.use(db =>
            enqueueExperimentSideAttempt(db, {
              owner: buildOwner,
              experimentId: buildExp.id,
              runId: buildFixture.reviewRunId,
              arm: 'control',
              pairElementId: 'build-1',
              pinnedCommitSha: '0123456789abcdef0123456789abcdef01234567',
              checkout: 'read',
              role: 'builder',
              prompt: 'Build',
              outputSchema: { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] },
              step: { agent: { id: 'reviewer', extendsChain: ['reviewer'] } }
            })
          )
        )

        yield* run(
          claimAndSubmitSideOutput(
            buildFixture,
            buildQueued.stepAttemptId,
            { verdict: 'ok' },
            { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] }
          )
        )

        const buildPairings = yield* run(
          KitmanDb.use(db => listExperimentFindingPairings(db, buildOwner, buildExp.id)),
          { person: buildFixture.ownerUserId }
        )

        expect(buildPairings).toHaveLength(0)
      })
  )
})
