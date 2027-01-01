import { afterAll, describe, expect, it } from '@effect/vitest'
import {
  buildStepBriefFromLaunch,
  ChoiceRecord,
  createId,
  explainChoiceRecord,
  extractStepBriefContextMarkdown,
  mintStepCredential
} from '@kitman/core'
import type { JsonObject } from '@kitman/core/runtime-type'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { SetupArchive } from '@kitman/core/kit-setup'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  contextPacks,
  experimentPairElements,
  experiments,
  experimentSideAttempts,
  kitBundles,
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
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Schema from 'effect/Schema'
import { KitmanDb, KitmanDbLive } from './db'
import { UnchangedDeployFiles } from './deploy-approvals.test-support'
import { createExperiment, showExperiment, startExperiment, stopExperiment } from './experiment'
import { listExperimentFindingPairings } from './experiment-finding-pairings'
import { listExperimentPairElements, markLivePairElementOutputIn } from './experiment-pair-elements'
import { didLiveAttemptFallBack, enqueueLiveExperimentSideAttempts } from './experiment-paired'
import {
  enqueueExperimentSideAttempt,
  experimentStepPrefix,
  listExperimentSideAttempts
} from './experiment-side-attempts'
import { createModelProfile, updateModelProfile } from './model-profile'
import { retryLaunch } from './program-run/agent-steps'
import { freshChoiceRecord } from './program-run/choice-record'
import { claimInOrder, ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { insertOrchestration } from './program-journal'
import { indexReviewRunFindingsIn } from './review-findings'
import { RunService, RunServiceLive } from './run.service'

const shaA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

const shaB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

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
          rule: { type: 'string' },
          detail: { type: 'string' }
        },
        required: ['severity', 'file', 'line', 'detail']
      }
    }
  },
  required: ['summary', 'findings']
} as const

const decodeChoiceRecord = Schema.decodeUnknownEffect(ChoiceRecord)

const testSecret = 'test-step-credential-secret-kit-840'

const client = scratchDatabase('exp-paired')

describe('paired and shadow experiments (KIT-840)', () => {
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

  const nowDate = () => toDate(wallClockMillis())

  const seedWorkspace = (options?: { readonly privateTeam?: boolean }) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const workspaceId = createId()
      const ownerUserId = createId()
      const outsiderUserId = createId()
      const teamId = createId()
      const teamKey = `P${teamId.slice(-4).toUpperCase()}`
      const taskId = createId()
      const repoBindingId = createId()
      const kitId = createId()
      const kitVersionId = createId()
      const hostId = createId()
      const agentIdentityId = createId()
      const runnerId = createId()
      const replicaId = createId()
      const now = nowDate()

      const setupArchive: SetupArchive = {
        setup: {
          skills: [
            { name: 'review-base', policy: 'required', source: { kind: 'local_path', path: 'skills/review-base' } },
            { name: 'strict-check', policy: 'recommended', source: { kind: 'local_path', path: 'skills/strict-check' } }
          ]
        },
        files: {
          'skills/review-base/SKILL.md': {
            utf8: `# Review Base\n\nInspect the diff carefully.\n<!-- ${workspaceId} -->`
          },
          'skills/strict-check/SKILL.md': { utf8: `# Strict Check\n\nVerify edge cases.\n<!-- ${workspaceId} -->` }
        }
      }

      const setupJson = yield* Schema.encodeEffect(Schema.fromJsonString(SetupArchive))(setupArchive)
      const setupDigest = digestSha256(setupJson, 'hex')
      const bundleDigest = digestSha256(`kit-bundle-${workspaceId}`, 'hex')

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
        name: `WS ${workspaceId}`,
        slug: `ws-${workspaceId}`,
        createdAt: now
      })

      yield* db.insert(members).values([
        { id: createId(), organizationId: workspaceId, userId: ownerUserId, role: 'owner', createdAt: now },
        { id: createId(), organizationId: workspaceId, userId: outsiderUserId, role: 'member', createdAt: now }
      ])

      yield* seedTeam(db, { workspaceId, teamId, key: teamKey })

      if (options?.privateTeam === true)
        yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, teamId))

      yield* db.insert(teamMembers).values({
        id: createId(),
        teamId,
        userId: ownerUserId,
        createdAt: now
      })

      yield* seedTask(db, { id: taskId, workspaceId, teamId, key: teamKey, number: 1 })

      yield* db.insert(repoBindings).values({
        id: repoBindingId,
        workspaceId,
        teamId,
        provider: 'github',
        host: 'github.com',
        owner: 'acme',
        name: `repo-${repoBindingId}`,
        defaultTargetBranch: 'main',
        status: 'active',
        createdAt: now,
        updatedAt: now
      })

      yield* db.insert(kitBundles).values([
        { digest: bundleDigest, bundle: Buffer.from('kit-bundle') },
        { digest: setupDigest, bundle: Buffer.from(setupJson, 'utf8') }
      ])

      yield* db.insert(kits).values({
        id: kitId,
        workspaceId,
        teamId,
        name: '@acme/kit',
        layer: 'team',
        source: 'deploy',
        createdAt: now
      })

      yield* db.insert(kitVersions).values({
        id: kitVersionId,
        kitId,
        workspaceId: null,
        number: 1,
        bundleDigest,
        declarationsJson: {
          loops: {
            review: { id: 'review', capabilities: ['verify', 'measure', 'ask'], checkout: 'read' }
          },
          agents: [
            {
              id: 'reviewer',
              harness: 'pi',
              model: 'claude-sonnet-4-5',
              effort: 'medium',
              instructions: '## Review\nCheck correctness.',
              skills: ['review-base'],
              fallbacks: [{ harness: 'codex', model: 'gpt-5', effort: 'high' }]
            }
          ]
        },
        setupDigests: [setupDigest],
        protocolVersion: 1,
        clean: true,
        deployedByActorType: 'human',
        deployedByActorId: ownerUserId,
        deployedAt: now,
        status: 'current'
      })

      yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now })
      yield* db.insert(agents).values({
        id: agentIdentityId,
        hostId,
        name: `agent-${agentIdentityId}`,
        mode: 'autonomous',
        publicKey: '{}',
        metadata: encodeJsonStringSync({ workspaceId, runnerId }),
        createdAt: now,
        updatedAt: now
      })

      yield* db.insert(runners).values({
        id: runnerId,
        workspaceId,
        agentIdentityId,
        scopeKind: 'workspace',
        teamAccessMode: 'all',
        name: `runner-${runnerId}`,
        status: 'active',
        lastHeartbeatAt: now,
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
        capacityJson: { ioConcurrency: 4, computeConcurrency: 4 },
        lastHeartbeatAt: now,
        createdAt: now,
        updatedAt: now
      })

      const contextPackId = createId()

      yield* db.insert(contextPacks).values({
        id: contextPackId,
        workspaceId,
        teamId,
        taskId,
        mode: 'implementation',
        contentMarkdown: 'Task context: fix null check in src/app.ts',
        createdByActorType: 'human',
        createdByActorId: ownerUserId,
        createdAt: now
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
        harnesses: ['claude', 'pi', 'codex'],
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
        repoBindingId,
        kitVersionId,
        bundleDigest,
        setupDigest,
        contextPackId,
        runnerId,
        replicaId,
        claimant
      }
    })

  type Fixture = Effect.Success<ReturnType<typeof seedWorkspace>>

  const seedReviewRunAndStartSeat = (
    fixture: Fixture,
    options?: {
      readonly stepKey?: string
      readonly deferredName?: string
      readonly headRevision?: string | null
      readonly baseBranch?: string
    }
  ) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const store = yield* ProgramRunStore
      const now = nowDate()
      const runId = createId()
      const stepKey = options?.stepKey ?? 'seated[code-review]/review'
      const deferredName = options?.deferredName ?? `agent_work/${createId()}`
      const headRevision = options?.headRevision === undefined ? shaA : options.headRevision

      yield* db.insert(runs).values({
        id: runId,
        workspaceId: fixture.workspaceId,
        teamId: fixture.teamId,
        taskId: fixture.taskId,
        loopId: 'review',
        role: 'review',
        resourceVersion: 1,
        claimable: false,
        kitVersionId: fixture.kitVersionId,
        kitBundleDigest: fixture.bundleDigest,
        kitPinsJson: [{ name: '@acme/kit', version: '1.0.0', setupDigest: fixture.setupDigest, layer: 'team' }],
        repoBindingId: fixture.repoBindingId,
        baseBranch: options?.baseBranch ?? 'main',
        headRevision,
        status: 'running',
        // SAFETY: minimal run state satisfying the jsonb column shape for tests.
        stateJson: {} as never,
        // SAFETY: minimal capability list for test fixture runs.
        grantedCapabilities: ['verify', 'measure', 'ask', 'agent_work'] as never,
        // SAFETY: minimal manual trigger payload satisfying the jsonb column shape for tests.
        triggerJson: {
          event: 'manual.requested',
          source: 'manual',
          receivedAt: now.toISOString(),
          metadata: { requestedByUserId: fixture.ownerUserId }
        } as never,
        createdAt: now,
        updatedAt: now
      })

      yield* db.transaction(tx =>
        insertOrchestration(tx, { id: runId, workspaceId: fixture.workspaceId, teamId: fixture.teamId }, now)
      )

      const claimedOrch = yield* store.claimOrchestration({
        ...fixture.claimant,
        capacitySlot: `orch-${createId()}`,
        idempotencyKey: createId()
      })

      if (claimedOrch === undefined) return yield* Effect.die('Expected orchestration work unit')

      const orchLease = {
        workUnitId: claimedOrch.id,
        leaseOwnerId: claimedOrch.lease.leaseOwnerId,
        runnerReplicaId: claimedOrch.lease.runnerReplicaId,
        leaseId: claimedOrch.lease.leaseId,
        attempt: claimedOrch.lease.attempt,
        fencingToken: claimedOrch.lease.fencingToken,
        capacitySlot: claimedOrch.lease.capacitySlot
      }

      const launched = yield* store.startAgentStep(orchLease, {
        step: stepKey,
        deferredName,
        role: 'reviewer',
        agentId: 'reviewer',
        prompt: 'Review the pull request diff.',
        skill: 'review-base',
        outputSchema: reviewSeatOutputSchema
      })

      yield* store.suspend(orchLease)

      return { runId, stepAttemptId: launched.stepAttemptId }
    })

  const claimLiveAndRecordBrief = (
    fixture: Fixture,
    options?: {
      readonly harnesses?: readonly string[]
      readonly capacitySlot?: string
    }
  ) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore
      const runsSvc = yield* RunService

      const claimed = yield* store.claimAgentStep({
        ...fixture.claimant,
        ...(options?.harnesses === undefined ? undefined : { harnesses: options.harnesses }),
        capacitySlot: options?.capacitySlot ?? `slot-${createId()}`,
        idempotencyKey: createId(),
        deferExperimentSideEnqueue: true
      })

      if (claimed === undefined) return yield* Effect.die('Expected claimed live step')

      const recordBrief = runsSvc.recordStepBrief

      if (recordBrief === undefined) return yield* Effect.die('Expected recordStepBrief')

      yield* recordBrief({
        attemptId: claimed.attempt.id,
        brief: {
          stepAttemptId: claimed.attempt.id,
          harness: claimed.launch.harness,
          ...(claimed.launch.model === undefined ? undefined : { model: claimed.launch.model }),
          ...(claimed.launch.effort === undefined ? undefined : { effort: claimed.launch.effort }),
          prompt: claimed.launch.prompt,
          outputSchema: reviewSeatOutputSchema,
          kits: [{ name: '@acme/kit', version: '1.0.0', setupDigest: fixture.setupDigest }],
          contextPack: {
            contextPackId: fixture.contextPackId,
            mode: 'implementation',
            contentMarkdown: 'Task context: fix null check in src/app.ts'
          }
        }
      })

      return claimed
    })

  const claimNextSideAttempt = (fixture: Fixture) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore
      const idempotencyKey = createId()

      return yield* claimInOrder(
        pass => store.claimOrder({ ...fixture.claimant, ...pass, idempotencyKey }),
        (kind, pass) =>
          kind === 'experiment_side_attempt'
            ? store
                .claimAgentStep({
                  ...fixture.claimant,
                  ...pass,
                  capacitySlot: `side-${createId()}`,
                  idempotencyKey,
                  experimentSideAttempt: true
                })
                .pipe(Effect.map(claimed => (claimed === undefined ? undefined : { kind, claimed })))
            : Effect.undefined
      )
    })

  const submitOutputForLease = (
    lease: {
      readonly workUnitId: string
      readonly leaseId: string
      readonly fencingToken: string
    },
    output: JsonObject
  ) =>
    Effect.flatMap(RunService, rs => {
      const submit = rs.submitStepOutput

      if (submit === undefined) return Effect.die('Expected submitStepOutput')

      const credential = mintStepCredential(testSecret, {
        stepAttemptId: lease.workUnitId,
        leaseId: lease.leaseId,
        fencingToken: lease.fencingToken
      })

      return submit({
        attemptId: lease.workUnitId,
        credential,
        secret: testSecret,
        output
      })
    })

  const completeReviewRunWithFinding = (fixture: Fixture, runId: string, liveAttemptId: string, seat = 'code-review') =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const now = nowDate()

      const output = {
        summary: 'Found one major issue.',
        findings: [
          {
            id: 'src/app.ts:42',
            severity: 'major',
            file: 'src/app.ts',
            line: 42,
            rule: 'check-null',
            detail: 'Possible null dereference.',
            seats: [seat]
          }
        ]
      }

      yield* db.transaction(tx =>
        Effect.gen(function* () {
          const [updatedRun] = yield* tx
            .update(runs)
            .set({ status: 'completed', outputJson: output, completedAt: now, updatedAt: now })
            .where(eq(runs.id, runId))
            .returning()

          if (updatedRun === undefined) return yield* Effect.die('Expected run')

          yield* indexReviewRunFindingsIn(tx, updatedRun, output, now)
        })
      )

      return liveAttemptId
    })

  const seedConcludedAA = (
    owner: { readonly workspaceId: string; readonly teamId: string },
    input: {
      readonly match: { readonly role: string }
      readonly baselineSet:
        | Record<string, never>
        | { readonly candidates: readonly [{ readonly harness: 'pi'; readonly model: 'claude-sonnet-4-5' }] }
      readonly userId: string
      readonly now: Date
    }
  ) =>
    KitmanDb.use(db =>
      db.insert(experiments).values({
        id: createId(),
        workspaceId: owner.workspaceId,
        teamId: owner.teamId,
        name: `AA prerequisite ${createId().slice(0, 6)}`,
        matchJson: input.match,
        armsJson: [
          { name: 'control', set: input.baselineSet },
          { name: 'copy', set: input.baselineSet }
        ],
        baseline: 'control',
        design: 'shadow',
        sampleJson: null,
        unit: 'step',
        measureJson: { signals: ['tokens.input'], quality: 'finding_fates' },
        errorRate: 0.05,
        stop: 'auto',
        status: 'concluded',
        revision: 3,
        startedAt: input.now,
        stoppedAt: input.now,
        aaFloor: 0.1,
        aaErrorRate: 0.05,
        concludedReason: 'sample_exhausted',
        createdBy: input.userId,
        createdAt: input.now,
        updatedAt: input.now,
        deletedAt: null
      })
    )

  it.live(
    'AC1: shadow Experiment on Review seats queues one side attempt per challenger on the live commit and rebuilt brief, and the Review Run completes without waiting for it',
    () =>
      Effect.gen(function* () {
        const fixture = yield* run(seedWorkspace())
        const owner = { workspaceId: fixture.workspaceId, teamId: fixture.teamId }
        yield* run(
          seedConcludedAA(owner, {
            match: { role: 'reviewer' },
            baselineSet: {},
            userId: fixture.ownerUserId,
            now: toDate(Date.parse('2026-12-31T00:00:00.000Z'))
          })
        )

        const started = yield* run(
          KitmanDb.use(db =>
            Effect.gen(function* () {
              yield* createModelProfile(db, owner, {
                name: 'chal-profile',
                harness: 'codex',
                model: 'gpt-5-pinned',
                effort: 'high',
                userId: fixture.ownerUserId
              })

              const exp = yield* createExperiment(db, owner, {
                name: 'Shadow Review Test',
                match: { role: 'reviewer' },
                arms: [
                  { name: 'control', set: {} },
                  {
                    name: 'challenger-a',
                    set: {
                      candidates: ['chal-profile'],
                      skills: { add: ['strict-check'] },
                      instructions: [{ section: 'Challenger A', mode: 'append', text: 'Focus on null safety.' }]
                    }
                  },
                  {
                    name: 'challenger-b',
                    set: {
                      candidates: [{ harness: 'pi', model: 'claude-opus-4-5', effort: 'high' }],
                      instructions: [{ section: 'Challenger B', mode: 'append', text: 'Focus on edge cases.' }]
                    }
                  }
                ],
                baseline: 'control',
                design: 'shadow',
                unit: 'step',
                measure: { signals: ['tokens.input'], quality: 'finding_fates' },
                userId: fixture.ownerUserId
              })

              const running = yield* startExperiment(db, owner, exp.id, { userId: fixture.ownerUserId })

              // Mutate profile AFTER start: side attempts must still use pinned rev 1 (`gpt-5-pinned`).
              yield* updateModelProfile(db, owner, 'chal-profile', {
                harness: 'codex',
                model: 'gpt-9-edited',
                userId: fixture.ownerUserId
              })

              return running
            })
          )
        )

        const { runId, stepAttemptId: liveAttemptId } = yield* run(seedReviewRunAndStartSeat(fixture))
        const claimedLive = yield* run(claimLiveAndRecordBrief(fixture))

        expect(claimedLive.attempt.id).toBe(liveAttemptId)
        expect(claimedLive.launch.arm).toMatchObject({
          experimentId: started.id,
          arm: null,
          design: 'shadow',
          role: 'baseline_live'
        })

        // Exactly ONE side attempt per challenger (2 challengers; live attempt is baseline).
        const sideAttempts = yield* run(
          KitmanDb.use(db => listExperimentSideAttempts(db, owner, started.id)),
          { person: fixture.ownerUserId }
        )

        expect(sideAttempts.map(s => s.arm).sort()).toEqual(['challenger-a', 'challenger-b'])

        for (const side of sideAttempts) {
          expect(side.pairElementId).toBe(liveAttemptId)
          expect(side.pinnedCommitSha).toBe(shaA)
          expect(side.checkout).toBe('read')
          expect(side.status).toBe('queued')

          const [stepRow] = yield* run(
            KitmanDb.use(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, side.stepAttemptId)))
          )

          expect(stepRow?.deferredName?.startsWith(experimentStepPrefix)).toBe(true)
          expect(stepRow?.baseRevision).toBe(shaA)
          expect(stepRow?.branch).toBeNull()
          expect(stepRow?.required).toBe(false)
          expect(stepRow?.executionJson.metadata?.seat).toBe('code-review')
          expect(stepRow?.briefJson?.contextPack?.contextPackId).toBe(fixture.contextPackId)

          if (side.arm === 'challenger-a') {
            expect(stepRow?.launchJson?.choices).toEqual([{ harness: 'codex', model: 'gpt-5-pinned', effort: 'high' }])
            expect(stepRow?.briefJson?.listedSkills).toContain('strict-check')
            expect(stepRow?.briefJson?.prompt).toContain('Focus on null safety.')
          } else {
            expect(stepRow?.launchJson?.choices).toEqual([{ harness: 'pi', model: 'claude-opus-4-5', effort: 'high' }])
            expect(stepRow?.briefJson?.prompt).toContain('Focus on edge cases.')
          }
        }

        // Calling enqueue again is strictly idempotent (no duplicates).
        const duplicate = yield* run(
          KitmanDb.use(db => enqueueLiveExperimentSideAttempts(db, { stepAttemptId: liveAttemptId }))
        )

        expect(duplicate).toEqual({ status: 'already_processed', pairElementId: liveAttemptId })

        // Complete the live Review seat AND the Review Run while both challenger side attempts are STILL queued!
        const liveOutput = {
          summary: 'Live review done.',
          findings: [
            { severity: 'major', file: 'src/app.ts', line: 42, rule: 'check-null', detail: 'Possible null deref.' }
          ]
        }

        yield* run(submitOutputForLease(leaseOf(claimedLive.unit), liveOutput))
        yield* run(completeReviewRunWithFinding(fixture, runId, liveAttemptId, 'code-review'))

        const [completedRun] = yield* run(KitmanDb.use(db => db.select().from(runs).where(eq(runs.id, runId))))
        expect(completedRun?.status).toBe('completed')

        // Side attempts are still queued (Review Run did NOT wait for them).
        const stillQueued = yield* run(
          KitmanDb.use(db => listExperimentSideAttempts(db, owner, started.id)),
          { person: fixture.ownerUserId }
        )

        expect(stillQueued.every(s => s.status === 'queued')).toBe(true)

        // Pair element is still `open` because challenger side outputs have not arrived yet.
        const openShow = yield* run(KitmanDb.use(db => showExperiment(db, owner, started.id)))
        expect(openShow.pairs).toEqual({
          open: 1,
          complete: 0,
          incomplete: 0,
          armUnavailable: 0,
          skipped: 0,
          skips: []
        })

        // Now claim and complete both challenger side attempts.
        for (let i = 0; i < 2; i++) {
          const claimedSide = yield* run(claimNextSideAttempt(fixture))
          expect(claimedSide.work?.kind).toBe('experiment_side_attempt')
          const sideWork = claimedSide.work?.claimed

          if (sideWork === undefined) throw new Error('Expected claimed side attempt')

          const sideLease = leaseOf(sideWork.unit)

          yield* run(
            submitOutputForLease(sideLease, {
              summary: 'Side review output',
              findings: [
                {
                  severity: 'major',
                  file: 'src/app.ts',
                  line: 42,
                  rule: 'check-null',
                  detail: 'Null deref.'
                }
              ]
            })
          )

          // Output MUST be stored on Experiment only, never on step_attempts.submittedOutputJson.
          const [sideStepRow] = yield* run(
            KitmanDb.use(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, sideWork.attempt.id)))
          )

          expect(sideStepRow?.submittedOutputJson).toBeNull()
        }

        // Now pair element is `complete` and both challengers paired against the live Review's `code-review` seat!
        const finalShow = yield* run(KitmanDb.use(db => showExperiment(db, owner, started.id)))
        expect(finalShow.pairs).toEqual({
          open: 0,
          complete: 1,
          incomplete: 0,
          armUnavailable: 0,
          skipped: 0,
          skips: []
        })

        const pairings = yield* run(
          KitmanDb.use(db => listExperimentFindingPairings(db, owner, started.id)),
          { person: fixture.ownerUserId }
        )

        expect(pairings).toHaveLength(2)
        expect(pairings.map(p => p.arm).sort()).toEqual(['challenger-a', 'challenger-b'])
        expect(pairings.every(p => p.seat === 'code-review' && p.foundCount === 1 && p.referenceCount === 1)).toBe(true)

        // Privacy: outsider member of a private Team cannot see pair elements or pairings.
        const privateFixture = yield* run(seedWorkspace({ privateTeam: true }))
        const privOwner = { workspaceId: privateFixture.workspaceId, teamId: privateFixture.teamId }

        const privExp = yield* run(
          KitmanDb.use(db =>
            Effect.flatMap(
              createExperiment(db, privOwner, {
                name: 'Private Shadow',
                match: { role: 'reviewer' },
                arms: [
                  { name: 'control', set: {} },
                  { name: 'chal', set: { effort: 'high' } }
                ],
                baseline: 'control',
                design: 'shadow',
                unit: 'step',
                measure: { signals: ['tokens.input'] },
                userId: privateFixture.ownerUserId
              }),
              created => startExperiment(db, privOwner, created.id, { userId: privateFixture.ownerUserId })
            )
          )
        )

        yield* run(seedReviewRunAndStartSeat(privateFixture))
        yield* run(claimLiveAndRecordBrief(privateFixture))

        const visibleToOutsider = yield* run(
          KitmanDb.use(db => listExperimentPairElements(db, privOwner, privExp.id)),
          { person: privateFixture.outsiderUserId }
        )

        expect(visibleToOutsider).toHaveLength(0)

        const visibleToOwner = yield* run(
          KitmanDb.use(db => listExperimentPairElements(db, privOwner, privExp.id)),
          { person: privateFixture.ownerUserId }
        )

        expect(visibleToOwner).toHaveLength(1)
      })
  )

  it.live('AC2: paired Experiment queues a side attempt for every arm and the live attempt records live_not_arm', () =>
    Effect.gen(function* () {
      const fixture = yield* run(seedWorkspace())
      const owner = { workspaceId: fixture.workspaceId, teamId: fixture.teamId }
      yield* run(
        seedConcludedAA(owner, {
          match: { role: 'reviewer' },
          baselineSet: { candidates: [{ harness: 'pi', model: 'claude-sonnet-4-5' }] },
          userId: fixture.ownerUserId,
          now: toDate(Date.parse('2026-12-31T00:00:00.000Z'))
        })
      )

      const started = yield* run(
        KitmanDb.use(db =>
          Effect.flatMap(
            createExperiment(db, owner, {
              name: 'Paired Review Test',
              match: { role: 'reviewer' },
              arms: [
                { name: 'control', set: { candidates: [{ harness: 'pi', model: 'claude-sonnet-4-5' }] } },
                { name: 'challenger', set: { candidates: [{ harness: 'codex', model: 'gpt-5', effort: 'high' }] } }
              ],
              baseline: 'control',
              design: 'paired',
              unit: 'step',
              measure: { signals: ['tokens.input'], quality: 'finding_fates' },
              userId: fixture.ownerUserId
            }),
            created => startExperiment(db, owner, created.id, { userId: fixture.ownerUserId })
          )
        )
      )

      const { stepAttemptId: liveAttemptId } = yield* run(seedReviewRunAndStartSeat(fixture, { headRevision: shaB }))

      // Force live attempt to fall back (`codex` only): paired MUST record live_not_arm AND arm_unavailable,
      // yet STILL queue side attempts for BOTH control and challenger because the live attempt is NOT an arm!
      const claimedLive = yield* run(claimLiveAndRecordBrief(fixture, { harnesses: ['codex'] }))
      expect(claimedLive.attempt.id).toBe(liveAttemptId)

      const record = yield* decodeChoiceRecord(claimedLive.attempt.choiceRecordJson)
      expect(record.arm).toEqual({
        experimentId: started.id,
        arm: null,
        design: 'paired',
        role: 'live_not_arm',
        unavailableReason: 'arm_unavailable'
      })
      expect(claimedLive.launch.arm).toEqual({
        experimentId: started.id,
        arm: null,
        design: 'paired',
        role: 'live_not_arm',
        unavailableReason: 'arm_unavailable'
      })

      // freshChoiceRecord strips unavailableReason on retries.
      const retried = freshChoiceRecord(record)
      expect(retried?.arm).toEqual({
        experimentId: started.id,
        arm: null,
        design: 'paired',
        role: 'live_not_arm'
      })

      const sideAttempts = yield* run(
        KitmanDb.use(db => listExperimentSideAttempts(db, owner, started.id)),
        { person: fixture.ownerUserId }
      )

      // EVERY arm (baseline included!) ran as a side attempt on the same pinned commit.
      expect(sideAttempts.map(s => s.arm).sort()).toEqual(['challenger', 'control'])
      expect(sideAttempts.every(s => s.pairElementId === liveAttemptId && s.pinnedCommitSha === shaB)).toBe(true)

      // Complete BOTH side attempts WITHOUT completing the live attempt:
      // for `paired`, the pair element is complete when every arm's side attempt has an Output.
      for (let i = 0; i < 2; i++) {
        const claimedSide = yield* run(claimNextSideAttempt(fixture))
        const sideWork = claimedSide.work?.claimed

        if (sideWork === undefined) throw new Error('Expected side attempt')

        yield* run(submitOutputForLease(leaseOf(sideWork.unit), { summary: 'Done', findings: [] }))
      }

      const show = yield* run(KitmanDb.use(db => showExperiment(db, owner, started.id)))
      expect(show.pairs).toEqual({
        open: 0,
        complete: 1,
        incomplete: 0,
        armUnavailable: 1,
        skipped: 0,
        skips: [{ reason: 'arm_unavailable', count: 1 }]
      })
    })
  )

  it.live(
    'AC3: shadow pair whose live attempt fell back is excluded from quality pairs as arm_unavailable, and elements incomplete at stop are counted incomplete',
    () =>
      Effect.gen(function* () {
        const fixture = yield* run(seedWorkspace())
        const owner = { workspaceId: fixture.workspaceId, teamId: fixture.teamId }
        yield* run(
          seedConcludedAA(owner, {
            match: { role: 'reviewer' },
            baselineSet: {},
            userId: fixture.ownerUserId,
            now: toDate(Date.parse('2026-12-31T00:00:00.000Z'))
          })
        )

        const started = yield* run(
          KitmanDb.use(db =>
            Effect.flatMap(
              createExperiment(db, owner, {
                name: 'Shadow Fallback and Incomplete Test',
                match: { role: 'reviewer' },
                arms: [
                  { name: 'control', set: {} },
                  { name: 'challenger', set: { candidates: [{ harness: 'codex', model: 'gpt-5', effort: 'high' }] } }
                ],
                baseline: 'control',
                design: 'shadow',
                unit: 'step',
                measure: { signals: ['tokens.input'], quality: 'finding_fates' },
                userId: fixture.ownerUserId
              }),
              created => startExperiment(db, owner, created.id, { userId: fixture.ownerUserId })
            )
          )
        )

        // Pair 1: live attempt falls back from `pi` to `codex` -> recorded `arm_unavailable`, excluded from quality pairs!
        const r1 = yield* run(seedReviewRunAndStartSeat(fixture))
        const claimed1 = yield* run(claimLiveAndRecordBrief(fixture, { harnesses: ['codex'] }))
        const record1 = yield* decodeChoiceRecord(claimed1.attempt.choiceRecordJson)

        expect(record1.claim?.chosenIndex).toBe(1)
        expect(record1.arm?.unavailableReason).toBe('arm_unavailable')
        expect(
          explainChoiceRecord({ record: record1 }).sections.find(section => section.kind === 'experiment')?.items
        ).toContainEqual({ label: 'Unavailable', detail: 'arm_unavailable' })

        const [el1] = yield* run(
          KitmanDb.use(db =>
            db
              .select()
              .from(experimentPairElements)
              .where(
                and(
                  eq(experimentPairElements.experimentId, started.id),
                  eq(experimentPairElements.pairElementId, r1.stepAttemptId)
                )
              )
          )
        )

        expect(el1?.status).toBe('arm_unavailable')
        expect(el1?.skipReason).toBe('arm_unavailable')
        expect(el1?.liveArmUnavailable).toBe(true)

        // No challenger side attempt was wasted/queued for the fallen-back shadow pair.
        const sidesAfterFallback = yield* run(
          KitmanDb.use(db =>
            db
              .select()
              .from(experimentSideAttempts)
              .where(
                and(
                  eq(experimentSideAttempts.experimentId, started.id),
                  eq(experimentSideAttempts.pairElementId, r1.stepAttemptId)
                )
              )
          )
        )

        expect(sidesAfterFallback).toHaveLength(0)

        // Defense-in-depth: even if a side attempt completed for r1's pairElementId, quality pairs exclude it!
        const manualSide = yield* run(
          KitmanDb.use(db =>
            enqueueExperimentSideAttempt(db, {
              owner,
              experimentId: started.id,
              runId: r1.runId,
              arm: 'challenger',
              pairElementId: r1.stepAttemptId,
              pinnedCommitSha: shaA,
              checkout: 'read',
              role: 'reviewer',
              seat: 'code-review',
              prompt: 'Review',
              outputSchema: reviewSeatOutputSchema,
              step: { agent: { id: 'reviewer', extendsChain: ['reviewer'] } }
            })
          )
        )

        const claimedManual = yield* run(claimNextSideAttempt(fixture))
        const manualWork = claimedManual.work?.claimed

        if (manualWork === undefined) throw new Error('Expected manual side attempt')
        expect(manualWork.attempt.id).toBe(manualSide.stepAttemptId)

        yield* run(
          Effect.flatMap(RunService, rs => {
            const recordBrief = rs.recordStepBrief

            if (recordBrief === undefined) return Effect.die('Expected recordStepBrief')

            return recordBrief({
              attemptId: manualWork.attempt.id,
              brief: {
                stepAttemptId: manualWork.attempt.id,
                harness: manualWork.launch.harness,
                prompt: manualWork.launch.prompt,
                outputSchema: reviewSeatOutputSchema
              }
            })
          })
        )

        yield* run(
          submitOutputForLease(leaseOf(manualWork.unit), {
            summary: 'Challenger output',
            findings: [{ severity: 'major', file: 'src/app.ts', line: 42, detail: 'Null deref.' }]
          })
        )
        yield* run(completeReviewRunWithFinding(fixture, r1.runId, r1.stepAttemptId, 'code-review'))

        // Pair 3: challenger side attempt completes, but live attempt has NOT produced an Output at stop -> `incomplete`.
        const r3 = yield* run(seedReviewRunAndStartSeat(fixture))
        yield* run(claimLiveAndRecordBrief(fixture))
        const claimed3Side = yield* run(claimNextSideAttempt(fixture))
        const r3SideWork = claimed3Side.work?.claimed

        if (r3SideWork === undefined) throw new Error('Expected r3 side attempt')
        yield* run(
          submitOutputForLease(leaseOf(r3SideWork.unit), {
            summary: 'Early challenger output',
            findings: [{ severity: 'major', file: 'src/app.ts', line: 42, detail: 'Null deref.' }]
          })
        )
        yield* run(completeReviewRunWithFinding(fixture, r3.runId, r3.stepAttemptId, 'code-review'))

        // Pair 2: live attempt succeeds and completes, but challenger side attempt is still queued at stop -> `incomplete`.
        const r2 = yield* run(seedReviewRunAndStartSeat(fixture))
        const claimed2 = yield* run(claimLiveAndRecordBrief(fixture))
        yield* run(submitOutputForLease(leaseOf(claimed2.unit), { summary: 'Live done', findings: [] }))
        yield* run(completeReviewRunWithFinding(fixture, r2.runId, r2.stepAttemptId, 'code-review'))

        // Pair 4: moving ref (`origin/main`) with no 40-hex commit SHA -> skipped as `no_pinned_head`.
        const r4 = yield* run(seedReviewRunAndStartSeat(fixture, { headRevision: null, baseBranch: 'main' }))
        yield* run(claimLiveAndRecordBrief(fixture))

        // Stop the Experiment -> cancels queued side attempts and marks `open` pair elements (r2, r3) as `incomplete`.
        yield* run(KitmanDb.use(db => stopExperiment(db, owner, started.id, { userId: fixture.ownerUserId })))

        const show = yield* run(KitmanDb.use(db => showExperiment(db, owner, started.id)))
        expect(show.pairs).toEqual({
          open: 0,
          complete: 0,
          incomplete: 2,
          armUnavailable: 1,
          skipped: 1,
          skips: [
            { reason: 'arm_unavailable', count: 1 },
            { reason: 'no_pinned_head', count: 1 }
          ]
        })

        // Neither `arm_unavailable` (r1) nor `incomplete` (r2, r3) nor `skipped` (r4) enter quality pairs!
        const pairings = yield* run(
          KitmanDb.use(db => listExperimentFindingPairings(db, owner, started.id)),
          { person: fixture.ownerUserId }
        )

        expect(pairings).toHaveLength(0)

        const elements = yield* run(
          KitmanDb.use(db => listExperimentPairElements(db, owner, started.id)),
          { person: fixture.ownerUserId }
        )

        const statusByPair = new Map(elements.map(el => [el.pairElementId, el.status]))
        expect(statusByPair.get(r1.stepAttemptId)).toBe('arm_unavailable')
        expect(statusByPair.get(r2.stepAttemptId)).toBe('incomplete')
        expect(statusByPair.get(r3.stepAttemptId)).toBe('incomplete')
        expect(statusByPair.get(r4.stepAttemptId)).toBe('skipped')
      })
  )

  it.live(
    'regression #1: retry after a fallback attempt strips launch.arm.unavailableReason so a healthy primary-choice retry is not excluded',
    () =>
      Effect.gen(function* () {
        const fixture = yield* run(seedWorkspace())
        const owner = { workspaceId: fixture.workspaceId, teamId: fixture.teamId }

        const started = yield* run(
          KitmanDb.use(db =>
            Effect.flatMap(
              createExperiment(db, owner, {
                name: 'Shadow Retry Clears UnavailableReason',
                match: { role: 'reviewer' },
                arms: [
                  { name: 'control', set: {} },
                  { name: 'challenger', set: { candidates: [{ harness: 'codex', model: 'gpt-5', effort: 'high' }] } }
                ],
                baseline: 'control',
                design: 'shadow',
                unit: 'step',
                measure: { signals: ['tokens.input'] },
                userId: fixture.ownerUserId
              }),
              created => startExperiment(db, owner, created.id, { userId: fixture.ownerUserId })
            )
          )
        )

        yield* run(seedReviewRunAndStartSeat(fixture))

        // Attempt 1 falls back to `codex` (`chosenIndex: 1`), writing `arm.unavailableReason = 'arm_unavailable'`.
        const claimed1 = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.claimAgentStep({
              ...fixture.claimant,
              harnesses: ['codex'],
              capacitySlot: `slot-${createId()}`,
              idempotencyKey: createId(),
              deferExperimentSideEnqueue: true
            })
          )
        )

        if (claimed1 === undefined) throw new Error('Expected attempt 1')

        expect(claimed1.launch.arm?.unavailableReason).toBe('arm_unavailable')
        expect(retryLaunch(claimed1.launch)?.arm).toEqual({
          experimentId: started.id,
          arm: null,
          design: 'shadow',
          role: 'baseline_live'
        })

        // Fail attempt 1 with `harness_error` to spawn attempt 2 via `startNextAttempt` -> `nextLaunch` -> `retryLaunch` -> `withChoice`.
        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.completeAgentStep(leaseOf(claimed1.unit), {
              status: 'failed',
              failureSummary: 'harness crashed before running',
              restart: { reason: 'harness_error' }
            })
          )
        )

        // Attempt 2 claims on all harnesses, getting its primary choice (`chosenIndex: 0`).
        const claimed2 = yield* run(claimLiveAndRecordBrief(fixture))
        const record2 = yield* decodeChoiceRecord(claimed2.attempt.choiceRecordJson)

        expect(claimed2.attempt.attempt).toBe(2)
        expect(record2.claim?.chosenIndex).toBe(0)
        expect(record2.arm?.unavailableReason).toBeUndefined()
        expect(claimed2.launch.arm?.unavailableReason).toBeUndefined()
        expect(didLiveAttemptFallBack({ launchJson: claimed2.launch, choiceRecordJson: record2 })).toBe(false)

        const [el2] = yield* run(
          KitmanDb.use(db =>
            db
              .select()
              .from(experimentPairElements)
              .where(
                and(
                  eq(experimentPairElements.experimentId, started.id),
                  eq(experimentPairElements.pairElementId, claimed2.attempt.id)
                )
              )
          )
        )

        expect(el2?.status).toBe('open')
        expect(el2?.liveArmUnavailable).toBe(false)

        const sides = yield* run(
          KitmanDb.use(db => listExperimentSideAttempts(db, owner, started.id)),
          { person: fixture.ownerUserId }
        )

        expect(sides.filter(s => s.pairElementId === claimed2.attempt.id)).toHaveLength(1)
      })
  )

  it.live(
    'regression #2 & #6: missing context_packs row skips with no_launch and markLivePairElementOutputIn leaves non-open elements untouched',
    () =>
      Effect.gen(function* () {
        const fixture = yield* run(seedWorkspace())
        const other = yield* run(seedWorkspace())
        const owner = { workspaceId: fixture.workspaceId, teamId: fixture.teamId }

        const started = yield* run(
          KitmanDb.use(db =>
            Effect.flatMap(
              createExperiment(db, owner, {
                name: 'Shadow Missing ContextPack',
                match: { role: 'reviewer' },
                arms: [
                  { name: 'control', set: {} },
                  { name: 'challenger', set: { candidates: [{ harness: 'codex', model: 'gpt-5', effort: 'high' }] } }
                ],
                baseline: 'control',
                design: 'shadow',
                unit: 'step',
                measure: { signals: ['tokens.input'] },
                userId: fixture.ownerUserId
              }),
              created => startExperiment(db, owner, created.id, { userId: fixture.ownerUserId })
            )
          )
        )

        const { stepAttemptId } = yield* run(seedReviewRunAndStartSeat(fixture))

        const claimed = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.claimAgentStep({
              ...fixture.claimant,
              capacitySlot: `slot-${createId()}`,
              idempotencyKey: createId(),
              deferExperimentSideEnqueue: true
            })
          )
        )

        if (claimed === undefined) throw new Error('Expected claimed attempt')

        // Point `launchJson.contextPackId` at a cross-workspace pack while `briefJson.contextPack` is absent.
        yield* run(
          KitmanDb.use(db =>
            db
              .update(stepAttempts)
              .set({
                launchJson: { ...claimed.launch, contextPackId: other.contextPackId },
                briefJson: {
                  stepAttemptId,
                  harness: claimed.launch.harness,
                  prompt: claimed.launch.prompt,
                  outputSchema: reviewSeatOutputSchema
                }
              })
              .where(eq(stepAttempts.id, stepAttemptId))
          )
        )

        const result = yield* run(KitmanDb.use(db => enqueueLiveExperimentSideAttempts(db, { stepAttemptId })))

        expect(result).toEqual({
          status: 'skipped',
          experimentId: started.id,
          pairElementId: stepAttemptId,
          reason: 'no_launch'
        })

        const sides = yield* run(
          KitmanDb.use(db => listExperimentSideAttempts(db, owner, started.id)),
          { person: fixture.ownerUserId }
        )

        expect(sides).toHaveLength(0)

        const [skippedBefore] = yield* run(
          KitmanDb.use(db =>
            db
              .select()
              .from(experimentPairElements)
              .where(
                and(
                  eq(experimentPairElements.experimentId, started.id),
                  eq(experimentPairElements.pairElementId, stepAttemptId)
                )
              )
          )
        )

        expect(skippedBefore?.status).toBe('skipped')
        expect(skippedBefore?.liveHasOutput).toBe(false)

        const later = toDate(wallClockMillis() + 60_000)

        const transitioned = yield* run(
          KitmanDb.use(db => db.transaction(tx => markLivePairElementOutputIn(tx, started.id, stepAttemptId, later)))
        )

        expect(transitioned).toBe(false)

        const [skippedAfter] = yield* run(
          KitmanDb.use(db =>
            db
              .select()
              .from(experimentPairElements)
              .where(
                and(
                  eq(experimentPairElements.experimentId, started.id),
                  eq(experimentPairElements.pairElementId, stepAttemptId)
                )
              )
          )
        )

        expect(skippedAfter?.liveHasOutput).toBe(false)
        expect(skippedAfter?.updatedAt.getTime()).toBe(skippedBefore?.updatedAt.getTime())
      })
  )

  it.live('regression #3: taskless live Run preserves brief.contextMarkdown in rebuilt side-attempt briefs', () =>
    Effect.gen(function* () {
      const fixture = yield* run(seedWorkspace())
      const owner = { workspaceId: fixture.workspaceId, teamId: fixture.teamId }

      const started = yield* run(
        KitmanDb.use(db =>
          Effect.flatMap(
            createExperiment(db, owner, {
              name: 'Shadow Taskless ContextMarkdown',
              match: { role: 'reviewer' },
              arms: [
                { name: 'control', set: {} },
                { name: 'challenger', set: { candidates: [{ harness: 'codex', model: 'gpt-5', effort: 'high' }] } }
              ],
              baseline: 'control',
              design: 'shadow',
              unit: 'step',
              measure: { signals: ['tokens.input'] },
              userId: fixture.ownerUserId
            }),
            created => startExperiment(db, owner, created.id, { userId: fixture.ownerUserId })
          )
        )
      )

      const now = nowDate()
      const runId = createId()
      const stepKey = 'seated[code-review]/review'
      const deferredName = `agent_work/${createId()}`
      const tasklessContext = '## Standing Orders\nCheck every branch.\n\n## Handoff\nWatch null handling.'

      yield* run(
        KitmanDb.use(db =>
          db.insert(runs).values({
            id: runId,
            workspaceId: fixture.workspaceId,
            teamId: fixture.teamId,
            taskId: null,
            loopId: 'review',
            role: 'review',
            resourceVersion: 1,
            claimable: false,
            kitVersionId: fixture.kitVersionId,
            kitBundleDigest: fixture.bundleDigest,
            kitPinsJson: [{ name: '@acme/kit', version: '1.0.0', setupDigest: fixture.setupDigest, layer: 'team' }],
            repoBindingId: fixture.repoBindingId,
            baseBranch: 'main',
            headRevision: shaA,
            status: 'running',
            // SAFETY: minimal run state satisfying the jsonb column shape for tests.
            stateJson: {} as never,
            // SAFETY: minimal capability list for test fixture runs.
            grantedCapabilities: ['verify', 'measure', 'ask', 'agent_work'] as never,
            // SAFETY: minimal manual trigger payload satisfying the jsonb column shape for tests.
            triggerJson: {
              event: 'manual.requested',
              source: 'manual',
              receivedAt: now.toISOString(),
              metadata: { requestedByUserId: fixture.ownerUserId }
            } as never,
            createdAt: now,
            updatedAt: now
          })
        )
      )

      yield* run(
        KitmanDb.use(db =>
          db.transaction(tx =>
            insertOrchestration(tx, { id: runId, workspaceId: fixture.workspaceId, teamId: fixture.teamId }, now)
          )
        )
      )

      const claimedOrch = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.claimOrchestration({
            ...fixture.claimant,
            capacitySlot: `orch-${createId()}`,
            idempotencyKey: createId()
          })
        )
      )

      if (claimedOrch === undefined) throw new Error('Expected orchestration work unit')

      const orchLease = {
        workUnitId: claimedOrch.id,
        leaseOwnerId: claimedOrch.lease.leaseOwnerId,
        runnerReplicaId: claimedOrch.lease.runnerReplicaId,
        leaseId: claimedOrch.lease.leaseId,
        attempt: claimedOrch.lease.attempt,
        fencingToken: claimedOrch.lease.fencingToken,
        capacitySlot: claimedOrch.lease.capacitySlot
      }

      const launched = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          Effect.tap(
            store.startAgentStep(orchLease, {
              step: stepKey,
              deferredName,
              role: 'reviewer',
              agentId: 'reviewer',
              prompt: 'Review the pull request diff.',
              skill: 'review-base',
              outputSchema: reviewSeatOutputSchema
            }),
            () => store.suspend(orchLease)
          )
        )
      )

      const claimedLive = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.claimAgentStep({
            ...fixture.claimant,
            capacitySlot: `slot-${createId()}`,
            idempotencyKey: createId(),
            deferExperimentSideEnqueue: true
          })
        )
      )

      if (claimedLive === undefined) throw new Error('Expected claimed taskless live step')

      yield* run(
        Effect.flatMap(RunService, rs => {
          const recordBrief = rs.recordStepBrief

          if (recordBrief === undefined) return Effect.die('Expected recordStepBrief')

          const liveBrief = buildStepBriefFromLaunch({
            stepAttemptId: claimedLive.attempt.id,
            launch: {
              harness: claimedLive.launch.harness,
              ...(claimedLive.launch.model === undefined ? undefined : { model: claimedLive.launch.model }),
              ...(claimedLive.launch.effort === undefined ? undefined : { effort: claimedLive.launch.effort }),
              prompt: claimedLive.launch.prompt,
              outputSchema: reviewSeatOutputSchema,
              ...(claimedLive.launch.skills === undefined ? undefined : { skills: claimedLive.launch.skills }),
              ...(claimedLive.launch.skill === undefined ? undefined : { skill: claimedLive.launch.skill })
            },
            kits: [{ name: '@acme/kit', version: '1.0.0', setupDigest: fixture.setupDigest }],
            contextMarkdown: tasklessContext
          })

          return recordBrief({
            attemptId: claimedLive.attempt.id,
            brief: liveBrief
          })
        })
      )

      const sides = yield* run(
        KitmanDb.use(db => listExperimentSideAttempts(db, owner, started.id)),
        { person: fixture.ownerUserId }
      )

      const side = sides.find(s => s.pairElementId === launched.stepAttemptId)

      if (side === undefined) throw new Error('Expected queued side attempt for taskless run')

      const [sideRow] = yield* run(
        KitmanDb.use(db =>
          db
            .select({ briefJson: stepAttempts.briefJson })
            .from(stepAttempts)
            .where(eq(stepAttempts.id, side.stepAttemptId))
            .limit(1)
        )
      )

      expect(sideRow?.briefJson?.contextPack).toBeUndefined()
      expect(sideRow?.briefJson?.prompt).toBeDefined()
      expect(extractStepBriefContextMarkdown(sideRow?.briefJson?.prompt ?? '')).toBe(tasklessContext)
    })
  )
})
