import { describe, expect, it } from '@effect/vitest'
import type { JsonObject } from '@kitman/core/runtime-type'
import {
  createId,
  journalFailure,
  JournalStepFailed,
  journalSuccess,
  LiveEventTypes,
  mintStepCredential,
  type AttemptTokens,
  type BoundaryChange,
  type RunnerAppliedChange,
  type CatchUp
} from '@kitman/core'
import { conversationSessionName } from '@kitman/core/harness-session'
import { digestSha256 } from '@kitman/core/crypto'
import { Answer } from '@kitman/core/question-answer'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import { encodeJsonStringSync } from '@kitman/core/json'
import {
  agents,
  changeRequests,
  driftReports,
  liveEvents,
  runBoundaries,
  members,
  notifications,
  kitVersions,
  questions,
  runFiles,
  runnerHarnessHolds,
  runnerLosses,
  runners,
  runJournalClocks,
  runs,
  stepAttempts,
  storageDisposals,
  teamDeliverySettings,
  users,
  workSessionUpdates,
  workUnits
} from '@kitman/db'
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import { seedTask } from '@kitman/db/test-tasks'
import * as Effect from 'effect/Effect'
import * as Schedule from 'effect/Schedule'
import { KitmanDb } from './db'
import {
  type ClaimedAgentStep,
  type ProgramLease,
  type ProgramRunStore,
  type ProgramRunStoreValue
} from './program-run.store'
import { maxUnrecordedLeases } from './program-run/shared'
import { launchedColumns } from './run-displays'
import { failedRunner, lossesLimit, lostEnvironment, recordLoss } from './program-run/lost-runners'
import { RunService } from './run.service'
import { ObjectStorage } from './object-storage'
import { RunFileStore } from './run-file.store'
import { reserveStorage, useStorage, workspaceStorageUsage } from './workspace-storage'
import {
  contract,
  createProgramRunHarness,
  activeWorkUnits,
  humanActor as actor,
  quotaBytes,
  withStore,
  withOperations,
  withDb
} from './program-run.store.test-support'
import {
  checkpointConversation as checkpointConversationIn,
  fileRow,
  keepSession as keepSessionIn,
  session
} from './program-run.store.steps.test-support'

contract('ProgramRunStore journal against Postgres', () => {
  const h = createProgramRunHarness('steps')

  const {
    id,
    workspaceId,
    teamId,
    runnerId,
    replicaA,
    replicaB,
    loopSlug,
    digest,
    repositoryOwner,
    run,
    reofferEveryExpiredLease,
    failure,
    admit,
    claim,
    leaseOf,
    claimRun,
    launchStep,
    claimStep,
    claimStepOf,
    stepLease
  } = h

  const ranOut = (lease: ProgramLease) =>
    withDb(db =>
      db
        .update(workUnits)
        .set({ leaseExpiresAt: toDate(wallClockMillis() - 60_000) })
        .where(eq(workUnits.id, lease.workUnitId))
    )

  const disposalOf = (objectKey: string) =>
    withDb(db =>
      db
        .select({ bytes: storageDisposals.bytes, purpose: storageDisposals.purpose })
        .from(storageDisposals)
        .where(eq(storageDisposals.objectKey, objectKey))
    )

  /** An upload a maker started on `runId` and never completed. */
  const uploading = (runId: string) =>
    withDb(db =>
      db.transaction(tx =>
        Effect.gen(function* () {
          const fileId = createId()
          const objectKey = `${id}/uploads/${fileId}`

          yield* reserveStorage(tx, { workspaceId, purpose: 'run_file', bytes: 7, quotaBytes: 1024 ** 4 })
          yield* tx.insert(runFiles).values({
            id: fileId,
            workspaceId,
            runId,
            step: 'screenshots',
            madeBy: 'program',
            name: fileId,
            contentType: 'text/plain',
            kind: 'text',
            byteSize: 7,
            sha256: digestSha256('started', 'hex'),
            status: 'uploading',
            objectKey,
            slotExpiresAt: toDate(wallClockMillis() + 60_000)
          })

          return { fileId, objectKey }
        })
      )
    )

  const discarded = (upload: { readonly fileId: string; readonly objectKey: string }) =>
    Effect.gen(function* () {
      const [file] = yield* run(
        withDb(db => db.select({ status: runFiles.status }).from(runFiles).where(eq(runFiles.id, upload.fileId)))
      )

      return { status: file?.status, queued: (yield* run(disposalOf(upload.objectKey))).length }
    })

  it.live('discards an upload left open when its Run finishes, and releases its bytes', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const before = (yield* run(withDb(db => workspaceStorageUsage(db, workspaceId)))).run_file
      const upload = yield* run(uploading(admitted.id))

      yield* run(withStore(store => store.finish(lease, { status: 'completed', output: { greeting: 'hi' } })))

      expect(yield* discarded(upload)).toEqual({ status: 'rejected', queued: 1 })
      expect((yield* run(withDb(db => workspaceStorageUsage(db, workspaceId)))).run_file).toEqual(before)
    })
  )

  it.live('discards an upload left open when its Run is stopped', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const upload = yield* run(uploading(admitted.id))

      yield* run(withStore(store => store.stop(admitted.id)))

      expect(yield* discarded(upload)).toEqual({ status: 'rejected', queued: 1 })
    })
  )

  it.live('pins a Run to the newest bundle and offers it to a replica', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      expect(admitted).toMatchObject({ loopDigest: digest, status: 'running' })

      const claimed = yield* run(claimRun(admitted.id))

      expect(claimed).toMatchObject({
        loopDigest: digest,
        input: { name: 'Ada' },
        journal: { activities: {}, deferreds: {} }
      })
      expect(Number(claimed.lease.fencingToken)).toBe(1)
    })
  )

  it.live('refuses a journal write from a stale lease', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      const stale = yield* run(
        Effect.gen(function* () {
          for (let tries = 0; tries < 20; tries++) {
            const claimed = yield* claim(replicaA, toDate(wallClockMillis() - 10 * 60_000))

            if (claimed?.runId === admitted.id) return claimed
          }

          return yield* Effect.die('not claimed')
        })
      )

      const current = yield* run(claimRun(admitted.id, replicaB))

      expect(Number(current.lease.fencingToken)).toBe(Number(stale.lease.fencingToken) + 1)

      const record = (lease: ProgramLease) =>
        withStore(store => store.recordActivity(lease, { name: 'greet', attempt: 1, exit: journalSuccess('hi') }))

      expect(yield* failure(record(leaseOf(stale)))).toBe('stale_lease')
      yield* run(record(leaseOf(current)))

      const journal = yield* run(withStore(store => store.journal(admitted.id)))

      expect(journal.activities).toEqual({ 'greet/1': journalSuccess('hi') })
    })
  )

  it.live('resolves a deferred once and refuses an oversize entry', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const done = (value: string) =>
        withStore(store => store.deferredDone(lease, { name: 'signal', exit: journalSuccess(value) }))

      yield* run(done('first'))
      expect(yield* failure(done('second'))).toBe('deferred_already_resolved')
      expect(yield* failure(done('x'.repeat(300 * 1024)))).toBe('journal_entry_too_large')

      const journal = yield* run(withStore(store => store.journal(admitted.id)))

      expect(journal.deferreds).toEqual({ signal: journalSuccess('first') })
    })
  )

  it.live('keeps the crashes in a row of a program given back unstarted', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const claimLease = Effect.map(claimRun(admitted.id), leaseOf)

      const crash = Effect.flatMap(claimLease, lease =>
        withStore(store => store.release(lease, { reason: 'it exited with code 2' }))
      )

      for (let crashes = 0; crashes < 4; crashes++) expect((yield* run(crash)).exhausted).toBe(false)
      yield* run(
        Effect.flatMap(claimLease, lease => withStore(store => store.releaseUnstarted(lease, 'orchestration')))
      )

      expect((yield* run(crash)).exhausted).toBe(true)
    })
  )

  it.live('fails a Run whose program crashed five times in a row, and tells its Delivery Owner', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      // It begins partway through a credential, which no redaction would recognise, and holds a NUL.
      const written = 'cdefghijklmnop0123456789 Loading the Kit\u0000\nThe Kit carries no Loop "missing"'

      const release = (crashed: boolean) =>
        Effect.flatMap(claimRun(admitted.id), claimed =>
          Effect.map(
            withStore(store =>
              store.release(
                leaseOf(claimed),
                crashed ? { reason: 'it exited with code 2', output: written, outputCut: true } : undefined
              )
            ),
            released => ({ ...released, lease: leaseOf(claimed) })
          )
        )

      // A release that is not a crash starts the count again.
      for (let crash = 0; crash < 4; crash++) expect((yield* run(release(true))).exhausted).toBe(false)
      expect((yield* run(release(false))).exhausted).toBe(false)

      for (let crash = 0; crash < 4; crash++) expect((yield* run(release(true))).exhausted).toBe(false)

      const fifth = yield* run(release(true))

      expect(fifth.exhausted).toBe(true)
      yield* run(
        withStore(store =>
          store.finish(fifth.lease, { status: 'failed', failureSummary: fifth.failureSummary ?? '', died: true })
        )
      )

      const [failed] = yield* run(
        withDb(db =>
          db
            .select({ status: runs.status, failureSummary: runs.failureSummary })
            .from(runs)
            .where(eq(runs.id, admitted.id))
        )
      )

      const told = yield* run(
        withDb(db =>
          db
            .select({ recipient: notifications.recipientUserId })
            .from(notifications)
            .where(
              and(
                eq(notifications.kind, 'run_failed'),
                eq(notifications.subjectKind, 'run'),
                eq(notifications.subjectId, admitted.id)
              )
            )
        )
      )

      expect(failed).toEqual({
        status: 'failed',
        failureSummary:
          'Its program crashed 5 times in a row: it exited with code 2: …Loading the Kit\nThe Kit carries no Loop "missing"'
      })
      expect(told).toEqual([{ recipient: 'user-1' }])
      expect(yield* run(activeWorkUnits(admitted.id))).toBe(0)
    })
  )

  it.live(
    'fails a Run whose lease ran out five times in a row with nothing recorded, and says what it recorded last',
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const claimLease = Effect.map(claimRun(admitted.id), leaseOf)

        const sweep = withStore(store => store.reofferExpiredLeases())
        const lapse = Effect.flatMap(claimLease, ranOut)

        const state = withDb(db =>
          db
            .select({ status: runs.status, failureSummary: runs.failureSummary })
            .from(runs)
            .where(eq(runs.id, admitted.id))
        )

        const record = (name: string) =>
          Effect.flatMap(claimLease, lease =>
            Effect.andThen(
              withStore(store => store.recordActivity(lease, { name, attempt: 1, exit: journalSuccess('done') })),
              ranOut(lease)
            )
          )

        // Taken over by the next claim, or swept first: each counts once.
        yield* run(Effect.repeat(lapse, { times: 2 }))
        yield* run(Effect.andThen(lapse, sweep))
        yield* run(record('step/reported'))
        yield* run(sweep)

        // The lease that recorded something is not the first of the five.
        for (let lapses = 0; lapses < 4; lapses++) yield* run(Effect.andThen(lapse, sweep))
        expect(yield* run(state)).toEqual([{ status: 'running', failureSummary: null }])

        yield* run(lapse)
        yield* run(sweep)

        expect(yield* run(state)).toEqual([
          {
            status: 'failed',
            failureSummary:
              'It was stuck: its lease ran out 5 times in a row with nothing recorded. The last entry in its journal is "step/reported".'
          }
        ])
        expect(yield* run(activeWorkUnits(admitted.id))).toBe(0)
      })
  )

  it.live('names the forge wait a stuck Run recorded last, or says its journal is empty', () =>
    Effect.gen(function* () {
      const stuckAfter = (record: (lease: ProgramLease) => Effect.Effect<void, Error, ProgramRunStore>) =>
        Effect.gen(function* () {
          const admitted = yield* admit()
          const recording = leaseOf(yield* claimRun(admitted.id))

          yield* record(recording)
          yield* withStore(store => store.release(recording))
          yield* withDb(db =>
            db
              .update(workUnits)
              .set({ unrecordedLeases: maxUnrecordedLeases - 1 })
              .where(eq(workUnits.id, recording.workUnitId))
          )
          yield* ranOut(leaseOf(yield* claimRun(admitted.id)))
          yield* withStore(store => store.reofferExpiredLeases())

          const [failed] = yield* withDb(db =>
            db.select({ failureSummary: runs.failureSummary }).from(runs).where(eq(runs.id, admitted.id))
          )

          return failed?.failureSummary
        })

      const waited = yield* run(
        stuckAfter(lease =>
          Effect.andThen(
            withStore(store =>
              store.recordActivity(lease, { name: 'step/reported', attempt: 1, exit: journalSuccess('done') })
            ),
            withStore(store =>
              store.scheduleClock(lease, {
                name: 'looked/unconfirmed/1',
                deferredName: 'DurableClock/looked/unconfirmed/1',
                firesAt: toDate(wallClockMillis() + 60_000)
              })
            )
          )
        )
      )

      expect(waited).toContain('The last entry in its journal is "looked/unconfirmed/1".')
      expect(yield* run(stuckAfter(() => Effect.void))).toContain('Its journal is empty.')
    })
  )

  it.live('counts no lease given back, or cut short as its Runner stopped serving the Run, as one that ran out', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const claimLease = Effect.map(claimRun(admitted.id), leaseOf)
      const sweep = withStore(store => store.reofferExpiredLeases())
      const lapses = Effect.repeat(Effect.andThen(Effect.flatMap(claimLease, ranOut), sweep), { times: 3 })

      const ownedBy = (lease: ProgramLease, leaseOwnerId: string) =>
        withDb(db => db.update(workUnits).set({ leaseOwnerId }).where(eq(workUnits.id, lease.workUnitId)))

      const endedEarly = [
        Effect.flatMap(claimLease, lease => withStore(store => store.releaseUnstarted(lease, 'orchestration'))),
        Effect.flatMap(claimLease, lease => withStore(store => store.release(lease, { reason: 'it exited' }))),
        Effect.andThen(
          Effect.flatMap(claimLease, lease => ownedBy(lease, 'a-runner-no-longer-there')),
          sweep
        )
      ]

      for (const ended of endedEarly) {
        yield* run(lapses)
        yield* run(ended)
      }

      yield* run(lapses)
      expect(
        yield* run(withDb(db => db.select({ status: runs.status }).from(runs).where(eq(runs.id, admitted.id))))
      ).toEqual([{ status: 'running' }])
    })
  )

  it.live(
    'refuses at its first crash a program whose Kit was built for a Runner protocol Kitman no longer serves',
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        const [pinned] = yield* run(
          withDb(db => db.select({ kitVersionId: runs.kitVersionId }).from(runs).where(eq(runs.id, admitted.id)))
        )

        yield* run(
          withDb(db =>
            db
              .update(kitVersions)
              .set({ protocolVersion: 3 })
              .where(eq(kitVersions.id, pinned?.kitVersionId ?? ''))
          )
        )

        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const released = yield* run(withStore(store => store.release(lease, { reason: 'it exited with code 2' })))

        expect(released).toEqual({
          exhausted: true,
          failureSummary: expect.stringMatching(
            /^Kitman refused its program: .* was built for Runner protocol 3, which this Kitman no longer serves/
          )
        })
      })
  )

  it.live('answers a Question only from its options, then offers one resume once the lease is released', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const question = yield* run(
        withStore(store =>
          store.putQuestion(lease, {
            step: 'proceed',
            prompt: 'Proceed?',
            options: ['yes', 'no'],
            deferredName: 'ask/proceed'
          })
        )
      )

      const answer = (value: string) =>
        withStore(store =>
          store.answerQuestion({
            questionId: question.id,
            value,
            answeredByUserId: 'user-1',
            idempotencyKey: createId()
          })
        )

      const waiting = withStore(store => store.waiting(admitted.id))

      expect(yield* run(waiting)).toEqual([{ kind: 'question', name: 'proceed', questionId: question.id }])
      expect(yield* failure(answer('maybe'))).toBe('answer_not_offered')
      expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({})

      // Answered while the Work Unit still holds the Run: the resume waits for its release.
      expect(yield* run(answer('yes'))).toMatchObject({ status: 'answered', answer: { value: 'yes' } })
      expect(yield* run(waiting)).toEqual([])
      expect(yield* failure(answer('no'))).toBe('question_not_open')
      expect(yield* run(activeWorkUnits(admitted.id))).toBe(1)

      yield* run(withStore(store => store.suspend(lease)))
      expect(yield* run(activeWorkUnits(admitted.id))).toBe(1)

      const resumed = yield* run(claimRun(admitted.id, replicaB))

      expect(resumed.journal.deferreds).toEqual({ 'ask/proceed': journalSuccess('yes') })
    })
  )

  it.live(
    "keeps a Question's recommendation and option descriptions, and refuses a recommendation it does not offer",
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))

        const question = yield* run(
          withStore(store =>
            store.putQuestion(lease, {
              step: 'proceed',
              prompt: 'Proceed?',
              options: ['yes', 'no'],
              optionDescriptions: { no: 'Stops the Run.' },
              recommended: 'yes',
              recommendationReason: 'The checks pass.',
              deferredName: 'ask/proceed'
            })
          )
        )

        expect(question).toMatchObject({
          optionDescriptions: { no: 'Stops the Run.' },
          recommended: 'yes',
          recommendationReason: 'The checks pass.'
        })
        expect(question.informationOnly).toBeUndefined()

        expect(
          yield* failure(
            withStore(store =>
              store.putQuestion(lease, {
                step: 'other',
                prompt: 'Proceed?',
                options: ['yes', 'no'],
                recommended: 'maybe',
                recommendationReason: 'Why not.',
                deferredName: 'ask/other'
              })
            )
          )
        ).toBe('recommendation_not_offered')
      })
  )

  it.live('answers a structured Question only with JSON its schema takes, naming what it takes', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const answerSchema = Answer.describe(
        Answer.struct({ approve: Answer.literal(true), why: Answer.optional(Answer.string({ minLength: 4 })) }),
        '{"approve":true}'
      )

      const put = (step: string, declared: Partial<Parameters<ProgramRunStoreValue['putQuestion']>[1]>) =>
        withStore(store =>
          store.putQuestion(lease, {
            step,
            prompt: 'Review it',
            answerSchema,
            recommended: '{"approve":true}',
            recommendationReason: 'It reads right.',
            deferredName: `ask/${step}`,
            ...declared
          })
        )

      const question = yield* run(put('review', {}))

      expect(question).toMatchObject({ freeText: false, answerSchema })

      const answer = (value: string) =>
        withStore(store =>
          store.answerQuestion({
            questionId: question.id,
            value,
            answeredByUserId: 'user-1',
            idempotencyKey: createId()
          })
        )

      for (const refused of ['approve', 'lgtm', '{"approve":false}', '{"approve":true,"why":"ok"}']) {
        const error = yield* run(Effect.flip(answer(refused)))

        expect(error).toMatchObject({ code: 'answer_not_accepted' })
        expect(String(error.message)).toContain('It accepts {"approve":true}')
      }

      expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({})
      expect(yield* run(answer('{"approve":true}'))).toMatchObject({ status: 'answered' })
      expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({
        'ask/review': journalSuccess({ answer: '{"approve":true}', by: 'person' })
      })

      for (const declared of [
        { recommended: 'Approve plan' },
        { default: '{"approve":true,"why":"ok"}' },
        { unattendedAuto: encodeJsonStringSync({ approve: true, why: 'x'.repeat(5000) }) },
        { answerSchema: { type: 'string', pattern: '^a' } },
        { answerSchema: { type: 'number' } },
        { options: ['{"approve":true}'] }
      ])
        expect(yield* failure(put('other', declared))).toBe('question_declaration_invalid')
    })
  )

  it.live('takes any answer to a free-text Question', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const question = yield* run(
        withStore(store => store.putQuestion(lease, { step: 'why', prompt: 'Why?', deferredName: 'ask/why' }))
      )

      expect(question).toMatchObject({ freeText: true })
      expect(question.options).toBeUndefined()

      const answered = yield* run(
        withStore(store =>
          store.answerQuestion({
            questionId: question.id,
            value: 'Because.',
            answeredByUserId: 'user-1',
            idempotencyKey: createId()
          })
        )
      )

      expect(answered).toMatchObject({ status: 'answered', answer: { value: 'Because.' } })
    })
  )

  it.live("an unattended Run takes a Question's default at once, and a late answer is refused saying so", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      yield* run(
        withDb(db =>
          db
            .update(runs)
            .set({
              triggerJson: {
                event: 'schedule.fired',
                eventId: createId(),
                occurredAt: toIso(wallClockMillis()),
                metadata: { requestedByUserId: 'user-1' }
              }
            })
            .where(eq(runs.id, admitted.id))
        )
      )

      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const question = yield* run(
        withStore(store =>
          store.putQuestion(lease, {
            step: 'fix',
            prompt: 'Start a fix?',
            options: ['Start a fix', 'Not now'],
            default: 'Not now',
            deferredName: 'ask/fix'
          })
        )
      )

      expect(question).toMatchObject({ status: 'answered', answer: { value: 'Not now', byDefault: true } })
      expect(question.answer?.answeredByUserId).toBeUndefined()
      expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({
        'ask/fix': journalSuccess('Not now')
      })

      const late = yield* run(
        Effect.flip(
          withStore(store =>
            store.answerQuestion({
              questionId: question.id,
              value: 'Start a fix',
              answeredByUserId: 'user-1',
              idempotencyKey: createId()
            })
          )
        )
      )

      expect(late.message).toContain('already took this Question\'s default, "Not now"')
    })
  )

  it.live('an attended Run waits for a person, and takes the default only once its timeout passes', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const question = yield* run(
        withStore(store =>
          store.putQuestion(lease, {
            step: 'merge',
            prompt: 'Merge now?',
            options: ['Merge', 'Wait'],
            default: 'Wait',
            timeoutMillis: 1_000,
            deferredName: 'ask/merge'
          })
        )
      )

      expect(question).toMatchObject({ status: 'open', default: 'Wait' })
      // A timeout shorter than a minute waits a minute, so a person is told first.
      const defaultAt = Date.parse(question.defaultAt ?? '')

      expect(defaultAt - Date.parse(question.createdAt)).toBeGreaterThanOrEqual(59_000)

      yield* run(withStore(store => store.answerDueDefaults(toDate(defaultAt - 1_000))))
      expect((yield* run(withStore(store => store.waiting(admitted.id)))).map(waiting => waiting.kind)).toEqual([
        'question'
      ])

      yield* run(withStore(store => store.answerDueDefaults(toDate(defaultAt + 1_000))))

      expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({
        'ask/merge': journalSuccess('Wait')
      })
      expect(yield* run(withStore(store => store.waiting(admitted.id)))).toEqual([])
    })
  )

  it.live(
    "takes a Question's full-auto answer at once in a full-auto Team, and waits for a person in a gated one",
    () =>
      Effect.gen(function* () {
        const put = (step: string) =>
          Effect.gen(function* () {
            const admitted = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(admitted.id)))

            return yield* run(
              withStore(store =>
                store.putQuestion(lease, {
                  step,
                  prompt: 'Merge now?',
                  options: ['Merge', 'Wait'],
                  default: 'Wait',
                  auto: 'Merge',
                  evidence: { review: 'review-1', head: 'abc123' },
                  timeoutMillis: 3_600_000,
                  deferredName: `ask/${step}`
                })
              )
            )
          })

        const evidenceOf = (questionId: string) =>
          run(
            Effect.map(
              withDb(db =>
                db.select({ evidence: questions.evidenceJson }).from(questions).where(eq(questions.id, questionId))
              ),
              ([row]) => row?.evidence
            )
          )

        const gated = yield* put('gated')

        expect(gated).toMatchObject({ status: 'open', default: 'Wait' })

        const byPerson = yield* run(
          withStore(store =>
            store.answerQuestion({
              questionId: gated.id,
              value: 'Merge',
              answeredByUserId: 'user-1',
              idempotencyKey: createId()
            })
          )
        )

        expect(byPerson).toMatchObject({ status: 'answered', answer: { value: 'Merge', answeredByUserId: 'user-1' } })
        expect(yield* evidenceOf(gated.id)).toEqual({ review: 'review-1', head: 'abc123' })

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .insert(teamDeliverySettings)
              .values({ teamId, workspaceId, delivery: 'auto' })
              .onConflictDoUpdate({
                target: teamDeliverySettings.teamId,
                set: { delivery: 'auto' }
              })
          )
        )

        const auto = yield* put('auto').pipe(
          Effect.ensuring(
            run(
              Effect.flatMap(KitmanDb, db =>
                db
                  .update(teamDeliverySettings)
                  .set({ delivery: 'gated' })
                  .where(eq(teamDeliverySettings.teamId, teamId))
              )
            ).pipe(Effect.orDie)
          )
        )

        expect(auto).toMatchObject({
          status: 'answered',
          default: 'Wait',
          answer: { value: 'Merge', byAuto: true, evidence: { review: 'review-1', head: 'abc123' } }
        })
        expect(auto.answer).not.toHaveProperty('byDefault')
        expect(yield* evidenceOf(auto.id)).toEqual({ review: 'review-1', head: 'abc123' })

        const late = yield* run(
          Effect.flip(
            withStore(store =>
              store.answerQuestion({
                questionId: auto.id,
                value: 'Wait',
                answeredByUserId: 'user-1',
                idempotencyKey: createId()
              })
            )
          )
        )

        expect(late.message).toBe(
          `Full auto already took this Question's answer, "Merge", so this answer changes nothing`
        )
      })
  )

  it.live(
    "takes a Question's unattended full-auto answer only in a full-auto Team's unattended Run, and asks an attended one",
    () =>
      Effect.gen(function* () {
        const put = (step: string, unattended: boolean) =>
          Effect.gen(function* () {
            const admitted = yield* run(admit())

            if (unattended)
              yield* run(
                withDb(db =>
                  db
                    .update(runs)
                    .set({
                      triggerJson: {
                        event: 'task.entered_pickup',
                        eventId: createId(),
                        occurredAt: toIso(wallClockMillis()),
                        metadata: { requestedByUserId: 'user-1' }
                      }
                    })
                    .where(eq(runs.id, admitted.id))
                )
              )

            const lease = leaseOf(yield* run(claimRun(admitted.id)))

            return yield* run(
              withStore(store =>
                store.putQuestion(lease, {
                  step,
                  prompt: 'Findings still stand. Build again?',
                  options: ['Taken over', 'Build again'],
                  unattendedAuto: 'Build again',
                  deferredName: `ask/${step}`
                })
              )
            )
          })

        expect(yield* put('gated-unattended', true)).toMatchObject({ status: 'open' })

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .insert(teamDeliverySettings)
              .values({ teamId, workspaceId, delivery: 'auto' })
              .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { delivery: 'auto' } })
          )
        )

        const [attended, unattended] = yield* Effect.all([put('attended', false), put('unattended', true)], {
          concurrency: 1
        }).pipe(
          Effect.ensuring(
            run(
              Effect.flatMap(KitmanDb, db =>
                db
                  .update(teamDeliverySettings)
                  .set({ delivery: 'gated' })
                  .where(eq(teamDeliverySettings.teamId, teamId))
              )
            ).pipe(Effect.orDie)
          )
        )

        expect(attended).toMatchObject({ status: 'open' })
        expect(attended).not.toHaveProperty('default')
        expect(unattended).toMatchObject({ status: 'answered', answer: { value: 'Build again', byAuto: true } })
        expect(unattended.answer).not.toHaveProperty('byDefault')
      })
  )

  it.live('takes a due default on the next tick after a transient failure, rather than dropping it', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const question = yield* run(
        withStore(store =>
          store.putQuestion(lease, {
            step: 'deploy',
            prompt: 'Deploy now?',
            options: ['Deploy', 'Wait'],
            default: 'Wait',
            timeoutMillis: 1_000,
            deferredName: 'ask/deploy'
          })
        )
      )

      const due = toDate(Date.parse(question.defaultAt ?? '') + 1_000)
      const fails = sql.identifier(`fail_answer_${question.id.replaceAll('-', '_')}`)

      const dropTrigger = run(
        withDb(db =>
          Effect.andThen(
            db.execute(sql`drop trigger if exists ${fails} on questions`),
            db.execute(sql`drop function if exists ${fails}()`)
          )
        )
      )

      // Answering this Question fails as a serialization failure would, once.
      yield* run(
        withDb(db =>
          Effect.andThen(
            db.execute(
              sql`create function ${fails}() returns trigger language plpgsql as $$ begin if new.id = ${sql.raw(`'${question.id}'`)} and new.status <> old.status then raise exception 'could not serialize' using errcode = '40001'; end if; return new; end $$`
            ),
            db.execute(sql`create trigger ${fails} before update on questions for each row execute function ${fails}()`)
          )
        )
      )

      yield* run(withStore(store => store.answerDueDefaults(due))).pipe(Effect.ensuring(dropTrigger))

      const [kept] = yield* run(
        withDb(db =>
          db
            .select({ status: questions.status, defaultAt: questions.defaultAt })
            .from(questions)
            .where(eq(questions.id, question.id))
        )
      )

      expect(kept).toEqual({ status: 'open', defaultAt: toDate(question.defaultAt ?? '') })

      yield* run(withStore(store => store.answerDueDefaults(due)))
      expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({
        'ask/deploy': journalSuccess('Wait')
      })
    })
  )

  it.live('refuses a default that is not one of the options', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      expect(
        yield* failure(
          withStore(store =>
            store.putQuestion(lease, {
              step: 'odd',
              prompt: 'Odd?',
              options: ['yes', 'no'],
              default: 'maybe',
              deferredName: 'ask/odd'
            })
          )
        )
      ).toBe('default_not_offered')
      expect(
        yield* failure(
          withStore(store =>
            store.putQuestion(lease, {
              step: 'odd-auto',
              prompt: 'Odd?',
              options: ['yes', 'no'],
              auto: 'maybe',
              deferredName: 'ask/odd-auto'
            })
          )
        )
      ).toBe('auto_not_offered')
    })
  )

  it.live('reads what several Runs wait on at once, each Run its own', () =>
    Effect.gen(function* () {
      const firesAt = toDate(wallClockMillis() + 3_600_000)
      const runIds: string[] = []

      for (const name of ['first', 'second']) {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))

        yield* run(
          withStore(store => store.scheduleClock(lease, { name, deferredName: `DurableClock/${name}`, firesAt }))
        )
        yield* run(withStore(store => store.suspend(lease)))
        runIds.push(admitted.id)
      }

      const [first, second] = runIds
      const waiting = yield* run(withStore(store => store.waitingOf([...runIds, `${createId()}-none`])))

      expect([...waiting.keys()].toSorted()).toEqual(runIds.toSorted())
      expect(waiting.get(first ?? '')).toEqual([{ kind: 'clock', name: 'first', firesAt: firesAt.toISOString() }])
      expect(waiting.get(second ?? '')).toEqual([{ kind: 'clock', name: 'second', firesAt: firesAt.toISOString() }])
    })
  )

  it.live('fires a due clock and offers the Run again', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const firesAt = toDate(wallClockMillis() + 600_000)

      yield* run(
        withStore(store => store.scheduleClock(lease, { name: 'nap', deferredName: 'DurableClock/nap', firesAt }))
      )
      yield* run(withStore(store => store.suspend(lease)))
      expect(yield* run(activeWorkUnits(admitted.id))).toBe(0)
      expect(yield* run(withStore(store => store.waiting(admitted.id)))).toEqual([
        { kind: 'clock', name: 'nap', firesAt: firesAt.toISOString() }
      ])

      // Its time comes only now, however long the steps before took.
      yield* run(
        withDb(db =>
          db
            .update(runJournalClocks)
            .set({ firesAt: toDate(wallClockMillis() - 1) })
            .where(eq(runJournalClocks.runId, admitted.id))
        )
      )
      yield* run(withStore(store => store.fireDueClocks()))

      // Another test process firing due clocks may hold this one (SKIP LOCKED); wait for whichever fired it to commit.
      yield* run(withStore(store => store.waiting(admitted.id))).pipe(
        // The fired Run's work goes back in the queue, which is no clock wait.
        Effect.repeat({
          until: waits => waits.every(wait => wait.kind === 'queue'),
          schedule: Schedule.spaced('20 millis')
        }),
        Effect.timeout('5 seconds')
      )

      const resumed = yield* run(claimRun(admitted.id))

      expect(resumed.journal.deferreds).toEqual({ 'DurableClock/nap': journalSuccess(null) })
    })
  )

  describe('once a test ends', () => {
    it.live('leaves a claimed Step behind', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))

        yield* run(launchStep(lease, 'left-behind'))
        yield* run(claimStepOf(admitted.id))
      })
    )

    it.live('offers later tests none of its Steps, though their leases expire', () =>
      Effect.gen(function* () {
        const leasesExpired = toDate(wallClockMillis() + 60 * 60_000)

        expect(yield* run(claimStep({ now: leasesExpired }))).toBeUndefined()
      })
    )
  })

  it.live('fails an agent Step that runs past its time budget, and tells its Runner to stop', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const launched = yield* run(
        withStore(store =>
          store.startAgentStep(lease, {
            step: 'errand',
            deferredName: 'agent_work/errand',
            role: 'implementer',
            agentId: 'agent-implementer',
            prompt: 'Do errand',
            outputSchema: { type: 'object' },
            timeoutMillis: 600_000
          })
        )
      )

      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id))

      expect(claimed.attempt.id).toBe(launched.stepAttemptId)

      // Its budget ends only now, however long the claim took.
      const reached = yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ deadlineAt: toDate(wallClockMillis() - 1) })
            .where(and(eq(stepAttempts.id, launched.stepAttemptId), isNotNull(stepAttempts.deadlineAt)))
            .returning({ id: stepAttempts.id })
        )
      )

      expect(reached).toHaveLength(1)
      yield* run(withStore(store => store.fireDueClocks()))

      // Another test process firing due clocks may hold this one (SKIP LOCKED); wait for whichever fired it to commit.
      const heartbeat = yield* run(withStore(store => store.heartbeatAgentStep(stepLease(claimed)))).pipe(
        Effect.repeat({ until: beat => beat.settled, schedule: Schedule.spaced('20 millis') }),
        Effect.timeout('5 seconds')
      )

      expect(heartbeat.settled).toBe(true)

      const [attempt] = yield* run(
        withDb(db =>
          db
            .select({ status: stepAttempts.status, failureSummary: stepAttempts.failureSummary })
            .from(stepAttempts)
            .where(eq(stepAttempts.id, launched.stepAttemptId))
        )
      )

      expect(attempt).toEqual({ status: 'failed', failureSummary: 'The Step ran past its time budget' })

      const resumed = yield* run(claimRun(admitted.id))

      expect(resumed.journal.deferreds['agent_work/errand']).toEqual(
        journalFailure(JournalStepFailed.make({ step: 'errand', reason: 'The Step ran past its time budget' }))
      )
    })
  )

  it.live('an agent Step that settles leaves no Question of its own open', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'draft'))

      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id, { replica: replicaB }))
      const questionId = `${admitted.id}-question`

      yield* run(
        withDb(db =>
          db.insert(questions).values({
            id: questionId,
            workspaceId,
            teamId,
            runId: admitted.id,
            stepKey: 'draft',
            waitId: `${admitted.id}-wait`,
            prompt: 'Which branch?',
            stepAttemptId: launched.stepAttemptId,
            responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
            status: 'open'
          })
        )
      )
      yield* run(
        withStore(store => store.completeAgentStep(stepLease(claimed), { status: 'failed', failureSummary: 'crashed' }))
      )

      const [question] = yield* run(
        withDb(db => db.select({ status: questions.status }).from(questions).where(eq(questions.id, questionId)))
      )

      expect(question).toEqual({ status: 'no_longer_needed' })
    })
  )

  it.live('an agent Step that fails stores its summary with no credential in it', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'draft'))

      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id, { replica: replicaB }))
      const token = ['ghp', 'K1tmanTestOnlyNotARealToken0000000000'].join('_')

      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(claimed), {
            status: 'failed',
            failureSummary: `git push failed with ${token} in the remote URL`
          })
        )
      )

      const [attempt] = yield* run(
        withDb(db =>
          db
            .select({ failureSummary: stepAttempts.failureSummary })
            .from(stepAttempts)
            .where(eq(stepAttempts.id, launched.stepAttemptId))
        )
      )

      expect(attempt?.failureSummary).toMatch(/^git push failed with ?\[REDACTED:credential\] in the remote URL$/u)
    })
  )

  it.live('an agent Step the Runner failed with an error class fails its Step with that code', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      yield* run(launchStep(lease, 'draft'))
      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id, { replica: replicaB }))

      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(claimed), {
            status: 'failed',
            failureSummary: 'It conflicts with the branch',
            failureClass: 'BranchConflict'
          })
        )
      )

      const { deferreds } = yield* run(withStore(store => store.journal(admitted.id)))

      expect(Object.values(deferreds)).toEqual([
        journalFailure(
          JournalStepFailed.make({ step: 'draft', reason: 'It conflicts with the branch', code: 'BranchConflict' })
        )
      ])
    })
  )

  it.live('a Run that settles leaves none of its Questions open', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const questionId = `${admitted.id}-question`

      yield* run(
        withDb(db =>
          db.insert(questions).values({
            id: questionId,
            workspaceId,
            teamId,
            runId: admitted.id,
            stepKey: 'sync',
            waitId: `${admitted.id}-wait`,
            prompt: 'Retry the fetch?',
            responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
            status: 'open'
          })
        )
      )
      yield* run(withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'crashed' })))

      const [question] = yield* run(
        withDb(db => db.select({ status: questions.status }).from(questions).where(eq(questions.id, questionId)))
      )

      expect(question).toEqual({ status: 'no_longer_needed' })
    })
  )

  it.live('adds what a parked attempt and its resumption spent, and shows the Run’s total and each Step’s', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'draft'))
      yield* run(withStore(store => store.suspend(lease)))

      const parked = yield* run(claimStepOf(admitted.id))
      yield* run(
        withStore(store => store.releaseAgentStep(stepLease(parked), { input: 100, output: 20, cached: 3_000 }))
      )

      const resumed = yield* run(claimStepOf(admitted.id))
      expect(resumed.attempt.id).toBe(launched.stepAttemptId)
      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { summary: 'drafted' } })
            .where(eq(stepAttempts.id, launched.stepAttemptId))
        )
      )
      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(resumed), {
            status: 'completed',
            tokens: { input: 50, output: 5, cached: 1_000 }
          })
        )
      )

      const shown = yield* run(withOperations(operations => operations.show(admitted.id)))
      const spent = { input: 150, output: 25, cached: 4_000 }

      expect(shown.tokens).toEqual(spent)
      expect(shown.steps).toContainEqual(
        expect.objectContaining({
          name: 'draft',
          tokens: spent,
          attempts: [expect.objectContaining({ id: launched.stepAttemptId, tokens: spent })]
        })
      )
    })
  )

  it.live('adds once what an attempt’s Harness spent after its Run was stopped under it', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'draft'))
      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id))
      yield* run(withStore(store => store.stop(admitted.id)))

      const canceled = {
        status: 'canceled',
        failureSummary: 'Cancellation requested',
        tokens: { input: 70, output: 7, cached: 700 }
      } as const

      // The Runner's report is retried when its reply is lost.
      yield* run(withStore(store => store.completeAgentStep(stepLease(claimed), canceled)))
      yield* run(withStore(store => store.completeAgentStep(stepLease(claimed), canceled)))

      const shown = yield* run(withOperations(operations => operations.show(admitted.id)))

      expect(shown.steps.find(step => step.name === 'draft')?.attempts).toContainEqual(
        expect.objectContaining({ id: launched.stepAttemptId, status: 'canceled', tokens: canceled.tokens })
      )
    })
  )

  it.live('adds what a settled attempt’s Harness spent as its Runner gives the lease back', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'draft'))
      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id))
      yield* run(withStore(store => store.stop(admitted.id)))
      const spent = { input: 10, output: 1, cached: 100 }

      const released = yield* Effect.exit(run(withStore(store => store.releaseAgentStep(stepLease(claimed), spent))))

      // Another Runner's lease reports nothing for this one.
      yield* Effect.exit(
        run(
          withStore(store =>
            store.releaseAgentStep(
              { ...stepLease(claimed), fencingToken: 'another' },
              { input: 1, output: 1, cached: 1 }
            )
          )
        )
      )

      expect(released._tag).toBe('Failure')
      const shown = yield* run(withOperations(operations => operations.show(admitted.id)))

      expect(shown.steps.find(step => step.name === 'draft')?.attempts).toContainEqual(
        expect.objectContaining({ id: launched.stepAttemptId, tokens: spent })
      )
    })
  )

  it.live('totals exactly what a Run and its Child Runs at any depth spent beside the Run’s own', () =>
    Effect.gen(function* () {
      const spend = (runId: string, input: number) =>
        Effect.gen(function* () {
          const claimed = yield* run(claimStepOf(runId))

          yield* run(
            withStore(store =>
              store.completeAgentStep(stepLease(claimed), {
                status: 'failed',
                failureSummary: 'crashed',
                tokens: { input, output: 1, cached: 10 }
              })
            )
          )
        })

      const callFrom = (lease: ProgramLease, step: string) =>
        run(
          withStore(store =>
            store.admitChild(lease, { step, loop: loopSlug, input: { name: step }, deferredName: `call/${step}` })
          )
        )

      const launchIn = (lease: ProgramLease) =>
        Effect.gen(function* () {
          yield* run(launchStep(lease, 'draft'))
          yield* run(withStore(store => store.suspend(lease)))
        })

      const top = yield* run(admit())
      const topLease = leaseOf(yield* run(claimRun(top.id)))
      const child = yield* callFrom(topLease, 'review')
      const sibling = yield* callFrom(topLease, 'docs')
      yield* run(withStore(store => store.suspend(topLease)))

      const childLease = leaseOf(yield* run(claimRun(child.runId)))
      const grandchild = yield* callFrom(childLease, 'fix')
      yield* launchIn(childLease)
      yield* launchIn(leaseOf(yield* run(claimRun(sibling.runId))))
      yield* launchIn(leaseOf(yield* run(claimRun(grandchild.runId))))

      const shownOf = (runId: string) => run(withOperations(operations => operations.show(runId)))

      expect((yield* shownOf(top.id)).tokensWithChildRuns).toBeUndefined()

      // Each count a JS number holds exactly, but not their total.
      yield* spend(child.runId, Number.MAX_SAFE_INTEGER)
      yield* spend(sibling.runId, 20)
      yield* spend(grandchild.runId, 3)

      const shownTop = yield* shownOf(top.id)

      expect(new Map(shownTop.runsBelow?.map(below => [below.runId, below.parentRunId]))).toEqual(
        new Map([
          [child.runId, top.id],
          [sibling.runId, top.id],
          [grandchild.runId, child.runId]
        ])
      )
      expect(shownTop.tokens).toBeUndefined()
      expect(shownTop.tokensWithChildRuns).toEqual({ input: '9007199254741014', output: '3', cached: '30' })

      const shownChild = yield* shownOf(child.runId)

      expect(shownChild.tokens).toEqual({ input: Number.MAX_SAFE_INTEGER, output: 1, cached: 10 })
      expect(shownChild.tokensWithChildRuns).toEqual({ input: '9007199254740994', output: '2', cached: '20' })

      const shownLeaf = yield* shownOf(grandchild.runId)

      expect(shownLeaf.tokensWithChildRuns).toEqual({ input: '3', output: '1', cached: '10' })
    })
  )

  it.live('counts a failed attempt’s tokens once when a resume starts its Step again', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'draft'))
      yield* run(withStore(store => store.suspend(lease)))

      const spent = { input: 100, output: 10, cached: 1_000 }
      const claimed = yield* run(claimStepOf(admitted.id))
      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(claimed), { status: 'failed', failureSummary: 'crashed', tokens: spent })
        )
      )

      const woken = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(withStore(store => store.finish(woken, { status: 'failed', failureSummary: 'crashed' })))
      yield* run(withOperations(operations => operations.resume(admitted.id)))

      const shown = yield* run(withOperations(operations => operations.show(admitted.id)))

      expect(shown.steps[0]?.attempts.map(attempt => attempt.tokens)).toEqual([spent, undefined])
      expect(shown.tokens).toEqual(spent)
    })
  )

  it.live('records that an attempt’s Harness reported no tokens', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'draft'))
      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id))
      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(claimed), { status: 'failed', failureSummary: 'crashed', tokens: 'none' })
        )
      )

      const shown = yield* run(withOperations(operations => operations.show(admitted.id)))

      expect(shown.tokens).toBeUndefined()
      expect(shown.steps.find(step => step.name === 'draft')?.attempts).toContainEqual(
        expect.objectContaining({ id: launched.stepAttemptId, tokens: 'none' })
      )
    })
  )

  it.live('launches an agent Step once, holds no lease while it runs, and resumes the Run on its revision', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'draft'))

      expect(yield* run(launchStep(lease, 'draft'))).toEqual(launched)
      yield* run(withStore(store => store.suspend(lease)))
      expect(yield* run(activeWorkUnits(admitted.id))).toBe(0)
      expect(yield* run(withStore(store => store.waiting(admitted.id)))).toEqual([
        { kind: 'step', name: 'draft', stepAttemptId: launched.stepAttemptId },
        expect.objectContaining({ kind: 'queue', workUnitId: launched.stepAttemptId })
      ])

      const claimed = yield* run(claimStepOf(admitted.id, { replica: replicaB }))

      expect(claimed).toMatchObject({
        attempt: { id: launched.stepAttemptId, checkout: 'write', branch: `kitman/run/${admitted.id}` },
        launch: { prompt: 'Do draft', harness: 'pi' },
        handoff: []
      })

      const heartbeat = withStore(store => store.heartbeatAgentStep(stepLease(claimed)))

      const expiry = withDb(db =>
        db.select({ at: workUnits.leaseExpiresAt }).from(workUnits).where(eq(workUnits.id, launched.stepAttemptId))
      ).pipe(Effect.map(rows => rows[0]?.at?.getTime() ?? 0))

      const leasedUntil = yield* run(expiry)

      expect(yield* run(withStore(store => store.heartbeatAgentStep(stepLease(claimed), 3_600)))).toEqual({
        settled: false,
        outputSubmitted: false,
        outputMerged: false,
        questionOpen: false
      })
      expect(yield* run(expiry)).toBeGreaterThan(leasedUntil)
      // A fenced-out lease renews nothing.
      expect(
        yield* failure(withStore(store => store.heartbeatAgentStep({ ...stepLease(claimed), fencingToken: '0' })))
      ).toBe('stale_lease')
      expect(yield* run(heartbeat)).toEqual({
        settled: false,
        outputSubmitted: false,
        outputMerged: false,
        questionOpen: false
      })
      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { summary: 'drafted' } })
            .where(eq(stepAttempts.id, launched.stepAttemptId))
        )
      )
      expect(yield* run(heartbeat)).toEqual({
        settled: false,
        outputSubmitted: true,
        outputMerged: false,
        questionOpen: false
      })
      // A merge Step's Runner commits its merge only on an Output that answers `merged`.
      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { status: 'merged', settled: [] } })
            .where(eq(stepAttempts.id, launched.stepAttemptId))
        )
      )
      expect(yield* run(heartbeat)).toMatchObject({ outputSubmitted: true, outputMerged: true })
      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { summary: 'drafted' } })
            .where(eq(stepAttempts.id, launched.stepAttemptId))
        )
      )
      yield* run(
        withStore(store => store.completeAgentStep(stepLease(claimed), { status: 'completed', revision: 'abc123' }))
      )
      expect(yield* run(heartbeat)).toEqual({
        settled: true,
        outputSubmitted: false,
        outputMerged: false,
        questionOpen: false
      })
      expect((yield* run(withOperations(operations => operations.show(admitted.id)))).steps).toContainEqual(
        expect.objectContaining({
          name: 'draft',
          attempts: [
            expect.objectContaining({ id: launched.stepAttemptId, output: { summary: 'drafted' }, revision: 'abc123' })
          ]
        })
      )

      const resumed = yield* run(claimRun(admitted.id))

      expect(resumed.journal.deferreds).toEqual({ 'agent_work/draft': journalSuccess({ summary: 'drafted' }) })

      const next = yield* run(launchStep(leaseOf(resumed), 'review'))
      yield* run(withStore(store => store.suspend(leaseOf(resumed))))

      const review = yield* run(claimStepOf(admitted.id))

      expect(review.attempt).toMatchObject({ id: next.stepAttemptId, baseRevision: 'abc123' })
      expect(review.runBaseRevision).toBe(`origin/${review.repoBinding?.defaultTargetBranch}`)
      expect(review.baselineBranch).toBe(review.run.baseBranch)
    })
  )

  it.live("names a Task's write Run branch by its Team's standard template", () =>
    Effect.gen(function* () {
      const taskId = `${id}-branch-task`

      yield* run(
        withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 9725 }))
      )

      const admitted = yield* run(
        withStore(store =>
          store.admit({
            workspaceId,
            teamId,
            loop: loopSlug,
            input: { name: 'Ada' },
            actor: { actorType: 'human', actorId: 'user-1' },
            requestedByUserId: 'user-1',
            taskId
          })
        )
      )

      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      yield* run(launchStep(lease, 'draft'))
      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id, { replica: replicaB }))

      expect(claimed.attempt.branch).toBe('feature/GRT-9725')
    })
  )

  it.live(
    "gives a base sync's Output the Runner's catch-up report, target commit, head and clean merge, never ones the agent wrote",
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit(loopSlug))

        const report: CatchUp = {
          from: 'a'.repeat(40),
          head: 'b'.repeat(40),
          conflicted: [],
          rewritten: [],
          changed: [],
          truncated: false
        }

        const target = 'c'.repeat(40)

        const forged = {
          status: 'merged',
          settled: [],
          catchUp: report,
          base: 'd'.repeat(40),
          head: 'e'.repeat(40),
          forged: true
        }

        const sync = (
          lease: ProgramLease,
          step: string,
          runner: {
            readonly catchUp?: CatchUp
            readonly syncedTarget?: string
            readonly cleanSync?: 'up_to_date' | 'merged'
            readonly tokens?: AttemptTokens
          },
          answer: JsonObject | null = forged
        ) =>
          Effect.gen(function* () {
            const launched = yield* run(launchStep(lease, step, `sync/${step}`))
            yield* run(withStore(store => store.suspend(lease)))
            const claimed = yield* run(claimStepOf(admitted.id))

            if (answer !== null)
              yield* run(
                withDb(db =>
                  db
                    .update(stepAttempts)
                    .set({ submittedOutputJson: answer })
                    .where(eq(stepAttempts.id, launched.stepAttemptId))
                )
              )
            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(claimed), {
                  status: 'completed',
                  revision: report.head,
                  ...runner
                })
              )
            )

            const resumed = yield* run(claimRun(admitted.id))

            return { deferred: resumed.journal.deferreds[`sync/${step}`], lease: leaseOf(resumed) }
          })

        const reported = { ...report, changed: ['src/b.ts'] }

        const first = yield* sync(leaseOf(yield* run(claimRun(admitted.id))), 'sync:1', {
          catchUp: reported,
          syncedTarget: target
        })

        expect(first.deferred).toEqual(
          journalSuccess({
            status: 'merged',
            settled: [],
            forged: true,
            catchUp: reported,
            base: target,
            head: report.head
          })
        )
        const second = yield* sync(first.lease, 'sync:2', {})

        expect(second.deferred).toEqual(
          journalSuccess({ status: 'merged', settled: [], forged: true, head: report.head })
        )

        // An agent whose own `git merge` met the sandbox's read-only git directory answers conflict to a committed merge.
        const readOnly = { status: 'conflict', files: ['.git'], reason: 'read-only' }

        const third = yield* sync(second.lease, 'sync:3', { syncedTarget: target, cleanSync: 'merged' }, readOnly)

        expect(third.deferred).toEqual(
          journalSuccess({ status: 'merged', settled: [], base: target, head: report.head })
        )

        // Its agent ran, so its Runner reports what it spent.
        const fourth = yield* sync(
          third.lease,
          'sync:4',
          { syncedTarget: target, cleanSync: 'up_to_date', tokens: 'none' },
          readOnly
        )

        expect(fourth.deferred).toEqual(journalSuccess({ status: 'up_to_date', base: target, head: report.head }))

        // The Runner starts no agent for a merge with nothing to settle or run after it, so none submits an Output.
        const fifth = yield* sync(fourth.lease, 'sync:5', { syncedTarget: target, cleanSync: 'up_to_date' }, null)

        expect(fifth.deferred).toEqual(journalSuccess({ status: 'up_to_date', base: target, head: report.head }))

        const rewritten = { ...report, rewritten: ['migrations/0001.sql'], changed: ['migrations/0001.sql'] }

        expect(
          (yield* sync(fifth.lease, 'sync:6', { catchUp: rewritten, syncedTarget: target, cleanSync: 'merged' }, null))
            .deferred
        ).toEqual(
          journalSuccess({ status: 'merged', settled: [], catchUp: rewritten, base: target, head: report.head })
        )

        const ranAgent = yield* run(
          withDb(db =>
            db
              .select({ deferredName: stepAttempts.deferredName, ranAgent: launchedColumns.ranAgent })
              .from(stepAttempts)
              .where(
                and(
                  eq(stepAttempts.runId, admitted.id),
                  inArray(stepAttempts.deferredName, ['sync/sync:4', 'sync/sync:5'])
                )
              )
          )
        )

        expect(new Map(ranAgent.map(row => [row.deferredName, row.ranAgent]))).toEqual(
          new Map([
            ['sync/sync:4', true],
            ['sync/sync:5', false]
          ])
        )
      })
  )

  it.live(
    "launches an applyChange Step on a merged ChangeRequest's merge revision, and gives its Output the Runner's account",
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit(loopSlug))

        const [ran] = yield* run(
          withDb(db => db.select({ repoBindingId: runs.repoBindingId }).from(runs).where(eq(runs.id, admitted.id)))
        )

        const repoBindingId = ran?.repoBindingId ?? ''
        const revision = 'a'.repeat(40)
        const head = 'b'.repeat(40)

        const seed = (
          name: string,
          change: {
            readonly status: 'open' | 'merged'
            readonly mergeRevision?: string
            readonly repoBindingId?: string
            readonly teamId?: string | null
          }
        ) =>
          withDb(db =>
            Effect.gen(function* () {
              const now = toDate(wallClockMillis())
              const changeRequestId = `${id}-apply-${name}`

              yield* db.insert(changeRequests).values({
                id: changeRequestId,
                workspaceId,
                teamId: change.teamId === undefined ? teamId : change.teamId,
                repoBindingId: change.repoBindingId ?? repoBindingId,
                provider: 'gitlab',
                host: 'gitlab.com',
                owner: repositoryOwner,
                repositoryName: 'platform',
                providerRepositoryId: '42',
                url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/${name}`,
                externalId: `apply-${name}`,
                title: `Change ${name}`,
                sourceBranch: `change-${name}`,
                targetBranch: 'master',
                status: change.status,
                providerMetadataJson: { headCommitSha: head },
                ...(change.mergeRevision === undefined ? undefined : { mergeRevision: change.mergeRevision }),
                lastObservedAt: now,
                createdByActorType: 'human',
                createdByActorId: 'user-1',
                createdAt: now,
                updatedAt: now
              })

              return changeRequestId
            })
          )

        const merged = yield* run(seed('merged', { status: 'merged', mergeRevision: revision }))
        const open = yield* run(seed('open', { status: 'open' }))
        const unrevised = yield* run(seed('unrevised', { status: 'merged' }))
        const otherTeams = yield* run(seed('other-team', { status: 'merged', mergeRevision: revision, teamId: null }))

        const launchApply = (lease: ProgramLease, step: string, changeRequestId: string, revert?: boolean) =>
          withStore(store =>
            store.startAgentStep(lease, {
              step,
              deferredName: `apply/${step}`,
              role: 'implementer',
              agentId: 'agent-implementer',
              prompt: `Do ${step}`,
              outputSchema: { type: 'object' },
              applyChange: { changeRequestId, ...(revert === undefined ? undefined : { revert }) }
            })
          )

        const lease = leaseOf(yield* run(claimRun(admitted.id)))

        for (const [refused, why] of [
          [open, 'it is not merged'],
          [unrevised, 'its forge has not said which revision it merged as yet'],
          [`${id}-apply-missing`, "it is not in this Run's Team"],
          [otherTeams, "it is not in this Run's Team"]
        ] as const) {
          const failure = yield* run(Effect.flip(launchApply(lease, 'apply:refused', refused)))

          expect(failure).toMatchObject({ code: 'step_refused' })
          expect(failure.message).toContain(why)
        }

        expect(
          yield* run(
            Effect.flip(
              withStore(store =>
                store.startAgentStep(lease, {
                  step: 'apply:synced',
                  deferredName: 'apply/apply:synced',
                  role: 'implementer',
                  agentId: 'agent-implementer',
                  prompt: 'Do apply:synced',
                  outputSchema: { type: 'object' },
                  mergeTarget: 'master',
                  applyChange: { changeRequestId: merged }
                })
              )
            )
          )
        ).toMatchObject({
          code: 'step_refused',
          message: expect.stringContaining('both merges a target and applies a change')
        })

        const apply = (
          lease: ProgramLease,
          step: string,
          appliedChange: RunnerAppliedChange | undefined,
          answer: JsonObject | null,
          revert?: boolean
        ) =>
          Effect.gen(function* () {
            const launched = yield* run(launchApply(lease, step, merged, revert))
            yield* run(withStore(store => store.suspend(lease)))

            for (let offered = yield* run(claimStep({ appliesChanges: false })); offered !== undefined;) {
              expect(offered.run.id).not.toBe(admitted.id)
              offered = yield* run(claimStep({ appliesChanges: false }))
            }

            const claimed = yield* run(claimStepOf(admitted.id))

            const answered = (output: JsonObject) =>
              withDb(db =>
                db
                  .update(stepAttempts)
                  .set({ submittedOutputJson: output })
                  .where(eq(stepAttempts.id, launched.stepAttemptId))
              )

            if (answer !== null) {
              yield* run(answered({ ...answer, status: 'merged' }))
              expect((yield* run(withStore(store => store.heartbeatAgentStep(stepLease(claimed))))).outputMerged).toBe(
                false
              )

              yield* run(answered(answer))
              expect((yield* run(withStore(store => store.heartbeatAgentStep(stepLease(claimed))))).outputMerged).toBe(
                answer.status === 'applied'
              )
            }

            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(claimed), {
                  status: 'completed',
                  revision: 'c'.repeat(40),
                  ...(appliedChange === undefined ? undefined : { appliedChange })
                })
              )
            )

            const resumed = yield* run(claimRun(admitted.id))

            return {
              launch: claimed.launch.applyChange,
              steering: claimed.steering,
              deferred: resumed.journal.deferreds[`apply/${step}`],
              lease: leaseOf(resumed)
            }
          })

        const applied = 'd'.repeat(40)

        // The Runner starts no agent for a change that applied cleanly, so none submits an Output.
        const clean = yield* apply(lease, 'apply:1', { status: 'applied', revision: applied, clean: true }, null)

        expect(clean.launch).toEqual({ revision, head })
        expect(clean.deferred).toEqual(journalSuccess({ status: 'applied', revision: applied, settled: [] }))

        const already = yield* apply(clean.lease, 'apply:2', { status: 'already' }, null, true)

        expect(already.launch).toEqual({ revision, head, revert: true })
        expect(already.deferred).toEqual(journalSuccess({ status: 'already' }))

        const settled = yield* apply(
          already.lease,
          'apply:3',
          { status: 'applied', revision: applied, clean: false },
          { status: 'applied', settled: ['README.md'], revision: 'e'.repeat(40) }
        )

        expect(settled.deferred).toEqual(
          journalSuccess({ status: 'applied', revision: applied, settled: ['README.md'] })
        )

        const conflict = { status: 'conflict', files: ['README.md'], reason: 'both sides rewrote it' }
        const unsettled = yield* apply(settled.lease, 'apply:4', undefined, conflict)

        expect(unsettled.deferred).toEqual(journalSuccess(conflict))
      })
  )

  it.live('gives a base sync that leaves conflicts what the Runner dropped the merge for, with no Output', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit(loopSlug))
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      yield* run(
        withStore(store =>
          store.startAgentStep(lease, {
            step: 'sync',
            deferredName: 'sync/sync',
            role: 'implementer',
            agentId: 'agent-implementer',
            prompt: 'Settle nothing',
            outputSchema: { type: 'object' },
            mergeTarget: 'master',
            leavesConflicts: true
          })
        )
      )
      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id))
      const unsettledSync = { files: ['README.md'], reason: 'both sides rewrote it' }

      expect(claimed.launch).toMatchObject({ mergeTarget: 'master', leavesConflicts: true })

      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(claimed), {
            status: 'completed',
            revision: 'a'.repeat(40),
            syncedTarget: 'b'.repeat(40),
            unsettledSync
          })
        )
      )

      expect((yield* run(claimRun(admitted.id))).journal.deferreds['sync/sync']).toEqual(
        journalSuccess({ status: 'unsettled', ...unsettledSync, base: 'b'.repeat(40), head: 'a'.repeat(40) })
      )

      const [row] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, admitted.id))))

      expect(row?.headRevision).not.toBe('a'.repeat(40))
    })
  )

  it.live('checks rules at a write boundary with evidence, and leaves them unchecked, saying why, without it', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit(loopSlug, ['rule:protected_paths:secrets/**']))

      const complete = (step: string, boundary?: BoundaryChange, deferredName?: string) =>
        Effect.gen(function* () {
          const lease = leaseOf(yield* run(claimRun(admitted.id)))
          const launched = yield* run(launchStep(lease, step, deferredName))
          yield* run(withStore(store => store.suspend(lease)))
          const claimed = yield* run(claimStepOf(admitted.id))

          yield* run(
            withDb(db =>
              db
                .update(stepAttempts)
                .set({ submittedOutputJson: { summary: step } })
                .where(eq(stepAttempts.id, launched.stepAttemptId))
            )
          )
          yield* run(
            withStore(store =>
              store.completeAgentStep(stepLease(claimed), {
                status: 'completed',
                revision: `${step}-head`,
                ...(boundary === undefined ? undefined : { boundary })
              })
            )
          )

          return launched.stepAttemptId
        })

      const unchecked = yield* complete('draft')

      const change: BoundaryChange = {
        kind: 'change',
        changedPaths: ['secrets/a.txt'],
        omittedPaths: 0,
        files: [{ path: 'secrets/a.txt', excerpt: '+hunter2', redacted: false, truncated: false }],
        truncated: false
      }

      // A base sync only merges the target in: it is no boundary, and the next Step's judges everything since.
      yield* complete('sync:1', change, 'sync/sync:1')
      // Nor is an applied change: its review was the ChangeRequest's own.
      yield* complete('apply:1', change, 'apply/apply:1')

      const breached = yield* complete('review', change)

      const boundaries = yield* run(
        withDb(db =>
          db
            .select({
              stepAttemptId: runBoundaries.stepAttemptId,
              evidence: runBoundaries.evidenceJson,
              uncheckedReason: runBoundaries.uncheckedReason
            })
            .from(runBoundaries)
            .where(eq(runBoundaries.runId, admitted.id))
            .orderBy(runBoundaries.createdAt)
        )
      )

      expect(boundaries).toEqual([
        {
          stepAttemptId: unchecked,
          evidence: null,
          uncheckedReason: 'The Runner reported no change for this boundary, so its rules went unchecked'
        },
        { stepAttemptId: breached, evidence: expect.objectContaining({ kind: 'change' }), uncheckedReason: null }
      ])

      expect(
        yield* run(
          withDb(db =>
            db
              .select({ constraintId: driftReports.constraintId, status: driftReports.status })
              .from(driftReports)
              .where(eq(driftReports.runId, admitted.id))
          )
        )
      ).toEqual([{ constraintId: 'c1', status: 'correction_sent' }])
    })
  )

  it.live('offers a Step whose Agent requires docker only to a Runner that runs agents in docker', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'build'))

      yield* run(withStore(store => store.suspend(lease)))
      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ launchJson: sql`${stepAttempts.launchJson} || '{"sandbox":"docker"}'::jsonb` })
            .where(eq(stepAttempts.id, launched.stepAttemptId))
        )
      )

      for (let tries = 0; tries < 20; tries++) {
        const claimed = yield* run(claimStep({ sandboxBackends: ['srt'] }))

        if (claimed === undefined) break
        expect(claimed.attempt.id).not.toBe(launched.stepAttemptId)
      }

      const docker = yield* run(claimStepOf(admitted.id, { sandboxBackends: ['srt', 'docker'] }))

      expect(docker).toMatchObject({ attempt: { id: launched.stepAttemptId }, launch: { sandbox: 'docker' } })
    })
  )

  it.live('routes an Agent that names no Harness dynamically, and records the claimed Harness', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'build'))

      yield* run(withStore(store => store.suspend(lease)))

      const recorded = withDb(db =>
        db
          .select({ launch: stepAttempts.launchJson })
          .from(stepAttempts)
          .where(eq(stepAttempts.id, launched.stepAttemptId))
      ).pipe(Effect.map(rows => rows[0]?.launch))

      expect(yield* run(recorded)).toMatchObject({
        harness: 'claude',
        routing: { role: 'implementer', source: 'auto' }
      })

      for (let tries = 0; tries < 20; tries++) {
        const claimed = yield* run(claimStep({ harnesses: [] }))

        if (claimed === undefined) break
        expect(claimed.attempt.id).not.toBe(launched.stepAttemptId)
      }

      const claimed = yield* run(claimStepOf(admitted.id, { harnesses: ['codex', 'claude'] }))

      expect(claimed).toMatchObject({ attempt: { id: launched.stepAttemptId }, launch: { harness: 'claude' } })
      expect((yield* run(recorded))?.harness).toBe('claude')
    })
  )

  it.live('offers a Step whose Agent names a Harness only to a Runner that offers it', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'build'))

      yield* run(withStore(store => store.suspend(lease)))
      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({
              launchJson: sql`${stepAttempts.launchJson} || '{"harness":"pi","choices":[{"harness":"pi"}]}'::jsonb`
            })
            .where(eq(stepAttempts.id, launched.stepAttemptId))
        )
      )

      for (let tries = 0; tries < 20; tries++) {
        const claimed = yield* run(claimStep({ harnesses: ['claude', 'codex'] }))

        if (claimed === undefined) break
        expect(claimed.attempt.id).not.toBe(launched.stepAttemptId)
      }

      const pi = yield* run(claimStepOf(admitted.id, { harnesses: ['claude', 'pi'] }))

      expect(pi).toMatchObject({ attempt: { id: launched.stepAttemptId }, launch: { harness: 'pi' } })
    })
  )

  it.live('retries an attempt whose Runner stopped responding, from the same base, with its SessionUpdates', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'build'))
      yield* run(withStore(store => store.suspend(lease)))

      const first = yield* run(claimStepOf(admitted.id, { now: toDate(wallClockMillis() - 10 * 60_000) }))

      yield* run(
        withDb(db =>
          db.insert(workSessionUpdates).values({
            id: createId(),
            stepAttemptId: first.attempt.id,
            kind: 'progress',
            content: 'Wrote the parser; tests next.'
          })
        )
      )

      // The worker re-offers it; a claim racing the worker would retry it the same way.
      yield* reofferEveryExpiredLease

      const retry = yield* run(claimStepOf(admitted.id, { replica: replicaB }))

      expect(retry.attempt).toMatchObject({
        attempt: 2,
        retryOfAttemptId: launched.stepAttemptId,
        status: 'waiting',
        baseRevision: first.attempt.baseRevision
      })
      expect(retry.handoff).toEqual([{ attempt: 1, kind: 'progress', content: 'Wrote the parser; tests next.' }])
      expect(yield* run(withStore(store => store.heartbeatAgentStep(stepLease(first))))).toEqual({
        settled: true,
        outputSubmitted: false,
        outputMerged: false,
        questionOpen: false
      })
    })
  )

  it.live('reads a StepAttempt’s SessionUpdates in pages, oldest first, and publishes each one recorded', () =>
    Effect.gen(function* () {
      const secret = `${id}-step-secret`
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'build'))
      yield* run(withStore(store => store.suspend(lease)))

      const record = (claimed: ClaimedAgentStep, content: string) =>
        RunService.use(
          service =>
            service.recordStepSessionUpdate?.({
              attemptId: claimed.attempt.id,
              credential: mintStepCredential(secret, {
                stepAttemptId: claimed.attempt.id,
                leaseId: claimed.unit.leaseId ?? '',
                fencingToken: claimed.unit.fencingToken ?? ''
              }),
              secret,
              kind: 'progress',
              content
            }) ?? Effect.die('SessionUpdates are not recorded')
        )

      // Its 60 s lease has 3 s left: other suites' workers re-offer expired leases in this database, so a lease that
      // had already run out could be taken from it before its updates are recorded.
      const claimedAt = wallClockMillis() - 57_000
      const first = yield* run(claimStepOf(admitted.id, { now: toDate(claimedAt) }))

      for (const content of ['Read the intake.', 'Added the retry budget.', 'Tests pass.'])
        yield* run(record(first, content))

      yield* Effect.sleep(Math.max(0, claimedAt + 60_000 - wallClockMillis()) + 50)
      yield* reofferEveryExpiredLease

      const second = yield* run(claimStepOf(admitted.id, { replica: replicaB }))
      yield* run(record(second, 'Picked up from attempt 1.'))

      const page = (stepAttemptId: string, cursor?: string) =>
        run(
          RunService.use(service =>
            service.listStepSessionUpdates({
              runId: admitted.id,
              stepAttemptId,
              limit: 2,
              ...(cursor === undefined ? undefined : { cursor })
            })
          )
        )

      const contentOf = (listed: { readonly items: readonly { readonly content: string }[] }) =>
        listed.items.map(update => update.content)

      const opening = yield* page(first.attempt.id)

      expect(contentOf(opening)).toEqual(['Read the intake.', 'Added the retry budget.'])
      expect(opening.next).toBeDefined()

      const closing = yield* page(first.attempt.id, opening.next)

      expect(contentOf(closing)).toEqual(['Tests pass.'])
      expect(closing.next).toBeUndefined()
      expect(contentOf(yield* page(second.attempt.id))).toEqual(['Picked up from attempt 1.'])
      expect(
        yield* failure(
          RunService.use(service =>
            service.listStepSessionUpdates({ runId: `${id}-another-run`, stepAttemptId: first.attempt.id })
          )
        )
      ).toBe('not_found')

      const published = yield* run(
        withDb(db =>
          db
            .select({
              stepAttemptId: liveEvents.stepAttemptId,
              teamId: liveEvents.teamId,
              data: liveEvents.dataJson
            })
            .from(liveEvents)
            .where(
              and(
                eq(liveEvents.type, LiveEventTypes.RunSessionUpdateCreated),
                sql`${liveEvents.dataJson}->>'runId' = ${admitted.id}`
              )
            )
            .orderBy(liveEvents.commitPosition)
        )
      )

      const announced = (stepAttemptId: string) => ({
        stepAttemptId,
        teamId,
        data: {
          kind: 'run',
          operation: 'created',
          workspaceId,
          teamId,
          runId: admitted.id,
          stepAttemptId,
          stepKey: 'build'
        }
      })

      expect(published).toEqual([
        announced(first.attempt.id),
        announced(first.attempt.id),
        announced(first.attempt.id),
        announced(second.attempt.id)
      ])
    })
  )

  it.live(
    'retries a Step from its checkpoint however often its Runner stops responding, outside its retry budget',
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        yield* run(launchStep(lease, 'build'))
        yield* run(withStore(store => store.suspend(lease)))

        // More lost Runners than a Step once had attempts, each leaving a lease that has already run out.
        const losses = 3

        for (let attempt = 1; attempt <= losses; attempt++) {
          const claimed = yield* run(claimStepOf(admitted.id, { now: toDate(wallClockMillis() - 10 * 60_000) }))

          expect(claimed.attempt.attempt).toBe(attempt)
          yield* reofferEveryExpiredLease
        }

        const healthy = yield* run(claimStepOf(admitted.id, { replica: replicaB }))

        expect(healthy.attempt).toMatchObject({ attempt: losses + 1, status: 'waiting' })

        const failures = yield* run(
          withDb(db =>
            db
              .select({ failure: stepAttempts.failureSummary })
              .from(stepAttempts)
              .where(and(eq(stepAttempts.runId, admitted.id), eq(stepAttempts.stepKey, 'build')))
          )
        )

        expect(failures.filter(({ failure }) => failure?.includes('ran out of attempts'))).toEqual([])
      })
  )

  /** Claims the Step's next attempt on `runner` with a lease that has already run out, and lets the worker lose it. */
  const loseStepOn = (runId: string, runner: string) =>
    Effect.gen(function* () {
      yield* run(claimStepOf(runId, { runner, now: toDate(wallClockMillis() - 10 * 60_000) }))
      yield* reofferEveryExpiredLease
    })

  const buildAttemptsOf = (runId: string) =>
    run(
      withDb(db =>
        db
          .select({ status: stepAttempts.status, failure: stepAttempts.failureSummary })
          .from(stepAttempts)
          .where(and(eq(stepAttempts.runId, runId), eq(stepAttempts.stepKey, 'build')))
          .orderBy(stepAttempts.attempt)
      )
    )

  it.live('fails a Step that three different Runners stopped responding in, as it may be what stops them', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'build'))
      yield* run(withStore(store => store.suspend(lease)))

      for (const runner of [runnerId, `${runnerId}-personal`, `${runnerId}-third`])
        yield* loseStepOn(admitted.id, runner)

      expect(yield* buildAttemptsOf(admitted.id)).toEqual([
        { status: 'failed', failure: failedRunner },
        { status: 'failed', failure: failedRunner },
        { status: 'failed', failure: `${failedRunner}, on 3 different Runners, so the Step may be what stops them` }
      ])
    })
  )

  it.live('fails a Step its lone Runner keeps stopping in, once it has lost it the most times a Step may', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'build'))
      yield* run(withStore(store => store.suspend(lease)))

      for (let lost = 0; lost < lossesLimit; lost++) yield* loseStepOn(admitted.id, runnerId)

      const attempts = yield* buildAttemptsOf(admitted.id)

      expect(attempts).toHaveLength(lossesLimit)
      expect(attempts.at(-2)).toEqual({ status: 'failed', failure: failedRunner })
      expect(attempts.at(-1)).toEqual({
        status: 'failed',
        failure: `${failedRunner}, ${lossesLimit} times, so the Step may be what stops it`
      })
    })
  )

  it.live('tells the Runner’s people once that it keeps losing Steps, not once per Run', () =>
    Effect.gen(function* () {
      const personal = `${runnerId}-personal`

      for (let lost = 0; lost < 3; lost++) {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        yield* run(launchStep(lease, 'build'))
        yield* run(withStore(store => store.suspend(lease)))
        yield* run(claimStepOf(admitted.id, { runner: personal, now: toDate(wallClockMillis() - 10 * 60_000) }))
        yield* reofferEveryExpiredLease
      }

      const told = yield* run(
        withDb(db =>
          db
            .select({ recipient: notifications.recipientUserId, payload: notifications.payloadJson })
            .from(notifications)
            .where(
              and(
                eq(notifications.kind, 'runner_problem'),
                eq(notifications.subjectKind, 'runner'),
                eq(notifications.subjectId, personal)
              )
            )
        )
      )

      expect(told).toEqual([
        { recipient: 'user-1', payload: expect.objectContaining({ runnerName: 'Personal runner' }) }
      ])
    })
  )

  it.live('tells the Runner’s people once in a Run that its login was found in it', () =>
    Effect.gen(function* () {
      const secret = `${id}-login-secret`
      const personal = `${runnerId}-personal`
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'build'))
      yield* run(withStore(store => store.suspend(lease)))
      const { attempt, unit } = yield* run(claimStepOf(admitted.id, { runner: personal }))

      const update = (loginFound?: true) =>
        RunService.use(
          service =>
            service.recordStepSessionUpdate?.({
              attemptId: attempt.id,
              credential: mintStepCredential(secret, {
                stepAttemptId: attempt.id,
                leaseId: unit.leaseId ?? '',
                fencingToken: unit.fencingToken ?? ''
              }),
              secret,
              kind: 'progress',
              content: 'Working',
              ...(loginFound === undefined ? undefined : { loginFound })
            }) ?? Effect.die('SessionUpdates are not recorded')
        )

      const ofThisRun = and(
        eq(notifications.subjectId, personal),
        sql`${notifications.payloadJson}->>'problem' like ${`%${admitted.id}%`}`
      )

      const told = run(
        withDb(db =>
          db
            .select({ recipient: notifications.recipientUserId, payload: notifications.payloadJson })
            .from(notifications)
            .where(ofThisRun)
        )
      )

      // The other tests count what the people of this Runner were told.
      yield* Effect.addFinalizer(() => run(withDb(db => db.delete(notifications).where(ofThisRun))))

      yield* run(update())
      expect(yield* told).toEqual([])

      yield* run(update(true))
      yield* run(update(true))
      expect(yield* told).toEqual([
        { recipient: 'user-1', payload: expect.objectContaining({ fix: expect.stringMatching(/revoke/iu) }) }
      ])
    }).pipe(Effect.scoped)
  )

  it.live(
    'tells a shared Runner’s owners and admins once a UTC day that it keeps losing Steps, not after one loss',
    () =>
      Effect.gen(function* () {
        const shared = `${runnerId}-${createId()}`
        const admin = `${shared}-admin`
        const member = `${shared}-member`
        const now = toDate(wallClockMillis())

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* db.insert(agents).values({
                id: `${shared}-identity`,
                name: shared,
                hostId: `${id}-host`,
                mode: 'autonomous',
                publicKey: '{}',
                metadata: encodeJsonStringSync({ workspaceId, runnerId: shared }),
                createdAt: now,
                updatedAt: now
              })
              yield* db.insert(runners).values({
                id: shared,
                workspaceId,
                agentIdentityId: `${shared}-identity`,
                scopeKind: 'workspace',
                teamAccessMode: 'all',
                name: 'Shared runner',
                status: 'active',
                capabilitiesJson: {
                  harnesses: [],
                  configWriters: [],
                  sandboxBackends: [],
                  deliveryTools: [],
                  bun: { available: true },
                  secretProviderTypes: [],
                  resourceLimits: {},
                  profile: true
                },
                createdAt: now,
                updatedAt: now
              })

              for (const [userId, role] of [
                [admin, 'admin'],
                [member, 'member']
              ] as const) {
                yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.com` })
                yield* db
                  .insert(members)
                  .values({ id: `${userId}-member`, organizationId: workspaceId, userId, role, createdAt: now })
              }
            })
          )
        )

        const admitted = yield* run(admit())

        const lose = (at: string) =>
          run(
            Effect.gen(function* () {
              const db = yield* KitmanDb

              return yield* recordLoss(
                db,
                {
                  runnerId: shared,
                  workspaceId,
                  runId: admitted.id,
                  deferredName: 'agent_work/build',
                  workUnitId: createId()
                },
                toDate(at)
              )
            })
          )

        const told = withDb(db =>
          db
            .select({ recipient: notifications.recipientUserId, cause: notifications.cause })
            .from(notifications)
            .where(
              and(
                eq(notifications.kind, 'runner_problem'),
                eq(notifications.subjectKind, 'runner'),
                eq(notifications.subjectId, shared),
                inArray(notifications.recipientUserId, [admin, member])
              )
            )
            .orderBy(notifications.cause)
        )

        yield* lose('2030-01-01T10:00:00.000Z')
        expect(yield* run(told)).toEqual([])

        yield* lose('2030-01-01T11:00:00.000Z')
        yield* lose('2030-01-01T12:00:00.000Z')
        yield* lose('2030-01-02T10:00:00.000Z')
        expect(yield* run(told)).toEqual([{ recipient: admin, cause: 'lost_steps:2030-01-01' }])

        yield* lose('2030-01-02T11:00:00.000Z')
        expect(yield* run(told)).toEqual([
          { recipient: admin, cause: 'lost_steps:2030-01-01' },
          { recipient: admin, cause: 'lost_steps:2030-01-02' }
        ])
      })
  )

  it.live('re-offers only held leases: an unleased Step with a past expiry is not read every tick', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const longAgo = toDate(Date.UTC(1999, 0, 1))
      const stepAttemptId = createId()

      yield* run(
        withDb(db =>
          db.insert(stepAttempts).values({
            id: stepAttemptId,
            workspaceId: admitted.workspaceId,
            teamId: admitted.teamId,
            runId: admitted.id,
            stepKey: 'unleased',
            sequence: 0,
            required: false,
            outputRejections: 0,
            reviewEvidenceJson: [],
            attempt: 1,
            status: 'waiting',
            inputManifestJson: { manifestVersion: 1, assembledAt: longAgo.toISOString(), entries: [] },
            executionJson: { agent: { id: 'builder' }, metadata: {} },
            deferredName: 'unleased',
            checkout: 'none',
            createdAt: longAgo,
            updatedAt: longAgo
          })
        )
      )
      yield* run(
        withDb(db =>
          db.insert(workUnits).values({
            id: stepAttemptId,
            workspaceId: admitted.workspaceId,
            teamId: admitted.teamId,
            runId: admitted.id,
            kind: 'agent_step',
            leaseExpiresAt: longAgo,
            createdAt: longAgo,
            updatedAt: longAgo
          })
        )
      )

      // As of 2000 only this Step's expiry has passed.
      expect(yield* run(withStore(store => store.reofferExpiredLeases(toDate(Date.UTC(2000, 0, 1)))))).toBe(0)
    })
  )

  /** Uploads `bytes` as the attempt's session through a checkpoint slot, as the Runner does. */
  const keepSession = (claimed: ClaimedAgentStep, bytes: Uint8Array, lease = stepLease(claimed)) =>
    keepSessionIn(workspaceId, claimed, bytes, lease)

  /** What a presigned GET of the local driver answers. */
  const download = (url: string) =>
    Effect.gen(function* () {
      const objectStorage = yield* ObjectStorage

      if (objectStorage.local === undefined) return yield* Effect.die('the local driver has no download endpoint')
      const { body } = yield* objectStorage.local.get({ token: new URL(url).pathname.split('/').at(-1) ?? '' })

      return new Uint8Array(yield* Effect.promise(() => new Response(body).arrayBuffer()))
    })

  const expireAndRetry = (claimed: ClaimedAgentStep) =>
    Effect.gen(function* () {
      yield* withDb(db =>
        db
          .update(workUnits)
          .set({ leaseExpiresAt: toDate(wallClockMillis() - 60_000) })
          .where(eq(workUnits.id, claimed.attempt.id))
      )
      yield* withStore(store => store.reofferExpiredLeases()).pipe(
        Effect.repeat({ until: reoffered => reoffered === 0 })
      )

      return yield* claimStepOf(claimed.run.id, { replica: replicaB })
    })

  /** A Run whose agent Step `build` has been claimed. */
  const claimedBuild = Effect.gen(function* () {
    const admitted = yield* admit()
    const lease = leaseOf(yield* claimRun(admitted.id))
    yield* launchStep(lease, 'build')
    yield* withStore(store => store.suspend(lease))

    return yield* claimStepOf(admitted.id)
  })

  it.live('resumes a retried attempt from a presigned GET of the session its last checkpoint kept through a slot', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const bytes = yield* session('the transcript')
      const file = yield* run(keepSession(first, bytes))
      const ref = `refs/kitman/checkpoints/${first.run.id}/${first.attempt.id}`

      yield* run(
        withStore(store =>
          store.recordCheckpoint(stepLease(first), {
            ref,
            revision: 'rev-1',
            session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl', fileId: file.id }
          })
        )
      )

      expect(yield* run(fileRow(file.id))).toMatchObject({
        purpose: 'checkpoint',
        madeBy: 'agent',
        step: 'build',
        stepAttemptId: first.attempt.id,
        status: 'available'
      })

      const retry = yield* run(expireAndRetry(first))
      const resumed = yield* run(withStore(store => store.resumePoint(stepLease(retry))))

      expect(resumed).toEqual({
        ref,
        revision: 'rev-1',
        session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl', url: expect.any(String) }
      })
      expect(yield* run(download(resumed?.session?.url ?? ''))).toEqual(bytes)
    })
  )

  it.live('refuses a checkpoint slot under a lease another claim fenced out', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const held = stepLease(first)

      yield* run(
        withDb(db =>
          db
            .update(workUnits)
            .set({ fencingToken: String(Number(held.fencingToken) + 1) })
            .where(eq(workUnits.id, first.attempt.id))
        )
      )

      expect(yield* failure(keepSession(first, yield* session('stale'), held))).toBe('stale_lease')
      expect(
        yield* run(withDb(db => db.select().from(runFiles).where(eq(runFiles.stepAttemptId, first.attempt.id))))
      ).toEqual([])
    })
  )

  it.live('never lists a checkpoint file nor presigns it for people, and never refuses one for quota', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const full = { workspaceId, purpose: 'task_asset' as const, bytes: quotaBytes }

      yield* run(withDb(db => db.transaction(tx => useStorage(tx, full))))

      const file = yield* run(
        keepSession(first, yield* session('over quota')).pipe(
          Effect.ensuring(
            Effect.orDie(withDb(db => db.transaction(tx => useStorage(tx, { ...full, bytes: -quotaBytes }))))
          ),
          Effect.orDie
        )
      )

      const files = { workspaceId, runId: first.run.id }

      expect(file.status).toBe('available')
      expect(yield* run(RunFileStore.use(store => store.list(files, {})))).toEqual([])
      expect(yield* run(RunFileStore.use(store => store.count(files, {})))).toBe(0)
      expect(yield* failure(RunFileStore.use(store => store.urls(files, [file.id])))).toBe('not_found')
    })
  )

  const lostItsEnvironment = {
    reason: 'The Environment was lost: its VM ended: killed',
    environmentLost: true
  } as const

  it.live('goes on with the same attempt on another Runner, from its checkpoint, once its Environment was lost', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const bytes = yield* session('half of the work')
      const file = yield* run(keepSession(first, bytes))
      const ref = `refs/kitman/checkpoints/${first.run.id}/${first.attempt.id}`

      yield* run(
        withStore(store =>
          store.recordCheckpoint(stepLease(first), {
            ref,
            revision: 'rev-1',
            session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl', fileId: file.id }
          })
        )
      )
      // Handed in from the workspace that is lost, so the Step has to hand it in again.
      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { summary: 'drafted' } })
            .where(eq(stepAttempts.id, first.attempt.id))
        )
      )
      yield* run(withStore(store => store.releaseAgentStep(stepLease(first), undefined, undefined, lostItsEnvironment)))

      const second = yield* run(claimStepOf(first.run.id, { runner: `${runnerId}-personal` }))

      expect(second.attempt).toMatchObject({ id: first.attempt.id, attempt: 1, submittedOutputJson: null })
      expect(yield* buildAttemptsOf(first.run.id)).toEqual([{ status: 'waiting', failure: null }])

      const resumed = yield* run(withStore(store => store.resumePoint(stepLease(second))))

      expect(resumed).toMatchObject({ ref, revision: 'rev-1', session: { id: 'session-1' } })
      expect(yield* run(download(resumed?.session?.url ?? ''))).toEqual(bytes)
      expect(
        yield* run(
          withDb(db =>
            db
              .select({ runnerId: runnerLosses.runnerId })
              .from(runnerLosses)
              .where(eq(runnerLosses.workUnitId, first.attempt.id))
          )
        )
      ).toEqual([{ runnerId }])
    })
  )

  it.live('fails a Step whose Environment is lost on three different Runners, and says why it was the last time', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const runId = first.run.id

      const loseEnvironment = (claimed: ClaimedAgentStep) =>
        withStore(store => store.releaseAgentStep(stepLease(claimed), undefined, undefined, lostItsEnvironment))

      yield* run(
        withDb(db =>
          db.insert(runnerLosses).values({
            id: createId(),
            runnerId: `${runnerId}-third`,
            workspaceId,
            runId,
            deferredName: 'agent_work/build',
            workUnitId: first.attempt.id,
            lostAt: toDate(wallClockMillis() - 60_000)
          })
        )
      )
      yield* run(loseEnvironment(first))
      yield* run(loseEnvironment(yield* run(claimStepOf(runId, { runner: `${runnerId}-personal` }))))

      expect(yield* buildAttemptsOf(runId)).toEqual([
        {
          status: 'failed',
          failure: `${lostEnvironment}, on 3 different Runners, so the Step may be what stops them. The last time: ${lostItsEnvironment.reason}`
        }
      ])
    })
  )

  it.live('offers a Step whose Environment never opened again, however often, with no loss recorded', () =>
    Effect.gen(function* () {
      let claimed = yield* run(claimedBuild)

      const {
        run: { id: runId },
        attempt
      } = claimed

      for (let release = 0; release < lossesLimit; release += 1) {
        yield* run(
          withStore(store =>
            store.releaseAgentStep(stepLease(claimed), undefined, undefined, { reason: 'The Engine is away' })
          )
        )
        claimed = yield* run(claimStepOf(runId))
      }

      expect(claimed.attempt).toMatchObject({ id: attempt.id, attempt: 1 })
      expect(
        yield* run(withDb(db => db.select().from(runnerLosses).where(eq(runnerLosses.workUnitId, attempt.id))))
      ).toEqual([])
    })
  )

  it.live('continues a retried attempt from the last checkpoint, and forgets checkpoints once the Run settles', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const ref = `refs/kitman/checkpoints/${first.run.id}/${first.attempt.id}`

      const checkpoint = (revision: string) =>
        Effect.gen(function* () {
          const file = yield* keepSession(first, yield* session(revision))

          yield* withStore(store =>
            store.recordCheckpoint(stepLease(first), {
              ref,
              revision,
              session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl', fileId: file.id }
            })
          )

          return file
        })

      const replaced = yield* run(checkpoint('rev-1'))
      const last = yield* run(checkpoint('rev-22'))
      const replacedKey = (yield* run(fileRow(replaced.id)))?.objectKey ?? ''
      const lastKey = (yield* run(fileRow(last.id)))?.objectKey ?? ''

      // The second session replaced the first, whose object goes.
      expect(yield* run(disposalOf(replacedKey))).toEqual([{ bytes: replaced.byteSize, purpose: 'checkpoint' }])
      expect((yield* run(fileRow(replaced.id)))?.status).toBe('removing')
      // Parked and claimed again, an attempt carries on from its own checkpoint.
      expect(yield* run(withStore(store => store.resumePoint(stepLease(first))))).toMatchObject({ revision: 'rev-22' })

      const retry = yield* run(expireAndRetry(first))

      expect(yield* run(withStore(store => store.resumePoint(stepLease(retry))))).toMatchObject({
        ref,
        revision: 'rev-22',
        session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl' }
      })

      const settledOf = withStore(store => store.settledCheckpoints(runnerId)).pipe(
        Effect.map(rows => rows.filter(row => row.ref?.includes(first.run.id)).map(row => row.stepAttemptId))
      )

      expect(yield* run(settledOf)).toEqual([])
      expect(yield* failure(withStore(store => store.resumePoint(stepLease(first))))).toBe('stale_lease')

      yield* run(withStore(store => store.stop(first.run.id)))
      // A canceled Run can still be resumed, so its checkpoints stay until it has been left that way for a while.
      expect(yield* run(settledOf)).toEqual([])
      yield* run(withStore(store => store.forgetCheckpoints(runnerId, [first.attempt.id])))
      expect((yield* run(fileRow(last.id)))?.status).not.toBe('removing')

      yield* run(
        withDb(db =>
          db
            .update(runs)
            .set({ updatedAt: toDate('2020-01-01T00:00:00Z') })
            .where(eq(runs.id, first.run.id))
        )
      )
      expect(yield* run(settledOf)).toEqual([first.attempt.id])

      yield* run(withStore(store => store.forgetCheckpoints(runnerId, [first.attempt.id])))

      expect(yield* run(disposalOf(lastKey))).toEqual([{ bytes: last.byteSize, purpose: 'checkpoint' }])
      expect((yield* run(fileRow(last.id)))?.status).toBe('removing')
      expect(yield* run(settledOf)).toEqual([])
    })
  )

  /** Checkpoints the attempt's workspace and a session under `ref`, as the Runner does. */
  const checkpointWithSession = (claimed: ClaimedAgentStep, revision: string) =>
    Effect.gen(function* () {
      const file = yield* keepSession(claimed, yield* session(revision))
      const ref = `refs/kitman/checkpoints/${claimed.run.id}/${claimed.attempt.id}`

      yield* withStore(store =>
        store.recordCheckpoint(stepLease(claimed), {
          ref,
          revision,
          session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl', fileId: file.id }
        })
      )

      return { file, ref }
    })

  /** Fails the claimed Step as its Runner reports it, fails the Run, and resumes it. */
  const failAndResume = (
    claimed: ClaimedAgentStep,
    steer?: { readonly text: string; readonly sender: typeof actor; readonly idempotencyKey: string }
  ) =>
    Effect.gen(function* () {
      yield* withStore(store =>
        store.completeAgentStep(stepLease(claimed), { status: 'failed', failureSummary: 'Usage limit reached' })
      )

      const woken = yield* claimRun(claimed.run.id)

      yield* withStore(store =>
        store.finish(leaseOf(woken), { status: 'failed', failureSummary: 'Usage limit reached' })
      )
      yield* withOperations(operations => operations.resume(claimed.run.id, steer))

      return yield* claimStepOf(claimed.run.id)
    })

  /** Checkpoints the attempt's workspace and a stored conversation, as the Runner does for Antigravity. */
  const checkpointConversation = (
    claimed: ClaimedAgentStep,
    conversation: { readonly harness: string; readonly id: string; readonly name: string }
  ) => checkpointConversationIn(workspaceId, claimed, conversation, stepLease(claimed))

  it.live('resumes a stored conversation on the retry of a Step whose attempt failed', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const conversation = { harness: 'antigravity', id: 'conversation-1', name: conversationSessionName }
      const file = yield* run(checkpointConversation(first, conversation))

      const retry = yield* run(failAndResume(first))

      expect(yield* run(withStore(store => store.resumePoint(stepLease(retry))))).toMatchObject({
        revision: 'rev-1',
        session: conversation
      })
      expect((yield* run(fileRow(file.id)))?.status).not.toBe('removing')
    })
  )

  it.live('forgets a stored conversation when its Harness stopped in its error state', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const conversation = { harness: 'antigravity', id: 'conversation-1', name: conversationSessionName }
      const file = yield* run(checkpointConversation(first, conversation))

      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(first), {
            status: 'failed',
            failureSummary: 'The Harness stopped in its error state before it submitted its Output.',
            restart: { reason: 'harness_error' }
          })
        )
      )

      const retry = yield* run(claimStepOf(first.run.id))

      expect(yield* run(withStore(store => store.resumePoint(stepLease(retry))))).not.toHaveProperty('session')
      expect((yield* run(fileRow(file.id)))?.status).toBe('removing')
    })
  )

  it.live('starts a resumed Step on a new session when its session failed, from its workspace and with the steer', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const { file, ref } = yield* run(checkpointWithSession(first, 'rev-1'))
      const steer = { text: 'Start over from the brief', sender: actor, idempotencyKey: createId() }

      const retry = yield* run(failAndResume(first, steer))

      expect(retry.attempt.attempt).toBe(2)
      expect(yield* run(withStore(store => store.resumePoint(stepLease(retry))))).toEqual({ ref, revision: 'rev-1' })
      expect(retry.steering).toEqual(['Start over from the brief'])
      expect((yield* run(fileRow(file.id)))?.status).toBe('removing')
    })
  )

  it.live('starts a Step again on a new session from its workspace when its Harness stopped in its error state', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const { file, ref } = yield* run(checkpointWithSession(first, 'rev-1'))

      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(first), {
            status: 'failed',
            failureSummary: 'The Harness stopped in its error state before it submitted its Output.',
            restart: { reason: 'harness_error' }
          })
        )
      )

      const retry = yield* run(claimStepOf(first.run.id))

      expect(retry.attempt.attempt).toBe(2)
      expect(yield* run(withStore(store => store.resumePoint(stepLease(retry))))).toEqual({ ref, revision: 'rev-1' })
      expect((yield* run(fileRow(file.id)))?.status).toBe('removing')
    })
  )

  it.live("starts a new session after a failed attempt that resumed an earlier one's and checkpointed nothing", () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const { ref } = yield* run(checkpointWithSession(first, 'rev-1'))
      const second = yield* run(expireAndRetry(first))

      const third = yield* run(failAndResume(second))

      expect(third.attempt.attempt).toBe(3)
      expect(yield* run(withStore(store => store.resumePoint(stepLease(third))))).toEqual({ ref, revision: 'rev-1' })
    })
  )

  it.live("keeps an earlier attempt's session for the retry of an attempt whose Harness failed to start", () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const { file } = yield* run(checkpointWithSession(first, 'rev-1'))
      const second = yield* run(expireAndRetry(first))

      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(second), {
            status: 'failed',
            failureSummary: 'herdr-core refused to start the Harness: no such binary',
            harnessHold: { reason: 'failed_to_start' }
          })
        )
      )
      yield* run(withDb(db => db.delete(runnerHarnessHolds).where(eq(runnerHarnessHolds.runnerId, runnerId))))
      const third = yield* run(claimStepOf(first.run.id))

      expect(third.attempt.attempt).toBe(3)
      expect(yield* run(withStore(store => store.resumePoint(stepLease(third))))).toMatchObject({
        session: { harness: 'claude', id: 'session-1' }
      })
      expect((yield* run(fileRow(file.id)))?.status).not.toBe('removing')
    })
  )

  it.live('keeps the sessions of a Step that failed at a prompt before its Harness started', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const { file } = yield* run(checkpointWithSession(first, 'rev-1'))
      const second = yield* run(expireAndRetry(first))

      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(second), {
            status: 'failed',
            failureSummary: 'The Harness stopped at a prompt before it started: Trust them?',
            harnessStarted: false
          })
        )
      )

      expect((yield* run(fileRow(file.id)))?.status).not.toBe('removing')
    })
  )

  it.live('resumes the session of a Step whose Run was stopped', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      yield* run(checkpointWithSession(first, 'rev-1'))

      yield* run(withStore(store => store.stop(first.run.id)))
      yield* run(withOperations(operations => operations.resume(first.run.id)))
      const retry = yield* run(claimStepOf(first.run.id))

      expect(yield* run(withStore(store => store.resumePoint(stepLease(retry))))).toMatchObject({
        session: { harness: 'claude', id: 'session-1' }
      })
    })
  )

  it.live(
    "keeps a checkpoint of a Step still running after its Run settled, as a judge's, until the Step settles",
    () =>
      Effect.gen(function* () {
        const judge = yield* run(claimedBuild)
        const file = yield* run(keepSession(judge, yield* session('judging')))
        const sessionKey = (yield* run(fileRow(file.id)))?.objectKey ?? ''

        yield* run(
          withStore(store =>
            store.recordCheckpoint(stepLease(judge), {
              session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl', fileId: file.id }
            })
          )
        )
        yield* run(withDb(db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, judge.run.id))))

        const settledOf = withStore(store => store.settledCheckpoints(runnerId)).pipe(
          Effect.map(rows => rows.filter(row => row.stepAttemptId === judge.attempt.id).map(row => row.stepAttemptId))
        )

        const forget = withStore(store => store.forgetCheckpoints(runnerId, [judge.attempt.id]))

        expect(yield* run(settledOf)).toEqual([])
        yield* run(forget)
        expect(yield* run(disposalOf(sessionKey))).toEqual([])

        yield* run(
          withDb(db =>
            db.update(stepAttempts).set({ status: 'completed' }).where(eq(stepAttempts.id, judge.attempt.id))
          )
        )

        expect(yield* run(settledOf)).toEqual([judge.attempt.id])
        yield* run(forget)
        expect(yield* run(disposalOf(sessionKey))).toEqual([{ bytes: file.byteSize, purpose: 'checkpoint' }])
      })
  )

  it.live('stores loopRound on every attempt including retries, and omits it when not declared', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const first = yield* run(
        withStore(store =>
          store.startAgentStep(lease, {
            step: 'with-round',
            deferredName: 'agent_work/with-round',
            role: 'implementer',
            agentId: 'agent-implementer',
            prompt: 'Do work in round 2',
            outputSchema: { type: 'object' },
            round: 2
          })
        )
      )

      yield* run(withStore(store => store.suspend(lease)))
      const claimedFirst = yield* run(claimStepOf(admitted.id, { now: toDate(wallClockMillis() - 10 * 60_000) }))
      expect(claimedFirst.attempt.id).toBe(first.stepAttemptId)

      yield* reofferEveryExpiredLease
      const retry = yield* run(claimStepOf(admitted.id, { replica: replicaB }))
      expect(retry.attempt.retryOfAttemptId).toBe(first.stepAttemptId)

      const plainAdmitted = yield* run(admit())
      const plainLease = leaseOf(yield* run(claimRun(plainAdmitted.id)))

      const plain = yield* run(
        withStore(store =>
          store.startAgentStep(plainLease, {
            step: 'without-round',
            deferredName: 'agent_work/without-round',
            role: 'implementer',
            agentId: 'agent-implementer',
            prompt: 'Do work without round',
            outputSchema: { type: 'object' }
          })
        )
      )

      const attemptsWithRound = yield* run(
        withDb(db =>
          db
            .select({ id: stepAttempts.id, attempt: stepAttempts.attempt, launchJson: stepAttempts.launchJson })
            .from(stepAttempts)
            .where(and(eq(stepAttempts.runId, admitted.id), eq(stepAttempts.stepKey, 'with-round')))
            .orderBy(stepAttempts.attempt)
        )
      )

      expect(attemptsWithRound.map(row => [row.attempt, row.launchJson?.loopRound])).toEqual([
        [1, 2],
        [2, 2]
      ])

      const [plainRow] = yield* run(
        withDb(db =>
          db
            .select({ launchJson: stepAttempts.launchJson })
            .from(stepAttempts)
            .where(eq(stepAttempts.id, plain.stepAttemptId))
        )
      )

      expect(plainRow?.launchJson).toBeDefined()
      expect(Object.hasOwn(plainRow?.launchJson ?? {}, 'loopRound')).toBe(false)
    })
  )
})
