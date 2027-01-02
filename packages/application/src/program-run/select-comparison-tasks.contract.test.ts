import { expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate } from '@kitman/core/time'
import {
  changeRequestObservations,
  changeRequestReviews,
  changeRequests,
  changeRequestTasks,
  repoBindings
} from '@kitman/db'
import { seedTask } from '@kitman/db/test-tasks'
import { and, desc, eq, isNotNull, isNull, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { beforeAll } from 'vitest'
import type { Readable } from '../cited-proposals'
import { deployedLoop } from '../deployed-loop.test-support'
import { contract, createProgramRunHarness, withDb, withStore } from '../program-run.store.test-support'

contract('selectComparisonTasks, against real Postgres', () => {
  const h = createProgramRunHarness('select-comparison-tasks')
  const { id, workspaceId, teamId, runtime, run, claimRun, leaseOf } = h
  const secondTeamId = `${id}-second-team`
  const repoA = `${id}-repo`
  const repoB = `${id}-repo-b`
  const readerLoop = `${id}-reader`
  const isoPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

  const baseTime = Date.parse('2027-01-01T12:00:00.000Z')
  const at = (offsetMinutes: number) => toDate(baseTime + offsetMinutes * 60_000)

  const seedCr = (input: {
    readonly crId: string
    readonly taskId: string
    readonly teamId?: string
    readonly repoBindingId?: string
    readonly externalId: string
    readonly status?: 'draft' | 'open' | 'closed' | 'merged'
    readonly mergedOnto?: string | null
    readonly mergedAt?: Date | null
    readonly revertedAt?: Date | null
    readonly unlinkedAt?: Date | null
    readonly approved?: boolean
  }) =>
    withDb(db =>
      Effect.gen(function* () {
        const crTeam = input.teamId ?? teamId
        const repoBindingId = input.repoBindingId ?? repoA
        const mergedAt = input.mergedAt === undefined ? at(0) : input.mergedAt

        yield* db.insert(changeRequests).values({
          id: input.crId,
          workspaceId,
          teamId: crTeam,
          repoBindingId,
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: 'acme',
          repositoryName: repoBindingId === repoA ? 'platform' : 'frontend',
          providerRepositoryId: repoBindingId,
          url: `https://gitlab.com/acme/${repoBindingId}/-/merge_requests/${input.externalId}`,
          externalId: input.externalId,
          title: `CR ${input.externalId}`,
          sourceBranch: `feat/${input.externalId}`,
          targetBranch: 'master',
          status: input.status ?? 'merged',
          mergedOnto: input.mergedOnto ?? null,
          mergedAt,
          revertedAt: input.revertedAt ?? null,
          lastObservedAt: mergedAt ?? at(0),
          createdByActorType: 'human',
          createdByActorId: 'user-1',
          createdAt: at(-10),
          updatedAt: mergedAt ?? at(0)
        })

        yield* db.insert(changeRequestTasks).values({
          changeRequestId: input.crId,
          taskId: input.taskId,
          workspaceId,
          linkedByActorType: 'human',
          linkedByActorId: 'user-1',
          unlinkedAt: input.unlinkedAt ?? null,
          createdAt: at(-10),
          updatedAt: at(-10)
        })

        if (input.approved !== false)
          yield* db.insert(changeRequestReviews).values({
            id: `${input.crId}-review`,
            workspaceId,
            teamId: crTeam,
            changeRequestId: input.crId,
            reviewerActorType: 'human',
            reviewerActorId: 'user-1',
            outcome: 'approved',
            summary: 'LGTM',
            createdAt: at(-5),
            updatedAt: at(-5)
          })
      })
    )

  const seedObs = (input: {
    readonly crId: string
    readonly teamId?: string
    readonly baseSha: string | null
    readonly observedAt: Date
  }) =>
    withDb(db =>
      db.insert(changeRequestObservations).values({
        id: `${input.crId}-obs-${createId()}`,
        workspaceId,
        teamId: input.teamId ?? teamId,
        changeRequestId: input.crId,
        status: 'merged',
        draft: false,
        baseSha: input.baseSha,
        observedAt: input.observedAt,
        createdAt: input.observedAt
      })
    )

  const callerLease = () =>
    Effect.gen(function* () {
      const admitted = yield* withStore(store =>
        store.admit({
          workspaceId,
          teamId,
          loop: readerLoop,
          input: {},
          actor: { actorType: 'human', actorId: 'user-1' },
          requestedByUserId: 'user-1'
        })
      )

      return leaseOf(yield* claimRun(admitted.id))
    })

  const allowAll: Readable = () => Effect.succeed(true)

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        yield* deployedLoop({
          workspaceId,
          digest: digestSha256(readerLoop, 'hex'),
          loopSlug: readerLoop,
          manifest: {
            id: readerLoop,
            capabilities: ['read_transcripts'],
            checkout: 'none'
          },
          bundle: 'reader'
        })

        yield* withDb(db =>
          db.insert(repoBindings).values({
            id: repoB,
            workspaceId,
            teamId,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: 'acme',
            name: 'frontend',
            defaultTargetBranch: 'master',
            createdAt: at(-60),
            updatedAt: at(-60)
          })
        )
      })
    )
  )

  it.effect(
    'uses mergedOnto, falls back to the newest non-null base_sha observation, returns ISO completedAt, excludes ineligible rows, and balances repos round-robin',
    () =>
      Effect.gen(function* () {
        const mergedOntoSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
        const olderObsSha = '1111111111111111111111111111111111111111'
        const newestObsSha = '2222222222222222222222222222222222222222'
        const repoBSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
        const repoAOldestSha = 'cccccccccccccccccccccccccccccccccccccccc'
        const deniedTeamSha = 'dddddddddddddddddddddddddddddddddddddddd'

        let nextTaskNumber = 100

        const makeTask = (
          name: string,
          opts: { readonly team?: string; readonly state?: 'Done' | 'In Progress' } = {}
        ) => {
          const taskId = `${id}-${name}`
          const num = nextTaskNumber++

          return withDb(db =>
            seedTask(db, {
              id: taskId,
              workspaceId,
              teamId: opts.team ?? teamId,
              key: opts.team === secondTeamId ? 'SEC' : 'GRT',
              number: num,
              title: `Title ${name}`,
              description: `Desc ${name}`,
              acceptanceCriteria: [`AC ${name}`],
              state: opts.state ?? 'Done',
              createdAt: at(-30)
            })
          ).pipe(Effect.as(taskId))
        }

        // a. Eligible: repoA newest, mergedOnto set directly.
        const taskMergedOnto = yield* makeTask('merged-onto')
        yield* seedCr({
          crId: `${id}-cr-merged-onto`,
          taskId: taskMergedOnto,
          repoBindingId: repoA,
          externalId: '1',
          mergedOnto: mergedOntoSha,
          mergedAt: at(100)
        })

        // b. Eligible: repoA middle, mergedOnto null -> picks newest non-null observation over older and later null.
        const taskFromObs = yield* makeTask('from-obs')
        const crFromObs = `${id}-cr-from-obs`
        yield* seedCr({
          crId: crFromObs,
          taskId: taskFromObs,
          repoBindingId: repoA,
          externalId: '2',
          mergedOnto: null,
          mergedAt: at(90)
        })
        yield* seedObs({ crId: crFromObs, baseSha: olderObsSha, observedAt: at(10) })
        yield* seedObs({ crId: crFromObs, baseSha: newestObsSha, observedAt: at(20) })
        yield* seedObs({ crId: crFromObs, baseSha: null, observedAt: at(30) })

        // Eligible: repoA oldest (verifies round-robin takes repoB's item before repoA's second item).
        const taskRepoAOldest = yield* makeTask('repo-a-oldest')
        yield* seedCr({
          crId: `${id}-cr-repo-a-oldest`,
          taskId: taskRepoAOldest,
          repoBindingId: repoA,
          externalId: '3',
          mergedOnto: repoAOldestSha,
          mergedAt: at(50)
        })

        // Eligible: repoB item.
        const taskRepoB = yield* makeTask('repo-b')
        yield* seedCr({
          crId: `${id}-cr-repo-b`,
          taskId: taskRepoB,
          repoBindingId: repoB,
          externalId: '4',
          mergedOnto: repoBSha,
          mergedAt: at(80)
        })

        // c. Exclusions:
        // No mergedOnto and no non-null baseSha observation.
        const taskNoBase = yield* makeTask('no-base')
        const crNoBase = `${id}-cr-no-base`
        yield* seedCr({
          crId: crNoBase,
          taskId: taskNoBase,
          externalId: '5',
          mergedOnto: null,
          mergedAt: at(95)
        })
        yield* seedObs({ crId: crNoBase, baseSha: null, observedAt: at(40) })

        // Unapproved CR.
        const taskUnapproved = yield* makeTask('unapproved')
        yield* seedCr({
          crId: `${id}-cr-unapproved`,
          taskId: taskUnapproved,
          externalId: '6',
          mergedOnto: mergedOntoSha,
          mergedAt: at(95),
          approved: false
        })

        // Reverted CR.
        const taskReverted = yield* makeTask('reverted')
        yield* seedCr({
          crId: `${id}-cr-reverted`,
          taskId: taskReverted,
          externalId: '7',
          mergedOnto: mergedOntoSha,
          mergedAt: at(95),
          revertedAt: at(99)
        })

        // Unlinked change_request_tasks row.
        const taskUnlinked = yield* makeTask('unlinked')
        yield* seedCr({
          crId: `${id}-cr-unlinked`,
          taskId: taskUnlinked,
          externalId: '8',
          mergedOnto: mergedOntoSha,
          mergedAt: at(95),
          unlinkedAt: at(96)
        })

        // Non-completed task.
        const taskIncomplete = yield* makeTask('incomplete', { state: 'In Progress' })
        yield* seedCr({
          crId: `${id}-cr-incomplete`,
          taskId: taskIncomplete,
          externalId: '9',
          mergedOnto: mergedOntoSha,
          mergedAt: at(95)
        })

        // Team denied by readableAs.
        const taskDenied = yield* makeTask('denied-team', { team: secondTeamId })
        yield* seedCr({
          crId: `${id}-cr-denied`,
          taskId: taskDenied,
          teamId: secondTeamId,
          externalId: '10',
          mergedOnto: deniedTeamSha,
          mergedAt: at(98)
        })

        const lease = yield* callerLease()
        const readableOnlyPrimary: Readable = scope => Effect.succeed(scope.teamId === teamId)

        const result = yield* withStore(store =>
          store.selectComparisonTasks(lease, { count: 10 }, () => readableOnlyPrimary)
        )

        // Round-robin order: round 0 takes newest of repoA (taskMergedOnto) then repoB (taskRepoB);
        // round 1 takes second of repoA (taskFromObs); round 2 takes third of repoA (taskRepoAOldest).
        expect(result.tasks.map(item => item.taskId)).toEqual([taskMergedOnto, taskRepoB, taskFromObs, taskRepoAOldest])

        const [first, second, third] = result.tasks
        expect(first?.baseRevision).toBe(mergedOntoSha)
        expect(first?.completedAt).toBe(at(100).toISOString())
        expect(first?.completedAt).toMatch(isoPattern)
        expect(first?.reviewPassed).toBe(true)

        expect(second?.baseRevision).toBe(repoBSha)
        expect(second?.completedAt).toBe(at(80).toISOString())

        expect(third?.baseRevision).toBe(newestObsSha)
        expect(third?.completedAt).toBe(at(90).toISOString())

        // Verify unreadable team is admitted when readableAs allows all.
        const allResult = yield* withStore(store => store.selectComparisonTasks(lease, { count: 10 }, () => allowAll))
        expect(allResult.tasks.map(item => item.taskId)).toContain(taskDenied)

        // Verify the partial index exists in pg_indexes with DESC (not DESC NULLS LAST) and WHERE base_sha IS NOT NULL.
        const indexRows = yield* withDb(db =>
          db.execute<{ indexdef: string }>(
            sql`SELECT indexdef FROM pg_indexes WHERE tablename = 'change_request_observations' AND indexname = 'change_request_observations_request_base_sha_idx'`
          )
        )

        const indexDef = indexRows.rows[0]?.indexdef
        expect(indexDef).toBeDefined()
        expect(indexDef).toContain('observed_at DESC')
        expect(indexDef).not.toContain('NULLS LAST')
        expect(indexDef).toContain('WHERE (base_sha IS NOT NULL)')

        // Verify EXPLAIN runs cleanly on the lateral-join query against migrated Postgres.
        const explainRows = yield* withDb(db => {
          const latestBaseObs = db
            .select({ baseSha: changeRequestObservations.baseSha })
            .from(changeRequestObservations)
            .where(
              and(
                isNull(changeRequests.mergedOnto),
                eq(changeRequestObservations.changeRequestId, changeRequests.id),
                isNotNull(changeRequestObservations.baseSha)
              )
            )
            .orderBy(desc(changeRequestObservations.observedAt))
            .limit(1)
            .as('latest_base_obs')

          const query = db
            .select({
              taskId: sql<string>`${changeRequestTasks.taskId}`,
              baseRevision: sql<string | null>`coalesce(${changeRequests.mergedOnto}, ${latestBaseObs.baseSha})`
            })
            .from(changeRequestTasks)
            .innerJoin(changeRequests, eq(changeRequests.id, changeRequestTasks.changeRequestId))
            .leftJoinLateral(latestBaseObs, isNull(changeRequests.mergedOnto))
            .where(
              and(
                eq(changeRequests.workspaceId, workspaceId),
                eq(changeRequests.status, 'merged'),
                isNull(changeRequests.revertedAt),
                or(isNotNull(changeRequests.mergedOnto), isNotNull(latestBaseObs.baseSha))
              )
            )

          return db.execute(sql`EXPLAIN ${query}`)
        })

        expect(explainRows.rows.length).toBeGreaterThan(0)
      }).pipe(run)
  )
})
