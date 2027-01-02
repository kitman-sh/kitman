import { expect, it } from '@effect/vitest'
import { createId, ChoiceRecord, explainChoiceRecord, type ChoiceRecordCandidate } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import {
  kitBundles,
  kits,
  kitVersions,
  organizations,
  runnerHarnessHolds,
  runs,
  stepAttempts,
  workUnits
} from '@kitman/db'
import { seedTask } from '@kitman/db/test-tasks'
import { JudgeLauncher } from '@kitman/oversight'
import { Notifications } from '@kitman/tasks/application'
import { and, asc, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { createAgentRule, deleteAgentRule } from './agent-rule'
import { createClassifier, deleteClassifier } from './classifier'
import { createModelProfile, deleteModelProfile } from './model-profile'
import { judgeLauncherOn } from './oversight'
import { buildChoiceRecord, recordChoiceClaim, updateChoiceCandidates } from './program-run/choice-record'
import { failedRunner } from './program-run/lost-runners'
import { contract, createProgramRunHarness, withDb, withStore } from './program-run.store.test-support'
import { resumeIn } from './run-operations'

const decodeRecord = Schema.decodeUnknownEffect(ChoiceRecord)

const encodeRecordJson = Schema.encodeEffect(Schema.fromJsonString(ChoiceRecord))

contract('Choice Record on StepAttempt against Postgres', () => {
  const h = createProgramRunHarness('choice-record')

  const { id, workspaceId, teamId, runnerId, replicaA, run, admit, leaseOf, claimRun, claimStepOf, stepLease } = h

  const kitInfoOf = (runId: string) =>
    run(
      withDb(db =>
        db
          .select({ kitVersionId: runs.kitVersionId, kitName: kits.name })
          .from(runs)
          .innerJoin(kitVersions, eq(kitVersions.id, runs.kitVersionId))
          .innerJoin(kits, eq(kits.id, kitVersions.kitId))
          .where(eq(runs.id, runId))
          .limit(1)
      ).pipe(Effect.map(([row]) => row))
    )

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

          return row.kitVersionId
        })
      )
    )

  const attemptOf = (stepAttemptId: string) =>
    run(
      withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, stepAttemptId)).limit(1)).pipe(
        Effect.map(([row]) => row)
      )
    )

  const attemptsOfRun = (runId: string, stepKey?: string) =>
    run(
      withDb(db =>
        db
          .select()
          .from(stepAttempts)
          .where(
            stepKey === undefined
              ? eq(stepAttempts.runId, runId)
              : and(eq(stepAttempts.runId, runId), eq(stepAttempts.stepKey, stepKey))
          )
          .orderBy(asc(stepAttempts.attempt), asc(stepAttempts.createdAt))
      )
    )

  const startStep = (
    runId: string,
    agentId: string,
    options: { readonly step?: string; readonly deferredName?: string; readonly role?: string } = {}
  ) =>
    Effect.gen(function* () {
      const lease = leaseOf(yield* run(claimRun(runId)))

      const launched = yield* run(
        withStore(store =>
          store.startAgentStep(lease, {
            step: options.step ?? 'build',
            deferredName: options.deferredName ?? 'agent_work/build',
            role: options.role ?? 'implementer',
            agentId,
            prompt: 'Do the work',
            outputSchema: { type: 'object' }
          })
        )
      )

      yield* run(withStore(store => store.suspend(lease)))

      return launched.stepAttemptId
    })

  it.live(
    'AC1: stores candidates in launch order with extends chain, field-setting Agent names, Kit, and fallback indexes',
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const kitInfo = yield* kitInfoOf(admitted.id)

        if (kitInfo?.kitVersionId == null) throw new Error('expected run kit info')

        const parentId = `parent-${createId()}`
        const childId = `child-${createId()}`

        yield* declareAgents(admitted.id, {
          [parentId]: {
            harness: 'claude',
            effort: 'high',
            fallbacks: [{ harness: 'codex', model: 'gpt-6.3-astra', effort: 'low' }, { harness: 'pi' }]
          },
          [childId]: {
            extends: parentId,
            model: 'opus'
          }
        })

        const stepAttemptId = yield* startStep(admitted.id, childId)
        const row = yield* attemptOf(stepAttemptId)

        expect(row?.choiceRecordJson).not.toBeNull()
        const record = yield* decodeRecord(row?.choiceRecordJson)

        expect(record).toEqual({
          version: 1,
          agent: {
            id: childId,
            kit: kitInfo.kitName,
            kitVersion: kitInfo.kitVersionId,
            extendsChain: [childId, parentId]
          },
          candidates: [
            {
              harness: 'claude',
              model: 'opus',
              effort: 'high',
              source: {
                kind: 'kit_agent',
                kit: kitInfo.kitName,
                agent: childId,
                fields: {
                  harness: parentId,
                  model: childId,
                  effort: parentId
                }
              }
            },
            {
              harness: 'codex',
              model: 'gpt-6.3-astra',
              effort: 'low',
              source: {
                kind: 'kit_fallback',
                kit: kitInfo.kitName,
                agent: parentId,
                index: 0
              }
            },
            {
              harness: 'pi',
              effort: 'high',
              source: {
                kind: 'kit_fallback',
                kit: kitInfo.kitName,
                agent: parentId,
                index: 1
              }
            }
          ]
        })
        expect('claim' in record).toBe(false)
      })
  )

  it.live(
    'AC2: claim skipping choice 0 for out_of_quota records chosen as choice 1 and skipped with reason and until',
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const agentId = `agent-${createId()}`
        const model = `opus-${createId()}`

        yield* declareAgents(admitted.id, {
          [agentId]: {
            harness: 'claude',
            model,
            effort: 'high',
            fallbacks: [{ harness: 'codex', model: 'gpt-6.3-astra', effort: 'medium' }]
          }
        })

        const stepAttemptId = yield* startStep(admitted.id, agentId)
        const until = toDate(wallClockMillis() + 3_600_000)

        yield* run(
          withDb(db =>
            db.insert(runnerHarnessHolds).values({
              runnerId,
              workspaceId,
              harness: 'claude',
              model,
              reason: 'out_of_quota',
              until
            })
          )
        )

        const claimed = yield* run(claimStepOf(admitted.id, { harnesses: ['claude', 'codex'] })).pipe(
          Effect.ensuring(
            run(
              withDb(db =>
                db
                  .delete(runnerHarnessHolds)
                  .where(and(eq(runnerHarnessHolds.runnerId, runnerId), eq(runnerHarnessHolds.harness, 'claude')))
              )
            ).pipe(Effect.orDie)
          )
        )

        expect(claimed.attempt.id).toBe(stepAttemptId)
        const row = yield* attemptOf(stepAttemptId)
        const record = yield* decodeRecord(row?.choiceRecordJson)

        expect(record.claim).toEqual({
          chosenIndex: 1,
          chosen: {
            harness: 'codex',
            model: 'gpt-6.3-astra',
            effort: 'medium'
          },
          skipped: [
            {
              harness: 'claude',
              model,
              effort: 'high',
              reason: 'out_of_quota',
              until: until.toISOString()
            }
          ],
          runnerId,
          claimedAt: expect.any(String)
        })
      })
  )

  it.live('AC3: retry, send-back round, resume retry, and Judgement attempts each get an unclaimed Choice Record', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const agentId = `agent-${createId()}`

      yield* declareAgents(admitted.id, {
        [agentId]: {
          harness: 'claude',
          model: 'opus',
          effort: 'high',
          fallbacks: [{ harness: 'pi' }]
        }
      })

      const attempt1Id = yield* startStep(admitted.id, agentId, {
        step: 'build',
        deferredName: 'agent_work/build#1'
      })

      const claimed1 = yield* run(claimStepOf(admitted.id, { harnesses: ['claude', 'pi'] }))

      expect(claimed1.attempt.id).toBe(attempt1Id)
      const attempt1Row = yield* attemptOf(attempt1Id)
      const attempt1Record = yield* decodeRecord(attempt1Row?.choiceRecordJson)

      expect(attempt1Record.claim?.chosenIndex).toBe(0)

      // Force an expired-lease retry (startNextAttempt in agent-steps.ts).
      yield* run(
        withDb(db =>
          db
            .update(workUnits)
            .set({ leaseExpiresAt: toDate(wallClockMillis() - 60_000) })
            .where(eq(workUnits.id, attempt1Id))
        )
      )

      const claimedRetry = yield* run(claimStepOf(admitted.id, { harnesses: ['claude', 'pi'] }))

      expect(claimedRetry.attempt.id).not.toBe(attempt1Id)
      expect(claimedRetry.attempt.retryOfAttemptId).toBe(attempt1Id)
      expect(claimedRetry.attempt.failureSummary).toBeNull()
      expect((yield* attemptOf(attempt1Id))?.failureSummary).toBe(failedRunner)

      const retryRecord = yield* decodeRecord(claimedRetry.attempt.choiceRecordJson)

      expect(retryRecord.candidates).toEqual(attempt1Record.candidates)
      expect(retryRecord.claim?.runnerId).toBe(runnerId)

      // Check run-operations.ts resumeIn retry path gets an unclaimed fresh record.
      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(claimedRetry), {
            status: 'failed',
            failureSummary: 'Transient failure'
          })
        )
      )
      yield* run(withDb(db => db.update(runs).set({ status: 'failed' }).where(eq(runs.id, admitted.id))))
      yield* run(
        Effect.gen(function* () {
          const notifications = yield* Notifications

          yield* withDb(db =>
            db.transaction(tx => resumeIn(tx, admitted.id).pipe(Effect.provideService(Notifications, notifications)))
          )
        })
      )

      const allBuildAttempts = yield* attemptsOfRun(admitted.id, 'build')
      const resumeRetry = allBuildAttempts.at(-1)

      expect(resumeRetry?.retryOfAttemptId).toBe(claimedRetry.attempt.id)
      const resumeRetryRecord = yield* decodeRecord(resumeRetry?.choiceRecordJson)

      expect(resumeRetryRecord.candidates).toEqual(attempt1Record.candidates)
      expect('claim' in resumeRetryRecord).toBe(false)

      // Resolve round 1's deferred output, then start send-back round 2.
      const claimedResumeRetry = yield* run(claimStepOf(admitted.id, { harnesses: ['claude', 'pi'] }))

      expect(claimedResumeRetry.attempt.id).toBe(resumeRetry?.id)
      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { ok: true } })
            .where(eq(stepAttempts.id, claimedResumeRetry.attempt.id))
        )
      )
      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(claimedResumeRetry), {
            status: 'completed'
          })
        )
      )

      const round2Id = yield* startStep(admitted.id, agentId, {
        step: 'build',
        deferredName: 'agent_work/build#2'
      })

      const round2Row = yield* attemptOf(round2Id)
      const round2Record = yield* decodeRecord(round2Row?.choiceRecordJson)

      expect(round2Record.candidates).toEqual(attempt1Record.candidates)
      expect('claim' in round2Record).toBe(false)

      // Judgement attempt from oversight (platform judge with no Kit declaration).
      const judgement = yield* run(
        withDb(db =>
          db.transaction(tx =>
            Effect.flatMap(JudgeLauncher, launcher =>
              Effect.flatMap(launcher.route(admitted.id), route =>
                route.launch({
                  judgementId: createId(),
                  instruction: 'Judge it',
                  untrustedEvidence: 'evidence',
                  outputSchema: { type: 'object' }
                })
              )
            ).pipe(Effect.provide(judgeLauncherOn(tx)))
          )
        )
      )

      const judgeRow = yield* attemptOf(judgement.stepAttemptId)
      const judgeRecord = yield* decodeRecord(judgeRow?.choiceRecordJson)

      expect(judgeRecord.agent).toEqual({
        id: 'judge',
        kit: 'platform',
        kitVersion: 'builtin',
        extendsChain: ['judge']
      })
      expect(judgeRecord.candidates.length).toBeGreaterThan(0)
      expect(judgeRecord.candidates[0]?.source).toMatchObject({
        kind: 'model_routing',
        source: 'auto',
        role: 'judge'
      })
      expect('claim' in judgeRecord).toBe(false)
    })
  )

  it.live(
    'AC4: reclaiming the same attempt keeps its first claim; second claim write or candidates change is refused',
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const agentId = `agent-${createId()}`

        yield* declareAgents(admitted.id, {
          [agentId]: {
            harness: 'claude',
            model: 'opus',
            effort: 'high',
            fallbacks: [{ harness: 'pi' }]
          }
        })

        const stepAttemptId = yield* startStep(admitted.id, agentId)
        const claimed = yield* run(claimStepOf(admitted.id, { harnesses: ['claude', 'pi'] }))
        const firstRecord = yield* decodeRecord((yield* attemptOf(stepAttemptId))?.choiceRecordJson)

        expect(firstRecord.claim).toBeDefined()

        // Reclaim with the same idempotencyKey keeps its existing claim unchanged.
        const reclaimed = yield* run(
          withStore(store =>
            store.claimAgentStep({
              workspaceId,
              teamIds: [teamId],
              runnerId,
              runnerReplicaId: replicaA,
              pool: 'io',
              capacitySlot: claimed.unit.capacitySlot ?? 'slot-1',
              idempotencyKey: claimed.unit.claimIdempotencyKey ?? 'reclaim',
              harnesses: ['pi'],
              sandboxBackends: ['srt'],
              heldOnly: true
            })
          )
        )

        expect(reclaimed?.attempt.id).toBe(stepAttemptId)
        expect((yield* decodeRecord(reclaimed?.attempt.choiceRecordJson)).claim).toEqual(firstRecord.claim)

        // A second claim write is refused.
        const secondClaimErr = yield* run(
          Effect.flip(
            withDb(db =>
              db.transaction(tx =>
                recordChoiceClaim(tx, {
                  stepAttemptId,
                  claim: {
                    chosenIndex: 1,
                    chosen: { harness: 'pi', effort: 'high' },
                    skipped: [],
                    runnerId: `${id}-other-runner`,
                    claimedAt: toIso(wallClockMillis())
                  }
                })
              )
            )
          )
        )

        expect(secondClaimErr.message).toMatch(/already been written|immutable/i)

        // Any candidates mutation is refused.
        const mutatedCandidates: readonly ChoiceRecordCandidate[] = [
          {
            harness: 'pi',
            effort: 'low',
            source: { kind: 'run_override' }
          }
        ]

        const candidatesErr = yield* run(
          Effect.flip(withDb(db => db.transaction(tx => updateChoiceCandidates(tx, stepAttemptId, mutatedCandidates))))
        )

        expect(candidatesErr.message).toMatch(/candidates|immutable/i)

        // Verify stored record was untouched.
        expect(yield* decodeRecord((yield* attemptOf(stepAttemptId))?.choiceRecordJson)).toEqual(firstRecord)
      })
  )

  it.live('AC6: reported ranModel stays on the attempt and is never written into the Choice Record', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const agentId = `agent-${createId()}`

      yield* declareAgents(admitted.id, {
        [agentId]: {
          harness: 'claude',
          model: 'opus',
          effort: 'high'
        }
      })

      const stepAttemptId = yield* startStep(admitted.id, agentId)
      const claimed = yield* run(claimStepOf(admitted.id, { harnesses: ['claude'] }))

      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { ok: true } })
            .where(eq(stepAttempts.id, claimed.attempt.id))
        )
      )
      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(claimed), {
            status: 'completed',
            ranModel: 'claude-opus-5-5-20261201'
          })
        )
      )

      const row = yield* attemptOf(stepAttemptId)
      const record = yield* decodeRecord(row?.choiceRecordJson)

      expect(row?.launchJson?.ranModel).toBe('claude-opus-5-5-20261201')
      expect(record.claim?.chosen.model).toBe('opus')
      expect(yield* encodeRecordJson(record)).not.toContain('claude-opus-5-5-20261201')
    })
  )

  it.live('handles agent with no harness, effortIgnored on opencode, and null pre-KIT-799 records', () =>
    Effect.gen(function* () {
      const noHarnessAgent = `no-harness-${createId()}`
      const opencodeAgent = `opencode-${createId()}`

      // 1. Agent with no harness -> candidate has no harness; claim.chosen names Runner's default.
      const run1 = yield* run(admit())

      yield* declareAgents(run1.id, {
        [noHarnessAgent]: {
          model: 'opus'
        }
      })

      const noHarnessAttemptId = yield* startStep(run1.id, noHarnessAgent, {
        step: 'no-harness',
        deferredName: 'agent_work/no-harness'
      })

      const noHarnessBefore = yield* decodeRecord((yield* attemptOf(noHarnessAttemptId))?.choiceRecordJson)

      expect('harness' in (noHarnessBefore.candidates[0] ?? {})).toBe(false)

      const claimedNoHarness = yield* run(claimStepOf(run1.id, { harnesses: ['claude'] }))

      expect(claimedNoHarness.attempt.id).toBe(noHarnessAttemptId)
      expect((yield* decodeRecord(claimedNoHarness.attempt.choiceRecordJson)).claim?.chosen.harness).toBe('claude')

      // 2. Effort on a Harness that ignores it (opencode) -> effortIgnored: true.
      const run2 = yield* run(admit())

      yield* declareAgents(run2.id, {
        [opencodeAgent]: {
          harness: 'opencode',
          effort: 'high'
        }
      })

      const opencodeAttemptId = yield* startStep(run2.id, opencodeAgent, {
        step: 'opencode-step',
        deferredName: 'agent_work/opencode-step'
      })

      const claimedOpencode = yield* run(claimStepOf(run2.id, { harnesses: ['opencode'] }))

      expect(claimedOpencode.attempt.id).toBe(opencodeAttemptId)
      expect((yield* decodeRecord(claimedOpencode.attempt.choiceRecordJson)).claim?.chosen).toEqual({
        harness: 'opencode',
        effort: 'high',
        effortIgnored: true
      })

      // 3. Pre-KIT-799 attempt with null record stays null across claim.
      const run3 = yield* run(admit())

      yield* declareAgents(run3.id, {
        [noHarnessAgent]: {
          model: 'opus'
        }
      })

      const legacyAttemptId = yield* startStep(run3.id, noHarnessAgent, {
        step: 'legacy',
        deferredName: 'agent_work/legacy'
      })

      yield* run(
        withDb(db =>
          db.update(stepAttempts).set({ choiceRecordJson: null }).where(eq(stepAttempts.id, legacyAttemptId))
        )
      )

      const claimedLegacy = yield* run(claimStepOf(run3.id, { harnesses: ['claude'] }))

      expect(claimedLegacy.attempt.id).toBe(legacyAttemptId)
      expect(claimedLegacy.attempt.choiceRecordJson).toBeNull()
    })
  )

  it.live(
    'KIT-809: applies Workspace then Team rules in position order, shadows Profiles by Team, records revisions and explanation',
    () =>
      Effect.gen(function* () {
        const wsRulesCreated: string[] = []
        const teamRulesCreated: string[] = []
        const wsProfilesCreated: string[] = []
        const teamProfilesCreated: string[] = []
        const userId = `${id}-rule-author`

        const wsOpusName = `opus-${createId().toLowerCase().slice(0, 8)}`
        const wsSolName = `sol-${createId().toLowerCase().slice(0, 8)}`

        const cleanup = run(
          withDb(db =>
            Effect.gen(function* () {
              for (const ruleId of teamRulesCreated)
                yield* deleteAgentRule(db, { workspaceId, teamId }, ruleId, { userId }).pipe(Effect.ignore)

              for (const ruleId of wsRulesCreated)
                yield* deleteAgentRule(db, { workspaceId }, ruleId, { userId }).pipe(Effect.ignore)

              for (const name of teamProfilesCreated)
                yield* deleteModelProfile(db, { workspaceId, teamId }, name, { userId }).pipe(Effect.ignore)

              for (const name of wsProfilesCreated)
                yield* deleteModelProfile(db, { workspaceId }, name, { userId }).pipe(Effect.ignore)
            })
          )
        )

        yield* Effect.gen(function* () {
          const admitted = yield* run(admit())
          const parentId = `parent-${createId()}`
          const childId = `child-${createId()}`

          yield* declareAgents(admitted.id, {
            [parentId]: {
              harness: 'pi',
              model: 'base-model',
              effort: 'medium',
              fallbacks: [{ harness: 'codex', model: 'base-fallback', effort: 'low' }]
            },
            [childId]: {
              extends: parentId,
              model: 'child-model'
            }
          })

          // Workspace Profile (no effort) and Team shadow Profile of the same name (with its own effort).
          const wsOpus = yield* run(
            withDb(db =>
              createModelProfile(
                db,
                { workspaceId },
                { name: wsOpusName, harness: 'claude', model: 'claude-opus-ws', userId }
              )
            )
          )

          wsProfilesCreated.push(wsOpusName)

          const teamOpus = yield* run(
            withDb(db =>
              createModelProfile(
                db,
                { workspaceId, teamId },
                { name: wsOpusName, harness: 'claude', model: 'claude-opus-team', userId }
              )
            )
          )

          teamProfilesCreated.push(wsOpusName)

          const wsSol = yield* run(
            withDb(db =>
              createModelProfile(
                db,
                { workspaceId },
                { name: wsSolName, harness: 'codex', model: 'gpt-6.2-sol', effort: 'low', userId }
              )
            )
          )

          wsProfilesCreated.push(wsSolName)

          expect(wsOpus.profile.id).not.toBe(teamOpus.profile.id)

          // Workspace rule 1 (names wsOpusName — should still expand to Team's shadow Profile!).
          const wsRule1 = yield* run(
            withDb(db =>
              createAgentRule(
                db,
                { workspaceId },
                {
                  match: { agent: parentId },
                  set: {
                    candidates: [
                      wsOpusName,
                      wsSolName,
                      { harness: 'pi', model: 'inline-no-effort' },
                      { harness: 'pi', model: 'inline-with-effort', effort: 'xhigh' }
                    ]
                  },
                  userId
                }
              )
            )
          )

          wsRulesCreated.push(wsRule1.id)

          // Team rule sets effort to 'high' — fills candidates without effort, NEVER overrides 'low' or 'xhigh'.
          const teamRule1 = yield* run(
            withDb(db =>
              createAgentRule(
                db,
                { workspaceId, teamId },
                {
                  match: { agent: parentId, role: 'implementer' },
                  set: { effort: 'high' },
                  userId
                }
              )
            )
          )

          teamRulesCreated.push(teamRule1.id)

          const stepAttemptId = yield* startStep(admitted.id, childId, { role: 'implementer' })
          const row = yield* attemptOf(stepAttemptId)
          const record = yield* decodeRecord(row?.choiceRecordJson)

          expect(record.rules).toEqual([
            { ruleId: wsRule1.id, revision: wsRule1.revision, owner: { workspaceId }, fields: ['candidates'] },
            {
              ruleId: teamRule1.id,
              revision: teamRule1.revision,
              owner: { workspaceId, teamId },
              fields: ['effort']
            }
          ])
          expect(record.profiles).toEqual([
            {
              name: wsOpusName,
              profileId: teamOpus.profile.id,
              revision: teamOpus.profile.revision,
              owner: { workspaceId, teamId }
            },
            {
              name: wsSolName,
              profileId: wsSol.profile.id,
              revision: wsSol.profile.revision,
              owner: { workspaceId }
            }
          ])
          expect(record.candidates).toEqual([
            {
              harness: 'claude',
              model: 'claude-opus-team',
              effort: 'high',
              source: { kind: 'profile', profileId: teamOpus.profile.id, revision: teamOpus.profile.revision }
            },
            {
              harness: 'codex',
              model: 'gpt-6.2-sol',
              effort: 'low',
              source: { kind: 'profile', profileId: wsSol.profile.id, revision: wsSol.profile.revision }
            },
            {
              harness: 'pi',
              model: 'inline-no-effort',
              effort: 'high',
              source: { kind: 'agent_rule', ruleId: wsRule1.id, revision: wsRule1.revision }
            },
            {
              harness: 'pi',
              model: 'inline-with-effort',
              effort: 'xhigh',
              source: { kind: 'agent_rule', ruleId: wsRule1.id, revision: wsRule1.revision }
            }
          ])

          // Verify explanation includes "Rules and Profiles".
          const explanation = explainChoiceRecord({ record })
          const rulesSection = explanation.sections.find(section => section.kind === 'rules_and_profiles')

          expect(rulesSection?.title).toBe('Rules and Profiles')
          expect(rulesSection?.items.length).toBe(4)

          // Verify send-back round preserves rules and profiles via freshChoiceRecord.
          const claimed = yield* run(claimStepOf(admitted.id, { harnesses: ['claude', 'codex', 'pi'] }))

          expect(claimed.attempt.id).toBe(stepAttemptId)
          yield* run(
            withDb(db =>
              db
                .update(stepAttempts)
                .set({ submittedOutputJson: { ok: true } })
                .where(eq(stepAttempts.id, claimed.attempt.id))
            )
          )
          yield* run(withStore(store => store.completeAgentStep(stepLease(claimed), { status: 'completed' })))

          const round2Id = yield* startStep(admitted.id, childId, {
            step: 'build',
            deferredName: 'agent_work/build#2',
            role: 'implementer'
          })

          const round2Record = yield* decodeRecord((yield* attemptOf(round2Id))?.choiceRecordJson)

          expect(round2Record.rules).toEqual(record.rules)
          expect(round2Record.profiles).toEqual(record.profiles)
          expect(round2Record.candidates).toEqual(record.candidates)
          expect('claim' in round2Record).toBe(false)
        }).pipe(Effect.ensuring(cleanup))
      })
  )

  it.live(
    'KIT-809: effort-only rule fills Kit own choice and fallbacks without effort, never overriding fallback effort',
    () =>
      Effect.gen(function* () {
        const userId = `${id}-effort-author`
        const createdRules: string[] = []

        const cleanup = run(
          withDb(db =>
            Effect.forEach(createdRules, ruleId =>
              deleteAgentRule(db, { workspaceId }, ruleId, { userId }).pipe(Effect.ignore)
            )
          )
        )

        yield* Effect.gen(function* () {
          const admitted = yield* run(admit())
          const agentId = `agent-${createId()}`

          yield* declareAgents(admitted.id, {
            [agentId]: {
              harness: 'claude',
              model: 'opus',
              effort: 'medium',
              fallbacks: [{ harness: 'codex', model: 'gpt-6.3-astra', effort: 'low' }, { harness: 'pi' }]
            }
          })

          const rule = yield* run(
            withDb(db =>
              createAgentRule(
                db,
                { workspaceId },
                {
                  match: { agent: agentId },
                  set: { effort: 'xhigh' },
                  userId
                }
              )
            )
          )

          createdRules.push(rule.id)

          const stepAttemptId = yield* startStep(admitted.id, agentId)
          const record = yield* decodeRecord((yield* attemptOf(stepAttemptId))?.choiceRecordJson)

          expect(record.rules).toEqual([
            { ruleId: rule.id, revision: rule.revision, owner: { workspaceId }, fields: ['effort'] }
          ])
          expect('profiles' in record).toBe(false)
          expect(record.candidates).toEqual([
            {
              harness: 'claude',
              model: 'opus',
              effort: 'xhigh',
              source: {
                kind: 'kit_agent',
                kit: (yield* kitInfoOf(admitted.id))?.kitName ?? '',
                agent: agentId,
                fields: { harness: agentId, model: agentId }
              }
            },
            {
              harness: 'codex',
              model: 'gpt-6.3-astra',
              effort: 'low',
              source: {
                kind: 'kit_fallback',
                kit: (yield* kitInfoOf(admitted.id))?.kitName ?? '',
                agent: agentId,
                index: 0
              }
            },
            {
              harness: 'pi',
              effort: 'xhigh',
              source: {
                kind: 'kit_fallback',
                kit: (yield* kitInfoOf(admitted.id))?.kitName ?? '',
                agent: agentId,
                index: 1
              }
            }
          ])
        }).pipe(Effect.ensuring(cleanup))
      })
  )

  it.live('KIT-809: filters unaccepted data-training providers out of rule candidates (ADR-0117 consent gate)', () =>
    Effect.gen(function* () {
      const userId = `${id}-consent-author`
      const createdRules: string[] = []

      const cleanup = run(
        withDb(db =>
          Effect.gen(function* () {
            for (const ruleId of createdRules)
              yield* deleteAgentRule(db, { workspaceId }, ruleId, { userId }).pipe(Effect.ignore)
            yield* db.update(organizations).set({ metadata: null }).where(eq(organizations.id, workspaceId))
          })
        )
      )

      yield* Effect.gen(function* () {
        const admitted = yield* run(admit())
        const agentId = `agent-${createId()}`

        yield* declareAgents(admitted.id, {
          [agentId]: {
            harness: 'claude',
            model: 'sonnet'
          }
        })

        const rule = yield* run(
          withDb(db =>
            createAgentRule(
              db,
              { workspaceId },
              {
                match: { agent: agentId },
                set: {
                  candidates: [
                    { harness: 'opencode', model: 'google-ai-plan/gemini-3-pro' },
                    { harness: 'claude', model: 'opus' }
                  ]
                },
                userId
              }
            )
          )
        )

        createdRules.push(rule.id)

        const stepAttemptId = yield* startStep(admitted.id, agentId)
        const record = yield* decodeRecord((yield* attemptOf(stepAttemptId))?.choiceRecordJson)

        expect(record.candidates).toEqual([
          {
            harness: 'claude',
            model: 'opus',
            source: { kind: 'agent_rule', ruleId: rule.id, revision: rule.revision }
          }
        ])
      }).pipe(Effect.ensuring(cleanup))
    })
  )

  it.live(
    'KIT-809: when all rule candidates are rejected by ADR-0117 and an effort rule also matched, keeps kit_agent provenance with rule effort and marks candidatesDropped',
    () =>
      Effect.gen(function* () {
        const userId = `${id}-consent-fallthrough-author`
        const createdRules: string[] = []

        const cleanup = run(
          withDb(db =>
            Effect.gen(function* () {
              for (const ruleId of createdRules)
                yield* deleteAgentRule(db, { workspaceId }, ruleId, { userId }).pipe(Effect.ignore)
              yield* db.update(organizations).set({ metadata: null }).where(eq(organizations.id, workspaceId))
            })
          )
        )

        yield* Effect.gen(function* () {
          const admitted = yield* run(admit())
          const agentId = `agent-${createId()}`

          yield* declareAgents(admitted.id, {
            [agentId]: {
              harness: 'claude',
              model: 'sonnet',
              effort: 'medium',
              fallbacks: [{ harness: 'pi' }]
            }
          })

          const candidatesRule = yield* run(
            withDb(db =>
              createAgentRule(
                db,
                { workspaceId },
                {
                  match: { agent: agentId },
                  set: {
                    candidates: [{ harness: 'opencode', model: 'google-ai-plan/gemini-3-pro' }]
                  },
                  userId
                }
              )
            )
          )

          createdRules.push(candidatesRule.id)

          const effortRule = yield* run(
            withDb(db =>
              createAgentRule(
                db,
                { workspaceId },
                {
                  match: { agent: agentId },
                  set: { effort: 'high' },
                  userId
                }
              )
            )
          )

          createdRules.push(effortRule.id)

          const stepAttemptId = yield* startStep(admitted.id, agentId)
          const record = yield* decodeRecord((yield* attemptOf(stepAttemptId))?.choiceRecordJson)
          const kitName = (yield* kitInfoOf(admitted.id))?.kitName ?? ''

          expect(record.rules).toEqual([
            {
              ruleId: candidatesRule.id,
              revision: candidatesRule.revision,
              owner: { workspaceId },
              fields: ['candidates'],
              candidatesDropped: true
            },
            {
              ruleId: effortRule.id,
              revision: effortRule.revision,
              owner: { workspaceId },
              fields: ['effort']
            }
          ])
          expect('profiles' in record).toBe(false)
          expect(record.candidates).toEqual([
            {
              harness: 'claude',
              model: 'sonnet',
              effort: 'high',
              source: {
                kind: 'kit_agent',
                kit: kitName,
                agent: agentId,
                fields: { harness: agentId, model: agentId }
              }
            },
            {
              harness: 'pi',
              effort: 'high',
              source: {
                kind: 'kit_fallback',
                kit: kitName,
                agent: agentId,
                index: 0
              }
            }
          ])
        }).pipe(Effect.ensuring(cleanup))
      })
  )

  it('KIT-809: buildChoiceRecord matches ruleCandidates by choice instead of index when a candidate is dropped', () => {
    const record = buildChoiceRecord({
      agentId: 'implementer',
      choices: [{ harness: 'codex', model: 'gpt-6.3-astra', effort: 'high' }],
      ruleCandidates: [
        {
          choice: { harness: 'claude', model: 'opus', effort: 'high' },
          source: { kind: 'profile', profileId: 'prof-dropped', revision: 1 }
        },
        {
          choice: { harness: 'codex', model: 'gpt-6.3-astra', effort: 'high' },
          source: { kind: 'agent_rule', ruleId: 'rule-kept', revision: 2 }
        }
      ]
    })

    expect(record.candidates).toEqual([
      {
        harness: 'codex',
        model: 'gpt-6.3-astra',
        effort: 'high',
        source: { kind: 'agent_rule', ruleId: 'rule-kept', revision: 2 }
      }
    ])
  })

  it.live('KIT-810: applies Agent Rule skills and instruction patches at Step start and records changed fields', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const agentId = `${id}-skills-agent`
      const userId = `${id}-skills-user`
      const skillNames = ['base-skill', 'ws-extra', 'team-extra']

      const wsRulesCreated: string[] = []
      const teamRulesCreated: string[] = []

      const cleanup = run(
        withDb(db =>
          Effect.gen(function* () {
            for (const ruleId of wsRulesCreated) {
              yield* deleteAgentRule(db, { workspaceId }, ruleId, { userId }).pipe(Effect.ignore)
            }

            for (const ruleId of teamRulesCreated) {
              yield* deleteAgentRule(db, { workspaceId, teamId }, ruleId, { userId }).pipe(Effect.ignore)
            }
          })
        )
      )

      return yield* Effect.gen(function* () {
        const archive = encodeJsonStringSync({
          setup: {
            skills: skillNames.map(skill => ({
              name: skill,
              policy: 'recommended',
              source: { kind: 'local_path', path: `skills/${skill}` }
            }))
          },
          files: Object.fromEntries(skillNames.map(skill => [`skills/${skill}/SKILL.md`, { utf8: skill }]))
        })

        const setupBytes = new TextEncoder().encode(archive)
        const setupDigest = digestSha256(setupBytes, 'hex')

        const kitVersionId = yield* declareAgents(admitted.id, {
          [agentId]: {
            harness: 'claude',
            model: 'sonnet',
            effort: 'medium',
            skills: ['base-skill'],
            instructions: 'Intro.\n\n## Rules\n\nBase rule.'
          }
        })

        const kitInfo = yield* kitInfoOf(admitted.id)

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* db
                .insert(kitBundles)
                .values({ digest: setupDigest, bundle: Buffer.from(setupBytes) })
                .onConflictDoNothing()

              yield* db
                .update(kitVersions)
                .set({
                  declarationsJson: sql`jsonb_set(${kitVersions.declarationsJson}, '{carried}', ${encodeJsonStringSync([{ name: kitInfo?.kitName ?? 'fixture', version: '1.0.0', setup: setupDigest, loops: [], agents: [agentId] }])}::jsonb)`
                })
                .where(eq(kitVersions.id, kitVersionId))
            })
          )
        )

        const wsNoop = yield* run(
          withDb(db =>
            createAgentRule(
              db,
              { workspaceId },
              {
                match: { agent: agentId },
                set: { skills: { add: ['base-skill'] } },
                userId
              }
            )
          )
        )

        wsRulesCreated.push(wsNoop.id)

        const wsPatch = yield* run(
          withDb(db =>
            createAgentRule(
              db,
              { workspaceId },
              {
                match: { agent: agentId },
                set: {
                  skills: { add: ['ws-extra'] },
                  instructions: [{ section: '## Rules', mode: 'append', text: 'WS appended rule.' }]
                },
                userId
              }
            )
          )
        )

        wsRulesCreated.push(wsPatch.id)

        const teamPatch = yield* run(
          withDb(db =>
            createAgentRule(
              db,
              { workspaceId, teamId },
              {
                match: { agent: agentId },
                set: {
                  skills: { add: ['team-extra'], remove: ['base-skill'] },
                  instructions: [
                    { section: '## Rules', mode: 'replace', text: 'Team rule.' },
                    { section: '## Extra', mode: 'append', text: 'Added section.' }
                  ]
                },
                userId
              }
            )
          )
        )

        teamRulesCreated.push(teamPatch.id)

        const stepAttemptId = yield* startStep(admitted.id, agentId, {
          step: 'skills-step',
          deferredName: 'agent_work/skills-step'
        })

        const row = yield* attemptOf(stepAttemptId)
        const record = yield* decodeRecord(row?.choiceRecordJson)

        expect(row?.launchJson?.skills).toEqual(['ws-extra', 'team-extra'])
        expect(row?.launchJson?.instructions).toBe('Intro.\n\n## Rules\n\nTeam rule.\n\n## Extra\n\nAdded section.')
        expect(row?.launchJson?.prompt).toContain('Intro.\n\n## Rules\n\nTeam rule.\n\n## Extra\n\nAdded section.')
        expect(record.rules).toEqual([
          {
            ruleId: wsPatch.id,
            revision: wsPatch.revision,
            owner: { workspaceId },
            fields: ['skills', 'instructions']
          },
          {
            ruleId: teamPatch.id,
            revision: teamPatch.revision,
            owner: { workspaceId, teamId },
            fields: ['skills', 'instructions']
          }
        ])

        // Round 2 preserves frozen rule-patched skills and instructions even after the rule is removed.
        const claimed = yield* run(claimStepOf(admitted.id, { harnesses: ['claude'] }))

        expect(claimed.attempt.id).toBe(stepAttemptId)
        yield* run(
          withDb(db =>
            db
              .update(stepAttempts)
              .set({ submittedOutputJson: { ok: true } })
              .where(eq(stepAttempts.id, claimed.attempt.id))
          )
        )
        yield* run(withStore(store => store.completeAgentStep(stepLease(claimed), { status: 'completed' })))
        yield* run(withDb(db => deleteAgentRule(db, { workspaceId, teamId }, teamPatch.id, { userId })))

        const round2Id = yield* startStep(admitted.id, agentId, {
          step: 'skills-step',
          deferredName: 'agent_work/skills-step#2'
        })

        const round2Row = yield* attemptOf(round2Id)
        const round2Record = yield* decodeRecord(round2Row?.choiceRecordJson)

        expect(round2Row?.launchJson?.skills).toEqual(['ws-extra', 'team-extra'])
        expect(round2Row?.launchJson?.instructions).toBe(
          'Intro.\n\n## Rules\n\nTeam rule.\n\n## Extra\n\nAdded section.'
        )
        expect(round2Row?.launchJson?.prompt).toContain(
          'Intro.\n\n## Rules\n\nTeam rule.\n\n## Extra\n\nAdded section.'
        )
        expect(round2Record.rules).toEqual(record.rules)
        expect('claim' in round2Record).toBe(false)
      }).pipe(Effect.ensuring(cleanup))
    })
  )

  it.live(
    'KIT-811: skips missing skill on a flagged rule, still applies effort, and records skippedSkills in Choice Record',
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const agentId = `${id}-missing-skill-agent`
        const userId = `${id}-missing-skill-user`
        const initialSkills = ['base-skill', 'kept-skill', 'removed-skill']
        const laterSkills = ['base-skill', 'kept-skill']
        let createdRuleId: string | undefined

        const cleanup = run(
          withDb(db =>
            createdRuleId === undefined
              ? Effect.void
              : deleteAgentRule(db, { workspaceId }, createdRuleId, { userId }).pipe(Effect.ignore)
          )
        )

        return yield* Effect.gen(function* () {
          const makeSetup = (skills: readonly string[]) => {
            const archive = encodeJsonStringSync({
              setup: {
                skills: skills.map(skill => ({
                  name: skill,
                  policy: 'recommended',
                  source: { kind: 'local_path', path: `skills/${skill}` }
                }))
              },
              files: Object.fromEntries(skills.map(skill => [`skills/${skill}/SKILL.md`, { utf8: skill }]))
            })

            const bytes = new TextEncoder().encode(archive)

            return { bytes, digest: digestSha256(bytes, 'hex') }
          }

          const initialSetup = makeSetup(initialSkills)
          const laterSetup = makeSetup(laterSkills)

          const kitVersionId = yield* declareAgents(admitted.id, {
            [agentId]: {
              harness: 'claude',
              model: 'sonnet',
              effort: 'low',
              skills: ['base-skill']
            }
          })

          const kitInfo = yield* kitInfoOf(admitted.id)

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                yield* db
                  .insert(kitBundles)
                  .values([
                    { digest: initialSetup.digest, bundle: Buffer.from(initialSetup.bytes) },
                    { digest: laterSetup.digest, bundle: Buffer.from(laterSetup.bytes) }
                  ])
                  .onConflictDoNothing()

                yield* db
                  .update(kitVersions)
                  .set({
                    setupDigests: [initialSetup.digest],
                    declarationsJson: sql`jsonb_set(${kitVersions.declarationsJson}, '{carried}', ${encodeJsonStringSync(
                      [
                        {
                          name: kitInfo?.kitName ?? 'fixture',
                          version: '1.0.0',
                          setup: initialSetup.digest,
                          loops: [],
                          agents: [agentId]
                        }
                      ]
                    )}::jsonb)`
                  })
                  .where(eq(kitVersions.id, kitVersionId))
              })
            )
          )

          const rule = yield* run(
            withDb(db =>
              createAgentRule(
                db,
                { workspaceId },
                {
                  match: { agent: agentId },
                  set: {
                    effort: 'xhigh',
                    skills: { add: ['kept-skill', 'removed-skill'] }
                  },
                  userId
                }
              )
            )
          )

          createdRuleId = rule.id

          // Upgrade the Kit setup so 'removed-skill' is no longer provided while 'kept-skill' stays.
          yield* run(
            withDb(db =>
              db
                .update(kitVersions)
                .set({
                  setupDigests: [laterSetup.digest],
                  declarationsJson: sql`jsonb_set(${kitVersions.declarationsJson}, '{carried}', ${encodeJsonStringSync([
                    {
                      name: kitInfo?.kitName ?? 'fixture',
                      version: '1.1.0',
                      setup: laterSetup.digest,
                      loops: [],
                      agents: [agentId]
                    }
                  ])}::jsonb)`
                })
                .where(eq(kitVersions.id, kitVersionId))
            )
          )

          const stepAttemptId = yield* startStep(admitted.id, agentId, {
            step: 'missing-skill-step',
            deferredName: 'agent_work/missing-skill-step'
          })

          const row = yield* attemptOf(stepAttemptId)
          const record = yield* decodeRecord(row?.choiceRecordJson)

          expect(row?.launchJson?.effort).toBe('xhigh')
          expect(row?.launchJson?.skills).toEqual(['base-skill', 'kept-skill'])
          expect(record.rules).toEqual([
            {
              ruleId: rule.id,
              revision: rule.revision,
              owner: { workspaceId },
              fields: ['effort', 'skills'],
              skippedSkills: ['removed-skill']
            }
          ])
        }).pipe(Effect.ensuring(cleanup))
      })
  )

  it.live(
    'KIT-821 worked case: routes Step via area Classifier over work.paths.planned, skips unreferenced Classifiers, and records facts/classifiers/rules',
    () =>
      Effect.gen(function* () {
        const userId = `u-${createId()}`
        const opusName = `opus-${createId().slice(0, 6).toLowerCase()}`
        const neonName = `neon-${createId().slice(0, 6).toLowerCase()}`
        const areaName = `area-${createId().slice(0, 6).toLowerCase()}`
        const unusedName = `unused-${createId().slice(0, 6).toLowerCase()}`
        const createdRuleIds: string[] = []
        const createdClassifierNames: string[] = []
        const createdProfileNames: string[] = []

        const cleanup = Effect.gen(function* () {
          for (const ruleId of createdRuleIds) {
            yield* run(withDb(db => deleteAgentRule(db, { workspaceId }, ruleId, { userId }))).pipe(Effect.ignore)
          }

          for (const name of createdClassifierNames) {
            yield* run(withDb(db => deleteClassifier(db, { workspaceId }, name, { userId }))).pipe(Effect.ignore)
          }

          for (const name of createdProfileNames) {
            yield* run(withDb(db => deleteModelProfile(db, { workspaceId }, name, { userId }))).pipe(Effect.ignore)
          }
        })

        yield* Effect.gen(function* () {
          const admitted = yield* run(admit())
          const taskId = `task-${createId()}`

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                yield* seedTask(db, {
                  id: taskId,
                  workspaceId,
                  teamId,
                  key: 'CR',
                  number: 821,
                  title: 'Frontend layout tweak',
                  plannedPaths: ['apps/web/app/pages/index.vue']
                })
                yield* db.update(runs).set({ taskId }).where(eq(runs.id, admitted.id))
              })
            )
          )

          const agentId = `agent-${createId()}`

          yield* declareAgents(admitted.id, {
            [agentId]: { harness: 'pi', effort: 'medium' }
          })

          const opus = (yield* run(
            withDb(db =>
              createModelProfile(db, { workspaceId }, { name: opusName, harness: 'claude', model: 'opus', userId })
            )
          )).profile

          createdProfileNames.push(opusName)

          yield* run(
            withDb(db =>
              createModelProfile(
                db,
                { workspaceId },
                { name: neonName, harness: 'antigravity', model: 'gemini-4-neon', userId }
              )
            )
          )
          createdProfileNames.push(neonName)

          const area = yield* run(
            withDb(db =>
              createClassifier(
                db,
                { workspaceId },
                {
                  name: areaName,
                  description: 'Area of the repository',
                  cardinality: 'one',
                  tags: [
                    { name: 'frontend', description: 'UI' },
                    { name: 'design', description: 'Design system' },
                    { name: 'backend', description: 'API' },
                    { name: 'systems', description: 'Runtime' },
                    { name: 'devops', description: 'Infra' }
                  ],
                  stages: [
                    { kind: 'human' },
                    {
                      kind: 'static',
                      entries: [
                        { when: { fact: 'work.paths.planned', matchesAny: ['apps/web/**'] }, tags: ['frontend'] },
                        { when: { fact: 'work.paths.planned', matchesAny: ['apps/api/**'] }, tags: ['backend'] }
                      ]
                    }
                  ],
                  userId
                }
              )
            )
          )

          createdClassifierNames.push(areaName)

          // Unrelated Classifier that NO considered rule references — must NOT run or appear in ChoiceRecord.classifiers.
          yield* run(
            withDb(db =>
              createClassifier(
                db,
                { workspaceId },
                {
                  name: unusedName,
                  description: 'Unreferenced classifier',
                  cardinality: 'one',
                  tags: [{ name: 'misc', description: 'Misc' }],
                  stages: [{ kind: 'human' }, { kind: 'static', entries: [] }],
                  userId
                }
              )
            )
          )
          createdClassifierNames.push(unusedName)

          // Two Workspace rules with NO `agent` key.
          const ruleFe = yield* run(
            withDb(db =>
              createAgentRule(
                db,
                { workspaceId },
                {
                  match: { facts: { fact: `tag.${areaName}`, in: ['frontend', 'design'] } },
                  set: { candidates: [opusName] },
                  userId
                }
              )
            )
          )

          createdRuleIds.push(ruleFe.id)

          const ruleBe = yield* run(
            withDb(db =>
              createAgentRule(
                db,
                { workspaceId },
                {
                  match: { facts: { fact: `tag.${areaName}`, in: ['backend', 'systems', 'devops'] } },
                  set: { candidates: [neonName] },
                  userId
                }
              )
            )
          )

          createdRuleIds.push(ruleBe.id)

          const stepAttemptId = yield* startStep(admitted.id, agentId, {
            step: 'worked-case',
            deferredName: 'agent_work/worked-case'
          })

          const row = yield* attemptOf(stepAttemptId)
          const record = yield* decodeRecord(row?.choiceRecordJson)

          expect(record.candidates).toEqual([
            {
              harness: 'claude',
              model: 'opus',
              effort: 'medium',
              source: { kind: 'profile', profileId: opus.id, revision: opus.revision }
            }
          ])
          expect(record.facts).toEqual({
            [`tag.${areaName}`]: { status: 'known', value: 'frontend' }
          })
          expect(record.classifiers).toEqual([
            {
              classifierId: area.id,
              revision: area.revision,
              stage: 'static',
              tags: ['frontend'],
              reasons: [
                { stage: 'human', code: 'no_valid_labels', ignoredLabels: [] },
                {
                  stage: 'static',
                  code: 'entry_matched',
                  entryIndex: 0,
                  tags: ['frontend'],
                  facts: ['work.paths.planned']
                }
              ],
              waitOutcome: 'not_needed'
            }
          ])
          expect(record.rules).toEqual([
            {
              ruleId: ruleFe.id,
              revision: ruleFe.revision,
              owner: { workspaceId },
              fields: ['candidates'],
              matched: true
            },
            { ruleId: ruleBe.id, revision: ruleBe.revision, owner: { workspaceId }, fields: [], matched: false }
          ])

          const explanation = explainChoiceRecord({ record, canReadPaths: true })

          expect(explanation.sections.map(s => s.kind)).toEqual([
            'candidates',
            'rules_and_profiles',
            'conditional_rules',
            'classifiers',
            'facts'
          ])
        }).pipe(Effect.ensuring(cleanup))
      })
  )
})
