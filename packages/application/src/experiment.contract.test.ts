import { expect, it } from '@effect/vitest'
import { ChoiceRecord, explainChoiceRecord } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import { kitVersions, runs, stepAttempts } from '@kitman/db'
import { eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { createExperiment, startExperiment, stopExperiment } from './experiment'
import { createModelProfile } from './model-profile'
import { contract, createProgramRunHarness, withDb, withStore } from './program-run.store.test-support'

const decodeRecord = Schema.decodeUnknownEffect(ChoiceRecord)

contract('Experiment Layer 4 live Step treatment against Postgres (KIT-836)', () => {
  const h = createProgramRunHarness('experiment-live')
  const { workspaceId, teamId, run, admit, leaseOf, claimRun } = h

  const declareAgents = (runId: string, entries: Readonly<Record<string, JsonObject>>) =>
    run(
      withDb(db =>
        Effect.gen(function* () {
          const [row] = yield* db.select({ kitVersionId: runs.kitVersionId }).from(runs).where(eq(runs.id, runId))

          if (row?.kitVersionId == null) throw new Error('expected run to pin a kitVersionId')

          yield* db
            .update(kitVersions)
            .set({
              declarationsJson: sql`jsonb_set(${kitVersions.declarationsJson}, '{agents}', coalesce(${kitVersions.declarationsJson} -> 'agents', '{}'::jsonb) || ${encodeJsonStringSync(entries)}::jsonb)`
            })
            .where(eq(kitVersions.id, row.kitVersionId))
        })
      )
    )

  const startStep = (agentId: string, stepKey: string) =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      yield* declareAgents(admitted.id, {
        'exp-builder': { harness: 'claude', model: 'claude-sonnet-4-5', effort: 'medium' }
      })

      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const launched = yield* run(
        withStore(store =>
          store.startAgentStep(lease, {
            step: stepKey,
            deferredName: `agent_work/${stepKey}`,
            role: 'implementer',
            agentId,
            prompt: 'Do the work',
            outputSchema: { type: 'object' }
          })
        )
      )

      yield* run(withStore(store => store.suspend(lease)))

      return launched.stepAttemptId
    })

  const attemptOf = (stepAttemptId: string) =>
    run(
      withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, stepAttemptId)).limit(1)).pipe(
        Effect.map(([row]) => row)
      )
    )

  it.live('AC4: paired records live_not_arm, shadow records baseline_live, replay leaves live Steps unchanged', () =>
    Effect.gen(function* () {
      // Baseline attempt with NO running Experiment
      const baselineAttemptId = yield* startStep('exp-builder', 'step-none')
      const baselineAttempt = yield* attemptOf(baselineAttemptId)

      expect(baselineAttempt?.launchJson?.arm).toBeUndefined()

      // Start paired Experiment on Team
      const paired = yield* run(
        withDb(db =>
          Effect.gen(function* () {
            const created = yield* createExperiment(
              db,
              { workspaceId, teamId },
              {
                name: 'Paired live test',
                match: { agent: 'exp-builder' },
                arms: [
                  { name: 'control', set: {} },
                  { name: 'challenger', set: { effort: 'xhigh' } }
                ],
                baseline: 'control',
                design: 'paired',
                unit: 'step',
                measure: { signals: ['latency.ms'] },
                userId: 'user-1'
              }
            )

            return yield* startExperiment(db, { workspaceId, teamId }, created.id, {
              userId: 'user-1',
              deferReplayDraw: true
            })
          })
        )
      )

      const pairedAttemptId = yield* startStep('exp-builder', 'step-paired')
      const pairedAttempt = yield* attemptOf(pairedAttemptId)

      // Live Step launches unchanged (same choices/effort as baseline)
      expect(pairedAttempt?.launchJson?.choices).toEqual(baselineAttempt?.launchJson?.choices)
      expect(pairedAttempt?.launchJson?.arm).toEqual({
        experimentId: paired.id,
        arm: null,
        design: 'paired',
        role: 'live_not_arm'
      })

      const pairedRecord = yield* decodeRecord(pairedAttempt?.choiceRecordJson)

      expect(pairedRecord.arm).toEqual({
        experimentId: paired.id,
        arm: null,
        design: 'paired',
        role: 'live_not_arm'
      })

      const pairedExplanation = explainChoiceRecord({ record: pairedRecord })

      expect(pairedExplanation.sections.find(section => section.kind === 'experiment')?.items).toEqual([
        { label: 'Experiment', detail: paired.id },
        { label: 'Arm', detail: 'none (live attempt)' },
        { label: 'Design', detail: 'paired' },
        { label: 'Role', detail: 'live_not_arm' }
      ])

      yield* run(withDb(db => stopExperiment(db, { workspaceId, teamId }, paired.id, { userId: 'user-1' })))

      // Start shadow Experiment with pinned baseline Profile
      const baseProfile = yield* run(
        withDb(db =>
          createModelProfile(
            db,
            { workspaceId },
            {
              name: 'shadow-base-prof',
              harness: 'claude',
              model: 'claude-sonnet-4-5',
              effort: 'medium',
              userId: 'user-1'
            }
          )
        )
      )

      const shadow = yield* run(
        withDb(db =>
          Effect.gen(function* () {
            const created = yield* createExperiment(
              db,
              { workspaceId, teamId },
              {
                name: 'Shadow live test',
                match: { agent: 'exp-builder' },
                arms: [
                  { name: 'control', set: { candidates: ['shadow-base-prof'] } },
                  { name: 'challenger', set: { effort: 'xhigh' } }
                ],
                baseline: 'control',
                design: 'shadow',
                unit: 'step',
                measure: { signals: ['latency.ms'] },
                userId: 'user-1'
              }
            )

            return yield* startExperiment(db, { workspaceId, teamId }, created.id, {
              userId: 'user-1',
              deferReplayDraw: true
            })
          })
        )
      )

      const shadowAttemptId = yield* startStep('exp-builder', 'step-shadow')
      const shadowAttempt = yield* attemptOf(shadowAttemptId)

      expect(shadowAttempt?.launchJson?.choices).toEqual(baselineAttempt?.launchJson?.choices)
      expect(shadowAttempt?.launchJson?.arm).toEqual({
        experimentId: shadow.id,
        arm: null,
        design: 'shadow',
        role: 'baseline_live',
        pinnedProfiles: [
          {
            name: 'shadow-base-prof',
            profileId: baseProfile.profile.id,
            revision: 1,
            owner: { workspaceId }
          }
        ]
      })

      yield* run(withDb(db => stopExperiment(db, { workspaceId, teamId }, shadow.id, { userId: 'user-1' })))

      // Start replay Experiment -> never records arm on live Steps
      const replay = yield* run(
        withDb(db =>
          Effect.gen(function* () {
            const created = yield* createExperiment(
              db,
              { workspaceId, teamId },
              {
                name: 'Replay live test',
                match: { agent: 'exp-builder' },
                arms: [
                  { name: 'control', set: {} },
                  { name: 'challenger', set: { effort: 'xhigh' } }
                ],
                baseline: 'control',
                design: 'replay',
                sample: { since: '2026-01-01T00:00:00.000Z', limit: 1 },
                unit: 'step',
                measure: { signals: ['latency.ms'] },
                userId: 'user-1'
              }
            )

            return yield* startExperiment(db, { workspaceId, teamId }, created.id, {
              userId: 'user-1',
              deferReplayDraw: true
            })
          })
        )
      )

      const replayAttemptId = yield* startStep('exp-builder', 'step-replay')
      const replayAttempt = yield* attemptOf(replayAttemptId)

      expect(replayAttempt?.launchJson?.arm).toBeUndefined()
      yield* run(withDb(db => stopExperiment(db, { workspaceId, teamId }, replay.id, { userId: 'user-1' })))
    })
  )

  it.live('a running Team replay Experiment does not mask a running Workspace paired or shadow Experiment', () =>
    Effect.gen(function* () {
      const wsPaired = yield* run(
        withDb(db =>
          Effect.gen(function* () {
            const created = yield* createExperiment(
              db,
              { workspaceId },
              {
                name: 'Workspace paired under Team replay',
                match: { agent: 'exp-builder' },
                arms: [
                  { name: 'control', set: {} },
                  { name: 'challenger', set: { effort: 'xhigh' } }
                ],
                baseline: 'control',
                design: 'paired',
                unit: 'step',
                measure: { signals: ['latency.ms'] },
                userId: 'user-1'
              }
            )

            return yield* startExperiment(db, { workspaceId }, created.id, { userId: 'user-1' })
          })
        )
      )

      const teamReplay = yield* run(
        withDb(db =>
          Effect.gen(function* () {
            const created = yield* createExperiment(
              db,
              { workspaceId, teamId },
              {
                name: 'Team replay',
                match: { agent: 'exp-builder' },
                arms: [
                  { name: 'control', set: {} },
                  { name: 'challenger', set: { effort: 'xhigh' } }
                ],
                baseline: 'control',
                design: 'replay',
                sample: { since: '2026-01-01T00:00:00.000Z', limit: 1 },
                unit: 'step',
                measure: { signals: ['latency.ms'] },
                userId: 'user-1'
              }
            )

            return yield* startExperiment(db, { workspaceId, teamId }, created.id, {
              userId: 'user-1',
              deferReplayDraw: true
            })
          })
        )
      )

      const pairedAttemptId = yield* startStep('exp-builder', 'step-team-replay-ws-paired')
      const pairedAttempt = yield* attemptOf(pairedAttemptId)

      expect(pairedAttempt?.launchJson?.arm).toEqual({
        experimentId: wsPaired.id,
        arm: null,
        design: 'paired',
        role: 'live_not_arm'
      })

      yield* run(withDb(db => stopExperiment(db, { workspaceId }, wsPaired.id, { userId: 'user-1' })))

      const wsShadow = yield* run(
        withDb(db =>
          Effect.gen(function* () {
            const created = yield* createExperiment(
              db,
              { workspaceId },
              {
                name: 'Workspace shadow under Team replay',
                match: { agent: 'exp-builder' },
                arms: [
                  { name: 'control', set: {} },
                  { name: 'challenger', set: { effort: 'xhigh' } }
                ],
                baseline: 'control',
                design: 'shadow',
                unit: 'step',
                measure: { signals: ['latency.ms'] },
                userId: 'user-1'
              }
            )

            return yield* startExperiment(db, { workspaceId }, created.id, { userId: 'user-1' })
          })
        )
      )

      const shadowAttemptId = yield* startStep('exp-builder', 'step-team-replay-ws-shadow')
      const shadowAttempt = yield* attemptOf(shadowAttemptId)

      expect(shadowAttempt?.launchJson?.arm).toEqual({
        experimentId: wsShadow.id,
        arm: null,
        design: 'shadow',
        role: 'baseline_live'
      })

      yield* run(withDb(db => stopExperiment(db, { workspaceId }, wsShadow.id, { userId: 'user-1' })))
      yield* run(withDb(db => stopExperiment(db, { workspaceId, teamId }, teamReplay.id, { userId: 'user-1' })))
    })
  )
})
