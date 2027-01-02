import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { createId, journalFailure, JournalStepFailed } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  changeRequests,
  organizations,
  repoBindings,
  reviewFindings,
  runJournalActivities,
  runs,
  stepAttempts
} from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { asc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import { observedChangeRequest } from './notifications'
import { endRunIn } from './program-run/journal'
import { listReviewFindings, settleChangeRequestFindingsIn } from './review-findings'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `review-findings-${createId()}`

const testLayer = Layer.suspend(() => {
  const client = scratchDatabase(`review-findings-${createId()}`)
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const tasks = TasksLive.pipe(Layer.provide(client))

  return Layer.mergeAll(database, tasks, BunServices.layer)
})

const triggerFor = (eventId: string, now: Date) => ({
  event: 'manual.requested',
  eventId,
  occurredAt: now.toISOString(),
  metadata: {}
})

const stateFor = () => ({ stepStates: [], resultMetadata: {} })

contract('review findings lifecycle', () => {
  const seedWorkspaceAndRepo = (suffix: string) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const workspaceId = `${id}-ws-${suffix}`
      const teamId = `${id}-team-${suffix}`
      const repoId = `${id}-repo-${suffix}`
      const taskId = `${id}-task-${suffix}`
      const key = `T${suffix.slice(0, 4).toUpperCase()}`
      const now = toDate(wallClockMillis())

      yield* db.insert(organizations).values({
        id: workspaceId,
        name: `WS ${suffix}`,
        slug: `ws-${suffix}-${createId()}`,
        createdAt: now
      })
      yield* seedTeam(db, {
        workspaceId,
        teamId,
        name: `Team ${suffix}`,
        key
      })
      yield* db.insert(repoBindings).values({
        id: repoId,
        workspaceId,
        teamId,
        provider: 'github',
        host: 'github.com',
        owner: 'acme',
        name: `repo-${suffix}`,
        defaultTargetBranch: 'main',
        status: 'active',
        createdAt: now,
        updatedAt: now
      })
      yield* seedTask(db, {
        id: taskId,
        workspaceId,
        teamId,
        key: `${key}-1`,
        number: 1,
        title: `Task ${suffix}`,
        description: `Task ${suffix}`
      })

      return { workspaceId, teamId, repoId, taskId }
    })

  const seedChangeRequest = (
    ctx: { readonly workspaceId: string; readonly teamId: string; readonly repoId: string },
    crId: string,
    status: 'open' | 'merged' | 'closed' = 'open'
  ) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const now = toDate(wallClockMillis())

      yield* db.insert(changeRequests).values({
        id: crId,
        workspaceId: ctx.workspaceId,
        teamId: ctx.teamId,
        repoBindingId: ctx.repoId,
        provider: 'github',
        host: 'github.com',
        owner: 'acme',
        repositoryName: 'repo',
        providerRepositoryId: `pr-${crId}`,
        url: `https://github.com/acme/repo/pull/${crId}`,
        externalId: crId,
        title: `CR ${crId}`,
        sourceBranch: `feature/${crId}`,
        targetBranch: 'main',
        status,
        lastObservedAt: now,
        createdByActorType: 'human',
        createdByActorId: 'user-1',
        createdAt: now,
        updatedAt: now
      })

      return crId
    })

  const seedReviewRun = (
    ctx: { readonly workspaceId: string; readonly teamId: string; readonly taskId: string },
    input: {
      readonly runId: string
      readonly changeRequestId?: string
      readonly continuesRunId?: string
      readonly rebuttals?: readonly { readonly findingId: string; readonly reason: string }[]
      readonly now?: Date
    }
  ) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const now = input.now ?? toDate(wallClockMillis())

      yield* db.insert(runs).values({
        id: input.runId,
        workspaceId: ctx.workspaceId,
        teamId: ctx.teamId,
        taskId: ctx.taskId,
        loopId: 'review',
        role: 'review',
        resourceVersion: 1,
        claimable: false,
        status: 'running',
        triggerJson: triggerFor(`${input.runId}-event`, now),
        stateJson: stateFor(),
        inputJson: {
          ...(input.changeRequestId === undefined ? undefined : { changeRequestId: input.changeRequestId }),
          ...(input.rebuttals === undefined ? undefined : { rebuttals: input.rebuttals })
        },
        ...(input.continuesRunId === undefined ? undefined : { continuesRunId: input.continuesRunId }),
        createdAt: now,
        updatedAt: now
      })
    })

  const seedSeatAttempt = (
    ctx: { readonly workspaceId: string; readonly teamId: string; readonly taskId: string },
    input: {
      readonly id: string
      readonly runId: string
      readonly seat: string
      readonly stepKey?: string
      readonly attempt: number
      readonly status: 'completed' | 'failed'
      readonly deferredName?: string
      readonly sequence: number
      readonly completedAt?: Date
    }
  ) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const now = input.completedAt ?? toDate(wallClockMillis())
      const stepKey = input.stepKey ?? `seated[${input.seat}]/review`

      yield* db.insert(stepAttempts).values([
        {
          id: input.id,
          workspaceId: ctx.workspaceId,
          teamId: ctx.teamId,
          taskId: ctx.taskId,
          runId: input.runId,
          stepKey,
          sequence: input.sequence,
          required: true,
          outputRejections: 0,
          reviewEvidenceJson: [],
          attempt: input.attempt,
          deferredName: input.deferredName ?? `agent_work/${stepKey}`,
          status: input.status,
          launchJson: { role: input.seat, agentId: `${input.seat}-agent`, prompt: 'review', outputSchema: {} },
          inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
          executionJson: { agent: { id: `${input.seat}-agent` }, metadata: { role: input.seat } },
          completedAt: now,
          createdAt: now,
          updatedAt: now
        }
      ])
    })

  it.live(
    'indexes findings with delivering attempts (skipping failed and refused attempts) and keeps one record per finding across follow-ups',
    () =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const ctx = yield* seedWorkspaceAndRepo('ac12')
        const crId = yield* seedChangeRequest(ctx, `${id}-cr-1`)
        const t1 = toDate(Date.parse('2026-12-30T10:00:00.000Z'))
        const t2 = toDate(Date.parse('2026-12-30T10:05:00.000Z'))
        const t3 = toDate(Date.parse('2026-12-30T10:10:00.000Z'))

        const run1 = `${id}-run-1`
        yield* seedReviewRun(ctx, { runId: run1, changeRequestId: crId, now: t1 })

        // Seat code-review: attempt 1 failed while queued, attempt 2 completed with refused output, attempt 3 delivered.
        const crAttempt1 = `${id}-att-cr-1`
        const crAttempt2Refused = `${id}-att-cr-2`
        const crAttempt3Delivered = `${id}-att-cr-3`
        const qAttempt1Delivered = `${id}-att-q-1`

        yield* seedSeatAttempt(ctx, {
          id: crAttempt1,
          runId: run1,
          seat: 'code-review',
          attempt: 1,
          status: 'failed',
          sequence: 1,
          completedAt: t1
        })
        yield* seedSeatAttempt(ctx, {
          id: crAttempt2Refused,
          runId: run1,
          seat: 'code-review',
          attempt: 2,
          status: 'completed',
          deferredName: 'agent_work/seated[code-review]/review',
          sequence: 1,
          completedAt: t1
        })
        yield* db.insert(runJournalActivities).values({
          runId: run1,
          name: 'output_invalid/agent_work/seated[code-review]/review',
          attempt: 1,
          exitJson: journalFailure(JournalStepFailed.make({ step: 'seated[code-review]/review', reason: 'invalid' }))
        })
        yield* seedSeatAttempt(ctx, {
          id: crAttempt3Delivered,
          runId: run1,
          seat: 'code-review',
          attempt: 3,
          status: 'completed',
          deferredName: 'agent_work#2/seated[code-review]/review',
          sequence: 1,
          completedAt: t1
        })

        // Seat quality: legacy stepKey format `review:quality` also resolves cleanly.
        yield* seedSeatAttempt(ctx, {
          id: qAttempt1Delivered,
          runId: run1,
          seat: 'quality',
          stepKey: 'review:quality',
          attempt: 1,
          status: 'completed',
          sequence: 2,
          completedAt: t1
        })

        yield* db.transaction(tx =>
          endRunIn(
            tx,
            run1,
            {
              status: 'completed',
              outputJson: {
                findings: [
                  {
                    id: 'src/merged.ts:10',
                    severity: 'major',
                    file: 'src/merged.ts',
                    line: 10,
                    detail: 'Merged finding',
                    seats: ['code-review', 'quality']
                  },
                  {
                    id: 'src/rebutted.ts:20',
                    severity: 'major',
                    file: 'src/rebutted.ts',
                    line: 20,
                    detail: 'Will be rebutted',
                    seats: ['code-review']
                  },
                  {
                    id: 'src/open.ts:30',
                    severity: 'minor',
                    file: 'src/open.ts',
                    line: 30,
                    detail: 'Stays open',
                    seats: ['quality']
                  }
                ],
                outOfScopeFindings: [
                  {
                    id: 'src/oos.ts:40',
                    severity: 'major',
                    file: 'src/oos.ts',
                    line: 40,
                    detail: 'Out of scope',
                    seats: ['code-review'],
                    item: 'Later'
                  }
                ],
                followUps: [],
                verdicts: [],
                blocking: true,
                artifactId: 'art-1',
                summary: 'Found issues'
              }
            },
            t1
          )
        )

        // AC 1 assertions
        const round1 = yield* db
          .select()
          .from(reviewFindings)
          .where(eq(reviewFindings.reviewLineage, crId))
          .orderBy(asc(reviewFindings.findingId))

        expect(round1).toHaveLength(4)
        const merged1 = round1.find(row => row.findingId === 'src/merged.ts:10')
        expect(merged1).toMatchObject({
          reviewLineage: crId,
          findingId: 'src/merged.ts:10',
          reviewRunId: run1,
          taskId: ctx.taskId,
          changeRequestId: crId,
          raisedBy: [crAttempt3Delivered, qAttempt1Delivered],
          seats: ['code-review', 'quality'],
          severity: 'major',
          blocking: true,
          fate: 'open',
          fateHistoryJson: [{ fate: 'open', at: t1.toISOString(), source: run1 }]
        })
        const oos1 = round1.find(row => row.findingId === 'src/oos.ts:40')
        expect(oos1).toMatchObject({
          fate: 'out_of_scope',
          blocking: false,
          raisedBy: [crAttempt3Delivered]
        })

        // Round 2: src/merged.ts:10 -> changed, src/rebutted.ts:20 -> accepted rebuttal (dismissed)
        const run2 = `${id}-run-2`
        yield* seedReviewRun(ctx, {
          runId: run2,
          changeRequestId: crId,
          rebuttals: [{ findingId: 'src/rebutted.ts:20', reason: 'By design' }],
          now: t2
        })
        yield* seedSeatAttempt(ctx, {
          id: `${id}-att-r2-cr`,
          runId: run2,
          seat: 'code-review',
          attempt: 1,
          status: 'completed',
          sequence: 1,
          completedAt: t2
        })
        yield* db.transaction(tx =>
          endRunIn(
            tx,
            run2,
            {
              status: 'completed',
              outputJson: {
                findings: [],
                followUps: [{ id: 'src/merged.ts:10', status: 'changed' }],
                verdicts: [{ findingId: 'src/rebutted.ts:20', accepted: true }],
                blocking: false,
                artifactId: 'art-2',
                summary: 'Follow-up 1'
              }
            },
            t2
          )
        )

        // Round 3: src/merged.ts:10 -> fixed
        const run3 = `${id}-run-3`
        yield* seedReviewRun(ctx, { runId: run3, changeRequestId: crId, now: t3 })
        yield* seedSeatAttempt(ctx, {
          id: `${id}-att-r3-cr`,
          runId: run3,
          seat: 'code-review',
          attempt: 1,
          status: 'completed',
          sequence: 1,
          completedAt: t3
        })
        yield* db.transaction(tx =>
          endRunIn(
            tx,
            run3,
            {
              status: 'completed',
              outputJson: {
                findings: [],
                followUps: [{ id: 'src/merged.ts:10', status: 'fixed' }],
                verdicts: [],
                blocking: false,
                artifactId: 'art-3',
                summary: 'Follow-up 2'
              }
            },
            t3
          )
        )

        // AC 2 assertions: still one record per finding, original reviewRunId & raisedBy preserved, fateHistory complete
        const afterFollowUps = yield* listReviewFindings(db, {
          workspaceId: ctx.workspaceId,
          changeRequestId: crId,
          reader: undefined
        })

        expect(afterFollowUps.items).toHaveLength(4)

        const mergedFinal = afterFollowUps.items.find(item => item.findingId === 'src/merged.ts:10')
        expect(mergedFinal).toMatchObject({
          reviewRunId: run1,
          raisedBy: [crAttempt3Delivered, qAttempt1Delivered],
          fate: 'fixed',
          fateHistory: [
            { fate: 'open', at: t1.toISOString(), source: run1 },
            { fate: 'changed', at: t2.toISOString(), source: run2 },
            { fate: 'fixed', at: t3.toISOString(), source: run3 }
          ]
        })

        const rebuttedFinal = afterFollowUps.items.find(item => item.findingId === 'src/rebutted.ts:20')
        expect(rebuttedFinal).toMatchObject({
          reviewRunId: run1,
          raisedBy: [crAttempt3Delivered],
          fate: 'dismissed',
          fateHistory: [
            { fate: 'open', at: t1.toISOString(), source: run1 },
            { fate: 'dismissed', at: t2.toISOString(), source: run2 }
          ]
        })
      }).pipe(Effect.provide(testLayer))
  )

  it.live(
    'settles open/changed/still_there findings on merge and close without changing fixed, dismissed, or out_of_scope',
    () =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const ctx = yield* seedWorkspaceAndRepo('ac3')
        const crMerged = yield* seedChangeRequest(ctx, `${id}-cr-merged`, 'open')
        const crClosed = yield* seedChangeRequest(ctx, `${id}-cr-closed`, 'open')
        const t1 = toDate(Date.parse('2026-12-30T11:00:00.000Z'))
        const t2 = toDate(Date.parse('2026-12-30T11:05:00.000Z'))

        const seedFiveStates = (crId: string, prefix: string) =>
          Effect.gen(function* () {
            const run1 = `${prefix}-r1`
            const run2 = `${prefix}-r2`
            yield* seedReviewRun(ctx, { runId: run1, changeRequestId: crId, now: t1 })
            yield* seedSeatAttempt(ctx, {
              id: `${prefix}-a1`,
              runId: run1,
              seat: 'code-review',
              attempt: 1,
              status: 'completed',
              sequence: 1,
              completedAt: t1
            })
            yield* db.transaction(tx =>
              endRunIn(
                tx,
                run1,
                {
                  status: 'completed',
                  outputJson: {
                    findings: ['f:open', 'f:changed', 'f:still', 'f:fixed', 'f:dismissed'].map(fid => ({
                      id: fid,
                      severity: 'major',
                      file: fid,
                      line: 1,
                      detail: fid,
                      seats: ['code-review']
                    })),
                    outOfScopeFindings: [
                      {
                        id: 'f:oos',
                        severity: 'minor',
                        file: 'f:oos',
                        line: 1,
                        detail: 'oos',
                        seats: ['code-review'],
                        item: 'Later'
                      }
                    ],
                    followUps: [],
                    verdicts: [],
                    blocking: true,
                    artifactId: 'art',
                    summary: 'Initial'
                  }
                },
                t1
              )
            )
            yield* seedReviewRun(ctx, {
              runId: run2,
              changeRequestId: crId,
              rebuttals: [{ findingId: 'f:dismissed', reason: 'Nope' }],
              now: t2
            })
            yield* seedSeatAttempt(ctx, {
              id: `${prefix}-a2`,
              runId: run2,
              seat: 'code-review',
              attempt: 1,
              status: 'completed',
              sequence: 1,
              completedAt: t2
            })
            yield* db.transaction(tx =>
              endRunIn(
                tx,
                run2,
                {
                  status: 'completed',
                  outputJson: {
                    findings: [],
                    followUps: [
                      { id: 'f:changed', status: 'changed' },
                      { id: 'f:still', status: 'still_there' },
                      { id: 'f:fixed', status: 'fixed' }
                    ],
                    verdicts: [{ findingId: 'f:dismissed', accepted: true }],
                    blocking: false,
                    artifactId: 'art-2',
                    summary: 'Follow-up'
                  }
                },
                t2
              )
            )
          })

        yield* seedFiveStates(crMerged, `${id}-m`)
        yield* seedFiveStates(crClosed, `${id}-c`)

        // Merge crMerged
        yield* db.transaction(tx =>
          observedChangeRequest({
            tx,
            before: { status: 'open', providerMetadataJson: {} },
            after: {
              id: crMerged,
              workspaceId: ctx.workspaceId,
              repoBindingId: ctx.repoId,
              targetBranch: 'main',
              status: 'merged',
              providerMetadataJson: {},
              createdByActorId: 'user-1'
            },
            taskIds: [],
            observationId: 'obs-merge'
          })
        )

        // Close crClosed unmerged
        yield* db.transaction(tx =>
          observedChangeRequest({
            tx,
            before: { status: 'open', providerMetadataJson: {} },
            after: {
              id: crClosed,
              workspaceId: ctx.workspaceId,
              repoBindingId: ctx.repoId,
              targetBranch: 'main',
              status: 'closed',
              providerMetadataJson: {},
              createdByActorId: 'user-1'
            },
            taskIds: [],
            observationId: 'obs-close'
          })
        )

        const mergedRows = yield* db.select().from(reviewFindings).where(eq(reviewFindings.reviewLineage, crMerged))
        const fateOf = (rows: typeof mergedRows, fid: string) => rows.find(row => row.findingId === fid)?.fate

        expect(fateOf(mergedRows, 'f:open')).toBe('merged_unfixed')
        expect(fateOf(mergedRows, 'f:changed')).toBe('merged_unfixed')
        expect(fateOf(mergedRows, 'f:still')).toBe('merged_unfixed')
        expect(fateOf(mergedRows, 'f:fixed')).toBe('fixed')
        expect(fateOf(mergedRows, 'f:dismissed')).toBe('dismissed')
        expect(fateOf(mergedRows, 'f:oos')).toBe('out_of_scope')
        expect(mergedRows.find(row => row.findingId === 'f:open')?.fateHistoryJson.at(-1)?.source).toBe('obs-merge')

        const closedRows = yield* db.select().from(reviewFindings).where(eq(reviewFindings.reviewLineage, crClosed))

        expect(fateOf(closedRows, 'f:open')).toBe('abandoned')
        expect(fateOf(closedRows, 'f:changed')).toBe('abandoned')
        expect(fateOf(closedRows, 'f:still')).toBe('abandoned')
        expect(fateOf(closedRows, 'f:fixed')).toBe('fixed')
        expect(fateOf(closedRows, 'f:dismissed')).toBe('dismissed')
        expect(fateOf(closedRows, 'f:oos')).toBe('out_of_scope')
        expect(closedRows.find(row => row.findingId === 'f:open')?.fateHistoryJson.at(-1)?.source).toBe('obs-close')

        // AC 4: same finding id on two ChangeRequests gives two records
        const sameIdRows = yield* db.select().from(reviewFindings).where(eq(reviewFindings.findingId, 'f:open'))

        expect(sameIdRows.map(row => row.reviewLineage).toSorted()).toEqual([crClosed, crMerged].toSorted())
      }).pipe(Effect.provide(testLayer))
  )

  it.live('uses the root continuation Run id as lineage when there is no ChangeRequest', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const ctx = yield* seedWorkspaceAndRepo('cont')
      const runA = `${id}-cont-a`
      const runB = `${id}-cont-b`
      const t1 = toDate(Date.parse('2026-12-30T12:00:00.000Z'))
      const t2 = toDate(Date.parse('2026-12-30T12:05:00.000Z'))

      yield* seedReviewRun(ctx, { runId: runA, now: t1 })
      yield* seedSeatAttempt(ctx, {
        id: `${id}-cont-att-a`,
        runId: runA,
        seat: 'code-review',
        attempt: 1,
        status: 'completed',
        sequence: 1,
        completedAt: t1
      })
      yield* db.transaction(tx =>
        endRunIn(
          tx,
          runA,
          {
            status: 'completed',
            outputJson: {
              findings: [
                { id: 'src/x.ts:1', severity: 'major', file: 'src/x.ts', line: 1, detail: 'x', seats: ['code-review'] }
              ],
              followUps: [],
              verdicts: [],
              blocking: true,
              artifactId: 'art',
              summary: 'Round A'
            }
          },
          t1
        )
      )

      yield* seedReviewRun(ctx, { runId: runB, continuesRunId: runA, now: t2 })
      yield* db.transaction(tx =>
        endRunIn(
          tx,
          runB,
          {
            status: 'completed',
            outputJson: {
              findings: [],
              followUps: [{ id: 'src/x.ts:1', status: 'fixed' }],
              verdicts: [],
              blocking: false,
              artifactId: 'art-b',
              summary: 'Round B'
            }
          },
          t2
        )
      )

      const rows = yield* db.select().from(reviewFindings).where(eq(reviewFindings.reviewLineage, runA))

      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        reviewLineage: runA,
        reviewRunId: runA,
        changeRequestId: null,
        fate: 'fixed',
        raisedBy: [`${id}-cont-att-a`]
      })
    }).pipe(Effect.provide(testLayer))
  )

  it.live('does not dismiss findings when verdicts have omitted or mismatched rebuttals', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const ctx = yield* seedWorkspaceAndRepo('rebut')
      const crId = yield* seedChangeRequest(ctx, `${id}-cr-rebut`)
      const t1 = toDate(Date.parse('2026-12-30T13:00:00.000Z'))
      const t2 = toDate(Date.parse('2026-12-30T13:05:00.000Z'))
      const t3 = toDate(Date.parse('2026-12-30T13:10:00.000Z'))

      const run1 = `${id}-rebut-r1`
      const run2 = `${id}-rebut-r2`
      const run3 = `${id}-rebut-r3`

      yield* seedReviewRun(ctx, { runId: run1, changeRequestId: crId, now: t1 })
      yield* seedSeatAttempt(ctx, {
        id: `${id}-rebut-a1`,
        runId: run1,
        seat: 'code-review',
        attempt: 1,
        status: 'completed',
        sequence: 1,
        completedAt: t1
      })
      yield* db.transaction(tx =>
        endRunIn(
          tx,
          run1,
          {
            status: 'completed',
            outputJson: {
              findings: [
                { id: 'f:unrebutted', severity: 'major', file: 'a.ts', line: 1, detail: 'a', seats: ['code-review'] }
              ],
              followUps: [],
              verdicts: [],
              blocking: true,
              artifactId: 'art',
              summary: 'Initial'
            }
          },
          t1
        )
      )

      // Omitted rebuttals
      yield* seedReviewRun(ctx, { runId: run2, changeRequestId: crId, now: t2 })
      yield* db.transaction(tx =>
        endRunIn(
          tx,
          run2,
          {
            status: 'completed',
            outputJson: {
              findings: [],
              followUps: [],
              verdicts: [{ findingId: 'f:unrebutted', accepted: true }],
              blocking: false,
              artifactId: 'art-2',
              summary: 'Verdict without rebuttals'
            }
          },
          t2
        )
      )

      // Mismatched rebuttals
      yield* seedReviewRun(ctx, {
        runId: run3,
        changeRequestId: crId,
        rebuttals: [{ findingId: 'f:other', reason: 'Wrong finding' }],
        now: t3
      })
      yield* db.transaction(tx =>
        endRunIn(
          tx,
          run3,
          {
            status: 'completed',
            outputJson: {
              findings: [],
              followUps: [],
              verdicts: [{ findingId: 'f:unrebutted', accepted: true }],
              blocking: false,
              artifactId: 'art-3',
              summary: 'Verdict with mismatched rebuttal'
            }
          },
          t3
        )
      )

      const rows = yield* db.select().from(reviewFindings).where(eq(reviewFindings.reviewLineage, crId))

      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        findingId: 'f:unrebutted',
        fate: 'open',
        fateHistoryJson: [{ fate: 'open', at: t1.toISOString(), source: run1 }]
      })
    }).pipe(Effect.provide(testLayer))
  )

  it.live('settleChangeRequestFindingsIn is idempotent on repeated merge or close', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const ctx = yield* seedWorkspaceAndRepo('idem')
      const crMerged = yield* seedChangeRequest(ctx, `${id}-cr-idem-m`, 'open')
      const crClosed = yield* seedChangeRequest(ctx, `${id}-cr-idem-c`, 'open')
      const t1 = toDate(Date.parse('2026-12-30T14:00:00.000Z'))
      const t2 = toDate(Date.parse('2026-12-30T14:05:00.000Z'))
      const t3 = toDate(Date.parse('2026-12-30T14:10:00.000Z'))

      for (const [crId, runId] of [
        [crMerged, `${id}-idem-rm`],
        [crClosed, `${id}-idem-rc`]
      ] as const) {
        yield* seedReviewRun(ctx, { runId, changeRequestId: crId, now: t1 })
        yield* db.transaction(tx =>
          endRunIn(
            tx,
            runId,
            {
              status: 'completed',
              outputJson: {
                findings: [
                  { id: 'f:1', severity: 'major', file: 'a.ts', line: 1, detail: 'a', seats: ['code-review'] }
                ],
                followUps: [],
                verdicts: [],
                blocking: true,
                artifactId: 'art',
                summary: 'Initial'
              }
            },
            t1
          )
        )
      }

      yield* db.transaction(tx =>
        settleChangeRequestFindingsIn(tx, { changeRequestId: crMerged, outcome: 'merged', source: 'obs-1', now: t2 })
      )
      yield* db.transaction(tx =>
        settleChangeRequestFindingsIn(tx, { changeRequestId: crMerged, outcome: 'merged', source: 'obs-2', now: t3 })
      )
      yield* db.transaction(tx =>
        settleChangeRequestFindingsIn(tx, { changeRequestId: crClosed, outcome: 'closed', source: 'obs-c1', now: t2 })
      )
      yield* db.transaction(tx =>
        settleChangeRequestFindingsIn(tx, { changeRequestId: crClosed, outcome: 'closed', source: 'obs-c2', now: t3 })
      )

      const [merged] = yield* db.select().from(reviewFindings).where(eq(reviewFindings.reviewLineage, crMerged))
      const [closed] = yield* db.select().from(reviewFindings).where(eq(reviewFindings.reviewLineage, crClosed))

      expect(merged?.fate).toBe('merged_unfixed')
      expect(merged?.fateHistoryJson).toEqual([
        { fate: 'open', at: t1.toISOString(), source: `${id}-idem-rm` },
        { fate: 'merged_unfixed', at: t2.toISOString(), source: 'obs-1' }
      ])
      expect(closed?.fate).toBe('abandoned')
      expect(closed?.fateHistoryJson).toEqual([
        { fate: 'open', at: t1.toISOString(), source: `${id}-idem-rc` },
        { fate: 'abandoned', at: t2.toISOString(), source: 'obs-c1' }
      ])
    }).pipe(Effect.provide(testLayer))
  )

  it.live('resolves seated[<seat>]#N/review, launchJson.role fallback, and breaks attempt ties by round', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const ctx = yield* seedWorkspaceAndRepo('seat')
      const crId = yield* seedChangeRequest(ctx, `${id}-cr-seat`)
      const t1 = toDate(Date.parse('2026-12-30T15:00:00.000Z'))
      const run1 = `${id}-seat-r1`

      yield* seedReviewRun(ctx, { runId: run1, changeRequestId: crId, now: t1 })

      // seated[<seat>]#N/review with same attempt/completedAt: round 2 must beat round 1 even with lower id.
      const round1Attempt = `${id}-z-round1`
      const round2Attempt = `${id}-a-round2`
      const roleFallbackAttempt = `${id}-role-fallback`

      yield* seedSeatAttempt(ctx, {
        id: round1Attempt,
        runId: run1,
        seat: 'security',
        stepKey: 'seated[security]/review',
        attempt: 1,
        status: 'completed',
        deferredName: 'agent_work/seated[security]/review',
        sequence: 1,
        completedAt: t1
      })
      yield* seedSeatAttempt(ctx, {
        id: round2Attempt,
        runId: run1,
        seat: 'security',
        stepKey: 'seated[security]#2/review',
        attempt: 1,
        status: 'completed',
        deferredName: 'agent_work#2/seated[security]#2/review',
        sequence: 2,
        completedAt: t1
      })
      yield* seedSeatAttempt(ctx, {
        id: roleFallbackAttempt,
        runId: run1,
        seat: 'architecture',
        stepKey: 'custom-step-key',
        attempt: 1,
        status: 'completed',
        sequence: 3,
        completedAt: t1
      })

      yield* db.transaction(tx =>
        endRunIn(
          tx,
          run1,
          {
            status: 'completed',
            outputJson: {
              findings: [
                {
                  id: 'f:seat-round',
                  severity: 'major',
                  file: 's.ts',
                  line: 1,
                  detail: 'round',
                  seats: ['security', 'architecture']
                }
              ],
              followUps: [],
              verdicts: [],
              blocking: true,
              artifactId: 'art',
              summary: 'Seat fallback'
            }
          },
          t1
        )
      )

      const rows = yield* db.select().from(reviewFindings).where(eq(reviewFindings.reviewLineage, crId))

      expect(rows).toHaveLength(1)
      expect(rows[0]?.raisedBy).toEqual([round2Attempt, roleFallbackAttempt])
    }).pipe(Effect.provide(testLayer))
  )

  it.live('paginates with limit/nextCursor and rejects malformed cursors with invalid_cursor', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const ctx = yield* seedWorkspaceAndRepo('page')
      const crId = yield* seedChangeRequest(ctx, `${id}-cr-page`)
      const t1 = toDate(Date.parse('2026-12-30T16:00:00.000Z'))
      const run1 = `${id}-page-r1`

      yield* seedReviewRun(ctx, { runId: run1, changeRequestId: crId, now: t1 })
      yield* db.transaction(tx =>
        endRunIn(
          tx,
          run1,
          {
            status: 'completed',
            outputJson: {
              findings: ['f:1', 'f:2', 'f:3'].map(fid => ({
                id: fid,
                severity: 'minor',
                file: `${fid}.ts`,
                line: 1,
                detail: fid,
                seats: ['code-review']
              })),
              followUps: [],
              verdicts: [],
              blocking: false,
              artifactId: 'art',
              summary: 'Three'
            }
          },
          t1
        )
      )

      const page1 = yield* listReviewFindings(db, {
        workspaceId: ctx.workspaceId,
        changeRequestId: crId,
        limit: 2,
        reader: undefined
      })

      expect(page1.items.map(item => item.findingId)).toEqual(['f:1', 'f:2'])
      expect(page1.nextCursor).toBeDefined()

      const page2 = yield* listReviewFindings(db, {
        workspaceId: ctx.workspaceId,
        changeRequestId: crId,
        limit: 2,
        ...(page1.nextCursor === undefined ? undefined : { cursor: page1.nextCursor }),
        reader: undefined
      })

      expect(page2.items.map(item => item.findingId)).toEqual(['f:3'])
      expect(page2.nextCursor).toBeUndefined()

      const badCursor = yield* listReviewFindings(db, {
        workspaceId: ctx.workspaceId,
        changeRequestId: crId,
        cursor: 'not-a-valid-cursor',
        reader: undefined
      }).pipe(Effect.flip)

      expect(badCursor).toBeInstanceOf(ApplicationError)
      expect(badCursor instanceof ApplicationError ? badCursor.code : undefined).toBe('invalid_cursor')
    }).pipe(Effect.provide(testLayer))
  )
})
