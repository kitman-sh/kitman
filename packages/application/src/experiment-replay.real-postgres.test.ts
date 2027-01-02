import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId, type ChoiceRecord } from '@kitman/core'
import { SetupArchive } from '@kitman/core/kit-setup'
import { digestSha256 } from '@kitman/core/crypto'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  changeRequests,
  contextPacks,
  experimentFindingPairings,
  experimentReplaySkips,
  experimentSideAttempts,
  experiments,
  kitBundles,
  kits,
  kitVersions,
  members,
  missions,
  organizations,
  repoBindings,
  reviewFindings,
  runs,
  stepAttempts,
  teamMembers,
  teams,
  users,
  visions
} from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { TeamReader } from '@kitman/db/team-reader'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { and, eq, like, not, or, isNull } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Schema from 'effect/Schema'
import { KitmanDb, KitmanDbLive } from './db'
import { createExperiment, showExperiment, startExperiment } from './experiment'
import { drawReplaySample, isFullCommitSha, resolveReplayPinnedCommitSha } from './experiment-replay'
import { experimentSideGrantFor, experimentStepPrefix, settleExperimentSideAttemptIn } from './experiment-side-attempts'

const client = scratchDatabase('exp-replay')

const shaA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

const shaB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

const shaC = 'cccccccccccccccccccccccccccccccccccccccc'

const sampleOutputSchema = {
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
} as const

const reviewerChoiceRecord = (agentId = 'reviewer'): ChoiceRecord => ({
  version: 1,
  agent: {
    id: agentId,
    kit: '@acme/kit',
    kitVersion: '1.0.0',
    extendsChain: [agentId]
  },
  candidates: [
    {
      harness: 'pi',
      model: 'claude-sonnet-4-5',
      effort: 'high',
      source: {
        kind: 'kit_agent',
        kit: '@acme/kit',
        agent: agentId,
        fields: { harness: agentId, model: agentId, effort: agentId }
      }
    }
  ]
})

describe('replay experiments (KIT-839)', () => {
  const database = KitmanDbLive.pipe(Layer.provideMerge(client))
  const runtime = ManagedRuntime.make(database)

  afterAll(() => runtime.dispose())

  const run = <A, E>(
    effect: Effect.Effect<A, E, KitmanDb>,
    reader?: { readonly person: string | undefined; readonly runner?: string }
  ) =>
    Effect.promise(() =>
      runtime.runPromise(reader === undefined ? effect : effect.pipe(Effect.provideService(TeamReader, reader)))
    )

  const hoursAgo = (hours: number) => toDate(wallClockMillis() - hours * 3_600_000)

  const seedFixture = (options?: { readonly privateTeam?: boolean }) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const workspaceId = createId()
      const userId = createId()
      const outsiderUserId = createId()
      const teamId = createId()
      const teamKey = `R${teamId.slice(-4).toUpperCase()}`
      const taskId = createId()
      const repoBindingId = createId()
      const kitId = createId()
      const kitVersionId = createId()
      const bundleDigest = digestSha256(`bundle-${workspaceId}`, 'hex')
      const now = hoursAgo(2)

      const setupArchive: SetupArchive = {
        setup: {
          skills: [
            { name: 'review-kit', policy: 'required', source: { kind: 'local_path', path: 'skills/review-kit' } }
          ]
        },
        files: {
          'skills/review-kit/SKILL.md': { utf8: `# Review Kit\n\nFollow the checklist.\n<!-- ${workspaceId} -->` }
        }
      }

      const setupJson = yield* Schema.encodeEffect(Schema.fromJsonString(SetupArchive))(setupArchive)
      const setupDigest = digestSha256(setupJson, 'hex')

      yield* db.insert(users).values([
        { id: userId, name: 'Owner', email: `${userId}@example.test`, createdAt: now, updatedAt: now },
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
        { id: createId(), organizationId: workspaceId, userId, role: 'owner', createdAt: now },
        { id: createId(), organizationId: workspaceId, userId: outsiderUserId, role: 'member', createdAt: now }
      ])

      yield* seedTeam(db, { workspaceId, teamId, key: teamKey })

      if (options?.privateTeam === true)
        yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, teamId))

      yield* db.insert(teamMembers).values({
        id: createId(),
        teamId,
        userId,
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
          agents: [
            {
              id: 'reviewer',
              harness: 'pi',
              model: 'claude-sonnet-4-5',
              instructions: '## Rules\n\nCheck edge cases carefully.'
            }
          ]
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
        workspaceId,
        teamId,
        taskId,
        mode: 'review',
        contentMarkdown: 'Task context: review login session handling.',
        createdByActorType: 'human',
        createdByActorId: userId,
        createdAt: now
      })

      return {
        workspaceId,
        teamId,
        teamKey,
        taskId,
        userId,
        outsiderUserId,
        repoBindingId,
        kitVersionId,
        setupDigest,
        contextPackId,
        now
      }
    })

  const seedRunAndAttempt = (
    fixture: {
      readonly workspaceId: string
      readonly teamId: string
      readonly taskId: string
      readonly userId: string
      readonly repoBindingId: string
      readonly kitVersionId: string
      readonly setupDigest: string
      readonly contextPackId: string
    },
    input: {
      readonly role?: 'review' | 'release' | null
      readonly loopId?: string
      readonly agentId?: string
      readonly stepRole?: string
      readonly seat?: string
      readonly round?: number
      readonly checkout?: 'none' | 'read' | 'write'
      readonly baseRevision?: string | null
      readonly headRevision?: string | null
      readonly branch?: string | null
      readonly repoBindingId?: string | null
      readonly kitVersionId?: string | null
      readonly kitPins?:
        | readonly {
            readonly name: string
            readonly version: string
            readonly setupDigest: string
            readonly layer: 'team' | 'workspace'
          }[]
        | null
      readonly choiceRecord?: ChoiceRecord | null
      readonly submittedOutput?: JsonValue | null
      readonly runOutput?: JsonValue | null
      readonly launch?: JsonObject | null
      readonly prompt?: string
      readonly instructions?: string | undefined
      readonly skills?: readonly string[]
      readonly skill?: string
      readonly contextPackId?: string | undefined
      readonly createdAt?: Date
    }
  ) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const runId = createId()
      const attemptId = createId()
      const createdAt = input.createdAt ?? hoursAgo(1)
      const agentId = input.agentId ?? 'reviewer'
      const stepRole = input.stepRole ?? 'review'

      yield* db.insert(runs).values({
        id: runId,
        workspaceId: fixture.workspaceId,
        teamId: fixture.teamId,
        taskId: fixture.taskId,
        loopId: input.loopId ?? 'review-loop',
        role: input.role === undefined ? 'review' : input.role,
        resourceVersion: 1,
        claimable: false,
        status: 'completed',
        // SAFETY: minimal manual trigger payload satisfying the jsonb column shape for test fixtures.
        triggerJson: {
          event: 'manual.requested',
          source: 'manual',
          receivedAt: createdAt.toISOString(),
          metadata: { requestedByUserId: fixture.userId }
        } as never,
        // SAFETY: minimal RunState payload for test fixtures.
        stateJson: { currentStepIndex: 0, completedSteps: [], artifacts: [] } as never,
        kitVersionId: input.kitVersionId === undefined ? fixture.kitVersionId : input.kitVersionId,
        kitPinsJson:
          input.kitPins === undefined
            ? [{ name: '@acme/kit', version: '1.0.0', setupDigest: fixture.setupDigest, layer: 'team' as const }]
            : input.kitPins,
        outputJson: input.runOutput === undefined ? { verdict: 'original' } : input.runOutput,
        repoBindingId: input.repoBindingId === undefined ? fixture.repoBindingId : input.repoBindingId,
        branch: input.branch === undefined ? null : input.branch,
        headRevision: input.headRevision === undefined ? null : input.headRevision,
        createdAt,
        updatedAt: createdAt
      })

      const defaultLaunch = {
        role: stepRole,
        agentId,
        harness: 'pi',
        model: 'claude-sonnet-4-5',
        effort: 'high',
        choices: [{ harness: 'pi', model: 'claude-sonnet-4-5', effort: 'high' }],
        ...(input.skills === undefined ? undefined : { skills: input.skills }),
        ...(input.skill === undefined ? undefined : { skill: input.skill }),
        ...(input.instructions === undefined ? undefined : { instructions: input.instructions }),
        prompt: input.prompt ?? 'Review the diff carefully.',
        ...(input.contextPackId === undefined
          ? { contextPackId: fixture.contextPackId }
          : input.contextPackId === ''
            ? {}
            : { contextPackId: input.contextPackId }),
        outputSchema: sampleOutputSchema
      }

      yield* db.insert(stepAttempts).values({
        id: attemptId,
        workspaceId: fixture.workspaceId,
        teamId: fixture.teamId,
        taskId: fixture.taskId,
        runId,
        stepKey: `step-${attemptId}`,
        sequence: 1,
        required: true,
        outputRejections: 0,
        attempt: 1,
        checkout: input.checkout ?? 'read',
        repoBindingId: input.repoBindingId === undefined ? fixture.repoBindingId : input.repoBindingId,
        branch: input.branch === undefined ? null : input.branch,
        baseRevision: input.baseRevision === undefined ? shaA : input.baseRevision,
        // SAFETY: test fixture passes either defaultLaunch or an explicit override/null to test no_launch.
        launchJson: (input.launch === undefined ? defaultLaunch : input.launch) as never,
        choiceRecordJson: input.choiceRecord === undefined ? reviewerChoiceRecord(agentId) : input.choiceRecord,
        submittedOutputJson:
          input.submittedOutput === undefined
            ? {
                findings: [{ file: 'src/auth.ts', line: 12, severity: 'high', blocking: true, detail: 'Missing check' }]
              }
            : input.submittedOutput,
        status: 'completed',
        inputManifestJson: { manifestVersion: 1, assembledAt: createdAt.toISOString(), entries: [] },
        executionJson: {
          agent: { id: agentId },
          metadata: {
            role: stepRole,
            ...(input.seat === undefined ? undefined : { seat: input.seat }),
            ...(input.round === undefined ? undefined : { round: input.round })
          }
        },
        createdAt,
        updatedAt: createdAt,
        completedAt: createdAt
      })

      return { runId, attemptId }
    })

  it.live('helper resolveReplayPinnedCommitSha accepts only 40-hex SHAs', () =>
    Effect.sync(() => {
      expect(isFullCommitSha(shaA)).toBe(true)
      expect(isFullCommitSha('origin/main')).toBe(false)
      expect(isFullCommitSha('abc1234')).toBe(false)
      expect(resolveReplayPinnedCommitSha({ baseRevision: shaA.toUpperCase() }, { headRevision: shaB })).toBe(shaA)
      expect(resolveReplayPinnedCommitSha({ baseRevision: 'origin/main' }, { headRevision: shaB })).toBe(shaB)
      expect(resolveReplayPinnedCommitSha({ baseRevision: 'origin/main' }, { headRevision: null })).toBeUndefined()
    })
  )

  it.live(
    'AC1: replays qualifying reviewer attempts with one side attempt per arm, rebuilt brief, pinned SHA, seat pairing, progress, and zero Run mutations',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const fx = yield* seedFixture()
          const owner = { workspaceId: fx.workspaceId, teamId: fx.teamId }

          const first = yield* seedRunAndAttempt(fx, {
            baseRevision: shaA,
            seat: 'security',
            round: 1,
            skills: ['review-kit'],
            skill: 'review-kit',
            runOutput: { verdict: 'original-run-1', findings: [{ id: 'f1', file: 'src/auth.ts', line: 12 }] }
          })

          // Moving ref on attempt falls back to Run's recorded 40-hex headRevision.
          const second = yield* seedRunAndAttempt(fx, {
            baseRevision: 'origin/feature-branch',
            headRevision: shaB,
            seat: 'correctness',
            round: 1,
            runOutput: { verdict: 'original-run-2' }
          })

          yield* db.insert(reviewFindings).values({
            reviewLineage: first.runId,
            findingId: 'f1',
            workspaceId: fx.workspaceId,
            reviewRunId: first.runId,
            taskId: fx.taskId,
            raisedBy: [first.attemptId],
            seats: ['security'],
            severity: 'blocker',
            blocking: true,
            fate: 'fixed',
            fateHistoryJson: [{ fate: 'fixed', at: fx.now.toISOString(), source: first.runId }],
            createdAt: fx.now,
            updatedAt: fx.now
          })

          const sample = { since: hoursAgo(4).toISOString(), until: hoursAgo(0).toISOString(), limit: 10 }

          // A/A replay: two identical arms produce identical rebuilt briefs (aside from stepAttemptId).
          const created = yield* createExperiment(db, owner, {
            name: 'Reviewer A/A Replay',
            match: { agent: 'reviewer', role: 'review' },
            arms: [
              { name: 'baseline', set: {} },
              { name: 'copy', set: {} }
            ],
            baseline: 'baseline',
            design: 'replay',
            sample,
            unit: 'step',
            measure: { signals: ['tokens.input'], quality: 'finding_fates' },
            userId: fx.userId
          })

          const started = yield* startExperiment(db, owner, created.id, { userId: fx.userId, deferReplayDraw: true })
          const result = yield* drawReplaySample(db, owner, started.id)

          expect(result.qualifiedCount).toBe(2)
          expect(result.createdSideAttemptIds).toHaveLength(4)
          expect(result.skips).toEqual([])

          // Original Runs gained no Output change and no non-side StepAttempt.
          for (const [runId, expectedOutput] of [
            [first.runId, { verdict: 'original-run-1', findings: [{ id: 'f1', file: 'src/auth.ts', line: 12 }] }],
            [second.runId, { verdict: 'original-run-2' }]
          ] as const) {
            const [runRow] = yield* db.select().from(runs).where(eq(runs.id, runId)).limit(1)

            expect(runRow?.outputJson).toEqual(expectedOutput)

            const nonSideSteps = yield* db
              .select({ id: stepAttempts.id })
              .from(stepAttempts)
              .where(
                and(
                  eq(stepAttempts.runId, runId),
                  or(
                    isNull(stepAttempts.deferredName),
                    not(like(stepAttempts.deferredName, `${experimentStepPrefix}%`))
                  )
                )
              )

            expect(nonSideSteps).toHaveLength(1)
          }

          // Side attempts carry pinned SHAs, rebuilt briefs, and identical A/A briefs.
          const sides = yield* db
            .select({ side: experimentSideAttempts, attempt: stepAttempts })
            .from(experimentSideAttempts)
            .innerJoin(stepAttempts, eq(stepAttempts.id, experimentSideAttempts.stepAttemptId))
            .where(eq(experimentSideAttempts.experimentId, started.id))

          expect(sides).toHaveLength(4)

          const firstBaseline = sides.find(
            row => row.side.pairElementId === first.attemptId && row.side.arm === 'baseline'
          )

          const firstCopy = sides.find(row => row.side.pairElementId === first.attemptId && row.side.arm === 'copy')

          const secondBaseline = sides.find(
            row => row.side.pairElementId === second.attemptId && row.side.arm === 'baseline'
          )

          if (firstBaseline?.attempt.briefJson === null || firstBaseline?.attempt.briefJson === undefined)
            return expect.unreachable('Expected rebuilt briefJson on firstBaseline')

          if (firstCopy?.attempt.briefJson === null || firstCopy?.attempt.briefJson === undefined)
            return expect.unreachable('Expected rebuilt briefJson on firstCopy')

          expect(firstBaseline.side.pinnedCommitSha).toBe(shaA)
          expect(firstBaseline.attempt.baseRevision).toBe(shaA)
          expect(firstBaseline.attempt.briefJson.stepAttemptId).toBe(firstBaseline.side.stepAttemptId)
          expect(secondBaseline?.side.pinnedCommitSha).toBe(shaB)
          expect(secondBaseline?.attempt.baseRevision).toBe(shaB)

          expect(firstBaseline.attempt.briefJson.contextPack?.contextPackId).toBe(fx.contextPackId)
          expect(firstBaseline.attempt.briefJson.kits).toEqual([
            { name: '@acme/kit', version: '1.0.0', setupDigest: fx.setupDigest }
          ])
          expect(firstBaseline.attempt.briefJson.prompt).toContain('Follow the checklist.')
          expect(firstBaseline.attempt.briefJson.prompt).toContain('Task context: review login session handling.')

          const { stepAttemptId: _bId, ...baselineBriefRest } = firstBaseline.attempt.briefJson
          const { stepAttemptId: _cId, ...copyBriefRest } = firstCopy.attempt.briefJson

          expect(baselineBriefRest).toEqual(copyBriefRest)

          // Complete one baseline side attempt and verify Review seat pairing & progress reporting.
          yield* db.transaction(tx =>
            settleExperimentSideAttemptIn(
              tx,
              firstBaseline.attempt,
              {
                status: 'completed',
                output: {
                  findings: [
                    { file: 'src/auth.ts', line: 12, severity: 'high', blocking: true, detail: 'Missing check' }
                  ]
                }
              },
              fx.now
            )
          )

          const pairings = yield* db
            .select()
            .from(experimentFindingPairings)
            .where(eq(experimentFindingPairings.experimentId, started.id))

          expect(pairings).toHaveLength(1)
          expect(pairings[0]?.referenceRunId).toBe(first.runId)
          expect(pairings[0]?.seat).toBe('security')
          expect(pairings[0]?.foundCount).toBe(1)

          const shown = yield* showExperiment(db, owner, started.id)

          expect(shown.sample).toEqual(sample)
          expect(shown.replay).toEqual({
            arms: [
              { arm: 'baseline', done: 1, total: 2 },
              { arm: 'copy', done: 0, total: 2 }
            ],
            skips: []
          })
        })
      )
  )

  it.live(
    'AC2: an arm patching an instruction section gets it in its rebuilt brief while baseline matches the original launch',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const fx = yield* seedFixture()
          const owner = { workspaceId: fx.workspaceId, teamId: fx.teamId }

          const originalInstructions = '## Rules\n\nCheck edge cases carefully.'
          const originalPrompt = `${originalInstructions}\n\nReview the login diff.`

          const seeded = yield* seedRunAndAttempt(fx, {
            baseRevision: shaA,
            instructions: originalInstructions,
            prompt: originalPrompt
          })

          const created = yield* createExperiment(db, owner, {
            name: 'Instruction Patch Replay',
            match: { agent: 'reviewer', role: 'review' },
            arms: [
              { name: 'baseline', set: {} },
              {
                name: 'stricter',
                set: {
                  instructions: [{ section: '## Rules', mode: 'replace', text: 'Reject any unguarded auth bypass.' }]
                }
              }
            ],
            baseline: 'baseline',
            design: 'replay',
            sample: { since: hoursAgo(4).toISOString(), limit: 5 },
            unit: 'step',
            measure: { signals: ['tokens.input'] },
            userId: fx.userId
          })

          const started = yield* startExperiment(db, owner, created.id, { userId: fx.userId, deferReplayDraw: true })

          yield* drawReplaySample(db, owner, started.id)

          const sides = yield* db
            .select({ side: experimentSideAttempts, attempt: stepAttempts })
            .from(experimentSideAttempts)
            .innerJoin(stepAttempts, eq(stepAttempts.id, experimentSideAttempts.stepAttemptId))
            .where(
              and(
                eq(experimentSideAttempts.experimentId, started.id),
                eq(experimentSideAttempts.pairElementId, seeded.attemptId)
              )
            )

          const baseline = sides.find(row => row.side.arm === 'baseline')
          const stricter = sides.find(row => row.side.arm === 'stricter')

          expect(baseline?.attempt.launchJson?.prompt).toBe(originalPrompt)
          expect(baseline?.attempt.briefJson?.prompt).toContain(originalPrompt)
          expect(baseline?.attempt.briefJson?.prompt).not.toContain('Reject any unguarded auth bypass.')

          expect(stricter?.attempt.launchJson?.prompt).toContain('Reject any unguarded auth bypass.')
          expect(stricter?.attempt.launchJson?.prompt).not.toContain('Check edge cases carefully.')
          expect(stricter?.attempt.briefJson?.prompt).toContain('Reject any unguarded auth bypass.')
          expect(stricter?.attempt.briefJson?.prompt).not.toContain('Check edge cases carefully.')
          expect(stricter?.attempt.briefJson?.prompt).toContain('Review the login diff.')
        })
      )
  )

  it.live(
    'AC3: skips and counts moving ref, missing launch, unreadable Run, and other disqualifiers including enqueue re-check',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const fx = yield* seedFixture()
          const wsOwner = { workspaceId: fx.workspaceId }

          // 1. Moving ref with no headRevision -> no_pinned_head
          yield* seedRunAndAttempt(fx, { baseRevision: 'origin/main', headRevision: null })
          // 2. Missing launchJson -> no_launch
          yield* seedRunAndAttempt(fx, { baseRevision: shaA, launch: null })
          // 3. Missing contextPackId in launch -> no_launch
          yield* seedRunAndAttempt(fx, { baseRevision: shaA, contextPackId: '' })
          // 4. Missing Choice Record -> no_record
          yield* seedRunAndAttempt(fx, { baseRevision: shaA, choiceRecord: null })
          // 5. Missing Output -> no_output
          yield* seedRunAndAttempt(fx, { baseRevision: shaA, submittedOutput: null })
          // 6. Kit version gone -> kit_version_gone
          yield* seedRunAndAttempt(fx, { baseRevision: shaA, kitVersionId: createId() })
          // 7. RepoBinding gone -> repo_gone
          yield* seedRunAndAttempt(fx, { baseRevision: shaA, repoBindingId: createId() })
          // 8. Commit unreachable on forge -> commit_gone
          yield* seedRunAndAttempt(fx, { baseRevision: shaC })
          // 9. Private Team Run unreadable by Workspace Owner -> not_readable
          const privateFx = yield* seedFixture({ privateTeam: true })
          const privateRunId = createId()
          const privateAttemptId = createId()
          const privateTeamId = createId()

          yield* seedTeam(db, {
            workspaceId: fx.workspaceId,
            teamId: privateTeamId,
            key: `P${privateTeamId.slice(-4).toUpperCase()}`
          })
          yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
          yield* db.insert(runs).values({
            id: privateRunId,
            workspaceId: fx.workspaceId,
            teamId: privateTeamId,
            taskId: fx.taskId,
            loopId: 'review-loop',
            role: 'review',
            resourceVersion: 1,
            claimable: false,
            status: 'completed',
            // SAFETY: minimal manual trigger payload satisfying the jsonb column shape for test fixtures.
            triggerJson: {
              event: 'manual.requested',
              source: 'manual',
              receivedAt: hoursAgo(1).toISOString(),
              metadata: { requestedByUserId: privateFx.userId }
            } as never,
            // SAFETY: minimal RunState payload for test fixtures.
            stateJson: { currentStepIndex: 0, completedSteps: [], artifacts: [] } as never,
            kitVersionId: fx.kitVersionId,
            kitPinsJson: [{ name: '@acme/kit', version: '1.0.0', setupDigest: fx.setupDigest, layer: 'team' }],
            repoBindingId: fx.repoBindingId,
            createdAt: hoursAgo(1),
            updatedAt: hoursAgo(1)
          })
          yield* db.insert(stepAttempts).values({
            id: privateAttemptId,
            workspaceId: fx.workspaceId,
            teamId: privateTeamId,
            taskId: fx.taskId,
            runId: privateRunId,
            stepKey: `step-${privateAttemptId}`,
            sequence: 1,
            required: true,
            attempt: 1,
            checkout: 'read',
            repoBindingId: fx.repoBindingId,
            baseRevision: shaA,
            launchJson: {
              role: 'review',
              agentId: 'reviewer',
              harness: 'pi',
              model: 'claude-sonnet-4-5',
              prompt: 'Private review.',
              contextPackId: fx.contextPackId,
              outputSchema: sampleOutputSchema
            },
            choiceRecordJson: reviewerChoiceRecord(),
            submittedOutputJson: { findings: [] },
            status: 'completed',
            inputManifestJson: { manifestVersion: 1, assembledAt: hoursAgo(1).toISOString(), entries: [] },
            executionJson: { agent: { id: 'reviewer' }, metadata: { role: 'review' } },
            createdAt: hoursAgo(1),
            updatedAt: hoursAgo(1),
            completedAt: hoursAgo(1)
          })

          // 10. One qualifying attempt where commit becomes unreachable on second arm's enqueue re-check
          const flaky = yield* seedRunAndAttempt(fx, { baseRevision: shaB })
          let shaBChecks = 0

          const created = yield* createExperiment(db, wsOwner, {
            name: 'Skip Counting Replay',
            match: { agent: 'reviewer', role: 'review' },
            arms: [
              { name: 'baseline', set: {} },
              { name: 'challenger', set: { effort: 'xhigh' } }
            ],
            baseline: 'baseline',
            design: 'replay',
            sample: { since: hoursAgo(4).toISOString(), limit: 10 },
            unit: 'step',
            measure: { signals: ['tokens.input'] },
            userId: fx.userId
          })

          const started = yield* startExperiment(db, wsOwner, created.id, { userId: fx.userId, deferReplayDraw: true })

          const result = yield* drawReplaySample(db, wsOwner, started.id, {
            isCommitReachable: ({ commitSha }) =>
              Effect.sync(() => {
                if (commitSha === shaC) return false

                if (commitSha === shaB) {
                  shaBChecks += 1

                  // Pass sample check (#1) and baseline enqueue (#2), fail challenger enqueue (#3).
                  return shaBChecks <= 2
                }

                return true
              })
          })

          expect(result.qualifiedCount).toBe(1)
          expect(result.createdSideAttemptIds).toHaveLength(1)

          const skipMap = new Map(result.skips.map(entry => [entry.reason, entry.count]))

          expect(skipMap.get('no_pinned_head')).toBe(1)
          expect(skipMap.get('no_launch')).toBe(2)
          expect(skipMap.get('no_record')).toBe(1)
          expect(skipMap.get('no_output')).toBe(1)
          expect(skipMap.get('kit_version_gone')).toBe(1)
          expect(skipMap.get('repo_gone')).toBe(1)
          expect(skipMap.get('not_readable')).toBe(1)
          // shaC skipped at sample + shaB challenger skipped at enqueue re-check.
          expect(skipMap.get('commit_gone')).toBe(2)

          const enqueueSkips = yield* db
            .select()
            .from(experimentReplaySkips)
            .where(
              and(
                eq(experimentReplaySkips.experimentId, started.id),
                eq(experimentReplaySkips.sourceStepAttemptId, flaky.attemptId),
                eq(experimentReplaySkips.stage, 'enqueue')
              )
            )

          expect(enqueueSkips).toHaveLength(1)
          expect(enqueueSkips[0]?.arm).toBe('challenger')
          expect(enqueueSkips[0]?.reason).toBe('commit_gone')

          const shown = yield* showExperiment(db, wsOwner, started.id)

          expect(shown.replay?.skips).toEqual(result.skips)
          expect(shown.replay?.arms).toEqual([
            { arm: 'baseline', done: 0, total: 1 },
            { arm: 'challenger', done: 0, total: 0 }
          ])
        })
      )
  )

  it.live(
    'AC4: replay of a write-capable implementer gets no write-capable forge grant and opens no ChangeRequest',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const fx = yield* seedFixture()
          const owner = { workspaceId: fx.workspaceId, teamId: fx.teamId }

          const impl = yield* seedRunAndAttempt(fx, {
            role: null,
            loopId: 'build',
            agentId: 'implementer',
            stepRole: 'implement',
            checkout: 'write',
            branch: 'kitman/task-1',
            baseRevision: shaA,
            choiceRecord: reviewerChoiceRecord('implementer'),
            launch: {
              role: 'implement',
              agentId: 'implementer',
              harness: 'pi',
              model: 'claude-sonnet-4-5',
              effort: 'high',
              choices: [{ harness: 'pi', model: 'claude-sonnet-4-5', effort: 'high' }],
              prompt: 'Implement the fix.',
              contextPackId: fx.contextPackId,
              outputSchema: { type: 'object' },
              mergeTarget: 'main',
              applyChange: { revision: shaA },
              secrets: ['FORGE_TOKEN'],
              finishedWork: true
            }
          })

          // Original Run had a ChangeRequest.
          yield* db.insert(changeRequests).values({
            id: createId(),
            workspaceId: fx.workspaceId,
            teamId: fx.teamId,
            stepAttemptId: impl.attemptId,
            repoBindingId: fx.repoBindingId,
            provider: 'github',
            host: 'github.com',
            owner: 'acme',
            repositoryName: `repo-${fx.repoBindingId}`,
            providerRepositoryId: `repo-id-${fx.repoBindingId}`,
            externalId: 'pr-1',
            title: 'Original PR',
            url: 'https://github.com/acme/repo/pull/1',
            sourceBranch: 'kitman/task-1',
            targetBranch: 'main',
            status: 'open',
            lastObservedAt: fx.now,
            createdByActorType: 'human',
            createdByActorId: fx.userId,
            createdAt: fx.now,
            updatedAt: fx.now
          })

          const created = yield* createExperiment(db, owner, {
            name: 'Implementer Replay',
            match: { agent: 'implementer', role: 'implement' },
            arms: [
              { name: 'baseline', set: {} },
              { name: 'challenger', set: { effort: 'xhigh' } }
            ],
            baseline: 'baseline',
            design: 'replay',
            sample: { since: hoursAgo(4).toISOString(), limit: 5 },
            unit: 'step',
            measure: { signals: ['tokens.input'] },
            userId: fx.userId
          })

          const started = yield* startExperiment(db, owner, created.id, { userId: fx.userId, deferReplayDraw: true })

          yield* drawReplaySample(db, owner, started.id)

          const sides = yield* db
            .select({ side: experimentSideAttempts, attempt: stepAttempts })
            .from(experimentSideAttempts)
            .innerJoin(stepAttempts, eq(stepAttempts.id, experimentSideAttempts.stepAttemptId))
            .where(eq(experimentSideAttempts.experimentId, started.id))

          expect(sides).toHaveLength(2)

          for (const row of sides) {
            expect(row.side.checkout).toBe('write')
            expect(row.attempt.branch).toBeNull()
            expect(row.attempt.baseRevision).toBe(shaA)
            expect(row.attempt.launchJson?.mergeTarget).toBeUndefined()
            expect(row.attempt.launchJson?.applyChange).toBeUndefined()
            expect(row.attempt.launchJson?.secrets).toBeUndefined()
            expect(row.attempt.launchJson?.finishedWork).toBeUndefined()

            const sideLaunch = row.attempt.launchJson?.experimentSide

            if (sideLaunch === undefined) return expect.unreachable('Expected experimentSide launch descriptor')

            const grant = experimentSideGrantFor(sideLaunch)

            expect(grant.kitmanGrant).toBe('read_only_output')
            expect(grant.allowPush).toBe(false)
            expect(grant.allowChangeRequest).toBe(false)
            expect(grant.discardWriteCheckout).toBe(true)
          }

          const crs = yield* db.select().from(changeRequests).where(eq(changeRequests.stepAttemptId, impl.attemptId))

          expect(crs).toHaveLength(1)

          const sideCrs = yield* db.select().from(changeRequests).where(eq(changeRequests.workspaceId, fx.workspaceId))

          expect(sideCrs).toHaveLength(1)
        })
      )
  )

  it.live('refuses starting or drawing a replay sample when no explicit sample is provided', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const fx = yield* seedFixture()
        const owner = { workspaceId: fx.workspaceId, teamId: fx.teamId }

        const created = yield* createExperiment(db, owner, {
          name: 'No Sample Replay',
          match: { agent: 'reviewer' },
          arms: [
            { name: 'baseline', set: {} },
            { name: 'challenger', set: { effort: 'xhigh' } }
          ],
          baseline: 'baseline',
          design: 'replay',
          unit: 'step',
          measure: { signals: ['tokens.input'] },
          userId: fx.userId
        })

        const startExit = yield* Effect.exit(startExperiment(db, owner, created.id, { userId: fx.userId }))

        expect(startExit._tag).toBe('Failure')

        // Even if a legacy row is already running with sampleJson = null, drawReplaySample still refuses.
        yield* db.update(experiments).set({ status: 'running', sampleJson: null }).where(eq(experiments.id, created.id))

        const drawExit = yield* Effect.exit(drawReplaySample(db, owner, created.id))

        expect(drawExit._tag).toBe('Failure')
      })
    )
  )

  it.live('skips with no_launch when contextPackId points to a deleted or cross-workspace ContextPack', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const fx = yield* seedFixture()
        const otherFx = yield* seedFixture()
        const owner = { workspaceId: fx.workspaceId, teamId: fx.teamId }

        // Missing / deleted ContextPack row.
        yield* seedRunAndAttempt(fx, { baseRevision: shaA, contextPackId: createId() })
        // ContextPack belonging to a different Workspace.
        yield* seedRunAndAttempt(fx, { baseRevision: shaB, contextPackId: otherFx.contextPackId })

        const created = yield* createExperiment(db, owner, {
          name: 'Missing ContextPack Replay',
          match: { agent: 'reviewer', role: 'review' },
          arms: [
            { name: 'baseline', set: {} },
            { name: 'challenger', set: { effort: 'xhigh' } }
          ],
          baseline: 'baseline',
          design: 'replay',
          sample: { since: hoursAgo(4).toISOString(), limit: 5 },
          unit: 'step',
          measure: { signals: ['tokens.input'] },
          userId: fx.userId
        })

        const started = yield* startExperiment(db, owner, created.id, { userId: fx.userId, deferReplayDraw: true })
        const result = yield* drawReplaySample(db, owner, started.id)

        expect(result.qualifiedCount).toBe(0)
        expect(result.createdSideAttemptIds).toEqual([])
        expect(result.skips).toEqual([{ reason: 'no_launch', count: 2 }])
      })
    )
  )

  it.live('startExperiment automatically draws replay sample after commit unless deferReplayDraw is true', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const fx = yield* seedFixture()
        const owner = { workspaceId: fx.workspaceId, teamId: fx.teamId }

        yield* seedRunAndAttempt(fx, { baseRevision: shaA })

        const created = yield* createExperiment(db, owner, {
          name: 'Auto Draw On Start',
          match: { agent: 'reviewer', role: 'review' },
          arms: [
            { name: 'baseline', set: {} },
            { name: 'challenger', set: { effort: 'xhigh' } }
          ],
          baseline: 'baseline',
          design: 'replay',
          sample: { since: hoursAgo(4).toISOString(), limit: 5 },
          unit: 'step',
          measure: { signals: ['tokens.input'] },
          userId: fx.userId
        })

        const started = yield* startExperiment(db, owner, created.id, { userId: fx.userId })

        const sides = yield* db
          .select()
          .from(experimentSideAttempts)
          .where(eq(experimentSideAttempts.experimentId, started.id))

        expect(sides).toHaveLength(2)
      })
    )
  )

  it.live(
    're-running drawReplaySample does not double-count skips or enqueue an arm with an existing enqueue skip',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const fx = yield* seedFixture()
          const owner = { workspaceId: fx.workspaceId, teamId: fx.teamId }

          // One sample skip (no_launch).
          yield* seedRunAndAttempt(fx, { baseRevision: shaA, launch: null })
          // One qualifying attempt where challenger hits an enqueue skip on run #1.
          const flaky = yield* seedRunAndAttempt(fx, { baseRevision: shaB })

          const created = yield* createExperiment(db, owner, {
            name: 'Idempotent Retry Replay',
            match: { agent: 'reviewer', role: 'review' },
            arms: [
              { name: 'baseline', set: {} },
              { name: 'challenger', set: { effort: 'xhigh' } }
            ],
            baseline: 'baseline',
            design: 'replay',
            sample: { since: hoursAgo(4).toISOString(), limit: 5 },
            unit: 'step',
            measure: { signals: ['tokens.input'] },
            userId: fx.userId
          })

          const started = yield* startExperiment(db, owner, created.id, { userId: fx.userId, deferReplayDraw: true })
          let shaBChecks = 0

          const first = yield* drawReplaySample(db, owner, started.id, {
            isCommitReachable: ({ commitSha }) =>
              Effect.sync(() => {
                if (commitSha !== shaB) return true
                shaBChecks += 1

                // Pass sample check (#1) and baseline enqueue (#2), fail challenger enqueue (#3).
                return shaBChecks <= 2
              })
          })

          expect(first.createdSideAttemptIds).toHaveLength(1)
          expect(new Map(first.skips.map(entry => [entry.reason, entry.count]))).toEqual(
            new Map([
              ['no_launch', 1],
              ['commit_gone', 1]
            ])
          )

          // Retry with all commits reachable: must not double-count skips or enqueue challenger over its skip row.
          const second = yield* drawReplaySample(db, owner, started.id, {
            isCommitReachable: () => Effect.succeed(true)
          })

          expect(second.createdSideAttemptIds).toEqual([])
          expect(second.skips).toEqual([])

          const challengerSides = yield* db
            .select()
            .from(experimentSideAttempts)
            .where(
              and(
                eq(experimentSideAttempts.experimentId, started.id),
                eq(experimentSideAttempts.pairElementId, flaky.attemptId),
                eq(experimentSideAttempts.arm, 'challenger')
              )
            )

          expect(challengerSides).toEqual([])

          const shown = yield* showExperiment(db, owner, started.id)

          expect(shown.replay?.skips).toEqual(first.skips)
          expect(shown.replay?.arms).toEqual([
            { arm: 'baseline', done: 0, total: 1 },
            { arm: 'challenger', done: 0, total: 0 }
          ])
        })
      )
  )

  it.live('skips Team-owned Task-less Runs referencing a private Mission or Vision even without TeamReader', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const fx = yield* seedFixture()
        const owner = { workspaceId: fx.workspaceId, teamId: fx.teamId }
        const privateMissionId = createId()
        const privateVisionId = createId()

        yield* db.insert(missions).values({
          id: privateMissionId,
          workspaceId: fx.workspaceId,
          name: 'Secret Mission',
          status: 'active',
          visibility: 'private',
          createdAt: fx.now,
          updatedAt: fx.now
        })

        yield* db.insert(visions).values({
          id: privateVisionId,
          workspaceId: fx.workspaceId,
          name: 'Secret Vision',
          status: 'active',
          visibility: 'private',
          createdAt: fx.now,
          updatedAt: fx.now
        })

        for (const contextJson of [
          { mission: { id: privateMissionId, name: 'Secret Mission' } },
          { vision: { id: privateVisionId, name: 'Secret Vision' } }
        ]) {
          const runId = createId()
          const attemptId = createId()

          yield* db.insert(runs).values({
            id: runId,
            workspaceId: fx.workspaceId,
            teamId: fx.teamId,
            taskId: null,
            loopId: 'review-loop',
            role: 'review',
            resourceVersion: 1,
            claimable: false,
            status: 'completed',
            // SAFETY: minimal manual trigger payload for test fixtures.
            triggerJson: {
              event: 'manual.requested',
              source: 'manual',
              receivedAt: hoursAgo(1).toISOString(),
              metadata: { requestedByUserId: fx.userId }
            } as never,
            // SAFETY: minimal contextJson carrying the private Mission/Vision scope.
            contextJson: contextJson as never,
            // SAFETY: minimal RunState payload for test fixtures.
            stateJson: { currentStepIndex: 0, completedSteps: [], artifacts: [] } as never,
            kitVersionId: fx.kitVersionId,
            kitPinsJson: [{ name: '@acme/kit', version: '1.0.0', setupDigest: fx.setupDigest, layer: 'team' }],
            repoBindingId: fx.repoBindingId,
            createdAt: hoursAgo(1),
            updatedAt: hoursAgo(1)
          })

          yield* db.insert(stepAttempts).values({
            id: attemptId,
            workspaceId: fx.workspaceId,
            teamId: fx.teamId,
            taskId: null,
            runId,
            stepKey: `step-${attemptId}`,
            sequence: 1,
            required: true,
            attempt: 1,
            checkout: 'read',
            repoBindingId: fx.repoBindingId,
            baseRevision: shaA,
            launchJson: {
              role: 'review',
              agentId: 'reviewer',
              harness: 'pi',
              model: 'claude-sonnet-4-5',
              prompt: 'Task-less private run.',
              contextPackId: fx.contextPackId,
              outputSchema: sampleOutputSchema
            },
            choiceRecordJson: reviewerChoiceRecord(),
            submittedOutputJson: { findings: [] },
            status: 'completed',
            inputManifestJson: { manifestVersion: 1, assembledAt: hoursAgo(1).toISOString(), entries: [] },
            executionJson: { agent: { id: 'reviewer' }, metadata: { role: 'review' } },
            createdAt: hoursAgo(1),
            updatedAt: hoursAgo(1),
            completedAt: hoursAgo(1)
          })
        }

        const created = yield* createExperiment(db, owner, {
          name: 'Team Privacy Replay',
          match: { agent: 'reviewer', role: 'review' },
          arms: [
            { name: 'baseline', set: {} },
            { name: 'challenger', set: { effort: 'xhigh' } }
          ],
          baseline: 'baseline',
          design: 'replay',
          sample: { since: hoursAgo(4).toISOString(), limit: 5 },
          unit: 'step',
          measure: { signals: ['tokens.input'] },
          userId: fx.userId
        })

        const started = yield* startExperiment(db, owner, created.id, { userId: fx.userId, deferReplayDraw: true })
        // Explicitly run with TeamReader = undefined.
        const result = yield* drawReplaySample(db, owner, started.id)

        expect(result.qualifiedCount).toBe(0)
        expect(result.createdSideAttemptIds).toEqual([])
        expect(result.skips).toEqual([{ reason: 'not_readable', count: 2 }])
      })
    )
  )

  it.live('resolves inherited extends instructions across Workspace and Team Kits without duplication', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const fx = yield* seedFixture()
        const owner = { workspaceId: fx.workspaceId, teamId: fx.teamId }
        const wsKitId = createId()
        const wsKitVersionId = createId()
        const teamKitId = createId()
        const teamKitVersionId = createId()
        const wsDigest = digestSha256(`ws-bundle-${fx.workspaceId}`, 'hex')
        const teamDigest = digestSha256(`team-bundle-${fx.workspaceId}`, 'hex')

        yield* db.insert(kitBundles).values([
          { digest: wsDigest, bundle: Buffer.from('ws-kit') },
          { digest: teamDigest, bundle: Buffer.from('team-kit') }
        ])

        yield* db.insert(kits).values([
          {
            id: wsKitId,
            workspaceId: fx.workspaceId,
            teamId: null,
            name: '@acme/workspace-kit',
            layer: 'workspace',
            source: 'deploy',
            createdAt: fx.now
          },
          {
            id: teamKitId,
            workspaceId: fx.workspaceId,
            teamId: fx.teamId,
            name: '@acme/team-kit',
            layer: 'team',
            source: 'deploy',
            createdAt: fx.now
          }
        ])

        yield* db.insert(kitVersions).values([
          {
            id: wsKitVersionId,
            kitId: wsKitId,
            workspaceId: null,
            number: 1,
            bundleDigest: wsDigest,
            declarationsJson: {
              agents: {
                'base-reviewer': {
                  harness: 'pi',
                  model: 'claude-sonnet-4-5',
                  instructions: '## Base\n\nAlways verify authorization.'
                }
              }
            },
            setupDigests: [],
            protocolVersion: 1,
            clean: true,
            deployedByActorType: 'human',
            deployedByActorId: fx.userId,
            deployedAt: fx.now,
            status: 'current'
          },
          {
            id: teamKitVersionId,
            kitId: teamKitId,
            workspaceId: null,
            number: 1,
            bundleDigest: teamDigest,
            declarationsJson: {
              agents: {
                'team-reviewer': {
                  extends: 'base-reviewer',
                  instructions: '## Team\n\nCheck billing invariants.'
                }
              }
            },
            setupDigests: [],
            protocolVersion: 1,
            clean: true,
            deployedByActorType: 'human',
            deployedByActorId: fx.userId,
            deployedAt: fx.now,
            status: 'current'
          }
        ])

        const mergedInstructions = '## Base\n\nAlways verify authorization.\n\n## Team\n\nCheck billing invariants.'
        const rawPrompt = 'Inspect the invoice handler.'

        const seeded = yield* seedRunAndAttempt(fx, {
          agentId: 'team-reviewer',
          kitVersionId: teamKitVersionId,
          kitPins: [],
          baseRevision: shaA,
          prompt: `${mergedInstructions}\n\n${rawPrompt}`
        })

        const created = yield* createExperiment(db, owner, {
          name: 'Extends Layering Replay',
          match: { agent: 'team-reviewer', role: 'review' },
          arms: [
            { name: 'baseline', set: {} },
            {
              name: 'stricter-base',
              set: {
                instructions: [{ section: '## Base', mode: 'replace', text: 'Require explicit scope checks.' }]
              }
            }
          ],
          baseline: 'baseline',
          design: 'replay',
          sample: { since: hoursAgo(4).toISOString(), limit: 5 },
          unit: 'step',
          measure: { signals: ['tokens.input'] },
          userId: fx.userId
        })

        const started = yield* startExperiment(db, owner, created.id, { userId: fx.userId, deferReplayDraw: true })

        yield* drawReplaySample(db, owner, started.id)

        const sides = yield* db
          .select({ side: experimentSideAttempts, attempt: stepAttempts })
          .from(experimentSideAttempts)
          .innerJoin(stepAttempts, eq(stepAttempts.id, experimentSideAttempts.stepAttemptId))
          .where(
            and(
              eq(experimentSideAttempts.experimentId, started.id),
              eq(experimentSideAttempts.pairElementId, seeded.attemptId)
            )
          )

        const baseline = sides.find(row => row.side.arm === 'baseline')
        const stricter = sides.find(row => row.side.arm === 'stricter-base')

        expect(baseline?.attempt.launchJson?.prompt).toBe(`${mergedInstructions}\n\n${rawPrompt}`)
        expect(baseline?.attempt.launchJson?.prompt.split('## Base')).toHaveLength(2)
        expect(stricter?.attempt.launchJson?.prompt).toContain('Require explicit scope checks.')
        expect(stricter?.attempt.launchJson?.prompt).not.toContain('Always verify authorization.')
        expect(stricter?.attempt.launchJson?.prompt).toContain('Check billing invariants.')
        expect(stricter?.attempt.launchJson?.prompt.split('## Base')).toHaveLength(2)
      })
    )
  )
})
