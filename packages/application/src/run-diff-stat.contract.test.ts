import { beforeAll, expect, it } from '@effect/vitest'
import { createId, type RunDiffStatListing } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { changeRequests, repoBindings, runDiffStatJobs, runDiffStats, runs, stepAttempts } from '@kitman/db'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { KitmanDb } from './db'
import { ApplicationError } from './errors'
import { settleAgentStep } from './program-journal'
import { ProgramRunStore } from './program-run.store'
import { contract, createProgramRunHarness } from './program-run.store.test-support'
import {
  diffStatFor,
  enqueueChangeRequestDiffStatsIn,
  enqueueRunDiffStatIn,
  processPendingRunDiffStats,
  type DiffStatReaders
} from './run-diff-stat'

const { id, workspaceId, teamId, run } = createProgramRunHarness('run-diff-stat')

const repoId = `${id}-repo`

const genericRepoId = `${id}-generic-repo`

const makeRun = (options: {
  readonly repoBindingId?: string | null
  readonly branch?: string | null
  readonly baseBranch?: string | null
  readonly headRevision?: string | null
}) =>
  run(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const store = yield* ProgramRunStore

      const admitted = yield* store.admit({
        workspaceId,
        teamId,
        loop: `${id}-hello`,
        input: {},
        actor: { actorType: 'human', actorId: 'user-1' },
        requestedByUserId: 'user-1'
      })

      const [updated] = yield* db
        .update(runs)
        .set({
          repoBindingId: options.repoBindingId === undefined ? repoId : options.repoBindingId,
          branch: options.branch ?? `kitman/${admitted.id}`,
          baseBranch: options.baseBranch ?? null,
          headRevision: options.headRevision ?? null
        })
        .where(eq(runs.id, admitted.id))
        .returning()

      if (updated === undefined) return yield* Effect.die(new Error('Expected admitted Run'))

      return updated
    })
  )

let attemptSequence = 0

const pushStep = (runId: string, revision: string, stepKey = 'build') =>
  run(
    Effect.flatMap(KitmanDb, db =>
      db.transaction(tx =>
        Effect.gen(function* () {
          const now = toDate(wallClockMillis())
          const attemptId = createId()
          const deferredName = `AgentStep/${stepKey}-${attemptId}`

          attemptSequence += 1

          const [attempt] = yield* tx
            .insert(stepAttempts)
            .values({
              id: attemptId,
              workspaceId,
              teamId,
              runId,
              stepKey,
              sequence: attemptSequence,
              required: true,
              outputRejections: 0,
              reviewEvidenceJson: [],
              attempt: 1,
              checkout: 'write',
              deferredName,
              status: 'running',
              inputManifestJson: {
                manifestVersion: 1,
                assembledAt: now.toISOString(),
                entries: []
              },
              executionJson: { agent: { id: 'builder' }, metadata: {} },
              startedAt: now,
              createdAt: now,
              updatedAt: now
            })
            .returning()

          if (attempt === undefined) return yield* Effect.die(new Error('Expected step attempt'))

          yield* settleAgentStep(tx, attempt, { status: 'completed', output: { ok: true }, revision }, now)
        })
      )
    )
  )

const readJob = (runId: string, headSha: string) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      Effect.map(
        db
          .select()
          .from(runDiffStatJobs)
          .where(and(eq(runDiffStatJobs.runId, runId), eq(runDiffStatJobs.headSha, headSha)))
          .limit(1),
        ([row]) => row
      )
    )
  )

const readStoredRow = (runId: string, headSha: string) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      Effect.map(
        db
          .select()
          .from(runDiffStats)
          .where(and(eq(runDiffStats.runId, runId), eq(runDiffStats.headSha, headSha)))
          .limit(1),
        ([row]) => row
      )
    )
  )

const readCurrent = (runRow: Pick<typeof runs.$inferSelect, 'id' | 'headRevision'>) =>
  run(Effect.flatMap(KitmanDb, db => diffStatFor(db, runRow)))

const fakeForges = (
  handler: (input: {
    readonly base: string
    readonly head: string
  }) => Effect.Effect<RunDiffStatListing | undefined, Error>
): DiffStatReaders => ({
  changeRequests: () => Effect.succeed({ diffStat: handler })
})

contract('run_diff_stats', () => {
  beforeAll(() =>
    Effect.runPromise(
      run(
        Effect.flatMap(KitmanDb, db =>
          db
            .insert(repoBindings)
            .values([
              {
                id: repoId,
                workspaceId,
                teamId,
                provider: 'github',
                host: 'github.com',
                owner: 'acme',
                name: 'app',
                defaultTargetBranch: 'main'
              },
              {
                id: genericRepoId,
                workspaceId,
                teamId,
                provider: 'generic_git',
                host: 'git.example.com',
                owner: 'acme',
                name: 'plain',
                defaultTargetBranch: 'main'
              }
            ])
            .onConflictDoNothing()
        )
      )
    )
  )

  it.effect('AC1: stores a diff stat row when a Step push moves headRevision', () =>
    Effect.gen(function* () {
      const target = yield* makeRun({ baseBranch: 'main', headRevision: 'origin/main' })
      const pushedHead = 'a'.repeat(40)
      const baseSha = 'b'.repeat(40)
      const calls: { base: string; head: string }[] = []

      yield* pushStep(target.id, pushedHead)

      const queued = yield* readJob(target.id, pushedHead)
      expect(queued?.status).toBe('pending')

      const result = yield* run(
        processPendingRunDiffStats(
          fakeForges(input => {
            calls.push(input)

            return Effect.succeed({
              baseSha,
              files: [
                { path: 'src/index.ts', added: 12, removed: 3 },
                { path: 'src/new.ts', added: 40, removed: 0 }
              ]
            })
          })
        )
      )

      expect(result.stored).toBeGreaterThanOrEqual(1)
      expect(calls).toEqual([{ base: 'main', head: pushedHead }])

      const stat = yield* readCurrent({ id: target.id, headRevision: pushedHead })
      expect(stat).toMatchObject({
        runId: target.id,
        baseSha,
        headSha: pushedHead,
        files: [
          { path: 'src/index.ts', added: 12, removed: 3 },
          { path: 'src/new.ts', added: 40, removed: 0 }
        ],
        complete: true
      })

      const finished = yield* readJob(target.id, pushedHead)
      expect(finished?.status).toBe('done')
    })
  )

  it.effect(
    'AC2: branch-only Run compares against its baseBranch and marks truncated or missing-count results incomplete',
    () =>
      Effect.gen(function* () {
        const branchOnly = yield* makeRun({ baseBranch: 'release/2.0' })
        const truncatedHead = '1'.repeat(40)
        const missingCountsHead = '2'.repeat(40)
        const mergeBase = '3'.repeat(40)
        const calls: { base: string; head: string }[] = []

        yield* pushStep(branchOnly.id, truncatedHead, 'build-truncated')

        yield* run(
          processPendingRunDiffStats(
            fakeForges(input => {
              calls.push(input)

              return Effect.succeed({
                baseSha: mergeBase,
                files: [{ path: 'src/a.ts', added: 4, removed: 1 }],
                truncated: true
              })
            })
          )
        )

        expect(calls).toEqual([{ base: 'release/2.0', head: truncatedHead }])
        expect(yield* readCurrent({ id: branchOnly.id, headRevision: truncatedHead })).toMatchObject({
          baseSha: mergeBase,
          headSha: truncatedHead,
          files: [{ path: 'src/a.ts', added: 4, removed: 1 }],
          complete: false
        })

        yield* pushStep(branchOnly.id, missingCountsHead, 'build-missing')
        yield* run(
          processPendingRunDiffStats(
            fakeForges(() =>
              Effect.succeed({
                baseSha: mergeBase,
                files: [{ path: 'assets/logo.png', added: null, removed: null }]
              })
            )
          )
        )

        expect(yield* readCurrent({ id: branchOnly.id, headRevision: missingCountsHead })).toMatchObject({
          baseSha: mergeBase,
          headSha: missingCountsHead,
          files: [{ path: 'assets/logo.png', added: null, removed: null }],
          complete: false
        })
      })
  )

  it.effect(
    'AC3: diffStatFor returns undefined when the latest head has no row yet, keeping the older row as history',
    () =>
      Effect.gen(function* () {
        const target = yield* makeRun({ baseBranch: 'main' })
        const oldHead = '4'.repeat(40)
        const newHead = '5'.repeat(40)
        const baseSha = '6'.repeat(40)

        yield* pushStep(target.id, oldHead, 'step-1')
        yield* run(
          processPendingRunDiffStats(
            fakeForges(() =>
              Effect.succeed({
                baseSha,
                files: [{ path: 'src/old.ts', added: 5, removed: 2 }]
              })
            )
          )
        )

        expect(yield* readCurrent({ id: target.id, headRevision: oldHead })).toBeDefined()

        // Push a newer head, but do NOT process its diff stat job yet.
        yield* pushStep(target.id, newHead, 'step-2')

        expect(yield* readCurrent({ id: target.id, headRevision: newHead })).toBeUndefined()
        // Older row remains stored as history.
        expect(yield* readStoredRow(target.id, oldHead)).toBeDefined()

        // Remove the pending job so later tests see only their own queued jobs.
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .delete(runDiffStatJobs)
              .where(and(eq(runDiffStatJobs.runId, target.id), eq(runDiffStatJobs.headSha, newHead)))
          )
        )
      })
  )

  it.effect('compares against the ChangeRequest base and enqueues idempotently on ChangeRequest head updates', () =>
    Effect.gen(function* () {
      const branch = `feat/cr-${createId()}`
      const target = yield* makeRun({ branch, baseBranch: 'main' })
      const crId = createId()
      const crBase = '7'.repeat(40)
      const crHead = '8'.repeat(40)
      const now = toDate(wallClockMillis())
      const calls: { base: string; head: string }[] = []

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              yield* tx.insert(changeRequests).values({
                id: crId,
                workspaceId,
                teamId,
                repoBindingId: repoId,
                provider: 'github',
                host: 'github.com',
                owner: 'acme',
                repositoryName: 'app',
                providerRepositoryId: 'acme/app',
                url: 'https://github.com/acme/app/pull/42',
                externalId: `42-${crId}`,
                title: 'Test PR',
                sourceBranch: branch,
                targetBranch: 'develop',
                status: 'open',
                draft: false,
                providerMetadataJson: { headCommitSha: crHead, baseCommitSha: crBase },
                lastObservedAt: now,
                createdByActorType: 'human',
                createdByActorId: 'user-1',
                createdAt: now,
                updatedAt: now
              })

              const first = yield* enqueueChangeRequestDiffStatsIn(tx, {
                workspaceId,
                repoBindingId: repoId,
                sourceBranch: branch,
                changeRequestId: crId,
                headSha: crHead.toUpperCase()
              })

              const second = yield* enqueueChangeRequestDiffStatsIn(tx, {
                workspaceId,
                repoBindingId: repoId,
                sourceBranch: branch,
                changeRequestId: crId,
                headSha: crHead
              })

              expect(first).toBe(1)
              expect(second).toBe(0)
            })
          )
        )
      )

      yield* run(
        processPendingRunDiffStats(
          fakeForges(input => {
            calls.push(input)

            return Effect.succeed({
              baseSha: crBase,
              files: [{ path: 'src/cr.ts', added: 7, removed: 1 }]
            })
          })
        )
      )

      expect(calls).toEqual([{ base: crBase, head: crHead }])
      expect(yield* readCurrent({ id: target.id, headRevision: crHead })).toMatchObject({
        baseSha: crBase,
        headSha: crHead,
        complete: true
      })
    })
  )

  it.effect('ignores forked ChangeRequests on enqueue and explicit job.changeRequestId resolution', () =>
    Effect.gen(function* () {
      const branch = `feat/fork-${createId()}`
      const target = yield* makeRun({ branch, baseBranch: 'main' })
      const forkCrId = createId()
      const forkBase = 'f'.repeat(40)
      const forkHead = '0'.repeat(40)
      const now = toDate(wallClockMillis())
      const calls: { base: string; head: string }[] = []

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              yield* tx.insert(changeRequests).values({
                id: forkCrId,
                workspaceId,
                teamId,
                repoBindingId: repoId,
                provider: 'github',
                host: 'github.com',
                owner: 'acme',
                repositoryName: 'app',
                providerRepositoryId: 'acme/app',
                url: 'https://github.com/acme/app/pull/99',
                externalId: `99-${forkCrId}`,
                title: 'Forked PR',
                sourceBranch: branch,
                targetBranch: 'develop',
                status: 'open',
                draft: false,
                providerMetadataJson: { headCommitSha: forkHead, baseCommitSha: forkBase, forked: true },
                lastObservedAt: now,
                createdByActorType: 'human',
                createdByActorId: 'user-1',
                createdAt: now,
                updatedAt: now
              })

              const enqueued = yield* enqueueChangeRequestDiffStatsIn(tx, {
                workspaceId,
                repoBindingId: repoId,
                sourceBranch: branch,
                changeRequestId: forkCrId,
                headSha: forkHead
              })

              expect(enqueued).toBe(0)
            })
          )
        )
      )

      expect(yield* readJob(target.id, forkHead)).toBeUndefined()

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          enqueueRunDiffStatIn(db, { runId: target.id, headSha: forkHead, changeRequestId: forkCrId })
        )
      )

      yield* run(
        processPendingRunDiffStats(
          fakeForges(input => {
            calls.push(input)

            return Effect.succeed({
              baseSha: forkBase,
              files: [{ path: 'src/run.ts', added: 2, removed: 0 }]
            })
          })
        )
      )

      expect(calls).toEqual([])
      expect(yield* readStoredRow(target.id, forkHead)).toBeUndefined()
      expect(yield* readJob(target.id, forkHead)).toMatchObject({
        status: 'failed',
        lastError: 'change_request_forked'
      })
    })
  )

  it.effect('enqueues ChangeRequests when forked is false or null', () =>
    Effect.gen(function* () {
      const now = toDate(wallClockMillis())
      const falseBranch = `feat/not-fork-false-${createId()}`
      const nullBranch = `feat/not-fork-null-${createId()}`
      const falseRun = yield* makeRun({ branch: falseBranch, baseBranch: 'main' })
      const nullRun = yield* makeRun({ branch: nullBranch, baseBranch: 'main' })
      const falseCrId = createId()
      const nullCrId = createId()
      const falseHead = 'a'.repeat(39) + '1'
      const nullHead = 'a'.repeat(39) + '2'
      const baseSha = 'b'.repeat(40)

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              yield* tx.insert(changeRequests).values([
                {
                  id: falseCrId,
                  workspaceId,
                  teamId,
                  repoBindingId: repoId,
                  provider: 'github',
                  host: 'github.com',
                  owner: 'acme',
                  repositoryName: 'app',
                  providerRepositoryId: 'acme/app',
                  url: 'https://github.com/acme/app/pull/101',
                  externalId: `101-${falseCrId}`,
                  title: 'Not Forked PR',
                  sourceBranch: falseBranch,
                  targetBranch: 'develop',
                  status: 'open',
                  draft: false,
                  providerMetadataJson: { headCommitSha: falseHead, baseCommitSha: baseSha, forked: false },
                  lastObservedAt: now,
                  createdByActorType: 'human',
                  createdByActorId: 'user-1',
                  createdAt: now,
                  updatedAt: now
                },
                {
                  id: nullCrId,
                  workspaceId,
                  teamId,
                  repoBindingId: repoId,
                  provider: 'github',
                  host: 'github.com',
                  owner: 'acme',
                  repositoryName: 'app',
                  providerRepositoryId: 'acme/app',
                  url: 'https://github.com/acme/app/pull/102',
                  externalId: `102-${nullCrId}`,
                  title: 'Null Forked PR',
                  sourceBranch: nullBranch,
                  targetBranch: 'develop',
                  status: 'open',
                  draft: false,
                  providerMetadataJson: { headCommitSha: nullHead, baseCommitSha: baseSha },
                  lastObservedAt: now,
                  createdByActorType: 'human',
                  createdByActorId: 'user-1',
                  createdAt: now,
                  updatedAt: now
                }
              ])

              // Store explicit JSON null to verify cast-safe notForked filtering.
              yield* tx
                .update(changeRequests)
                .set({
                  providerMetadataJson: sql`jsonb_set(${changeRequests.providerMetadataJson}, '{forked}', 'null'::jsonb)`
                })
                .where(eq(changeRequests.id, nullCrId))

              expect(
                yield* enqueueChangeRequestDiffStatsIn(tx, {
                  workspaceId,
                  repoBindingId: repoId,
                  sourceBranch: falseBranch,
                  changeRequestId: falseCrId,
                  headSha: falseHead
                })
              ).toBe(1)

              expect(
                yield* enqueueChangeRequestDiffStatsIn(tx, {
                  workspaceId,
                  repoBindingId: repoId,
                  sourceBranch: nullBranch,
                  changeRequestId: nullCrId,
                  headSha: nullHead
                })
              ).toBe(1)
            })
          )
        )
      )

      const calls: { base: string; head: string }[] = []

      yield* run(
        processPendingRunDiffStats(
          fakeForges(input => {
            calls.push(input)

            return Effect.succeed({ baseSha, files: [{ path: 'src/ok.ts', added: 1, removed: 0 }] })
          })
        )
      )

      expect(calls).toHaveLength(2)
      expect(calls).toEqual(
        expect.arrayContaining([
          { base: baseSha, head: falseHead },
          { base: baseSha, head: nullHead }
        ])
      )
      expect((yield* readJob(falseRun.id, falseHead))?.status).toBe('done')
      expect((yield* readJob(nullRun.id, nullHead))?.status).toBe('done')
    })
  )

  it.effect('writes no row when the forge fails or RepoBinding has no forge, and retries on the next head change', () =>
    Effect.gen(function* () {
      const noForgeRun = yield* makeRun({ repoBindingId: genericRepoId, baseBranch: 'main' })
      const noForgeHead = '9'.repeat(40)

      yield* pushStep(noForgeRun.id, noForgeHead, 'no-forge')
      yield* run(
        processPendingRunDiffStats(
          fakeForges(() => Effect.succeed({ baseSha: '0'.repeat(40), files: [{ path: 'a.ts', added: 1, removed: 0 }] }))
        )
      )
      expect(yield* readStoredRow(noForgeRun.id, noForgeHead)).toBeUndefined()
      expect((yield* readJob(noForgeRun.id, noForgeHead))?.status).toBe('failed')

      const flakyRun = yield* makeRun({ baseBranch: 'main' })
      const firstHead = 'c'.repeat(40)
      const nextHead = 'd'.repeat(40)

      yield* pushStep(flakyRun.id, firstHead, 'fail-first')
      yield* run(
        processPendingRunDiffStats(
          fakeForges(() => Effect.fail(new ApplicationError('forge_unavailable', 'forge down')))
        )
      )
      expect(yield* readStoredRow(flakyRun.id, firstHead)).toBeUndefined()
      expect((yield* readJob(flakyRun.id, firstHead))?.status).toBe('failed')

      yield* pushStep(flakyRun.id, nextHead, 'succeed-next')
      yield* run(
        processPendingRunDiffStats(
          fakeForges(() =>
            Effect.succeed({ baseSha: 'e'.repeat(40), files: [{ path: 'src/ok.ts', added: 3, removed: 0 }] })
          )
        )
      )
      expect(yield* readCurrent({ id: flakyRun.id, headRevision: nextHead })).toMatchObject({
        headSha: nextHead,
        complete: true
      })
    })
  )

  it.effect('skips non-SHA refs on enqueue and lookup', () =>
    Effect.gen(function* () {
      const target = yield* makeRun({ baseBranch: 'main', headRevision: 'origin/main' })

      const enqueued = yield* run(
        Effect.flatMap(KitmanDb, db => enqueueRunDiffStatIn(db, { runId: target.id, headSha: 'origin/main' }))
      )

      expect(enqueued).toBe(false)
      expect(yield* readCurrent({ id: target.id, headRevision: 'origin/main' })).toBeUndefined()
    })
  )
})
