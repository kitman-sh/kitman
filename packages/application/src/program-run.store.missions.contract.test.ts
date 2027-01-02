import { describe, expect, it } from '@effect/vitest'
import type { JsonObject } from '@kitman/core/runtime-type'
import {
  createId,
  type DecisionDeclaration,
  journalSuccess,
  questionSettledEvent,
  runFailedEvent,
  runQuestionAskedEvent,
  nextEventsWait,
  mintStepCredential
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { moveTargetDateOption } from '@kitman/core/target-date-answer'
import { currentDate, toDate, wallClockMillis } from '@kitman/core/time'
import {
  decisionPushOutbox,
  deploys,
  missionDeliveryGrants,
  missions,
  members,
  notifications,
  pmRuns,
  pushOutbox,
  pushSubscriptions,
  teamMembers,
  teams,
  questions,
  releaseCommits,
  releases,
  runEvents,
  runJournalActivities,
  repoBindings,
  runs,
  tasks,
  teamDeliverySettings,
  users,
  visionMembers,
  visions
} from '@kitman/db'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { readableRun } from '@kitman/db/team-reader'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Schedule from 'effect/Schedule'
import { KitmanDb } from './db'
import { UserId } from '@kitman/tasks/domain'
import { InboxQueries } from '@kitman/tasks/application'
import { actionsOfJournal, testLoop, type RecordedEvent } from '@kitman-sh/sdk/loop'
import { type ProgramLease } from './program-run.store'
import { notify } from './notifications'
import { questionFromRow } from './run.service'
import { pushDevices } from './push'
import { deployedLoop } from './deployed-loop.test-support'
import { TargetDateMove, type TargetDateChange } from './program-run/target-date'
import type { Transaction } from './program-journal'
import { offerResume } from './program-journal'
import { pmTurnLimitMillis } from './program-run/pm-turn'
import { RunService, type StepQuestion } from './run.service'
import {
  contract,
  createProgramRunHarness,
  createEventsHelpers,
  createMissionEventsHelpers,
  withStore,
  withOperations,
  withDb
} from './program-run.store.test-support'
import pmMission from '../../../kits/software-engineering/src/pm-mission'

contract('ProgramRunStore journal against Postgres', () => {
  const h = createProgramRunHarness('missions')

  const { id, workspaceId, teamId, runtime, run, failure, leaseOf, claimRun, launchStep, claimStepOf, noticesOf } = h

  const steer = (runId: string, text: string, idempotencyKey: string = createId()) =>
    withOperations(operations =>
      operations.steer({ runId, text, sender: { actorType: 'human', actorId: 'user-1' }, idempotencyKey })
    )

  const steersOf = (runId: string) =>
    withOperations(operations => operations.show(runId)).pipe(
      Effect.map(shown => shown.steers.map(({ text, delivery, step }) => ({ text, delivery, step })))
    )

  const forgetDevices = run(withDb(db => db.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, 'user-1'))))

  const eventHelpers = createEventsHelpers(h)

  const { readAfter, seededTask } = eventHelpers

  const missionEvents = createMissionEventsHelpers(h, eventHelpers)

  const { visionId, missionId, otherMissionId, seedSubjects, admitWith, failAtImplement, readerAt, earlierPm } =
    missionEvents

  describe('reading recorded Events after a cursor', () => {
    describe('Run Events of Runs in a Mission or Vision', () => {
      describe('a failed Release', () => {
        let started = Date.parse('2026-12-10T08:00:00.000Z')

        /** A Release Run started an hour after the one seeded before it, ended 30 minutes later unless it runs. */
        const releaseRun = (
          fields: Partial<typeof runs.$inferInsert> & {
            readonly publishes?: string
            /** The Team of the Release it publishes, when not the Run's. */
            readonly publishesIn?: string
          } = {}
        ) =>
          withDb(db =>
            Effect.gen(function* () {
              const { publishes, publishesIn, ...row } = fields
              const runId = `${id}-standing-release-${createId()}`
              const createdAt = toDate((started += 3_600_000))
              const endedAt = toDate(started + 1_800_000)

              yield* db.insert(runs).values({
                id: runId,
                workspaceId,
                teamId,
                loopId: 'release',
                role: 'release',
                resourceVersion: 1,
                claimable: false,
                status: 'completed',
                repoBindingId: `${id}-repo`,
                triggerJson: {
                  event: 'manual',
                  eventId: `${runId}-start`,
                  occurredAt: createdAt.toISOString(),
                  metadata: {}
                },
                stateJson: { stepStates: [], resultMetadata: {} },
                inputJson: {},
                outputJson: { status: 'gate_failed' },
                createdAt,
                updatedAt: endedAt,
                completedAt: row.status === 'running' ? null : endedAt,
                ...row
              })

              if (publishes !== undefined)
                yield* db.insert(releases).values({
                  id: `${runId}-published`,
                  workspaceId,
                  teamId: publishesIn ?? teamId,
                  repoBindingId: `${id}-repo`,
                  tag: publishes,
                  version: publishes,
                  prerelease: false,
                  revision: 'f'.repeat(40),
                  previousTag: '0.9.0',
                  runId,
                  source: 'run',
                  state: 'read',
                  publishedAt: endedAt
                })

              return { id: runId, failedAt: endedAt.toISOString() }
            })
          )

        const milestone = (milestoneId: string) => ({ releaseScope: { kind: 'milestone', missionId, milestoneId } })

        const pmLease = Effect.gen(function* () {
          yield* seedSubjects

          return leaseOf(yield* claimRun((yield* earlierPm).child.id))
        })

        const standing = (lease: ProgramLease, release: { readonly id: string; readonly failedAt: string }) =>
          withStore(store => store.failureStanding(lease, { runId: release.id, failedAt: release.failedAt, missionId }))

        /** A Deploy Run `release` started, with the Deploy it recorded, as the Release ended. */
        const deployOf = (
          release: { readonly id: string; readonly failedAt: string },
          of: {
            readonly tag: string
            readonly target: string
            readonly status: 'deployed' | 'failed' | 'rolled_back'
            readonly revision?: string
          }
        ) =>
          Effect.gen(function* () {
            const settledAt = toDate(Date.parse(release.failedAt))
            const { tag, target, status, revision = 'f'.repeat(40) } = of

            const deploy = yield* releaseRun({
              parentRunId: release.id,
              loopId: 'deploy',
              role: null,
              inputJson: { tag, target },
              outputJson: { status },
              createdAt: settledAt,
              updatedAt: settledAt,
              completedAt: settledAt
            })

            const deployId = `${deploy.id}-recorded`

            yield* withDb(db =>
              db.insert(deploys).values({
                id: deployId,
                workspaceId,
                teamId,
                repoBindingId: `${id}-repo`,
                target,
                tag,
                revision,
                status,
                source: 'run',
                runId: deploy.id,
                sourceKey: `run:${deploy.id}:deploy`,
                deployedAt: settledAt
              })
            )

            return { deploy, deployId }
          })

        it.live('is superseded only by a later Release of its scope that runs, released or published', () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const inputJson = milestone(`${id}-first`)
            const failed = yield* run(releaseRun({ inputJson }))

            yield* run(releaseRun({ inputJson: milestone(`${id}-second`), outputJson: { status: 'deployed' } }))
            yield* run(
              releaseRun({ inputJson: { ...inputJson, candidate: false }, outputJson: { status: 'deployed' } })
            )
            yield* run(releaseRun({ inputJson, repoBindingId: null, outputJson: { status: 'deployed' } }))
            yield* run(releaseRun({ inputJson }))
            yield* run(releaseRun({ inputJson, outputJson: { status: 'nothing_to_release' } }))

            expect(yield* run(standing(lease, failed))).toEqual({ needed: true })

            const publishing = yield* run(
              releaseRun({ inputJson, status: 'failed', outputJson: null, publishes: `${id}-1.1.0` })
            )

            expect(yield* run(standing(lease, failed))).toEqual({
              needed: false,
              why: 'superseded',
              byRunId: publishing.id
            })

            const released = yield* run(releaseRun({ inputJson, outputJson: { status: 'deployed' } }))

            expect(yield* run(standing(lease, failed))).toMatchObject({ byRunId: released.id })

            const running = yield* run(releaseRun({ inputJson, status: 'running', outputJson: null }))

            expect(yield* run(standing(lease, publishing))).toMatchObject({ byRunId: running.id })
          })
        )

        it.live('asks nothing about a failed Deploy once another Milestone deployed to the same target', () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const target = 'production'

            /** A Release of its own Milestone that published `tag`, with the Deploy it started and its `release.finished`. */
            const deployedAs = (sequence: number, tag: string, status: 'deployed' | 'failed') =>
              Effect.gen(function* () {
                const revision = 'f'.repeat(40)
                const outcome = status === 'deployed' ? 'deployed' : 'deploy_failed'

                const release = yield* releaseRun({
                  inputJson: { ...milestone(`${id}-${tag}`), deployTarget: target },
                  outputJson: { status: outcome, tag, revision },
                  publishes: tag
                })

                const { deploy, deployId } = yield* deployOf(release, { tag, target, status, revision })

                const finished: RecordedEvent = {
                  sequence,
                  id: `${release.id}-finished`,
                  type: 'release.finished',
                  occurredAt: release.failedAt,
                  correlation: { missionId, runId: release.id },
                  data: {
                    missionId,
                    runId: release.id,
                    outcome: 'published',
                    status: outcome,
                    tag,
                    ...(status === 'failed' ? { failure: outcome } : undefined),
                    deploys: [
                      { runId: deploy.id, deployIds: [deployId], status: status === 'failed' ? 'failed' : 'succeeded' }
                    ]
                  }
                }

                return { ...release, finished }
              })

            const failed = yield* run(deployedAs(1, `${id}-5.0.0`, 'failed'))
            const later = yield* run(deployedAs(2, `${id}-5.1.0`, 'deployed'))

            const ran = yield* testLoop(pmMission, {
              input: { missionId },
              recordedEvents: [
                failed.finished,
                later.finished,
                {
                  sequence: 3,
                  id: `${missionId}-completed`,
                  type: 'mission.completed',
                  occurredAt: later.failedAt,
                  correlation: { missionId },
                  data: { missionId }
                }
              ],
              hostSteps: { 'release_standing:1': yield* run(standing(lease, failed)) }
            })

            expect(Exit.isSuccess(ran.result)).toBe(true)
            expect(ran.openedQuestions).toEqual([])
            expect(actionsOfJournal(ran.journal.activities).map(({ entry }) => entry)).toContainEqual(
              expect.objectContaining({ kind: 'not_needed', subject: { type: 'release', id: failed.id } })
            )
          })
        )

        it.live('stays needed until each target it has left runs a later Release', () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const target = `steps-${createId()}`

            const deployed = (tag: string, to: string, status: 'deployed' | 'failed' | 'rolled_back') =>
              Effect.gen(function* () {
                const release = yield* releaseRun({
                  inputJson: { ...milestone(createId()), deployTarget: to },
                  outputJson: { status: status === 'failed' ? 'deploy_failed' : 'published' },
                  publishes: tag
                })

                yield* deployOf(release, { tag, target: to, status })

                return release
              })

            const older = `${id}-6.0.0`

            yield* run(deployed(older, target, 'deployed'))

            const failed = yield* run(deployed(`${id}-6.1.0`, target, 'failed'))

            yield* run(deployed(`${id}-6.2.0`, `other-${target}`, 'deployed'))
            expect(yield* run(standing(lease, failed))).toEqual({ needed: true })

            const later = yield* run(deployed(`${id}-6.3.0`, target, 'deployed'))

            expect(yield* run(standing(lease, failed))).toEqual({
              needed: false,
              why: 'superseded',
              byRunId: later.id,
              deployedBy: { runId: later.id, tag: `${id}-6.3.0`, target }
            })

            const rollback = yield* run(releaseRun({ inputJson: milestone(createId()) }))

            yield* run(deployOf(rollback, { tag: older, target, status: 'rolled_back' }))
            expect(yield* run(standing(lease, failed))).toEqual({ needed: true })
          })
        )

        it.live('that published no tag is superseded by a Release started after it that its target runs', () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const target = `untagged-${createId()}`
            const inputJson = { ...milestone(createId()), deployTarget: target }

            const publishing = (tag: string, publishesIn?: string) =>
              Effect.gen(function* () {
                const release = yield* releaseRun({
                  inputJson: { ...milestone(createId()), deployTarget: target },
                  outputJson: { status: 'published' },
                  publishes: tag,
                  ...(publishesIn === undefined ? undefined : { publishesIn })
                })

                yield* deployOf(release, { tag, target, status: 'deployed' })

                return release
              })

            yield* run(publishing(`${id}-7.0.0`))

            const failed = yield* run(releaseRun({ inputJson }))

            const undeploying = yield* run(
              releaseRun({ inputJson: { ...inputJson, ...milestone(createId()), deploy: false } })
            )

            expect(yield* run(standing(lease, failed))).toEqual({ needed: true })

            const hiddenTeam = `${id}-overtaking-hidden-${createId()}`

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* seedTeam(db, { workspaceId, teamId: hiddenTeam, key: 'OHT' })
                  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, hiddenTeam))
                })
              )
            )
            yield* run(publishing(`${id}-7.1.0`, hiddenTeam))
            expect(yield* run(standing(lease, failed))).toEqual({ needed: true })

            const later = yield* run(publishing(`${id}-7.2.0`))

            expect(yield* run(standing(lease, failed))).toEqual({
              needed: false,
              why: 'superseded',
              byRunId: later.id
            })
            expect(yield* run(standing(lease, undeploying))).toEqual({ needed: true })
          })
        )

        it.live('is never overtaken by one repository when it is a Release Set with a repository recorded', () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const target = `set-${createId()}`

            const set = yield* run(
              releaseRun({
                loopId: 'release-set',
                role: null,
                inputJson: {
                  repositories: [{ repoBindingId: `${id}-repo` }, { repoBindingId: `${id}-other-repo` }],
                  deployTarget: target
                },
                outputJson: { status: 'partly_released' }
              })
            )

            const later = yield* run(
              releaseRun({
                inputJson: { ...milestone(createId()), deployTarget: target },
                outputJson: { status: 'deployed' },
                publishes: `${id}-set-1.0.0`
              })
            )

            yield* run(deployOf(later, { tag: `${id}-set-1.0.0`, target, status: 'deployed' }))
            expect(yield* run(standing(lease, set))).toEqual({ needed: true })
          })
        )

        it.live('tells Releases with no scope apart by the branch they release', () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const inputJson = { branch: `feature/${id}` }
            const failed = yield* run(releaseRun({ inputJson }))

            yield* run(releaseRun({ inputJson: { branch: 'other' }, outputJson: { status: 'deployed' } }))
            yield* run(releaseRun({ outputJson: { status: 'deployed' } }))
            expect(yield* run(standing(lease, failed))).toEqual({ needed: true })

            const later = yield* run(releaseRun({ inputJson, outputJson: { status: 'deployed' } }))

            expect(yield* run(standing(lease, failed))).toMatchObject({ why: 'superseded', byRunId: later.id })
          })
        )

        it.live('with no scope is superseded by a Release continuing the tag it published or continued', () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const tag = `${id}-3.0.0`

            const failed = yield* run(
              releaseRun({
                inputJson: { branch: `feature/${createId()}`, land: 'master', prefix: 'web-v' },
                publishes: tag
              })
            )

            const continuing = { branch: 'master', continues: { runId: failed.id, tag, revision: 'f'.repeat(40) } }
            const retried = yield* run(releaseRun({ inputJson: continuing }))

            expect(yield* run(standing(lease, failed))).toEqual({ needed: true })

            const again = yield* run(
              releaseRun({ inputJson: { ...continuing, branch: 'main' }, status: 'running', outputJson: null })
            )

            const superseded = { needed: false, why: 'superseded', byRunId: again.id }

            expect(yield* run(standing(lease, failed))).toEqual(superseded)
            expect(yield* run(standing(lease, retried))).toEqual(superseded)
          })
        )

        it.live('tells Release Sets with no scope apart by the repositories they release', () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const own = createId()

            const releaseSet = (repositories: readonly string[], status = 'released') =>
              releaseRun({
                loopId: 'release-set',
                role: null,
                repoBindingId: null,
                inputJson: { repositories: repositories.map(name => ({ repoBindingId: `${own}-${name}` })) },
                outputJson: { status }
              })

            const failed = yield* run(releaseSet(['web', 'api'], 'gate_failed'))

            yield* run(releaseSet(['docs']))
            yield* run(releaseSet(['web']))

            expect(yield* run(standing(lease, failed))).toEqual({ needed: true })

            const later = yield* run(releaseSet(['api', 'web']))

            expect(yield* run(standing(lease, failed))).toMatchObject({ why: 'superseded', byRunId: later.id })
          })
        )

        it.live("says a private Team's Release is hidden, and shows nothing of it, to a PM outside that Team", () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const hiddenTeam = `${id}-release-hidden-${createId()}`

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* seedTeam(db, { workspaceId, teamId: hiddenTeam, key: 'RHT' })
                  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, hiddenTeam))
                })
              )
            )

            const inputJson = { branch: `hidden/${createId()}` }
            const failed = yield* run(releaseRun({ inputJson }))
            const tag = `${id}-4.0.0`
            const hidden = yield* run(releaseRun({ teamId: hiddenTeam, publishes: tag, publishesIn: hiddenTeam }))

            const naming = yield* run(
              releaseRun({ inputJson: { continues: { runId: hidden.id, tag: 'guessed', revision: 'f'.repeat(40) } } })
            )

            const publishing = yield* run(
              releaseRun({
                inputJson,
                teamId: null,
                status: 'failed',
                outputJson: null,
                publishes: `${id}-4.0.1`,
                publishesIn: hiddenTeam
              })
            )

            for (const { id: runId } of [naming, publishing]) {
              const read = yield* run(withStore(store => store.runResult(lease, { runId })))

              expect(read.published).toBeUndefined()
              expect(read.publishedHidden).toBe(true)
            }

            expect(yield* run(standing(lease, failed))).toEqual({ needed: true })

            yield* run(
              withDb(db => db.insert(teamMembers).values({ id: createId(), teamId: hiddenTeam, userId: 'user-1' }))
            )

            expect((yield* run(withStore(store => store.runResult(lease, { runId: naming.id })))).published?.tag).toBe(
              tag
            )
            expect(yield* run(standing(lease, failed))).toMatchObject({ byRunId: publishing.id })
          })
        )

        it.live("is no Task's latest failed Run to missionCatchUp, which still reads the Build before it", () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const built = yield* run(seededTask(`${id}-team`, 'GRT', 86690))
            const shipped = yield* run(seededTask(`${id}-team`, 'GRT', 86691))

            yield* run(
              withDb(db =>
                db
                  .update(tasks)
                  .set({ missionId })
                  .where(inArray(tasks.id, [built, shipped]))
              )
            )

            const failed = { status: 'failed', outputJson: null } as const
            const build = yield* run(releaseRun({ ...failed, taskId: built, loopId: 'build', role: null }))

            const releasing = [
              yield* run(releaseRun({ ...failed, taskId: built })),
              yield* run(releaseRun({ ...failed, taskId: shipped, loopId: 'release', role: null })),
              yield* run(releaseRun({ ...failed, taskId: shipped, loopId: 'release-set', role: null })),
              yield* run(releaseRun({ ...failed, taskId: shipped, loopId: 'own-release', role: 'release' }))
            ].map(release => release.id)

            const { failedRuns } = yield* run(withStore(store => store.missionCatchUp(lease, { missionId })))
            const caught = failedRuns.map(run => run.runId)

            expect(caught).toContain(build.id)
            expect(caught.filter(runId => releasing.includes(runId))).toEqual([])
          })
        )

        it.live('stays needed though its Task is Done, until it settles again after that failure', () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86698))

            yield* run(
              withDb(db => db.update(tasks).set({ missionId, stateCategory: 'completed' }).where(eq(tasks.id, taskId)))
            )

            const failed = yield* run(releaseRun({ taskId, inputJson: { branch: `done/${id}` } }))

            expect(yield* run(standing(lease, failed))).toEqual({ needed: true })

            yield* run(
              withDb(db =>
                db
                  .update(runs)
                  .set({ attempt: 2, completedAt: toDate(Date.parse(failed.failedAt) + 1_000) })
                  .where(eq(runs.id, failed.id))
              )
            )

            expect(yield* run(standing(lease, failed))).toEqual({
              needed: false,
              why: 'superseded',
              byRunId: failed.id
            })
          })
        )

        it.live('reads as published what it, or the Release it continued, published before it failed', () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const tag = `${id}-2.0.0`
            const publishing = yield* run(releaseRun({ status: 'failed', outputJson: null, publishes: tag }))

            const continuing = yield* run(
              releaseRun({
                status: 'canceled',
                outputJson: null,
                inputJson: { continues: { runId: publishing.id, tag, revision: 'f'.repeat(40) } }
              })
            )

            const untagged = yield* run(releaseRun())
            const read = (runId: string) => run(withStore(store => store.runResult(lease, { runId })))
            const published = { runId: publishing.id, tag, revision: 'f'.repeat(40), previousTag: '0.9.0' }

            expect(yield* read(publishing.id)).toMatchObject({ repoBindingId: `${id}-repo`, published })
            expect((yield* read(continuing.id)).published).toEqual(published)
            expect((yield* read(untagged.id)).published).toBeUndefined()
          })
        )

        it.live(
          'reports deployedBy when a later Release containing the merge revision deployed to the same target, respecting Team visibility',
          () =>
            Effect.gen(function* () {
              const lease = yield* run(pmLease)
              const mergeRevision = 'a'.repeat(40)
              const otherRevision = 'b'.repeat(40)
              const repoBindingId = `${id}-repo`
              const hiddenTeam = `${id}-deployed-hidden-${createId()}`

              const failed = yield* run(
                releaseRun({
                  status: 'failed',
                  inputJson: { ...milestone(`${id}-dep-first`), revision: mergeRevision, deployTarget: 'production' },
                  outputJson: { status: 'deploy_failed', revision: mergeRevision }
                })
              )

              const seedDeployed = (options: {
                readonly tag: string
                readonly target: string
                readonly commits: readonly string[]
                readonly releaseRevision?: string
                readonly status?: 'deployed' | 'failed'
                readonly teamId?: string
                readonly parentRunId?: string
                readonly continuedBy?: string
              }) =>
                Effect.gen(function* () {
                  const laterRun = yield* releaseRun({
                    inputJson: milestone(`${id}-dep-${createId()}`),
                    teamId: options.teamId ?? teamId,
                    outputJson: { status: options.status ?? 'deployed' }
                  })

                  const releaseId = `${laterRun.id}-release`
                  const deployedAt = toDate(Date.parse(laterRun.failedAt) + 60_000)

                  yield* withDb(db =>
                    Effect.gen(function* () {
                      if (options.continuedBy === undefined) {
                        yield* db.insert(releases).values({
                          id: releaseId,
                          workspaceId,
                          teamId: options.teamId ?? teamId,
                          repoBindingId,
                          tag: options.tag,
                          version: options.tag,
                          prerelease: false,
                          revision: options.releaseRevision ?? otherRevision,
                          runId: laterRun.id,
                          source: 'run',
                          state: 'read',
                          publishedAt: deployedAt
                        })

                        if (options.commits.length > 0)
                          yield* db
                            .insert(releaseCommits)
                            .values(options.commits.map(revision => ({ releaseId, revision })))
                      }

                      yield* db.insert(deploys).values({
                        id: `${laterRun.id}-deploy`,
                        workspaceId,
                        teamId: options.teamId ?? teamId,
                        repoBindingId,
                        target: options.target,
                        tag: options.tag,
                        revision: options.releaseRevision ?? otherRevision,
                        status: options.status ?? 'deployed',
                        source: 'run',
                        runId: laterRun.id,
                        sourceKey: `run:${laterRun.id}:deploy`,
                        deployedAt
                      })
                    })
                  )

                  return laterRun
                })

              // Different target and failed deploy must not match.
              yield* run(seedDeployed({ tag: `${id}-staging-1`, target: 'staging', commits: [mergeRevision] }))
              yield* run(
                seedDeployed({
                  tag: `${id}-failed-prod-1`,
                  target: 'production',
                  commits: [mergeRevision],
                  status: 'failed'
                })
              )
              expect((yield* run(standing(lease, failed))).deployedBy).toBeUndefined()
              expect(
                (yield* run(withStore(store => store.runResult(lease, { runId: failed.id })))).deployedBy
              ).toBeUndefined()

              // Private Team Release must not leak its runId or tag.
              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* seedTeam(db, { workspaceId, teamId: hiddenTeam, key: 'DHT' })
                    yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, hiddenTeam))
                  })
                )
              )

              const hiddenLater = yield* run(
                seedDeployed({
                  tag: `${id}-hidden-1`,
                  target: 'production',
                  commits: [mergeRevision],
                  teamId: hiddenTeam
                })
              )

              expect((yield* run(standing(lease, failed))).deployedBy).toBeUndefined()
              expect(
                (yield* run(withStore(store => store.runResult(lease, { runId: failed.id })))).deployedBy
              ).toBeUndefined()

              // Public later Release containing mergeRevision via releaseCommits deployed to production matches.
              const publicTag = `${id}-v1.3.0`

              const publicLater = yield* run(
                seedDeployed({ tag: publicTag, target: 'production', commits: [mergeRevision] })
              )

              expect(yield* run(standing(lease, failed))).toEqual({
                needed: false,
                why: 'superseded',
                byRunId: publicLater.id,
                deployedBy: { runId: publicLater.id, tag: publicTag, target: 'production' }
              })
              expect((yield* run(withStore(store => store.runResult(lease, { runId: failed.id })))).deployedBy).toEqual(
                {
                  runId: publicLater.id,
                  tag: publicTag,
                  target: 'production'
                }
              )

              // Joining the private Team makes the newer private Release visible too.
              yield* run(
                withDb(db => db.insert(teamMembers).values({ id: createId(), teamId: hiddenTeam, userId: 'user-1' }))
              )

              // Re-query with a deploy later than publicLater: insert a newer readable deploy on hiddenLater's tag.
              const joinedTag = `${id}-hidden-2`

              const joinedLater = yield* run(
                seedDeployed({
                  tag: joinedTag,
                  target: 'production',
                  releaseRevision: mergeRevision,
                  commits: [],
                  teamId: hiddenTeam
                })
              )

              expect(joinedLater.id).not.toBe(hiddenLater.id)
              expect((yield* run(withStore(store => store.runResult(lease, { runId: failed.id })))).deployedBy).toEqual(
                {
                  runId: joinedLater.id,
                  tag: joinedTag,
                  target: 'production'
                }
              )

              // deployTarget with revision also surfaces deployedBy for the Conductor path.
              const targetRead = yield* run(
                withStore(store => store.deployTarget(lease, 'production', { revision: mergeRevision }))
              )

              expect(targetRead.deployedBy).toEqual({
                runId: joinedLater.id,
                tag: joinedTag,
                target: 'production'
              })

              // When another target is still undeployed, standing stays needed while still reporting deployedBy.
              const partial = yield* run(
                releaseRun({
                  status: 'failed',
                  inputJson: { ...milestone(`${id}-dep-partial`), revision: mergeRevision },
                  outputJson: { status: 'deploy_failed', revision: mergeRevision }
                })
              )

              yield* run(deployOf(partial, { tag: `${id}-partial-1`, target: 'production', status: 'failed' }))
              yield* run(deployOf(partial, { tag: `${id}-partial-1`, target: 'canary', status: 'failed' }))

              const afterPartialTag = `${id}-after-partial-1`

              const afterPartial = yield* run(
                seedDeployed({
                  tag: afterPartialTag,
                  target: 'production',
                  releaseRevision: mergeRevision,
                  commits: []
                })
              )

              expect(yield* run(standing(lease, partial))).toEqual({
                needed: true,
                deployedBy: { runId: afterPartial.id, tag: afterPartialTag, target: 'production' }
              })
            })
        )

        it.live('resolves deployedBy.runId to the later Release Run when it continues and deploys the failed tag', () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const mergeRevision = 'c'.repeat(40)
            const tag = `${id}-cont-1.0.0`
            const repoBindingId = `${id}-repo`

            const failed = yield* run(
              releaseRun({
                status: 'failed',
                inputJson: { revision: mergeRevision, deployTarget: 'production' },
                outputJson: { status: 'deploy_failed', revision: mergeRevision },
                publishes: tag
              })
            )

            const laterRelease = yield* run(
              releaseRun({
                inputJson: { continues: { runId: failed.id, tag, revision: mergeRevision } },
                outputJson: { status: 'deployed' }
              })
            )

            const childDeployId = `${id}-child-deploy-${createId()}`
            const deployedAt = toDate(Date.parse(laterRelease.failedAt) + 60_000)

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* db.insert(runs).values({
                    id: childDeployId,
                    workspaceId,
                    teamId,
                    loopId: 'deploy',
                    parentRunId: laterRelease.id,
                    parentDeferredName: 'deploy',
                    resourceVersion: 1,
                    claimable: false,
                    status: 'completed',
                    repoBindingId,
                    triggerJson: {
                      event: 'manual',
                      eventId: `${childDeployId}-start`,
                      occurredAt: deployedAt.toISOString(),
                      metadata: {}
                    },
                    stateJson: { stepStates: [], resultMetadata: {} },
                    inputJson: {},
                    outputJson: { status: 'deployed' },
                    createdAt: deployedAt,
                    updatedAt: deployedAt,
                    completedAt: deployedAt
                  })

                  yield* db.insert(deploys).values({
                    id: `${childDeployId}-row`,
                    workspaceId,
                    teamId,
                    repoBindingId,
                    target: 'production',
                    tag,
                    revision: mergeRevision,
                    status: 'deployed',
                    source: 'run',
                    runId: childDeployId,
                    sourceKey: `run:${childDeployId}:deploy`,
                    deployedAt
                  })
                })
              )
            )

            const read = yield* run(withStore(store => store.runResult(lease, { runId: failed.id })))

            expect(read.deployedBy).toEqual({
              runId: laterRelease.id,
              tag,
              target: 'production'
            })
          })
        )

        it.live(
          'omits deployedBy for a standalone Deploy Run, non-failed settled Releases, rollbacks away, and former members',
          () =>
            Effect.gen(function* () {
              const lease = yield* run(pmLease)
              const mergeRevision = 'd'.repeat(40)
              const oldTag = `${id}-old-1.0.0`
              const forgeTag = `${id}-forge-1.1.0`
              const forwardTag = `${id}-forward-1.2.0`
              const repoBindingId = `${id}-repo`
              const otherRepoId = `${id}-other-repo-${createId()}`

              const failed = yield* run(
                releaseRun({
                  status: 'failed',
                  inputJson: { revision: mergeRevision, deployTarget: 'production' },
                  outputJson: { status: 'deploy_failed', revision: mergeRevision }
                })
              )

              const publishedOnly = yield* run(
                releaseRun({
                  inputJson: { revision: mergeRevision },
                  outputJson: { status: 'published', revision: mergeRevision }
                })
              )

              const standaloneDeployId = `${id}-standalone-deploy-${createId()}`
              const t1 = toDate(Date.parse(failed.failedAt) + 60_000)
              const t2 = toDate(Date.parse(failed.failedAt) + 120_000)
              const t3 = toDate(Date.parse(failed.failedAt) + 180_000)

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* db.insert(releases).values({
                      id: `${forgeTag}-rel`,
                      workspaceId,
                      teamId,
                      repoBindingId,
                      tag: forgeTag,
                      version: forgeTag,
                      prerelease: false,
                      revision: mergeRevision,
                      runId: null,
                      source: 'forge',
                      state: 'read',
                      publishedAt: t1
                    })

                    yield* db.insert(runs).values({
                      id: standaloneDeployId,
                      workspaceId,
                      teamId,
                      loopId: 'deploy',
                      parentRunId: null,
                      resourceVersion: 1,
                      claimable: false,
                      status: 'completed',
                      repoBindingId,
                      triggerJson: {
                        event: 'manual',
                        eventId: `${standaloneDeployId}-start`,
                        occurredAt: t1.toISOString(),
                        metadata: {}
                      },
                      stateJson: { stepStates: [], resultMetadata: {} },
                      inputJson: {},
                      outputJson: { status: 'deployed' },
                      createdAt: t1,
                      updatedAt: t1,
                      completedAt: t1
                    })

                    yield* db.insert(deploys).values({
                      id: `${standaloneDeployId}-dep`,
                      workspaceId,
                      teamId,
                      repoBindingId,
                      target: 'production',
                      tag: forgeTag,
                      revision: mergeRevision,
                      status: 'deployed',
                      source: 'run',
                      runId: standaloneDeployId,
                      sourceKey: `run:${standaloneDeployId}:deploy`,
                      deployedAt: t1
                    })
                  })
                )
              )

              // Forge-discovered Release deployed by a standalone Deploy Run omits runId (does not label it a Release Run).
              expect((yield* run(withStore(store => store.runResult(lease, { runId: failed.id })))).deployedBy).toEqual(
                {
                  tag: forgeTag,
                  target: 'production'
                }
              )

              // Non-failed settled Release output (`published`) does not query/attach deployedBy.
              expect(
                (yield* run(withStore(store => store.runResult(lease, { runId: publishedOnly.id })))).deployedBy
              ).toBeUndefined()

              // Forward deploy to a different tag preserves deployedBy.
              yield* run(
                withDb(db =>
                  db.insert(deploys).values({
                    id: `${forwardTag}-dep`,
                    workspaceId,
                    teamId,
                    repoBindingId,
                    target: 'production',
                    tag: forwardTag,
                    revision: 'e'.repeat(40),
                    status: 'deployed',
                    source: 'event',
                    sourceKey: `event:${forwardTag}`,
                    deployedAt: t2
                  })
                )
              )

              expect((yield* run(withStore(store => store.runResult(lease, { runId: failed.id })))).deployedBy).toEqual(
                {
                  tag: forgeTag,
                  target: 'production'
                }
              )

              // Rollback away from forgeTag clears deployedBy.
              yield* run(
                withDb(db =>
                  db.insert(deploys).values({
                    id: `${oldTag}-rollback`,
                    workspaceId,
                    teamId,
                    repoBindingId,
                    target: 'production',
                    tag: oldTag,
                    revision: 'f'.repeat(40),
                    status: 'rolled_back',
                    source: 'event',
                    sourceKey: `event:${oldTag}`,
                    deployedAt: t3
                  })
                )
              )

              expect(
                (yield* run(withStore(store => store.runResult(lease, { runId: failed.id })))).deployedBy
              ).toBeUndefined()

              // Child release in another repository or with another revision must not hijack deployTarget.
              const parentRun = (yield* run(earlierPm)).child.id

              yield* run(
                releaseRun({
                  parentRunId: parentRun,
                  parentDeferredName: 'other-repo-rel',
                  repoBindingId: otherRepoId,
                  inputJson: { revision: '1'.repeat(40), deployTarget: 'staging' },
                  outputJson: { status: 'deploy_failed', revision: '1'.repeat(40) }
                })
              )

              const t4 = toDate(Date.parse(failed.failedAt) + 240_000)

              yield* run(
                withDb(db =>
                  db.insert(deploys).values({
                    id: `${forgeTag}-redeploy`,
                    workspaceId,
                    teamId,
                    repoBindingId,
                    target: 'production',
                    tag: forgeTag,
                    revision: mergeRevision,
                    status: 'deployed',
                    source: 'event',
                    sourceKey: `event:${forgeTag}-redeploy`,
                    deployedAt: t4
                  })
                )
              )

              expect(
                (yield* run(withStore(store => store.deployTarget(lease, 'production', { revision: mergeRevision }))))
                  .deployedBy
              ).toEqual({
                tag: forgeTag,
                target: 'production'
              })

              expect(
                (yield* run(withStore(store => store.deployTarget(lease, 'staging', { revision: mergeRevision }))))
                  .deployedBy
              ).toBeUndefined()

              // Former Workspace member (reader.member === false) must not receive deployedBy.
              const removed = yield* run(
                withDb(db =>
                  db
                    .delete(members)
                    .where(and(eq(members.organizationId, workspaceId), eq(members.userId, 'user-1')))
                    .returning()
                )
              )

              try {
                expect(
                  (yield* run(withStore(store => store.deployTarget(lease, 'production', { revision: mergeRevision }))))
                    .deployedBy
                ).toBeUndefined()
              } finally {
                if (removed.length > 0) yield* run(withDb(db => db.insert(members).values(removed)))
              }
            })
        )
      })

      it.live('retryRun refuses a Run in a private Team its Delivery Owner cannot see', () =>
        Effect.gen(function* () {
          const retryHidden = `${id}-retry-hidden-${createId()}`

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                yield* seedTeam(db, { workspaceId, teamId: retryHidden, key: 'RTH' })
                yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, retryHidden))
              })
            )
          )

          const build = yield* run(admitWith({}))

          yield* run(withDb(db => db.update(runs).set({ teamId: retryHidden }).where(eq(runs.id, build.id))))
          yield* run(failAtImplement(build.id))

          const retrier = yield* run(admitWith({}))
          const lease = leaseOf(yield* run(claimRun(retrier.id)))

          const refused = yield* run(
            Effect.flip(withStore(store => store.retryRun(lease, { runId: build.id, reason: 'Try again' })))
          )

          expect(refused.message).toContain('not found')
        })
      )

      describe('Questions a PM, or any Loop, addresses to one person', () => {
        const lead = `${id}-lead`
        const visionOwner = `${id}-vision-owner`
        const outsider = `${id}-outsider`

        const seedPeople = withDb(db =>
          Effect.gen(function* () {
            const now = toDate(wallClockMillis())

            for (const person of [lead, visionOwner, outsider])
              yield* db
                .insert(users)
                .values({ id: person, name: person, email: `${person}@example.com` })
                .onConflictDoNothing()

            for (const person of [lead, visionOwner])
              yield* db
                .insert(members)
                .values({ id: `${person}-member`, organizationId: workspaceId, userId: person, createdAt: now })
                .onConflictDoNothing()
          })
        )

        /** A PM of its own Vision and Mission, the Vision owned by `visionOwner` and the Mission led by `lead`. */
        const pmOfOwn = (visibility: 'workspace' | 'private' = 'workspace') =>
          Effect.gen(function* () {
            const ownVision = `${id}-pm-vision-${createId()}`
            const ownMission = `${id}-pm-mission-${createId()}`

            yield* withDb(db =>
              Effect.gen(function* () {
                yield* db.insert(visions).values({
                  id: ownVision,
                  workspaceId,
                  name: 'Asked',
                  status: 'active',
                  ownerId: visionOwner,
                  visibility
                })
                yield* db.insert(missions).values({
                  id: ownMission,
                  workspaceId,
                  name: 'Asked about',
                  status: 'active',
                  visionId: ownVision,
                  leadId: lead
                })
              })
            )

            const pm = yield* admitWith({ visionId: ownVision })

            yield* withDb(db =>
              Effect.gen(function* () {
                yield* db.insert(pmRuns).values({
                  runId: pm.id,
                  workspaceId,
                  visionId: ownVision,
                  startedBy: 'user-1',
                  idempotencyKey: pm.id
                })
                yield* db.update(visions).set({ pmRunId: pm.id }).where(eq(visions.id, ownVision))
              })
            )

            return { pm, visionId: ownVision, missionId: ownMission }
          })

        const scope = (missionId: string) => ({
          step: 'scope',
          prompt: 'Narrow the Mission to checkout alone?',
          options: ['Narrow', 'Keep'],
          recommended: 'Narrow',
          recommendationReason: 'Saved carts add two weeks.',
          pm: {
            kind: 'mission_scope' as const,
            recommendation: 'Narrow',
            reason: 'Saved carts add two weeks.',
            missionId
          }
        })

        const openPm = (lease: ProgramLease, missionId: string) =>
          withStore(store => store.openQuestion(lease, 'scope', scope(missionId)))

        const questionRow = (questionId: string) =>
          withDb(db => Effect.map(db.select().from(questions).where(eq(questions.id, questionId)), ([row]) => row))

        it.live(
          'addresses a Question to the named person, who alone is told and may answer, and refuses one who cannot see the Run',
          () =>
            Effect.gen(function* () {
              yield* run(seedSubjects)
              yield* run(seedPeople)
              const asking = yield* run(admitWith({ missionId }))
              const lease = leaseOf(yield* run(claimRun(asking.id)))

              const question = yield* run(
                withStore(store =>
                  store.putQuestion(lease, {
                    step: 'deploy',
                    prompt: 'Deploy now?',
                    options: ['Yes', 'No'],
                    recommended: 'Yes',
                    recommendationReason: 'Checks passed.',
                    deferredName: 'ask/deploy',
                    to: lead
                  })
                )
              )

              // The requester, user-1, is not among who may answer it; the route refuses them, as it does anyone else.
              expect(question.responderPolicy).toEqual({ eligibleMemberIds: [lead], allowWorkspaceAdmins: true })
              expect(yield* noticesOf(asking.id)).toEqual([[lead, 'question_waiting', false]])

              expect(
                yield* run(
                  withStore(store =>
                    store.answerQuestion({
                      questionId: question.id,
                      value: 'Yes',
                      answeredByUserId: lead,
                      idempotencyKey: createId()
                    })
                  )
                )
              ).toMatchObject({ status: 'answered', answer: { value: 'Yes', answeredByUserId: lead } })

              const refused = yield* run(
                Effect.flip(
                  withStore(store =>
                    store.putQuestion(lease, {
                      step: 'outsider',
                      prompt: 'Deploy now?',
                      recommendationReason: 'Checks passed.',
                      recommended: 'Yes',
                      deferredName: 'ask/outsider',
                      to: outsider
                    })
                  )
                )
              )

              expect(refused).toMatchObject({ code: 'question_addressee_refused' })
              expect(refused.message).toContain('not a member of its Workspace')
              expect(
                yield* run(
                  withDb(db =>
                    db
                      .select({ id: questions.id })
                      .from(questions)
                      .where(and(eq(questions.runId, asking.id), eq(questions.stepKey, 'outsider')))
                  )
                )
              ).toEqual([])
            })
        )

        it.live(
          "addresses a PM's Question to the Mission's lead, stores its kind, recommendation, reason and asking Run, and settles it as question.settled",
          () =>
            Effect.gen(function* () {
              yield* run(seedPeople)
              const own = yield* run(pmOfOwn())
              const lease = leaseOf(yield* run(claimRun(own.pm.id)))
              const opened = yield* run(openPm(lease, own.missionId))

              expect(opened.runId).toBe(own.pm.id)

              const row = yield* run(questionRow(opened.questionId))
              const question = row === undefined ? undefined : questionFromRow(row)

              expect(question).toMatchObject({
                id: opened.questionId,
                responderPolicy: { eligibleMemberIds: [lead] },
                pm: {
                  kind: 'mission_scope',
                  recommendation: 'Narrow',
                  reason: 'Saved carts add two weeks.',
                  askedByRunId: own.pm.id
                }
              })

              yield* run(
                withStore(store =>
                  store.answerQuestion({
                    questionId: opened.questionId,
                    value: 'Narrow',
                    answeredByUserId: lead,
                    idempotencyKey: createId()
                  })
                )
              )

              const settled = yield* run(
                readAfter(lease, 0, { types: [questionSettledEvent], correlate: { runId: own.pm.id } })
              )

              expect(settled.events.map(event => event.data)).toEqual([
                {
                  questionId: opened.questionId,
                  runId: own.pm.id,
                  name: 'scope',
                  status: 'answered',
                  answer: 'Narrow',
                  by: 'person'
                }
              ])

              const ofMission = yield* run(
                readAfter(lease, 0, { types: [questionSettledEvent], correlate: { missionId: own.missionId } })
              )

              // The Mission's pm-mission Run reads it with its Mission's other Events.
              expect(ofMission.events.map(event => event.data.questionId)).toEqual([opened.questionId])
              // Its answer resolves no deferred: the PM reads it as an Event and goes on.
              expect((yield* run(withStore(store => store.journal(own.pm.id)))).deferreds).toEqual({})
            })
        )

        it.live("refuses a PM's Question about a Mission it does not drive, or its Delivery Owner cannot see", () =>
          Effect.gen(function* () {
            yield* run(seedPeople)
            const own = yield* run(pmOfOwn())
            const other = yield* run(pmOfOwn())
            const lease = leaseOf(yield* run(claimRun(own.pm.id)))
            const refusal = (missionId: string) => run(Effect.flip(openPm(lease, missionId)))

            expect(yield* failure(openPm(lease, other.missionId))).toBe('not_the_pm')
            expect((yield* refusal('mission-nowhere')).message).toBe('Mission mission-nowhere not found')

            yield* run(
              withDb(db => db.update(missions).set({ visibility: 'private' }).where(eq(missions.id, own.missionId)))
            )

            expect((yield* refusal(own.missionId)).message).toBe(`Mission ${own.missionId} not found`)
            expect(
              yield* run(
                withDb(db => db.select({ id: questions.id }).from(questions).where(eq(questions.runId, own.pm.id)))
              )
            ).toEqual([])
          })
        )

        it.live("skips a lead who cannot see the private PM Run for the Vision's owner, then the Delivery Owner", () =>
          Effect.gen(function* () {
            yield* run(seedPeople)
            const own = yield* run(pmOfOwn('private'))

            yield* run(
              withDb(db =>
                db
                  .insert(visionMembers)
                  .values([visionOwner, 'user-1'].map(userId => ({ visionId: own.visionId, userId })))
              )
            )

            const reads = (person: string) =>
              withDb(db =>
                Effect.map(
                  db
                    .select({ seen: sql<boolean>`${readableRun({ person })}` })
                    .from(runs)
                    .where(eq(runs.id, own.pm.id)),
                  ([row]) => row?.seen
                )
              )

            // Run reads agree with whom the Question may go to: the private Vision's members and its Delivery Owner.
            expect(yield* run(reads(lead))).toBe(false)
            expect(yield* run(reads(visionOwner))).toBe(true)
            expect(yield* run(reads('user-1'))).toBe(true)

            const lease = leaseOf(yield* run(claimRun(own.pm.id)))
            const toOwner = yield* run(openPm(lease, own.missionId))

            expect((yield* run(questionRow(toOwner.questionId)))?.responderPolicyJson.eligibleMemberIds).toEqual([
              visionOwner
            ])

            yield* run(withDb(db => db.update(visions).set({ ownerId: null }).where(eq(visions.id, own.visionId))))

            const toDeliveryOwner = yield* run(
              withStore(store => store.openQuestion(lease, 'scope-again', scope(own.missionId)))
            )

            expect(
              (yield* run(questionRow(toDeliveryOwner.questionId)))?.responderPolicyJson.eligibleMemberIds
            ).toEqual(['user-1'])
          })
        )

        it.live(
          'withdraws an open Question of its own once, out of the Inbox and with question.settled canceled, and no other',
          () =>
            Effect.gen(function* () {
              yield* run(seedSubjects)
              yield* run(seedPeople)
              const own = yield* run(pmOfOwn())
              const lease = leaseOf(yield* run(claimRun(own.pm.id)))
              const { questionId } = yield* run(openPm(lease, own.missionId))
              const waiting = (yield* noticesOf(own.pm.id)).filter(([, kind]) => kind === 'question_waiting')

              expect(waiting.map(([, , resolved]) => resolved)).toEqual([false])

              const withdraw = (by: ProgramLease) => withStore(store => store.withdrawQuestion(by, { questionId }))

              const other = yield* run(admitWith({ missionId }))

              expect(yield* failure(withdraw(leaseOf(yield* run(claimRun(other.id)))))).toBe('not_found')
              expect(yield* run(withdraw(lease))).toEqual({ questionId, withdrawn: true })
              expect(yield* run(withdraw(lease))).toEqual({ questionId, withdrawn: false })
              expect((yield* run(questionRow(questionId)))?.status).toBe('no_longer_needed')
              expect((yield* run(questionRow(questionId)))?.closedBecause).toBe('withdrawn')

              const notices = (yield* noticesOf(own.pm.id)).filter(([, kind]) => kind === 'question_waiting')

              expect(notices.map(([, , resolved]) => resolved)).toEqual([true])

              const settled = yield* run(
                readAfter(lease, 0, { types: [questionSettledEvent], correlate: { runId: own.pm.id } })
              )

              expect(settled.events.map(event => event.data)).toEqual([
                expect.objectContaining({ questionId, status: 'no_longer_needed', closedBecause: 'withdrawn' })
              ])
            })
        )

        it.live(
          "refuses a PM's Question from a work Run, and records question.settled canceled when the PM Run ends",
          () =>
            Effect.gen(function* () {
              yield* run(seedSubjects)
              yield* run(seedPeople)
              const work = yield* run(admitWith({ missionId }))
              const workLease = leaseOf(yield* run(claimRun(work.id)))

              expect(yield* failure(openPm(workLease, missionId))).toBe('pm_question_not_from_pm_run')

              const own = yield* run(pmOfOwn())
              const lease = leaseOf(yield* run(claimRun(own.pm.id)))
              const opened = yield* run(openPm(lease, own.missionId))

              expect(
                yield* failure(
                  withStore(store => store.openQuestion(lease, 'scope-to', { ...scope(own.missionId), to: lead }))
                )
              ).toBe('pm_question_addressed')

              yield* run(withStore(store => store.stop(own.pm.id, 'Its Vision was canceled', 'user-1')))

              const settled = yield* run(
                readAfter(workLease, 0, { types: [questionSettledEvent], correlate: { runId: own.pm.id } })
              )

              expect(settled.events.map(event => event.data)).toEqual([
                {
                  questionId: opened.questionId,
                  runId: own.pm.id,
                  name: 'scope',
                  status: 'no_longer_needed',
                  closedBecause: 'run_ended'
                }
              ])

              const ofMission = yield* run(
                readAfter(workLease, 0, { types: [questionSettledEvent], correlate: { missionId: own.missionId } })
              )

              expect(ofMission.events.map(event => event.data.status)).toEqual(['no_longer_needed'])
            })
        )

        it.live(
          "pushes the PM's Question and no settlement or no-Runner push for its Runs or a Build it started, while another Build's settlement push goes",
          () =>
            Effect.gen(function* () {
              yield* run(seedSubjects)
              yield* forgetDevices
              yield* run(
                pushDevices.register('user-1', {
                  endpoint: `https://push.example.com/${id}/pm-quiet`,
                  keys: { p256dh: 'p256dh', auth: 'auth' },
                  label: 'pm-quiet',
                  events: ['question_asked', 'run_failed', 'run_done']
                })
              )

              const { pm, child } = yield* run(earlierPm)
              const childLease = leaseOf(yield* run(claimRun(child.id)))

              const drivenBy = (pmChildRunId: string | null) =>
                run(withDb(db => db.update(missions).set({ pmChildRunId }).where(eq(missions.id, missionId))))

              yield* drivenBy(child.id)

              // Its Mission has no lead and its Vision no owner, so the PM's Delivery Owner, user-1, is asked.
              const asked = yield* run(withStore(store => store.openQuestion(childLease, 'scope', scope(missionId))))

              yield* drivenBy(null)
              yield* run(withStore(store => store.suspend(childLease)))

              const started = yield* run(admitWith({}))
              const other = yield* run(admitWith({}))

              yield* run(withDb(db => db.update(runs).set({ startedByRunId: child.id }).where(eq(runs.id, started.id))))

              for (const build of [started, other]) yield* run(failAtImplement(build.id))

              yield* run(
                Effect.flatMap(KitmanDb, db =>
                  db.transaction(tx =>
                    Effect.gen(function* () {
                      const [pmRow] = yield* tx.select().from(runs).where(eq(runs.id, pm.id))

                      if (pmRow !== undefined)
                        yield* notify(tx, { run: pmRow, kind: 'no_runner', cause: 'claimable:pm', shown: 'no Runner' })
                    })
                  )
                )
              )

              const queued = (runId: string) =>
                run(
                  withDb(db =>
                    db
                      .select({ kind: pushOutbox.kind })
                      .from(pushOutbox)
                      .where(and(eq(pushOutbox.subjectId, runId), eq(pushOutbox.recipientUserId, 'user-1')))
                  )
                )

              const queuedDecisions = (decisionId: string) =>
                run(
                  withDb(db =>
                    db
                      .select({ ref: decisionPushOutbox.decisionRef, id: decisionPushOutbox.decisionId })
                      .from(decisionPushOutbox)
                      .where(
                        and(
                          eq(decisionPushOutbox.decisionId, decisionId),
                          eq(decisionPushOutbox.recipientUserId, 'user-1')
                        )
                      )
                  )
                )

              expect((yield* run(questionRow(asked.questionId)))?.responderPolicyJson.eligibleMemberIds).toEqual([
                'user-1'
              ])
              expect(yield* queuedDecisions(asked.questionId)).toEqual([{ ref: 'question', id: asked.questionId }])
              // Non-decision Notification pushes are no longer queued in push_outbox.
              expect(yield* queued(child.id)).toEqual([])
              expect(yield* queued(started.id)).toEqual([])
              expect(yield* queued(pm.id)).toEqual([])
              expect(yield* queued(other.id)).toEqual([])

              // The Inbox still has them; only the push is withheld.
              expect((yield* noticesOf(started.id)).map(([, kind]) => kind)).toContain('run_failed')
              expect((yield* noticesOf(pm.id)).map(([, kind]) => kind)).toContain('no_runner')

              yield* forgetDevices
            })
        )

        describe("the PM's first turn on a work Run's Question", () => {
          /** A Mission of a Vision whose PM Run drives it through a running pm-mission Child Run. */
          const drivenMission = (deliveryOwner?: string, { leasePm = false } = {}) =>
            Effect.gen(function* () {
              const own = yield* pmOfOwn()
              const pmRunLease = leasePm ? leaseOf(yield* claimRun(own.pm.id)) : undefined

              yield* withDb(db => db.update(visions).set({ pmRunId: own.pm.id }).where(eq(visions.id, own.visionId)))

              const child = yield* admitWith({ missionId: own.missionId })

              yield* withDb(db =>
                Effect.gen(function* () {
                  yield* db.update(runs).set({ parentRunId: own.pm.id }).where(eq(runs.id, child.id))
                  yield* db
                    .update(missions)
                    .set({ pmChildRunId: child.id, promise: 'Ship the Mission safely.' })
                    .where(eq(missions.id, own.missionId))

                  if (deliveryOwner !== undefined)
                    yield* db
                      .update(runs)
                      .set({
                        triggerJson: sql`jsonb_set(${runs.triggerJson}, '{metadata,requestedByUserId}', to_jsonb(${deliveryOwner}::text))`
                      })
                      .where(inArray(runs.id, [own.pm.id, child.id]))
                })
              )

              // Claimed at once: a later claim of another Run would set it aside unclaimed.
              const childLease = leaseOf(yield* claimRun(child.id))

              return { ...own, child, childLease, pmRunLease }
            })

          const workQuestion = (
            missionOf: string,
            more: {
              readonly humanOnly?: boolean
              readonly teamId?: string
              readonly decision?: DecisionDeclaration
            } = {}
          ) =>
            Effect.gen(function* () {
              const work = yield* admitWith({ missionId: missionOf })

              if (more.teamId !== undefined)
                yield* withDb(db => db.update(runs).set({ teamId: more.teamId }).where(eq(runs.id, work.id)))

              const lease = leaseOf(yield* claimRun(work.id))

              const question = yield* withStore(store =>
                store.putQuestion(lease, {
                  step: 'scope',
                  prompt: 'Which scope?',
                  ...(more.decision === undefined
                    ? {
                        options: ['Narrow', 'Keep'],
                        recommended: 'Narrow',
                        recommendationReason: 'Saved carts add two weeks.'
                      }
                    : { decision: more.decision }),
                  deferredName: 'ask/scope',
                  ...(more.humanOnly === true ? { humanOnly: true } : undefined)
                })
              )

              return { work, question }
            })

          const waiting = (runId: string) =>
            noticesOf(runId).pipe(Effect.map(rows => rows.filter(([, kind]) => kind === 'question_waiting')))

          const waitingReasons = (runId: string) =>
            run(
              withDb(db =>
                db
                  .select({ payload: notifications.payloadJson })
                  .from(notifications)
                  .where(
                    and(
                      eq(notifications.subjectKind, 'run'),
                      eq(notifications.subjectId, runId),
                      eq(notifications.kind, 'question_waiting')
                    )
                  )
              )
            ).pipe(Effect.map(rows => rows.map(row => row.payload.reason)))

          const pmLease = (runId: string) => run(claimRun(runId)).pipe(Effect.map(leaseOf))

          it.live(
            "records question.settled for a pm-mission Child Run's own Question correlated by the Mission it drives",
            () =>
              Effect.gen(function* () {
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const opened = yield* run(openPm(driven.childLease, driven.missionId))

                yield* run(
                  withStore(store =>
                    store.answerQuestion({
                      questionId: opened.questionId,
                      value: 'Narrow',
                      answeredByUserId: lead,
                      idempotencyKey: createId()
                    })
                  )
                )

                const settled = yield* run(
                  readAfter(driven.childLease, 0, {
                    types: [questionSettledEvent],
                    correlate: { missionId: driven.missionId }
                  })
                )

                expect(settled.events.map(event => event.data)).toEqual([
                  expect.objectContaining({ questionId: opened.questionId, runId: driven.child.id, answer: 'Narrow' })
                ])
              })
          )

          it.live("gives the PM a Question's conversation so far, oldest first", () =>
            Effect.gen(function* () {
              yield* run(seedSubjects)
              yield* run(seedPeople)
              const driven = yield* run(drivenMission())
              const { question } = yield* run(workQuestion(driven.missionId))

              const conversation = run(
                withStore(store => store.pmQuestionGrounds(driven.childLease, { questionId: question.id }))
              ).pipe(Effect.map(grounds => grounds.question.conversation))

              expect(yield* conversation).toBeUndefined()

              for (const words of ['Why narrow it?', 'What about guests?'])
                yield* run(
                  withStore(store =>
                    store.replyToQuestion({
                      questionId: question.id,
                      userId: 'user-1',
                      words,
                      idempotencyKey: createId()
                    })
                  )
                )

              expect(yield* conversation).toEqual([
                { by: 'person', words: 'Why narrow it?' },
                { by: 'person', words: 'What about guests?' }
              ])
            })
          )

          it.live(
            "lets the Mission's pm-mission Child Run answer with a reason, and refuses another Mission's PM, a work Run and a human-only Question",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const other = yield* run(drivenMission())
                const { work, question } = yield* run(workQuestion(driven.missionId))

                expect(question.pmTurn).toEqual({ level: 'mission', state: 'open' })
                expect((yield* run(questionRow(question.id)))?.pmTurnRunId).toBe(driven.child.id)
                expect(yield* waiting(work.id)).toEqual([])

                const answer = (lease: ProgramLease, questionId = question.id) =>
                  withStore(store =>
                    store.pmAnswer(lease, {
                      questionId,
                      value: 'Narrow',
                      reason: 'Two weeks saved.',
                      kind: 'routine',
                      precedent: { mission: { missionId: driven.missionId, part: 'promise' } }
                    })
                  )

                const otherLease = other.childLease
                const stranger = yield* run(admitWith({ missionId: driven.missionId }))
                const strangerLease = yield* pmLease(stranger.id)

                expect(yield* failure(answer(otherLease))).toBe('not_the_pm')
                expect(yield* failure(answer(strangerLease))).toBe('not_the_pm')

                const human = yield* run(workQuestion(driven.missionId, { humanOnly: true }))
                const lease = driven.childLease

                expect(human.question.pmTurn).toBeUndefined()
                expect(yield* waiting(human.work.id)).toEqual([['user-1', 'question_waiting', false]])
                expect(yield* failure(answer(lease, human.question.id))).toBe('HumanOnly')
                expect(
                  yield* failure(
                    withStore(store =>
                      store.answerQuestion({
                        questionId: question.id,
                        value: 'Narrow',
                        answeredByUserId: 'user-1',
                        byAgent: true,
                        idempotencyKey: 'delegated'
                      })
                    )
                  )
                ).toBe('pm_turn_open')

                const answered = yield* run(answer(lease))

                expect(answered).toMatchObject({
                  status: 'answered',
                  pmTurn: 'ended',
                  pmAnswer: { answeredByRunId: driven.child.id, reason: 'Two weeks saved.' },
                  answer: { value: 'Narrow', answeredByAgent: 'pm' }
                })
                expect(yield* waiting(work.id)).toEqual([])
              })
          )

          it.live(
            'tells a Run whether a PM drives its Mission as it stands now, and drives none a paused, ended or absent PM would',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const work = yield* run(admitWith({ missionId: driven.missionId }))
                const lease = yield* pmLease(work.id)
                const standing = run(withStore(store => store.pmStanding(lease)))

                const pausing = (runId: string, pausedAt: Date | null) =>
                  run(withDb(db => db.update(runs).set({ pausedAt }).where(eq(runs.id, runId))))

                expect(yield* standing).toEqual({ driven: true })

                for (const runId of [driven.pm.id, driven.child.id]) {
                  yield* pausing(runId, toDate(wallClockMillis()))
                  expect(yield* standing).toEqual({ driven: false })
                  yield* pausing(runId, null)
                  expect(yield* standing).toEqual({ driven: true })
                }

                // A Child Run, as the Conductor a Build calls, works for its parent's Mission.
                const called = yield* run(admitWith({}))
                yield* run(withDb(db => db.update(runs).set({ parentRunId: work.id }).where(eq(runs.id, called.id))))
                const calledLease = yield* pmLease(called.id)

                expect(yield* run(withStore(store => store.pmStanding(calledLease)))).toEqual({ driven: true })

                // The PM's Delivery Owner is no member of the private Team, so cannot read how its Run ends.
                const hiddenTeam = `${id}-standing-hidden-${createId()}`
                const hidden = yield* run(admitWith({ missionId: driven.missionId }))
                const hiddenLease = yield* pmLease(hidden.id)

                yield* run(
                  withDb(db =>
                    Effect.gen(function* () {
                      yield* seedTeam(db, { workspaceId, teamId: hiddenTeam, key: 'SHT' })
                      yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, hiddenTeam))
                      yield* db.update(runs).set({ teamId: hiddenTeam }).where(eq(runs.id, hidden.id))
                    })
                  )
                )

                const hiddenStanding = run(withStore(store => store.pmStanding(hiddenLease)))

                expect(yield* hiddenStanding).toEqual({ driven: false })

                yield* run(
                  withDb(db => db.insert(teamMembers).values({ id: createId(), teamId: hiddenTeam, userId: 'user-1' }))
                )
                expect(yield* hiddenStanding).toEqual({ driven: true })

                yield* run(failChild(driven.childLease))
                expect(yield* standing).toEqual({ driven: false })

                const alone = yield* run(admitWith({}))
                const aloneLease = yield* pmLease(alone.id)

                expect(yield* run(withStore(store => store.pmStanding(aloneLease)))).toEqual({ driven: false })
              })
          )

          it.live(
            "gives the Mission's PM a decision's option ids, labels, consequences, recommendation and blocks, and takes its option id; a later Step reads both labels",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())

                const options = [
                  { id: 'narrow', label: 'Narrow it', consequence: 'Saved carts wait for the next Mission.' },
                  { id: 'keep', label: 'Keep it', consequence: 'The Mission ends two weeks later.' }
                ]

                const blocks = [{ kind: 'table' as const, columns: ['Scope', 'Weeks'], rows: [['Narrow', '4']] }]

                const { work, question } = yield* run(
                  workQuestion(driven.missionId, {
                    decision: {
                      options,
                      recommendation: { option: 'narrow', why: 'Saved carts add two weeks.' },
                      blocks
                    }
                  })
                )

                expect(question.pmTurn).toEqual({ level: 'mission', state: 'open' })

                const read = yield* run(
                  withStore(store => store.pmQuestionGrounds(driven.childLease, { questionId: question.id }))
                )

                expect(read.question).toEqual({
                  id: question.id,
                  prompt: 'Which scope?',
                  options: ['narrow', 'keep'],
                  optionDetails: options,
                  recommended: 'narrow',
                  recommendationReason: 'Saved carts add two weeks.',
                  blocks
                })

                const answered = yield* run(
                  withStore(store =>
                    store.pmAnswer(driven.childLease, {
                      questionId: question.id,
                      value: 'narrow',
                      reason: 'Two weeks saved.',
                      kind: 'routine',
                      precedent: { mission: { missionId: driven.missionId, part: 'promise' } }
                    })
                  )
                )

                expect(answered).toMatchObject({ status: 'answered', answer: { value: 'narrow' } })
                expect(yield* run(withStore(store => store.lineageAnswers(work.id)))).toEqual([
                  { prompt: 'Which scope?', options: ['Narrow it', 'Keep it'], answer: 'Narrow it' }
                ])
              })
          )

          /** A PM whose pm-mission Child Run waits on its Mission's Questions, with no `steered`, as `released` is deployed. */
          const waitingThroughRelease = (versions: {
            readonly startedOn: JsonObject
            readonly released: JsonObject
            readonly pmGranted: readonly string[]
          }) =>
            Effect.gen(function* () {
              yield* run(seedSubjects)
              yield* run(seedPeople)
              const pmMissionSlug = `${id}-pm-mission-${createId()}`
              const startedOn = digestSha256(`${pmMissionSlug}:started-on`, 'hex')
              const released = digestSha256(`${pmMissionSlug}:released`, 'hex')

              yield* run(
                deployedLoop({
                  workspaceId,
                  digest: startedOn,
                  loopSlug: pmMissionSlug,
                  manifest: { id: pmMissionSlug, ...versions.startedOn },
                  bundle: 'v1'
                })
              )

              const own = yield* run(pmOfOwn())

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* db.update(visions).set({ pmRunId: own.pm.id }).where(eq(visions.id, own.visionId))
                    yield* db
                      .update(runs)
                      .set({ grantedCapabilities: [...versions.pmGranted] })
                      .where(eq(runs.id, own.pm.id))
                  })
                )
              )

              const child = yield* run(
                withStore(store =>
                  store.admit({
                    workspaceId,
                    teamId,
                    loop: pmMissionSlug,
                    input: { missionId: own.missionId },
                    actor: { actorType: 'human', actorId: 'user-1' },
                    requestedByUserId: 'user-1',
                    missionId: own.missionId
                  })
                )
              )

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* db.update(runs).set({ parentRunId: own.pm.id }).where(eq(runs.id, child.id))
                    yield* db
                      .update(missions)
                      .set({ pmChildRunId: child.id, promise: 'Ship the Mission safely.' })
                      .where(eq(missions.id, own.missionId))
                  })
                )
              )

              const childLease = leaseOf(yield* run(claimRun(child.id)))
              const [before] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, child.id))))

              // The Child Run waits on its Mission's next Questions, as pm-mission does between turns.
              const readAsked = (after: number, wait?: true) =>
                withStore(store =>
                  store.readEvents(childLease, {
                    step: 'events',
                    types: [runQuestionAskedEvent],
                    after,
                    ...(wait === undefined
                      ? undefined
                      : { wait: { deferredName: 'next_events/events', until: toDate(wallClockMillis() + 600_000) } })
                  })
                )

              let batch = yield* run(readAsked(0))

              while (batch.more === true) batch = yield* run(readAsked(batch.cursor))

              expect(yield* run(readAsked(batch.cursor, true))).toMatchObject({ waiting: true })
              yield* run(withStore(store => store.suspend(childLease)))

              // A Kit release that changes pm-mission, while the PM runs.
              yield* run(
                deployedLoop({
                  workspaceId,
                  digest: released,
                  loopSlug: pmMissionSlug,
                  manifest: { id: pmMissionSlug, ...versions.released },
                  bundle: 'v2'
                })
              )

              return {
                startedOn,
                released,
                childId: child.id,
                missionId: own.missionId,
                inputBefore: before?.inputJson
              }
            })

          const childRow = (childId: string) =>
            Effect.map(run(withDb(db => db.select().from(runs).where(eq(runs.id, childId)))), ([row]) => row)

          /** waitingThroughRelease, then a Build of the Mission asks a Question its PM must take. */
          const askedAfterRelease = (versions: Parameters<typeof waitingThroughRelease>[0]) =>
            Effect.gen(function* () {
              const waited = yield* waitingThroughRelease(versions)
              const { question } = yield* run(workQuestion(waited.missionId))

              expect(question.pmTurn).toEqual({ level: 'mission', state: 'open' })

              const turnHolder = (yield* run(questionRow(question.id)))?.pmTurnRunId ?? ''
              const turn = yield* run(claimRun(turnHolder))
              const after = yield* childRow(waited.childId)

              return { ...waited, turnHolder, turn, after }
            })

          it.live(
            'moves a pm-mission Child Run whose read asked for no steered to the version released while it waits, on a steer, with the steer queued for it',
            () =>
              Effect.gen(function* () {
                const waited = yield* waitingThroughRelease({
                  startedOn: { capabilities: ['ask', 'call'], checkout: 'write' },
                  released: { capabilities: ['ask', 'call'], checkout: 'write', version: '2.0.0' },
                  pmGranted: ['ask', 'call']
                })

                yield* run(steer(waited.childId, 'Answer both Questions now'))

                const turn = yield* run(claimRun(waited.childId))

                expect(turn.loopDigest).toBe(waited.released)
                expect((yield* childRow(waited.childId))?.loopVersion).toBe('2.0.0')
                expect((yield* run(withStore(store => store.journal(waited.childId)))).deferreds).toEqual({})
                expect(yield* run(steersOf(waited.childId))).toEqual([
                  { text: 'Answer both Questions now', delivery: 'queued' }
                ])
              })
          )

          it.live(
            'hands the next Question to the pm-mission version released while its PM runs, granted what it declares, with its Input kept',
            () =>
              Effect.gen(function* () {
                const asked = yield* askedAfterRelease({
                  startedOn: { capabilities: ['ask', 'call'], checkout: 'write' },
                  released: { capabilities: ['agent_work', 'ask', 'call'], checkout: 'write', version: '2.0.0' },
                  pmGranted: ['agent_work', 'ask', 'call']
                })

                expect(asked.turnHolder).toBe(asked.childId)
                expect(asked.turn.loopDigest).toBe(asked.released)
                expect(asked.after?.grantedCapabilities).toEqual(['agent_work', 'ask', 'call'])
                expect(asked.after?.loopVersion).toBe('2.0.0')
                expect(asked.after?.inputJson).toEqual(asked.inputBefore)
              })
          )

          it.live(
            'keeps a pm-mission Child Run on its version while its PM is not granted what the release needs',
            () =>
              Effect.gen(function* () {
                const asked = yield* askedAfterRelease({
                  startedOn: { capabilities: ['ask', 'call'], checkout: 'write' },
                  released: { capabilities: ['agent_work', 'ask', 'call'], checkout: 'write' },
                  pmGranted: ['ask', 'call']
                })

                expect(asked.turn.loopDigest).toBe(asked.startedOn)
                expect(asked.after?.grantedCapabilities).toEqual(['ask', 'call'])
              })
          )

          it.live('keeps a pm-mission Child Run on its version when this server cannot run the release', () =>
            Effect.gen(function* () {
              const asked = yield* askedAfterRelease({
                startedOn: { capabilities: ['ask', 'call'], checkout: 'write' },
                released: {
                  capabilities: ['ask', 'call'],
                  checkout: 'write',
                  requires: { hostSteps: ['kitman_serves_no_such_step'] }
                },
                pmGranted: ['ask', 'call']
              })

              expect(asked.turn.loopDigest).toBe(asked.startedOn)
            })
          )

          const failChild = (lease: ProgramLease) =>
            withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'Its read was too large' }))

          const newChildOf = (driven: { readonly pm: { readonly id: string }; readonly missionId: string }) =>
            Effect.gen(function* () {
              const child = yield* admitWith({ missionId: driven.missionId })

              yield* withDb(db => db.update(runs).set({ parentRunId: driven.pm.id }).where(eq(runs.id, child.id)))

              return child
            })

          it.live(
            "gives a Mission's new pm-mission Child Run the turn on each open Question left without a PM, once, and lets it answer",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission(undefined, { leasePm: true }))

                if (driven.pmRunLease === undefined) throw new Error('The PM Run was not claimed')

                const pmRunLease = driven.pmRunLease
                const held = yield* run(workQuestion(driven.missionId))
                const lapsed = yield* run(workQuestion(driven.missionId))

                yield* run(
                  withDb(db =>
                    db
                      .update(questions)
                      .set({ pmTurn: 'ended', pmTurnLapsedAt: toDate(wallClockMillis()) })
                      .where(eq(questions.id, lapsed.question.id))
                  )
                )
                yield* run(failChild(driven.childLease))

                const asked = yield* run(workQuestion(driven.missionId))
                const humanOnly = yield* run(workQuestion(driven.missionId, { humanOnly: true }))
                const settled = yield* run(workQuestion(driven.missionId))

                yield* run(
                  withStore(store =>
                    store.answerQuestion({
                      questionId: settled.question.id,
                      value: 'Keep',
                      answeredByUserId: 'user-1',
                      idempotencyKey: createId()
                    })
                  )
                )

                expect((yield* run(questionRow(held.question.id)))?.pmTurn).toBe('ended')
                expect(asked.question.pmTurn).toBeUndefined()

                const child = yield* run(newChildOf(driven))
                const childLease = leaseOf(yield* run(claimRun(child.id)))

                const claim = run(
                  withStore(store =>
                    store.claimMissionPm(pmRunLease, { missionId: driven.missionId, childRunId: child.id })
                  )
                )

                expect((yield* claim)._tag).toBe('Claimed')
                expect((yield* claim)._tag).toBe('Claimed')

                for (const { question } of [held, asked])
                  expect(yield* run(questionRow(question.id))).toMatchObject({
                    pmTurn: 'open',
                    pmTurnRunId: child.id,
                    pmReason: null
                  })

                for (const { question } of [lapsed, humanOnly, settled])
                  expect((yield* run(questionRow(question.id)))?.pmTurnRunId).not.toBe(child.id)

                const again = yield* run(
                  readAfter(childLease, 0, {
                    types: [runQuestionAskedEvent],
                    correlate: { missionId: driven.missionId }
                  })
                )

                const reopened = again.events
                  .filter(event => event.data.reopened === true)
                  .map(event => event.data.questionId)

                expect(reopened).toHaveLength(2)
                expect(new Set(reopened)).toEqual(new Set([held.question.id, asked.question.id]))

                yield* run(
                  withStore(store =>
                    store.pmAnswer(childLease, {
                      questionId: asked.question.id,
                      value: 'Narrow',
                      reason: 'The Mission needs less',
                      kind: 'routine',
                      precedent: { mission: { missionId: driven.missionId, part: 'promise' } }
                    })
                  )
                )

                expect((yield* run(questionRow(asked.question.id)))?.status).toBe('answered')
              })
          )

          it.live(
            'gives a Child Run the turn again, with a new Event, once a turn it held ended with its PM gone, and none while paused',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission(undefined, { leasePm: true }))

                if (driven.pmRunLease === undefined) throw new Error('The PM Run was not claimed')

                const pmRunLease = driven.pmRunLease

                yield* run(failChild(driven.childLease))
                const { question } = yield* run(workQuestion(driven.missionId))
                const child = yield* run(newChildOf(driven))
                const childLease = leaseOf(yield* run(claimRun(child.id)))

                const claimWhile = (pausedAt: Date | null) =>
                  run(
                    Effect.gen(function* () {
                      yield* withDb(db => db.update(runs).set({ pausedAt }).where(eq(runs.id, child.id)))
                      yield* withStore(store =>
                        store.claimMissionPm(pmRunLease, { missionId: driven.missionId, childRunId: child.id })
                      )

                      return (yield* questionRow(question.id))?.pmTurn ?? null
                    })
                  )

                expect(yield* claimWhile(toDate(wallClockMillis()))).toBeNull()
                expect(yield* claimWhile(null)).toBe('open')

                yield* run(
                  withDb(db =>
                    db
                      .update(questions)
                      .set({ pmTurn: 'ended', pmReason: 'The PM stopped (failed)' })
                      .where(eq(questions.id, question.id))
                  )
                )

                expect(yield* claimWhile(null)).toBe('open')

                const read = yield* run(
                  readAfter(childLease, 0, {
                    types: [runQuestionAskedEvent],
                    correlate: { missionId: driven.missionId }
                  })
                )

                expect(read.events.filter(event => event.data.reopened === true)).toHaveLength(2)
              })
          )

          it.live(
            'tells a PM what its settled Child Run dealt with and the version a new one would run, and no other reader',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission(undefined, { leasePm: true }))

                if (driven.pmRunLease === undefined) throw new Error('The PM Run was not claimed')

                const pmRunLease = driven.pmRunLease
                const loop = `${id}-pm-mission-${createId()}`
                const capabilities = ['ask', 'call']
                const ranOn = digestSha256(`${loop}:ran-on`, 'hex')

                const deploy = (digest: string, version: string) =>
                  deployedLoop({
                    workspaceId,
                    digest,
                    loopSlug: loop,
                    manifest: { id: loop, capabilities, checkout: 'write', version },
                    bundle: version
                  })

                yield* run(deploy(ranOn, '1.0.0'))
                yield* run(
                  withDb(db =>
                    Effect.gen(function* () {
                      yield* db.update(runs).set({ grantedCapabilities: capabilities }).where(eq(runs.id, driven.pm.id))
                      yield* db
                        .update(runs)
                        .set({ loopId: loop, kitBundleDigest: ranOn })
                        .where(eq(runs.id, driven.child.id))
                      yield* db.insert(runJournalActivities).values(
                        [41, 57].map((cursor, round) => ({
                          runId: driven.child.id,
                          name: `next_events/events:${round}`,
                          attempt: 1,
                          exitJson: journalSuccess({ cursor, events: [{}] }),
                          completedAt: toDate(wallClockMillis())
                        }))
                      )
                    })
                  )
                )

                const resultFor = (lease: ProgramLease) =>
                  run(withStore(store => store.runResult(lease, { runId: driven.child.id })))

                expect(yield* resultFor(pmRunLease)).not.toHaveProperty('handledThrough')

                yield* run(failChild(driven.childLease))

                const failed = yield* resultFor(pmRunLease)

                expect(failed).toMatchObject({ status: 'failed', handledThrough: 41 })
                expect(failed).not.toHaveProperty('newerVersion')

                yield* run(deploy(digestSha256(`${loop}:released`, 'hex'), '2.0.0'))

                expect((yield* resultFor(pmRunLease)).newerVersion).toBe('2.0.0')

                const other = yield* run(admitWith({}))
                const asOther = yield* resultFor(leaseOf(yield* run(claimRun(other.id))))

                expect(asOther).not.toHaveProperty('handledThrough')
                expect(asOther).not.toHaveProperty('newerVersion')
              })
          )

          it.live(
            'ends the turn and tells the addressee once as the pm-mission Child Run pauses or fails, or the PM is turned off',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)

                const paused = yield* run(drivenMission())
                const onPause = yield* run(workQuestion(paused.missionId))

                yield* run(
                  withOperations(operations =>
                    operations.pause(paused.child.id, { actorType: 'human', actorId: 'user-1' })
                  )
                )

                expect((yield* run(questionRow(onPause.question.id)))?.pmTurn).toBe('ended')
                expect((yield* run(questionRow(onPause.question.id)))?.pmReason).toBe('The PM was paused')
                expect(yield* run(RunService.use(service => service.getQuestion(onPause.question.id)))).toMatchObject({
                  pmTurn: 'ended',
                  pmPassed: { reason: 'The PM was paused' }
                })
                expect(yield* waiting(onPause.work.id)).toEqual([['user-1', 'question_waiting', false]])
                expect(yield* waitingReasons(onPause.work.id)).toEqual(['The PM was paused'])

                const failed = yield* run(drivenMission())
                const onFail = yield* run(workQuestion(failed.missionId))
                const childLease = failed.childLease

                yield* run(
                  withStore(store => store.finish(childLease, { status: 'failed', failureSummary: 'It broke' }))
                )

                expect((yield* run(questionRow(onFail.question.id)))?.pmTurn).toBe('ended')
                expect((yield* run(questionRow(onFail.question.id)))?.pmReason).toBe('The PM stopped (failed)')
                expect(yield* run(RunService.use(service => service.getQuestion(onFail.question.id)))).toMatchObject({
                  pmTurn: 'ended',
                  pmPassed: { reason: 'The PM stopped (failed)' }
                })
                expect(yield* waiting(onFail.work.id)).toEqual([['user-1', 'question_waiting', false]])
                expect(yield* waitingReasons(onFail.work.id)).toEqual(['The PM stopped (failed)'])

                const turnedOff = yield* run(drivenMission())
                const onOff = yield* run(workQuestion(turnedOff.missionId))

                yield* run(
                  withStore(store => store.stop(turnedOff.pm.id, 'Abandoned: the PM was turned off', 'user-1'))
                )

                expect((yield* run(questionRow(onOff.question.id)))?.pmTurn).toBe('ended')
                expect((yield* run(questionRow(onOff.question.id)))?.pmReason).toBe('The PM stopped (canceled)')
                expect(yield* run(RunService.use(service => service.getQuestion(onOff.question.id)))).toMatchObject({
                  pmTurn: 'ended',
                  pmPassed: { reason: 'The PM stopped (canceled)' }
                })
                expect(yield* waiting(onOff.work.id)).toEqual([['user-1', 'question_waiting', false]])
                expect(yield* waitingReasons(onOff.work.id)).toEqual(['The PM stopped (canceled)'])
              })
          )

          it.live(
            'opens no turn for a Question asked while its pm-mission Child Run is being paused, and tells its addressee',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const pauserPid = yield* Deferred.make<number>()
                const askWaits = yield* Deferred.make<void>()
                const ofChild = eq(runs.id, driven.child.id)

                // A pause holding the Child Run: the Question opens only after it commits, and sees it paused.
                const pausing = yield* Effect.forkChild(
                  run(
                    withDb(db =>
                      db.transaction(tx =>
                        Effect.gen(function* () {
                          const [backend] = yield* tx
                            .select({ pid: sql<number>`pg_backend_pid()` })
                            .from(runs)
                            .where(ofChild)
                            .for('no key update')

                          yield* tx
                            .update(runs)
                            .set({ pausedAt: sql`now()` })
                            .where(ofChild)
                          yield* Deferred.succeed(pauserPid, backend?.pid ?? 0)
                          yield* Deferred.await(askWaits)
                        })
                      )
                    )
                  )
                )

                const pid = yield* Deferred.await(pauserPid)
                const asking = yield* Effect.forkChild(run(workQuestion(driven.missionId)))

                yield* run(
                  withDb(db =>
                    db
                      .select({
                        blocked: sql<boolean>`exists (select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid)))`
                      })
                      .from(runs)
                      .where(ofChild)
                  )
                ).pipe(
                  Effect.repeat({ until: ([row]) => row?.blocked === true, schedule: Schedule.spaced('20 millis') })
                )
                yield* Deferred.succeed(askWaits, undefined)
                yield* Fiber.join(pausing)

                const { work, question } = yield* Fiber.join(asking)

                expect(question.pmTurn).toBeUndefined()
                expect(yield* waiting(work.id)).toEqual([['user-1', 'question_waiting', false]])
              })
          )

          /**
           * Holds `first` in a transaction until `act` waits on it, then takes `next` under a short lock_timeout. The
           * holding transaction ends before heldWhile does, however the test ends, so a failure here cannot leave the
           * Workspace's locks held for the tests after it.
           */
          const heldWhile = <A, E>(
            first: (tx: Transaction) => Effect.Effect<unknown, Error>,
            next: (tx: Transaction) => Effect.Effect<unknown, Error>,
            act: Effect.Effect<A, E>
          ) =>
            Effect.gen(function* () {
              const holderPid = yield* Deferred.make<number>()
              const takeNext = yield* Deferred.make<boolean>()

              // Detached, so interrupting the test cannot abandon the transaction before it ends.
              const holding = yield* Effect.forkDetach(
                run(
                  withDb(db =>
                    db.transaction(tx =>
                      Effect.gen(function* () {
                        const [backend] = yield* tx
                          .select({ pid: sql<number>`pg_backend_pid()` })
                          .from(runs)
                          .limit(1)

                        yield* first(tx)
                        yield* Deferred.succeed(holderPid, backend?.pid ?? 0)

                        if (yield* Deferred.await(takeNext)) {
                          yield* tx.execute(sql`set local lock_timeout = '500ms'`)
                          yield* next(tx)
                        }
                      })
                    )
                  )
                )
              )

              const endHolding = Deferred.succeed(takeNext, false).pipe(Effect.andThen(Fiber.await(holding)))

              return yield* Effect.gen(function* () {
                const pid = yield* Effect.raceFirst(
                  Deferred.await(holderPid),
                  Fiber.join(holding).pipe(
                    Effect.andThen(Effect.die(new Error('heldWhile ended its transaction before holding first')))
                  )
                )

                const acting = yield* Effect.forkChild(act)

                const blocksAct = run(
                  withDb(db =>
                    db
                      .select({
                        blocked: sql<boolean>`exists (select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid)))`
                      })
                      .from(runs)
                      .limit(1)
                  )
                ).pipe(
                  Effect.repeat({ until: ([row]) => row?.blocked === true, schedule: Schedule.spaced('20 millis') })
                )

                // While `act` waits on `first` it cannot finish, so finishing first means it never waited on it.
                const waited = yield* Effect.raceFirst(
                  Effect.as(blocksAct, true),
                  Effect.as(Fiber.await(acting), false)
                )

                if (!waited) {
                  yield* endHolding
                  yield* Fiber.join(acting)

                  return yield* Effect.die(new Error('act finished without waiting on the lock heldWhile holds'))
                }

                yield* Deferred.succeed(takeNext, true)
                yield* Fiber.join(holding)

                return yield* Fiber.join(acting)
              }).pipe(Effect.ensuring(endHolding))
            })

          it.live(
            "passes a Question while another opens in its Run, each taking the asking Run and then the PM's",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const { work, question } = yield* run(workQuestion(driven.missionId))
                const lease = driven.childLease

                // What opening a second Question does: lock the asking Run, then share the PM's Child Run.
                yield* heldWhile(
                  tx => tx.select({ id: runs.id }).from(runs).where(eq(runs.id, work.id)).for('no key update'),
                  tx => tx.select({ id: runs.id }).from(runs).where(eq(runs.id, driven.child.id)).for('share'),
                  run(withStore(store => store.passTurn(lease, { questionId: question.id, reason: 'Not mine yet.' })))
                )

                expect((yield* run(questionRow(question.id)))?.pmTurn).toBe('ended')
              })
          )

          it.live(
            "opens a Question while its PM's Child Run reads Events, each taking the Event waits lock and then the Child Run",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const work = yield* run(admitWith({ missionId: driven.missionId }))
                const lease = leaseOf(yield* run(claimRun(work.id)))

                // What registering a nextEvents read does: the Workspace's Event waits lock, then the reading Run.
                const asked = yield* heldWhile(
                  tx =>
                    tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`event_waits:${workspaceId}`}, 0))`),
                  tx => tx.select({ id: runs.id }).from(runs).where(eq(runs.id, driven.child.id)).for('no key update'),
                  run(
                    withStore(store =>
                      store.putQuestion(lease, {
                        step: 'scope',
                        prompt: 'Which scope?',
                        options: ['Narrow', 'Keep'],
                        recommended: 'Narrow',
                        recommendationReason: 'Saved carts add two weeks.',
                        deferredName: 'ask/scope'
                      })
                    )
                  )
                )

                expect(asked.pmTurn).toEqual({ level: 'mission', state: 'open' })
              })
          )

          const eventWaitsLock = (tx: Transaction) =>
            tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`event_waits:${workspaceId}`}, 0))`)

          const runLock = (runId: string) => (tx: Transaction) =>
            tx.select({ id: runs.id }).from(runs).where(eq(runs.id, runId)).for('no key update')

          it.live(
            'sets a Mission active while an Event wakes its PM Run, taking the Event waits lock before the PM Run',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission(undefined, { leasePm: true }))
                const lease = driven.pmRunLease

                if (lease === undefined) return yield* Effect.die(new Error('The PM Run holds no lease'))

                expect(
                  yield* heldWhile(
                    eventWaitsLock,
                    runLock(driven.pm.id),
                    run(withStore(store => store.activateMission(lease, { missionId: driven.missionId })))
                  )
                ).toEqual({ missionId: driven.missionId, activated: false })
              })
          )

          describe('about a Mission whose target date is at risk', () => {
            const asked = '2030-01-02'
            const offered = moveTargetDateOption('2030-01-20')

            const setMission = (
              missionOf: string,
              fields: { readonly targetDate?: string; readonly leadId?: string }
            ) => withDb(db => db.update(missions).set(fields).where(eq(missions.id, missionOf)))

            const targetDateOf = (missionOf: string) =>
              run(
                withDb(db =>
                  Effect.map(
                    db.select({ targetDate: missions.targetDate }).from(missions).where(eq(missions.id, missionOf)),
                    ([mission]) => mission?.targetDate
                  )
                )
              )

            /** A Mission's PM, which acts for the Mission's lead unless told, having asked about its target date. */
            const askedAbout = ({ deliveryOwner = lead, mayMove = true } = {}) =>
              run(
                Effect.gen(function* () {
                  yield* seedSubjects
                  yield* seedPeople

                  const driven = yield* drivenMission(deliveryOwner)

                  yield* setMission(driven.missionId, { targetDate: asked })
                  yield* withDb(db =>
                    db
                      .update(runs)
                      .set({ grantedCapabilities: ['ask', 'read_mission'] })
                      .where(eq(runs.id, driven.child.id))
                  )

                  const { questionId } = yield* withStore(store =>
                    store.openQuestion(driven.childLease, `ask_deadline:${asked}`, {
                      prompt: 'The target date is at risk. How should it go on?',
                      options: ['Cut scope', 'Keep going', ...(mayMove ? [offered] : [])],
                      recommended: 'Cut scope',
                      recommendationReason: 'Half of its Tasks fit.',
                      pm: {
                        kind: 'deadline',
                        recommendation: 'Cut scope',
                        reason: 'Half of its Tasks fit.',
                        missionId: driven.missionId,
                        deadline: { targetDate: asked, mayMove }
                      }
                    })
                  )

                  return { ...driven, questionId }
                })
              )

            type AskedAbout = Effect.Success<ReturnType<typeof askedAbout>>

            const answered = ({ questionId }: AskedAbout, value: string) =>
              withStore(store =>
                store.answerQuestion({ questionId, value, answeredByUserId: lead, idempotencyKey: createId() })
              )

            const standingOf = ({ childLease, missionId }: AskedAbout) =>
              run(withStore(store => store.missionStanding(childLease, missionId)))

            /** Moves it, with `update` as Kitman's Mission command: `refused`, or writing the date it is given. */
            const move = ({ childLease, missionId, questionId }: AskedAbout, refused?: string) =>
              Effect.gen(function* () {
                const changes: TargetDateChange[] = []

                const moved = yield* withStore(store =>
                  store.moveTargetDate(childLease, { missionId, questionId }, change =>
                    Effect.promise(() => {
                      changes.push(change)

                      return runtime.runPromise(
                        refused === undefined
                          ? setMission(change.missionId, { targetDate: change.targetDate }).pipe(Effect.as(undefined))
                          : Effect.succeed(refused)
                      )
                    })
                  )
                )

                return { moved, changes }
              })

            it.live('records the target date asked about, so a restarted PM knows it was, until the date changes', () =>
              Effect.gen(function* () {
                const driven = yield* askedAbout()

                expect(yield* run(questionRow(driven.questionId))).toMatchObject({
                  pmMissionId: driven.missionId,
                  pmTargetDate: asked,
                  pmKind: 'deadline',
                  responderPolicyJson: { eligibleMemberIds: [lead] }
                })
                expect(yield* standingOf(driven)).toMatchObject({ deadlineAsked: true })

                yield* run(answered(driven, 'Keep going'))
                expect(yield* standingOf(driven)).toMatchObject({ deadlineAsked: true })
                expect(yield* standingOf(driven)).not.toHaveProperty('unappliedMove')

                yield* run(setMission(driven.missionId, { targetDate: '2030-03-01' }))
                expect(yield* standingOf(driven)).not.toHaveProperty('deadlineAsked')
              })
            )

            it.live('counts a Question canceled before anyone answered as never asked', () =>
              Effect.gen(function* () {
                const driven = yield* askedAbout()

                yield* run(
                  withDb(db =>
                    db
                      .update(questions)
                      .set({ status: 'no_longer_needed', closedBecause: 'withdrawn' })
                      .where(eq(questions.id, driven.questionId))
                  )
                )
                expect(yield* standingOf(driven)).not.toHaveProperty('deadlineAsked')
              })
            )

            it.live('takes an answer from no agent when it may move the target date', () =>
              Effect.gen(function* () {
                const { questionId } = yield* askedAbout()

                const byAgent = withStore(store =>
                  store.answerQuestion({
                    questionId,
                    value: offered,
                    answeredByUserId: lead,
                    byAgent: true,
                    idempotencyKey: createId()
                  })
                )

                expect(yield* failure(byAgent)).toBe('HumanOnly')
              })
            )

            it.live('takes an offered option or a later date, and no other words', () =>
              Effect.gen(function* () {
                const driven = yield* askedAbout()

                for (const words of ['next month', '2030-02-30', asked, '2029-12-31'])
                  expect(yield* failure(answered(driven, words))).toBe('answer_not_offered')

                expect(yield* run(answered(driven, '2030-02-01'))).toMatchObject({ status: 'answered' })

                const fixed = yield* askedAbout({ mayMove: false })

                expect(yield* failure(answered(fixed, '2030-02-01'))).toBe('answer_not_offered')
              })
            )

            it.live("sets the target date to the answered one once, as the PM's Delivery Owner", () =>
              Effect.gen(function* () {
                const driven = yield* askedAbout()

                expect(yield* failure(move(driven))).toBe('target_date_not_answered')
                yield* run(answered(driven, offered))
                expect(yield* standingOf(driven)).toMatchObject({ unappliedMove: driven.questionId })

                expect(yield* run(move(driven))).toEqual({
                  moved: TargetDateMove.Moved({ targetDate: '2030-01-20' }),
                  changes: [
                    {
                      runId: driven.child.id,
                      workspaceId,
                      missionId: driven.missionId,
                      targetDate: '2030-01-20',
                      targetDateAsked: asked,
                      actsFor: lead
                    }
                  ]
                })
                expect(yield* targetDateOf(driven.missionId)).toBe('2030-01-20')
                expect(yield* standingOf(driven)).not.toHaveProperty('unappliedMove')

                yield* run(setMission(driven.missionId, { targetDate: '2030-04-01' }))
                expect((yield* run(move(driven))).changes).toEqual([])
                expect(yield* targetDateOf(driven.missionId)).toBe('2030-04-01')
              })
            )

            it.live(
              'shows why it was not applied on the answered Question when the update is refused, and tries no more',
              () =>
                Effect.gen(function* () {
                  const driven = yield* askedAbout()

                  yield* run(answered(driven, offered))

                  const reason = 'The Mission is archived'
                  const notMoved = TargetDateMove.NotMoved({ reason })

                  expect((yield* run(move(driven, reason))).moved).toEqual(notMoved)
                  expect(yield* run(questionRow(driven.questionId))).toMatchObject({
                    status: 'answered',
                    resolutionOutcome: `Not applied: ${reason}`
                  })
                  expect(yield* run(move(driven))).toEqual({ moved: notMoved, changes: [] })
                  expect(yield* targetDateOf(driven.missionId)).toBe(asked)

                  const standing = yield* standingOf(driven)

                  expect(standing).toMatchObject({ deadlineAsked: true })
                  expect(standing).not.toHaveProperty('unappliedMove')
                })
            )

            it.live('does not apply it once the Delivery Owner no longer leads the Mission, or its date changed', () =>
              Effect.gen(function* () {
                const led = yield* askedAbout()

                yield* run(answered(led, offered))
                yield* run(setMission(led.missionId, { leadId: visionOwner }))
                expect(yield* run(move(led))).toMatchObject({
                  moved: { reason: expect.stringContaining('no longer leads the Mission') },
                  changes: []
                })
                expect((yield* run(questionRow(led.questionId)))?.resolutionOutcome).toBe(
                  'Not applied: the person this PM acts for no longer leads the Mission, nor administers the Workspace'
                )

                const changed = yield* askedAbout()

                yield* run(answered(changed, offered))
                yield* run(setMission(changed.missionId, { targetDate: '2030-06-01' }))
                expect(yield* run(move(changed))).toMatchObject({
                  moved: { reason: expect.stringContaining('the target date changed') },
                  changes: []
                })
                expect((yield* run(questionRow(changed.questionId)))?.resolutionOutcome).toBe(
                  `Not applied: the target date changed since the PM asked, from ${asked} to 2030-06-01`
                )
                expect(yield* targetDateOf(changed.missionId)).toBe('2030-06-01')
              })
            )

            it.live("refuses another Mission's PM", () =>
              Effect.gen(function* () {
                const driven = yield* askedAbout()
                const other = yield* askedAbout()

                yield* run(answered(driven, offered))
                expect(yield* failure(move({ ...driven, childLease: other.childLease }))).toBe('not_the_pm')
                expect(yield* targetDateOf(driven.missionId)).toBe(asked)
              })
            )
          })

          const scopeQuestion = {
            step: 'scope',
            prompt: 'Which scope?',
            options: ['Narrow', 'Keep'],
            recommended: 'Narrow',
            recommendationReason: 'Saved carts add two weeks.'
          }

          it.live(
            "opens a Question while an Event wakes its PM Run, taking the Event waits lock before the PM's Runs",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const work = yield* run(admitWith({ missionId: driven.missionId }))
                const lease = leaseOf(yield* run(claimRun(work.id)))

                // What an Event's delivery to the waiting PM Run does: the Event waits lock, then the PM Run.
                const asked = yield* heldWhile(
                  eventWaitsLock,
                  runLock(driven.pm.id),
                  run(withStore(store => store.putQuestion(lease, { ...scopeQuestion, deferredName: 'ask/scope' })))
                )

                expect(asked.pmTurn).toEqual({ level: 'mission', state: 'open' })
              })
          )

          it.live(
            'opens a Question that wakes the waiting pm-mission Child Run while that Child settles, locking the PM Run before the Child',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const work = yield* run(admitWith({ missionId: driven.missionId }))
                const lease = leaseOf(yield* run(claimRun(work.id)))

                const readAsked = (after: number, wait?: true) =>
                  withStore(store =>
                    store.readEvents(driven.childLease, {
                      step: 'events',
                      types: [runQuestionAskedEvent],
                      after,
                      ...(wait === undefined
                        ? undefined
                        : {
                            wait: {
                              deferredName: 'next_events/events',
                              until: toDate(wallClockMillis() + 600_000)
                            }
                          })
                    })
                  )

                let batch = yield* run(readAsked(0))

                while (batch.more === true) batch = yield* run(readAsked(batch.cursor))

                expect(yield* run(readAsked(batch.cursor, true))).toMatchObject({ waiting: true })

                // What the Child settling does: its parent PM Run, then the Child.
                const asked = yield* heldWhile(
                  runLock(driven.pm.id),
                  runLock(driven.child.id),
                  run(withStore(store => store.putQuestion(lease, { ...scopeQuestion, deferredName: 'ask/scope' })))
                )

                expect(asked.pmTurn).toEqual({ level: 'mission', state: 'open' })
                const { deferreds } = yield* run(withStore(store => store.journal(driven.child.id)))

                // Woken by the Question's run.question_asked.
                expect(deferreds['next_events/events']).toBeDefined()
              })
          )

          it.live(
            "wakes the PM's pm-mission Child Run waiting on events.next with a Build's PM-reserved Question, which it then hands on to a person",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission(undefined, { leasePm: true }))
                const build = yield* run(admitWith({ missionId: driven.missionId }))
                const buildLease = leaseOf(yield* run(claimRun(build.id)))

                const readAsked = (lease: ProgramLease, step: string, after: number, wait?: true) =>
                  withStore(store =>
                    store.readEvents(lease, {
                      step,
                      types: [runQuestionAskedEvent],
                      correlate: { missionId: driven.missionId },
                      after,
                      steered: true,
                      ...(wait === undefined ? undefined : { wait: { deferredName: `next_events/${step}` } })
                    })
                  )

                let batch = yield* run(readAsked(driven.childLease, 'events:1', 0))

                while (batch.more === true) batch = yield* run(readAsked(driven.childLease, 'events:1', batch.cursor))

                // The Child Run waits on its Mission's Events, as pm-mission does between turns, with no Step leased.
                expect(yield* run(readAsked(driven.childLease, 'events:30', batch.cursor, true))).toMatchObject({
                  waiting: true
                })
                yield* run(withStore(store => store.suspend(driven.childLease)))

                const question = yield* run(
                  withStore(store =>
                    store.putQuestion(buildLease, {
                      step: 'standing',
                      prompt:
                        'The ChangeRequest is open, but these still stand: a review finding. Build will not land it.',
                      options: ['Taken over', 'Build again'],
                      recommended: 'Taken over',
                      recommendationReason: 'Build stopped with these unsettled, so the next step is a person’s.',
                      unattendedAuto: 'Build again',
                      deferredName: 'ask/unsettled'
                    })
                  )
                )

                expect(question.pmTurn).toEqual({ level: 'mission', state: 'open' })
                expect(
                  yield* failure(
                    withStore(store =>
                      store.answerQuestion({
                        questionId: question.id,
                        value: 'Build again',
                        answeredByUserId: 'user-1',
                        byAgent: true,
                        idempotencyKey: createId()
                      })
                    )
                  )
                ).toBe('pm_turn_open')
                expect(yield* waiting(build.id)).toEqual([])

                // Nothing but the Question woke the read.
                const { deferreds } = yield* run(withStore(store => store.journal(driven.child.id)))

                expect(deferreds['next_events/events:30']).toEqual(
                  journalSuccess({ type: nextEventsWait, payload: {} })
                )

                const turn = leaseOf(yield* run(claimRun(driven.child.id)))
                const read = yield* run(readAsked(turn, 'events:30-again', batch.cursor))

                expect(read.events.map(event => event.data.questionId)).toEqual([question.id])

                const handedToVision = yield* run(
                  withStore(store =>
                    store.handOn(turn, {
                      questionId: question.id,
                      kind: 'person_approval',
                      recommendation: 'Taken over',
                      reason: 'What still stands needs a person to settle it.'
                    })
                  )
                )

                expect(handedToVision).toMatchObject({
                  status: 'open',
                  pmTurn: { level: 'vision', state: 'open' },
                  handedOn: [
                    {
                      level: 'mission',
                      kind: 'person_approval',
                      reason: 'What still stands needs a person to settle it.'
                    }
                  ]
                })
                expect(yield* waiting(build.id)).toEqual([])

                const visionTurn = driven.pmRunLease

                expect(visionTurn).toBeDefined()

                if (visionTurn === undefined) return

                const handed = yield* run(
                  withStore(store =>
                    store.handOn(visionTurn, {
                      questionId: question.id,
                      kind: 'person_approval',
                      recommendation: 'Taken over',
                      reason: 'Only a person may approve this.'
                    })
                  )
                )

                expect(handed).toMatchObject({
                  status: 'open',
                  pmTurn: 'ended',
                  handedOn: [
                    {
                      level: 'mission',
                      kind: 'person_approval',
                      reason: 'What still stands needs a person to settle it.'
                    },
                    {
                      level: 'vision',
                      kind: 'person_approval',
                      reason: 'Only a person may approve this.'
                    }
                  ]
                })
                expect(yield* waiting(build.id)).toHaveLength(1)
              })
          )

          it.live(
            "answers an openQuestion's Question as the PM while an Event is delivered, taking the Event waits lock before the PM's Run",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const work = yield* run(admitWith({ missionId: driven.missionId }))
                const lease = leaseOf(yield* run(claimRun(work.id)))
                const opened = yield* run(withStore(store => store.openQuestion(lease, 'scope', scopeQuestion)))

                expect((yield* run(questionRow(opened.questionId)))?.pmTurn).toBe('open')

                // What an Event's delivery to the waiting pm-mission Child Run does: the Event waits lock, then the Child.
                const answered = yield* heldWhile(
                  eventWaitsLock,
                  runLock(driven.child.id),
                  run(
                    withStore(store =>
                      store.pmAnswer(driven.childLease, {
                        questionId: opened.questionId,
                        value: 'Narrow',
                        reason: 'Two weeks saved.',
                        kind: 'routine',
                        precedent: { mission: { missionId: driven.missionId, part: 'promise' } }
                      })
                    )
                  )
                )

                expect(answered).toMatchObject({ status: 'answered', answer: { value: 'Narrow' } })

                const settled = yield* run(
                  readAfter(lease, 0, { types: [questionSettledEvent], correlate: { runId: work.id } })
                )

                expect(settled.events.map(event => event.data)).toEqual([
                  expect.objectContaining({ questionId: opened.questionId, status: 'answered', by: 'pm' })
                ])
              })
          )

          it.live("tells the addressee at once of the PM's own Question, and of one in a Mission no PM drives", () =>
            Effect.gen(function* () {
              yield* run(seedSubjects)
              yield* run(seedPeople)
              const driven = yield* run(drivenMission())
              const lease = driven.childLease
              const own = yield* run(openPm(lease, driven.missionId))

              expect((yield* run(questionRow(own.questionId)))?.pmTurn).toBeNull()
              expect(yield* waiting(driven.child.id)).toEqual([[lead, 'question_waiting', false]])

              const undriven = yield* run(workQuestion(missionId))

              expect(undriven.question.pmTurn).toBeUndefined()
              expect(yield* waiting(undriven.work.id)).toEqual([['user-1', 'question_waiting', false]])
            })
          )

          it.live(
            "settles on a person's answer while the turn is open, tells nobody, and refuses the PM's later answer",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const { work, question } = yield* run(workQuestion(driven.missionId))

                const answered = yield* run(
                  withStore(store =>
                    store.answerQuestion({
                      questionId: question.id,
                      value: 'Keep',
                      answeredByUserId: 'user-1',
                      idempotencyKey: `person:${question.id}`
                    })
                  )
                )

                expect(answered).toMatchObject({ status: 'answered', pmTurn: 'ended', answer: { value: 'Keep' } })
                expect(yield* waiting(work.id)).toEqual([])

                const lease = driven.childLease

                expect(
                  yield* failure(
                    withStore(store =>
                      store.pmAnswer(lease, {
                        questionId: question.id,
                        value: 'Narrow',
                        reason: 'Late.',
                        kind: 'routine',
                        precedent: { mission: { missionId: driven.missionId, part: 'promise' } }
                      })
                    )
                  )
                ).toBe('question_not_open')
                expect(
                  yield* failure(
                    withStore(store => store.passTurn(lease, { questionId: question.id, reason: 'Late.' }))
                  )
                ).toBe('question_not_open')
                expect(yield* waiting(work.id)).toEqual([])
              })
          )

          it.live(
            "opens no turn on a Question in a private Team the PM's Delivery Owner cannot read, telling its addressee at once",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const hiddenTeam = `${id}-pm-turn-private-${createId()}`

                yield* run(
                  withDb(db =>
                    Effect.gen(function* () {
                      yield* seedTeam(db, { workspaceId, teamId: hiddenTeam, key: 'PTP' })
                      yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, hiddenTeam))
                    })
                  )
                )

                const driven = yield* run(drivenMission(lead))
                const hidden = yield* run(workQuestion(driven.missionId, { teamId: hiddenTeam }))

                expect(hidden.question.pmTurn).toBeUndefined()
                expect(yield* waiting(hidden.work.id)).toEqual([['user-1', 'question_waiting', false]])

                const shown = yield* run(workQuestion(driven.missionId))

                expect(shown.question.pmTurn).toEqual({ level: 'mission', state: 'open' })
              })
          )

          describe('the delivery settings the PM decides a release by', () => {
            let teamNumber = 0

            const deliveringTeam = (delivery: 'auto' | 'gated', releaseTrigger: 'merge' | 'manual' | null = null) =>
              Effect.gen(function* () {
                const team = `${id}-delivering-${createId()}`
                const key = `DLV${(teamNumber += 1)}`

                yield* withDb(db =>
                  Effect.gen(function* () {
                    yield* seedTeam(db, { workspaceId, teamId: team, key })
                    yield* db
                      .insert(teamDeliverySettings)
                      .values({ teamId: team, workspaceId, delivery, releaseTrigger })
                      .onConflictDoUpdate({
                        target: teamDeliverySettings.teamId,
                        set: { delivery, releaseTrigger }
                      })
                  })
                )

                return team
              })

            const settingsRead = (lease: ProgramLease, questionId: string) =>
              run(withStore(store => store.pmQuestionGrounds(lease, { questionId }))).pipe(
                Effect.map(grounds => grounds.deliverySettings)
              )

            let shippedNumber = 0

            const shippedTask = (team: string) =>
              Effect.gen(function* () {
                const taskId = `${id}-shipped-${createId()}`

                yield* withDb(db =>
                  seedTask(db, { id: taskId, workspaceId, teamId: team, key: 'SHP', number: (shippedNumber += 1) })
                )

                return taskId
              })

            const onMerge = { trigger: 'merge', layer: 'workspace' }

            it.live("are the asking Run's Team's and the Mission's, as set when the PM reads them", () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const team = yield* run(deliveringTeam('auto'))
                const { question } = yield* run(workQuestion(driven.missionId, { teamId: team }))
                const read = settingsRead(driven.childLease, question.id)

                expect(yield* read).toEqual([{ delivery: 'auto', releaseTrigger: onMerge }])

                yield* run(
                  withDb(db =>
                    db.update(missions).set({ releaseTrigger: 'manual' }).where(eq(missions.id, driven.missionId))
                  )
                )
                expect(yield* read).toEqual([
                  { delivery: 'auto', releaseTrigger: { trigger: 'manual', layer: 'mission' } }
                ])

                yield* run(
                  withDb(db =>
                    db
                      .update(teamDeliverySettings)
                      .set({ delivery: 'gated' })
                      .where(eq(teamDeliverySettings.teamId, team))
                  )
                )
                expect(yield* read).toEqual([
                  { delivery: 'gated', releaseTrigger: { trigger: 'manual', layer: 'mission' } }
                ])
              })
            )

            it.live('give no delivery mode for a Run in no Team', () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const { work, question } = yield* run(workQuestion(driven.missionId))

                yield* run(withDb(db => db.update(runs).set({ teamId: null }).where(eq(runs.id, work.id))))

                expect(yield* settingsRead(driven.childLease, question.id)).toEqual([{ releaseTrigger: onMerge }])
              })
            )

            it.live('are those of every Team a Release Set ships, for the Set and the Runs it calls', () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const automatic = yield* run(deliveringTeam('auto'))
                const gated = yield* run(deliveringTeam('gated'))
                const byHand = yield* run(deliveringTeam('auto', 'manual'))

                const repositories = [
                  {
                    repoBindingId: 'repo-api',
                    repository: 'acme/api',
                    releaseScope: {
                      tasks: [{ id: yield* run(shippedTask(automatic)) }, { id: yield* run(shippedTask(gated)) }]
                    }
                  },
                  {
                    repoBindingId: 'repo-web',
                    releaseScope: { tasks: [{ id: yield* run(shippedTask(byHand)) }, { id: 'no-such-task' }] }
                  },
                  { repoBindingId: `${id}-repo`, repository: 'acme/platform' },
                  { repoBindingId: 'no-such-repository' }
                ]

                const set = yield* run(workQuestion(driven.missionId, { teamId: automatic }))
                const deploy = yield* run(workQuestion(driven.missionId, { teamId: automatic }))

                yield* run(
                  withDb(db =>
                    Effect.gen(function* () {
                      yield* db.update(runs).set({ inputJson: { repositories } }).where(eq(runs.id, set.work.id))
                      yield* db.update(runs).set({ parentRunId: set.work.id }).where(eq(runs.id, deploy.work.id))
                    })
                  )
                )

                const expected = [
                  { delivery: 'auto', releaseTrigger: onMerge },
                  { delivery: 'auto', releaseTrigger: onMerge, repository: 'acme/api' },
                  { delivery: 'gated', releaseTrigger: onMerge, repository: 'acme/api' },
                  {
                    delivery: 'auto',
                    releaseTrigger: { trigger: 'manual', layer: 'team' },
                    repository: 'repo-web'
                  },
                  { releaseTrigger: onMerge, repository: 'repo-web' },
                  { delivery: 'gated', releaseTrigger: onMerge, repository: 'acme/platform' },
                  { releaseTrigger: onMerge, repository: 'no-such-repository' }
                ]

                for (const { question } of [set, deploy]) {
                  const read = yield* settingsRead(driven.childLease, question.id)

                  expect(read).toHaveLength(expected.length)
                  expect(read).toEqual(expect.arrayContaining(expected))
                }
              })
            )

            const giveInput = (runId: string, inputJson: JsonObject, more: Partial<typeof runs.$inferInsert> = {}) =>
              run(
                withDb(db =>
                  db
                    .update(runs)
                    .set({ inputJson, ...more })
                    .where(eq(runs.id, runId))
                )
              )

            it.live('are those of every Team a Release of one repository ships, for it and the Deploy it calls', () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const automatic = yield* run(deliveringTeam('auto'))
                const gated = yield* run(deliveringTeam('gated'))
                const release = yield* run(workQuestion(driven.missionId, { teamId: automatic }))
                const deploy = yield* run(workQuestion(driven.missionId, { teamId: automatic }))

                yield* giveInput(release.work.id, {
                  releaseScope: {
                    missionId: driven.missionId,
                    tasks: [{ id: yield* run(shippedTask(automatic)) }, { id: yield* run(shippedTask(gated)) }]
                  }
                })
                yield* giveInput(deploy.work.id, { tag: 'v1.4.0' }, { parentRunId: release.work.id })

                for (const { question } of [release, deploy])
                  expect(yield* settingsRead(driven.childLease, question.id)).toEqual([
                    { delivery: 'auto', releaseTrigger: onMerge },
                    { delivery: 'gated', releaseTrigger: onMerge }
                  ])
              })
            )

            it.live("count a private Team's Task a release leaves out, once its work may have shipped there", () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const automatic = yield* run(deliveringTeam('auto'))
                const hidden = yield* run(deliveringTeam('gated'))
                const repoBindingId = `${id}-repo`
                const listed = yield* run(shippedTask(automatic))
                const left = yield* run(shippedTask(hidden))
                const release = yield* run(workQuestion(driven.missionId, { teamId: automatic }))
                const set = yield* run(workQuestion(driven.missionId, { teamId: automatic }))
                const releaseScope = { missionId: driven.missionId, tasks: [{ id: listed }] }

                yield* run(
                  withDb(db =>
                    Effect.gen(function* () {
                      yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, hidden))
                      yield* db
                        .update(tasks)
                        .set({ missionId: driven.missionId, repoBindingId })
                        .where(inArray(tasks.id, [listed, left]))
                    })
                  )
                )
                yield* giveInput(release.work.id, { releaseScope }, { repoBindingId })
                yield* giveInput(set.work.id, {
                  repositories: [{ repoBindingId, repository: 'acme/platform', releaseScope }]
                })

                const own = { delivery: 'auto', releaseTrigger: onMerge }
                const inSet = { ...own, repository: 'acme/platform' }

                expect(yield* settingsRead(driven.childLease, release.question.id)).toEqual([own])
                expect(yield* settingsRead(driven.childLease, set.question.id)).toEqual([own, inSet])

                yield* run(withDb(db => db.update(tasks).set({ stateCategory: 'completed' }).where(eq(tasks.id, left))))

                expect(yield* settingsRead(driven.childLease, release.question.id)).toEqual([
                  own,
                  { ...own, delivery: 'gated' }
                ])
                expect(yield* settingsRead(driven.childLease, set.question.id)).toEqual([
                  own,
                  inSet,
                  { ...inSet, delivery: 'gated' }
                ])
              })
            )

            it.live("are the Set's Team's for a repository the Workspace owns that lists no Task", () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const automatic = yield* run(deliveringTeam('auto'))
                const set = yield* run(workQuestion(driven.missionId, { teamId: automatic }))
                const repoBindingId = `${id}-repo`

                yield* run(
                  withDb(db => db.update(repoBindings).set({ teamId: null }).where(eq(repoBindings.id, repoBindingId)))
                )
                yield* giveInput(set.work.id, { repositories: [{ repoBindingId, repository: 'acme/platform' }] })

                expect(yield* settingsRead(driven.childLease, set.question.id)).toEqual([
                  { delivery: 'auto', releaseTrigger: onMerge },
                  { delivery: 'auto', releaseTrigger: onMerge, repository: 'acme/platform' }
                ])
              })
            )

            it.live('come with whether the Run is a rollback', () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const { work, question } = yield* run(workQuestion(driven.missionId))

                const rollback = run(
                  withStore(store => store.pmQuestionGrounds(driven.childLease, { questionId: question.id }))
                ).pipe(Effect.map(grounds => grounds.run.rollback))

                expect(yield* rollback).toBeUndefined()
                yield* giveInput(work.id, { tag: 'v1.3.0', rollback: true })
                expect(yield* rollback).toBe(true)
              })
            )
          })

          describe("the Mission's delivery grant the PM delivers under", () => {
            const expiresAt = '2099-01-01T00:00:00.000Z'

            const granted = (grant: Partial<typeof missionDeliveryGrants.$inferInsert> = {}) =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const { question } = yield* run(workQuestion(driven.missionId))
                const grantId = createId()

                yield* run(
                  withDb(db =>
                    db.insert(missionDeliveryGrants).values({
                      id: grantId,
                      workspaceId,
                      missionId: driven.missionId,
                      ceiling: 'deploy',
                      deployTargetsJson: ['staging', 'eu/production'],
                      grantedByUserId: lead,
                      grantedAt: toDate(wallClockMillis() - 60_000),
                      ...grant
                    })
                  )
                )

                const read = run(
                  withStore(store => store.pmQuestionGrounds(driven.childLease, { questionId: question.id }))
                )

                return { missionId: driven.missionId, grantId, read }
              })

            it.live('is in the grounds while it is live, and gone once it is revoked', () =>
              Effect.gen(function* () {
                const { grantId, read } = yield* granted({ expiresAt: toDate(expiresAt) })

                expect((yield* read).deliveryGrant).toEqual({
                  id: grantId,
                  ceiling: 'deploy',
                  deployTargets: ['staging', 'eu/production'],
                  grantedBy: lead,
                  expiresAt
                })

                yield* run(
                  withDb(db =>
                    db
                      .update(missionDeliveryGrants)
                      .set({ revokedAt: toDate(wallClockMillis()), revokedReason: 'Changed my mind' })
                      .where(eq(missionDeliveryGrants.id, grantId))
                  )
                )

                expect(yield* read).not.toHaveProperty('deliveryGrant')
              })
            )

            it.live('has no expiresAt when it does not expire', () =>
              Effect.gen(function* () {
                const { grantId, read } = yield* granted({ ceiling: 'merge', deployTargetsJson: [] })

                expect((yield* read).deliveryGrant).toEqual({
                  id: grantId,
                  ceiling: 'merge',
                  deployTargets: [],
                  grantedBy: lead
                })
              })
            )

            it.live('is left out once it expired', () =>
              Effect.gen(function* () {
                const { read } = yield* granted({ expiresAt: toDate(wallClockMillis() - 1_000) })

                expect(yield* read).not.toHaveProperty('deliveryGrant')
              })
            )

            it.live.each(['completed', 'canceled'] as const)('is left out once the Mission is %s', status =>
              Effect.gen(function* () {
                const { missionId: ended, read } = yield* granted()

                yield* run(withDb(db => db.update(missions).set({ status }).where(eq(missions.id, ended))))

                expect(yield* read).not.toHaveProperty('deliveryGrant')
              })
            )

            it.live('is read without waiting for a change to it under way', () =>
              Effect.gen(function* () {
                const { grantId, read } = yield* granted()

                const during = yield* run(
                  withDb(db =>
                    db.transaction(tx =>
                      Effect.gen(function* () {
                        yield* tx
                          .update(missionDeliveryGrants)
                          .set({ revokedAt: toDate(wallClockMillis()) })
                          .where(eq(missionDeliveryGrants.id, grantId))

                        return yield* read.pipe(Effect.timeout('5 seconds'))
                      })
                    )
                  )
                )

                expect(during.deliveryGrant?.id).toBe(grantId)
              })
            )
          })

          it.live.each([
            ['guard/take-away', ['Deploy anyway', "Don't deploy"], "Don't deploy"],
            ['released/ship', ['Release', 'Not now'], 'Not now']
          ] as const)(
            'still takes the default of %s, once handed on, when nobody answers',
            ([step, options, declines]) =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const work = yield* run(admitWith({ missionId: driven.missionId }))
                const lease = leaseOf(yield* run(claimRun(work.id)))

                const question = yield* run(
                  withStore(store =>
                    store.putQuestion(lease, {
                      step,
                      prompt: 'Go on?',
                      options: [...options],
                      default: declines,
                      timeoutMillis: 3_600_000,
                      deferredName: `ask/${step}`
                    })
                  )
                )

                yield* run(
                  withStore(store =>
                    store.handOn(driven.childLease, {
                      questionId: question.id,
                      kind: 'irreversible',
                      recommendation: declines,
                      reason: "A person's to decide."
                    })
                  )
                )

                const dueAt = Date.parse(question.defaultAt ?? '')

                yield* run(withStore(store => store.answerDueDefaults(toDate(dueAt + 1_000))))

                expect((yield* run(withStore(store => store.journal(work.id)))).deferreds).toEqual({
                  [`ask/${step}`]: journalSuccess(declines)
                })
              })
          )

          it.live(
            'passes the turn to whom it would have gone, and hands one on, keeping handed_on_by_run_id after the PM restarts',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const lease = driven.childLease
                const passed = yield* run(workQuestion(driven.missionId))

                const refusal = 'Passed: Kitman refused its answer: answer_not_accepted: Expected a number'

                const passedQuestion = yield* run(
                  withStore(store => store.passTurn(lease, { questionId: passed.question.id, reason: refusal }))
                )

                expect(passedQuestion).toMatchObject({
                  pmTurn: 'ended',
                  pmPassed: { reason: refusal }
                })
                expect(yield* run(questionRow(passed.question.id))).toMatchObject({
                  pmTurn: 'ended',
                  pmTurnEndedAt: expect.any(Date),
                  pmKind: null,
                  pmReason: refusal
                })
                expect(yield* waiting(passed.work.id)).toEqual([['user-1', 'question_waiting', false]])
                expect(yield* waitingReasons(passed.work.id)).toEqual([refusal])

                const passAgainError = yield* run(
                  Effect.flip(
                    withStore(store => store.passTurn(lease, { questionId: passed.question.id, reason: 'Again.' }))
                  )
                )

                expect(passAgainError).toMatchObject({
                  code: 'pm_turn_not_open',
                  message: expect.stringContaining(refusal)
                })
                expect(
                  yield* failure(
                    withStore(store =>
                      store.answerQuestion({
                        questionId: passed.question.id,
                        value: 'Narrow',
                        answeredByUserId: 'user-1',
                        byAgent: true,
                        idempotencyKey: 'delegated'
                      })
                    )
                  )
                ).toBe('pm_turn_open')

                const handed = yield* run(workQuestion(driven.missionId))

                // No Vision PM on: hand-on goes straight to the person.
                yield* run(
                  withDb(db => db.update(visions).set({ pmRunId: null }).where(eq(visions.id, driven.visionId)))
                )

                const handedOn = yield* run(
                  withStore(store =>
                    store.handOn(lease, {
                      questionId: handed.question.id,
                      kind: 'mission_scope',
                      recommendation: 'Narrow',
                      reason: 'Two weeks saved.'
                    })
                  )
                )

                expect(handedOn).toMatchObject({
                  status: 'open',
                  pmTurn: 'ended',
                  pm: {
                    kind: 'mission_scope',
                    recommendation: 'Narrow',
                    reason: 'Two weeks saved.',
                    handedOnByRunId: driven.child.id
                  },
                  responderPolicy: { eligibleMemberIds: [lead, 'user-1'] }
                })
                expect((yield* run(questionRow(handed.question.id)))?.pmTurnEndedAt).toBeInstanceOf(Date)
                expect(yield* waiting(handed.work.id)).toEqual([[lead, 'question_waiting', false]])

                yield* run(withStore(store => store.stop(driven.pm.id, 'Abandoned: the PM was turned off', 'user-1')))

                const again = yield* run(admitWith({ visionId: driven.visionId }))

                yield* run(
                  withDb(db =>
                    Effect.gen(function* () {
                      yield* db.insert(pmRuns).values({
                        runId: again.id,
                        workspaceId,
                        visionId: driven.visionId,
                        startedBy: 'user-1',
                        idempotencyKey: again.id
                      })
                      yield* db.update(visions).set({ pmRunId: again.id }).where(eq(visions.id, driven.visionId))
                    })
                  )
                )

                expect(yield* run(questionRow(handed.question.id))).toMatchObject({
                  handedOnByRunId: driven.child.id,
                  pmKind: 'mission_scope'
                })
                expect(yield* waiting(handed.work.id)).toEqual([[lead, 'question_waiting', false]])
              })
          )

          it.live(
            'lets the addressee of an answered pmAsk or handed-on Question rate and re-rate it theirs to decide, and refuses anyone else and a work Question',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission(undefined, { leasePm: true }))
                const pmRunLease = driven.pmRunLease

                expect(pmRunLease).toBeDefined()

                if (pmRunLease === undefined) return

                const asked = yield* run(openPm(pmRunLease, driven.missionId))
                const handed = yield* run(workQuestion(driven.missionId))

                yield* run(
                  withStore(store =>
                    store.handOn(driven.childLease, {
                      questionId: handed.question.id,
                      kind: 'mission_scope',
                      recommendation: 'Narrow',
                      reason: 'Two weeks saved.'
                    })
                  )
                )

                yield* run(
                  withStore(store =>
                    store.handOn(pmRunLease, {
                      questionId: handed.question.id,
                      kind: 'mission_scope',
                      recommendation: 'Narrow',
                      reason: 'Needs a person to change scope.'
                    })
                  )
                )

                const rate = (questionId: string, userId: string, mine: boolean) =>
                  withStore(store => store.rateQuestion({ questionId, userId, mine }))

                expect(yield* failure(rate(asked.questionId, lead, true))).toBe('question_not_answered')

                for (const questionId of [asked.questionId, handed.question.id])
                  yield* run(
                    withStore(store =>
                      store.answerQuestion({
                        questionId,
                        value: 'Narrow',
                        answeredByUserId: lead,
                        idempotencyKey: createId()
                      })
                    )
                  )

                const ratingsOf = (person: string) =>
                  run(
                    Effect.flatMap(InboxQueries, inbox =>
                      inbox.items({ workspaceId, userId: UserId.make(person), filter: 'inbox' })
                    )
                  ).pipe(
                    Effect.map(items =>
                      items.flatMap(item =>
                        item.notifications.some(notice => notice.kind === 'question_rating') &&
                        [asked.runId, handed.work.id].includes(item.subject.id)
                          ? [[item.subject.id, item.action]]
                          : []
                      )
                    )
                  )

                const toRate = [
                  [asked.runId, undefined],
                  [handed.work.id, undefined]
                ]

                expect(yield* ratingsOf(lead)).toEqual(expect.arrayContaining(toRate))
                expect(yield* ratingsOf('user-1')).toEqual([])
                expect(yield* waiting(handed.work.id)).toEqual([[lead, 'question_waiting', true]])

                for (const questionId of [asked.questionId, handed.question.id]) {
                  expect((yield* run(rate(questionId, lead, true))).pm).toMatchObject({ mine: true })
                  expect((yield* run(rate(questionId, lead, false))).pm).toMatchObject({ mine: false })
                  expect((yield* run(questionRow(questionId)))?.pmRatedMine).toBe(false)
                  expect(yield* failure(rate(questionId, visionOwner, true))).toBe('question_rating_not_addressee')
                  expect(yield* failure(rate(questionId, 'user-1', true))).toBe('question_rating_not_addressee')
                }

                expect(yield* ratingsOf(lead)).toHaveLength(toRate.length)

                const work = yield* run(admitWith({ missionId }))
                const workLease = leaseOf(yield* run(claimRun(work.id)))

                const plain = yield* run(
                  withStore(store =>
                    store.putQuestion(workLease, {
                      step: 'deploy',
                      prompt: 'Deploy now?',
                      options: ['Yes', 'No'],
                      recommended: 'Yes',
                      recommendationReason: 'Checks passed.',
                      deferredName: 'ask/deploy',
                      to: lead
                    })
                  )
                )

                yield* run(
                  withStore(store =>
                    store.answerQuestion({
                      questionId: plain.id,
                      value: 'Yes',
                      answeredByUserId: lead,
                      idempotencyKey: createId()
                    })
                  )
                )

                expect(yield* failure(rate(plain.id, lead, true))).toBe('question_not_pm_interruption')
                expect((yield* run(questionRow(plain.id)))?.pmRatedMine).toBeNull()
                expect((yield* noticesOf(work.id)).map(([, kind]) => kind)).not.toContain('question_rating')
              })
          )

          it.live(
            "hands on a Child Run's Question to its Mission's lead though the Child Run names no Mission of its own",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission(undefined, { leasePm: true }))
                const work = yield* run(admitWith({ missionId: driven.missionId }))
                const nested = yield* run(admitWith({}))

                yield* run(withDb(db => db.update(runs).set({ parentRunId: work.id }).where(eq(runs.id, nested.id))))

                const nestedLease = yield* pmLease(nested.id)

                const asked = yield* run(
                  withStore(store => store.putQuestion(nestedLease, { ...scopeQuestion, deferredName: 'ask/scope' }))
                )

                expect(asked.pmTurn).toEqual({ level: 'mission', state: 'open' })

                yield* run(
                  withStore(store =>
                    store.handOn(driven.childLease, {
                      questionId: asked.id,
                      kind: 'mission_scope',
                      recommendation: 'Narrow',
                      reason: 'Two weeks saved.'
                    })
                  )
                )

                const visionTurn = driven.pmRunLease

                expect(visionTurn).toBeDefined()

                if (visionTurn === undefined) return

                const handedOn = yield* run(
                  withStore(store =>
                    store.handOn(visionTurn, {
                      questionId: asked.id,
                      kind: 'mission_scope',
                      recommendation: 'Narrow',
                      reason: 'Scope change goes to lead.'
                    })
                  )
                )

                expect(handedOn.responderPolicy.eligibleMemberIds[0]).toBe(lead)
                expect(yield* waiting(nested.id)).toEqual([[lead, 'question_waiting', false]])
              })
          )

          it.live(
            "ends a PM's turn the PM leaves unanswered past its limit, telling the addressee, and a person then answers",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const { work, question } = yield* run(workQuestion(driven.missionId))

                expect(question.pmTurn).toEqual({ level: 'mission', state: 'open' })
                expect(yield* waiting(work.id)).toEqual([])

                yield* run(readAfter(driven.childLease, 0, { types: [runQuestionAskedEvent] }))
                const readAt = (yield* run(questionRow(question.id)))?.pmTurnReadAt

                expect(readAt).toBeInstanceOf(Date)

                // The shortest of the turns found open in production, with the PM still running.
                const tenHoursLater = toDate((readAt?.getTime() ?? 0) + 10 * 60 * 60_000)

                yield* run(withStore(store => store.answerDueDefaults(tenHoursLater)))

                const lapseReason = `The PM did not decide it within ${pmTurnLimitMillis / 60_000} minutes of reading it`

                expect(yield* run(questionRow(question.id))).toMatchObject({
                  pmTurn: 'ended',
                  pmTurnEndedAt: tenHoursLater,
                  pmReason: lapseReason
                })
                expect(yield* run(RunService.use(service => service.getQuestion(question.id)))).toMatchObject({
                  pmTurn: 'ended',
                  pmPassed: { reason: lapseReason, lapsedAt: tenHoursLater.toISOString() }
                })
                expect(yield* waiting(work.id)).toEqual([['user-1', 'question_waiting', false]])
                expect(yield* waitingReasons(work.id)).toEqual([lapseReason])

                const answered = yield* run(
                  withStore(store =>
                    store.answerQuestion({
                      questionId: question.id,
                      value: 'Keep',
                      answeredByUserId: 'user-1',
                      idempotencyKey: `person:${question.id}`
                    })
                  )
                )

                expect(answered).toMatchObject({ status: 'answered', answer: { value: 'Keep' } })
              })
          )

          it.live(
            'keeps the turn on a Question asked while the PM was busy past its limit, so the PM answers it once it reads run.question_asked',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const { work, question } = yield* run(workQuestion(driven.missionId))

                expect(question.pmTurn).toEqual({ level: 'mission', state: 'open' })

                // The PM is busy on another decision longer than a turn's limit, and has not read the Question's Event.
                const busyUntil = toDate(Date.parse(question.createdAt) + pmTurnLimitMillis + 5 * 60_000)

                yield* run(withStore(store => store.answerDueDefaults(busyUntil)))

                const asked = yield* run(readAfter(driven.childLease, 0, { types: [runQuestionAskedEvent] }))

                expect(asked.events.map(event => event.data.questionId)).toContain(question.id)

                const answered = yield* run(
                  withStore(store =>
                    store.pmAnswer(driven.childLease, {
                      questionId: question.id,
                      value: 'Narrow',
                      reason: 'Two weeks saved.',
                      kind: 'routine',
                      precedent: { mission: { missionId: driven.missionId, part: 'promise' } }
                    })
                  )
                )

                expect(answered).toMatchObject({ status: 'answered', answer: { value: 'Narrow' } })
                expect(yield* waiting(work.id)).toEqual([])
              })
          )

          it.live(
            'ends the turns a pm-mission Child Run holds as the PM releases its Mission, telling each addressee',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission(undefined, { leasePm: true }))
                const { work, question } = yield* run(workQuestion(driven.missionId))
                const lease = driven.pmRunLease

                expect(yield* waiting(work.id)).toEqual([])
                expect(lease).toBeDefined()

                if (lease === undefined) return

                expect(
                  yield* run(
                    withStore(store =>
                      store.releaseMissionPm(lease, { missionId: driven.missionId, childRunId: driven.child.id })
                    )
                  )
                ).toEqual({ released: true })
                expect((yield* run(questionRow(question.id)))?.pmTurn).toBe('ended')
                expect((yield* run(questionRow(question.id)))?.pmReason).toBe('The PM released the Mission')
                expect(yield* run(RunService.use(service => service.getQuestion(question.id)))).toMatchObject({
                  pmTurn: 'ended',
                  pmPassed: { reason: 'The PM released the Mission' }
                })
                expect(yield* waiting(work.id)).toEqual([['user-1', 'question_waiting', false]])
                expect(yield* waitingReasons(work.id)).toEqual(['The PM released the Mission'])
              })
          )

          it.live(
            "opens a PM turn on an agent's mid-Step Question (askFromStep), keeps it unread while the PM is busy past its limit, and lets the PM answer once it reads run.question_asked",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const secret = `${id}-pm-step-secret`
                const work = yield* run(admitWith({ missionId: driven.missionId }))
                const workLease = leaseOf(yield* run(claimRun(work.id)))

                yield* run(launchStep(workLease, 'implement'))
                yield* run(withStore(store => store.suspend(workLease)))
                const claimed = yield* run(claimStepOf(work.id))

                const credential = mintStepCredential(secret, {
                  stepAttemptId: claimed.attempt.id,
                  leaseId: claimed.unit.leaseId ?? '',
                  fencingToken: claimed.unit.fencingToken ?? ''
                })

                const asked = yield* run(
                  RunService.use(service =>
                    service.askFromStep === undefined
                      ? Effect.die('askFromStep is not available')
                      : service.askFromStep({
                          attemptId: claimed.attempt.id,
                          credential,
                          secret,
                          prompt: 'Which retry rule should the handler use?',
                          options: ['Exponential backoff', 'Fixed delay'],
                          recommended: 'Exponential backoff',
                          recommendationReason: 'Avoids thundering herds.'
                        })
                  )
                )

                expect(asked.pmTurn).toEqual({ level: 'mission', state: 'open' })
                expect(yield* run(questionRow(asked.id))).toMatchObject({
                  pmTurn: 'open',
                  pmTurnRunId: driven.child.id,
                  pmTurnReadAt: null
                })
                expect(yield* waiting(work.id)).toEqual([])

                // The PM is busy longer than a turn's limit before reading run.question_asked.
                const busyUntil = toDate(Date.parse(asked.createdAt) + pmTurnLimitMillis + 5 * 60_000)

                yield* run(withStore(store => store.answerDueDefaults(busyUntil)))
                expect((yield* run(questionRow(asked.id)))?.pmTurn).toBe('open')

                const eventsBatch = yield* run(readAfter(driven.childLease, 0, { types: [runQuestionAskedEvent] }))

                expect(eventsBatch.events.map(event => event.data.questionId)).toContain(asked.id)
                expect((yield* run(questionRow(asked.id)))?.pmTurnReadAt).toBeInstanceOf(Date)

                const answered = yield* run(
                  withStore(store =>
                    store.pmAnswer(driven.childLease, {
                      questionId: asked.id,
                      value: 'Exponential backoff',
                      reason: 'Matches our retry policy.',
                      kind: 'routine',
                      precedent: { mission: { missionId: driven.missionId, part: 'promise' } }
                    })
                  )
                )

                expect(answered).toMatchObject({
                  status: 'answered',
                  pmTurn: 'ended',
                  pmAnswer: { answeredByRunId: driven.child.id, reason: 'Matches our retry policy.' },
                  answer: { value: 'Exponential backoff', answeredByAgent: 'pm' }
                })
                expect(yield* waiting(work.id)).toEqual([])

                // A human-only agent Question opens no PM turn and notifies the addressee immediately.
                const humanOnly = yield* run(
                  RunService.use(service =>
                    service.askFromStep === undefined
                      ? Effect.die('askFromStep is not available')
                      : service.askFromStep({
                          attemptId: claimed.attempt.id,
                          credential,
                          secret,
                          prompt: 'Approve production cutover?',
                          options: ['Approve', 'Hold'],
                          recommended: 'Hold',
                          recommendationReason: 'Human sign-off required.',
                          humanOnly: true
                        })
                  )
                )

                expect(humanOnly.pmTurn).toBeUndefined()
                expect(yield* waiting(work.id)).toEqual([['user-1', 'question_waiting', false]])
              })
          )

          /** Has the Run's agent running a Step, from which it asks Questions and submits its Output. */
          const askingStep = (runId: string, lease: ProgramLease) =>
            Effect.gen(function* () {
              const secret = `${id}-pm-own-step-secret`

              yield* run(launchStep(lease, 'shape'))
              yield* run(withStore(store => store.suspend(lease)))
              const claimed = yield* run(claimStepOf(runId))

              const step = {
                attemptId: claimed.attempt.id,
                credential: mintStepCredential(secret, {
                  stepAttemptId: claimed.attempt.id,
                  leaseId: claimed.unit.leaseId ?? '',
                  fencingToken: claimed.unit.fencingToken ?? ''
                }),
                secret
              }

              const ask = (question: StepQuestion) =>
                run(
                  RunService.use(
                    service =>
                      service.askFromStep?.({ ...step, ...question }) ?? Effect.die('askFromStep is not available')
                  )
                )

              const submitInvalid = run(
                RunService.use(
                  service =>
                    service.submitStepOutput?.({ ...step, output: {} }) ??
                    Effect.die('submitStepOutput is not available')
                )
              )

              return {
                ask: ask({
                  prompt: 'Which failures matter most?',
                  options: ['The failing deploys', 'The flaky checks'],
                  freeText: true,
                  recommended: 'The failing deploys',
                  recommendationReason: 'They hold back every release.'
                }),
                askForInformation: ask({
                  prompt: 'What is the deploy secret called?',
                  informationOnly: true,
                  recommendationReason: 'Only a person knows its name.'
                }),
                /** Submits invalid Outputs until Kitman puts its own Question about them. */
                refuseOutputs: Effect.gen(function* () {
                  yield* run(
                    RunService.use(
                      service =>
                        service.recordStepBrief?.({
                          attemptId: step.attemptId,
                          brief: {
                            stepAttemptId: step.attemptId,
                            harness: 'pi',
                            prompt: 'Shape',
                            outputSchema: {
                              type: 'object',
                              required: ['summary'],
                              properties: { summary: { type: 'string' } }
                            }
                          }
                        }) ?? Effect.die('recordStepBrief is not available')
                    )
                  )
                  expect(yield* submitInvalid).toMatchObject({ status: 'rejected' })
                  expect(yield* submitInvalid).toMatchObject({ status: 'parked' })
                }),
                read: (questionId: string) =>
                  run(
                    RunService.use(
                      service =>
                        service.stepQuestion?.({ ...step, questionId }) ?? Effect.die('stepQuestion is not available')
                    )
                  )
              }
            })

          /** Has a Schedule, not a person, start the Run. */
          const unattend = (runId: string) =>
            withDb(db =>
              db
                .update(runs)
                .set({ triggerJson: sql`jsonb_set(${runs.triggerJson}, '{event}', '"schedule.due"')` })
                .where(eq(runs.id, runId))
            )

          const interruptionsOf = (visionId: string) =>
            run(
              withStore(store => store.showPm({ workspaceId, subject: { kind: 'vision', id: visionId } })).pipe(
                Effect.map(shown => shown.interruptions)
              )
            )

          it.live(
            'counts a Question a PM Run or its Child Run asks from its own Step as a PM interruption the person who answered it rates, but not one the PM answered for a work Run',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission(undefined, { leasePm: true }))
                const pmRunLease = driven.pmRunLease

                if (pmRunLease === undefined) return yield* Effect.die('the PM Run was not leased')

                const words = 'Fix the failing deploys first, then the flaky checks.'
                const interruptions = interruptionsOf(driven.visionId)

                const answeredFromStep = (runId: string, lease: ProgramLease) =>
                  Effect.gen(function* () {
                    const step = yield* askingStep(runId, lease)
                    const asked = yield* step.ask

                    yield* run(
                      withStore(store =>
                        store.answerQuestion({
                          questionId: asked.id,
                          value: words,
                          answeredByUserId: lead,
                          idempotencyKey: createId()
                        })
                      )
                    )

                    expect((yield* step.read(asked.id)).answer).toMatchObject({ value: words, answeredByUserId: lead })
                    expect((yield* noticesOf(runId)).filter(([, kind]) => kind === 'question_rating')).toEqual([
                      [lead, 'question_rating', false]
                    ])

                    return asked.id
                  })

                const work = yield* run(workQuestion(driven.missionId))

                yield* run(
                  withStore(store =>
                    store.pmAnswer(driven.childLease, {
                      questionId: work.question.id,
                      value: 'Narrow',
                      reason: 'Saved carts can wait.',
                      kind: 'routine',
                      precedent: { mission: { missionId: driven.missionId, part: 'promise' } }
                    })
                  )
                )
                expect(yield* interruptions).toEqual({ asked: 0, rated: 0, mine: 0 })

                const fromPmRun = yield* answeredFromStep(driven.pm.id, pmRunLease)
                const fromChildRun = yield* answeredFromStep(driven.child.id, driven.childLease)

                expect(yield* interruptions).toEqual({ asked: 2, rated: 0, mine: 0 })

                expect(
                  yield* failure(
                    withStore(store => store.rateQuestion({ questionId: fromPmRun, userId: 'user-1', mine: true }))
                  )
                ).toBe('question_rating_not_addressee')

                yield* run(withStore(store => store.rateQuestion({ questionId: fromPmRun, userId: lead, mine: true })))
                yield* run(
                  withStore(store => store.rateQuestion({ questionId: fromChildRun, userId: lead, mine: false }))
                )
                expect(yield* interruptions).toEqual({ asked: 2, rated: 2, mine: 1 })
              })
          )

          it.live(
            'counts a Question a PM asks again from its Step once, and none whose default is taken with nobody asked',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission(undefined, { leasePm: true }))
                const pmRunLease = driven.pmRunLease

                if (pmRunLease === undefined) return yield* Effect.die('the PM Run was not leased')

                const attended = yield* askingStep(driven.child.id, driven.childLease)
                const replaced = yield* attended.ask

                yield* attended.ask
                expect((yield* attended.read(replaced.id)).status).toBe('no_longer_needed')
                expect(yield* interruptionsOf(driven.visionId)).toEqual({ asked: 1, rated: 0, mine: 0 })

                yield* run(unattend(driven.pm.id))
                const unattended = yield* askingStep(driven.pm.id, pmRunLease)

                expect((yield* unattended.ask).answer).toMatchObject({ value: 'The failing deploys', byDefault: true })
                expect(yield* interruptionsOf(driven.visionId)).toEqual({ asked: 1, rated: 0, mine: 0 })
              })
          )

          it.live('keeps a Question that reached a person counted when one that counts for nothing replaces it', () =>
            Effect.gen(function* () {
              yield* run(seedSubjects)
              yield* run(seedPeople)
              const driven = yield* run(drivenMission(undefined, { leasePm: true }))
              const pmRunLease = driven.pmRunLease

              if (pmRunLease === undefined) return yield* Effect.die('the PM Run was not leased')

              const refused = yield* askingStep(driven.child.id, driven.childLease)
              const askedBeforeRefusal = yield* refused.ask

              yield* refused.refuseOutputs
              expect((yield* refused.read(askedBeforeRefusal.id)).status).toBe('no_longer_needed')
              expect(yield* interruptionsOf(driven.visionId)).toEqual({ asked: 1, rated: 0, mine: 0 })

              yield* run(unattend(driven.pm.id))
              const unattended = yield* askingStep(driven.pm.id, pmRunLease)
              const waited = yield* unattended.askForInformation

              expect(waited.status).toBe('open')
              expect((yield* unattended.ask).answer).toMatchObject({ byDefault: true })
              expect((yield* unattended.read(waited.id)).status).toBe('no_longer_needed')
              expect(yield* interruptionsOf(driven.visionId)).toEqual({ asked: 2, rated: 0, mine: 0 })
            })
          )

          it.live(
            "counts neither Kitman's own Question about a PM Step's refused Outputs nor a work Run's agent's",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())

                yield* (yield* askingStep(driven.child.id, driven.childLease)).refuseOutputs
                expect(yield* interruptionsOf(driven.visionId)).toEqual({ asked: 0, rated: 0, mine: 0 })

                const work = yield* run(admitWith({ missionId: driven.missionId }))
                const asked = yield* (yield* askingStep(work.id, leaseOf(yield* run(claimRun(work.id))))).ask

                yield* run(
                  withStore(store =>
                    store.answerQuestion({
                      questionId: asked.id,
                      value: 'The flaky checks',
                      answeredByUserId: lead,
                      idempotencyKey: createId()
                    })
                  )
                )
                expect(asked.askedByPm).toBeUndefined()
                expect(
                  yield* failure(
                    withStore(store => store.rateQuestion({ questionId: asked.id, userId: lead, mine: true }))
                  )
                ).toBe('question_not_pm_interruption')
                expect(yield* interruptionsOf(driven.visionId)).toEqual({ asked: 0, rated: 0, mine: 0 })
              })
          )

          it.live(
            'opens a PM turn on a Step Question parked by submitStepOutput after two refused Outputs in a driven Mission',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const secret = `${id}-pm-output-secret`
                const work = yield* run(admitWith({ missionId: driven.missionId }))
                const workLease = leaseOf(yield* run(claimRun(work.id)))

                yield* run(launchStep(workLease, 'implement'))
                yield* run(withStore(store => store.suspend(workLease)))
                const claimed = yield* run(claimStepOf(work.id))

                const credential = mintStepCredential(secret, {
                  stepAttemptId: claimed.attempt.id,
                  leaseId: claimed.unit.leaseId ?? '',
                  fencingToken: claimed.unit.fencingToken ?? ''
                })

                yield* run(
                  RunService.use(
                    service =>
                      service.recordStepBrief?.({
                        attemptId: claimed.attempt.id,
                        brief: {
                          stepAttemptId: claimed.attempt.id,
                          harness: 'pi',
                          prompt: 'Implement',
                          outputSchema: {
                            type: 'object',
                            required: ['summary'],
                            properties: { summary: { type: 'string' } }
                          }
                        }
                      }) ?? Effect.die('recordStepBrief is not available')
                  )
                )

                const submitInvalid = () =>
                  run(
                    RunService.use(service =>
                      service.submitStepOutput === undefined
                        ? Effect.die('submitStepOutput is not available')
                        : service.submitStepOutput({
                            attemptId: claimed.attempt.id,
                            credential,
                            secret,
                            output: {}
                          })
                    )
                  )

                expect(yield* submitInvalid()).toMatchObject({ status: 'rejected' })
                const parked = yield* submitInvalid()

                expect(parked).toMatchObject({
                  status: 'parked',
                  question: { pmTurn: { level: 'mission', state: 'open' } }
                })

                if (parked.status !== 'parked') return

                expect(yield* run(questionRow(parked.question.id))).toMatchObject({
                  pmTurn: 'open',
                  pmTurnRunId: driven.child.id,
                  pmTurnReadAt: null
                })
                expect(yield* waiting(work.id)).toEqual([])

                yield* run(readAfter(driven.childLease, 0, { types: [runQuestionAskedEvent] }))
                expect((yield* run(questionRow(parked.question.id)))?.pmTurnReadAt).toBeInstanceOf(Date)

                const answered = yield* run(
                  withStore(store =>
                    store.pmAnswer(driven.childLease, {
                      questionId: parked.question.id,
                      value: 'Include the required summary field and resubmit.',
                      reason: 'Standard schema repair.',
                      kind: 'routine',
                      precedent: { mission: { missionId: driven.missionId, part: 'promise' } }
                    })
                  )
                )

                expect(answered).toMatchObject({ status: 'answered', pmTurn: 'ended' })
              })
          )

          it.live(
            'marks read PM turns in its own transaction ordered by Question id without holding Event waits, and orders askFromStep and answerQuestion locks',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const first = yield* run(workQuestion(driven.missionId))
                const second = yield* run(workQuestion(driven.missionId))

                const [lowId, highId] =
                  first.question.id < second.question.id
                    ? [first.question.id, second.question.id]
                    : [second.question.id, first.question.id]

                const questionLock = (questionId: string) => (tx: Transaction) =>
                  tx.select({ id: questions.id }).from(questions).where(eq(questions.id, questionId)).for('update')

                const readWithWait = withStore(store =>
                  store.readEvents(driven.childLease, {
                    step: 'events',
                    types: [runQuestionAskedEvent],
                    after: 0,
                    wait: {
                      deferredName: 'next_events/events',
                      until: toDate(wallClockMillis() + 600_000)
                    }
                  })
                )

                // startReadPmTurnsIn locks questions in ascending id order, matching endPmTurnsHeldByIn / endLapsedPmTurnsIn.
                yield* heldWhile(questionLock(lowId), questionLock(highId), run(readWithWait))

                expect((yield* run(questionRow(lowId)))?.pmTurnReadAt).toBeInstanceOf(Date)
                expect((yield* run(questionRow(highId)))?.pmTurnReadAt).toBeInstanceOf(Date)

                // readEvents marks read PM turns after releasing Event waits, so holding a Question then taking Event waits never deadlocks.
                const third = yield* run(workQuestion(driven.missionId))

                yield* heldWhile(questionLock(third.question.id), eventWaitsLock, run(readWithWait))
                expect((yield* run(questionRow(third.question.id)))?.pmTurnReadAt).toBeInstanceOf(Date)

                // answerQuestion on an openQuestion takes Event waits before the asking Run and Question.
                const openWork = yield* run(admitWith({ missionId: driven.missionId }))
                const openLease = leaseOf(yield* run(claimRun(openWork.id)))
                const opened = yield* run(withStore(store => store.openQuestion(openLease, 'scope', scopeQuestion)))

                yield* heldWhile(
                  eventWaitsLock,
                  runLock(openWork.id),
                  run(
                    withStore(store =>
                      store.answerQuestion({
                        questionId: opened.questionId,
                        value: 'Narrow',
                        answeredByUserId: 'user-1',
                        idempotencyKey: `lock-order:${opened.questionId}`
                      })
                    )
                  )
                )

                // askFromStep in a driven Mission takes Event waits before locking the pm-mission Child Run.
                const secret = `${id}-pm-lock-secret`
                const stepWork = yield* run(admitWith({ missionId: driven.missionId }))
                const stepWorkLease = leaseOf(yield* run(claimRun(stepWork.id)))

                yield* run(launchStep(stepWorkLease, 'implement'))
                yield* run(withStore(store => store.suspend(stepWorkLease)))
                const claimed = yield* run(claimStepOf(stepWork.id))

                const credential = mintStepCredential(secret, {
                  stepAttemptId: claimed.attempt.id,
                  leaseId: claimed.unit.leaseId ?? '',
                  fencingToken: claimed.unit.fencingToken ?? ''
                })

                const stepAsked = yield* heldWhile(
                  eventWaitsLock,
                  runLock(driven.child.id),
                  run(
                    RunService.use(service =>
                      service.askFromStep === undefined
                        ? Effect.die('askFromStep is not available')
                        : service.askFromStep({
                            attemptId: claimed.attempt.id,
                            credential,
                            secret,
                            prompt: 'Which scope for step?',
                            options: ['Narrow', 'Keep'],
                            recommended: 'Narrow',
                            recommendationReason: 'Faster.'
                          })
                    )
                  )
                )

                expect(stepAsked.pmTurn).toEqual({ level: 'mission', state: 'open' })
              })
          )
        })
      })

      describe('recoverRun', () => {
        const reason = 'The PM recovered this Run: nothing was moving it'
        const person = { actorType: 'human' as const, actorId: 'user-1' }

        /** A Run of the Mission whose program suspended with nothing open, so Kitman reported it idle. */
        const idleOf = (runId: string) =>
          Effect.flatMap(claimRun(runId), claimed => withStore(store => store.suspend(leaseOf(claimed))))

        /** The Mission's driving Child Run of a PM of its Vision, leased. */
        const drivingPm = Effect.gen(function* () {
          const { child } = yield* earlierPm

          yield* withDb(db => db.update(missions).set({ pmChildRunId: child.id }).where(eq(missions.id, missionId)))

          return { child, lease: leaseOf(yield* claimRun(child.id)) }
        })

        const recoverWith = (lease: ProgramLease, runId: string, of = missionId) =>
          withStore(store => store.recoverRun(lease, { missionId: of, runId, reason }))

        it.live('lets the PM stop a Run that is idle now, and leaves one that settled or moves again', () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const idle = yield* run(admitWith({ missionId }))

            yield* run(idleOf(idle.id))

            const { lease } = yield* run(drivingPm)

            const stop = (runId: string, of = missionId) =>
              withStore(store => store.stopIdleRun(lease, { missionId: of, runId, reason: 'Nothing moves it' }))

            expect(yield* run(stop(idle.id))).toEqual({ outcome: 'stopped' })
            expect(yield* run(stop(idle.id))).toEqual({ outcome: 'settled' })
            expect(
              yield* run(
                withDb(db =>
                  db.select({ status: runs.status, reason: runs.failureSummary }).from(runs).where(eq(runs.id, idle.id))
                )
              )
            ).toEqual([{ status: 'canceled', reason: 'Nothing moves it' }])

            const moving = yield* run(admitWith({ missionId }))

            expect(yield* run(stop(moving.id))).toEqual({ outcome: 'moving' })
            expect(yield* failure(stop(moving.id, `${missionId}-other`))).toBe('not_found')
          })
        )

        it.live(
          'recovers an idle Run of the Mission once as its driving Child Run, and a later PM reads that from the Run record',
          () =>
            Effect.gen(function* () {
              yield* run(seedSubjects)
              const target = yield* run(admitWith({ missionId }))

              yield* run(idleOf(target.id))

              const first = yield* run(drivingPm)

              expect(yield* run(recoverWith(first.lease, target.id))).toEqual({ outcome: 'recovered' })
              // A run.idle read late, after the recovery left the Run moving, is not handed on.
              expect(yield* run(recoverWith(first.lease, target.id))).toEqual({ outcome: 'not_idle' })
              expect(
                yield* run(
                  withDb(db =>
                    db
                      .select({ actor: runEvents.actorJson, data: runEvents.dataJson })
                      .from(runEvents)
                      .where(and(eq(runEvents.streamId, target.id), eq(runEvents.type, 'run.recovered')))
                  )
                )
              ).toEqual([
                {
                  actor: { actorType: 'agent', actorId: `run:${first.child.id}` },
                  data: { type: 'run.recovered', value: { reason } }
                }
              ])

              yield* run(idleOf(target.id))

              // A restarted PM drives the Mission with a new Child Run.
              const restarted = yield* run(drivingPm)

              expect(yield* run(recoverWith(restarted.lease, target.id))).toEqual({ outcome: 'already_recovered' })
              expect(yield* failure(recoverWith(first.lease, target.id))).toBe('not_the_pm')
            })
        )

        it.live(
          'says not_idle for a Run occupied since, paused or closed, and counts neither a person nor another Run recovering it',
          () =>
            Effect.gen(function* () {
              yield* run(seedSubjects)
              const occupied = yield* run(admitWith({ missionId }))
              const closed = yield* run(admitWith({ missionId }))
              const paused = yield* run(admitWith({ missionId }))
              const byPerson = yield* run(admitWith({ missionId }))
              const byStranger = yield* run(admitWith({ missionId }))
              const stranger = yield* run(admitWith({ missionId }))

              for (const target of [occupied, closed, paused, byPerson, byStranger]) yield* run(idleOf(target.id))

              const pm = yield* run(drivingPm)

              yield* run(
                withDb(db =>
                  db
                    .update(runs)
                    .set({
                      latestClosureJson: {
                        kind: 'abandoned',
                        closedByUserId: 'user-1',
                        closedAt: '2026-12-10T10:00:00.000Z'
                      }
                    })
                    .where(eq(runs.id, closed.id))
                )
              )
              yield* run(withOperations(operations => operations.pause(paused.id, person)))
              yield* run(
                withOperations(operations =>
                  operations.recover({ runId: byPerson.id, reason, actor: person, authorize: () => Effect.void })
                )
              )
              yield* run(idleOf(byPerson.id))
              yield* run(
                withOperations(operations =>
                  operations.recover({
                    runId: byStranger.id,
                    reason,
                    actor: { actorType: 'agent', actorId: `run:${stranger.id}` },
                    authorize: () => Effect.void
                  })
                )
              )
              yield* run(idleOf(byStranger.id))
              // Offered last: claiming a Work Unit in this suite suspends the ones it passes over.
              yield* run(
                withDb(db =>
                  db.transaction(tx => Effect.flatMap(currentDate, now => offerResume(tx, occupied.id, now)))
                )
              )

              expect(yield* run(recoverWith(pm.lease, occupied.id))).toEqual({ outcome: 'not_idle' })
              expect(yield* run(recoverWith(pm.lease, closed.id))).toEqual({ outcome: 'not_idle' })
              expect(yield* run(recoverWith(pm.lease, paused.id))).toEqual({ outcome: 'not_idle' })
              expect(yield* run(recoverWith(pm.lease, byPerson.id))).toEqual({ outcome: 'recovered' })
              expect(yield* run(recoverWith(pm.lease, byStranger.id))).toEqual({ outcome: 'recovered' })
            })
        )

        it.live(
          'refuses a Run of another Mission, and one in a private Team its Delivery Owner cannot see, as not found',
          () =>
            Effect.gen(function* () {
              yield* run(seedSubjects)
              const recoverHidden = `${id}-recover-hidden-${createId()}`

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* seedTeam(db, { workspaceId, teamId: recoverHidden, key: 'RCH' })
                    yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, recoverHidden))
                  })
                )
              )

              const hidden = yield* run(admitWith({ missionId }))
              const elsewhere = yield* run(admitWith({ missionId: otherMissionId }))

              yield* run(withDb(db => db.update(runs).set({ teamId: recoverHidden }).where(eq(runs.id, hidden.id))))

              for (const target of [hidden, elsewhere]) yield* run(idleOf(target.id))

              const pm = yield* run(drivingPm)

              expect(yield* failure(recoverWith(pm.lease, hidden.id))).toBe('not_found')
              expect(yield* failure(recoverWith(pm.lease, elsewhere.id))).toBe('not_found')
            })
        )
      })

      it.live('records run.question_asked as a Question opens in a Run started for a Mission', () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const reader = yield* run(readerAt)
          const asking = yield* run(admitWith({ missionId }))
          const lease = leaseOf(yield* run(claimRun(asking.id)))

          const question = yield* run(
            withStore(store =>
              store.putQuestion(lease, { step: 'scope', prompt: 'Which scope?', deferredName: 'ask/scope' })
            )
          )

          yield* run(
            withStore(store =>
              store.putQuestion(lease, { step: 'scope', prompt: 'Which scope?', deferredName: 'ask/scope' })
            )
          )

          const batch = yield* run(
            readAfter(reader.lease, reader.cursor, { types: [runQuestionAskedEvent], correlate: { missionId } })
          )

          expect(batch.events.map(event => event.data)).toEqual([
            {
              runId: asking.id,
              loop: asking.loopId,
              questionId: question.id,
              name: 'scope',
              humanOnly: false,
              missionId,
              visionId
            }
          ])
        })
      )

      it.live('records run.question_asked with humanOnly true for an approval', () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const reader = yield* run(readerAt)
          const asking = yield* run(admitWith({ missionId }))
          const lease = leaseOf(yield* run(claimRun(asking.id)))

          const approval = yield* run(
            withStore(store =>
              store.putQuestion(lease, {
                step: 'approve-check',
                prompt: 'Approve the verification "lint"?',
                options: ['Approve', 'Reject'],
                recommended: 'Approve',
                recommendationReason: 'It proves the work.',
                humanOnly: true,
                deferredName: 'ask/approve-check'
              })
            )
          )

          const batch = yield* run(
            readAfter(reader.lease, reader.cursor, { types: [runQuestionAskedEvent], correlate: { missionId } })
          )

          expect(batch.events.map(event => event.data)).toEqual([
            {
              runId: asking.id,
              loop: asking.loopId,
              questionId: approval.id,
              name: 'approve-check',
              humanOnly: true,
              missionId,
              visionId
            }
          ])
        })
      )

      it.live("records a Vision-only Run's Events with its Vision alone, and none for a Run in neither", () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const reader = yield* run(readerAt)
          const forVision = yield* run(admitWith({ visionId }))
          const forNothing = yield* run(admitWith({}))

          yield* run(failAtImplement(forVision.id))
          yield* run(failAtImplement(forNothing.id))

          const batch = yield* run(readAfter(reader.lease, reader.cursor, { types: [runFailedEvent] }))

          const ours = batch.events.filter(
            event => event.data.runId === forVision.id || event.data.runId === forNothing.id
          )

          expect(
            ours.map(event => ({
              correlation: event.correlation,
              runId: event.data.runId,
              missionId: event.data.missionId
            }))
          ).toEqual([{ correlation: { visionId }, runId: forVision.id, missionId: undefined }])
        })
      )

      it.live(
        "skips run.failed of a Run in a Team its reader's Delivery Owner cannot read, though its Mission is public",
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const privateTeamId = `${id}-run-events-private`

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'REP' })
                  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
                })
              )
            )

            const reader = yield* run(readerAt)
            const hidden = yield* run(admitWith({ missionId }))
            const shown = yield* run(admitWith({ missionId }))

            yield* run(withDb(db => db.update(runs).set({ teamId: privateTeamId }).where(eq(runs.id, hidden.id))))
            yield* run(failAtImplement(hidden.id))
            yield* run(failAtImplement(shown.id))

            const batch = yield* run(
              readAfter(reader.lease, reader.cursor, { types: [runFailedEvent], correlate: { missionId } })
            )

            expect(batch.events.map(event => event.data.runId)).toEqual([shown.id])
          })
      )
    })
  })
})
