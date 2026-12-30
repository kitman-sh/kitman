import { expect, it } from '@effect/vitest'
import { createId, journalSuccess, mintStepCredential, type RefusedPush } from '@kitman/core'
import type { JsonObject } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { questions, stepAttempts, workUnits } from '@kitman/db'
import { and, asc, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { ClaimedAgentStep } from './program-run.store'
import { contract, createProgramRunHarness, withDb, withOperations, withStore } from './program-run.store.test-support'
import { spentTime } from './program-run/step-budget'
import { RunService } from './run.service'

const refused = { file: '.github/workflows/images.yml', missing: 'workflows permission' } as const satisfies RefusedPush

const commit = 'c'.repeat(40)

contract('A push the forge refused for a workflow file, against Postgres', () => {
  const h = createProgramRunHarness('refused-push')
  const { id, run, failure, admit, claimRun, leaseOf, launchStep, claimStep, claimStepOf, stepLease, replicaB } = h
  const secret = `${id}-step-secret`

  const claimedStep = Effect.gen(function* () {
    const admitted = yield* admit()
    const lease = leaseOf(yield* claimRun(admitted.id))
    yield* launchStep(lease, 'implement')
    yield* withStore(store => store.suspend(lease))

    return yield* claimStepOf(admitted.id)
  })

  const credentialOf = (claimed: ClaimedAgentStep) => ({
    attemptId: claimed.attempt.id,
    secret,
    credential: mintStepCredential(secret, {
      stepAttemptId: claimed.attempt.id,
      leaseId: claimed.unit.leaseId ?? '',
      fencingToken: claimed.unit.fencingToken ?? ''
    })
  })

  const ask = (claimed: ClaimedAgentStep, finished?: string) =>
    withStore(store =>
      store.askAboutRefusedPush(stepLease(claimed), {
        ...refused,
        ...(finished === undefined ? undefined : { commit: finished })
      })
    )

  const checkpoint = (claimed: ClaimedAgentStep) => ({
    ref: `refs/kitman/checkpoints/${claimed.run.id}/${claimed.attempt.id}`,
    revision: 'd'.repeat(40)
  })

  const asked = (claimed: ClaimedAgentStep) =>
    withDb(db =>
      db.select().from(questions).where(eq(questions.runId, claimed.run.id)).orderBy(asc(questions.createdAt))
    )

  const open = (claimed: ClaimedAgentStep) =>
    Effect.map(asked(claimed), rows => rows.filter(({ status }) => status === 'open'))

  const answer = (questionId: string, value: string) =>
    withStore(store =>
      store.answerQuestion({ questionId, value, answeredByUserId: 'user-1', idempotencyKey: createId() })
    )

  /** Submits the Output, keeps the finished work and asks about it, as the Runner does. */
  const held = Effect.gen(function* () {
    const claimed = yield* claimedStep
    yield* withDb(db =>
      db
        .update(stepAttempts)
        .set({ submittedOutputJson: { done: 'yes' }, deadlineAt: toDate(wallClockMillis() + 60_000) })
        .where(eq(stepAttempts.id, claimed.attempt.id))
    )
    yield* withStore(store => store.recordCheckpoint(stepLease(claimed), checkpoint(claimed)))
    yield* ask(claimed, commit)
    yield* withStore(store => store.releaseAgentStep(stepLease(claimed)))

    return claimed
  })

  /** Whether the Run's Step is on offer to such a Runner; it takes every other Step on offer. */
  const offered = (runId: string, input: Parameters<typeof claimStep>[0] = {}) =>
    Effect.gen(function* () {
      for (let claimed = yield* claimStep(input); claimed !== undefined; claimed = yield* claimStep(input))
        if (claimed.run.id === runId) return true

      return false
    })

  it.live('asks once while the agent works, naming the file and the permission, and does not park the Step', () =>
    Effect.gen(function* () {
      const claimed = yield* run(claimedStep)
      yield* run(ask(claimed))
      yield* run(ask(claimed))

      const [question, ...others] = yield* run(asked(claimed))

      expect(others).toEqual([])
      expect(question).toMatchObject({ status: 'open', humanOnly: true, stepAttemptId: claimed.attempt.id })
      expect(question?.prompt).toContain(refused.file)
      expect(question?.prompt).toContain('`workflows` permission')
      expect(yield* run(withStore(store => store.heartbeatAgentStep(stepLease(claimed))))).toMatchObject({
        questionOpen: false
      })

      // Released, as at a Runner's update, the agent carries on without an answer, which was not its question's.
      yield* run(withStore(store => store.releaseAgentStep(stepLease(claimed))))
      const again = yield* run(claimStepOf(claimed.run.id))
      expect(again.attempt.id).toBe(claimed.attempt.id)
      expect(again).not.toHaveProperty('lastQuestion')
      expect(again.launch.finishedWork).toBeUndefined()
    })
  )

  it.live("keeps its Question beside the agent's own, which alone parks the Step", () =>
    Effect.gen(function* () {
      const claimed = yield* run(claimedStep)
      yield* run(ask(claimed))
      yield* run(
        RunService.use(
          service =>
            service.askFromStep?.({
              ...credentialOf(claimed),
              prompt: 'Which registry?',
              informationOnly: true,
              recommendationReason: 'Only a person knows it.'
            }) ?? Effect.die('no Step Questions')
        )
      )

      expect((yield* run(open(claimed))).map(({ prompt }) => prompt)).toEqual([
        expect.stringContaining(refused.file),
        'Which registry?'
      ])
      expect(yield* run(withStore(store => store.heartbeatAgentStep(stepLease(claimed))))).toMatchObject({
        questionOpen: true
      })
    })
  )

  it.live(
    "leaves the Step's budget clock alone while the agent works on, and stands it still for the agent's own",
    () =>
      Effect.gen(function* () {
        const claimed = yield* run(claimedStep)
        const hour = 60 * 60_000
        const deadlineAt = toDate(wallClockMillis() + hour)

        yield* run(
          withDb(db =>
            db
              .update(stepAttempts)
              .set({
                deadlineAt,
                launchJson: sql`${stepAttempts.launchJson} || ${`{"timeoutMillis": ${hour}}`}::jsonb`
              })
              .where(eq(stepAttempts.id, claimed.attempt.id))
          )
        )

        const attempt = Effect.gen(function* () {
          const [row] = yield* withDb(db =>
            db.select().from(stepAttempts).where(eq(stepAttempts.id, claimed.attempt.id)).limit(1)
          )

          return row ?? (yield* Effect.die('no attempt'))
        })

        yield* run(ask(claimed))
        expect((yield* run(attempt)).deadlineAt).toEqual(deadlineAt)

        yield* run(
          RunService.use(
            service =>
              service.askFromStep?.({
                ...credentialOf(claimed),
                prompt: 'May I go on?',
                options: ['Yes', 'No'],
                recommended: 'Yes',
                recommendationReason: 'It is safe.',
                humanOnly: true
              }) ?? Effect.die('no Step Questions')
          )
        )
        expect((yield* run(attempt)).deadlineAt).toBeNull()

        const [aboutPush, own] = yield* run(open(claimed))
        yield* run(answer(aboutPush?.id ?? '', 'I will push it myself'))
        expect((yield* run(attempt)).deadlineAt).toBeNull()

        yield* run(
          withDb(db =>
            db
              .update(questions)
              .set({ createdAt: sql`${questions.resolvedAt} - interval '30 minutes'` })
              .where(eq(questions.id, aboutPush?.id ?? ''))
          )
        )
        yield* run(answer(own?.id ?? '', 'Yes'))

        const goingOn = yield* run(attempt)
        expect(goingOn.deadlineAt).not.toBeNull()
        expect(yield* run(withDb(db => spentTime(db, goingOn, toDate(wallClockMillis()))))).toBeUndefined()
      })
  )

  it.live('does not ask again of a Run whose person said they push the work themselves', () =>
    Effect.gen(function* () {
      const claimed = yield* run(claimedStep)
      yield* run(ask(claimed))
      const [question] = yield* run(open(claimed))
      yield* run(answer(question?.id ?? '', 'I will push it myself'))

      const next = yield* run(
        Effect.gen(function* () {
          yield* withDb(db =>
            db
              .update(workUnits)
              .set({ leaseExpiresAt: toDate(wallClockMillis() - 60_000) })
              .where(eq(workUnits.id, claimed.attempt.id))
          )

          return yield* claimStepOf(claimed.run.id, { replica: replicaB })
        })
      )

      expect(next.attempt.id).not.toBe(claimed.attempt.id)
      yield* run(ask(next))
      expect(yield* run(asked(claimed))).toHaveLength(1)
    })
  )

  it.live('holds finished work for a person, past its time budget, and says how to push it', () =>
    Effect.gen(function* () {
      const claimed = yield* run(held)
      const { ref } = checkpoint(claimed)
      const [question] = yield* run(open(claimed))

      expect(question).toMatchObject({ humanOnly: true, options: ['Permission granted', 'Commit pushed'] })

      for (const named of [
        refused.file,
        '`workflows` permission',
        commit,
        `git fetch origin ${ref}`,
        claimed.attempt.branch
      ])
        expect(question?.prompt).toContain(named)

      const [attempt] = yield* run(
        withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, claimed.attempt.id)))
      )

      expect(attempt).toMatchObject({ status: 'waiting', deadlineAt: null })
      expect(yield* run(offered(claimed.run.id))).toBe(false)
    })
  )

  it.live('quotes the branch in the commands a person pastes, whoever named it', () =>
    Effect.gen(function* () {
      const claimed = yield* run(claimedStep)
      const branch = "fix/$(id);it's"
      yield* run(withDb(db => db.update(stepAttempts).set({ branch }).where(eq(stepAttempts.id, claimed.attempt.id))))
      yield* run(withStore(store => store.recordCheckpoint(stepLease(claimed), checkpoint(claimed))))
      yield* run(ask(claimed, commit))
      const [question] = yield* run(open(claimed))

      expect(question?.prompt).toContain(`git push origin '${commit}:refs/heads/fix/$(id);it'\\''s'\n`)
    })
  )

  it.live('asks about finished work once, however often the Runner asks', () =>
    Effect.gen(function* () {
      const claimed = yield* run(claimedStep)
      yield* run(withStore(store => store.recordCheckpoint(stepLease(claimed), checkpoint(claimed))))
      yield* run(ask(claimed, commit))
      yield* run(ask(claimed, commit))

      expect(yield* run(asked(claimed))).toHaveLength(1)
    })
  )

  it.live('refuses to hold work no checkpoint keeps', () =>
    Effect.gen(function* () {
      const claimed = yield* run(claimedStep)

      expect(yield* failure(ask(claimed, commit))).toBe('invalid_state')
      expect(yield* run(asked(claimed))).toEqual([])
    })
  )

  it.live('offers the answered Step only to a Runner that pushes held work, with its checkpoint and its Output', () =>
    Effect.gen(function* () {
      const claimed = yield* run(held)
      const [question] = yield* run(open(claimed))
      yield* run(answer(question?.id ?? '', 'Commit pushed'))
      yield* run(
        withOperations(operations =>
          operations.steer({
            runId: claimed.run.id,
            text: 'Keep the job names',
            sender: { actorType: 'human', actorId: 'user-1' },
            idempotencyKey: createId()
          })
        )
      )

      expect(yield* run(offered(claimed.run.id, { pushesFinishedWork: false }))).toBe(false)

      const again = yield* run(claimStepOf(claimed.run.id, { replica: replicaB }))
      expect(again.attempt.id).toBe(claimed.attempt.id)
      expect(again.launch.finishedWork).toBe(true)
      // No agent runs to take a steer, so it waits for the Run's next one.
      expect(again.steering).toEqual([])
      expect(yield* run(withStore(store => store.resumePoint(stepLease(again))))).toEqual(checkpoint(claimed))

      yield* run(
        withStore(store => store.completeAgentStep(stepLease(again), { status: 'completed', revision: commit }))
      )
      const resumed = yield* run(claimRun(claimed.run.id))
      expect(resumed.journal.deferreds['agent_work/implement']).toEqual(journalSuccess({ done: 'yes' }))
    })
  )

  it.live('keeps the work finished when the Runner that pushes it is lost', () =>
    Effect.gen(function* () {
      const claimed = yield* run(held)
      const [question] = yield* run(open(claimed))
      yield* run(answer(question?.id ?? '', 'Permission granted'))
      const pushing = yield* run(claimStepOf(claimed.run.id))

      const next = yield* run(
        Effect.gen(function* () {
          yield* withDb(db =>
            db
              .update(workUnits)
              .set({ leaseExpiresAt: toDate(wallClockMillis() - 60_000) })
              .where(eq(workUnits.id, pushing.attempt.id))
          )

          return yield* claimStepOf(claimed.run.id, { replica: replicaB })
        })
      )

      expect(next.attempt.id).not.toBe(claimed.attempt.id)
      expect(next.launch.finishedWork).toBe(true)
      expect(next.attempt.submittedOutputJson).toEqual({ done: 'yes' } satisfies JsonObject)
      expect(yield* run(withStore(store => store.resumePoint(stepLease(next))))).toEqual(checkpoint(claimed))
    })
  )

  it.live('lets a Run push workflow files only once a person granted the permission', () =>
    Effect.gen(function* () {
      const granted = (claimed: ClaimedAgentStep) => run(withStore(store => store.workflowsGranted(claimed.attempt.id)))

      const claimed = yield* run(held)
      const other = yield* run(claimedStep)
      expect(yield* granted(claimed)).toBe(false)

      const [question] = yield* run(open(claimed))
      yield* run(answer(question?.id ?? '', 'Permission granted'))
      expect(yield* granted(claimed)).toBe(true)
      expect(yield* granted(other)).toBe(false)
    })
  )

  it.live("takes no grant from a Loop's own Question, whatever it is named and offers", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      for (const step of ['x:push-refused', 'x:finished-push-refused:y']) {
        yield* run(
          withStore(store =>
            store.putQuestion(lease, {
              step,
              prompt: 'Ship?',
              options: ['Permission granted', 'No'],
              deferredName: `ask/${step}`
            })
          )
        )

        const [question] = yield* run(
          withDb(db =>
            db
              .select()
              .from(questions)
              .where(and(eq(questions.runId, admitted.id), eq(questions.status, 'open')))
          )
        )

        yield* run(answer(question?.id ?? '', 'Permission granted'))
      }

      expect(yield* run(withStore(store => store.workflowsGranted(lease.workUnitId)))).toBe(false)
    })
  )

  it.live('keeps the Question asked while the agent worked open for the next attempt, until the Step ends', () =>
    Effect.gen(function* () {
      const claimed = yield* run(claimedStep)
      yield* run(ask(claimed))

      const next = yield* run(
        Effect.gen(function* () {
          yield* withDb(db =>
            db
              .update(workUnits)
              .set({ leaseExpiresAt: toDate(wallClockMillis() - 60_000) })
              .where(eq(workUnits.id, claimed.attempt.id))
          )

          return yield* claimStepOf(claimed.run.id, { replica: replicaB })
        })
      )

      expect(next.attempt.id).not.toBe(claimed.attempt.id)
      yield* run(ask(next))
      expect((yield* run(asked(claimed))).map(({ status }) => status)).toEqual(['open'])

      yield* run(
        withStore(store => store.completeAgentStep(stepLease(next), { status: 'failed', failureSummary: 'It broke' }))
      )
      expect((yield* run(asked(claimed))).map(({ status }) => status)).toEqual(['no_longer_needed'])
    })
  )
})
