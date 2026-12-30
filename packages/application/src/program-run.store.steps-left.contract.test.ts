import { expect, it } from '@effect/vitest'
import { createId, mintStepCredential } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { questions, runnerLosses, runs, stepAttempts, workUnits } from '@kitman/db'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { ClaimedAgentStep } from './program-run.store'
import { contract, createProgramRunHarness, withDb, withStore } from './program-run.store.test-support'
import { RunFileStore } from './run-file.store'
import { RunService } from './run.service'

const minute = 60_000

contract('An agent Step whose agent works on in an Environment without its Runner', () => {
  const h = createProgramRunHarness('steps-left')
  const { runnerId, replicaB, run, admit, claimRun, leaseOf, launchStep, claimStep, claimStepOf, stepLease } = h
  const { workspaceId, failure, reofferEveryExpiredLease } = h
  const elsewhere = { runner: `${runnerId}-personal` }

  /** A Step `build` whose agent started in `ranIn`. */
  const working = (ranIn: 'vm' | 'srt' = 'vm') =>
    Effect.gen(function* () {
      const admitted = yield* admit()
      const lease = leaseOf(yield* claimRun(admitted.id))
      yield* launchStep(lease, 'build')
      yield* withStore(store => store.suspend(lease))
      const claimed = yield* claimStepOf(admitted.id)
      yield* withStore(store => store.heartbeatAgentStep(stepLease(claimed), undefined, { ranIn }))

      return claimed
    })

  /** Its Runner died: it was last heard from `minutes` ago. */
  const goneFor = (claimed: ClaimedAgentStep, minutes: number) =>
    withDb(db =>
      db
        .update(workUnits)
        .set({
          lastHeartbeatAt: toDate(wallClockMillis() - minutes * minute),
          leaseExpiresAt: toDate(wallClockMillis() - (minutes - 1) * minute)
        })
        .where(eq(workUnits.id, claimed.attempt.id))
    )

  const attemptsOf = (runId: string) =>
    run(
      withDb(db =>
        db
          .select({ attempt: stepAttempts.attempt, status: stepAttempts.status })
          .from(stepAttempts)
          .where(eq(stepAttempts.runId, runId))
          .orderBy(stepAttempts.attempt)
      )
    )

  const holdOf = (claimed: ClaimedAgentStep) =>
    run(withStore(store => store.workUnitHolds(runnerId, [claimed.attempt.id]))).pipe(
      Effect.map(([hold]) => hold?.state)
    )

  it.live('keeps the same attempt and its Output for its own Runner, which names it as its own', () =>
    Effect.gen(function* () {
      const first = yield* run(working())
      const { id } = first.attempt

      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { summary: 'done' } })
            .where(eq(stepAttempts.id, id))
        )
      )
      yield* run(goneFor(first, 9))
      yield* reofferEveryExpiredLease

      expect(yield* run(claimStep(elsewhere))).toBeUndefined()
      // It cannot say yet what its Environments hold, as while its Engine is away.
      expect(yield* run(claimStep())).toBeUndefined()

      const again = yield* run(claimStep({ replica: replicaB, carriesOn: [id] }))

      expect(again?.attempt).toMatchObject({ id, attempt: 1, submittedOutputJson: { summary: 'done' } })
      expect(again?.unit.leaseId).not.toBe(first.unit.leaseId)
      expect(yield* attemptsOf(first.run.id)).toEqual([{ attempt: 1, status: 'waiting' }])
      expect(yield* run(withDb(db => db.select().from(runnerLosses).where(eq(runnerLosses.workUnitId, id))))).toEqual(
        []
      )
    })
  )

  it.live('retries it on another Runner once its own has been gone for 10 minutes', () =>
    Effect.gen(function* () {
      const first = yield* run(working())

      yield* run(goneFor(first, 11))
      yield* reofferEveryExpiredLease

      const retry = yield* run(claimStepOf(first.run.id, elsewhere))

      expect(retry.attempt).toMatchObject({ attempt: 2, retryOfAttemptId: first.attempt.id })
      expect(yield* attemptsOf(first.run.id)).toEqual([
        { attempt: 1, status: 'failed' },
        { attempt: 2, status: 'waiting' }
      ])
      // What its own Runner reads as it returns, and deletes the Environment for.
      expect(yield* holdOf(first)).toBe('settled')
      expect(yield* run(claimStep({ carriesOn: [first.attempt.id] }))).toBeUndefined()
    })
  )

  it.live('retries it at once on its own Runner when that has no Environment for it any more', () =>
    Effect.gen(function* () {
      const first = yield* run(working())

      yield* run(goneFor(first, 2))

      const retry = yield* run(claimStep({ carriesOn: [] }))

      expect(retry?.attempt).toMatchObject({ attempt: 2, retryOfAttemptId: first.attempt.id })
    })
  )

  it.live('retries one that ran in no Environment as soon as its lease ends', () =>
    Effect.gen(function* () {
      const first = yield* run(working('srt'))

      yield* run(goneFor(first, 2))

      expect((yield* run(claimStepOf(first.run.id, elsewhere))).attempt.attempt).toBe(2)
    })
  )

  it.live('offers it to its own Runner at once after a stop that left the agent, whose credential still holds', () =>
    Effect.gen(function* () {
      const first = yield* run(working())
      const { id } = first.attempt
      const lease = stepLease(first)
      const secret = 'step-secret'

      const credential = mintStepCredential(secret, {
        stepAttemptId: id,
        leaseId: lease.leaseId,
        fencingToken: lease.fencingToken
      })

      yield* run(withStore(store => store.leaveAgentStep(lease)))

      expect(yield* holdOf(first)).toBe('unclaimed')
      expect(yield* run(claimStep(elsewhere))).toBeUndefined()
      yield* run(
        RunService.use(
          service =>
            service.recordStepRefusal?.({
              attemptId: id,
              credential,
              secret,
              operation: 'by the agent still at work'
            }) ?? Effect.die('no StepAttempt credentials')
        )
      )

      const again = yield* run(claimStep({ carriesOn: [id] }))

      expect(again?.attempt).toMatchObject({ id, attempt: 1 })
    })
  )

  it.live(
    'keeps the credential the agent holds valid once its Runner takes it again, until that Runner follows it',
    () =>
      Effect.gen(function* () {
        const first = yield* run(working())
        const { id } = first.attempt
        const secret = 'step-secret'

        const credentialOf = ({ leaseId, fencingToken }: { leaseId: string; fencingToken: string }) =>
          mintStepCredential(secret, { stepAttemptId: id, leaseId, fencingToken })

        const refuse = (credential: string) =>
          RunService.use(
            service =>
              service.recordStepRefusal?.({ attemptId: id, credential, secret, operation: 'by the agent at work' }) ??
              Effect.die('no StepAttempt credentials')
          )

        const held = credentialOf(stepLease(first))
        yield* run(withStore(store => store.leaveAgentStep(stepLease(first))))
        const again = yield* run(claimStep({ carriesOn: [id] }))

        if (again === undefined) return yield* Effect.die('the Step was not taken again')
        yield* run(goneFor(again, 2))
        const third = yield* run(claimStep({ carriesOn: [id] }))

        if (third === undefined) return yield* Effect.die('the Step was not taken a third time')
        yield* run(refuse(held))
        yield* run(refuse(credentialOf(stepLease(again))))

        yield* run(withStore(store => store.heartbeatAgentStep(stepLease(third), undefined, { ranIn: 'vm' })))

        expect(yield* failure(refuse(held))).toBe('forbidden')
        expect(yield* failure(refuse(credentialOf(stepLease(again))))).toBe('forbidden')
        yield* run(refuse(credentialOf(stepLease(third))))
      })
  )

  it.live('goes back to its own Runner while its Run is paused, and while the agent waits on a Question', () =>
    Effect.gen(function* () {
      const first = yield* run(working())
      const { id, runId, stepKey, workspaceId, teamId } = first.attempt

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db
              .update(runs)
              .set({ pausedAt: toDate(wallClockMillis()) })
              .where(eq(runs.id, runId))
            yield* db.insert(questions).values({
              id: createId(),
              workspaceId,
              teamId,
              runId,
              stepKey,
              stepAttemptId: id,
              waitId: `${id}-wait`,
              prompt: 'Which one?',
              responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
              status: 'open'
            })
          })
        )
      )
      yield* run(goneFor(first, 2))

      expect((yield* run(claimStep({ carriesOn: [id] })))?.attempt.id).toBe(id)
    })
  )

  it.live('takes the files its agent attaches until its lease can no longer be taken again', () =>
    Effect.gen(function* () {
      const first = yield* run(working())
      const lease = stepLease(first)

      const attach = RunFileStore.use(files =>
        files.requireLive({
          workspaceId,
          runId: first.run.id,
          stepAttempt: { stepAttemptId: first.attempt.id, leaseId: lease.leaseId, fencingToken: lease.fencingToken }
        })
      )

      yield* run(goneFor(first, 2))
      yield* run(attach)
      yield* run(goneFor(first, 11))
      expect(yield* failure(attach)).toBe('stale_lease')
    })
  )
})
