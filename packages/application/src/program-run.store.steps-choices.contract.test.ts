import { afterEach, describe, expect, it } from '@effect/vitest'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject } from '@kitman/core/runtime-type'
import { createId, journalFailure, JournalStepFailed, journalSuccess, type AttemptTokens } from '@kitman/core'
import { conversationSessionName } from '@kitman/core/harness-session'
import { currentDate, toDate, toIso, wallClockMillis } from '@kitman/core/time'
import { decodeJsonStringOption, encodeJsonStringSync } from '@kitman/core/json'
import {
  agents,
  runJournalActivities,
  organizations,
  kitVersions,
  notifications,
  questions,
  runnerHarnessHolds,
  runnerReplicas,
  runners,
  runs,
  stepAttempts,
  workUnits
} from '@kitman/db'
import { and, eq, sql } from 'drizzle-orm'
import { testPostgresUrl as postgresUrl } from '@kitman/db/test-postgres'
import { TestFailure } from '@kitman/core/test-failure'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schedule from 'effect/Schedule'
import { JudgeLauncher, JudgeUnlaunchable } from '@kitman/oversight'
import { type ClaimedAgentStep } from './program-run.store'
import { programAgents } from './loop-catalog'
import { judgeLauncherOn } from './oversight'
import { failedRunner } from './program-run/lost-runners'
import { RunService } from './run.service'
import pg from 'pg'
import { contract, createProgramRunHarness, withStore, withOperations, withDb } from './program-run.store.test-support'
import {
  checkpointConversation as checkpointConversationIn,
  fileRow,
  keepSession as keepSessionIn,
  session
} from './program-run.store.steps.test-support'

contract('ProgramRunStore journal against Postgres', () => {
  const h = createProgramRunHarness('steps-choices')

  const {
    id,
    workspaceId,
    teamId,
    runnerId,
    replicaB,
    runtime,
    run,
    reofferEveryExpiredLease,
    admit,
    leaseOf,
    claimRun,
    claimStep,
    claimStepOf,
    stepLease
  } = h

  const keepSession = (claimed: ClaimedAgentStep, bytes: Uint8Array, lease = stepLease(claimed)) =>
    keepSessionIn(workspaceId, claimed, bytes, lease)

  const checkpointConversation = (
    claimed: ClaimedAgentStep,
    conversation: { readonly harness: string; readonly id: string; readonly name: string }
  ) => checkpointConversationIn(workspaceId, claimed, conversation, stepLease(claimed))

  describe('an Agent’s choices', () => {
    /** Declares an Agent on the Run's Kit version, under an id of its own so other tests resolve as before. */
    const declareAgent = (runId: string, agent: JsonObject) =>
      Effect.gen(function* () {
        const agentId = `agent-${createId()}`

        yield* withDb(db =>
          Effect.gen(function* () {
            const [row] = yield* db.select().from(runs).where(eq(runs.id, runId))

            if (row?.kitVersionId == null) return yield* new TestFailure({ message: 'no Kit version' })
            yield* db
              .update(kitVersions)
              .set({
                declarationsJson: sql`jsonb_set(${kitVersions.declarationsJson}, '{agents}', coalesce(${kitVersions.declarationsJson} -> 'agents', '{}'::jsonb) || jsonb_build_object(${agentId}::text, ${encodeJsonStringSync(agent)}::jsonb))`
              })
              .where(eq(kitVersions.id, row.kitVersionId))
          })
        )

        return agentId
      })

    /** A waiting Step of a new Run, launched by an Agent declaring `agent`. */
    const launchAs = (agent: JsonObject, timeoutMillis?: number) =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const agentId = yield* run(declareAgent(admitted.id, agent))
        const lease = leaseOf(yield* run(claimRun(admitted.id)))

        const launched = yield* run(
          withStore(store =>
            store.startAgentStep(lease, {
              step: 'build',
              deferredName: 'agent_work/build',
              role: 'implementer',
              agentId,
              prompt: 'Do build',
              outputSchema: { type: 'object' },
              ...(timeoutMillis === undefined ? undefined : { timeoutMillis })
            })
          )
        )

        yield* run(withStore(store => store.suspend(lease)))

        return { runId: admitted.id, stepAttemptId: launched.stepAttemptId }
      })

    const launchOf = (stepAttemptId: string) =>
      run(
        withDb(db =>
          db.select({ launch: stepAttempts.launchJson }).from(stepAttempts).where(eq(stepAttempts.id, stepAttemptId))
        ).pipe(Effect.map(rows => rows[0]?.launch))
      )

    const listed = (runId: string) => run(RunService.use(service => service.listStepAttempts(runId)))

    const fellBack = {
      harness: 'claude',
      model: 'opus',
      effort: 'high',
      fallbacks: [{ harness: 'codex', model: 'gpt', effort: 'low' }, { harness: 'pi' }]
    }

    it.live('records the Agent’s choices, and launches its first until a Runner claims the Step', () =>
      Effect.gen(function* () {
        const { stepAttemptId } = yield* launchAs(fellBack)

        expect(yield* launchOf(stepAttemptId)).toMatchObject({
          harness: 'claude',
          model: 'opus',
          effort: 'high',
          choices: [
            { harness: 'claude', model: 'opus', effort: 'high' },
            { harness: 'codex', model: 'gpt', effort: 'low' },
            { harness: 'pi', effort: 'high' }
          ]
        })
      })
    )

    it.live('launches the first choice a Runner offers, and shows the ones it skipped', () =>
      Effect.gen(function* () {
        const { runId, stepAttemptId } = yield* launchAs(fellBack)
        const claimed = yield* run(claimStepOf(runId, { harnesses: ['codex', 'pi'] }))

        const skipped = [{ harness: 'claude', model: 'opus', effort: 'high', reason: 'not_on_runner' }]

        expect(claimed.attempt.id).toBe(stepAttemptId)
        expect(claimed.launch).toMatchObject({ harness: 'codex', model: 'gpt', effort: 'low', skipped })
        expect(yield* listed(runId)).toMatchObject([{ id: stepAttemptId, skippedChoices: skipped }])
      })
    )

    it.live('runs a fallback with no effort at the Agent’s, and with no model on the Harness’s own', () =>
      Effect.gen(function* () {
        const { runId } = yield* launchAs(fellBack)
        const claimed = yield* run(claimStepOf(runId, { harnesses: ['pi'] }))

        expect(claimed.launch).toMatchObject({ harness: 'pi', effort: 'high' })
        expect(claimed.launch.model).toBeUndefined()
        expect(claimed.launch.skipped?.map(choice => choice.harness)).toEqual(['claude', 'codex'])
      })
    )

    it.live('skips nothing on a Runner that offers the first choice, and lists no skipped choices', () =>
      Effect.gen(function* () {
        const { runId } = yield* launchAs(fellBack)
        const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

        expect(claimed.launch).toMatchObject({ harness: 'claude', model: 'opus', effort: 'high' })
        expect(claimed.launch.skipped).toBeUndefined()
        expect((yield* listed(runId))[0]?.skippedChoices).toBeUndefined()
      })
    )

    it.live('leaves a Step to another Runner when this one offers none of its choices', () =>
      Effect.gen(function* () {
        const { runId, stepAttemptId } = yield* launchAs(fellBack)

        for (let tries = 0; tries < 20; tries++) {
          const claimed = yield* run(claimStep({ harnesses: ['opencode'] }))

          if (claimed === undefined) break
          expect(claimed.attempt.id).not.toBe(stepAttemptId)
        }

        expect((yield* run(claimStepOf(runId, { harnesses: ['pi'] }))).attempt.id).toBe(stepAttemptId)
      })
    )

    it.live('launches an Agent that names no Harness on the Runner’s default before any fallback', () =>
      Effect.gen(function* () {
        const { runId } = yield* launchAs({ fallbacks: [{ harness: 'pi' }] })
        const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

        expect(claimed.launch).toMatchObject({ harness: 'claude' })
        expect(claimed.launch.skipped).toBeUndefined()
      })
    )

    it.live('takes a fallback on a Runner with no default, and records the first choice as skipped', () =>
      Effect.gen(function* () {
        const { runId } = yield* launchAs({ effort: 'high', fallbacks: [{ harness: 'pi' }] })
        const claimed = yield* run(claimStepOf(runId, { harnesses: ['pi'], noDefaultHarness: true }))

        expect(claimed.launch).toMatchObject({
          harness: 'pi',
          effort: 'high'
        })
        expect(claimed.launch.skipped?.[0]).toMatchObject({
          harness: 'claude',
          effort: 'high',
          reason: 'not_on_runner'
        })
      })
    )

    it.live('chooses again on a retry, keeping nothing of the earlier attempt’s choice', () =>
      Effect.gen(function* () {
        const { runId, stepAttemptId } = yield* launchAs(fellBack)
        const past = toDate(wallClockMillis() - 10 * 60_000)
        const first = yield* run(claimStepOf(runId, { harnesses: ['codex'], now: past }))

        expect(first.launch).toMatchObject({ harness: 'codex', model: 'gpt', effort: 'low' })

        const retry = yield* run(claimStepOf(runId, { harnesses: ['pi'], replica: replicaB }))

        expect(retry.attempt).toMatchObject({ attempt: 2, retryOfAttemptId: stepAttemptId })
        expect(retry.launch).toMatchObject({ harness: 'pi', effort: 'high' })
        expect(retry.launch.model).toBeUndefined()
        expect(retry.launch.skipped?.map(choice => choice.harness)).toEqual(['claude', 'codex'])
      })
    )

    it.live('clears a retry’s skipped choices and ignored effort when it lands on the first choice', () =>
      Effect.gen(function* () {
        const { runId } = yield* launchAs({
          harness: 'claude',
          fallbacks: [{ harness: 'opencode', effort: 'high' }]
        })

        const past = toDate(wallClockMillis() - 10 * 60_000)
        const first = yield* run(claimStepOf(runId, { harnesses: ['opencode'], now: past }))

        expect(first.launch).toMatchObject({ harness: 'opencode', effort: 'high', effortIgnored: true })

        const retry = yield* run(claimStepOf(runId, { harnesses: ['claude'], replica: replicaB }))

        expect(retry.launch.harness).toBe('claude')
        expect(retry.launch.effort).toBeUndefined()
        expect(retry.launch.effortIgnored).toBeUndefined()
        expect(retry.launch.skipped).toBeUndefined()
      })
    )

    it.live('shows a retry waiting for a Runner as its first choice, not the attempt before it', () =>
      Effect.gen(function* () {
        const { runId } = yield* launchAs(fellBack)

        const claimedAt = wallClockMillis() - 2 * 60 * 60_000

        yield* run(claimStepOf(runId, { harnesses: ['pi'], now: toDate(claimedAt) }))

        const secondAttempt = Effect.gen(function* () {
          // Early enough to leave the leases other files' tests are still working with.
          yield* run(withStore(store => store.reofferExpiredLeases(toDate(claimedAt + 60 * 60_000))))

          return (yield* listed(runId)).find(attempt => attempt.attempt === 2)
        })

        // Another suite's worker may hold this re-offer uncommitted, which the sweep here skips.
        const retry = yield* secondAttempt.pipe(
          Effect.filterOrFail(
            attempt => attempt !== undefined,
            () => 'not retried yet'
          ),
          Effect.retry({ times: 20, schedule: Schedule.spaced('50 millis') })
        )

        expect(retry).toMatchObject({ status: 'waiting' })
        expect(retry.skippedChoices).toBeUndefined()
        expect(yield* launchOf(retry.id)).toMatchObject({ harness: 'claude', model: 'opus', effort: 'high' })
      })
    )

    const parkedOn = (stepAttemptRun: string, harnesses: readonly string[]) =>
      Effect.gen(function* () {
        const first = yield* run(claimStepOf(stepAttemptRun, { harnesses }))

        yield* run(withStore(store => store.releaseAgentStep(stepLease(first))))

        return first
      })

    it.live('keeps a released attempt on the fallback it launched, even where its first choice is offered', () =>
      Effect.gen(function* () {
        const { runId, stepAttemptId } = yield* launchAs(fellBack)
        const first = yield* parkedOn(runId, ['codex'])

        for (let tries = 0; tries < 20; tries++) {
          const claimed = yield* run(claimStep({ harnesses: ['claude'], replica: replicaB }))

          if (claimed === undefined) break
          expect(claimed.attempt.id).not.toBe(stepAttemptId)
        }

        const resumed = yield* run(claimStepOf(runId, { harnesses: ['claude', 'codex'], replica: replicaB }))

        expect(resumed.attempt).toMatchObject({ id: stepAttemptId, attempt: 1 })
        expect(resumed.launch).toEqual(first.launch)
        expect(resumed.launch).toMatchObject({ harness: 'codex', model: 'gpt', effort: 'low' })
        expect(resumed.launch.skipped?.map(choice => choice.harness)).toEqual(['claude'])
      })
    )

    it.live('keeps a released attempt of an Agent naming no Harness on the default it launched on', () =>
      Effect.gen(function* () {
        const { runId, stepAttemptId } = yield* launchAs({})

        yield* parkedOn(runId, ['claude'])

        for (let tries = 0; tries < 20; tries++) {
          const claimed = yield* run(claimStep({ harnesses: ['codex'], replica: replicaB }))

          if (claimed === undefined) break
          expect(claimed.attempt.id).not.toBe(stepAttemptId)
        }

        const resumed = yield* run(claimStepOf(runId, { harnesses: ['claude'], replica: replicaB }))

        expect(resumed.attempt.id).toBe(stepAttemptId)
        expect(resumed.launch.harness).toBe('claude')
      })
    )

    it.live('shows a retry after a resume as its first choice, not the attempt that failed', () =>
      Effect.gen(function* () {
        const { runId, stepAttemptId } = yield* launchAs(fellBack)
        const failed = yield* run(claimStepOf(runId, { harnesses: ['pi'] }))

        yield* run(
          withStore(store =>
            store.completeAgentStep(stepLease(failed), { status: 'failed', failureSummary: 'crashed' })
          )
        )

        const woken = yield* run(claimRun(runId))

        yield* run(withStore(store => store.finish(leaseOf(woken), { status: 'failed', failureSummary: 'crashed' })))
        yield* run(withOperations(operations => operations.resume(runId)))

        const retry = (yield* listed(runId)).find(attempt => attempt.attempt === 2)

        expect(retry).toMatchObject({ status: 'waiting', retryOfAttemptId: stepAttemptId })
        expect(retry?.skippedChoices).toBeUndefined()
        expect(yield* launchOf(retry?.id ?? '')).toMatchObject({ harness: 'claude', model: 'opus', effort: 'high' })
      })
    )

    it.live('claims a Step launched before Agents had choices from its own fields', () =>
      Effect.gen(function* () {
        const { runId, stepAttemptId } = yield* launchAs(fellBack)

        yield* run(
          withDb(db =>
            db
              .update(stepAttempts)
              .set({ launchJson: sql`${stepAttempts.launchJson} - 'choices'` })
              .where(eq(stepAttempts.id, stepAttemptId))
          )
        )

        for (let tries = 0; tries < 20; tries++) {
          const claimed = yield* run(claimStep({ harnesses: ['codex', 'pi'] }))

          if (claimed === undefined) break
          expect(claimed.attempt.id).not.toBe(stepAttemptId)
        }

        const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude'] }))

        expect(claimed.attempt.id).toBe(stepAttemptId)
        expect(claimed.launch).toMatchObject({ harness: 'claude', model: 'opus', effort: 'high' })
        expect(claimed.launch.skipped).toBeUndefined()
      })
    )

    /** Launches a Judgement of Run `runId` as its Kit's `judge` Agent declared as `judge`, then removes that Agent. */
    const launchJudgementAs = (runId: string, judge: Parameters<typeof encodeJsonStringSync>[0]) =>
      withDb(db =>
        Effect.gen(function* () {
          const [row] = yield* db.select().from(runs).where(eq(runs.id, runId))

          if (row?.kitVersionId == null) return yield* new TestFailure({ message: 'no Kit version' })

          yield* db
            .update(kitVersions)
            .set({
              declarationsJson: sql`jsonb_set(${kitVersions.declarationsJson}, '{agents}', coalesce(${kitVersions.declarationsJson} -> 'agents', '{}'::jsonb) || jsonb_build_object('judge', ${encodeJsonStringSync(judge)}::jsonb))`
            })
            .where(eq(kitVersions.id, row.kitVersionId))

          return yield* db
            .transaction(tx =>
              Effect.flatMap(JudgeLauncher, launcher =>
                Effect.flatMap(launcher.route(runId), route =>
                  route.launch({
                    judgementId: createId(),
                    instruction: 'Judge it',
                    untrustedEvidence: 'evidence',
                    outputSchema: { type: 'object' }
                  })
                )
              ).pipe(Effect.provide(judgeLauncherOn(tx)))
            )
            .pipe(
              Effect.ensuring(
                db
                  .update(kitVersions)
                  .set({ declarationsJson: sql`${kitVersions.declarationsJson} #- '{agents,judge}'` })
                  .where(eq(kitVersions.id, row.kitVersionId))
                  .pipe(Effect.orDie)
              )
            )
        })
      )

    it.live('launches a Judgement from its Agent’s choices, and a Runner with only a fallback claims it', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        const launched = yield* run(
          launchJudgementAs(admitted.id, {
            harness: 'claude',
            model: 'opus',
            effort: 'high',
            fallbacks: [{ harness: 'pi' }]
          })
        )

        expect(yield* launchOf(launched.stepAttemptId)).toMatchObject({
          harness: 'claude',
          choices: [
            { harness: 'claude', model: 'opus', effort: 'high' },
            { harness: 'pi', effort: 'high' }
          ]
        })

        const claimed = yield* run(claimStepOf(admitted.id, { harnesses: ['pi'] }))

        expect(claimed.attempt.id).toBe(launched.stepAttemptId)
        expect(claimed.launch).toMatchObject({
          harness: 'pi',
          effort: 'high',
          skipped: [{ harness: 'claude', model: 'opus', effort: 'high', reason: 'not_on_runner' }]
        })
        expect(claimed.launch.model).toBeUndefined()
      })
    )

    it.live('launches a tool-less Judgement on its next choice when antigravity, which cannot run one, is first', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        const launched = yield* run(
          launchJudgementAs(admitted.id, { harness: 'antigravity', fallbacks: [{ harness: 'claude' }] })
        )

        const claimed = yield* run(claimStepOf(admitted.id, { harnesses: ['antigravity', 'claude'] }))

        expect(claimed.attempt.id).toBe(launched.stepAttemptId)
        expect(claimed.launch.harness).toBe('claude')
      })
    )

    it.live(
      'claims a tool-less Judgement that names no Harness on the next one when the default, antigravity, is held',
      () =>
        Effect.gen(function* () {
          const admitted = yield* run(admit())
          const model = `model-${createId()}`
          const launched = yield* run(launchJudgementAs(admitted.id, { model }))

          expect((yield* launchOf(launched.stepAttemptId))?.choices).toEqual([
            expect.not.objectContaining({ harness: expect.anything() })
          ])

          yield* run(
            withDb(db =>
              db.insert(runnerHarnessHolds).values({
                runnerId,
                workspaceId,
                harness: 'antigravity',
                model,
                reason: 'out_of_quota',
                until: toDate(wallClockMillis() + 86_400_000)
              })
            )
          )

          const claimed = yield* run(claimStepOf(admitted.id, { harnesses: ['antigravity', 'claude'] })).pipe(
            Effect.ensuring(
              run(
                withDb(db =>
                  db
                    .delete(runnerHarnessHolds)
                    .where(
                      and(eq(runnerHarnessHolds.runnerId, runnerId), eq(runnerHarnessHolds.harness, 'antigravity'))
                    )
                )
              ).pipe(Effect.orDie)
            )
          )

          expect(claimed.attempt.id).toBe(launched.stepAttemptId)
          expect(claimed.launch.harness).toBe('claude')
        })
    )

    it.live(
      'offers a tool-less Judgement that names no Harness to no Runner offering only Harnesses that cannot run it',
      () =>
        Effect.gen(function* () {
          const admitted = yield* run(admit())

          yield* run(launchJudgementAs(admitted.id, { model: `model-${createId()}` }))

          for (let tries = 0; tries < 20; tries++) {
            const claimed = yield* run(claimStep({ harnesses: ['antigravity', 'codex'] }))

            if (claimed === undefined) break
            expect(claimed.run.id).not.toBe(admitted.id)
          }
        })
    )

    it.live('cannot launch a tool-less Judgement no choice can run, naming the Agent rule that chose them', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        const failure = yield* run(
          Effect.flip(
            launchJudgementAs(admitted.id, {
              harness: 'antigravity',
              fallbacks: [{ harness: 'codex', model: 'gpt-6.3-astra' }]
            })
          )
        )

        expect(failure).toBeInstanceOf(JudgeUnlaunchable)
        expect(failure.message).toContain('judge')
        expect(failure.message).toContain('(kit-pin) chose only antigravity, codex/gpt-6.3-astra')
      })
    )

    it.live('launches a Judgement as the platform judge when no Kit declares one', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        const launched = yield* run(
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

        const launch = yield* launchOf(launched.stepAttemptId)

        expect(launch).toMatchObject({
          routing: { role: 'judge', source: 'auto' },
          choices: expect.arrayContaining([{ harness: 'pi', model: 'openai-codex/gpt-6.3-astra', effort: 'medium' }])
        })
        expect(launch?.choices?.map(choice => choice.harness)).not.toContain('antigravity')
        expect(launch?.choices?.every(choice => choice.harness === 'claude' || choice.harness === 'pi')).toBe(true)
      })
    )

    it.live('leaves a designer Step waiting while a Runner holds its every flagship', () =>
      Effect.gen(function* () {
        const { runId, stepAttemptId } = yield* launchAs({ role: 'designer' })
        const flagships = (yield* launchOf(stepAttemptId))?.choices ?? []
        const harnesses = ['claude', 'antigravity', 'codex', 'pi', 'opencode']
        const holdingRunner = `${id}-holding`

        expect(flagships.map(({ harness, model, effort }) => `${harness}/${model} ${effort}`)).toEqual([
          'claude/opus high',
          'antigravity/claude-opus-5-5 high',
          'codex/gpt-6.3-astra high',
          'pi/openai-codex/gpt-6.3-astra high',
          'antigravity/gemini-4-neon high'
        ])

        const until = toDate(wallClockMillis() + 86_400_000)

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              const [runner] = yield* db.select().from(runners).where(eq(runners.id, runnerId))

              if (runner === undefined) return yield* new TestFailure({ message: 'no Runner' })
              yield* db.insert(runners).values({ ...runner, id: holdingRunner })
              yield* db.insert(runnerHarnessHolds).values(
                flagships.map(({ harness = '', model = '' }) => ({
                  runnerId: holdingRunner,
                  workspaceId,
                  harness,
                  model,
                  reason: 'out_of_quota' as const,
                  until
                }))
              )
            })
          )
        )

        for (let tries = 0; tries < 20; tries++) {
          const claimed = yield* run(claimStep({ harnesses, runner: holdingRunner }))

          if (claimed === undefined) break
          expect(claimed.run.id).not.toBe(runId)
        }

        const [waiting] = yield* run(
          withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, stepAttemptId)))
        )

        expect(waiting?.status).toBe('waiting')
      })
    )

    it.live('fails a designer Step when the Workspace’s policy leaves no flagship', () =>
      Effect.gen(function* () {
        const setMetadata = (metadata: string | null) =>
          run(withDb(db => db.update(organizations).set({ metadata }).where(eq(organizations.id, workspaceId))))

        const admitted = yield* run(admit())
        const agentId = yield* run(declareAgent(admitted.id, { role: 'designer' }))
        const lease = leaseOf(yield* run(claimRun(admitted.id)))

        yield* setMetadata(
          encodeJsonStringSync({
            modelRouting: { disabledHarnesses: ['antigravity', 'codex', 'pi'], disabledModels: ['claude/opus'] }
          })
        )

        const failure = yield* run(
          Effect.flip(
            withStore(store =>
              store.startAgentStep(lease, {
                step: 'design',
                deferredName: 'agent_work/design',
                role: 'designer',
                agentId,
                prompt: 'Design it',
                outputSchema: { type: 'object' }
              })
            )
          )
        ).pipe(Effect.ensuring(setMetadata(null)))

        expect(failure).toMatchObject({
          code: 'no_harness_for_step',
          message: expect.stringContaining('no flagship is enabled')
        })
        expect(yield* listed(admitted.id)).toEqual([])
      })
    )

    it.live('resolves declared fallbacks in order, and ignores malformed entries', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        const agentId = yield* run(
          declareAgent(admitted.id, {
            harness: 'claude',
            fallbacks: [
              { harness: 'codex', model: 'gpt', effort: 'low' },
              'pi',
              { model: 'no-harness' },
              { harness: 'pi', effort: 'extreme' },
              { harness: 'pi', model: 3 },
              { harness: 'pi' }
            ]
          })
        )

        const agents = yield* run(withDb(db => programAgents(db, { workspaceId, teamId })))

        expect(agents.find(agent => agent.id === agentId)?.fallbacks).toEqual([
          { harness: 'codex', model: 'gpt', effort: 'low' },
          { harness: 'pi' }
        ])
      })
    )

    describe('a Harness that cannot run', () => {
      afterEach(() =>
        runtime.runPromise(withDb(db => db.delete(runnerHarnessHolds).where(eq(runnerHarnessHolds.runnerId, runnerId))))
      )

      /** A model no other test names, so a hold on it holds back no other test's Step. */
      const ownModel = () => `model-${createId()}`

      const failedToStart = { reason: 'failed_to_start' } as const

      const report = (
        claimed: ClaimedAgentStep,
        harnessHold?: {
          readonly reason: 'out_of_quota' | 'rate_limited' | 'login_refused' | 'failed_to_start'
          readonly until?: string
          readonly scope?: 'step'
        },
        failureSummary = 'herdr-core refused to start the Harness: no such binary',
        tokens?: AttemptTokens
      ) =>
        run(
          withStore(store =>
            store.completeAgentStep(stepLease(claimed), {
              status: 'failed',
              failureSummary,
              ...(harnessHold === undefined ? undefined : { harnessHold }),
              ...(tokens === undefined ? undefined : { tokens })
            })
          )
        )

      const attemptsOf = (runId: string) =>
        run(
          withDb(db =>
            db
              .select()
              .from(stepAttempts)
              .where(and(eq(stepAttempts.runId, runId), eq(stepAttempts.stepKey, 'build')))
              .orderBy(stepAttempts.attempt)
          )
        )

      const holdsOf = (model: string) =>
        run(
          withDb(db =>
            db
              .select()
              .from(runnerHarnessHolds)
              .where(and(eq(runnerHarnessHolds.runnerId, runnerId), eq(runnerHarnessHolds.model, model)))
          )
        )

      const holdUntil = (model: string) =>
        holdsOf(model).pipe(Effect.map(holds => holds.map(hold => hold.until.getTime())))

      /** Claims every Step on offer, failing if one of `runId`'s is among them. */
      const claimNoneOf = (runId: string, harnesses: readonly string[]) =>
        Effect.gen(function* () {
          for (let tries = 0; tries < 20; tries++) {
            const claimed = yield* run(claimStep({ harnesses }))

            if (claimed === undefined) return
            expect(claimed.run.id).not.toBe(runId)
          }
        })

      /** The work signals the Workspace's Runners hear, as they come. */
      const listenForWork = Effect.gen(function* () {
        const [{ database } = { database: '' }] = (yield* run(
          withDb(db => db.execute<{ readonly database: string }>(sql`select current_database() as database`))
        )).rows

        const url = new URL(postgresUrl ?? 'postgres://unused')
        url.pathname = `/${database}`

        const client = yield* Effect.acquireRelease(
          Effect.promise(() => {
            const connecting = new pg.Client({ connectionString: url.toString() })

            return connecting
              .connect()
              .then(() => connecting.query('LISTEN kitman_work_signal_fanout'))
              .then(() => connecting)
          }),
          connected => Effect.promise(() => connected.end())
        )

        const signals: JsonObject[] = []

        client.on('notification', message => {
          const signal = Option.getOrUndefined(decodeJsonStringOption(message.payload ?? 'null'))

          if (RuntimeType.isJsonObject(signal) && signal.workspaceId === workspaceId) signals.push(signal)
        })

        return signals
      })

      /** Has the Runner report `harnesses`. */
      const offers = (harnesses: readonly string[]) =>
        run(
          withDb(db =>
            db
              .update(runners)
              .set({
                capabilitiesJson: sql`${runners.capabilitiesJson} || ${encodeJsonStringSync({ harnesses })}::jsonb`
              })
              .where(eq(runners.id, runnerId))
          )
        )

      it.live('holds a Harness that failed to start, and starts the Step again on its next choice', () =>
        Effect.gen(function* () {
          const model = ownModel()

          const { runId, stepAttemptId } = yield* launchAs({
            harness: 'claude',
            model,
            fallbacks: [{ harness: 'pi', model }]
          })

          const first = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

          expect(first.launch).toMatchObject({ harness: 'claude', model })
          yield* report(first, failedToStart)

          const [hold] = yield* holdsOf(model)

          expect(hold).toMatchObject({ harness: 'claude', model, reason: 'failed_to_start', workspaceId })
          const until = hold?.until.toISOString() ?? ''
          expect(Math.abs((hold?.until.getTime() ?? 0) - wallClockMillis() - 30 * 60_000)).toBeLessThan(60_000)

          const [failed, retried] = yield* attemptsOf(runId)

          expect(failed).toMatchObject({ id: stepAttemptId, status: 'failed' })
          expect(failed?.failureSummary).toContain(`claude with model ${model} failed to start`)
          expect(failed?.failureSummary).toContain(until)
          expect(retried).toMatchObject({ attempt: 2, status: 'waiting', retryOfAttemptId: stepAttemptId })

          const [admitted] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, runId))))

          expect(admitted?.status).toBe('running')

          const second = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))
          const skipped = [{ harness: 'claude', model, reason: 'failed_to_start', until }]

          expect(second.attempt).toMatchObject({ attempt: 2 })
          expect(second.launch).toMatchObject({ harness: 'pi', model, skipped })
          expect((yield* listed(runId)).find(attempt => attempt.attempt === 2)?.skippedChoices).toEqual(skipped)
        })
      )

      it.live('starts a Step again without holding its Harness when another session of it runs on the Runner', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const live = yield* launchAs({ harness: 'claude', model })
          const slow = yield* launchAs({ harness: 'claude', model })

          yield* run(claimStepOf(live.runId, { harnesses: ['claude'] }))
          yield* report(yield* run(claimStepOf(slow.runId, { harnesses: ['claude'] })), failedToStart)

          expect(yield* holdsOf(model)).toEqual([])
          const [failed, retried] = yield* attemptsOf(slow.runId)

          expect(failed?.failureSummary).toContain('claude was slow to start while another of its sessions ran')
          expect(retried).toMatchObject({ attempt: 2, status: 'waiting', retryOfAttemptId: slow.stepAttemptId })
          expect((yield* run(claimStepOf(slow.runId, { harnesses: ['claude'] }))).launch).toMatchObject({
            harness: 'claude',
            model
          })
        })
      )

      it.live('keeps the Step’s time budget and what its Harnesses did in a round that sends its Output back', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const fallback = { harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] }
          const { runId } = yield* launchAs(fallback, 60 * 60_000)

          yield* report(
            yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] })),
            { ...failedToStart, scope: 'step' },
            'codex stopped at its sign-in screen'
          )

          const submitting = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

          yield* run(
            withDb(db =>
              db
                .update(stepAttempts)
                .set({
                  submittedOutputJson: {},
                  launchJson: sql`${stepAttempts.launchJson} || '{"loginRestarts": 2, "slowStarts": 1}'::jsonb`
                })
                .where(eq(stepAttempts.id, submitting.attempt.id))
            )
          )
          yield* run(withStore(store => store.completeAgentStep(stepLease(submitting), { status: 'completed' })))

          const lease = leaseOf(yield* run(claimRun(runId)))

          yield* run(
            withStore(store =>
              store.startAgentStep(lease, {
                step: 'build',
                deferredName: 'agent_work#2/build',
                role: 'implementer',
                agentId: submitting.launch.agentId,
                prompt: 'Do build again',
                outputSchema: { type: 'object' },
                timeoutMillis: 60 * 60_000
              })
            )
          )
          yield* run(withStore(store => store.suspend(lease)))

          const [first, , sentBack] = yield* attemptsOf(runId)

          expect(sentBack?.deadlineAt).toEqual(first?.deadlineAt)
          expect(sentBack?.launchJson).toMatchObject({
            failedToStart: [{ harness: 'claude', model }],
            loginRestarts: 2,
            slowStarts: 1
          })

          const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

          expect(claimed.launch).toMatchObject({ harness: 'pi', model, prompt: expect.stringContaining('again') })
          expect(claimed.attempt.deadlineAt).toEqual(first?.deadlineAt)
        })
      )

      it.live('counts slow starts, not attempts, before a slow start holds the Harness', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const live = yield* launchAs({ harness: 'claude', model })
          const slow = yield* launchAs({ harness: 'claude', model })

          yield* run(claimStepOf(live.runId, { harnesses: ['claude'] }))
          yield* run(
            withDb(db => db.update(stepAttempts).set({ attempt: 7 }).where(eq(stepAttempts.id, slow.stepAttemptId)))
          )

          for (let started = 0; started < 2; started++) {
            yield* report(yield* run(claimStepOf(slow.runId, { harnesses: ['claude'] })), failedToStart)
            expect(yield* holdsOf(model)).toEqual([])
          }

          yield* report(yield* run(claimStepOf(slow.runId, { harnesses: ['claude'] })), failedToStart)
          expect(yield* holdsOf(model)).toHaveLength(1)
        })
      )

      it.live('passes over a choice that failed to start for the Step’s own reason, for that Step only', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const agent = { harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] }
          const { runId, stepAttemptId } = yield* launchAs(agent)

          yield* report(
            yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] })),
            { ...failedToStart, scope: 'step' },
            'codex stopped at its sign-in screen'
          )

          expect(yield* holdsOf(model)).toEqual([])
          const [failed, retried] = yield* attemptsOf(runId)

          expect(failed).toMatchObject({ id: stepAttemptId, status: 'failed' })
          expect(failed?.failureSummary).toBe(
            `claude with model ${model} failed to start for this Step, so the Step passes it over: codex stopped at its sign-in screen`
          )
          expect(retried).toMatchObject({ attempt: 2, status: 'waiting', retryOfAttemptId: stepAttemptId })

          const skipped = [{ harness: 'claude', model, reason: 'failed_to_start' }]
          const second = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

          expect(second.attempt).toMatchObject({ attempt: 2 })
          expect(second.launch).toMatchObject({ harness: 'pi', model, skipped })
          expect((yield* listed(runId)).find(attempt => attempt.attempt === 2)?.skippedChoices).toEqual(skipped)

          const other = yield* launchAs(agent)
          const unaffected = yield* run(claimStepOf(other.runId, { harnesses: ['claude', 'pi'] }))

          expect(unaffected.launch).toMatchObject({ harness: 'claude', model })
          expect(unaffected.launch.skipped).toBeUndefined()
        })
      )

      it.live('fails the Step once every choice failed to start for its own reason', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const alone = yield* launchAs({ harness: 'claude', model })

          yield* report(yield* run(claimStepOf(alone.runId, { harnesses: ['claude'] })), {
            ...failedToStart,
            scope: 'step'
          })

          expect((yield* attemptsOf(alone.runId)).map(attempt => attempt.status)).toEqual(['failed'])

          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] })
          const stepOnly = { ...failedToStart, scope: 'step' } as const

          yield* report(yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] })), stepOnly)
          yield* report(yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] })), stepOnly)

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed'])
          expect(attempts[1]?.failureSummary).toContain(`pi with model ${model} failed to start for this Step`)
          expect(yield* holdsOf(model)).toEqual([])
        })
      )

      it.live('keeps a held attempt summary within what a StepAttempt holds', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] })
          const first = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

          yield* report(first, { reason: 'out_of_quota' }, 'x'.repeat(4000))

          const [failed] = yield* attemptsOf(runId)

          expect(failed?.failureSummary).toHaveLength(4000)
          expect(failed?.failureSummary).toContain('is out of quota')
          expect((yield* listed(runId)).find(attempt => attempt.attempt === 1)?.failureSummary).toHaveLength(4000)
        })
      )

      it.live('moves a Pi out of quota to Claude, and fails the Step with the provider’s error once none is left', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'pi', model, fallbacks: [{ harness: 'claude', model }] })
          const harnesses = ['pi', 'claude']

          yield* run(
            withDb(db =>
              db
                .insert(runJournalActivities)
                .values({ runId, name: 'agent_work/build', attempt: 1, exitJson: journalSuccess(null) })
            )
          )
          const first = yield* run(claimStepOf(runId, { harnesses }))

          expect(first.launch).toMatchObject({ harness: 'pi', model })
          yield* report(first, { reason: 'out_of_quota' }, 'Codex error: The usage limit has been reached')

          const second = yield* run(claimStepOf(runId, { harnesses }))

          expect(second.attempt).toMatchObject({ attempt: 2 })
          expect(second.launch).toMatchObject({
            harness: 'claude',
            model,
            skipped: [{ harness: 'pi', model, reason: 'out_of_quota' }]
          })
          yield* report(second, { reason: 'out_of_quota' }, 'You’ve hit your weekly limit')

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed'])
          expect(attempts[0]?.failureSummary).toContain('Codex error: The usage limit has been reached')
          expect(attempts[1]?.failureSummary).toContain('You’ve hit your weekly limit')
        })
      )

      it.live(
        'shows the Step a Runner moved to a fallback with what it ran on and why, and each attempt’s own tokens',
        () =>
          Effect.gen(function* () {
            const model = ownModel()

            const others = [
              { harness: 'claude', model },
              { harness: 'codex', model }
            ]

            const { runId } = yield* launchAs({ harness: 'pi', model, fallbacks: others })
            const harnesses = ['pi', 'claude', 'codex']

            yield* run(
              withDb(db =>
                db
                  .insert(runJournalActivities)
                  .values({ runId, name: 'agent_work/build', attempt: 1, exitJson: journalSuccess(null) })
              )
            )

            const show = () =>
              Effect.map(run(withOperations(operations => operations.show(runId))), shown => ({
                step: shown.steps.find(step => step.name === 'build'),
                node: shown.graph.columns.flat().find(node => node.name === 'build'),
                tokens: shown.tokens
              }))

            const first = yield* run(claimStepOf(runId, { harnesses }))
            const onFirst = yield* show()

            expect(onFirst.step).toBeDefined()
            expect(onFirst.step?.fallback).toBeUndefined()
            expect(onFirst.node).toBeDefined()
            expect(onFirst.node?.fallback).toBeUndefined()

            const spent = { input: 100, output: 10, cached: 1_000 }

            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(first), {
                  status: 'failed',
                  failureSummary: 'Codex error: The usage limit has been reached',
                  harnessHold: { reason: 'out_of_quota' },
                  tokens: spent
                })
              )
            )

            const waiting = yield* show()

            expect(waiting.step?.attempts.map(attempt => attempt.tokens)).toEqual([spent, undefined])
            expect(waiting.step?.fallback).toBeUndefined()

            const second = yield* run(claimStepOf(runId, { harnesses }))

            const fallback = {
              harness: 'claude',
              model,
              firstChoice: { harness: 'pi', model, reason: 'out_of_quota' }
            }

            // A claim alone is no sign that its Harness started.
            const claimedOnly = yield* show()

            expect(claimedOnly.step).toBeDefined()
            expect(claimedOnly.step?.fallback).toBeUndefined()
            expect(claimedOnly.tokens).toEqual(spent)

            yield* report(second, { reason: 'rate_limited' }, 'Too many requests', 'none')

            const waitingAgain = yield* show()

            expect(waitingAgain.step?.attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed', 'waiting'])
            expect(waitingAgain.step?.fallback).toMatchObject(fallback)
            expect(waitingAgain.node?.fallback).toMatchObject(fallback)

            const third = yield* run(claimStepOf(runId, { harnesses }))

            expect((yield* show()).step?.fallback).toMatchObject(fallback)

            yield* run(withStore(store => store.releaseAgentStep(stepLease(third), 'none')))

            const movedAgain = yield* show()

            expect(movedAgain.step?.fallback).toMatchObject({ ...fallback, harness: 'codex' })
            expect(movedAgain.node?.fallback).toMatchObject({ ...fallback, harness: 'codex' })
          })
      )

      const hour = 60 * 60_000
      const inMillis = (millis: number) => toDate(wallClockMillis() + millis)

      /** Its build Step's activity puts the Step's node on the graph. */
      const launchOnPiThenClaude = (model: string) =>
        Effect.gen(function* () {
          const { runId } = yield* launchAs({ harness: 'pi', model, fallbacks: [{ harness: 'claude', model }] })

          yield* run(
            withDb(db =>
              db
                .insert(runJournalActivities)
                .values({ runId, name: 'agent_work/build', attempt: 1, exitJson: journalSuccess(null) })
            )
          )

          const shownBuild = () =>
            Effect.map(run(withOperations(operations => operations.show(runId))), shown => ({
              step: shown.steps.find(step => step.name === 'build'),
              node: shown.graph.columns.flat().find(node => node.name === 'build')
            }))

          return { runId, shownBuild }
        })

      it.live.each([
        { title: 'while its retry waits', scope: undefined },
        { title: 'once the Step failed with no choice left', scope: 'step' as const }
      ])('does not mark a Step on a fallback whose Harness failed to start, $title', ({ scope }) =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId, shownBuild } = yield* launchOnPiThenClaude(model)
          const harnesses = ['pi', 'claude']

          const first = yield* run(claimStepOf(runId, { harnesses }))
          yield* report(first, { reason: 'out_of_quota', until: inMillis(hour).toISOString() }, 'Out of quota')

          const second = yield* run(claimStepOf(runId, { harnesses }))
          expect(second.attempt.launchJson?.harness).toBe('claude')
          yield* report(second, { ...failedToStart, ...(scope === undefined ? undefined : { scope }) })

          const { step, node } = yield* shownBuild()

          expect(step).toBeDefined()
          expect(step?.fallback).toBeUndefined()
          expect(node).toBeDefined()
          expect(node?.fallback).toBeUndefined()
        })
      )

      it.live('marks no fallback whose lease was given back before its Harness started', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId, shownBuild } = yield* launchOnPiThenClaude(model)
          const harnesses = ['pi', 'claude']

          const first = yield* run(claimStepOf(runId, { harnesses }))
          yield* report(first, { reason: 'out_of_quota', until: inMillis(hour).toISOString() }, 'Out of quota')

          const preparing = yield* run(claimStepOf(runId, { harnesses }))
          yield* run(withStore(store => store.releaseAgentStep(stepLease(preparing))))

          const { step, node } = yield* shownBuild()

          expect(step).toBeDefined()
          expect(step?.fallback).toBeUndefined()
          expect(node).toBeDefined()
          expect(node?.fallback).toBeUndefined()
        })
      )

      it.live('keeps the mark of a fallback that ran when a later lease of its attempt failed to start', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId, shownBuild } = yield* launchOnPiThenClaude(model)
          const harnesses = ['pi', 'claude']

          const first = yield* run(claimStepOf(runId, { harnesses }))
          yield* report(first, { reason: 'out_of_quota', until: inMillis(hour).toISOString() }, 'Out of quota')

          const ran = yield* run(claimStepOf(runId, { harnesses }))
          yield* run(withStore(store => store.releaseAgentStep(stepLease(ran), { input: 10, output: 1, cached: 0 })))

          const resumed = yield* run(claimStepOf(runId, { harnesses }))
          expect(resumed.attempt.id).toBe(ran.attempt.id)
          yield* report(resumed, { ...failedToStart, scope: 'step' })

          const fallback = { harness: 'claude', model, firstChoice: { harness: 'pi', model, reason: 'out_of_quota' } }
          const { step, node } = yield* shownBuild()

          expect(step?.fallback).toMatchObject(fallback)
          expect(node?.fallback).toMatchObject(fallback)
        })
      )

      it.live('keeps the mark of a fallback whose Harness ran with nothing to report before a later lease failed', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId, shownBuild } = yield* launchOnPiThenClaude(model)
          const harnesses = ['pi', 'claude']

          const first = yield* run(claimStepOf(runId, { harnesses }))
          yield* report(first, { reason: 'out_of_quota', until: inMillis(hour).toISOString() }, 'Out of quota')

          const ran = yield* run(claimStepOf(runId, { harnesses }))
          yield* run(withStore(store => store.releaseAgentStep(stepLease(ran), 'none')))

          const resumed = yield* run(claimStepOf(runId, { harnesses }))
          expect(resumed.attempt.id).toBe(ran.attempt.id)
          yield* report(resumed, { ...failedToStart, scope: 'step' })

          const fallback = { harness: 'claude', model, firstChoice: { harness: 'pi', model, reason: 'out_of_quota' } }
          const { step, node } = yield* shownBuild()

          expect(step?.fallback).toMatchObject(fallback)
          expect(node?.fallback).toMatchObject(fallback)
        })
      )

      it.live('does not mark a fallback that failed to start on a session it restored', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId, shownBuild } = yield* launchOnPiThenClaude(model)
          const harnesses = ['pi', 'claude']

          const first = yield* run(claimStepOf(runId, { harnesses }))
          yield* report(first, { reason: 'out_of_quota', until: inMillis(hour).toISOString() }, 'Out of quota')

          const restoring = yield* run(claimStepOf(runId, { harnesses }))
          const file = yield* run(keepSession(restoring, yield* session('restored')))

          yield* run(
            withStore(store =>
              store.recordCheckpoint(stepLease(restoring), {
                revision: 'rev-1',
                session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl', fileId: file.id }
              })
            )
          )
          yield* report(restoring, { ...failedToStart, scope: 'step' })

          const { step, node } = yield* shownBuild()

          expect(step).toBeDefined()
          expect(step?.fallback).toBeUndefined()
          expect(node).toBeDefined()
          expect(node?.fallback).toBeUndefined()
        })
      )

      it.live('marks a fallback as soon as its Runner says the Harness started, before it reports anything', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId, shownBuild } = yield* launchOnPiThenClaude(model)
          const harnesses = ['pi', 'claude']

          const first = yield* run(claimStepOf(runId, { harnesses }))
          yield* report(first, { reason: 'out_of_quota', until: inMillis(hour).toISOString() }, 'Out of quota')

          const second = yield* run(claimStepOf(runId, { harnesses }))
          yield* run(withStore(store => store.heartbeatAgentStep(stepLease(second))))

          const preparing = yield* shownBuild()

          expect(preparing.step).toBeDefined()
          expect(preparing.step?.fallback).toBeUndefined()

          yield* run(withStore(store => store.heartbeatAgentStep(stepLease(second), undefined, {})))

          const fallback = { harness: 'claude', model, firstChoice: { harness: 'pi', model, reason: 'out_of_quota' } }
          const started = yield* shownBuild()

          expect(started.step?.fallback).toMatchObject(fallback)
          expect(started.node?.fallback).toMatchObject(fallback)
          expect(started.node?.agent).not.toHaveProperty('sandbox')
        })
      )

      it.live('shows what its Runner says the Harness runs in, also when another lease of the attempt starts it', () =>
        Effect.gen(function* () {
          const { runId, shownBuild } = yield* launchOnPiThenClaude(ownModel())
          const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude'] }))

          for (const ranIn of ['srt', 'vm'] as const) {
            yield* run(withStore(store => store.heartbeatAgentStep(stepLease(claimed), undefined, { ranIn })))
            expect((yield* shownBuild()).node?.agent).toMatchObject({ harness: 'claude', sandbox: ranIn })
          }

          const says = (ranIn: 'srt' | 'vm') =>
            run(
              withStore(store => store.heartbeatAgentStep(stepLease(claimed), undefined, { ranIn, wayIn: 'api_key' }))
            )

          yield* says('vm')
          expect((yield* shownBuild()).node?.agent).toMatchObject({ wayIn: 'api_key' })
          yield* says('srt')
          expect((yield* shownBuild()).node?.agent).not.toHaveProperty('wayIn')
        })
      )

      it.live('marks a fallback that submitted its Output before Kitman recorded that its Harness ran', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId, shownBuild } = yield* launchOnPiThenClaude(model)
          const harnesses = ['pi', 'claude']

          const first = yield* run(claimStepOf(runId, { harnesses }))
          yield* report(first, { reason: 'out_of_quota', until: inMillis(hour).toISOString() }, 'Out of quota')

          const second = yield* run(claimStepOf(runId, { harnesses }))

          const accepted = (output: JsonObject, deferredName?: string) =>
            run(
              withDb(db =>
                db
                  .update(stepAttempts)
                  .set({ submittedOutputJson: output, ...(deferredName === undefined ? undefined : { deferredName }) })
                  .where(eq(stepAttempts.id, second.attempt.id))
              )
            )

          yield* accepted({ summary: 'Built' })

          const fallback = { harness: 'claude', model, firstChoice: { harness: 'pi', model, reason: 'out_of_quota' } }
          const submitted = yield* shownBuild()

          expect(submitted.step?.fallback).toMatchObject(fallback)
          expect(submitted.node?.fallback).toMatchObject(fallback)

          // The Runner runs no agent for a base sync its merge left up to date.
          yield* accepted({ status: 'up_to_date' }, 'sync/build')

          const synced = yield* shownBuild()

          expect(synced.step).toBeDefined()
          expect(synced.step?.fallback).toBeUndefined()
        })
      )

      /** Brings the Run's quota resets, and the Runner's holds on `model`, `millis` closer, as if that long had passed. */
      const passTime = (runId: string, model: string, millis: number) =>
        Effect.gen(function* () {
          const earlier = (until: string) => toIso(toDate(toDate(until).getTime() - millis))
          const waiting = (yield* attemptsOf(runId)).at(-1)
          const launch = waiting?.launchJson

          if (waiting === undefined || launch === null || launch === undefined)
            return yield* Effect.die(`no launch for ${runId}`)

          const cannotServe = (launch.cannotServe ?? []).map(refused =>
            refused.until === undefined ? refused : { ...refused, until: earlier(refused.until) }
          )

          yield* run(
            withDb(db =>
              db
                .update(stepAttempts)
                .set({ launchJson: { ...launch, cannotServe } })
                .where(eq(stepAttempts.id, waiting.id))
            )
          )
          yield* run(
            withDb(db =>
              db
                .update(workUnits)
                .set({ wakeAt: sql`${workUnits.wakeAt} - make_interval(secs => ${millis / 1000})` })
                .where(eq(workUnits.id, waiting.id))
            )
          )

          for (const hold of yield* holdsOf(model))
            yield* run(
              withDb(db =>
                db
                  .update(runnerHarnessHolds)
                  .set({
                    until: toDate(hold.until.getTime() - millis),
                    quotaResetsAt: hold.quotaResetsAt === null ? null : toDate(hold.quotaResetsAt.getTime() - millis)
                  })
                  .where(
                    and(
                      eq(runnerHarnessHolds.runnerId, runnerId),
                      eq(runnerHarnessHolds.model, model),
                      eq(runnerHarnessHolds.harness, hold.harness)
                    )
                  )
              )
            )
        })

      it.live('waits for the earliest known reset once every choice is out of quota, and retries that choice', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] })
          const harnesses = ['claude', 'pi']
          const reset = inMillis(hour)

          yield* report(
            yield* run(claimStepOf(runId, { harnesses })),
            { reason: 'out_of_quota', until: toIso(reset) },
            'You’ve hit your 5-hour limit'
          )
          yield* report(
            yield* run(claimStepOf(runId, { harnesses })),
            { reason: 'out_of_quota' },
            'Codex error: The usage limit has been reached'
          )

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed', 'waiting'])
          expect(attempts[1]?.failureSummary).toBe(
            `pi with model ${model} is out of quota and the Agent has no other choice left, so the Step waits until ${reset.toISOString()} and tries again: Codex error: The usage limit has been reached`
          )
          yield* claimNoneOf(runId, harnesses)

          yield* passTime(runId, model, hour + 1000)
          const retried = yield* run(claimStepOf(runId, { harnesses }))

          expect(retried.attempt.attempt).toBe(3)
          expect(retried.launch).toMatchObject({ harness: 'claude', model })
          expect(retried.launch.skipped).toBeUndefined()
        })
      )

      it.live(
        'waits for a Harness out of quota whose reset is the last one reported, whatever other choices failed on',
        () =>
          Effect.gen(function* () {
            const model = ownModel()
            const { runId } = yield* launchAs({ harness: 'pi', model, fallbacks: [{ harness: 'claude', model }] })
            const harnesses = ['pi', 'claude']
            const reset = inMillis(hour)

            yield* report(yield* run(claimStepOf(runId, { harnesses })), { reason: 'login_refused', scope: 'step' })
            yield* report(yield* run(claimStepOf(runId, { harnesses })), {
              reason: 'out_of_quota',
              scope: 'step',
              until: toIso(reset)
            })

            expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'failed', 'waiting'])
            expect(yield* holdsOf(model)).toEqual([])
            yield* claimNoneOf(runId, harnesses)

            yield* passTime(runId, model, hour + 1000)
            const retried = yield* run(claimStepOf(runId, { harnesses }))

            expect(retried.launch).toMatchObject({
              harness: 'claude',
              model,
              skipped: [{ harness: 'pi', model, reason: 'login_refused' }]
            })
          })
      )

      it.live('retries a choice that names no Harness at its reset, though a fallback of the same model has none', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ model, fallbacks: [{ harness: 'pi', model }] })
          const harnesses = ['claude', 'pi']
          const reset = inMillis(hour).toISOString()

          yield* report(yield* run(claimStepOf(runId, { harnesses })), { reason: 'out_of_quota', until: reset })
          yield* report(yield* run(claimStepOf(runId, { harnesses })), { reason: 'out_of_quota' })

          expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'failed', 'waiting'])
          yield* claimNoneOf(runId, harnesses)
          yield* passTime(runId, model, hour + 1000)
          // Another Runner's default Harness is not the one whose quota reset.
          yield* claimNoneOf(runId, ['codex', 'pi'])
          const retried = yield* run(claimStepOf(runId, { harnesses }))

          expect(retried.launch).toMatchObject({ harness: 'claude', model })
          expect(retried.launch.skipped).toBeUndefined()
        })
      )

      it.live('goes back to a choice with no Harness whose quota reset while its fallback ran', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ model, fallbacks: [{ harness: 'pi', model }] })
          const harnesses = ['claude', 'pi']

          yield* report(yield* run(claimStepOf(runId, { harnesses })), {
            reason: 'out_of_quota',
            until: toIso(inMillis(hour))
          })
          const fallback = yield* run(claimStepOf(runId, { harnesses }))

          yield* passTime(runId, model, hour + 1000)
          yield* report(fallback, { reason: 'out_of_quota' })

          expect((yield* run(claimStepOf(runId, { harnesses }))).launch.harness).toBe('claude')
        })
      )

      it.live('marks a fallback that stands in for a first choice on the Runner’s default it duplicates', () =>
        Effect.gen(function* () {
          const model = ownModel()

          const { runId } = yield* launchAs({
            model,
            effort: 'high',
            fallbacks: [
              { harness: 'claude', model },
              { harness: 'pi', model, effort: 'low' }
            ]
          })

          const harnesses = ['pi', 'claude']

          yield* run(
            withDb(db =>
              db
                .insert(runJournalActivities)
                .values({ runId, name: 'agent_work/build', attempt: 1, exitJson: journalSuccess(null) })
            )
          )
          const first = yield* run(claimStepOf(runId, { harnesses }))

          expect(first.launch).toMatchObject({ harness: 'pi', model })
          yield* report(first, { reason: 'out_of_quota', until: inMillis(hour).toISOString() })

          const second = yield* run(claimStepOf(runId, { harnesses }))

          expect(second.launch).toMatchObject({ harness: 'claude', model })
          expect(second.launch.skipped).toBeUndefined()
          yield* report(second, { reason: 'out_of_quota' }, 'Out of quota', 'none')

          const shown = yield* run(withOperations(operations => operations.show(runId)))
          const firstChoice = { harness: 'pi', model, effort: 'high', reason: 'out_of_quota' }

          expect(shown.steps.find(step => step.name === 'build')?.fallback).toMatchObject({
            harness: 'claude',
            model,
            firstChoice
          })
          yield* passTime(runId, model, hour + 1000)

          const third = yield* run(claimStepOf(runId, { harnesses }))

          expect(third.launch).toMatchObject({ harness: 'pi', model, effort: 'low' })
          yield* run(withStore(store => store.releaseAgentStep(stepLease(third), 'none')))

          const node = (yield* run(withOperations(operations => operations.show(runId)))).graph.columns
            .flat()
            .find(each => each.name === 'build')

          expect(node?.fallback).toMatchObject({ harness: 'pi', model, effort: 'low', firstChoice })
        })
      )

      it.live('names the model a fallback’s Harness ran when the fallback names none', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi' }] })
          const harnesses = ['claude', 'pi']

          yield* report(yield* run(claimStepOf(runId, { harnesses })), { reason: 'out_of_quota' })
          const fallback = yield* run(claimStepOf(runId, { harnesses }))

          yield* run(
            withStore(store =>
              store.completeAgentStep(stepLease(fallback), {
                status: 'failed',
                failureSummary: 'crashed',
                tokens: 'none',
                ranModel: 'pi-default-model'
              })
            )
          )

          const shown = yield* run(withOperations(operations => operations.show(runId)))

          expect(shown.steps.find(step => step.name === 'build')?.fallback).toMatchObject({
            harness: 'pi',
            model: 'pi-default-model',
            firstChoice: { harness: 'claude', model, reason: 'out_of_quota' }
          })
        })
      )

      it.live('waits for the earlier of two resets, and again when the retried choice runs out', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] })
          const harnesses = ['claude', 'pi']
          const reset = inMillis(hour)
          const spent = (until: Date) => ({ reason: 'out_of_quota', until: toIso(until) }) as const

          yield* report(yield* run(claimStepOf(runId, { harnesses })), spent(inMillis(2 * hour)))
          yield* report(yield* run(claimStepOf(runId, { harnesses })), spent(reset))
          yield* claimNoneOf(runId, harnesses)

          yield* passTime(runId, model, hour + 1000)
          const retried = yield* run(claimStepOf(runId, { harnesses }))

          expect(retried.launch.harness).toBe('pi')
          yield* report(retried, spent(inMillis(3 * hour)))

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed', 'failed', 'waiting'])
          yield* passTime(runId, model, hour + 1000)
          const again = yield* run(claimStepOf(runId, { harnesses }))

          expect(again.launch.harness).toBe('claude')
        })
      )

      it.live('fails a Step whose quota resets only past its time budget', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model }, hour)

          yield* report(yield* run(claimStepOf(runId, { harnesses: ['claude'] })), {
            reason: 'out_of_quota',
            until: toIso(inMillis(2 * hour))
          })

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed'])
          expect(attempts[0]?.failureSummary).toContain('the Agent has no choice left, so the Step failed')
        })
      )

      it.live('fails a Step out of quota whose reported reset is implausible', () =>
        Effect.gen(function* () {
          for (const until of [inMillis(-60_000), inMillis(9 * 24 * hour)]) {
            const { runId } = yield* launchAs({ harness: 'claude', model: ownModel() })

            yield* report(yield* run(claimStepOf(runId, { harnesses: ['claude'] })), {
              reason: 'out_of_quota',
              until: toIso(until)
            })

            expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed'])
          }
        })
      )

      it.live('waits when an earlier report on the Runner already gave the reset', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const first = yield* launchAs({ harness: 'claude', model })
          const second = yield* launchAs({ harness: 'claude', model })

          const claims = [
            yield* run(claimStepOf(first.runId, { harnesses: ['claude'] })),
            yield* run(claimStepOf(second.runId, { harnesses: ['claude'] }))
          ]

          for (const [index, claimed] of claims.entries())
            yield* report(claimed, {
              reason: 'out_of_quota',
              ...(index === 0 ? { until: toIso(inMillis(hour)) } : undefined)
            })

          expect((yield* attemptsOf(second.runId)).map(attempt => attempt.status)).toEqual(['failed', 'waiting'])
        })
      )

      it.live('keeps a reset shorter than the default hold when a later report gives none', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const reset = inMillis(hour / 6)
          const first = yield* launchAs({ harness: 'claude', model })
          const second = yield* launchAs({ harness: 'claude', model })
          const known = yield* run(claimStepOf(first.runId, { harnesses: ['claude'] }))
          const unknown = yield* run(claimStepOf(second.runId, { harnesses: ['claude'] }))

          yield* report(known, { reason: 'out_of_quota', until: toIso(reset) })
          yield* report(unknown, { reason: 'out_of_quota' })

          expect(yield* holdUntil(model)).toEqual([reset.getTime()])
          const attempts = yield* attemptsOf(second.runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'waiting'])
          expect(attempts[0]?.failureSummary).toContain(`waits until ${reset.toISOString()}`)
        })
      )

      it.live('keeps the known reset beside a hold that another reason extends', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const reset = inMillis(hour / 6)
          const limited = inMillis(hour)
          const steps = [1, 2, 3].map(() => launchAs({ harness: 'claude', model }))
          const runIds = (yield* Effect.all(steps)).map(step => step.runId)
          const claims = yield* Effect.forEach(runIds, runId => run(claimStepOf(runId, { harnesses: ['claude'] })))
          const [quota, rate, unknown] = claims

          if (quota === undefined || rate === undefined || unknown === undefined) return yield* Effect.die('no claim')
          yield* report(quota, { reason: 'out_of_quota', until: toIso(reset) })
          yield* report(rate, { reason: 'rate_limited', until: toIso(limited) })
          yield* report(unknown, { reason: 'out_of_quota' })

          expect(yield* holdsOf(model)).toMatchObject([
            { reason: 'rate_limited', until: limited, quotaResetsAt: reset }
          ])
          expect((yield* attemptsOf(runIds[2] ?? '')).at(-1)).toMatchObject({
            status: 'waiting',
            launchJson: { cannotServe: [{ reason: 'out_of_quota', until: reset.toISOString() }] }
          })
        })
      )

      it.live(
        'fails a Step out of quota with no reset on a Runner that holds the Harness longer for another reason',
        () =>
          Effect.gen(function* () {
            for (const reason of ['login_refused', 'rate_limited', 'failed_to_start'] as const) {
              const model = ownModel()
              const held = yield* launchAs({ harness: 'claude', model })
              const { runId } = yield* launchAs({ harness: 'claude', model })
              const holding = yield* run(claimStepOf(held.runId, { harnesses: ['claude'] }))
              const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude'] }))

              yield* report(holding, { reason: 'out_of_quota' })
              yield* run(
                withDb(db =>
                  db
                    .update(runnerHarnessHolds)
                    .set({ reason, until: inMillis(4 * hour) })
                    .where(and(eq(runnerHarnessHolds.runnerId, runnerId), eq(runnerHarnessHolds.model, model)))
                )
              )
              yield* report(claimed, { reason: 'out_of_quota' })

              expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed'])
            }
          })
      )

      it.live('fails a Step whose reset a later hold on the only Runner pushes past its time budget', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const other = yield* launchAs({ harness: 'claude', model })

          const exhausted = (budget: number) =>
            Effect.map(
              launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] }, budget),
              step => step.runId
            )

          const [short, long] = [yield* exhausted(2 * hour), yield* exhausted(5 * hour)]
          const harnesses = ['claude', 'pi']
          const leased = yield* run(claimStepOf(other.runId, { harnesses }))
          const firsts = yield* Effect.forEach([short, long], runId => run(claimStepOf(runId, { harnesses })))
          const extended = inMillis(4 * hour)

          yield* Effect.forEach(firsts, claimed =>
            report(claimed, { reason: 'out_of_quota', until: toIso(inMillis(hour)) })
          )
          const seconds = yield* Effect.forEach([short, long], runId => run(claimStepOf(runId, { harnesses })))

          yield* report(leased, { reason: 'out_of_quota', until: toIso(extended) })
          yield* Effect.forEach(seconds, claimed => report(claimed, { reason: 'out_of_quota' }))

          const attempts = yield* attemptsOf(short)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed'])
          expect(attempts[1]?.failureSummary).toContain('the Agent has no choice left, so the Step failed')
          expect((yield* attemptsOf(long)).map(attempt => attempt.status)).toEqual(['failed', 'failed', 'waiting'])
          expect((yield* attemptsOf(long))[1]?.failureSummary).toContain(`waits until ${extended.toISOString()}`)
        }).pipe(effect => Effect.andThen(offers(['claude', 'pi']), effect), Effect.ensuring(Effect.orDie(offers([]))))
      )

      const spent = (millis?: number) =>
        ({
          reason: 'out_of_quota',
          ...(millis === undefined ? undefined : { until: toIso(inMillis(millis)) })
        }) as const

      /** Has another Step report claude with `model` out of quota for `millis`, so that the Runner holds it. */
      const holdClaude = (model: string, millis: number) =>
        Effect.gen(function* () {
          const other = yield* launchAs({ harness: 'claude', model })

          yield* report(yield* run(claimStepOf(other.runId, { harnesses: ['claude'] })), spent(millis))
        })

      const prefer = (preferredHarness: 'claude' | null) =>
        run(withDb(db => db.update(runners).set({ preferredHarness }).where(eq(runners.id, runnerId))))

      /** Runs `effect` while the Runner reports claude, its default, and pi. */
      const offeringBoth = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.andThen(Effect.andThen(offers(['claude', 'pi']), prefer('claude')), effect).pipe(
          Effect.ensuring(Effect.orDie(Effect.andThen(offers([]), prefer(null))))
        )

      it.live('waits for the Runner’s hold on an unpinned choice, though its pinned fallback reports no reset', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const harnesses = ['claude', 'pi']

          yield* holdClaude(model, hour)
          const { runId } = yield* launchAs({ model, fallbacks: [{ harness: 'pi', model }] })
          const fallback = yield* run(claimStepOf(runId, { harnesses }))

          expect(fallback.launch).toMatchObject({ harness: 'pi', skipped: [{ harness: 'claude', model }] })
          yield* report(fallback, spent())

          expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'waiting'])
          yield* claimNoneOf(runId, harnesses)
          yield* passTime(runId, model, hour + 1000)

          const retried = yield* run(claimStepOf(runId, { harnesses }))

          expect(retried.launch).toMatchObject({ harness: 'claude', model })
          yield* report(retried, spent())
          expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'failed'])
        })
      )

      it.live('launches an unpinned choice once its hold ends, before the later reset of its pinned fallback', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const harnesses = ['claude', 'pi']

          yield* holdClaude(model, hour)
          const { runId } = yield* launchAs({ model, fallbacks: [{ harness: 'pi', model }] }, 2 * hour)

          yield* report(yield* run(claimStepOf(runId, { harnesses })), spent(3 * hour))
          yield* claimNoneOf(runId, harnesses)
          yield* passTime(runId, model, hour + 1000)

          expect((yield* run(claimStepOf(runId, { harnesses }))).launch.harness).toBe('claude')
        }).pipe(offeringBoth)
      )

      it.live(
        'keeps an unpinned choice on the Harness it was refused on, once a Runner with another default retries it',
        () =>
          Effect.gen(function* () {
            const model = ownModel()
            const { runId } = yield* launchAs({ model })

            yield* report(yield* run(claimStepOf(runId, { harnesses: ['claude'] })), spent(hour))
            yield* passTime(runId, model, hour + 1000)
            yield* report(yield* run(claimStepOf(runId, { harnesses: ['pi', 'claude'] })), spent())

            expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'failed'])
          })
      )

      it.live('launches a fallback the Runner offers now, though the first choice resets past the time budget', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const harnesses = ['claude', 'pi']
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] }, hour)

          yield* report(yield* run(claimStepOf(runId, { harnesses })), spent(2 * hour))

          expect((yield* run(claimStepOf(runId, { harnesses }))).launch.harness).toBe('pi')
        }).pipe(offeringBoth)
      )

      it.live('fails a Step whose untried choice the only Runner holds past its time budget', () =>
        Effect.gen(function* () {
          const harnesses = ['claude', 'pi']

          for (const unpinned of [true, false]) {
            const model = ownModel()

            yield* holdClaude(model, 4 * hour)

            const agent = {
              model,
              ...(unpinned ? undefined : { harness: 'claude' }),
              fallbacks: [{ harness: 'pi', model }]
            }

            const short = yield* launchAs(agent, hour)
            const long = yield* launchAs(agent, 5 * hour)

            const claims = [
              yield* run(claimStepOf(short.runId, { harnesses })),
              yield* run(claimStepOf(long.runId, { harnesses }))
            ]

            yield* Effect.forEach(claims, claimed => report(claimed, spent(), 'Codex error: usage limit'))

            const attempts = yield* attemptsOf(short.runId)

            expect(attempts.map(attempt => attempt.status)).toEqual(['failed'])
            expect(attempts[0]?.failureSummary).toContain('so the Step failed: Codex error: usage limit')
            expect((yield* attemptsOf(long.runId)).map(attempt => attempt.status)).toEqual(['failed', 'waiting'])
          }
        }).pipe(offeringBoth)
      )

      it.live('fails a Step whose reset has passed on a Runner that holds the Harness past its time budget', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const harnesses = ['claude', 'pi']
          const other = yield* launchAs({ harness: 'claude', model })
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] }, hour)
          const extending = yield* run(claimStepOf(other.runId, { harnesses }))

          yield* report(yield* run(claimStepOf(runId, { harnesses })), spent(hour / 2))
          const fallback = yield* run(claimStepOf(runId, { harnesses }))

          yield* passTime(runId, model, hour / 2 + 1000)
          yield* report(extending, spent(4 * hour))
          yield* report(fallback, spent())

          expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'failed'])
        }).pipe(offeringBoth)
      )

      it.live('counts the hold of the Runner that reports the last refusal while it drains', () => {
        const drain = (drainState: 'draining' | 'accepting') =>
          run(withDb(db => db.update(runnerReplicas).set({ drainState }).where(eq(runnerReplicas.runnerId, runnerId))))

        return Effect.gen(function* () {
          const model = ownModel()
          const harnesses = ['claude', 'pi']
          const other = yield* launchAs({ harness: 'claude', model })

          const { runId } = yield* launchAs(
            { harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] },
            2 * hour
          )

          const extending = yield* run(claimStepOf(other.runId, { harnesses }))

          yield* report(yield* run(claimStepOf(runId, { harnesses })), spent(hour))
          const fallback = yield* run(claimStepOf(runId, { harnesses }))

          yield* drain('draining')
          yield* report(extending, spent(4 * hour))
          yield* report(fallback, spent())

          expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'failed'])
        }).pipe(Effect.ensuring(Effect.orDie(drain('accepting'))), offeringBoth)
      })

      it.live('retries an unpinned choice only on the Harness whose quota reset, whatever a Runner’s default', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ model })

          yield* report(yield* run(claimStepOf(runId, { harnesses: ['claude'] })), {
            reason: 'out_of_quota',
            until: toIso(inMillis(hour))
          })
          yield* passTime(runId, model, hour + 1000)
          yield* claimNoneOf(runId, ['pi'])

          expect((yield* run(claimStepOf(runId, { harnesses: ['pi', 'claude'] }))).launch).toMatchObject({
            harness: 'claude',
            model
          })
        })
      )

      it.live('launches a pinned fallback while the unpinned choice of its model waits for its reset', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ model, fallbacks: [{ harness: 'pi', model }] })

          yield* report(yield* run(claimStepOf(runId, { harnesses: ['claude'] })), {
            reason: 'out_of_quota',
            until: toIso(inMillis(hour))
          })

          expect((yield* run(claimStepOf(runId, { harnesses: ['pi'] }))).launch).toMatchObject({ harness: 'pi', model })
        })
      )

      it.live('wakes the Workspace’s Runners at each reset a Step waits for, with no hold to end', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] })
          const harnesses = ['claude', 'pi']

          for (const until of [inMillis(hour), inMillis(2 * hour)])
            yield* report(yield* run(claimStepOf(runId, { harnesses })), {
              reason: 'out_of_quota',
              scope: 'step',
              until: toIso(until)
            })

          expect(yield* holdsOf(model)).toEqual([])
          const signals = yield* listenForWork

          const wakesAfter = (millis: number) =>
            Effect.gen(function* () {
              const before = signals.length

              yield* passTime(runId, model, millis)
              yield* run(withStore(store => store.fireDueClocks()))
              yield* Effect.suspend(() =>
                signals.slice(before).some(signal => Object.keys(signal).join() === 'workspaceId')
                  ? Effect.void
                  : Effect.fail('no signal yet')
              ).pipe(Effect.retry({ times: 40, schedule: Schedule.spaced('50 millis') }))
            })

          const wakeAt = Effect.map(
            run(
              withDb(db =>
                db
                  .select({ wakeAt: workUnits.wakeAt })
                  .from(workUnits)
                  .where(and(eq(workUnits.runId, runId), eq(workUnits.status, 'active')))
              )
            ),
            units => units.map(unit => unit.wakeAt?.getTime())
          )

          const resets = Effect.map(attemptsOf(runId), attempts =>
            (attempts.at(-1)?.launchJson?.cannotServe ?? []).map(refused => toDate(refused.until ?? '').getTime())
          )

          expect(yield* wakeAt).toEqual([(yield* resets)[0]])
          yield* wakesAfter(hour + 1000)
          expect(yield* wakeAt).toEqual([(yield* resets)[1]])
          yield* wakesAfter(hour + 1000)
          expect(yield* wakeAt).toEqual([undefined])
          expect((yield* run(claimStepOf(runId, { harnesses }))).launch.harness).toBe('claude')
        }).pipe(Effect.scoped)
      )

      it.live('counts what each attempt of a Step spent once, on the Harness and model it launched on', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'pi', model, fallbacks: [{ harness: 'claude', model: 'opus' }] })
          const harnesses = ['pi', 'claude']

          const shownAttempts = Effect.map(run(withOperations(operations => operations.show(runId))), shown => ({
            total: shown.tokens,
            attempts: shown.steps
              .find(step => step.name === 'build')
              ?.attempts.map(({ harness, model: launchedModel, tokens }) => [harness, launchedModel, tokens])
          }))

          const spend = (
            claimed: ClaimedAgentStep,
            tokens: { readonly input: number; readonly output: number; readonly cached: number },
            harnessHold?: { readonly reason: 'out_of_quota' }
          ) =>
            run(
              withStore(store =>
                store.completeAgentStep(stepLease(claimed), {
                  status: 'failed',
                  failureSummary: 'stopped',
                  tokens,
                  ...(harnessHold === undefined ? undefined : { harnessHold })
                })
              )
            )

          const onPi = { input: 100, output: 10, cached: 1_000 }
          const onClaude = { input: 5, output: 1, cached: 2 }
          const onRetry = { input: 7, output: 3, cached: 4 }

          expect(yield* shownAttempts).toEqual({ total: undefined, attempts: [[undefined, undefined, undefined]] })

          yield* spend(yield* run(claimStepOf(runId, { harnesses })), onPi, { reason: 'out_of_quota' })

          const fallenBack = {
            total: onPi,
            attempts: [
              ['pi', model, onPi],
              [undefined, undefined, undefined]
            ]
          }

          expect(yield* shownAttempts).toEqual(fallenBack)

          yield* spend(yield* run(claimStepOf(runId, { harnesses })), onClaude)

          const woken = yield* run(claimRun(runId))

          yield* run(withStore(store => store.finish(leaseOf(woken), { status: 'failed', failureSummary: 'stopped' })))
          yield* run(withOperations(operations => operations.resume(runId)))
          yield* spend(yield* run(claimStepOf(runId, { harnesses: ['claude'] })), onRetry)

          expect(yield* shownAttempts).toEqual({
            total: { input: 112, output: 14, cached: 1_006 },
            attempts: [
              ['pi', model, onPi],
              ['claude', 'opus', onClaude],
              ['claude', 'opus', onRetry]
            ]
          })
        })
      )

      it.live('moves an unpinned choice refused on one default Harness to its fallback on a Runner with another', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const fallback = ownModel()
          const { runId } = yield* launchAs({ model, fallbacks: [{ harness: 'claude', model: fallback }] })
          const first = yield* run(claimStepOf(runId, { harnesses: ['pi', 'claude'] }))

          expect(first.launch).toMatchObject({ harness: 'pi', model })
          yield* report(first, { reason: 'out_of_quota' }, 'Codex error: The usage limit has been reached')

          const second = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

          expect(second.launch).toMatchObject({ harness: 'claude', model: fallback })
        })
      )

      it.live('does not offer a Runner with another default an unpinned choice already passed over', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const passed = yield* launchAs({ model, fallbacks: [{ harness: 'claude', model }] })

          yield* report(yield* run(claimStepOf(passed.runId, { harnesses: ['pi', 'claude'] })), {
            reason: 'out_of_quota'
          })

          const runnable = yield* launchAs({ harness: 'codex', model })
          const claimed = yield* run(claimStepOf(runnable.runId, { harnesses: ['codex'] }))

          expect(claimed.launch).toMatchObject({ harness: 'codex', model })
        })
      )

      it.live('passes over a choice whose provider refused the Step’s own Secrets, holding it on no Runner', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'pi', model, fallbacks: [{ harness: 'claude', model }] })
          const harnesses = ['pi', 'claude']
          const refused = '401 Unauthorized: invalid x-api-key'
          const limited = 'API Error: Rate limit reached'

          yield* report(
            yield* run(claimStepOf(runId, { harnesses })),
            { reason: 'login_refused', scope: 'step' },
            refused
          )

          expect(yield* holdsOf(model)).toEqual([])
          const second = yield* run(claimStepOf(runId, { harnesses }))

          expect(second.launch).toMatchObject({
            harness: 'claude',
            model,
            skipped: [{ harness: 'pi', model, reason: 'login_refused' }]
          })
          yield* report(second, { reason: 'rate_limited', scope: 'step' }, limited)

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed'])
          expect(attempts[0]?.failureSummary).toBe(
            `pi with model ${model} had its login refused for this Step, so the Step passes it over: ${refused}`
          )
          expect(attempts[1]?.failureSummary).toBe(
            `claude with model ${model} is rate limited for this Step and the Agent has no choice left, so the Step failed: ${limited} Before that, pi with model ${model} had its login refused for this Step, so the Step passes it over: ${refused}`
          )
          expect(yield* holdsOf(model)).toEqual([])
        })
      )

      it.live('starts a Step whose Harness lost its login again, a few times at most', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId, stepAttemptId } = yield* launchAs({ harness: 'claude', model })
          const revoked = 'OAuth token revoked · Please run /login'

          const lose = Effect.gen(function* () {
            const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude'] }))

            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(claimed), {
                  status: 'failed',
                  failureSummary: revoked,
                  restart: { reason: 'login_revoked' }
                })
              )
            )
          })

          yield* lose
          const [failed, retried] = yield* attemptsOf(runId)

          expect(failed).toMatchObject({ id: stepAttemptId, status: 'failed' })
          expect(failed?.failureSummary).toBe(
            `The Harness lost its login while it ran, so Kitman started the Step again: ${revoked}`
          )
          expect(retried).toMatchObject({ attempt: 2, status: 'waiting', retryOfAttemptId: stepAttemptId })
          expect(retried?.launchJson).toMatchObject({ loginRestarts: 1 })
          expect(yield* holdsOf(model)).toEqual([])

          yield* lose
          yield* lose
          yield* lose

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed', 'failed', 'failed'])
          expect(attempts[3]?.failureSummary).toBe(
            `claude with model ${model} had its login refused for this Step and the Agent has no choice left, so the Step failed: The Harness lost its login again after 3 fresh starts: ${revoked}`
          )
        })
      )

      const hostCausesOf = (runId: string) =>
        run(
          withDb(db =>
            db
              .select({ hostCause: workUnits.hostCause })
              .from(stepAttempts)
              .innerJoin(workUnits, eq(workUnits.id, stepAttempts.id))
              .where(eq(stepAttempts.runId, runId))
              .orderBy(stepAttempts.attempt)
          )
        ).pipe(Effect.map(units => units.map(unit => unit.hostCause)))

      it.live.each([{ restart: { reason: 'setup_prompt' } }, { harnessHold: failedToStart }] as const)(
        'offers a Step its Runner host stopped again as any other failure is, recording no host cause yet: %o',
        reported =>
          Effect.gen(function* () {
            const model = ownModel()
            const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] })
            const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(claimed), {
                  status: 'failed',
                  failureSummary: 'No space left on device',
                  hostCause: 'disk_full',
                  ...reported
                })
              )
            )

            expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'waiting'])
            expect(yield* holdsOf(model)).toHaveLength('harnessHold' in reported ? 1 : 0)
            expect(yield* hostCausesOf(runId)).toEqual([null, null])
          })
      )

      it.live('records a refused login as the host cause only once the Step has no other choice', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] })

          const refuse = Effect.gen(function* () {
            const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(claimed), {
                  status: 'failed',
                  failureSummary: 'Please run /login',
                  hostCause: 'credentials',
                  harnessHold: { reason: 'login_refused', scope: 'step' }
                })
              )
            )
          })

          yield* refuse
          expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'waiting'])
          expect(yield* hostCausesOf(runId)).toEqual([null, null])

          yield* refuse
          expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'failed'])
          expect(yield* hostCausesOf(runId)).toEqual([null, 'credentials'])
        })
      )

      it.live('starts a Step whose Harness stopped at a setup prompt again, twice at most', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId, stepAttemptId } = yield* launchAs({ harness: 'claude', model })

          const trust =
            'The agent stopped at a prompt Kitman answers before launch. Its screen ended: 1. Yes, I trust this folder'

          const stop = Effect.gen(function* () {
            const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude'] }))

            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(claimed), {
                  status: 'failed',
                  failureSummary: trust,
                  restart: { reason: 'setup_prompt' }
                })
              )
            )
          })

          yield* stop
          const [failed, retried] = yield* attemptsOf(runId)

          expect(failed).toMatchObject({ id: stepAttemptId, status: 'failed' })
          expect(failed?.failureSummary).toBe(
            `The Harness stopped at a prompt Kitman answers before launch, so Kitman started the Step again: ${trust}`
          )
          expect(retried).toMatchObject({ attempt: 2, status: 'waiting', retryOfAttemptId: stepAttemptId })
          expect(retried?.launchJson).toMatchObject({ harness: 'claude', setupPromptRestarts: 1 })

          yield* stop
          yield* stop

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed', 'failed'])
          expect(attempts[2]?.failureSummary).toBe(
            `The Harness stopped at a prompt Kitman answers before launch again after 2 fresh starts: ${trust}`
          )
          expect(yield* holdsOf(model)).toEqual([])
        })
      )

      it.live(
        'starts a Step whose Runner could not fetch from the forge again, waiting longer each time, five times at most',
        () =>
          Effect.gen(function* () {
            const model = ownModel()
            const { runId, stepAttemptId } = yield* launchAs({ harness: 'claude', model })
            const outage = 'The Runner could not fetch the repository: RPC failed; HTTP 502'

            const waits: number[] = []

            const unreachable = Effect.gen(function* () {
              // The fresh start before this one waits out the outage; the test does not.
              const waiting = yield* run(
                withDb(db =>
                  db
                    .update(workUnits)
                    .set({ wakeAt: null })
                    .where(and(eq(workUnits.runId, runId), eq(workUnits.status, 'active')))
                    .returning({ wakeAt: workUnits.wakeAt })
                )
              )

              expect(waiting).toHaveLength(1)
              const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude'] }))
              const before = (yield* currentDate).getTime()

              yield* run(
                withStore(store =>
                  store.completeAgentStep(stepLease(claimed), {
                    status: 'failed',
                    failureSummary: outage,
                    restart: { reason: 'forge_unreachable' },
                    harnessStarted: false
                  })
                )
              )

              const [next] = yield* run(
                withDb(db =>
                  db
                    .select({ wakeAt: workUnits.wakeAt })
                    .from(workUnits)
                    .where(and(eq(workUnits.runId, runId), eq(workUnits.status, 'active')))
                )
              )

              if (next?.wakeAt instanceof Date) waits.push(Math.round((next.wakeAt.getTime() - before) / 60_000))
            })

            yield* unreachable
            const [failed, retried] = yield* attemptsOf(runId)

            expect(failed).toMatchObject({ id: stepAttemptId, status: 'failed' })
            expect(failed?.failureSummary).toBe(
              `The Runner could not fetch the repository, so Kitman started the Step again: ${outage}`
            )
            expect(retried).toMatchObject({ attempt: 2, status: 'waiting', retryOfAttemptId: stepAttemptId })
            expect(retried?.launchJson).toMatchObject({ harness: 'claude', forgeRestarts: 1 })

            for (let restart = 1; restart <= 5; restart += 1) yield* unreachable

            const attempts = yield* attemptsOf(runId)

            expect(waits).toEqual([1, 2, 4, 8, 16])
            expect(attempts.map(attempt => attempt.status)).toEqual(Array.from({ length: 6 }, () => 'failed'))
            expect(attempts[5]?.failureSummary).toBe(
              `The Runner could not fetch the repository again after 5 fresh starts: ${outage}`
            )
            expect(yield* holdsOf(model)).toEqual([])

            const { deferreds } = yield* run(withStore(store => store.journal(runId)))

            expect(Object.values(deferreds)).toEqual([
              journalFailure(
                JournalStepFailed.make({
                  step: 'build',
                  reason: `The Runner could not fetch the repository again after 5 fresh starts: ${outage}`,
                  code: 'ForgeUnreachable'
                })
              )
            ])
          })
      )

      it.live('starts a Step whose Harness stopped in its error state again once, then passes the choice over', () =>
        Effect.gen(function* () {
          const model = ownModel()

          const { runId, stepAttemptId } = yield* launchAs({
            harness: 'antigravity',
            model,
            fallbacks: [{ harness: 'claude', model }]
          })

          const harnesses = ['antigravity', 'claude']
          const stopped = 'The Harness stopped in its error state before it submitted its Output.'

          const stop = Effect.gen(function* () {
            const claimed = yield* run(claimStepOf(runId, { harnesses }))

            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(claimed), {
                  status: 'failed',
                  failureSummary: stopped,
                  restart: { reason: 'harness_error' }
                })
              )
            )
          })

          yield* stop
          const [failed, retried] = yield* attemptsOf(runId)

          expect(failed).toMatchObject({ id: stepAttemptId, status: 'failed' })
          expect(failed?.failureSummary).toBe(
            `The Harness stopped in its error state, so Kitman started the Step again: ${stopped}`
          )
          expect(retried).toMatchObject({ attempt: 2, status: 'waiting', retryOfAttemptId: stepAttemptId })
          expect(retried?.launchJson).toMatchObject({
            harness: 'antigravity',
            harnessErrorRestarted: [{ harness: 'antigravity', model }]
          })

          yield* stop

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed', 'waiting'])
          expect(attempts[1]?.failureSummary).toBe(
            `antigravity with model ${model} stopped in its error state for this Step, so the Step passes it over: The Harness stopped in its error state again after a fresh start: ${stopped}`
          )
          expect(attempts[2]?.launchJson?.harnessErrorRestarted).toBeUndefined()
          expect(yield* holdsOf(model)).toEqual([])

          const fallback = yield* run(claimStepOf(runId, { harnesses }))

          expect(fallback.launch).toMatchObject({
            harness: 'claude',
            model,
            skipped: [{ harness: 'antigravity', model, reason: 'harness_error' }]
          })

          // The fallback has a fresh start of its own.
          yield* run(
            withStore(store =>
              store.completeAgentStep(stepLease(fallback), {
                status: 'failed',
                failureSummary: stopped,
                restart: { reason: 'harness_error' }
              })
            )
          )

          const [, , onFallback, again] = yield* attemptsOf(runId)

          expect(onFallback?.failureSummary).toBe(
            `The Harness stopped in its error state, so Kitman started the Step again: ${stopped}`
          )
          expect(again).toMatchObject({ status: 'waiting' })
          expect(again?.launchJson?.harnessErrorRestarted).toEqual([{ harness: 'claude', model }])
        })
      )

      it.live(
        'forgets the conversation of a Step whose Harness stopped in its error state again after its fresh start',
        () =>
          Effect.gen(function* () {
            const model = ownModel()

            const { runId } = yield* launchAs({
              harness: 'antigravity',
              model,
              fallbacks: [{ harness: 'claude', model }]
            })

            const harnesses = ['antigravity', 'claude']
            const conversation = { harness: 'antigravity', id: 'conversation-1', name: conversationSessionName }

            const stop = (claimed: ClaimedAgentStep) =>
              run(
                withStore(store =>
                  store.completeAgentStep(stepLease(claimed), {
                    status: 'failed',
                    failureSummary: 'The Harness stopped in its error state before it submitted its Output.',
                    restart: { reason: 'harness_error' }
                  })
                )
              )

            yield* stop(yield* run(claimStepOf(runId, { harnesses })))

            const freshStart = yield* run(claimStepOf(runId, { harnesses }))
            const file = yield* run(checkpointConversation(freshStart, conversation))

            yield* stop(freshStart)

            const fallback = yield* run(claimStepOf(runId, { harnesses }))

            expect(yield* run(withStore(store => store.resumePoint(stepLease(fallback))))).not.toHaveProperty('session')
            expect((yield* run(fileRow(file.id)))?.status).toBe('removing')
          })
      )

      it.live('holds a Harness and tells the Runner owner when a non-step login refusal happens', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const personalRunnerId = `${runnerId}-login-${createId().slice(0, 8)}`
          const personalAgentId = `agent-${personalRunnerId}`
          const personalReplicaId = `replica-${personalRunnerId}`
          const now = yield* currentDate

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                const [baseRunner] = yield* db.select().from(runners).where(eq(runners.id, runnerId)).limit(1)

                if (baseRunner === undefined) throw new Error('missing base runner')

                const [baseAgent] = yield* db
                  .select()
                  .from(agents)
                  .where(eq(agents.id, baseRunner.agentIdentityId))
                  .limit(1)

                if (baseAgent === undefined) throw new Error('missing base agent')

                yield* db.insert(agents).values({
                  ...baseAgent,
                  id: personalAgentId,
                  name: 'personal login runner'
                })
                yield* db.insert(runners).values({
                  ...baseRunner,
                  id: personalRunnerId,
                  agentIdentityId: personalAgentId,
                  scopeKind: 'personal',
                  ownerUserId: 'user-1',
                  name: 'Personal login runner'
                })
                yield* db.insert(runnerReplicas).values({
                  id: personalReplicaId,
                  workspaceId,
                  runnerId: personalRunnerId,
                  name: personalReplicaId,
                  status: 'active' as const,
                  healthStatus: 'healthy' as const,
                  drainState: 'accepting' as const,
                  capacityJson: {},
                  lastHeartbeatAt: now,
                  createdAt: now,
                  updatedAt: now
                })
              })
            )
          )

          const { runId } = yield* launchAs({ harness: 'claude', model })

          const claimed = yield* run(
            claimStepOf(runId, {
              harnesses: ['claude'],
              runner: personalRunnerId,
              replica: personalReplicaId,
              owner: 'user-1'
            })
          )

          yield* run(
            withStore(store =>
              store.completeAgentStep(stepLease(claimed), {
                status: 'failed',
                failureSummary: 'OAuth token revoked · Please run /login',
                harnessHold: { reason: 'login_refused' }
              })
            )
          )

          const holds = yield* run(
            withDb(db =>
              db
                .select({
                  harness: runnerHarnessHolds.harness,
                  model: runnerHarnessHolds.model,
                  reason: runnerHarnessHolds.reason
                })
                .from(runnerHarnessHolds)
                .where(eq(runnerHarnessHolds.runnerId, personalRunnerId))
            )
          )

          expect(holds).toEqual([{ harness: 'claude', model, reason: 'login_refused' }])

          const told = yield* run(
            withDb(db =>
              db
                .select({
                  kind: notifications.kind,
                  recipient: notifications.recipientUserId,
                  payload: notifications.payloadJson
                })
                .from(notifications)
                .where(
                  and(
                    eq(notifications.subjectKind, 'runner'),
                    eq(notifications.subjectId, personalRunnerId),
                    eq(notifications.kind, 'runner_problem')
                  )
                )
            )
          )

          expect(told).toEqual([
            expect.objectContaining({
              kind: 'runner_problem',
              recipient: 'user-1',
              payload: expect.objectContaining({
                problem: expect.stringContaining("claude's login was refused")
              })
            })
          ])
        })
      )

      it.live('passes a choice over once its lost login has restarted the Step a few times', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] })
          const revoked = 'OAuth token revoked · Please run /login'

          for (let lost = 0; lost < 4; lost++) {
            const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(claimed), {
                  status: 'failed',
                  failureSummary: revoked,
                  restart: { reason: 'login_revoked' }
                })
              )
            )
          }

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed', 'failed', 'failed', 'waiting'])
          expect(attempts[3]?.failureSummary).toBe(
            `claude with model ${model} had its login refused for this Step, so the Step passes it over: The Harness lost its login again after 3 fresh starts: ${revoked}`
          )
          expect(attempts[4]?.launchJson?.loginRestarts).toBeUndefined()
          expect(yield* holdsOf(model)).toEqual([])

          const fallback = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

          expect(fallback.launch).toMatchObject({
            harness: 'pi',
            model,
            skipped: [{ harness: 'claude', model, reason: 'login_refused' }]
          })
        })
      )

      it.live('fails the Step on a failure that holds no Harness, as before', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] })
          const first = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

          yield* report(first)

          expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed'])
          expect(yield* holdsOf(model)).toEqual([])
        })
      )

      it.live('skips a held choice only on its Runner, and only for its model', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const agent = { harness: 'claude', model, fallbacks: [{ harness: 'pi' }] }
          const held = yield* launchAs(agent)

          yield* report(yield* run(claimStepOf(held.runId, { harnesses: ['claude', 'pi'] })), failedToStart)

          const later = yield* launchAs(agent)
          const skipping = yield* run(claimStepOf(later.runId, { harnesses: ['claude', 'pi'] }))

          expect(skipping.launch).toMatchObject({
            harness: 'pi',
            skipped: [{ harness: 'claude', model, reason: 'failed_to_start' }]
          })

          const elsewhere = yield* launchAs(agent)

          const other = yield* run(
            claimStepOf(elsewhere.runId, { harnesses: ['claude', 'pi'], runner: `${runnerId}-personal` })
          )

          expect(other.launch).toMatchObject({ harness: 'claude', model })
          expect(other.launch.skipped).toBeUndefined()

          const otherModel = yield* launchAs({ harness: 'claude', model: ownModel() })
          const sameHarness = yield* run(claimStepOf(otherModel.runId, { harnesses: ['claude'] }))

          expect(sameHarness.launch.harness).toBe('claude')
          expect(sameHarness.launch.skipped).toBeUndefined()
        })
      )

      it.live('holds until a plausible reported time, else for 30 minutes, and never shortens a later hold', () =>
        Effect.gen(function* () {
          const heldFor = (until: string | undefined) =>
            Effect.gen(function* () {
              const model = ownModel()
              const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi' }] })

              yield* report(
                yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] })),
                until === undefined ? { reason: 'out_of_quota' } : { reason: 'out_of_quota', until }
              )

              return ((yield* holdUntil(model))[0] ?? 0) - wallClockMillis()
            })

          const inTwoHours = toIso(toDate(wallClockMillis() + 2 * 60 * 60_000))
          const reported = yield* heldFor(inTwoHours)

          expect(Math.abs(reported - 2 * 60 * 60_000)).toBeLessThan(60_000)

          for (const implausible of [
            toIso(toDate(wallClockMillis() - 60_000)),
            toIso(toDate(wallClockMillis() + 9 * 24 * 60 * 60_000))
          ])
            expect(Math.abs((yield* heldFor(implausible)) - 30 * 60_000)).toBeLessThan(60_000)

          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi' }] })
          const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))
          const later = toDate(wallClockMillis() + 2 * 60 * 60_000)

          yield* run(
            withDb(db =>
              db
                .insert(runnerHarnessHolds)
                .values({ runnerId, workspaceId, harness: 'claude', model, reason: 'out_of_quota', until: later })
            )
          )
          yield* report(claimed, failedToStart)

          expect(yield* holdsOf(model)).toMatchObject([{ reason: 'out_of_quota', until: later }])
          expect((yield* attemptsOf(runId))[0]?.failureSummary).toContain(
            `is out of quota, so this Runner holds it until ${later.toISOString()}`
          )
        })
      )

      it.live('leaves a Step whose every choice is held waiting, and claims younger Steps past it', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model })

          yield* report(yield* run(claimStepOf(runId, { harnesses: ['claude'] })), failedToStart)

          const younger = yield* launchAs({ harness: 'claude', model: ownModel() })

          expect((yield* run(claimStepOf(younger.runId, { harnesses: ['claude'] }))).launch.harness).toBe('claude')
          yield* claimNoneOf(runId, ['claude'])
          expect((yield* attemptsOf(runId)).map(attempt => [attempt.status, attempt.startedAt])).toEqual([
            ['failed', expect.any(Date)],
            ['waiting', null]
          ])
        })
      )

      it.live(
        'ends a hold that ran out and wakes the Workspace’s Runners, which claim the Step on its first choice',
        () =>
          Effect.gen(function* () {
            const model = ownModel()
            const { runId } = yield* launchAs({ harness: 'claude', model })

            yield* report(yield* run(claimStepOf(runId, { harnesses: ['claude'] })), failedToStart)

            const signals = yield* listenForWork

            yield* run(
              withDb(db =>
                db
                  .update(runnerHarnessHolds)
                  .set({ until: toDate(wallClockMillis() - 1000) })
                  .where(and(eq(runnerHarnessHolds.runnerId, runnerId), eq(runnerHarnessHolds.model, model)))
              )
            )
            yield* run(withStore(store => store.fireDueClocks()))

            expect(yield* holdsOf(model)).toEqual([])
            // Another suite's sweep may end it first; either way the Workspace hears of it, with no `claimable`, so idle slots wake.
            yield* Effect.suspend(() =>
              signals.some(signal => Object.keys(signal).join() === 'workspaceId')
                ? Effect.void
                : Effect.fail('no signal yet')
            ).pipe(Effect.retry({ times: 40, schedule: Schedule.spaced('50 millis') }))

            const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude'] }))

            expect(claimed.attempt.attempt).toBe(2)
            expect(claimed.launch).toMatchObject({ harness: 'claude', model })
            expect(claimed.launch.skipped).toBeUndefined()
          }).pipe(Effect.scoped)
      )

      it.live('fails a held Step once it runs past its time budget', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model }, 1000)
          const first = yield* run(claimStepOf(runId, { harnesses: ['claude'] }))

          yield* report(first, failedToStart)
          yield* Effect.sleep('1500 millis')
          yield* run(withStore(store => store.fireDueClocks()))

          const attempts = yield* attemptsOf(runId)

          expect(attempts[1]?.deadlineAt).toEqual(attempts[0]?.deadlineAt)
          expect(attempts.map(attempt => [attempt.status, attempt.failureSummary])).toEqual([
            ['failed', expect.stringContaining('failed to start')],
            ['failed', 'The Step ran past its time budget']
          ])
        })
      )

      it.live('retries lost Runners after its harnesses failed, outside the attempt limit', () =>
        Effect.gen(function* () {
          const model = ownModel()

          const { runId } = yield* launchAs({
            harness: 'claude',
            model,
            fallbacks: [
              { harness: 'codex', model },
              { harness: 'pi', model },
              { harness: 'antigravity', model }
            ]
          })

          const harnesses = ['claude', 'codex', 'pi', 'antigravity']

          for (let held = 0; held < 3; held++)
            yield* report(yield* run(claimStepOf(runId, { harnesses })), failedToStart)

          // Each attempt is claimed with a lease that has already run out, as a Runner that died at once leaves it.
          for (let lost = 0; lost < 3; lost++) {
            const claimed = yield* run(claimStepOf(runId, { harnesses, now: toDate(wallClockMillis() - 10 * 60_000) }))

            expect(claimed.attempt.attempt).toBe(4 + lost)
            expect(claimed.launch.harness).toBe('antigravity')
            yield* reofferEveryExpiredLease
          }

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => [attempt.attempt, attempt.status])).toEqual([
            [1, 'failed'],
            [2, 'failed'],
            [3, 'failed'],
            [4, 'failed'],
            [5, 'failed'],
            [6, 'failed'],
            [7, 'waiting']
          ])
          expect(attempts[5]?.failureSummary).toBe(failedRunner)
        })
      )

      it.live('holds once and starts one attempt when the same completion is reported twice', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi' }] })
          const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

          yield* report(claimed, failedToStart)
          const until = yield* holdUntil(model)
          yield* report(claimed, { reason: 'out_of_quota', until: toIso(toDate(wallClockMillis() + 60 * 60_000)) })

          expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'waiting'])
          expect(yield* holdUntil(model)).toEqual(until)
        })
      )

      it.live('leaves no Question of the held attempt open', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId, stepAttemptId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi' }] })
          const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))
          const questionId = createId()

          yield* run(
            withDb(db =>
              db.insert(questions).values({
                id: questionId,
                workspaceId,
                teamId,
                runId,
                stepKey: 'build',
                waitId: `${runId}-wait`,
                prompt: 'Which branch?',
                stepAttemptId,
                responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
                status: 'open'
              })
            )
          )
          yield* report(claimed, failedToStart)

          const [question] = yield* run(withDb(db => db.select().from(questions).where(eq(questions.id, questionId))))

          expect(question?.status).toBe('no_longer_needed')
        })
      )
    })
  })
})
