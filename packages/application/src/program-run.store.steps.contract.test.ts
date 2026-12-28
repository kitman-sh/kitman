import { afterEach, describe, expect, it } from '@effect/vitest'
import * as RuntimeType from '@kitman/core/runtime-type'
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
import { Compression } from '@kitman/core/compression'
import { checkpointSessionFile } from '@kitman/core/run-file'
import { conversationSessionName } from '@kitman/core/harness-session'
import { digestSha256 } from '@kitman/core/crypto'
import { Answer } from '@kitman/core/question-answer'
import { currentDate, toDate, toIso, wallClockMillis } from '@kitman/core/time'
import { decodeJsonStringOption, encodeJsonStringSync } from '@kitman/core/json'
import {
  agents,
  changeRequests,
  driftReports,
  liveEvents,
  runBoundaries,
  runJournalActivities,
  members,
  notifications,
  organizations,
  kitVersions,
  questions,
  runFiles,
  runnerHarnessHolds,
  runnerReplicas,
  runners,
  runs,
  stepAttempts,
  storageDisposals,
  teamDeliverySettings,
  users,
  workSessionUpdates,
  workUnits
} from '@kitman/db'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { seedTask } from '@kitman/db/test-tasks'
import { testPostgresUrl as postgresUrl } from '@kitman/db/test-postgres'
import { TestFailure } from '@kitman/core/test-failure'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schedule from 'effect/Schedule'
import { KitmanDb } from './db'
import { JudgeLauncher, JudgeUnlaunchable } from '@kitman/oversight'
import { type ClaimedAgentStep, type ProgramLease, type ProgramRunStoreValue } from './program-run.store'
import { programAgents } from './loop-catalog'
import { judgeLauncherOn } from './oversight'
import { launchedColumns } from './run-displays'
import { failedRunner, lossesLimit, recordLoss } from './program-run/lost-runners'
import { RunService } from './run.service'
import { ObjectStorage } from './object-storage'
import { RunFileStore } from './run-file.store'
import { reserveStorage, useStorage, workspaceStorageUsage } from './workspace-storage'
import pg from 'pg'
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
    runtime,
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

        expect(yield* put('gated')).toMatchObject({ status: 'open', default: 'Wait' })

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
      const firesAt = toDate(wallClockMillis() + 500)

      yield* run(
        withStore(store => store.scheduleClock(lease, { name: 'nap', deferredName: 'DurableClock/nap', firesAt }))
      )
      yield* run(withStore(store => store.suspend(lease)))
      expect(yield* run(activeWorkUnits(admitted.id))).toBe(0)
      expect(yield* run(withStore(store => store.waiting(admitted.id)))).toEqual([
        { kind: 'clock', name: 'nap', firesAt: firesAt.toISOString() }
      ])

      yield* Effect.sleep('600 millis')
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
            timeoutMillis: 300
          })
        )
      )

      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id))

      expect(claimed.attempt.id).toBe(launched.stepAttemptId)
      yield* Effect.sleep('400 millis')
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

      expect(question).toEqual({ status: 'cancelled' })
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

      expect(question).toEqual({ status: 'cancelled' })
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

          yield* run(withStore(store => store.heartbeatAgentStep(stepLease(second), undefined, true)))

          const fallback = { harness: 'claude', model, firstChoice: { harness: 'pi', model, reason: 'out_of_quota' } }
          const started = yield* shownBuild()

          expect(started.step?.fallback).toMatchObject(fallback)
          expect(started.node?.fallback).toMatchObject(fallback)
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
            const outage = 'The Runner could not fetch the repository from its forge: RPC failed; HTTP 502'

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
              `The Runner could not reach the forge, so Kitman started the Step again: ${outage}`
            )
            expect(retried).toMatchObject({ attempt: 2, status: 'waiting', retryOfAttemptId: stepAttemptId })
            expect(retried?.launchJson).toMatchObject({ harness: 'claude', forgeRestarts: 1 })

            for (let restart = 1; restart <= 5; restart += 1) yield* unreachable

            const attempts = yield* attemptsOf(runId)

            expect(waits).toEqual([1, 2, 4, 8, 16])
            expect(attempts.map(attempt => attempt.status)).toEqual(Array.from({ length: 6 }, () => 'failed'))
            expect(attempts[5]?.failureSummary).toBe(
              `The Runner could not reach the forge again after 5 fresh starts: ${outage}`
            )
            expect(yield* holdsOf(model)).toEqual([])

            const { deferreds } = yield* run(withStore(store => store.journal(runId)))

            expect(Object.values(deferreds)).toEqual([
              journalFailure(
                JournalStepFailed.make({
                  step: 'build',
                  reason: `The Runner could not reach the forge again after 5 fresh starts: ${outage}`,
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

          expect(question?.status).toBe('cancelled')
        })
      )
    })
  })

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
    Effect.gen(function* () {
      const store = yield* RunFileStore
      const objectStorage = yield* ObjectStorage
      const scope = { workspaceId, runId: claimed.run.id, checkpoint: lease }

      const { file, upload } = yield* store.slot(scope, {
        step: 'session',
        madeBy: 'agent',
        ...checkpointSessionFile('zstd'),
        byteSize: bytes.byteLength,
        sha256: digestSha256(bytes, 'hex')
      })

      if (upload?.kind === 'single' && objectStorage.local !== undefined)
        yield* objectStorage.local.put({
          token: new URL(upload.url).pathname.split('/').at(-1) ?? '',
          contentType: checkpointSessionFile('zstd').contentType,
          body: new Blob([bytes])
        })

      return yield* store.complete(scope, { fileId: file.id })
    })

  /** What a presigned GET of the local driver answers. */
  const download = (url: string) =>
    Effect.gen(function* () {
      const objectStorage = yield* ObjectStorage

      if (objectStorage.local === undefined) return yield* Effect.die('the local driver has no download endpoint')
      const { body } = yield* objectStorage.local.get({ token: new URL(url).pathname.split('/').at(-1) ?? '' })

      return new Uint8Array(yield* Effect.promise(() => new Response(body).arrayBuffer()))
    })

  const fileRow = (fileId: string) =>
    withDb(db =>
      db
        .select({
          purpose: runFiles.purpose,
          madeBy: runFiles.madeBy,
          step: runFiles.step,
          stepAttemptId: runFiles.stepAttemptId,
          status: runFiles.status,
          objectKey: runFiles.objectKey
        })
        .from(runFiles)
        .where(eq(runFiles.id, fileId))
    ).pipe(Effect.map(([row]) => row))

  /** A session as a Runner packs it. */
  const session = (text: string) =>
    Effect.gen(function* () {
      return yield* (yield* Compression).zstd.compress(new TextEncoder().encode(text))
    }).pipe(Effect.provide(Compression.layer))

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
  ) =>
    Effect.gen(function* () {
      const file = yield* keepSession(claimed, yield* session('rev-1'))

      yield* withStore(store =>
        store.recordCheckpoint(stepLease(claimed), {
          ref: `refs/kitman/checkpoints/${claimed.run.id}/${claimed.attempt.id}`,
          revision: 'rev-1',
          session: { ...conversation, fileId: file.id }
        })
      )

      return file
    })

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
})
