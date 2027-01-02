import { expect, it } from '@effect/vitest'
import { createId, evaluate, knownStringFact, makeFactPredicateSchema, WorkFactCatalogue } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { missions, repoBindings, runDiffStats, runs, stepAttempts, tasks } from '@kitman/db'
import { seedTask } from '@kitman/db/test-tasks'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { createFactRegistry, defaultFactRegistry, stepFacts } from './facts'
import { contract, createProgramRunHarness, withDb, withStore } from './program-run.store.test-support'

contract('stepFacts against Postgres (KIT-816 AC3)', () => {
  const h = createProgramRunHarness('facts')

  const {
    workspaceId,
    teamId,
    replicaB,
    loopSlug,
    run,
    reofferEveryExpiredLease,
    admit,
    leaseOf,
    claimRun,
    claimStepOf
  } = h

  it.live('computes task.* and repo.* as unknown and run.loop/step.agent as known when a Run has no Task or repo', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      yield* run(withDb(db => db.update(runs).set({ repoBindingId: null }).where(eq(runs.id, admitted.id))))
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const launched = yield* run(
        withStore(store =>
          store.startAgentStep(lease, {
            step: 'no-task-no-round',
            deferredName: 'agent_work/no-task-no-round',
            role: 'implementer',
            agentId: 'agent-implementer',
            prompt: 'Work with no task',
            outputSchema: { type: 'object' }
          })
        )
      )

      const [attempt] = yield* run(
        withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, launched.stepAttemptId)))
      )

      expect(attempt).toBeDefined()

      if (attempt === undefined) return yield* Effect.die('Expected attempt row')
      const facts = yield* run(withDb(db => stepFacts(db, attempt)))

      expect(facts['run.loop']).toEqual({ status: 'known', value: loopSlug })
      expect(facts['run.depth']).toEqual({ status: 'known', value: 0 })
      expect(facts['step.agent']).toEqual({ status: 'known', value: 'agent-implementer' })
      expect(facts['step.role']).toEqual({ status: 'known', value: 'implementer' })
      expect(facts['step.attempt']).toEqual({ status: 'known', value: 1 })
      expect(facts['step.round']).toEqual({ status: 'unknown' })
      expect(facts['task.type']).toEqual({ status: 'unknown' })
      expect(facts['task.labels']).toEqual({ status: 'unknown' })
      expect(facts['task.team']).toEqual({ status: 'unknown' })
      expect(facts['task.priority']).toEqual({ status: 'unknown' })
      expect(facts['task.mission']).toEqual({ status: 'unknown' })
      expect(facts['repo.binding']).toEqual({ status: 'unknown' })
      expect(facts['repo.path']).toEqual({ status: 'unknown' })
      expect(attempt.launchJson?.facts).toEqual(facts)
    })
  )

  it.live(
    'records step.round 2 when launched with loopRound 2, step.attempt 2 & step.round 1 on retry, and unknown without a round',
    () =>
      Effect.gen(function* () {
        // Step launched with loopRound 2
        const round2Admitted = yield* run(admit())
        const round2Lease = leaseOf(yield* run(claimRun(round2Admitted.id)))

        const round2Step = yield* run(
          withStore(store =>
            store.startAgentStep(round2Lease, {
              step: 'round-two',
              deferredName: 'agent_work/round-two',
              role: 'reviewer',
              agentId: 'agent-reviewer',
              prompt: 'Review round 2',
              outputSchema: { type: 'object' },
              round: 2
            })
          )
        )

        const [round2Attempt] = yield* run(
          withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, round2Step.stepAttemptId)))
        )

        if (round2Attempt === undefined) return yield* Effect.die('Expected round2 attempt row')

        const round2Facts = yield* run(withDb(db => stepFacts(db, round2Attempt)))
        expect(round2Facts['step.round']).toEqual({ status: 'known', value: 2 })
        expect(round2Facts['step.attempt']).toEqual({ status: 'known', value: 1 })

        // Step launched with loopRound 1, then retried after expired lease
        const round1Admitted = yield* run(admit())
        const round1Lease = leaseOf(yield* run(claimRun(round1Admitted.id)))

        const round1Step = yield* run(
          withStore(store =>
            store.startAgentStep(round1Lease, {
              step: 'round-one',
              deferredName: 'agent_work/round-one',
              role: 'implementer',
              agentId: 'agent-implementer',
              prompt: 'Implement round 1',
              outputSchema: { type: 'object' },
              round: 1
            })
          )
        )

        yield* run(withStore(store => store.suspend(round1Lease)))

        const claimedFirst = yield* run(
          claimStepOf(round1Admitted.id, { now: toDate(wallClockMillis() - 10 * 60_000) })
        )

        expect(claimedFirst.attempt.id).toBe(round1Step.stepAttemptId)

        yield* reofferEveryExpiredLease

        const retried = yield* run(claimStepOf(round1Admitted.id, { replica: replicaB }))
        expect(retried.attempt.retryOfAttemptId).toBe(round1Step.stepAttemptId)

        const attempts = yield* run(
          withDb(db =>
            db
              .select()
              .from(stepAttempts)
              .where(and(eq(stepAttempts.runId, round1Admitted.id), eq(stepAttempts.stepKey, 'round-one')))
              .orderBy(stepAttempts.attempt)
          )
        )

        expect(attempts).toHaveLength(2)
        const [attempt1, attempt2] = attempts

        if (attempt1 === undefined || attempt2 === undefined) return yield* Effect.die('Expected two attempt rows')

        expect(attempt1.launchJson?.facts?.['step.attempt']).toEqual({ status: 'known', value: 1 })
        expect(attempt1.launchJson?.facts?.['step.round']).toEqual({ status: 'known', value: 1 })
        expect(attempt2.launchJson?.facts?.['step.attempt']).toEqual({ status: 'known', value: 2 })
        expect(attempt2.launchJson?.facts?.['step.round']).toEqual({ status: 'known', value: 1 })

        const retryFacts = yield* run(withDb(db => stepFacts(db, attempt2)))
        expect(retryFacts['step.attempt']).toEqual({ status: 'known', value: 2 })
        expect(retryFacts['step.round']).toEqual({ status: 'known', value: 1 })

        // Step launched without a round
        const plainAdmitted = yield* run(admit())
        const plainLease = leaseOf(yield* run(claimRun(plainAdmitted.id)))

        const plainStep = yield* run(
          withStore(store =>
            store.startAgentStep(plainLease, {
              step: 'plain-step',
              deferredName: 'agent_work/plain-step',
              role: 'implementer',
              agentId: 'agent-implementer',
              prompt: 'No round declared',
              outputSchema: { type: 'object' }
            })
          )
        )

        const [plainAttempt] = yield* run(
          withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, plainStep.stepAttemptId)))
        )

        if (plainAttempt === undefined) return yield* Effect.die('Expected plain attempt row')

        const plainFacts = yield* run(withDb(db => stepFacts(db, plainAttempt)))
        expect(plainFacts['step.round']).toEqual({ status: 'unknown' })
      })
  )

  it.live('populates task.*, repo.*, run.purpose, run.depth, and freezes snapshot values across retries', () =>
    Effect.gen(function* () {
      const missionId = createId()
      const repoId = createId()
      const taskId = createId()
      const parentRun = yield* run(admit())

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.insert(missions).values({
              id: missionId,
              workspaceId,
              name: 'Facts Mission',
              status: 'active'
            })

            yield* db.insert(repoBindings).values({
              id: repoId,
              workspaceId,
              teamId,
              provider: 'github',
              host: 'github.com',
              owner: 'kitman-sh',
              name: 'platform',
              defaultTargetBranch: 'main'
            })

            yield* seedTask(db, {
              id: taskId,
              workspaceId,
              teamId,
              key: 'GRT',
              number: 1,
              title: 'Snapshot Task',
              labels: ['zeta', 'alpha'],
              typeName: 'Bug'
            })

            yield* db.update(tasks).set({ priority: 2, missionId }).where(eq(tasks.id, taskId))
          })
        )
      )

      const childAdmitted = yield* run(
        withStore(store =>
          store.admit({
            workspaceId,
            teamId,
            taskId,
            loop: loopSlug,
            input: { name: 'Ada' },
            actor: { actorType: 'human', actorId: 'user-1' },
            requestedByUserId: 'user-1'
          })
        )
      )

      yield* run(
        withDb(db =>
          db
            .update(runs)
            .set({
              parentRunId: parentRun.id,
              parentDeferredName: `child/${childAdmitted.id}`,
              purpose: 'pm:retry',
              repoBindingId: repoId
            })
            .where(eq(runs.id, childAdmitted.id))
        )
      )

      const childLease = leaseOf(yield* run(claimRun(childAdmitted.id)))

      const launched = yield* run(
        withStore(store =>
          store.startAgentStep(childLease, {
            step: 'rich-facts',
            deferredName: 'agent_work/rich-facts',
            role: 'implementer',
            agentId: 'agent-implementer',
            prompt: 'Work with task and repo',
            outputSchema: { type: 'object' },
            round: 1
          })
        )
      )

      const [attempt1] = yield* run(
        withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, launched.stepAttemptId)))
      )

      if (attempt1 === undefined) return yield* Effect.die('Expected attempt1 row')

      const facts1 = attempt1.launchJson?.facts
      expect(facts1).toMatchObject({
        'run.loop': { status: 'known', value: loopSlug },
        'run.purpose': { status: 'known', value: 'pm:retry' },
        'run.depth': { status: 'known', value: 1 },
        'step.agent': { status: 'known', value: 'agent-implementer' },
        'step.role': { status: 'known', value: 'implementer' },
        'step.attempt': { status: 'known', value: 1 },
        'step.round': { status: 'known', value: 1 },
        'task.type': { status: 'known', value: 'Bug' },
        'task.labels': { status: 'known', value: ['alpha', 'zeta'] },
        'task.team': { status: 'known', value: teamId },
        'task.priority': { status: 'known', value: 'high' },
        'task.mission': { status: 'known', value: missionId },
        'repo.binding': { status: 'known', value: repoId },
        'repo.path': { status: 'known', value: 'kitman-sh/platform' }
      })

      // Mutate the Task in Postgres after Step start; a retry must keep attempt 1's frozen snapshot.
      yield* run(withDb(db => db.update(tasks).set({ priority: 4 }).where(eq(tasks.id, taskId))))

      yield* run(withStore(store => store.suspend(childLease)))
      yield* run(claimStepOf(childAdmitted.id, { now: toDate(wallClockMillis() - 10 * 60_000) }))
      yield* reofferEveryExpiredLease
      const retried = yield* run(claimStepOf(childAdmitted.id, { replica: replicaB }))

      const retryFacts = yield* run(withDb(db => stepFacts(db, retried.attempt)))
      expect(retryFacts['task.priority']).toEqual({ status: 'known', value: 'high' })
      expect(retryFacts['step.attempt']).toEqual({ status: 'known', value: 2 })
      expect(retryFacts['step.round']).toEqual({ status: 'known', value: 1 })
    })
  )

  it.live('merges extension namespace providers (work.*, tag.*, budget.*) without overwriting platform Facts', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      const registry = createFactRegistry([
        {
          namespace: 'work',
          definitions: {
            'work.branch': { type: 'string' }
          },
          compute: () =>
            Effect.succeed({
              'work.branch': knownStringFact('feature/facts'),
              'run.loop': knownStringFact('hijacked')
            })
        }
      ])

      const facts = yield* run(
        withDb(db =>
          stepFacts(
            db,
            {
              runId: admitted.id,
              attempt: 1,
              agentId: 'agent-implementer',
              role: 'implementer'
            },
            { registry }
          )
        )
      )

      expect(facts['work.branch']).toEqual({ status: 'known', value: 'feature/facts' })
      expect(facts['run.loop']).toEqual({ status: 'known', value: loopSlug })

      const schema = makeFactPredicateSchema(registry.catalogue)
      const predicate = yield* Schema.decodeEffect(schema)({ fact: 'work.branch', is: 'feature/facts' })
      expect(evaluate(predicate, facts)).toEqual({ result: true, facts: ['work.branch'] })
    })
  )

  it.live('refreshes step.* fields on existingFacts reuse while skipping registry providers', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      let providerCalls = 0

      const registry = createFactRegistry([
        {
          namespace: 'work',
          definitions: { 'work.branch': { type: 'string' } },
          compute: () => {
            providerCalls += 1

            return Effect.succeed({ 'work.branch': knownStringFact('should-not-run') })
          }
        }
      ])

      const frozen = yield* run(
        withDb(db =>
          stepFacts(db, {
            runId: admitted.id,
            attempt: 1,
            agentId: 'agent-old',
            role: 'implementer'
          })
        )
      )

      const refreshed = yield* run(
        withDb(db =>
          stepFacts(
            db,
            {
              runId: admitted.id,
              attempt: 2,
              agentId: 'agent-new',
              role: 'reviewer',
              loopRound: 3,
              existingFacts: { ...frozen, 'task.priority': knownStringFact('urgent') }
            },
            { registry }
          )
        )
      )

      expect(providerCalls).toBe(0)
      expect(refreshed['task.priority']).toEqual({ status: 'known', value: 'urgent' })
      expect(refreshed['step.attempt']).toEqual({ status: 'known', value: 2 })
      expect(refreshed['step.agent']).toEqual({ status: 'known', value: 'agent-new' })
      expect(refreshed['step.role']).toEqual({ status: 'known', value: 'reviewer' })
      expect(refreshed['step.round']).toEqual({ status: 'known', value: 3 })
    })
  )

  it.live('returns run.depth as unknown when parent_run_id forms a cycle', () =>
    Effect.gen(function* () {
      const selfRun = yield* run(admit())
      yield* run(withDb(db => db.update(runs).set({ parentRunId: selfRun.id }).where(eq(runs.id, selfRun.id))))

      const selfFacts = yield* run(
        withDb(db =>
          stepFacts(db, {
            runId: selfRun.id,
            attempt: 1,
            agentId: 'agent-implementer',
            role: 'implementer'
          })
        )
      )

      expect(selfFacts['run.depth']).toEqual({ status: 'unknown' })

      const runA = yield* run(admit())
      const runB = yield* run(admit())

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.update(runs).set({ parentRunId: runB.id }).where(eq(runs.id, runA.id))
            yield* db.update(runs).set({ parentRunId: runA.id }).where(eq(runs.id, runB.id))
          })
        )
      )

      const cycleFacts = yield* run(
        withDb(db =>
          stepFacts(db, {
            runId: runA.id,
            attempt: 1,
            agentId: 'agent-implementer',
            role: 'implementer'
          })
        )
      )

      expect(cycleFacts['run.depth']).toEqual({ status: 'unknown' })

      // Clear synthetic parent cycles so later tests in this harness do not spin lineage CTEs in claimRun.
      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.update(runs).set({ parentRunId: null }).where(eq(runs.id, selfRun.id))
            yield* db.update(runs).set({ parentRunId: null }).where(eq(runs.id, runA.id))
            yield* db.update(runs).set({ parentRunId: null }).where(eq(runs.id, runB.id))
          })
        )
      )
    })
  )

  it.live(
    'computes work.paths.planned on the first implementation Step and leaves work.paths.changed, work.diff.lines, and work.diff.files unknown',
    () =>
      Effect.gen(function* () {
        const taskId = createId()
        const plannedPaths = ['packages/core/src/facts.ts', 'apps/web/app/x.vue']

        yield* run(
          withDb(db =>
            seedTask(db, {
              id: taskId,
              workspaceId,
              teamId,
              key: 'WRK',
              number: 10,
              title: 'Task with planned paths',
              plannedPaths
            })
          )
        )

        const admitted = yield* run(
          withStore(store =>
            store.admit({
              workspaceId,
              teamId,
              taskId,
              loop: loopSlug,
              input: { name: 'Ada' },
              actor: { actorType: 'human', actorId: 'user-1' },
              requestedByUserId: 'user-1'
            })
          )
        )

        const lease = leaseOf(yield* run(claimRun(admitted.id)))

        const launched = yield* run(
          withStore(store =>
            store.startAgentStep(lease, {
              step: 'implement',
              deferredName: 'agent_work/implement',
              role: 'implementer',
              agentId: 'agent-implementer',
              prompt: 'Implement the planned change',
              outputSchema: { type: 'object' }
            })
          )
        )

        const [attempt] = yield* run(
          withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, launched.stepAttemptId)))
        )

        if (attempt === undefined) return yield* Effect.die('Expected implement attempt row')
        const facts = attempt.launchJson?.facts

        expect(facts).toBeDefined()
        expect(facts?.['work.paths.planned']).toEqual({
          status: 'known',
          value: ['apps/web/app/x.vue', 'packages/core/src/facts.ts']
        })
        expect(facts?.['work.paths.changed']).toEqual({ status: 'unknown' })
        expect(facts?.['work.diff.lines']).toEqual({ status: 'unknown' })
        expect(facts?.['work.diff.files']).toEqual({ status: 'unknown' })

        const predicate = yield* Schema.decodeEffect(makeFactPredicateSchema(defaultFactRegistry.catalogue))({
          fact: 'work.paths.planned',
          matchesAny: ['apps/web/**']
        })

        expect(evaluate(predicate, facts ?? {})).toEqual({
          result: true,
          facts: ['work.paths.planned']
        })

        // Task without plannedPaths gives unknown work.paths.planned and false for matchesAny.
        const noPathsTaskId = createId()

        yield* run(
          withDb(db =>
            seedTask(db, {
              id: noPathsTaskId,
              workspaceId,
              teamId,
              key: 'WRK',
              number: 11,
              title: 'Task without planned paths'
            })
          )
        )

        const noPathsRun = yield* run(
          withStore(store =>
            store.admit({
              workspaceId,
              teamId,
              taskId: noPathsTaskId,
              loop: loopSlug,
              input: { name: 'Ada' },
              actor: { actorType: 'human', actorId: 'user-1' },
              requestedByUserId: 'user-1'
            })
          )
        )

        const noPathsFacts = yield* run(
          withDb(db =>
            stepFacts(db, {
              runId: noPathsRun.id,
              attempt: 1,
              agentId: 'agent-implementer',
              role: 'implementer'
            })
          )
        )

        expect(noPathsFacts['work.paths.planned']).toEqual({ status: 'unknown' })
        expect(evaluate(predicate, noPathsFacts)).toEqual({
          result: false,
          facts: ['work.paths.planned']
        })
      })
  )

  it.live(
    'computes work.paths.changed, work.diff.lines, and work.diff.files on a Review Step only when the current head has a complete diff stat',
    () =>
      Effect.gen(function* () {
        const now = toDate(wallClockMillis())
        const baseSha = '0000000000000000000000000000000000000001'
        const completeHead = '1111111111111111111111111111111111111111'
        const incompleteHead = '2222222222222222222222222222222222222222'
        const nullCountHead = '3333333333333333333333333333333333333333'
        const missingHead = '4444444444444444444444444444444444444444'

        const admitted = yield* run(admit())

        yield* run(
          withDb(db =>
            db.insert(runDiffStats).values([
              {
                runId: admitted.id,
                baseSha,
                headSha: completeHead,
                filesJson: [
                  { path: 'packages/core/src/facts.ts', added: 10, removed: 2 },
                  { path: 'apps/web/app/x.vue', added: 5, removed: 3 }
                ],
                complete: true,
                at: now
              },
              {
                runId: admitted.id,
                baseSha,
                headSha: incompleteHead,
                filesJson: [{ path: 'packages/core/src/facts.ts', added: 10, removed: 2 }],
                complete: false,
                at: now
              },
              {
                runId: admitted.id,
                baseSha,
                headSha: nullCountHead,
                filesJson: [
                  { path: 'packages/core/src/facts.ts', added: 10, removed: 2 },
                  { path: 'assets/logo.png', added: null, removed: null }
                ],
                complete: true,
                at: now
              }
            ])
          )
        )

        // Complete row for current head
        yield* run(withDb(db => db.update(runs).set({ headRevision: completeHead }).where(eq(runs.id, admitted.id))))
        const lease = leaseOf(yield* run(claimRun(admitted.id)))

        const reviewLaunched = yield* run(
          withStore(store =>
            store.startAgentStep(lease, {
              step: 'review-complete',
              deferredName: 'agent_work/review-complete',
              role: 'reviewer',
              agentId: 'agent-reviewer',
              prompt: 'Review complete diff',
              outputSchema: { type: 'object' }
            })
          )
        )

        const [reviewAttempt] = yield* run(
          withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, reviewLaunched.stepAttemptId)))
        )

        expect(reviewAttempt?.launchJson?.facts?.['work.paths.changed']).toEqual({
          status: 'known',
          value: ['apps/web/app/x.vue', 'packages/core/src/facts.ts']
        })
        expect(reviewAttempt?.launchJson?.facts?.['work.diff.lines']).toEqual({ status: 'known', value: 20 })
        expect(reviewAttempt?.launchJson?.facts?.['work.diff.files']).toEqual({ status: 'known', value: 2 })

        // Incomplete row: all three MUST be unknown (never a lower count)
        yield* run(withDb(db => db.update(runs).set({ headRevision: incompleteHead }).where(eq(runs.id, admitted.id))))

        const incompleteFacts = yield* run(
          withDb(db =>
            stepFacts(db, {
              runId: admitted.id,
              attempt: 1,
              agentId: 'agent-reviewer',
              role: 'reviewer'
            })
          )
        )

        expect(incompleteFacts['work.paths.changed']).toEqual({ status: 'unknown' })
        expect(incompleteFacts['work.diff.lines']).toEqual({ status: 'unknown' })
        expect(incompleteFacts['work.diff.files']).toEqual({ status: 'unknown' })

        // Defense-in-depth: null added/removed even with complete=true gives unknown for all three
        yield* run(withDb(db => db.update(runs).set({ headRevision: nullCountHead }).where(eq(runs.id, admitted.id))))

        const nullCountFacts = yield* run(
          withDb(db =>
            stepFacts(db, {
              runId: admitted.id,
              attempt: 1,
              agentId: 'agent-reviewer',
              role: 'reviewer'
            })
          )
        )

        expect(nullCountFacts['work.paths.changed']).toEqual({ status: 'unknown' })
        expect(nullCountFacts['work.diff.lines']).toEqual({ status: 'unknown' })
        expect(nullCountFacts['work.diff.files']).toEqual({ status: 'unknown' })

        // Missing row for current head (even though older heads have rows): all three unknown
        yield* run(withDb(db => db.update(runs).set({ headRevision: missingHead }).where(eq(runs.id, admitted.id))))

        const missingFacts = yield* run(
          withDb(db =>
            stepFacts(db, {
              runId: admitted.id,
              attempt: 1,
              agentId: 'agent-reviewer',
              role: 'reviewer'
            })
          )
        )

        expect(missingFacts['work.paths.changed']).toEqual({ status: 'unknown' })
        expect(missingFacts['work.diff.lines']).toEqual({ status: 'unknown' })
        expect(missingFacts['work.diff.files']).toEqual({ status: 'unknown' })

        // WorkFactCatalogue keys match what defaultFactRegistry exposes
        for (const name of Object.keys(WorkFactCatalogue)) {
          expect(Object.hasOwn(defaultFactRegistry.catalogue, name)).toBe(true)
        }
      })
  )
})
