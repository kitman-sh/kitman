import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId, type ChoiceRecord, type ReviewPairedReferenceEntry } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { SetupArchive } from '@kitman/core/kit-setup'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentRuleRevisions,
  agentRules,
  changeRequests,
  contextPacks,
  experimentFindingPairings,
  experiments,
  experimentSideAttempts,
  kitBundles,
  kits,
  kitVersions,
  members,
  modelProfileRevisions,
  modelProfiles,
  organizations,
  proposalApplications,
  proposalRevisions,
  proposals,
  repoBindings,
  reviewFindings,
  runs,
  stepAttempts,
  teamMembers,
  users,
  workUnits
} from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { and, asc, eq, isNull } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Schema from 'effect/Schema'
import { createAgentRule } from './agent-rule'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import { createExperiment, showExperiment, startExperiment } from './experiment'
import {
  applyAgentRuleProposalIn,
  applyModelProfileProposalIn,
  openExperimentProposalIn,
  revertAgentRuleProposalIn,
  revertModelProfileProposalIn
} from './experiment-proposal-writer'
import { proposeExperimentArm } from './experiment-proposals'
import { drawReplaySample } from './experiment-replay'
import { evaluateExperimentAutoStop } from './experiment-verdicts'
import { createModelProfile, updateModelProfile } from './model-profile'

const client = scratchDatabase('exp-proposals')

const database = KitmanDbLive.pipe(Layer.provideMerge(client))

const runtime = ManagedRuntime.make(database)

afterAll(() => runtime.dispose())

const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb>) => Effect.promise(() => runtime.runPromise(effect))

const baseTime = toDate(Date.parse('2027-01-01T12:00:00.000Z'))

const atOffset = (minutes: number) => toDate(baseTime.getTime() + minutes * 60_000)

const shaA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

const seedOwner = () =>
  KitmanDb.use(db =>
    Effect.gen(function* () {
      const workspaceId = `ws-${createId()}`
      const teamId = `team-${createId()}`
      const teamKey = `P${teamId.slice(-4).toUpperCase()}`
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
      yield* seedTeam(db, { workspaceId, teamId, key: teamKey })
      yield* db.insert(teamMembers).values({
        id: `tm-${createId()}`,
        teamId,
        userId,
        createdAt: baseTime
      })

      return { workspaceId, teamId, teamKey, userId, owner: { workspaceId, teamId } }
    })
  )

const seedReplayRunAndAttempt = (
  db: typeof KitmanDb.Service,
  input: {
    readonly workspaceId: string
    readonly teamId: string
    readonly status?: 'completed' | 'failed'
    readonly completedAt: Date
  }
) =>
  Effect.gen(function* () {
    const runId = `run-${createId()}`
    const stepAttemptId = `att-${createId()}`
    const workUnitId = `wu-${createId()}`

    yield* db.insert(runs).values({
      id: runId,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      loopId: 'review',
      role: 'review',
      resourceVersion: 1,
      claimable: false,
      status: input.status ?? 'completed',
      headRevision: shaA,
      // SAFETY: minimal manual trigger payload for test fixtures.
      triggerJson: {
        event: 'manual.requested',
        source: 'manual',
        receivedAt: input.completedAt.toISOString(),
        metadata: {}
      } as never,
      // SAFETY: minimal run state for test fixtures.
      stateJson: { currentStep: 'done', completedSteps: [], metadata: {} } as never,
      completedAt: input.completedAt,
      createdAt: input.completedAt,
      updatedAt: input.completedAt
    })

    yield* db.insert(workUnits).values({
      id: workUnitId,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      runId,
      kind: 'agent_step',
      status: 'completed',
      resourceClass: 'io',
      createdAt: input.completedAt,
      updatedAt: input.completedAt
    })

    yield* db.insert(stepAttempts).values({
      id: stepAttemptId,
      workspaceId: input.workspaceId,
      runId,
      stepKey: 'review-seat',
      sequence: 1,
      required: true,
      outputRejections: 0,
      attempt: 1,
      status: 'completed',
      inputManifestJson: { manifestVersion: 1, assembledAt: input.completedAt.toISOString(), entries: [] },
      executionJson: { agent: { id: 'reviewer' }, metadata: { role: 'review' } },
      completedAt: input.completedAt,
      createdAt: input.completedAt,
      updatedAt: input.completedAt
    })

    return { runId, stepAttemptId }
  })

const makeChoiceRecord = (claimedAt: Date, skippedCount = 0): ChoiceRecord => ({
  version: 1,
  agent: { id: 'reviewer', kit: 'test-kit', kitVersion: '1.0.0', extendsChain: [] },
  candidates: [],
  classifiers: [],
  claim: {
    runnerId: 'runner-1',
    chosenIndex: 0,
    chosen: { harness: 'pi', model: 'astra', effort: 'medium' },
    claimedAt: claimedAt.toISOString(),
    skipped: Array.from({ length: skippedCount }, (_, idx) => ({
      harness: 'pi',
      model: `held-${idx}`,
      reason: 'out_of_quota' as const
    }))
  }
})

const seedSideAttemptWithMeasures = (
  db: typeof KitmanDb.Service,
  input: {
    readonly workspaceId: string
    readonly teamId: string
    readonly experimentId: string
    readonly runId: string
    readonly arm: string
    readonly pairElementId: string
    readonly inputTokens: number
    readonly latencyMs: number
    readonly holdsHit: number
    readonly claimedAt: Date
    readonly referenceRunId?: string
    readonly references?: readonly ReviewPairedReferenceEntry[]
  }
) =>
  Effect.gen(function* () {
    const stepAttemptId = `side-att-${createId()}`
    const sideAttemptId = `side-${createId()}`
    const workUnitId = `side-wu-${createId()}`
    const completedAt = toDate(input.claimedAt.getTime() + input.latencyMs)

    yield* db.insert(workUnits).values({
      id: workUnitId,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      runId: input.runId,
      kind: 'agent_step',
      status: 'completed',
      resourceClass: 'io',
      createdAt: input.claimedAt,
      updatedAt: completedAt
    })

    yield* db.insert(stepAttempts).values({
      id: stepAttemptId,
      workspaceId: input.workspaceId,
      runId: input.runId,
      stepKey: `exp:${input.experimentId}:${input.arm}:${input.pairElementId}`,
      sequence: 1,
      required: true,
      outputRejections: 0,
      attempt: 1,
      status: 'completed',
      inputManifestJson: { manifestVersion: 1, assembledAt: input.claimedAt.toISOString(), entries: [] },
      executionJson: { agent: { id: 'reviewer' }, metadata: { role: 'review' } },
      tokensReported: true,
      inputTokens: input.inputTokens,
      outputTokens: 100,
      cachedTokens: 0,
      choiceRecordJson: makeChoiceRecord(input.claimedAt, input.holdsHit),
      completedAt,
      createdAt: input.claimedAt,
      updatedAt: completedAt
    })

    yield* db.insert(experimentSideAttempts).values({
      id: sideAttemptId,
      experimentId: input.experimentId,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      runId: input.runId,
      stepAttemptId,
      arm: input.arm,
      pairElementId: input.pairElementId,
      pinnedCommitSha: shaA,
      checkout: 'read',
      status: 'completed',
      attemptNumber: 1,
      tokensReported: true,
      inputTokens: input.inputTokens,
      outputTokens: 100,
      cachedTokens: 0,
      overhead: false,
      createdAt: input.claimedAt,
      updatedAt: completedAt,
      completedAt
    })

    if (input.referenceRunId !== undefined && input.references !== undefined) {
      const foundCount = input.references.filter(ref => ref.status === 'found').length

      yield* db.insert(experimentFindingPairings).values({
        id: `fp-${createId()}`,
        experimentId: input.experimentId,
        workspaceId: input.workspaceId,
        teamId: input.teamId,
        sideAttemptId,
        referenceRunId: input.referenceRunId,
        rootRunId: input.runId,
        pairElementId: input.pairElementId,
        arm: input.arm,
        referenceCount: input.references.length,
        foundCount,
        unmatchedCount: 0,
        referencesJson: input.references,
        unmatchedJson: [],
        pairedAt: completedAt,
        updatedAt: completedAt
      })
    }

    return { sideAttemptId, stepAttemptId }
  })

const seedConcludedAA = (
  db: typeof KitmanDb.Service,
  input: {
    readonly owner: { readonly workspaceId: string; readonly teamId: string }
    readonly userId: string
    readonly match: { readonly agent: string }
    readonly baselineSet: { readonly candidates: readonly string[] }
    readonly aaFloor: number
  }
) =>
  Effect.gen(function* () {
    const id = `aa-${createId()}`

    yield* db.insert(experiments).values({
      id,
      workspaceId: input.owner.workspaceId,
      teamId: input.owner.teamId,
      name: 'Seeded A/A',
      matchJson: input.match,
      armsJson: [
        { name: 'sol-a', set: input.baselineSet },
        { name: 'sol-b', set: input.baselineSet }
      ],
      baseline: 'sol-a',
      design: 'replay',
      sampleJson: { since: atOffset(-60).toISOString(), limit: 20 },
      unit: 'run',
      measureJson: { signals: ['tokens.input', 'latency.ms', 'holds.hit'], quality: 'finding_fates' },
      errorRate: 0.05,
      stop: 'auto',
      status: 'concluded',
      concludedReason: 'sample_exhausted',
      aaFloor: input.aaFloor,
      aaErrorRate: 0.05,
      revision: 3,
      startedAt: atOffset(-30),
      stoppedAt: atOffset(-5),
      createdBy: input.userId,
      createdAt: atOffset(-35),
      updatedAt: atOffset(-5)
    })

    return id
  })

const refFinding = (findingId: string, status: 'found' | 'missed'): ReviewPairedReferenceEntry => ({
  findingId,
  file: 'src/app.ts',
  line: 10,
  severity: 'major',
  blocking: false,
  status
})

describe('KIT-842: Experiment verdict Proposals', () => {
  it.live(
    'AC1: concluding an Experiment whose astra arm uses fewer tokens and is not_worse on quality opens one model_profile Proposal citing all measures, and changes nothing until applied',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const { owner, userId } = yield* seedOwner()

          const { profile: solProfile } = yield* createModelProfile(db, owner, {
            name: 'reviewer-sol',
            harness: 'pi',
            model: 'sol-model',
            effort: 'high',
            userId,
            now: baseTime
          })

          const { profile: astraProfile } = yield* createModelProfile(db, owner, {
            name: 'reviewer-astra',
            harness: 'pi',
            model: 'astra-model',
            effort: 'medium',
            userId,
            now: baseTime
          })

          const aaId = yield* seedConcludedAA(db, {
            owner,
            userId,
            match: { agent: 'reviewer' },
            baselineSet: { candidates: ['reviewer-sol'] },
            aaFloor: 0.35
          })

          const draft = yield* createExperiment(db, owner, {
            name: 'Astra vs Sol tokens',
            match: { agent: 'reviewer' },
            arms: [
              { name: 'sol', set: { candidates: ['reviewer-sol'] } },
              { name: 'astra', set: { candidates: ['reviewer-astra'] } }
            ],
            baseline: 'sol',
            design: 'replay',
            sample: { since: atOffset(-60).toISOString(), limit: 60 },
            unit: 'run',
            measure: { signals: ['tokens.input', 'latency.ms', 'holds.hit'], quality: 'finding_fates' },
            errorRate: 0.1,
            userId,
            now: baseTime
          })

          const started = yield* startExperiment(db, owner, draft.id, {
            userId,
            deferReplayDraw: true,
            now: atOffset(1)
          })

          // Seed 60 settled clusters: astra uses fewer tokens, lower latency, fewer holds, identical findings.
          for (let idx = 0; idx < 60; idx += 1) {
            const when = atOffset(2 + idx)

            const { runId, stepAttemptId } = yield* seedReplayRunAndAttempt(db, {
              workspaceId: owner.workspaceId,
              teamId: owner.teamId,
              completedAt: when
            })

            const refs = [refFinding(`f-${idx}-1`, 'found'), refFinding(`f-${idx}-2`, 'found')]

            yield* seedSideAttemptWithMeasures(db, {
              workspaceId: owner.workspaceId,
              teamId: owner.teamId,
              experimentId: started.id,
              runId,
              arm: 'sol',
              pairElementId: stepAttemptId,
              inputTokens: 5000,
              latencyMs: 3000,
              holdsHit: 2,
              claimedAt: when,
              referenceRunId: runId,
              references: refs
            })
            yield* seedSideAttemptWithMeasures(db, {
              workspaceId: owner.workspaceId,
              teamId: owner.teamId,
              experimentId: started.id,
              runId,
              arm: 'astra',
              pairElementId: stepAttemptId,
              inputTokens: 1500,
              latencyMs: 1200,
              holdsHit: 0,
              claimedAt: when,
              referenceRunId: runId,
              references: refs
            })
          }

          const result = yield* evaluateExperimentAutoStop(db, owner, started.id, { now: atOffset(60) })

          expect(result.concluded).toBe(true)
          expect(result.verdicts.proposalOutcome).toBe('proposed')
          expect(result.verdicts.qualifyingArms).toEqual(['astra'])
          expect(result.proposalId).toBeDefined()

          const openProposals = yield* db
            .select()
            .from(proposals)
            .where(and(eq(proposals.workspaceId, owner.workspaceId), eq(proposals.teamId, owner.teamId)))

          expect(openProposals).toHaveLength(1)
          const proposal = openProposals[0]

          expect(proposal).toBeDefined()
          expect(proposal?.targetType).toBe('model_profile')
          expect(proposal?.targetId).toBe(solProfile.id)
          expect(proposal?.status).toBe('proposed')
          expect(proposal?.proposedByActorType).toBe('agent')
          expect(proposal?.summary).toContain(started.id)
          expect(proposal?.summary).toContain('errorRate=0.1')
          expect(proposal?.summary).toContain('A/A floor=0.3500')
          expect(proposal?.summary).toContain(aaId)
          expect(proposal?.summary).toContain('tokens.input: verdict=better')
          expect(proposal?.summary).toContain('latency.ms: verdict=better')
          expect(proposal?.summary).toContain('holds.hit (quota): verdict=better')
          expect(proposal?.summary).toContain('finding_fates: verdict=not_worse')
          expect(proposal?.summary).toContain('n=60')
          expect(proposal?.summary.toLowerCase()).not.toContain('cost')

          const [rev1] = yield* db
            .select()
            .from(proposalRevisions)
            .where(eq(proposalRevisions.proposalId, proposal?.id ?? ''))

          expect(rev1?.payloadJson.model_profile).toMatchObject({
            owner,
            profileId: solProfile.id,
            name: 'reviewer-sol',
            baseRevision: 1,
            fields: {
              harness: 'pi',
              model: astraProfile.model,
              effort: 'medium'
            },
            experimentId: started.id,
            arm: 'astra',
            qualifies: true,
            source: 'auto'
          })

          // Idempotency: re-invoking auto proposal writer never opens a duplicate Proposal.
          const retry = yield* db.transaction(tx =>
            openExperimentProposalIn(tx, {
              owner,
              experiment: result.experiment,
              armName: 'astra',
              verdicts: result.verdicts,
              source: 'auto',
              actor: { actorType: 'agent', actorId: `experiment:${started.id}` },
              now: atOffset(61)
            })
          )

          expect(retry.alreadyExisted).toBe(true)
          expect(retry.proposalId).toBe(proposal?.id)

          const allAfterRetry = yield* db.select().from(proposals).where(eq(proposals.workspaceId, owner.workspaceId))

          expect(allAfterRetry).toHaveLength(1)

          // Nothing changes on the Model Profile until the Proposal is applied.
          const [unchangedProfile] = yield* db.select().from(modelProfiles).where(eq(modelProfiles.id, solProfile.id))

          expect(unchangedProfile?.revision).toBe(1)
          expect(unchangedProfile?.model).toBe('sol-model')
        })
      )
  )

  it.live(
    'AC2: quality no_difference_shown_yet opens no Proposal, and two qualifying arms open none and say "several arms qualify"',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const { owner, userId } = yield* seedOwner()

          // Part A: quality undecided -> no Proposal opened on sample_exhausted.
          yield* seedConcludedAA(db, {
            owner,
            userId,
            match: { agent: 'reviewer' },
            // SAFETY: inline candidate set fixture matches AgentRuleSet shape persisted in experiments.armsJson.
            baselineSet: { candidates: [{ harness: 'pi', model: 'sol' }] as never },
            aaFloor: 0.05
          })

          const expUndecided = yield* createExperiment(db, owner, {
            name: 'Undecided quality',
            match: { agent: 'reviewer' },
            arms: [
              { name: 'sol', set: { candidates: [{ harness: 'pi', model: 'sol' }] } },
              { name: 'astra', set: { candidates: [{ harness: 'pi', model: 'astra' }] } }
            ],
            baseline: 'sol',
            design: 'replay',
            sample: { since: atOffset(-60).toISOString(), limit: 10 },
            unit: 'run',
            measure: { signals: ['tokens.input'], quality: 'finding_fates' },
            errorRate: 0.05,
            userId,
            now: baseTime
          })

          const startedUndecided = yield* startExperiment(db, owner, expUndecided.id, {
            userId,
            deferReplayDraw: true,
            now: atOffset(1)
          })

          yield* db
            .update(experiments)
            .set({ sampleDrawnAt: atOffset(2) })
            .where(eq(experiments.id, startedUndecided.id))

          // Only 2 clusters with mixed quality contrast -> quality stays no_difference_shown_yet.
          for (let idx = 0; idx < 2; idx += 1) {
            const when = atOffset(3 + idx)

            const { runId, stepAttemptId } = yield* seedReplayRunAndAttempt(db, {
              workspaceId: owner.workspaceId,
              teamId: owner.teamId,
              completedAt: when
            })

            yield* seedSideAttemptWithMeasures(db, {
              workspaceId: owner.workspaceId,
              teamId: owner.teamId,
              experimentId: startedUndecided.id,
              runId,
              arm: 'sol',
              pairElementId: stepAttemptId,
              inputTokens: 5000,
              latencyMs: 2000,
              holdsHit: 0,
              claimedAt: when,
              referenceRunId: runId,
              references: [refFinding('f1', 'found'), refFinding('f2', 'found')]
            })
            yield* seedSideAttemptWithMeasures(db, {
              workspaceId: owner.workspaceId,
              teamId: owner.teamId,
              experimentId: startedUndecided.id,
              runId,
              arm: 'astra',
              pairElementId: stepAttemptId,
              inputTokens: 1000,
              latencyMs: 1000,
              holdsHit: 0,
              claimedAt: when,
              referenceRunId: runId,
              references: [refFinding('f1', 'found'), refFinding('f2', 'missed')]
            })
          }

          const undecidedRes = yield* evaluateExperimentAutoStop(db, owner, startedUndecided.id, { now: atOffset(20) })

          expect(undecidedRes.concluded).toBe(true)
          expect(undecidedRes.reason).toBe('sample_exhausted')
          expect(undecidedRes.verdicts.measures.find(m => m.measure === 'finding_fates')?.verdict).toBe(
            'no_difference_shown_yet'
          )
          expect(undecidedRes.proposalId).toBeUndefined()
          expect(undecidedRes.verdicts.proposalOutcome).toBe('none_qualifies')

          const undecidedProposals = yield* db
            .select()
            .from(proposals)
            .where(eq(proposals.workspaceId, owner.workspaceId))

          expect(undecidedProposals).toHaveLength(0)

          // Part B: two qualifying arms -> no Proposal, and Experiment says "several arms qualify".
          const expMulti = yield* createExperiment(db, owner, {
            name: 'Two winners',
            match: { agent: 'builder' },
            arms: [
              { name: 'sol', set: { candidates: [{ harness: 'pi', model: 'sol' }] } },
              { name: 'astra', set: { candidates: [{ harness: 'pi', model: 'astra' }] } },
              { name: 'nova', set: { candidates: [{ harness: 'pi', model: 'nova' }] } }
            ],
            baseline: 'sol',
            design: 'replay',
            sample: { since: atOffset(-60).toISOString(), limit: 60 },
            unit: 'run',
            measure: { signals: ['tokens.input'] },
            errorRate: 0.1,
            userId,
            now: atOffset(25)
          })

          const startedMulti = yield* startExperiment(db, owner, expMulti.id, {
            userId,
            deferReplayDraw: true,
            now: atOffset(26)
          })

          for (let idx = 0; idx < 30; idx += 1) {
            const when = atOffset(30 + idx)

            const { runId, stepAttemptId } = yield* seedReplayRunAndAttempt(db, {
              workspaceId: owner.workspaceId,
              teamId: owner.teamId,
              completedAt: when
            })

            yield* seedSideAttemptWithMeasures(db, {
              workspaceId: owner.workspaceId,
              teamId: owner.teamId,
              experimentId: startedMulti.id,
              runId,
              arm: 'sol',
              pairElementId: stepAttemptId,
              inputTokens: 5000,
              latencyMs: 2000,
              holdsHit: 0,
              claimedAt: when
            })
            yield* seedSideAttemptWithMeasures(db, {
              workspaceId: owner.workspaceId,
              teamId: owner.teamId,
              experimentId: startedMulti.id,
              runId,
              arm: 'astra',
              pairElementId: stepAttemptId,
              inputTokens: 1500,
              latencyMs: 1000,
              holdsHit: 0,
              claimedAt: when
            })
            yield* seedSideAttemptWithMeasures(db, {
              workspaceId: owner.workspaceId,
              teamId: owner.teamId,
              experimentId: startedMulti.id,
              runId,
              arm: 'nova',
              pairElementId: stepAttemptId,
              inputTokens: 1200,
              latencyMs: 1000,
              holdsHit: 0,
              claimedAt: when
            })
          }

          const multiRes = yield* evaluateExperimentAutoStop(db, owner, startedMulti.id, { now: atOffset(90) })

          expect(multiRes.concluded).toBe(true)
          expect(multiRes.proposalId).toBeUndefined()
          expect(multiRes.verdicts.proposalOutcome).toBe('several_arms_qualify')
          expect(multiRes.verdicts.proposalMessage).toContain('several arms qualify')
          expect(multiRes.verdicts.qualifyingArms).toEqual(['astra', 'nova'])

          const shownMulti = yield* showExperiment(db, owner, startedMulti.id)

          expect(shownMulti.verdicts?.proposalMessage).toContain('several arms qualify')

          const multiProposals = yield* db.select().from(proposals).where(eq(proposals.workspaceId, owner.workspaceId))

          expect(multiProposals).toHaveLength(0)
        })
      )
  )

  it.live(
    'AC3: apply writes new revision, revert restores previous one (profile + existing rule + new rule), and stale base is refused',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const { owner, userId } = yield* seedOwner()

          // 1. Model Profile apply -> revert -> stale check
          const { profile } = yield* createModelProfile(db, owner, {
            name: 'reviewer-main',
            harness: 'pi',
            model: 'sol-v1',
            effort: 'high',
            userId,
            now: baseTime
          })

          const profileDiff = {
            owner,
            profileId: profile.id,
            name: profile.name,
            baseRevision: 1,
            fields: { harness: 'pi' as const, model: 'astra-v2', effort: 'medium' as const }
          }

          const appliedProfile = yield* db.transaction(tx =>
            applyModelProfileProposalIn(tx, profileDiff, userId, atOffset(1))
          )

          expect(appliedProfile).toEqual({ targetId: profile.id, versionBefore: '1', versionAfter: '2' })

          const [profileRev2] = yield* db.select().from(modelProfiles).where(eq(modelProfiles.id, profile.id))

          expect(profileRev2?.revision).toBe(2)
          expect(profileRev2?.model).toBe('astra-v2')
          expect(profileRev2?.effort).toBe('medium')

          const revertedProfile = yield* db.transaction(tx =>
            revertModelProfileProposalIn(tx, profileDiff, appliedProfile.versionAfter, userId, atOffset(2))
          )

          expect(revertedProfile).toEqual({ targetId: profile.id, versionBefore: '2', versionAfter: '3' })

          const [profileRev3] = yield* db.select().from(modelProfiles).where(eq(modelProfiles.id, profile.id))

          expect(profileRev3?.revision).toBe(3)
          expect(profileRev3?.model).toBe('sol-v1')
          expect(profileRev3?.effort).toBe('high')

          const profileRevs = yield* db
            .select()
            .from(modelProfileRevisions)
            .where(eq(modelProfileRevisions.profileId, profile.id))
            .orderBy(asc(modelProfileRevisions.revision))

          expect(profileRevs.map(r => r.action)).toEqual(['created', 'updated', 'restored'])

          // Stale base: profile is now at revision 3, diff pinned revision 1.
          const staleProfileErr = yield* Effect.flip(
            db.transaction(tx => applyModelProfileProposalIn(tx, profileDiff, userId, atOffset(3)))
          )

          expect(staleProfileErr).toBeInstanceOf(ApplicationError)
          expect(staleProfileErr).toMatchObject({ code: 'proposal_target_stale' })

          // 2. Existing Agent Rule apply -> revert -> stale check
          const rule = yield* createAgentRule(db, owner, {
            match: { agent: 'reviewer' },
            set: { candidates: [{ harness: 'pi', model: 'sol-v1' }] },
            userId,
            now: baseTime
          })

          const ruleDiff = {
            owner,
            ruleId: rule.id,
            match: { agent: 'reviewer' },
            baseRevision: 1,
            set: { candidates: [{ harness: 'pi' as const, model: 'astra-v2' }] }
          }

          const appliedRule = yield* db.transaction(tx => applyAgentRuleProposalIn(tx, ruleDiff, userId, atOffset(4)))

          expect(appliedRule).toEqual({ targetId: rule.id, versionBefore: '1', versionAfter: '2' })

          const revertedRule = yield* db.transaction(tx =>
            revertAgentRuleProposalIn(tx, ruleDiff, appliedRule.targetId, appliedRule.versionAfter, userId, atOffset(5))
          )

          expect(revertedRule).toEqual({ targetId: rule.id, versionBefore: '2', versionAfter: '3' })

          const [ruleRev3] = yield* db.select().from(agentRules).where(eq(agentRules.id, rule.id))

          expect(ruleRev3?.setJson.candidates).toEqual([{ harness: 'pi', model: 'sol-v1' }])

          const ruleRevs = yield* db
            .select()
            .from(agentRuleRevisions)
            .where(eq(agentRuleRevisions.ruleId, rule.id))
            .orderBy(asc(agentRuleRevisions.revision))

          expect(ruleRevs.map(r => r.action)).toEqual(['created', 'updated', 'restored'])

          // Stale base on existing rule
          const staleRuleErr = yield* Effect.flip(
            db.transaction(tx => applyAgentRuleProposalIn(tx, ruleDiff, userId, atOffset(6)))
          )

          expect(staleRuleErr).toBeInstanceOf(ApplicationError)
          expect(staleRuleErr).toMatchObject({ code: 'proposal_target_stale' })

          // 3. New Agent Rule (baseRevision 0) apply -> revert soft-deletes -> stale when match exists
          const newRuleDiff = {
            owner,
            match: { agent: 'builder' },
            baseRevision: 0,
            set: { candidates: [{ harness: 'pi' as const, model: 'astra-v2' }] }
          }

          const createdRuleApp = yield* db.transaction(tx =>
            applyAgentRuleProposalIn(tx, newRuleDiff, userId, atOffset(7))
          )

          expect(createdRuleApp.versionBefore).toBe('0')
          expect(createdRuleApp.versionAfter).toBe('1')

          // Re-applying baseRevision: 0 while the rule exists must fail as stale!
          const staleNewErr = yield* Effect.flip(
            db.transaction(tx => applyAgentRuleProposalIn(tx, newRuleDiff, userId, atOffset(8)))
          )

          expect(staleNewErr).toBeInstanceOf(ApplicationError)
          expect(staleNewErr).toMatchObject({ code: 'proposal_target_stale' })

          const deletedNewApp = yield* db.transaction(tx =>
            revertAgentRuleProposalIn(
              tx,
              newRuleDiff,
              createdRuleApp.targetId,
              createdRuleApp.versionAfter,
              userId,
              atOffset(9)
            )
          )

          expect(deletedNewApp.versionAfter).toBe('2')

          const [softDeleted] = yield* db.select().from(agentRules).where(eq(agentRules.id, createdRuleApp.targetId))

          expect(softDeleted?.deletedAt).not.toBeNull()

          // Editing a Model Profile after creating a draft Proposal also triggers stale check
          const draft2 = yield* createExperiment(db, owner, {
            name: 'Manual propose test',
            match: { agent: 'planner' },
            arms: [
              { name: 'sol', set: { candidates: ['reviewer-main'] } },
              { name: 'astra', set: { candidates: [{ harness: 'pi', model: 'astra-v3' }] } }
            ],
            baseline: 'sol',
            design: 'paired',
            unit: 'run',
            measure: { signals: ['tokens.input'] },
            errorRate: 0.05,
            userId,
            now: atOffset(10)
          })

          const manual = yield* proposeExperimentArm(db, owner, draft2.id, {
            arm: 'astra',
            actor: { actorType: 'human', actorId: userId },
            now: atOffset(11)
          })

          expect(manual.qualifies).toBe(false)
          expect(manual.targetType).toBe('model_profile')

          const [manualRev] = yield* db
            .select()
            .from(proposalRevisions)
            .where(eq(proposalRevisions.id, manual.revisionId))

          // Edit the profile so manual proposal's pinned baseRevision (3) is now stale (4).
          yield* updateModelProfile(db, owner, 'reviewer-main', {
            model: 'sol-edited',
            userId,
            now: atOffset(12)
          })

          const manualDiff = manualRev?.payloadJson.model_profile

          expect(manualDiff).toBeDefined()
          expect(manualDiff?.baseRevision).toBe(3)

          if (manualDiff === undefined) return

          const manualStaleErr = yield* Effect.flip(
            db.transaction(tx => applyModelProfileProposalIn(tx, manualDiff, userId, atOffset(13)))
          )

          expect(manualStaleErr).toBeInstanceOf(ApplicationError)
          expect(manualStaleErr).toMatchObject({ code: 'proposal_target_stale' })

          // Also ensure proposal_applications wasn't polluted by failed apply.
          const apps = yield* db
            .select()
            .from(proposalApplications)
            .where(eq(proposalApplications.proposalId, manual.proposalId))

          expect(apps).toHaveLength(0)
        })
      )
  )

  it.live(
    'AC6: end-to-end replay scenario seeds recorded Review attempts with Choice Records, findings, and fates, runs A/A replay then astra-vs-sol replay, reaches verdicts, and opens 1 Proposal',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const { owner, teamKey, userId } = yield* seedOwner()
          const taskId = createId()
          const repoBindingId = createId()
          const kitId = createId()
          const kitVersionId = createId()
          const bundleDigest = digestSha256(`e2e-bundle-${owner.workspaceId}`, 'hex')
          const now = toDate(wallClockMillis() - 2 * 3_600_000)

          const setupArchive: SetupArchive = {
            setup: { skills: [] },
            files: {}
          }

          const setupJson = yield* Schema.encodeEffect(Schema.fromJsonString(SetupArchive))(setupArchive)
          const setupDigest = digestSha256(setupJson, 'hex')

          yield* seedTask(db, {
            id: taskId,
            workspaceId: owner.workspaceId,
            teamId: owner.teamId,
            key: teamKey,
            number: 1
          })
          yield* db.insert(repoBindings).values({
            id: repoBindingId,
            workspaceId: owner.workspaceId,
            teamId: owner.teamId,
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
            { digest: bundleDigest, bundle: Buffer.from('e2e-kit') },
            { digest: setupDigest, bundle: Buffer.from(setupJson, 'utf8') }
          ])
          yield* db.insert(kits).values({
            id: kitId,
            workspaceId: owner.workspaceId,
            teamId: owner.teamId,
            name: '@acme/review-kit',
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
              agents: [{ id: 'reviewer', harness: 'pi', model: 'sol', instructions: 'Review carefully.' }]
            },
            setupDigests: [setupDigest],
            protocolVersion: 1,
            clean: true,
            deployedByActorType: 'human',
            deployedByActorId: userId,
            deployedAt: now,
            status: 'current'
          })

          const contextPackId = createId()

          yield* db.insert(contextPacks).values({
            id: contextPackId,
            workspaceId: owner.workspaceId,
            teamId: owner.teamId,
            taskId,
            mode: 'review',
            contentMarkdown: 'Review context.',
            createdByActorType: 'human',
            createdByActorId: userId,
            createdAt: now
          })

          const { profile: reviewerProfile } = yield* createModelProfile(db, owner, {
            name: 'reviewer-sol',
            harness: 'pi',
            model: 'sol',
            effort: 'high',
            userId,
            now
          })

          const { profile: astraProfile } = yield* createModelProfile(db, owner, {
            name: 'reviewer-astra',
            harness: 'pi',
            model: 'astra',
            effort: 'medium',
            userId,
            now
          })

          // Seed 50 recorded Review Runs/attempts with Choice Records, Outputs, CRs, and Review findings.
          const clusterCount = 50
          const sourceRuns: Array<{ readonly runId: string; readonly stepAttemptId: string }> = []

          for (let idx = 0; idx < clusterCount; idx += 1) {
            const runId = `src-run-${createId()}`
            const workUnitId = `src-wu-${createId()}`
            const stepAttemptId = `src-att-${createId()}`
            const crId = `cr-${createId()}`
            const when = toDate(now.getTime() + idx * 60_000)

            yield* db.insert(changeRequests).values({
              id: crId,
              workspaceId: owner.workspaceId,
              teamId: owner.teamId,
              repoBindingId,
              provider: 'github',
              host: 'github.com',
              owner: 'acme',
              repositoryName: `repo-${repoBindingId}`,
              providerRepositoryId: `repo-id-${repoBindingId}`,
              externalId: `ext-${crId}`,
              title: `CR ${idx + 1}`,
              status: 'open',
              sourceBranch: `feat/${idx}`,
              targetBranch: 'main',
              url: `https://github.com/acme/repo/pull/${idx + 1}`,
              lastObservedAt: when,
              createdByActorType: 'human',
              createdByActorId: userId,
              createdAt: when,
              updatedAt: when
            })

            yield* db.insert(runs).values({
              id: runId,
              workspaceId: owner.workspaceId,
              teamId: owner.teamId,
              taskId,
              repoBindingId,
              kitVersionId,
              kitPinsJson: [{ name: '@acme/review-kit', version: '1.0.0', setupDigest, layer: 'team' as const }],
              loopId: 'review',
              role: 'review',
              headRevision: shaA,
              resourceVersion: 1,
              claimable: false,
              status: 'completed',
              // SAFETY: minimal manual trigger payload for test fixtures.
              triggerJson: {
                event: 'manual.requested',
                source: 'manual',
                receivedAt: when.toISOString(),
                metadata: { requestedByUserId: userId }
              } as never,
              // SAFETY: minimal run state for test fixtures.
              stateJson: { currentStepIndex: 0, completedSteps: [], artifacts: [] } as never,
              completedAt: when,
              createdAt: when,
              updatedAt: when
            })

            yield* db.insert(workUnits).values({
              id: workUnitId,
              workspaceId: owner.workspaceId,
              teamId: owner.teamId,
              runId,
              kind: 'agent_step',
              status: 'completed',
              resourceClass: 'io',
              createdAt: when,
              updatedAt: when
            })

            yield* db.insert(stepAttempts).values({
              id: stepAttemptId,
              workspaceId: owner.workspaceId,
              teamId: owner.teamId,
              taskId,
              runId,
              stepKey: 'review-seat',
              sequence: 1,
              required: true,
              outputRejections: 0,
              attempt: 1,
              checkout: 'read',
              repoBindingId,
              status: 'completed',
              baseRevision: shaA,
              tokensReported: true,
              inputTokens: 4000,
              outputTokens: 300,
              cachedTokens: 0,
              inputManifestJson: { manifestVersion: 1, assembledAt: when.toISOString(), entries: [] },
              executionJson: {
                agent: { id: 'reviewer' },
                metadata: { role: 'review', seat: 'security', round: 1 }
              },
              launchJson: {
                role: 'review',
                agentId: 'reviewer',
                harness: 'pi',
                model: 'sol',
                effort: 'high',
                choices: [{ harness: 'pi', model: 'sol', effort: 'high' }],
                prompt: `Review CR ${idx + 1}`,
                instructions: 'Review carefully.',
                contextPackId,
                outputSchema: {
                  type: 'object',
                  properties: {
                    findings: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          file: { type: 'string' },
                          line: { type: 'integer' },
                          severity: { type: 'string' },
                          blocking: { type: 'boolean' },
                          detail: { type: 'string' }
                        },
                        required: ['file', 'line', 'severity', 'blocking', 'detail']
                      }
                    }
                  },
                  required: ['findings']
                }
              },
              choiceRecordJson: makeChoiceRecord(when, 0),
              submittedOutputJson: {
                findings: [{ file: 'src/app.ts', line: 10, severity: 'medium', blocking: false, detail: 'Check null' }]
              },
              completedAt: when,
              createdAt: when,
              updatedAt: when
            })

            yield* db.insert(reviewFindings).values({
              reviewLineage: runId,
              findingId: `f-${idx}-1`,
              workspaceId: owner.workspaceId,
              reviewRunId: runId,
              taskId,
              raisedBy: [stepAttemptId],
              seats: ['security'],
              severity: 'blocker',
              blocking: true,
              fate: 'fixed',
              fateHistoryJson: [{ fate: 'fixed', at: when.toISOString(), source: runId }],
              createdAt: when,
              updatedAt: when
            })

            sourceRuns.push({ runId, stepAttemptId })
          }

          const sample = {
            since: toDate(now.getTime() - 60_000).toISOString(),
            until: toDate(now.getTime() + 60 * 60_000).toISOString(),
            limit: clusterCount
          }

          // Phase 1: A/A replay -> draw sample, complete stub side attempts with identical findings, conclude -> persists aaFloor, 0 Proposals.
          const aaDraft = yield* createExperiment(db, owner, {
            name: 'Review A/A replay',
            match: { agent: 'reviewer' },
            arms: [
              { name: 'sol-a', set: { candidates: ['reviewer-sol'] } },
              { name: 'sol-b', set: { candidates: ['reviewer-sol'] } }
            ],
            baseline: 'sol-a',
            design: 'replay',
            sample,
            unit: 'run',
            measure: { signals: ['tokens.input'], quality: 'finding_fates' },
            errorRate: 0.1,
            userId,
            now: atOffset(10)
          })

          const aaStarted = yield* startExperiment(db, owner, aaDraft.id, {
            userId,
            deferReplayDraw: true,
            now: atOffset(11)
          })

          const aaDraw = yield* drawReplaySample(db, owner, aaStarted.id, {
            isCommitReachable: () => Effect.succeed(true),
            now: atOffset(12)
          })

          expect(aaDraw.qualifiedCount).toBe(clusterCount)

          const aaSides = yield* db
            .select()
            .from(experimentSideAttempts)
            .where(
              and(eq(experimentSideAttempts.experimentId, aaStarted.id), eq(experimentSideAttempts.overhead, false))
            )

          expect(aaSides).toHaveLength(clusterCount * 2)

          for (const side of aaSides) {
            const doneAt = atOffset(15)

            yield* db
              .update(stepAttempts)
              .set({
                status: 'completed',
                tokensReported: true,
                inputTokens: 4000,
                outputTokens: 300,
                cachedTokens: 0,
                choiceRecordJson: makeChoiceRecord(atOffset(14), 0),
                completedAt: doneAt,
                updatedAt: doneAt
              })
              .where(eq(stepAttempts.id, side.stepAttemptId))

            yield* db
              .update(experimentSideAttempts)
              .set({
                status: 'completed',
                tokensReported: true,
                inputTokens: 4000,
                outputTokens: 300,
                cachedTokens: 0,
                completedAt: doneAt,
                updatedAt: doneAt
              })
              .where(eq(experimentSideAttempts.id, side.id))

            const refFindings =
              side.arm === 'sol-b' && aaSides.indexOf(side) % 2 === 1
                ? [refFinding('f-1', 'found'), refFinding('f-2', 'missed')]
                : [refFinding('f-1', 'found'), refFinding('f-2', 'found')]

            yield* db.insert(experimentFindingPairings).values({
              id: `fp-${createId()}`,
              experimentId: aaStarted.id,
              workspaceId: owner.workspaceId,
              teamId: owner.teamId,
              sideAttemptId: side.id,
              referenceRunId: side.runId,
              rootRunId: side.runId,
              pairElementId: side.pairElementId,
              arm: side.arm,
              referenceCount: refFindings.length,
              foundCount: refFindings.filter(ref => ref.status === 'found').length,
              unmatchedCount: 0,
              referencesJson: refFindings,
              unmatchedJson: [],
              pairedAt: doneAt,
              updatedAt: doneAt
            })
          }

          const aaConcluded = yield* evaluateExperimentAutoStop(db, owner, aaStarted.id, { now: atOffset(20) })

          expect(aaConcluded.concluded).toBe(true)
          expect(aaConcluded.experiment.aaFloor).toBeDefined()
          expect(aaConcluded.experiment.aaFloor ?? 1).toBeLessThan(1)
          expect(aaConcluded.proposalId).toBeUndefined()
          expect(aaConcluded.verdicts.proposalOutcome).toBe('aa_experiment')

          // Phase 2: astra-vs-sol replay -> stub Outputs differ by construction (fewer tokens on astra, same findings).
          const abDraft = yield* createExperiment(db, owner, {
            name: 'Review astra vs sol replay',
            match: { agent: 'reviewer' },
            arms: [
              { name: 'sol', set: { candidates: ['reviewer-sol'] } },
              { name: 'astra', set: { candidates: ['reviewer-astra'] } }
            ],
            baseline: 'sol',
            design: 'replay',
            sample,
            unit: 'run',
            measure: { signals: ['tokens.input'], quality: 'finding_fates' },
            errorRate: 0.1,
            userId,
            now: atOffset(25)
          })

          const abStarted = yield* startExperiment(db, owner, abDraft.id, {
            userId,
            deferReplayDraw: true,
            now: atOffset(26)
          })

          expect(abStarted.aaExperimentId).toBe(aaStarted.id)
          expect(abStarted.aaFloor).toBe(aaConcluded.experiment.aaFloor)

          const abDraw = yield* drawReplaySample(db, owner, abStarted.id, {
            isCommitReachable: () => Effect.succeed(true),
            now: atOffset(27)
          })

          expect(abDraw.qualifiedCount).toBe(clusterCount)

          const abSides = yield* db
            .select()
            .from(experimentSideAttempts)
            .where(
              and(eq(experimentSideAttempts.experimentId, abStarted.id), eq(experimentSideAttempts.overhead, false))
            )

          expect(abSides).toHaveLength(clusterCount * 2)

          for (const side of abSides) {
            const isAstra = side.arm === 'astra'
            const doneAt = atOffset(30)

            yield* db
              .update(stepAttempts)
              .set({
                status: 'completed',
                tokensReported: true,
                inputTokens: isAstra ? 1200 : 4000,
                outputTokens: isAstra ? 150 : 300,
                cachedTokens: 0,
                choiceRecordJson: makeChoiceRecord(atOffset(29), 0),
                submittedOutputJson: {
                  findings: [{ file: 'src/app.ts', line: 10, severity: 'major', blocking: false, detail: 'Check null' }]
                },
                completedAt: doneAt,
                updatedAt: doneAt
              })
              .where(eq(stepAttempts.id, side.stepAttemptId))

            yield* db
              .update(experimentSideAttempts)
              .set({
                status: 'completed',
                tokensReported: true,
                inputTokens: isAstra ? 1200 : 4000,
                outputTokens: isAstra ? 150 : 300,
                cachedTokens: 0,
                completedAt: doneAt,
                updatedAt: doneAt
              })
              .where(eq(experimentSideAttempts.id, side.id))

            yield* db.insert(experimentFindingPairings).values({
              id: `fp-${createId()}`,
              experimentId: abStarted.id,
              workspaceId: owner.workspaceId,
              teamId: owner.teamId,
              sideAttemptId: side.id,
              referenceRunId: side.runId,
              rootRunId: side.runId,
              pairElementId: side.pairElementId,
              arm: side.arm,
              referenceCount: 1,
              foundCount: 1,
              unmatchedCount: 0,
              referencesJson: [refFinding('f-1', 'found')],
              unmatchedJson: [],
              pairedAt: doneAt,
              updatedAt: doneAt
            })
          }

          const abConcluded = yield* evaluateExperimentAutoStop(db, owner, abStarted.id, { now: atOffset(40) })

          expect(abConcluded.concluded).toBe(true)
          expect(abConcluded.verdicts.proposalOutcome).toBe('proposed')
          expect(abConcluded.verdicts.qualifyingArms).toEqual(['astra'])
          expect(abConcluded.verdicts.measures.find(m => m.measure === 'tokens.input')?.verdict).toBe('better')
          expect(abConcluded.verdicts.measures.find(m => m.measure === 'finding_fates')?.verdict).toBe('not_worse')
          expect(abConcluded.proposalId).toBeDefined()

          const allProposals = yield* db
            .select()
            .from(proposals)
            .where(and(eq(proposals.workspaceId, owner.workspaceId), isNull(proposals.taskId)))

          expect(allProposals).toHaveLength(1)
          const proposal = allProposals[0]

          expect(proposal).toBeDefined()

          if (proposal === undefined) return

          expect(proposal.targetType).toBe('model_profile')
          expect(proposal.targetId).toBe(reviewerProfile.id)
          expect(proposal.summary).toContain(abStarted.id)
          expect(proposal.summary).toContain('tokens.input: verdict=better')
          expect(proposal.summary).toContain('finding_fates: verdict=not_worse')
          expect(proposal.summary).toContain(`n=${clusterCount}`)
          expect(proposal.summary).toContain('errorRate=0.1')
          expect(proposal.summary).toContain(aaStarted.id)
          expect(proposal.summary.toLowerCase()).not.toContain('cost')

          // Profile stays untouched until a person approves and applies.
          const [stillSol] = yield* db.select().from(modelProfiles).where(eq(modelProfiles.id, reviewerProfile.id))

          expect(stillSol?.revision).toBe(1)
          expect(stillSol?.model).toBe('sol')

          const [rev] = yield* db.select().from(proposalRevisions).where(eq(proposalRevisions.proposalId, proposal.id))

          expect(rev?.payloadJson.model_profile?.fields.model).toBe(astraProfile.model)
          expect(sourceRuns).toHaveLength(clusterCount)
        })
      )
  )
})
