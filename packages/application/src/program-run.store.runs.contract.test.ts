import { beforeAll, describe, expect, it } from '@effect/vitest'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import {
  createId,
  journalEntryMaxBytes,
  JournalChildFailed,
  journalFailure,
  retriesFollowed,
  JournalOutputInvalid,
  JournalStepFailed,
  journalSuccess,
  runQuestionAskedEvent,
  runTicketsPayload,
  type PushEvent,
  type PushMessage,
  type RunDisplayState,
  type RunnerVmWork
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { currentDate, toDate, toIso, wallClockMillis } from '@kitman/core/time'
import { encodeJsonStringSync } from '@kitman/core/json'
import {
  policyBlocks,
  agents,
  changeRequests,
  changeRequestTasks,
  events,
  liveEvents,
  runIntents,
  runJournalActivities,
  runJournalClocks,
  runJournalDeferreds,
  runJudgements,
  runMessages,
  notifications,
  organizations,
  pushOutbox,
  pushSubscriptions,
  kitVersions,
  teamMembers,
  teams,
  questions,
  releaseCommits,
  releases,
  runConversations,
  runEventWaits,
  runEvents,
  repoBindings,
  runArtifacts,
  runnerReplicas,
  runners,
  runs,
  runVerifications,
  stepAttempts,
  taskKeys,
  taskRelations,
  taskReleases,
  taskThreadEntries,
  tasks,
  taskTypes,
  users,
  workUnits
} from '@kitman/db'
import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { TeamReader } from '@kitman/db/team-reader'
import { seededStateId, seedTask, seedTeam } from '@kitman/db/test-tasks'
import { TestFailure } from '@kitman/core/test-failure'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Schedule from 'effect/Schedule'
import { KitmanDb } from './db'
import { ApplicationError } from './errors'
import { ProgramRunStore, type ClaimedAgentStep, type ProgramLease, recordMergeIn } from './program-run.store'
import { programLoopDetail, programLoops, runManifest, runManifests } from './loop-catalog'
import { runSettledIn, seedIntentIn } from './oversight'
import { notify, observedChangeRequest } from './notifications'
import { dispatchPushes, pushDevices, PushSender } from './push'
import { deployedLoop } from './deployed-loop.test-support'
import { RunOperations, type RunOperationsValue } from './run-operations'
import { occupiedIn } from './run-idle'
import { updateInputDefault } from './input-defaults'
import { offerResume } from './program-journal'
import {
  contract,
  createProgramRunHarness,
  activeWorkUnits,
  type ProgramRunServices as Services,
  withStore,
  withOperations,
  withDb
} from './program-run.store.test-support'

contract('ProgramRunStore journal against Postgres', () => {
  const h = createProgramRunHarness('runs')

  const {
    id,
    workspaceId,
    teamId,
    runnerId,
    replicaA,
    replicaB,
    loopSlug,
    digest,
    writerSlug,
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
    stepLease,
    othersSkipped
  } = h

  const askOnlySlug = `${id}-ask-only`
  const askOnlyDigest = digestSha256(`${id}:ask-only`, 'hex')
  const writerDigest = digestSha256(`${id}:writer`, 'hex')
  const browserSlug = `${id}-browser`
  const browserDigest = digestSha256(`${id}:browser`, 'hex')
  const fetcherSlug = `${id}-fetcher`
  const fetcherDigest = digestSha256(`${id}:fetcher`, 'hex')
  const otherTeamId = `${id}-other-team`
  const greeterSlug = `${id}-greeter`
  /** A Loop that takes a merged ChangeRequest's change back out, as Revert does. */
  const reverterSlug = `${id}-reverter`
  const greeterDigest = digestSha256(`${id}:greeter`, 'hex')
  const followUpSlug = `${id}-follow-up`
  const readerSlug = `${id}-reader`
  /** A checkout-free Loop that calls Loops working on a repository, as Hindsight does. */
  const retrospectiveSlug = `${id}-retrospective`
  const workspaceLoopSlug = `${id}-workspace-greeter`
  const workspaceLoopDigest = digestSha256(`${id}:workspace-greeter`, 'hex')
  const readerDigest = digestSha256(`${id}:reader`, 'hex')
  const taskInput = { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] }
  const taskReaderSlug = `${id}-task-reader`
  const taskBuilderSlug = `${id}-task-builder`
  const changeRequestLoopSlug = `${id}-change-request-loop`
  const changeRequestReaderSlug = `${id}-change-request-reader`
  const backportSlug = `${id}-backport`

  const greeterManifest = {
    id: greeterSlug,
    capabilities: ['ask', 'agent_work', 'call'],
    checkout: 'none',
    input: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    offers: [
      { id: 'follow-up', title: 'Follow up', loop: followUpSlug },
      { id: 'retry', title: 'Retry', loop: greeterSlug },
      { id: 'greet-next', title: 'Greet the next one', loop: followUpSlug, from: 'next' }
    ]
  }

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const now = toDate(wallClockMillis())

        yield* deployedLoop({
          workspaceId,
          digest: askOnlyDigest,
          loopSlug: askOnlySlug,
          manifest: { id: askOnlySlug, capabilities: ['ask'], checkout: 'none' },
          bundle: 'ask'
        })
        yield* deployedLoop({
          workspaceId,
          digest: browserDigest,
          loopSlug: browserSlug,
          manifest: { id: browserSlug, capabilities: [], checkout: 'none', network: 'open' },
          bundle: 'browser'
        })
        yield* deployedLoop({
          workspaceId,
          digest: fetcherDigest,
          loopSlug: fetcherSlug,
          manifest: { id: fetcherSlug, capabilities: [], checkout: 'none', network: { hosts: ['api.example.com'] } },
          bundle: 'fetcher'
        })
        yield* db
          .insert(teams)
          .values({ id: otherTeamId, organizationId: workspaceId, name: otherTeamId, createdAt: now })
        yield* deployedLoop({
          workspaceId,
          digest: greeterDigest,
          loopSlug: greeterSlug,
          manifest: greeterManifest,
          bundle: 'g'
        })
        yield* deployedLoop({
          workspaceId,
          digest: workspaceLoopDigest,
          loopSlug: workspaceLoopSlug,
          manifest: { ...greeterManifest, id: workspaceLoopSlug, version: '1.2.0', offers: [] },
          bundle: 'w'
        })
        yield* deployedLoop({
          workspaceId,
          digest: readerDigest,
          loopSlug: readerSlug,
          manifest: { id: readerSlug, capabilities: ['agent_work'], checkout: 'read' },
          bundle: 'r'
        })
        yield* deployedLoop({
          workspaceId,
          digest: digestSha256(`${id}:retrospective`, 'hex'),
          loopSlug: retrospectiveSlug,
          manifest: {
            id: retrospectiveSlug,
            capabilities: ['read_transcripts', 'agent_work', 'propose', 'call', 'verify', 'change_request'],
            ownCapabilities: ['read_transcripts', 'agent_work', 'propose'],
            checkout: 'none'
          },
          bundle: 'retrospective'
        })
        yield* deployedLoop({
          workspaceId,
          digest: digestSha256(`${id}:follow-up`, 'hex'),
          loopSlug: followUpSlug,
          manifest: {
            ...greeterManifest,
            id: followUpSlug,
            input: {
              type: 'object',
              properties: { name: { type: 'string' }, revision: { type: 'string' }, branch: { type: 'string' } },
              required: ['name']
            },
            offers: []
          },
          bundle: 'f'
        })
        yield* deployedLoop({
          workspaceId,
          digest: digestSha256(`${id}:task-reader`, 'hex'),
          loopSlug: taskReaderSlug,
          manifest: {
            id: taskReaderSlug,
            capabilities: ['ask', 'agent_work'],
            checkout: 'read',
            input: taskInput,
            outline: [{ kind: 'end', statuses: ['done', 'blocked'], at: 'reader.ts:9' }]
          },
          bundle: 'tr'
        })
        yield* deployedLoop({
          workspaceId,
          digest: digestSha256(`${id}:task-builder`, 'hex'),
          loopSlug: taskBuilderSlug,
          manifest: { id: taskBuilderSlug, capabilities: ['agent_work'], checkout: 'write', input: taskInput },
          bundle: 'tb'
        })
        yield* deployedLoop({
          workspaceId,
          digest: digestSha256(`${id}:change-request-loop`, 'hex'),
          loopSlug: changeRequestLoopSlug,
          manifest: {
            id: changeRequestLoopSlug,
            capabilities: ['agent_work'],
            checkout: 'write',
            input: {
              type: 'object',
              properties: { taskId: { type: 'string' }, changeRequestId: { type: 'string' } },
              required: ['changeRequestId']
            }
          },
          bundle: 'crl'
        })
        yield* deployedLoop({
          workspaceId,
          digest: digestSha256(`${id}:backport`, 'hex'),
          loopSlug: backportSlug,
          manifest: {
            id: backportSlug,
            capabilities: ['agent_work'],
            checkout: 'write',
            input: {
              type: 'object',
              properties: { mergedChangeRequestId: { type: 'string' }, branch: { type: 'string' } },
              required: ['mergedChangeRequestId', 'branch']
            }
          },
          bundle: 'bp'
        })
        yield* deployedLoop({
          workspaceId,
          digest: digestSha256(`${id}:reverter`, 'hex'),
          loopSlug: reverterSlug,
          manifest: {
            id: reverterSlug,
            capabilities: ['agent_work', 'read_change_request', 'write_back'],
            checkout: 'write',
            input: {
              type: 'object',
              properties: {
                changeRequestId: { type: 'string' },
                reason: { type: 'string' },
                reverts: { type: 'boolean' }
              },
              required: ['changeRequestId']
            }
          },
          bundle: 'reverter'
        })
        yield* deployedLoop({
          workspaceId,
          digest: digestSha256(`${id}:change-request-reader`, 'hex'),
          loopSlug: changeRequestReaderSlug,
          manifest: {
            id: changeRequestReaderSlug,
            capabilities: ['agent_work'],
            checkout: 'read',
            input: {
              type: 'object',
              properties: { taskId: { type: 'string' }, changeRequestId: { type: 'string' } },
              required: ['changeRequestId']
            }
          },
          bundle: 'crr'
        })
      })
    )
  )

  it.live("starts a Child Run's Intent with the constraints its parent hands it, besides the parent's own", () =>
    Effect.gen(function* () {
      const parent = yield* run(admit(loopSlug, ['Keep the public API as it is']))
      const lease = leaseOf(yield* run(claimRun(parent.id)))

      const child = yield* run(
        withStore(store =>
          store.admitChild(lease, {
            step: 'rebuild',
            loop: loopSlug,
            input: { name: 'rebuild' },
            deferredName: 'call/rebuild',
            constraints: ['Settle what an earlier Build left standing: Unresolved blocker at a.ts:1: bad']
          })
        )
      )

      const [intent] = yield* run(
        withDb(db =>
          db
            .select({ intent: runIntents.intentJson })
            .from(runIntents)
            .where(eq(runIntents.runId, child.runId))
            .orderBy(asc(runIntents.version))
            .limit(1)
        )
      )

      expect(intent?.intent).toMatchObject({
        constraints: expect.arrayContaining([
          expect.objectContaining({ text: 'Keep the public API as it is', source: 'parent' }),
          expect.objectContaining({
            text: 'Settle what an earlier Build left standing: Unresolved blocker at a.ts:1: bad',
            source: 'launch'
          })
        ])
      })
    })
  )

  it.live(
    "stops a `first`'s losing wait, Question, Child Run, agent Step with its own Question and steer, and verification, leaving what already settled, and a resume leaves them stopped",
    () =>
      Effect.gen(function* () {
        const parent = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(parent.id)))
        const now = toDate(wallClockMillis())

        const call = (step: string) =>
          withStore(store =>
            store.admitChild(lease, { step, loop: loopSlug, input: { name: step }, deferredName: `call/${step}` })
          )

        const built = yield* run(call('built'))
        const kept = yield* run(call('kept'))

        yield* run(launchStep(lease, 'drafted'))
        yield* run(launchStep(lease, 'reviewed'))
        yield* run(
          withStore(store =>
            Effect.andThen(
              store.putQuestion(lease, { step: 'ship', prompt: 'Ship?', deferredName: 'ask/ship' }),
              store.awaitEvent(lease, {
                step: 'approved',
                deferredName: 'wait_for/approved',
                event: 'change_request.approval',
                startedAt: now,
                timeoutAt: toDate(now.getTime() + 60_000)
              })
            )
          )
        )

        const verificationId = createId()
        const steerId = createId()

        yield* Effect.promise(() =>
          runtime.runPromise(
            Effect.flatMap(KitmanDb, db =>
              db.transaction(db =>
                Effect.gen(function* () {
                  yield* db.insert(workUnits).values({
                    id: verificationId,
                    workspaceId,
                    teamId,
                    runId: parent.id,
                    kind: 'verification'
                  })
                  yield* db.insert(runVerifications).values({
                    id: verificationId,
                    workspaceId,
                    teamId,
                    runId: parent.id,
                    repoBindingId: `${id}-repo`,
                    step: 'checked',
                    deferredName: 'verify/checked',
                    revision: 'head',
                    checksJson: []
                  })

                  const [drafted] = yield* db
                    .select({ id: stepAttempts.id })
                    .from(stepAttempts)
                    .where(and(eq(stepAttempts.runId, parent.id), eq(stepAttempts.deferredName, 'agent_work/drafted')))

                  yield* db.insert(questions).values({
                    id: createId(),
                    workspaceId,
                    teamId,
                    runId: parent.id,
                    stepKey: 'drafted',
                    waitId: `${parent.id}:drafted`,
                    prompt: 'Which plan?',
                    stepAttemptId: drafted?.id ?? null,
                    responderPolicyJson: {
                      eligibleMemberIds: [],
                      allowWorkspaceAdmins: true
                    }
                  })

                  const [row] = yield* db.select().from(runs).where(eq(runs.id, parent.id))

                  if (row !== undefined)
                    yield* notify(db, { run: row, kind: 'question_waiting', cause: `${parent.id}:drafted` })

                  yield* db.insert(runMessages).values({
                    id: steerId,
                    workspaceId,
                    teamId,
                    rootRunId: parent.id,
                    senderJson: { actorType: 'human', actorId: 'user-1' },
                    recipientJson: { kind: 'step_attempt', id: drafted?.id ?? '' },
                    type: 'instruction',
                    streamKey: 'steer',
                    sequence: 1,
                    payloadJson: { type: 'instruction', instruction: 'Keep the plan short', authority: 'operator' },
                    delivery: 'queued',
                    idempotencyKey: steerId
                  })
                })
              )
            )
          )
        )

        const stopped = [
          'call/built',
          'ask/ship',
          'wait_for/approved',
          'agent_work/drafted',
          'verify/checked',
          'agent_work/unknown'
        ]

        yield* run(
          withStore(store =>
            Effect.andThen(
              store.deferredDone(lease, {
                name: 'first/gate',
                exit: journalSuccess({
                  winner: 'won',
                  stopped: [
                    {
                      entry: 'lost',
                      names: [],
                      visits: [],
                      launches: stopped.map(deferredName => ({ step: deferredName, deferredName }))
                    }
                  ],
                  kept: []
                })
              }),
              store.stopLaunches(lease, { step: 'gate', deferredNames: stopped })
            )
          )
        )

        const state = () =>
          run(
            withDb(db =>
              Effect.all({
                children: db
                  .select({ id: runs.id, status: runs.status })
                  .from(runs)
                  .where(eq(runs.parentRunId, parent.id)),
                asked: db
                  .select({
                    prompt: questions.prompt,
                    status: questions.status
                  })
                  .from(questions)
                  .where(eq(questions.runId, parent.id))
                  .orderBy(asc(questions.prompt)),
                verifications: db
                  .select({
                    status: runVerifications.status,
                    unit: workUnits.status
                  })
                  .from(runVerifications)
                  .innerJoin(workUnits, eq(workUnits.id, runVerifications.id))
                  .where(eq(runVerifications.runId, parent.id)),
                attempts: db
                  .select({ deferredName: stepAttempts.deferredName, status: stepAttempts.status })
                  .from(stepAttempts)
                  .where(eq(stepAttempts.runId, parent.id))
                  .orderBy(asc(stepAttempts.deferredName), asc(stepAttempts.attempt)),
                inbox: db
                  .select({ resolvedAt: notifications.resolvedAt })
                  .from(notifications)
                  .where(
                    and(
                      eq(notifications.subjectKind, 'run'),
                      eq(notifications.subjectId, parent.id),
                      eq(notifications.kind, 'question_waiting')
                    )
                  ),
                waits: db.select().from(runEventWaits).where(eq(runEventWaits.runId, parent.id))
              })
            )
          ).pipe(
            Effect.map(({ children, inbox, ...rest }) => ({
              ...rest,
              children: Object.fromEntries(children.map(row => [row.id, row.status])),
              inbox: inbox.map(row => row.resolvedAt !== null)
            }))
          )

        const expected = {
          children: { [built.runId]: 'canceled', [kept.runId]: 'running' },
          asked: [
            { prompt: 'Ship?', status: 'no_longer_needed' },
            { prompt: 'Which plan?', status: 'no_longer_needed' }
          ],
          verifications: [{ status: 'canceled', unit: 'canceled' }],
          attempts: [
            { deferredName: 'agent_work/drafted', status: 'canceled' },
            { deferredName: 'agent_work/reviewed', status: 'waiting' }
          ],
          inbox: [true, true],
          waits: []
        }

        expect(yield* state()).toEqual(expected)
        expect(
          (yield* run(withOperations(operations => operations.show(parent.id)))).steers.map(steer => steer.delivery)
        ).toEqual(['failed'])

        yield* run(withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'crashed' })))
        yield* run(withOperations(operations => operations.resume(parent.id)))

        const resumed = yield* state()

        expect(resumed).toMatchObject({
          children: { [built.runId]: 'canceled' },
          asked: [{ status: 'no_longer_needed' }, { status: 'no_longer_needed' }],
          verifications: [{ status: 'canceled' }]
        })
        expect(resumed.attempts.filter(attempt => attempt.deferredName === 'agent_work/drafted')).toEqual([
          { deferredName: 'agent_work/drafted', status: 'canceled' }
        ])
        yield* run(withStore(store => store.stop(parent.id)))
      })
  )

  it.live('resolves the parent Step from a Child Run, and stopping the parent stops its children', () =>
    Effect.gen(function* () {
      const parent = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(parent.id)))

      const call = (step: string) =>
        withStore(store =>
          store.admitChild(lease, { step, loop: loopSlug, input: { name: step }, deferredName: `call/${step}` })
        )

      const finished = yield* run(call('first'))

      expect(yield* run(call('first'))).toEqual(finished)

      const stopped = yield* run(call('second'))
      yield* run(launchStep(lease, 'side'))
      yield* run(withStore(store => store.suspend(lease)))

      const child = yield* run(claimRun(finished.runId))
      yield* run(withStore(store => store.finish(leaseOf(child), { status: 'completed', output: { done: true } })))

      expect((yield* run(withStore(store => store.journal(parent.id)))).deferreds).toEqual({
        'call/first': journalSuccess({ done: true })
      })

      yield* run(withStore(store => store.stop(parent.id)))
      yield* run(withStore(store => store.stop(parent.id)))

      const statuses = yield* run(
        withDb(db => db.select({ id: runs.id, status: runs.status }).from(runs).where(eq(runs.parentRunId, parent.id)))
      )

      expect(Object.fromEntries(statuses.map(row => [row.id, row.status]))).toEqual({
        [finished.runId]: 'completed',
        [stopped.runId]: 'canceled'
      })
      expect(yield* run(withStore(store => store.settledRuns([parent.id, stopped.runId, createId()])))).toEqual(
        expect.arrayContaining([parent.id, stopped.runId])
      )

      const attempts = yield* run(
        withDb(db =>
          db.select({ status: stepAttempts.status }).from(stepAttempts).where(eq(stepAttempts.runId, parent.id))
        )
      )

      expect(attempts).toEqual([{ status: 'canceled' }])
    })
  )

  it.live(
    "offers an open Loop's program only to a shared Runner that runs programs in docker, or a personal Runner, and carries the network",
    () =>
      Effect.gen(function* () {
        const shared = yield* run(admit(browserSlug))

        expect(yield* run(Effect.flip(claimOnly(shared.id, browserDigest, undefined, ['host', 'srt'])))).toBeInstanceOf(
          TestFailure
        )
        expect(
          yield* run(
            Effect.flip(claimOnly(shared.id, browserDigest, undefined, ['host', 'srt', 'docker'], ['programs']))
          )
        ).toBeInstanceOf(TestFailure)
        expect(yield* run(claimOnly(shared.id, browserDigest, undefined, ['host', 'srt', 'docker']))).toMatchObject({
          runId: shared.id,
          network: 'open'
        })

        const personal = yield* run(admit(browserSlug))

        expect(yield* run(claimOnly(personal.id, browserDigest, 'user-1', ['host']))).toMatchObject({
          runId: personal.id,
          network: 'open'
        })

        const fetcher = yield* run(admit(fetcherSlug))

        expect(yield* run(claimOnly(fetcher.id, fetcherDigest, undefined, ['host', 'srt']))).toMatchObject({
          network: { hosts: ['api.example.com'] }
        })
      })
  )

  it.live('refuses what the Run was not granted', () =>
    Effect.gen(function* () {
      const asking = yield* run(admit(askOnlySlug))
      const lease = leaseOf(yield* run(claimOnly(asking.id, askOnlyDigest)))

      expect(yield* failure(launchStep(lease, 'draft'))).toBe('capability_denied')
      expect(
        yield* failure(
          withStore(store =>
            store.admitChild(lease, { step: 'child', loop: loopSlug, input: {}, deferredName: 'call/child' })
          )
        )
      ).toBe('capability_denied')

      const writer = yield* run(admit(writerSlug))

      const owned = yield* run(claimOnly(writer.id, writerDigest))

      expect(owned.granted).toEqual(['agent_work', 'change_request'])
      expect(
        yield* failure(
          withStore(store =>
            store.putQuestion(leaseOf(owned), { step: 'why', prompt: 'Why?', deferredName: 'ask/why' })
          )
        )
      ).toBe('capability_denied')
    })
  )

  it.live("starts a Child Run in its parent's repository, not its Team's default", () =>
    Effect.gen(function* () {
      const repoBindingId = `${id}-repo-parent`
      const parent = yield* run(admit())

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.insert(repoBindings).values({
              id: repoBindingId,
              workspaceId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: repositoryOwner,
              name: 'parent-repo',
              defaultTargetBranch: 'master'
            })
            yield* db.update(runs).set({ repoBindingId }).where(eq(runs.id, parent.id))
          })
        )
      )

      const lease = leaseOf(yield* run(claimRun(parent.id)))

      const child = yield* run(
        withStore(store =>
          store.admitChild(lease, { step: 'child-repo', loop: loopSlug, input: {}, deferredName: 'call/child-repo' })
        )
      )

      const [row] = yield* run(
        withDb(db => db.select({ repoBindingId: runs.repoBindingId }).from(runs).where(eq(runs.id, child.runId)))
      )

      expect(row?.repoBindingId).toBe(repoBindingId)
    })
  )

  it.live(
    "checks a Child Run called by id against its Loop's Input schema and the parent's grant, and puts it on the Task its Input names",
    () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-by-id`
        const parent = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(parent.id)))

        yield* run(
          withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 8800 }))
        )

        const byId = (step: string, loop: string, input: Record<string, string>) =>
          withStore(store => store.admitChild(lease, { step, loop, input, deferredName: `call/${step}`, byId: true }))

        const refusal = (effect: ReturnType<typeof byId>) =>
          run(Effect.flip(effect)).pipe(
            Effect.map(error =>
              error instanceof ApplicationError ? { code: error.code, message: error.message } : error
            )
          )

        const childrenOf = withDb(db => db.select({ id: runs.id }).from(runs).where(eq(runs.parentRunId, parent.id)))

        expect(yield* refusal(byId('no-task', taskReaderSlug, {}))).toMatchObject({
          code: 'loop_input_invalid',
          message: expect.stringMatching(new RegExp(`^Loop "${taskReaderSlug}" refuses the Input: .*taskId`, 'u'))
        })
        expect(yield* refusal(byId('writes', writerSlug, {}))).toMatchObject({
          code: 'loop_capability_missing',
          message: expect.stringMatching(/`change_request`.*`lends`/u)
        })
        expect(yield* refusal(byId('missing', `${id}-no-such-loop`, {}))).toMatchObject({
          code: 'loop_not_published',
          message: expect.stringContaining(`${id}-no-such-loop`)
        })
        expect(yield* run(childrenOf)).toEqual([])

        const child = yield* run(byId('read', taskReaderSlug, { taskId }))

        const [row] = yield* run(
          withDb(db =>
            db.select({ taskId: runs.taskId, loopId: runs.loopId }).from(runs).where(eq(runs.id, child.runId))
          )
        )

        expect(row).toEqual({ taskId, loopId: taskReaderSlug })

        const typed = yield* run(
          withStore(store =>
            store.admitChild(lease, { step: 'typed', loop: writerSlug, input: {}, deferredName: 'call/typed' })
          )
        )

        const [narrowed] = yield* run(
          withDb(db => db.select({ granted: runs.grantedCapabilities }).from(runs).where(eq(runs.id, typed.runId)))
        )

        expect(narrowed?.granted).toEqual(['agent_work'])
      })
  )

  it.live('lists the Loops a Run may call by id: those needing no more than its grant', () =>
    Effect.gen(function* () {
      const parent = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(parent.id)))
      const listed = yield* run(withStore(store => store.callableLoops(lease, {})))
      const ids = listed.map(loop => loop.id)

      expect(ids).toEqual(expect.arrayContaining([askOnlySlug, taskReaderSlug, greeterSlug, loopSlug]))
      expect(ids).not.toContain(writerSlug)
      expect(ids).not.toContain(retrospectiveSlug)
      expect(listed.find(loop => loop.id === taskReaderSlug)).toEqual({
        id: taskReaderSlug,
        title: taskReaderSlug,
        input: [{ name: 'taskId', type: 'string', required: true }],
        inputSchema: taskInput,
        output: {},
        ends: [{ statuses: ['done', 'blocked'] }],
        capabilities: ['ask', 'agent_work']
      })

      const shown = yield* run(withDb(db => programLoopDetail(db, { workspaceId, teamId, loop: taskReaderSlug })))

      expect(shown).toMatchObject(listed.find(loop => loop.id === taskReaderSlug) ?? {})

      const asking = yield* run(admit(askOnlySlug))
      const askOnly = leaseOf(yield* run(claimOnly(asking.id, askOnlyDigest)))

      expect(yield* failure(withStore(store => store.callableLoops(askOnly, {})))).toBe('capability_denied')
    })
  )

  it.live(
    "reads the Run's Task's acceptance criteria as the Task has them now, edits since the Run started included, while the Run's Team may see it",
    () =>
      Effect.gen(function* () {
        const taskId = `${id}-criteria-task`

        yield* run(
          withDb(db =>
            seedTask(db, {
              id: taskId,
              workspaceId,
              teamId,
              key: 'GRT',
              number: 9731,
              acceptanceCriteria: ['Prints totals', 'Files the top costs as Tasks']
            })
          )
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
        const read = run(withStore(store => store.taskCriteria(lease)))

        expect(yield* read).toEqual({ acceptanceCriteria: ['Prints totals', 'Files the top costs as Tasks'] })

        yield* run(
          withDb(db =>
            db
              .update(tasks)
              .set({ acceptanceCriteriaJson: [' Prints totals ', '  '] })
              .where(eq(tasks.id, taskId))
          )
        )

        expect(yield* read).toEqual({ acceptanceCriteria: ['Prints totals'] })

        const privateTeamId = `${id}-criteria-private-team`

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'CRP' })
              yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
              yield* db
                .update(tasks)
                .set({ teamId: privateTeamId, stateId: seededStateId(privateTeamId, 'Backlog') })
                .where(eq(tasks.id, taskId))
            })
          )
        )

        // The Task moved to a Team the Run's Team cannot see, so the Run reads none of what it has now.
        expect(yield* read).toEqual({})

        const taskless = leaseOf(yield* run(claimRun((yield* run(admit())).id)))

        expect(yield* run(withStore(store => store.taskCriteria(taskless)))).toEqual({})
      })
  )

  it.live(
    'lists the Loops a Run may call as they resolve in the Team of the Task it names, leaving out those it could not start',
    () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-other-team`
        const loop = (suffix: string) => `${id}-callable-${suffix}`

        const inTasksTeam = (suffix: string, manifest: Record<string, JsonValue>) =>
          deployedLoop({
            workspaceId,
            teamId: `${id}-second-team`,
            digest: digestSha256(`${id}:callable-${suffix}`, 'hex'),
            loopSlug: loop(suffix),
            manifest: { id: loop(suffix), checkout: 'none', ...manifest },
            bundle: `callable-${suffix}`
          })

        yield* run(
          withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-second-team`, key: 'GRT', number: 8810 }))
        )
        yield* run(inTasksTeam('plain', { capabilities: ['ask'] }))
        yield* run(inTasksTeam('secret', { capabilities: ['ask'], secrets: [`${id}_UNSET_TOKEN`] }))
        yield* run(
          inTasksTeam('retired', {
            capabilities: ['ask'],
            input: { type: 'object', properties: { releaseWhen: { type: 'string' } } }
          })
        )
        yield* run(inTasksTeam('dropped', { capabilities: ['ask', 'file_issues'] }))

        const parent = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(parent.id)))

        const listedFor = (request: { readonly taskId?: string }) =>
          run(withStore(store => store.callableLoops(lease, request))).pipe(
            Effect.map(listed => listed.map(found => found.id).filter(found => found.startsWith(loop(''))))
          )

        expect(yield* listedFor({})).toEqual([])
        expect(yield* listedFor({ taskId })).toEqual([loop('plain'), loop('retired')])
        expect(yield* failure(withStore(store => store.callableLoops(lease, { taskId: `${id}-no-such-task` })))).toBe(
          'task_not_found'
        )
      })
  )

  it.live(
    'answers for a Task of another Workspace, or of a private Team its person is not in, as for one that is not there',
    () =>
      Effect.gen(function* () {
        const otherWorkspaceId = `${id}-callable-workspace`
        const elsewhereTeamId = `${id}-callable-elsewhere`
        const privateTeamId = `${id}-callable-private`
        const privateLoop = `${id}-callable-private-loop`
        const elsewhere = `${id}-task-elsewhere`
        const secret = `${id}-task-secret`
        const userId = `${id}-callable-member`
        const now = toDate(wallClockMillis())

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* db
                .insert(organizations)
                .values({ id: otherWorkspaceId, name: otherWorkspaceId, slug: otherWorkspaceId, createdAt: now })
              yield* seedTeam(db, { workspaceId: otherWorkspaceId, teamId: elsewhereTeamId, key: 'ELS' })
              yield* seedTask(db, {
                id: elsewhere,
                workspaceId: otherWorkspaceId,
                teamId: elsewhereTeamId,
                key: 'ELS',
                number: 1
              })
              yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'PRV' })
              yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
              yield* seedTask(db, { id: secret, workspaceId, teamId: privateTeamId, key: 'PRV', number: 1 })
              yield* db.insert(users).values({ id: userId, name: 'Member', email: `${userId}@example.com` })
            })
          )
        )
        yield* run(
          deployedLoop({
            workspaceId,
            teamId: privateTeamId,
            digest: digestSha256(privateLoop, 'hex'),
            loopSlug: privateLoop,
            manifest: { id: privateLoop, capabilities: ['ask'], checkout: 'none' },
            bundle: privateLoop
          })
        )

        const parent = yield* run(
          withStore(store =>
            store.admit({
              workspaceId,
              teamId,
              loop: loopSlug,
              input: { name: 'Ada' },
              actor: { actorType: 'human', actorId: userId },
              requestedByUserId: userId
            })
          )
        )

        const lease = leaseOf(yield* run(claimRun(parent.id)))
        const list = (taskId: string) => withStore(store => store.callableLoops(lease, { taskId }))

        const callOn = (taskId: string) =>
          withStore(store =>
            store.admitChild(lease, {
              step: 'private',
              loop: privateLoop,
              input: { taskId },
              deferredName: 'call/private',
              byId: true
            })
          )

        for (const taskId of [elsewhere, secret]) {
          expect(yield* failure(list(taskId))).toBe('task_not_found')
          expect(yield* failure(callOn(taskId))).toBe('task_not_found')
        }

        yield* run(
          withDb(db =>
            db
              .insert(teamMembers)
              .values({ id: `${userId}-private`, teamId: privateTeamId, userId, createdAt: toDate(wallClockMillis()) })
          )
        )

        expect((yield* run(list(secret))).map(loop => loop.id)).toContain(privateLoop)
        expect(yield* run(callOn(secret))).toEqual({ runId: expect.any(String), parentRunId: expect.any(String) })
      })
  )

  it.live("reads the Tasks of its own private Team for a person not in it, and no other private Team's", () =>
    Effect.gen(function* () {
      const ownTeamId = `${id}-own-private`
      const otherTeamId = `${id}-other-private`
      const router = `${id}-own-private-router`
      const own = `${id}-task-own-private`
      const sibling = `${id}-task-sibling-private`
      const other = `${id}-task-other-private`

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            for (const [privateTeamId, key] of [
              [ownTeamId, 'OWN'],
              [otherTeamId, 'OTH']
            ] as const) {
              yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key })
              yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
            }

            yield* seedTask(db, { id: own, workspaceId, teamId: ownTeamId, key: 'OWN', number: 1 })
            yield* seedTask(db, { id: sibling, workspaceId, teamId: ownTeamId, key: 'OWN', number: 2 })
            yield* seedTask(db, { id: other, workspaceId, teamId: otherTeamId, key: 'OTH', number: 1 })
          })
        )
      )
      yield* run(
        deployedLoop({
          workspaceId,
          teamId: ownTeamId,
          digest: digestSha256(router, 'hex'),
          loopSlug: router,
          manifest: { id: router, capabilities: ['call', 'ask'], checkout: 'none' },
          bundle: router
        })
      )

      const parent = yield* run(
        withStore(store =>
          store.admit({
            workspaceId,
            teamId: ownTeamId,
            loop: router,
            input: {},
            actor: { actorType: 'human', actorId: 'outsider' },
            requestedByUserId: 'outsider',
            taskId: own
          })
        )
      )

      const claimed = yield* run(
        withStore(store =>
          store.claimOrchestration({
            workspaceId,
            teamIds: [ownTeamId],
            runnerId,
            runnerReplicaId: replicaA,
            capacitySlot: 'slot-1',
            idempotencyKey: createId(),
            leaseDurationSeconds: 60
          })
        )
      )

      if (claimed === undefined) return yield* new TestFailure({ message: `no Work Unit for ${parent.id}` })

      expect(claimed.runId).toBe(parent.id)

      const lease = leaseOf(claimed)
      const list = (taskId: string) => withStore(store => store.callableLoops(lease, { taskId }))

      const callOn = (taskId: string) =>
        withStore(store =>
          store.admitChild(lease, {
            step: taskId,
            loop: router,
            input: { taskId },
            deferredName: `call/${taskId}`,
            byId: true
          })
        )

      for (const taskId of [own, sibling]) {
        expect((yield* run(list(taskId))).map(loop => loop.id)).toContain(router)

        const child = yield* run(callOn(taskId))

        expect(
          yield* run(withDb(db => db.select({ taskId: runs.taskId }).from(runs).where(eq(runs.id, child.runId))))
        ).toEqual([{ taskId }])
      }

      expect(yield* failure(list(other))).toBe('task_not_found')
      expect(yield* failure(callOn(other))).toBe('task_not_found')
    })
  )

  /** Claims this Run's orchestration, or fails when this Runner is not offered it. */
  const claimOnly = (
    runId: string,
    loopDigest: string,
    owner?: string,
    sandboxBackends?: readonly string[],
    inEnvironments?: readonly RunnerVmWork[]
  ) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore

      for (let tries = 0; tries < 20; tries++) {
        const claimed = yield* store.claimOrchestration({
          workspaceId,
          teamIds: [teamId],
          runnerId,
          runnerReplicaId: replicaA,
          capacitySlot: 'slot-1',
          idempotencyKey: createId(),
          leaseDurationSeconds: 60,
          ...(owner === undefined ? undefined : { personalOwnerUserId: owner }),
          ...(sandboxBackends === undefined ? undefined : { sandboxBackends }),
          ...(inEnvironments === undefined ? undefined : { inEnvironments })
        })

        if (claimed === undefined) break

        if (claimed.runId === runId) return claimed
        yield* store.suspend(leaseOf(claimed))
      }

      return yield* new TestFailure({ message: `no Work Unit for ${runId}` })
    })

  it.live('locks a Run without holding off a row that references it', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const locked = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      const holder = yield* Effect.forkChild(
        run(
          withDb(db =>
            db.transaction(tx =>
              offerResume(tx, admitted.id, toDate(wallClockMillis())).pipe(
                Effect.andThen(Deferred.succeed(locked, undefined)),
                Effect.andThen(Deferred.await(release))
              )
            )
          )
        )
      )

      yield* Deferred.await(locked)

      // The insert's foreign key check shares the Run's key, which a lock that leaves the key alone does not hold off.
      const inserted = yield* run(
        withDb(db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local lock_timeout = '1s'`)

              return yield* tx
                .insert(runJournalActivities)
                .values({ runId: admitted.id, name: 'probe', attempt: 1, exitJson: journalSuccess(null) })
                .returning({ name: runJournalActivities.name })
            })
          )
        )
      ).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))

      yield* Fiber.join(holder)

      expect(inserted).toEqual([{ name: 'probe' }])
    })
  )

  it.live('stores an artifact once per Step and finds it by full text within its Team', () =>
    Effect.gen(function* () {
      const earlier = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(earlier.id)))
      const word = `zeppelin${createId().replace(/[^a-z]/g, '')}`

      const store = (title: string) =>
        withStore(programs =>
          programs.storeArtifact(lease, {
            step: 'plan',
            kind: 'plan',
            title,
            text: `Route the ${word} through the hangar before noon.`
          })
        )

      const stored = yield* run(store('Hangar plan'))

      expect(yield* run(store('Changed title'))).toEqual(stored)

      const search = (teamIds: readonly string[], excludeLineageOf?: string) =>
        withStore(programs =>
          programs.searchArtifacts({
            workspaceId,
            teamIds,
            query: `How should the ${word} reach the hangar?`,
            ...(excludeLineageOf === undefined ? undefined : { excludeLineageOf })
          })
        )

      expect(yield* run(search([teamId]))).toEqual([
        expect.objectContaining({ id: stored.artifactId, runId: earlier.id, title: 'Hangar plan' })
      ])
      expect(yield* run(search([otherTeamId]))).toEqual([])
      expect(yield* run(search([teamId], earlier.id))).toEqual([])
      expect(yield* run(withStore(programs => programs.lineageArtifacts(earlier.id)))).toEqual([
        expect.objectContaining({ id: stored.artifactId })
      ])

      // A later, weaker match: ranked below the plan.
      const later = yield* run(
        withStore(programs =>
          programs.storeArtifact(lease, {
            step: 'review',
            kind: 'review',
            title: 'Review',
            text: `The ${word} landed.`
          })
        )
      )

      // A read of other Runs' Transcripts is never a search result, however well it matches.
      yield* run(
        withStore(programs =>
          programs.storeArtifact(lease, {
            step: 'read',
            kind: 'transcripts',
            title: `Transcripts of the ${word}`,
            text: `The ${word} through the hangar failed.`
          })
        )
      )

      expect((yield* run(search([teamId]))).map(artifact => artifact.id)).toEqual([stored.artifactId, later.artifactId])
    })
  )
  it.live("gives a Run the artifacts the Task's earlier Runs kept, whatever its prompt says", () =>
    Effect.gen(function* () {
      const taskId = `${id}-researched-task`

      yield* run(withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 971 })))

      const admitOnTask = withStore(store =>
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

      // Three earlier Runs, each keeping a report and a plan: the newest of each kind is what a re-run gets.
      const kept: { readonly runId: string; readonly report: string; readonly plan: string }[] = []

      for (const round of [1, 2, 3]) {
        const earlier = yield* run(admitOnTask)
        const lease = leaseOf(yield* run(claimRun(earlier.id)))

        const keep = (step: string, kind: string) =>
          run(
            withStore(store =>
              store.storeArtifact(lease, { step, kind, title: `${kind} ${round}`, text: `Round ${round}.` })
            )
          )

        const report = yield* keep('research', 'report')
        const plan = yield* keep('plan', 'plan')

        kept.push({ runId: earlier.id, report: report.artifactId, plan: plan.artifactId })
        yield* run(withStore(store => store.finish(lease, { status: 'completed', output: {} })))
      }

      const next = yield* run(admitOnTask)

      const onTask = (runId: string) =>
        withStore(store => store.taskArtifacts({ workspaceId, taskId, excludeLineageOf: runId }))

      expect((yield* run(onTask(next.id))).map(artifact => artifact.id)).toEqual([kept[2]?.plan, kept[2]?.report])
      expect((yield* run(onTask(kept[2]?.runId ?? ''))).map(artifact => artifact.id)).toEqual([
        kept[1]?.plan,
        kept[1]?.report
      ])
    })
  )
  it.live("records a note once per Step in the thread of the Run's Task, written by the Run", () =>
    Effect.gen(function* () {
      const taskId = `${id}-noted-task`

      yield* run(withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 700 })))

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
      const note = withStore(store => store.recordNote(lease, { step: 'summary', text: 'It does.', artifactId: 'a-1' }))

      yield* run(note)
      yield* run(note)

      const entries = yield* run(
        withDb(db => db.select().from(taskThreadEntries).where(eq(taskThreadEntries.taskId, taskId)))
      )

      expect(entries).toEqual([
        expect.objectContaining({
          kind: 'note',
          content: 'It does.',
          metadataJson: { runId: admitted.id, step: 'summary', artifactId: 'a-1' },
          actorType: 'agent',
          actorId: `run:${admitted.id}`
        })
      ])

      const announced = yield* run(
        withDb(db =>
          db
            .select({ keys: liveEvents.invalidationKeys, data: liveEvents.dataJson })
            .from(liveEvents)
            .where(and(eq(liveEvents.taskId, taskId), eq(liveEvents.type, 'dev.kitman.task.thread_entry.created.v1')))
        )
      )

      expect(announced).toEqual([
        {
          keys: [`task:${taskId}`, `task:${taskId}:timeline`],
          data: expect.objectContaining({ kind: 'task_detail', operation: 'created', detailId: entries[0]?.id })
        }
      ])
    })
  )

  it.live("records a blocker in the thread of the Run's Task when the note is one", () =>
    Effect.gen(function* () {
      const taskId = `${id}-blocked-task`

      yield* run(
        withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 9711 }))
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

      yield* run(
        withStore(store =>
          store.recordNote(lease, { step: 'blocked', text: '- The key ignores the locale', kind: 'blocker' })
        )
      )

      const entries = yield* run(
        withDb(db =>
          db
            .select({ kind: taskThreadEntries.kind, content: taskThreadEntries.content })
            .from(taskThreadEntries)
            .where(eq(taskThreadEntries.taskId, taskId))
        )
      )

      expect(entries).toEqual([{ kind: 'blocker', content: '- The key ignores the locale' }])
    })
  )

  it.live('refuses a note for a Run without a Task, failing its Step', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      expect(
        yield* failure(withStore(store => store.recordNote(lease, { step: 'summary', text: 'Nobody reads this.' })))
      ).toBe('step_refused')
    })
  )

  const actor = { actorType: 'human' as const, actorId: 'user-1' }

  const start = (
    words: string | undefined,
    context: { readonly remoteUrl?: string; readonly teamId?: string },
    teamId?: string
  ) =>
    withOperations(operations =>
      operations.start({
        workspaceId,
        loop: greeterSlug,
        ...(words === undefined ? undefined : { words }),
        ...(teamId === undefined ? undefined : { teamId }),
        context,
        actor,
        requestedByUserId: 'user-1',
        authorize: () => Effect.void
      })
    )

  it.live('starts a Run from words in a bound repository, with a Task keyed by Kitman, and names what is missing', () =>
    Effect.gen(function* () {
      const started = yield* run(start('Ada', { remoteUrl: `git@gitlab.com:${repositoryOwner}/platform.git` }))

      expect(started).toMatchObject({
        run: { teamId, status: 'running', taskId: started.task?.id },
        task: { taskKey: expect.stringMatching(/^GRT-\d+$/) },
        inferred: { repoBindingId: `${id}-repo`, trackerKeys: [] }
      })

      const [task] = yield* run(
        withDb(db =>
          db
            .select()
            .from(tasks)
            .where(eq(tasks.id, started.task?.id ?? ''))
        )
      )

      expect(task).toMatchObject({
        title: 'Ada',
        description: 'Ada',
        teamId: `${id}-team`,
        creatorActorId: 'user-1',
        originJson: { kind: 'launch', runId: started.run.id }
      })
      expect(
        (yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, started.run.id)))))[0]?.inputJson
      ).toEqual({ name: 'Ada' })
      expect(yield* run(Effect.flip(start(undefined, { teamId })))).toMatchObject({
        code: 'launch_input_missing',
        message: expect.stringContaining('name')
      })
    })
  )

  it.live(
    "reverts a merged ChangeRequest from the branch it merged into, for no Task, and moves that one's Tasks back",
    () =>
      Effect.gen(function* () {
        const remoteUrl = `git@gitlab.com:${repositoryOwner}/platform.git`
        const taskId = `${id}-reverted-task`
        const otherTaskId = `${id}-canceled-task`
        const at = (seconds: number) => toDate(wallClockMillis() - 3_600_000 + seconds * 1000)

        const seedChange = (
          number: string,
          change: {
            readonly status: 'open' | 'merged'
            readonly mergedAt?: Date
            readonly createdBy?: string
          }
        ) =>
          withDb(db =>
            Effect.gen(function* () {
              const now = toDate(wallClockMillis())
              const changeRequestId = `${id}-revert-${number}`

              yield* db.insert(changeRequests).values({
                id: changeRequestId,
                workspaceId,
                teamId,
                repoBindingId: `${id}-repo`,
                provider: 'gitlab',
                host: 'gitlab.com',
                owner: repositoryOwner,
                repositoryName: 'platform',
                providerRepositoryId: '42',
                url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/${number}`,
                externalId: number,
                title: `GRT-9901 Change ${number}`,
                sourceBranch: `change-${number}`,
                targetBranch: 'release/1',
                status: change.status,
                ...(change.status === 'merged'
                  ? { mergeRevision: number.repeat(10).slice(0, 40), mergedAt: change.mergedAt ?? now }
                  : undefined),
                lastObservedAt: now,
                createdByActorType: change.createdBy === undefined ? 'human' : 'agent',
                createdByActorId: change.createdBy ?? 'user-1',
                createdAt: now,
                updatedAt: now
              })

              return changeRequestId
            })
          )

        const original = yield* run(seedChange('9901', { status: 'merged', mergedAt: at(1) }))
        const open = yield* run(seedChange('9902', { status: 'open' }))
        const later = yield* run(seedChange('9904', { status: 'merged', mergedAt: at(2) }))

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* seedTask(db, {
                id: taskId,
                workspaceId,
                teamId,
                key: 'GRT',
                number: 9901,
                title: 'Passkeys',
                state: 'Done'
              })
              yield* seedTask(db, { id: otherTaskId, workspaceId, teamId, key: 'GRT', number: 9905, state: 'Canceled' })
              const now = toDate(wallClockMillis())

              for (const linkedTask of [taskId, otherTaskId])
                yield* db.insert(changeRequestTasks).values({
                  changeRequestId: original,
                  taskId: linkedTask,
                  workspaceId,
                  linkedByActorType: 'human',
                  linkedByActorId: 'user-1',
                  createdAt: now,
                  updatedAt: now
                })

              yield* db.insert(releases).values({
                id: `${id}-revert-release`,
                workspaceId,
                teamId,
                repoBindingId: `${id}-repo`,
                tag: 'v1.4.0',
                version: '1.4.0',
                prerelease: false,
                revision: 'f'.repeat(40),
                source: 'forge',
                state: 'read',
                publishedAt: at(3)
              })
              yield* db
                .insert(releaseCommits)
                .values({ releaseId: `${id}-revert-release`, revision: '9901'.repeat(10) })
              yield* db.insert(taskReleases).values({
                id: `${id}-reverted-task-release`,
                workspaceId,
                taskId,
                releaseId: `${id}-revert-release`,
                releaseTag: 'v1.4.0',
                releasedAt: at(3),
                createdAt: now
              })
            })
          )
        )

        const startRevert = (words: string) =>
          withOperations(operations =>
            operations.start({
              workspaceId,
              loop: reverterSlug,
              words,
              context: { remoteUrl },
              actor,
              requestedByUserId: 'user-1',
              authorize: () => Effect.void
            })
          )

        expect(yield* failure(startRevert('!9902'))).toBe('change_request_not_merged')
        expect(open).toBeDefined()

        const started = yield* run(startRevert('!9901 it broke sign-in'))

        expect(started.task).toBeUndefined()

        const [admitted] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, started.run.id))))

        expect(admitted).toMatchObject({
          taskId: null,
          baseBranch: 'release/1',
          inputJson: { changeRequestId: original, reason: 'it broke sign-in' }
        })

        const lease = leaseOf(yield* run(claimRun(started.run.id)))
        const read = yield* run(withStore(store => store.mergedChangeRequest(lease, original)))

        expect(read).toMatchObject({
          id: original,
          reference: '!9901',
          status: 'merged',
          targetBranch: 'release/1',
          tasks: [
            { id: taskId, key: 'GRT-9901', title: 'Passkeys' },
            { id: otherTaskId, key: 'GRT-9905' }
          ],
          releases: [{ tag: 'v1.4.0', version: '1.4.0', prerelease: false }],
          later: [{ id: later, reference: '!9904' }]
        })
        expect(read.reverted).toBeUndefined()

        const record = (revertedBy: string) =>
          withStore(store =>
            store.recordRevert(lease, {
              step: 'record-revert',
              changeRequestId: original,
              revertedBy,
              reason: 'it broke sign-in'
            })
          )

        expect(yield* failure(record(later))).toBe('step_refused')

        const revert = yield* run(seedChange('9903', { status: 'merged', createdBy: `run:${started.run.id}` }))
        const recorded = yield* run(record(revert))

        expect(recorded).toMatchObject({
          revision: '9903'.repeat(10),
          tasks: [
            { id: taskId, key: 'GRT-9901', state: 'In Progress' },
            { id: otherTaskId, key: 'GRT-9905' }
          ]
        })
        expect(recorded.tasks[1]).not.toHaveProperty('state')

        const [task] = yield* run(
          withDb(db => db.select({ category: tasks.stateCategory }).from(tasks).where(eq(tasks.id, taskId)))
        )

        expect(task?.category).toBe('started')

        const [shipped] = yield* run(
          withDb(db => db.select().from(taskReleases).where(eq(taskReleases.taskId, taskId)))
        )

        expect(shipped?.revertedAt).toBeInstanceOf(Date)

        const notes = yield* run(
          withDb(db =>
            db
              .select({ content: taskThreadEntries.content, kind: taskThreadEntries.kind })
              .from(taskThreadEntries)
              .where(inArray(taskThreadEntries.taskId, [taskId, otherTaskId]))
          )
        )

        expect(notes).toEqual([
          {
            kind: 'note',
            content: expect.stringMatching(
              /^Moved back to In Progress: !9903 reverted !9901 GRT-9901 Change 9901, as .+ asked\. Why: it broke sign-in$/
            )
          }
        ])

        const again = yield* run(record(revert))

        expect(again.tasks.map(entry => entry.state)).toEqual(['In Progress', undefined])
        expect((yield* run(withStore(store => store.mergedChangeRequest(lease, original)))).reverted).toEqual({
          at: recorded.revertedAt,
          revision: '9903'.repeat(10)
        })
      })
  )

  it.live('records a revert a person merges after its Run ended, and its merge revision once the forge gives it', () =>
    Effect.gen(function* () {
      const remoteUrl = `git@gitlab.com:${repositoryOwner}/platform.git`
      const taskId = `${id}-reverted-later-task`

      const seedChange = (
        number: string,
        change: { readonly status: 'open' | 'merged'; readonly team?: string; readonly createdBy?: string }
      ) =>
        withDb(db =>
          Effect.gen(function* () {
            const now = toDate(wallClockMillis())
            const changeRequestId = `${id}-revert-${number}`

            yield* db.insert(changeRequests).values({
              id: changeRequestId,
              workspaceId,
              teamId: change.team ?? teamId,
              repoBindingId: `${id}-repo`,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: repositoryOwner,
              repositoryName: 'platform',
              providerRepositoryId: '42',
              url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/${number}`,
              externalId: number,
              title: `Change ${number}`,
              sourceBranch: `change-${number}`,
              targetBranch: 'release/1',
              status: change.status,
              ...(change.status === 'merged'
                ? { mergeRevision: number.repeat(10).slice(0, 40), mergedAt: now }
                : undefined),
              lastObservedAt: now,
              createdByActorType: change.createdBy === undefined ? 'human' : 'agent',
              createdByActorId: change.createdBy ?? 'user-1',
              createdAt: now,
              updatedAt: now
            })

            return changeRequestId
          })
        )

      const startRevert = (words: string) =>
        withOperations(operations =>
          operations.start({
            workspaceId,
            loop: reverterSlug,
            words,
            context: { remoteUrl },
            actor,
            requestedByUserId: 'user-1',
            authorize: () => Effect.void
          })
        )

      yield* run(seedChange('9921', { status: 'merged', team: otherTeamId }))
      expect(yield* failure(startRevert('!9921'))).toBe('change_request_not_found')

      const original = yield* run(seedChange('9911', { status: 'merged' }))

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* seedTask(db, { id: taskId, workspaceId, teamId, key: 'GRT', number: 9911, state: 'Done' })
            const now = toDate(wallClockMillis())

            yield* db.insert(changeRequestTasks).values({
              changeRequestId: original,
              taskId,
              workspaceId,
              linkedByActorType: 'human',
              linkedByActorId: 'user-1',
              createdAt: now,
              updatedAt: now
            })
          })
        )
      )

      const started = yield* run(startRevert('!9911 totals are wrong'))
      const revert = yield* run(seedChange('9913', { status: 'open', createdBy: `run:${started.run.id}` }))

      const merge = (revision?: string) =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              recordMergeIn(tx, {
                workspaceId,
                changeRequestId: revert,
                observationId: `forge:${revert}:${revision ?? 'merged'}`,
                ...(revision === undefined ? undefined : { revision })
              })
            )
          )
        )

      const originalRow = () =>
        run(
          withDb(db =>
            db
              .select({ revertedAt: changeRequests.revertedAt, revision: changeRequests.revertedByRevision })
              .from(changeRequests)
              .where(eq(changeRequests.id, original))
          )
        )

      // Merged by a person with no revision yet, as a hook can report it.
      yield* merge()

      const [recorded] = yield* originalRow()

      expect(recorded?.revertedAt).not.toBeNull()
      expect(recorded?.revision).toBeNull()

      const [task] = yield* run(
        withDb(db => db.select({ category: tasks.stateCategory }).from(tasks).where(eq(tasks.id, taskId)))
      )

      expect(task?.category).toBe('started')

      const notes = yield* run(
        withDb(db =>
          db
            .select({ content: taskThreadEntries.content })
            .from(taskThreadEntries)
            .where(eq(taskThreadEntries.taskId, taskId))
        )
      )

      expect(notes).toEqual([
        {
          content: expect.stringMatching(
            /^Moved back to In Progress: !9913 reverted !9911 Change 9911, as .+ asked\. Why: totals are wrong$/
          )
        }
      ])

      yield* merge('9913'.repeat(10))

      const [filled] = yield* originalRow()

      expect(filled).toEqual({ revertedAt: recorded?.revertedAt, revision: '9913'.repeat(10) })
    })
  )

  it.live('puts a Task made from words in the Team the launch names, then in the Team its launcher last used', () =>
    Effect.gen(function* () {
      const teamOf = (taskId: string | undefined) =>
        run(
          withDb(db =>
            db
              .select({ teamId: tasks.teamId })
              .from(tasks)
              .where(eq(tasks.id, taskId ?? ''))
          )
        )

      const named = yield* run(start('Bea', {}, `${id}-second-team`))
      const after = yield* run(start('Cy', {}))

      expect(named.task?.taskKey).toMatch(/^SEC-\d+$/)
      expect(yield* teamOf(after.task?.id)).toEqual([{ teamId: `${id}-second-team` }])
      expect(yield* failure(start('Dee', {}, `${id}-no-team`))).toBe('team_not_found')
    })
  )

  it.live('resolves an old key in the launch words or the branch name to the Task it was migrated to', () =>
    Effect.gen(function* () {
      const issueTaskId = `${id}-eng-142`

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* seedTask(db, {
              id: issueTaskId,
              workspaceId,
              teamId: `${id}-team`,
              key: 'GRT',
              number: 500,
              title: 'Fix login'
            })
            yield* db.insert(taskKeys).values({ workspaceId, key: 'ENG-142', taskId: issueTaskId, current: false })
          })
        )
      )

      const fromWords = yield* run(start('Ada, for ENG-142', { teamId }))

      const fromBranch = yield* run(
        withOperations(operations =>
          operations.start({
            workspaceId,
            loop: greeterSlug,
            words: 'Ada',
            context: { teamId, branch: 'eng-142-login' },
            actor,
            requestedByUserId: 'user-1',
            authorize: () => Effect.void
          })
        )
      )

      expect(fromWords.run.taskId).toBe(issueTaskId)
      expect(fromBranch).toMatchObject({ run: { taskId: issueTaskId }, inferred: { trackerKeys: ['ENG-142'] } })
    })
  )

  const startLoop = (
    loop: string,
    words: string,
    context: { readonly remoteUrl?: string; readonly teamId?: string } = {}
  ) =>
    withOperations(operations =>
      operations.start({
        workspaceId,
        loop,
        words,
        context,
        actor,
        requestedByUserId: 'user-1',
        authorize: () => Effect.void
      })
    )

  /** Starts a Run from Input alone, which makes no Task, so the Run is in no Team. */
  const startWithInput = (loop: string, input: JsonObject) =>
    withOperations(operations =>
      operations.start({
        workspaceId,
        loop,
        input,
        context: {},
        actor,
        requestedByUserId: 'user-1',
        authorize: () => Effect.void
      })
    )

  /** Claims this Run's orchestration as a Runner reaching `scope` would, or nothing when it cannot. */
  const claimAs = (
    runId: string,
    scope: {
      readonly teamIds?: readonly string[]
      readonly everyTeam?: boolean
      readonly wholeWorkspace?: boolean
      readonly owner?: string
    }
  ) =>
    withStore(store =>
      Effect.gen(function* () {
        // A short wait for an empty claim: some callers expect none.
        for (let skipped = 0, waited = 0; skipped < othersSkipped && waited < 20;) {
          const claimed = yield* store.claimOrchestration({
            workspaceId,
            teamIds: scope.teamIds ?? [],
            ...(scope.everyTeam === undefined ? undefined : { everyTeam: scope.everyTeam }),
            ...(scope.wholeWorkspace === undefined ? undefined : { wholeWorkspace: scope.wholeWorkspace }),
            ...(scope.owner === undefined ? undefined : { personalOwnerUserId: scope.owner }),
            runnerId,
            runnerReplicaId: replicaA,
            capacitySlot: 'slot-1',
            idempotencyKey: createId(),
            leaseDurationSeconds: 60
          })

          // Another test file's lease sweep may hold the Work Unit for a moment, and a claim skips locked rows.
          if (claimed === undefined) {
            waited++
            yield* Effect.sleep('50 millis')
            continue
          }

          if (claimed.runId === runId) return claimed
          skipped++
          yield* store.suspend(leaseOf(claimed))
        }

        return undefined
      })
    )

  const questionTeam = (questionId: string) =>
    withDb(db => db.select({ teamId: questions.teamId }).from(questions).where(eq(questions.id, questionId))).pipe(
      Effect.map(([row]) => row)
    )

  it.live(
    'starts a Workspace Loop with no Task in no Team, and a Workspace-wide Runner runs it to completion, published to the Workspace',
    () =>
      Effect.gen(function* () {
        const started = yield* run(startWithInput(workspaceLoopSlug, { name: 'Ada' }))

        expect(started.run).toMatchObject({
          loopLayer: 'workspace',
          loopDigest: workspaceLoopDigest,
          loopVersion: '1.2.0'
        })
        expect(started.run).not.toHaveProperty('teamId')
        expect(started.task).toBeUndefined()

        const claimed = yield* run(claimAs(started.run.id, { wholeWorkspace: true }))

        if (claimed === undefined) return yield* Effect.die('the Workspace-wide Runner did not claim the Run')

        expect(claimed).not.toHaveProperty('teamId')

        const lease = leaseOf(claimed)

        const question = yield* run(
          withStore(store => store.putQuestion(lease, { step: 'tone', prompt: 'Tone?', deferredName: 'ask/tone' }))
        )

        expect(yield* run(questionTeam(question.id))).toEqual({ teamId: null })

        yield* run(withStore(store => store.finish(lease, { status: 'completed', output: { greeting: 'hi' } })))

        expect(yield* run(withOperations(operations => operations.show(started.run.id)))).toMatchObject({
          run: { status: 'completed' }
        })

        const published = yield* run(
          withDb(db =>
            db
              .select({ teamId: liveEvents.teamId })
              .from(liveEvents)
              .where(
                and(eq(liveEvents.workspaceId, workspaceId), sql`${liveEvents.dataJson}->>'runId' = ${started.run.id}`)
              )
          )
        )

        expect(published.length).toBeGreaterThan(0)
        expect(new Set(published.map(event => event.teamId))).toEqual(new Set([null]))
      })
  )

  it.live('reports the repository missing for a Loop that works on one, and refuses to start it', () =>
    Effect.gen(function* () {
      const previewed = yield* run(
        withOperations(operations =>
          operations.preview({
            workspaceId,
            loop: loopSlug,
            words: 'Fix it',
            context: {},
            authorize: () => Effect.void
          })
        )
      )

      expect(previewed.missing).toEqual(['repository'])
      expect(previewed).not.toHaveProperty('teamId')
      expect(yield* run(Effect.flip(startLoop(loopSlug, 'Fix it')))).toMatchObject({
        code: 'launch_input_missing',
        message: expect.stringContaining('repository')
      })
    })
  )

  it.live("counts a field as given by its Task's Team's Input Default, not by the Team the start is made in", () =>
    Effect.gen(function* () {
      const taskId = `${id}-second-team-task`
      const secondTeam = `${id}-second-team`

      yield* run(withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: secondTeam, key: 'SEC', number: 392 })))

      const greeterDefault = (team: string, values: JsonObject) =>
        withDb(db =>
          updateInputDefault(
            db,
            { workspaceId, teamId: team },
            { loop: greeterSlug, values, clear: true, userId: 'user-1' }
          )
        )

      const missing = withOperations(operations =>
        operations.preview({
          workspaceId,
          loop: greeterSlug,
          task: taskId,
          context: { teamId },
          authorize: () => Effect.void
        })
      ).pipe(Effect.map(previewed => previewed.missing))

      yield* run(greeterDefault(teamId, { name: 'Greeters' }))
      const ofContextTeam = yield* run(missing)

      yield* run(greeterDefault(teamId, {}))
      yield* run(greeterDefault(secondTeam, { name: 'Second' }))
      const ofTaskTeam = yield* run(missing)

      yield* run(greeterDefault(secondTeam, {}))

      expect(ofContextTeam).toContain('name')
      expect(ofTaskTeam).not.toContain('name')
    })
  )

  /** Puts an online Workspace-wide agent Runner of `harnesses` up for the test, reporting whether it reached the repository. */
  const withAgentRunner = <A, E, R>(
    name: string,
    repoBinding: { readonly authenticated: boolean } | undefined,
    use: Effect.Effect<A, E, R>,
    harnesses: readonly string[] = ['pi']
  ) => {
    const agentRunnerId = `${id}-agent-runner-${name}`
    const now = toDate(wallClockMillis())

    const seed = withDb(db =>
      Effect.gen(function* () {
        yield* db.insert(agents).values({
          id: `${agentRunnerId}-identity`,
          name: agentRunnerId,
          hostId: `${id}-host`,
          mode: 'autonomous',
          publicKey: '{}',
          metadata: encodeJsonStringSync({ workspaceId, runnerId: agentRunnerId }),
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(runners).values({
          id: agentRunnerId,
          workspaceId,
          agentIdentityId: `${agentRunnerId}-identity`,
          scopeKind: 'workspace',
          teamAccessMode: 'all',
          name: agentRunnerId,
          status: 'active',
          capabilitiesJson: {
            harnesses: [...harnesses],
            configWriters: [],
            sandboxBackends: [],
            deliveryTools: [],
            bun: { available: true },
            secretProviderTypes: [],
            resourceLimits: {},
            profile: true,
            ...(repoBinding === undefined
              ? undefined
              : {
                  repoBindings: [
                    {
                      repoBindingId: `${id}-repo`,
                      provider: 'gitlab',
                      host: 'gitlab.com',
                      accessModes: ['managed_clone'],
                      credentialProviderTypes: [],
                      authenticated: repoBinding.authenticated
                    }
                  ]
                })
          },
          lastHeartbeatAt: now,
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(runnerReplicas).values({
          id: `${agentRunnerId}-replica`,
          workspaceId,
          runnerId: agentRunnerId,
          name: 'replica',
          status: 'active',
          healthStatus: 'healthy',
          drainState: 'accepting',
          capacityJson: {},
          lastHeartbeatAt: now,
          createdAt: now,
          updatedAt: now
        })
      })
    )

    const remove = withDb(db =>
      Effect.gen(function* () {
        yield* db.delete(runnerReplicas).where(eq(runnerReplicas.runnerId, agentRunnerId))
        yield* db.delete(runners).where(eq(runners.id, agentRunnerId))
        yield* db.delete(agents).where(eq(agents.id, `${agentRunnerId}-identity`))
      })
    )

    return Effect.ensuring(
      Effect.flatMap(run(seed), () => use),
      Effect.orDie(run(remove))
    )
  }

  const previewIn = (repoBindingId: string, loop = loopSlug) =>
    withOperations(operations =>
      operations.preview({
        workspaceId,
        loop,
        words: 'Fix it',
        context: { repoBindingId },
        requestedByUserId: 'user-1',
        authorize: () => Effect.void
      })
    )

  it.live('names the repository unreachable when every eligible Runner reports it did not reach it', () =>
    withAgentRunner(
      'unauthenticated',
      { authenticated: false },
      Effect.gen(function* () {
        const previewed = yield* run(previewIn(`${id}-repo`))

        expect(previewed.missing).toEqual([])
        expect(previewed.unreachable).toEqual({
          repoBindingId: `${id}-repo`,
          message: expect.stringContaining(`${repositoryOwner}/platform`)
        })

        const refused = yield* run(
          Effect.flip(
            withOperations(operations =>
              operations.start({
                workspaceId,
                loop: loopSlug,
                words: 'Fix it',
                context: { repoBindingId: `${id}-repo` },
                actor,
                requestedByUserId: 'user-1',
                authorize: () => Effect.void
              })
            )
          )
        )

        expect(refused).toMatchObject({
          code: 'repo_binding_unreachable',
          message: expect.stringContaining(`${repositoryOwner}/platform`)
        })
      })
    )
  )

  it.live('leaves the repository reachable while an eligible Runner reports it reached it', () =>
    withAgentRunner(
      'unauthenticated-beside',
      { authenticated: false },
      withAgentRunner(
        'authenticated',
        { authenticated: true },
        Effect.gen(function* () {
          expect(yield* run(previewIn(`${id}-repo`))).not.toHaveProperty('unreachable')
        })
      )
    )
  )

  it.live('leaves the repository reachable while an eligible Runner does not report it at all', () =>
    withAgentRunner(
      'unauthenticated-beside-silent',
      { authenticated: false },
      withAgentRunner(
        'silent',
        undefined,
        Effect.gen(function* () {
          expect(yield* run(previewIn(`${id}-repo`))).not.toHaveProperty('unreachable')
        })
      )
    )
  )

  it.live('names the repository unreachable for a Loop that only reads a checkout', () =>
    withAgentRunner(
      'unauthenticated-reader',
      { authenticated: false },
      Effect.gen(function* () {
        expect((yield* run(previewIn(`${id}-repo`, readerSlug))).unreachable).toMatchObject({
          repoBindingId: `${id}-repo`
        })
      })
    )
  )

  describe('a Loop whose Agent runs on one Harness', () => {
    const claudeReaderSlug = `${id}-claude-reader`

    beforeAll(() =>
      runtime.runPromise(
        deployedLoop({
          workspaceId,
          digest: digestSha256(`${id}:claude-reader`, 'hex'),
          loopSlug: claudeReaderSlug,
          manifest: {
            id: claudeReaderSlug,
            capabilities: ['agent_work'],
            checkout: 'read',
            agents: { reader: `${id}-claude-agent` }
          },
          bundle: 'claude-reader',
          agents: { [`${id}-claude-agent`]: { harness: 'claude' } }
        })
      )
    )

    it.live('lists the Loop with the Agent each of its roles uses', () =>
      Effect.gen(function* () {
        expect(yield* run(withDb(db => programLoops(db, { workspaceId, teamId })))).toContainEqual(
          expect.objectContaining({ id: claudeReaderSlug, agents: { reader: `${id}-claude-agent` } })
        )
      })
    )

    it.live('names the repository unreachable though a Runner without that Harness reached it', () =>
      withAgentRunner(
        'pi-reached',
        { authenticated: true },
        withAgentRunner(
          'claude-unreached',
          { authenticated: false },
          Effect.gen(function* () {
            expect((yield* run(previewIn(`${id}-repo`, claudeReaderSlug))).unreachable).toMatchObject({
              repoBindingId: `${id}-repo`
            })
          }),
          ['claude']
        )
      )
    )

    it.live('names no repository unreachable when only a Runner without that Harness did not reach it', () =>
      withAgentRunner(
        'pi-unreached',
        { authenticated: false },
        Effect.gen(function* () {
          expect(yield* run(previewIn(`${id}-repo`, claudeReaderSlug))).not.toHaveProperty('unreachable')
        })
      )
    )
  })

  it.live('names no repository unreachable while no eligible Runner is online, as the Run queues for one', () =>
    Effect.gen(function* () {
      expect(yield* run(previewIn(`${id}-repo`))).not.toHaveProperty('unreachable')
    })
  )

  it.live(
    'misses no repository for a checkout-free Loop whose Child Runs need one, and starts it in the Team it names',
    () =>
      Effect.gen(function* () {
        const previewed = yield* run(
          withOperations(operations =>
            operations.preview({ workspaceId, loop: retrospectiveSlug, context: {}, authorize: () => Effect.void })
          )
        )

        expect(previewed.missing).toEqual([])

        // The repository is the other Team's, but the Run named its own Team.
        const started = yield* run(
          withOperations(operations =>
            operations.start({
              workspaceId,
              loop: retrospectiveSlug,
              teamId: otherTeamId,
              input: {},
              context: { repoBindingId: `${id}-repo` },
              actor,
              requestedByUserId: 'user-1',
              authorize: () => Effect.void
            })
          )
        )

        expect(started.run.teamId).toBe(otherTeamId)
      })
  )

  it.live('starts a read-checkout Loop with no repository in no Team, and its agent Step checks nothing out', () =>
    Effect.gen(function* () {
      const started = yield* run(startWithInput(readerSlug, {}))

      expect(started.run).not.toHaveProperty('teamId')

      const claimed = yield* run(claimAs(started.run.id, { wholeWorkspace: true }))

      if (claimed === undefined) return yield* Effect.die('the Run was not claimed')
      const lease = leaseOf(claimed)
      yield* run(launchStep(lease, 'summarise'))
      yield* run(withStore(store => store.suspend(lease)))

      const claimWholeWorkspace = run(
        withStore(store =>
          store.claimAgentStep({
            workspaceId,
            pool: 'io',
            teamIds: [],
            wholeWorkspace: true,
            runnerId,
            runnerReplicaId: replicaB,
            capacitySlot: 'slot-1',
            idempotencyKey: createId(),
            harnesses: ['pi'],
            defaultHarness: 'pi',
            sandboxBackends: [],
            leaseDurationSeconds: 60
          })
        )
      )

      // An earlier test's Step whose lease ran out is claimable too, and older.
      let step = yield* claimWholeWorkspace

      for (let skipped = 0; step !== undefined && step.run.id !== started.run.id && skipped < othersSkipped; skipped++)
        step = yield* claimWholeWorkspace

      expect(step).toMatchObject({ run: { id: started.run.id, teamId: null }, attempt: { checkout: 'none' } })
      expect(step?.repoBinding).toBeUndefined()

      if (step !== undefined) yield* run(withStore(store => store.releaseAgentStep(stepLease(step))))
    })
  )

  it.live('puts a Run in the Team of the repository its context names', () =>
    Effect.gen(function* () {
      const started = yield* run(
        startLoop(loopSlug, 'Fix it', { remoteUrl: `git@gitlab.com:${repositoryOwner}/platform.git` })
      )

      expect(started).toMatchObject({ run: { teamId }, inferred: { repoBindingId: `${id}-repo` } })
    })
  )

  it.live('puts a Run for a Task that names a Team in that Team', () =>
    Effect.gen(function* () {
      const taskId = `${id}-in-team`

      yield* run(withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 600 })))

      const started = yield* run(startLoop(greeterSlug, 'Ada, for GRT-600'))

      expect(started.run).toMatchObject({ teamId, taskId })
    })
  )

  it.live('starts a Run for a Project in no Task, though its words name one, and keeps the words as its goal', () =>
    Effect.gen(function* () {
      const named = `${id}-named-by-project-words`

      yield* run(withDb(db => seedTask(db, { id: named, workspaceId, teamId, key: 'GRT', number: 650 })))

      const startForProject = (words: string) =>
        withOperations(operations =>
          operations.start({
            workspaceId,
            loop: greeterSlug,
            teamId,
            words,
            input: { projectId: `${id}-project` },
            context: {},
            actor,
            requestedByUserId: 'user-1',
            authorize: () => Effect.void
          })
        )

      const keyed = yield* run(startForProject('Plan GRT-650 and GRT-651'))
      const unkeyed = yield* run(startForProject('Plan the release'))

      const goalOf = (runId: string) =>
        withDb(db =>
          db
            .select({ intent: runIntents.intentJson })
            .from(runIntents)
            .where(eq(runIntents.runId, runId))
            .orderBy(asc(runIntents.version))
            .limit(1)
        ).pipe(Effect.map(([row]) => row?.intent))

      const madeByLaunch = yield* run(
        withDb(db =>
          db
            .select({ id: tasks.id })
            .from(tasks)
            .where(inArray(sql`${tasks.originJson}->>'runId'`, [keyed.run.id, unkeyed.run.id]))
        )
      )

      expect(keyed).toMatchObject({ inferred: { trackerKeys: ['GRT-650', 'GRT-651'] } })
      expect(keyed.run).not.toHaveProperty('taskId')
      expect(keyed).not.toHaveProperty('task')
      expect(unkeyed.run).not.toHaveProperty('taskId')
      expect(unkeyed).not.toHaveProperty('task')
      expect(madeByLaunch).toEqual([])
      expect(yield* run(goalOf(keyed.run.id))).toMatchObject({ goal: 'Plan GRT-650 and GRT-651' })

      yield* run(withStore(store => store.stop(keyed.run.id)))
      yield* run(withStore(store => store.stop(unkeyed.run.id)))
    })
  )

  /** A launch for the Task; its Type's default Loop when `loop` is left out. */
  const forTask = (loop: string | undefined, task: string, context: { readonly repoBindingId?: string } = {}) => ({
    workspaceId,
    ...(loop === undefined ? undefined : { loop }),
    task,
    context,
    authorize: () => Effect.void
  })

  const startFor = (...args: Parameters<typeof forTask>) =>
    withOperations(operations => operations.start({ ...forTask(...args), actor, requestedByUserId: 'user-1' }))

  const freshStartFor = (...args: Parameters<typeof forTask>) =>
    withOperations(operations =>
      operations.start({ ...forTask(...args), fresh: true, actor, requestedByUserId: 'user-1' })
    )

  const previewFor = (...args: Parameters<typeof forTask>) =>
    withOperations(operations => operations.preview(forTask(...args)))

  const inputOf = (runId: string) =>
    withDb(db => db.select({ input: runs.inputJson }).from(runs).where(eq(runs.id, runId))).pipe(
      Effect.map(([row]) => row?.input)
    )

  const seededIntentOf = (runId: string) =>
    withDb(db =>
      db
        .select({ intent: runIntents.intentJson })
        .from(runIntents)
        .where(eq(runIntents.runId, runId))
        .orderBy(asc(runIntents.version))
        .limit(1)
    ).pipe(Effect.map(([row]) => row?.intent))

  it.live(
    'holds a Run of a Loop that declares its goal to that goal and list, or to its launch words, and to nothing of its Task',
    () =>
      Effect.gen(function* () {
        const declaring = `${id}-declares-goal`
        const task = { title: 'Concurrency forty', acceptanceCriteria: ['A Runner with concurrency 40 runs 40'] }

        yield* run(
          deployedLoop({
            workspaceId,
            digest: digestSha256(`${id}:declares-goal`, 'hex'),
            loopSlug: declaring,
            manifest: {
              id: declaring,
              capabilities: ['ask'],
              checkout: 'none',
              input: taskInput,
              intent: { goal: 'Ship the next release', doneWhen: ['The release is deployed'] }
            },
            bundle: 'declares-goal'
          })
        )
        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* seedTask(db, {
                id: `${id}-declared-quiet`,
                workspaceId,
                teamId,
                key: 'GRT',
                number: 8950,
                ...task
              })
              yield* seedTask(db, {
                id: `${id}-declared-worded`,
                workspaceId,
                teamId,
                key: 'GRT',
                number: 8951,
                ...task
              })
            })
          )
        )

        const quiet = yield* run(startFor(declaring, 'GRT-8950'))

        const worded = yield* run(
          withOperations(operations =>
            operations.start({
              workspaceId,
              loop: declaring,
              words: 'Release what GRT-8951 asks for',
              context: {},
              actor,
              requestedByUserId: 'user-1',
              authorize: () => Effect.void
            })
          )
        )

        expect(worded.run).toMatchObject({ taskId: `${id}-declared-worded` })
        expect(yield* run(seededIntentOf(quiet.run.id))).toMatchObject({
          goal: 'Ship the next release',
          doneWhen: ['The release is deployed']
        })
        expect(yield* run(seededIntentOf(worded.run.id))).toMatchObject({
          goal: 'Release what GRT-8951 asks for',
          doneWhen: []
        })

        yield* run(withStore(store => store.stop(quiet.run.id)))
        yield* run(withStore(store => store.stop(worded.run.id)))
      })
  )

  it.live("keeps a private Team Kit's declared goal out of the Intent of a Run in another Team", () =>
    Effect.gen(function* () {
      const privateTeamId = `${id}-kit-private`
      const declaring = `${id}-private-declares-goal`

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'KPV' })
            yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
          })
        )
      )
      yield* run(
        deployedLoop({
          workspaceId,
          teamId: privateTeamId,
          digest: digestSha256(`${id}:private-declares-goal`, 'hex'),
          loopSlug: declaring,
          manifest: {
            id: declaring,
            capabilities: ['ask'],
            checkout: 'none',
            intent: { goal: 'Rotate the leaked signing key', doneWhen: ['The old key is revoked'] }
          },
          bundle: 'private-declares-goal'
        })
      )

      const admitted = yield* run(
        withStore(store =>
          store.admit({
            workspaceId,
            teamId: privateTeamId,
            loop: declaring,
            input: {},
            actor: { actorType: 'human', actorId: 'user-1' },
            requestedByUserId: 'user-1'
          })
        )
      )

      expect(yield* run(seededIntentOf(admitted.id))).toMatchObject({ goal: 'Rotate the leaked signing key' })

      // As when an automatic start pins the private Team's Kit and the Run moves to its Task's Team.
      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.update(runs).set({ teamId }).where(eq(runs.id, admitted.id))
            yield* db.delete(runIntents).where(eq(runIntents.runId, admitted.id))
            yield* seedIntentIn(db, {
              runId: admitted.id,
              launchConstraints: [],
              author: { actorType: 'system', actorId: 'kitman' }
            })
          })
        )
      )

      expect(yield* run(seededIntentOf(admitted.id))).toMatchObject({ goal: `Run the ${declaring} Loop`, doneWhen: [] })

      yield* run(withStore(store => store.stop(admitted.id)))
    })
  )

  it.live('starts a Run for a Task its id or an old key names, with the Task’s id as Input', () =>
    Effect.gen(function* () {
      const taskId = `${id}-task-ref`

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 8700 })
            yield* db.insert(taskKeys).values({ workspaceId, key: 'OLD-7', taskId, current: false })
          })
        )
      )

      expect(yield* run(previewFor(taskReaderSlug, taskId))).toMatchObject({ missing: [] })

      const byId = yield* run(startFor(taskReaderSlug, taskId))
      const byOldKey = yield* run(startFor(taskReaderSlug, 'old-7'))

      for (const started of [byId, byOldKey]) {
        expect(started).toMatchObject({ run: { taskId, teamId }, task: { id: taskId, taskKey: 'GRT-8700' } })
        expect(yield* run(inputOf(started.run.id))).toEqual({ taskId })
      }

      expect(yield* failure(startFor(taskReaderSlug, 'NOPE-1'))).toBe('not_found')
    })
  )

  it.live('puts a Run for a Task with a Team in that Team, working in its repository', () =>
    Effect.gen(function* () {
      const taskId = `${id}-task-in-team`

      yield* run(
        withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 8701 }))
      )

      expect(yield* run(previewFor(taskBuilderSlug, 'GRT-8701'))).toMatchObject({ missing: [], teamId })
      expect(yield* run(startFor(taskBuilderSlug, 'GRT-8701'))).toMatchObject({ run: { teamId, taskId } })
    })
  )

  it.live('works in the repository its Task names, ahead of the ones its Team owns', () =>
    Effect.gen(function* () {
      const taskId = `${id}-task-in-repo`
      const repoBindingId = `${id}-repo-docs`

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.insert(repoBindings).values({
              id: repoBindingId,
              workspaceId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: repositoryOwner,
              name: 'docs',
              defaultTargetBranch: 'master'
            })
            yield* seedTask(db, {
              id: taskId,
              workspaceId,
              teamId: `${id}-team`,
              key: 'GRT',
              number: 8705,
              repoBindingId
            })
          })
        )
      )

      const started = yield* run(startFor(taskBuilderSlug, taskId))

      expect(
        yield* run(
          withDb(db => db.select({ repoBindingId: runs.repoBindingId }).from(runs).where(eq(runs.id, started.run.id)))
        )
      ).toEqual([{ repoBindingId }])
    })
  )

  describe('a Loop that requires a ChangeRequest', () => {
    /** A ChangeRequest linked to the Task; `number` keeps its external id and branch apart from the others'. */
    const seedLinkedChangeRequest = (
      db: Parameters<Parameters<typeof withDb>[0]>[0],
      taskId: string,
      number: number,
      change: {
        readonly repoBindingId?: string
        readonly status?: 'open' | 'draft' | 'merged'
        readonly teamId?: string | null
        readonly targetBranch?: string
      } = {}
    ) =>
      Effect.gen(function* () {
        const now = toDate(wallClockMillis())
        const changeRequestId = `${id}-cr-${number}`

        yield* db.insert(changeRequests).values({
          id: changeRequestId,
          workspaceId,
          teamId: change.teamId === undefined ? teamId : change.teamId,
          repoBindingId: change.repoBindingId ?? `${id}-repo`,
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: repositoryOwner,
          repositoryName: 'platform',
          providerRepositoryId: '42',
          url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/${number}`,
          externalId: String(number),
          title: `Change ${number}`,
          sourceBranch: `change-${number}`,
          targetBranch: change.targetBranch ?? 'master',
          status: change.status ?? 'open',
          lastObservedAt: now,
          createdByActorType: 'human',
          createdByActorId: 'user-1',
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(changeRequestTasks).values({
          changeRequestId,
          taskId,
          workspaceId,
          linkedByActorType: 'human',
          linkedByActorId: 'user-1'
        })

        return changeRequestId
      })

    const seedTeamTask = (taskId: string, number: number) =>
      withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number }))

    it.live('takes the Task’s only open ChangeRequest, in preview and start, and works in its repository', () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-one-cr`
        const repoBindingId = `${id}-repo-other`

        yield* run(seedTeamTask(taskId, 9810))

        const changeRequestId = yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* db.insert(repoBindings).values({
                id: repoBindingId,
                workspaceId,
                provider: 'gitlab',
                host: 'gitlab.com',
                owner: repositoryOwner,
                name: 'other',
                defaultTargetBranch: 'master'
              })
              yield* seedLinkedChangeRequest(db, taskId, 9811, { status: 'merged' })
              yield* seedLinkedChangeRequest(db, taskId, 9812, { status: 'draft' })

              return yield* seedLinkedChangeRequest(db, taskId, 9813, { repoBindingId })
            })
          )
        )

        expect(yield* run(previewFor(changeRequestLoopSlug, 'GRT-9810'))).toMatchObject({
          missing: [],
          input: { changeRequestId },
          inferred: { changeRequestId }
        })

        const started = yield* run(startFor(changeRequestLoopSlug, 'GRT-9810'))

        expect(started.inferred).toMatchObject({ changeRequestId })
        expect(
          yield* run(
            withDb(db =>
              db
                .select({ input: runs.inputJson, repoBindingId: runs.repoBindingId, branch: runs.branch })
                .from(runs)
                .where(eq(runs.id, started.run.id))
            )
          )
        ).toMatchObject([{ input: { taskId, changeRequestId }, repoBindingId, branch: 'change-9813' }])
      })
    )

    it.live('names the Task’s open ChangeRequests when there are several, until the launch gives one', () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-two-crs`

        yield* run(seedTeamTask(taskId, 9820))

        const [first, second] = yield* run(
          withDb(db =>
            Effect.all([seedLinkedChangeRequest(db, taskId, 9821), seedLinkedChangeRequest(db, taskId, 9822)])
          )
        )

        const named = [first, 'Change 9821', 'merge_requests/9821', second, 'Change 9822', 'merge_requests/9822']
        const previewed = yield* run(previewFor(changeRequestLoopSlug, taskId))

        expect(previewed.missing).toEqual(['changeRequestId'])
        expect(previewed.input).not.toHaveProperty('changeRequestId')
        expect(previewed.message).toContain('GRT-9820 has 2 open ChangeRequests')

        const refused = yield* run(Effect.flip(startFor(changeRequestLoopSlug, taskId)))

        expect(refused).toMatchObject({ code: 'launch_input_missing' })

        for (const part of named) {
          expect(previewed.message).toContain(part)
          expect(refused.message).toContain(part)
        }

        const started = yield* run(
          withOperations(operations =>
            operations.start({
              ...forTask(changeRequestLoopSlug, taskId),
              input: { changeRequestId: second },
              actor,
              requestedByUserId: 'user-1'
            })
          )
        )

        expect(yield* run(inputOf(started.run.id))).toMatchObject({ taskId, changeRequestId: second })
      })
    )

    it.live('leaves out a ChangeRequest unlinked from the Task, and a Task in another Team than the launch', () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-unlinked-cr`

        yield* run(seedTeamTask(taskId, 9830))

        const changeRequestId = yield* run(withDb(db => seedLinkedChangeRequest(db, taskId, 9831)))

        const otherTeam = yield* run(
          withOperations(operations =>
            operations.preview({
              ...forTask(changeRequestLoopSlug, taskId),
              context: { teamId: `${id}-second-team`, repoBindingId: `${id}-repo` }
            })
          )
        )

        expect(otherTeam).toMatchObject({ missing: ['changeRequestId'] })

        yield* run(
          withDb(db =>
            db
              .update(changeRequestTasks)
              .set({ unlinkedAt: toDate(wallClockMillis()) })
              .where(eq(changeRequestTasks.changeRequestId, changeRequestId))
          )
        )

        expect(yield* run(previewFor(changeRequestLoopSlug, taskId))).toMatchObject({ missing: ['changeRequestId'] })
      })
    )

    const byWords = (words: string) => ({
      workspaceId,
      loop: changeRequestLoopSlug,
      words,
      context: {},
      authorize: () => Effect.void
    })

    it.live('names the choices for a launch whose words name the Task, rather than taking the words as one', () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-words-crs`

        yield* run(seedTeamTask(taskId, 9840))

        const [first, second] = yield* run(
          withDb(db =>
            Effect.all([seedLinkedChangeRequest(db, taskId, 9841), seedLinkedChangeRequest(db, taskId, 9842)])
          )
        )

        const previewed = yield* run(withOperations(operations => operations.preview(byWords('GRT-9840'))))

        expect(previewed).toMatchObject({ missing: ['changeRequestId'], input: {} })
        expect(previewed.message).toContain(first)
        expect(previewed.message).toContain(second)

        const refused = yield* run(
          Effect.flip(
            withOperations(operations =>
              operations.start({ ...byWords('GRT-9840'), actor, requestedByUserId: 'user-1' })
            )
          )
        )

        expect(refused).toMatchObject({ code: 'launch_input_missing' })
        expect(refused.message).toContain(first)
        expect(refused.message).toContain(second)
      })
    )

    it.live('does not swap a !N that names no open ChangeRequest for the Task’s', () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-bang-cr`

        yield* run(seedTeamTask(taskId, 9850))
        yield* run(
          withDb(db =>
            Effect.all([
              seedLinkedChangeRequest(db, taskId, 9851),
              seedLinkedChangeRequest(db, taskId, 9852, { status: 'merged' })
            ])
          )
        )

        for (const words of ['GRT-9850 !9852', 'GRT-9850 !7777'])
          expect(yield* run(withOperations(operations => operations.preview(byWords(words))))).toMatchObject({
            missing: ['changeRequestId'],
            input: {}
          })
      })
    )

    describe('a ChangeRequest with no Task', () => {
      const bangRepo = `${id}-repo-bang`

      const seedBangRepository = withDb(db =>
        Effect.gen(function* () {
          const [seeded] = yield* db.select().from(repoBindings).where(eq(repoBindings.id, bangRepo))

          if (seeded !== undefined) return
          yield* db.insert(repoBindings).values({
            id: bangRepo,
            workspaceId,
            teamId,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: repositoryOwner,
            name: 'bang',
            defaultTargetBranch: 'master'
          })
        })
      )

      const seedChangeRequest = (number: number, repoBindingId = bangRepo) =>
        withDb(db =>
          Effect.gen(function* () {
            const now = toDate(wallClockMillis())
            const changeRequestId = `${id}-cr-${number}`

            yield* db.insert(changeRequests).values({
              id: changeRequestId,
              workspaceId,
              teamId,
              repoBindingId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: repositoryOwner,
              repositoryName: 'bang',
              providerRepositoryId: '43',
              url: `https://gitlab.com/${repositoryOwner}/bang/-/merge_requests/${number}`,
              externalId: String(number),
              title: `Change ${number}`,
              sourceBranch: `change-${number}`,
              targetBranch: 'master',
              status: 'open',
              lastObservedAt: now,
              createdByActorType: 'human',
              createdByActorId: 'user-1',
              createdAt: now,
              updatedAt: now
            })

            return changeRequestId
          })
        )

      const rowOf = (runId: string) =>
        withDb(db =>
          db
            .select({
              input: runs.inputJson,
              repoBindingId: runs.repoBindingId,
              taskId: runs.taskId,
              branch: runs.branch
            })
            .from(runs)
            .where(eq(runs.id, runId))
        ).pipe(Effect.map(([row]) => row))

      it.live('starts on a !N in its repository, in that repository and with no Task', () =>
        Effect.gen(function* () {
          yield* run(seedBangRepository)
          const changeRequestId = yield* run(seedChangeRequest(9890))

          const started = yield* run(
            withOperations(operations =>
              operations.start({
                workspaceId,
                loop: changeRequestLoopSlug,
                words: '!9890',
                context: { remoteUrl: `https://gitlab.com/${repositoryOwner}/bang.git` },
                authorize: () => Effect.void,
                actor,
                requestedByUserId: 'user-1'
              })
            )
          )

          expect(started).not.toHaveProperty('task')
          expect(yield* run(rowOf(started.run.id))).toMatchObject({
            input: { changeRequestId },
            repoBindingId: bangRepo,
            taskId: null,
            branch: 'change-9890'
          })
          yield* run(withStore(store => store.stop(started.run.id)))
        })
      )

      it.live(
        'starts a Loop that takes a merged ChangeRequest on a !N that names one, from the branch it was given',
        () =>
          Effect.gen(function* () {
            yield* run(seedBangRepository)
            const changeRequestId = yield* run(seedChangeRequest(9897))

            yield* run(
              withDb(db =>
                db
                  .update(changeRequests)
                  .set({ status: 'merged', mergeRevision: 'f'.repeat(40) })
                  .where(eq(changeRequests.id, changeRequestId))
              )
            )

            const started = yield* run(
              withOperations(operations =>
                operations.start({
                  workspaceId,
                  loop: backportSlug,
                  words: '!9897',
                  input: { branch: 'release/1.x' },
                  context: { remoteUrl: `https://gitlab.com/${repositoryOwner}/bang.git`, branch: 'feature/elsewhere' },
                  authorize: () => Effect.void,
                  actor,
                  requestedByUserId: 'user-1'
                })
              )
            )

            expect(started).not.toHaveProperty('task')
            expect(yield* run(rowOf(started.run.id))).toMatchObject({
              input: { mergedChangeRequestId: changeRequestId, branch: 'release/1.x' },
              repoBindingId: bangRepo,
              taskId: null
            })
            yield* run(withStore(store => store.stop(started.run.id)))
          })
      )

      it.live('starts on a !N for the one Task its ChangeRequest delivers', () =>
        Effect.gen(function* () {
          yield* run(seedBangRepository)
          const changeRequestId = yield* run(seedChangeRequest(9894))
          const taskId = `${id}-task-bang`

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                yield* seedTask(db, { id: taskId, workspaceId, teamId, key: 'GRT', number: 9894 })
                yield* db.insert(changeRequestTasks).values({
                  changeRequestId,
                  taskId,
                  workspaceId,
                  linkedByActorType: 'human',
                  linkedByActorId: 'user-1'
                })
              })
            )
          )

          const started = yield* run(
            withOperations(operations =>
              operations.start({
                workspaceId,
                loop: changeRequestLoopSlug,
                words: '!9894',
                context: { remoteUrl: `https://gitlab.com/${repositoryOwner}/bang.git` },
                authorize: () => Effect.void,
                actor,
                requestedByUserId: 'user-1'
              })
            )
          )

          expect(started.task).toMatchObject({ id: taskId })
          expect(yield* run(rowOf(started.run.id))).toMatchObject({
            input: { changeRequestId },
            repoBindingId: bangRepo,
            taskId
          })
          yield* run(withStore(store => store.stop(started.run.id)))
        })
      )

      it.live('starts on a named ChangeRequest without a Task, as an optional taskId allows', () =>
        Effect.gen(function* () {
          yield* run(seedBangRepository)
          const changeRequestId = yield* run(seedChangeRequest(9891))

          const started = yield* run(
            withOperations(operations =>
              operations.start({
                workspaceId,
                loop: changeRequestLoopSlug,
                input: { changeRequestId },
                context: { repoBindingId: bangRepo },
                authorize: () => Effect.void,
                actor,
                requestedByUserId: 'user-1'
              })
            )
          )

          expect(yield* run(rowOf(started.run.id))).toMatchObject({
            input: { changeRequestId },
            repoBindingId: bangRepo,
            taskId: null
          })
          yield* run(withStore(store => store.stop(started.run.id)))
        })
      )

      it.live('refuses a ChangeRequest on another repository than the launch names, naming both', () =>
        Effect.gen(function* () {
          yield* run(seedBangRepository)
          const changeRequestId = yield* run(seedChangeRequest(9892))
          const elsewhere = `${id}-repo`

          const refused = yield* run(
            Effect.flip(
              withOperations(operations =>
                operations.start({
                  workspaceId,
                  loop: changeRequestLoopSlug,
                  input: { changeRequestId },
                  context: { repoBindingId: elsewhere },
                  authorize: () => Effect.void,
                  actor,
                  requestedByUserId: 'user-1'
                })
              )
            )
          )

          expect(refused).toMatchObject({ code: 'change_request_repository_mismatch' })
          expect(refused.message).toContain(bangRepo)
          expect(refused.message).toContain(elsewhere)
        })
      )

      it.live('refuses a ChangeRequest on another repository than the Input names, naming both', () =>
        Effect.gen(function* () {
          yield* run(seedBangRepository)
          const changeRequestId = yield* run(seedChangeRequest(9893))
          const elsewhere = `${id}-repo`

          const refused = yield* run(
            Effect.flip(
              withStore(store =>
                store.admit({
                  workspaceId,
                  teamId,
                  loop: changeRequestLoopSlug,
                  input: { changeRequestId, repoBindingId: elsewhere },
                  actor,
                  requestedByUserId: 'user-1'
                })
              )
            )
          )

          expect(refused).toMatchObject({ code: 'change_request_repository_mismatch' })
          expect(refused.message).toContain(bangRepo)
          expect(refused.message).toContain(elsewhere)
        })
      )
    })

    it.live('compares a Run reading a ChangeRequest with that ChangeRequest’s target', () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-read-target`

        yield* run(seedTeamTask(taskId, 9865))

        const changeRequestId = yield* run(
          withDb(db => seedLinkedChangeRequest(db, taskId, 9866, { targetBranch: 'release/2.x' }))
        )

        const started = yield* run(
          withOperations(operations =>
            operations.start({
              ...forTask(changeRequestReaderSlug, taskId),
              input: { changeRequestId },
              actor,
              requestedByUserId: 'user-1'
            })
          )
        )

        const [row] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, started.run.id))))

        expect(row?.baseBranch).toBe('release/2.x')
      })
    )

    it.live('leaves out an open ChangeRequest of another Team, which the Run could not act on', () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-team-crs`

        yield* run(seedTeamTask(taskId, 9860))

        const [workable] = yield* run(
          withDb(db =>
            Effect.all([
              seedLinkedChangeRequest(db, taskId, 9861),
              seedLinkedChangeRequest(db, taskId, 9862, { teamId: `${id}-second-team` }),
              seedLinkedChangeRequest(db, taskId, 9863, { teamId: null })
            ])
          )
        )

        expect(yield* run(previewFor(changeRequestLoopSlug, taskId))).toMatchObject({
          missing: [],
          input: { changeRequestId: workable }
        })
      })
    )

    it.live('starts in the ChangeRequest’s repository for a Team that owns none', () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-teamless-repo`
        const repoBindingId = `${id}-repo-teamless`

        yield* run(
          withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-second-team`, key: 'SEC', number: 9870 }))
        )

        const changeRequestId = yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* db.insert(repoBindings).values({
                id: repoBindingId,
                workspaceId,
                provider: 'gitlab',
                host: 'gitlab.com',
                owner: repositoryOwner,
                name: 'teamless',
                defaultTargetBranch: 'master'
              })

              return yield* seedLinkedChangeRequest(db, taskId, 9871, { repoBindingId, teamId: `${id}-second-team` })
            })
          )
        )

        expect(yield* run(previewFor(changeRequestLoopSlug, taskId))).toMatchObject({
          missing: [],
          input: { changeRequestId },
          inferred: { repoBindingId, changeRequestId }
        })

        const started = yield* run(startFor(changeRequestLoopSlug, taskId))

        expect(
          yield* run(
            withDb(db => db.select({ repoBindingId: runs.repoBindingId }).from(runs).where(eq(runs.id, started.run.id)))
          )
        ).toEqual([{ repoBindingId }])
      })
    )

    it.live('names the choices, and starts in the chosen one’s repository, for a Team that owns none', () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-teamless-crs`
        const repoBindingId = `${id}-repo-teamless-crs`
        const teamOfTask = { repoBindingId, teamId: `${id}-second-team` }

        yield* run(
          withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-second-team`, key: 'SEC', number: 9880 }))
        )

        const [first, second] = yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* db.insert(repoBindings).values({
                id: repoBindingId,
                workspaceId,
                provider: 'gitlab',
                host: 'gitlab.com',
                owner: repositoryOwner,
                name: 'teamless-crs',
                defaultTargetBranch: 'master'
              })

              return yield* Effect.all([
                seedLinkedChangeRequest(db, taskId, 9881, teamOfTask),
                seedLinkedChangeRequest(db, taskId, 9882, teamOfTask)
              ])
            })
          )
        )

        const previewed = yield* run(previewFor(changeRequestLoopSlug, taskId))

        expect(previewed.missing).toEqual(['changeRequestId'])
        expect(previewed.message).toContain(first)
        expect(previewed.message).toContain(second)

        const chosen = { ...forTask(changeRequestLoopSlug, taskId), input: { changeRequestId: second } }

        expect(yield* run(withOperations(operations => operations.preview(chosen)))).toMatchObject({ missing: [] })

        const started = yield* run(
          withOperations(operations => operations.start({ ...chosen, actor, requestedByUserId: 'user-1' }))
        )

        expect(
          yield* run(
            withDb(db => db.select({ repoBindingId: runs.repoBindingId }).from(runs).where(eq(runs.id, started.run.id)))
          )
        ).toEqual([{ repoBindingId }])
      })
    )
  })

  it.live('a fresh start of a Task replaces the ChangeRequest an earlier Run opened, rather than continuing it', () =>
    Effect.gen(function* () {
      const taskId = `${id}-task-fresh`
      const changeRequestId = `${id}-fresh-cr`

      yield* run(
        withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 8706 }))
      )

      const first = yield* run(startFor(taskBuilderSlug, taskId))

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            const now = toDate(wallClockMillis())
            const [row] = yield* db.select().from(runs).where(eq(runs.id, first.run.id))

            yield* db.update(runs).set({ status: 'failed' }).where(eq(runs.id, first.run.id))
            yield* db.insert(changeRequests).values({
              id: changeRequestId,
              workspaceId,
              teamId,
              repoBindingId: row?.repoBindingId ?? '',
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: repositoryOwner,
              repositoryName: 'platform',
              providerRepositoryId: '42',
              url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/8706`,
              externalId: '8706',
              title: 'Round 1',
              sourceBranch: row?.branch ?? '',
              targetBranch: 'master',
              status: 'open',
              lastObservedAt: now,
              createdByActorType: 'agent',
              createdByActorId: `run:${first.run.id}`,
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(changeRequestTasks).values({
              changeRequestId,
              taskId,
              workspaceId,
              linkedByActorType: 'agent',
              linkedByActorId: `run:${first.run.id}`
            })
          })
        )
      )

      const fresh = yield* run(
        withOperations(operations =>
          operations.start({ ...forTask(taskBuilderSlug, taskId), fresh: true, actor, requestedByUserId: 'user-1' })
        )
      )

      const [row] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, fresh.run.id))))

      expect(row?.supersedesChangeRequestId).toBe(changeRequestId)
    })
  )

  it.live('refuses a fresh second Build on a Task whose first has not settled, naming it, and starts none', () =>
    Effect.gen(function* () {
      const taskId = `${id}-task-second-start`

      yield* run(
        withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 10331 }))
      )

      const first = yield* run(startFor('build', 'GRT-10331'))

      const byInput = withOperations(operations =>
        operations.start({
          workspaceId,
          loop: 'build',
          context: {},
          input: { taskId },
          fresh: true,
          authorize: () => Effect.void,
          actor,
          requestedByUserId: 'user-1'
        })
      )

      expect(yield* run(Effect.flip(byInput))).toMatchObject({ code: 'task_run_unsettled' })

      const refused = yield* run(Effect.flip(freshStartFor('build', 'GRT-10331')))

      expect(refused).toMatchObject({
        code: 'task_run_unsettled',
        message: `GRT-10331 already has Run ${first.run.id}, which has not settled; wait for it, or stop it first`
      })
      expect(
        (yield* run(withDb(db => db.select({ id: runs.id }).from(runs).where(eq(runs.taskId, taskId))))).map(
          row => row.id
        )
      ).toEqual([first.run.id])

      yield* run(withStore(store => store.stop(first.run.id)))

      const again = yield* run(startFor('build', 'GRT-10331'))

      expect(again.run).toMatchObject({ taskId })

      yield* run(withStore(store => store.stop(again.run.id)))
    })
  )

  it.live('refuses an offer taken fresh to start Build again while its other Run has not settled', () =>
    Effect.gen(function* () {
      const taskId = `${id}-task-offered-again`

      yield* run(
        withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 10333 }))
      )
      const first = yield* run(startFor('build', taskId))

      yield* run(withDb(db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, first.run.id))))

      const second = yield* run(startFor('build', taskId))

      const buildAgain = withOperations(operations =>
        operations.action({
          runId: first.run.id,
          actionId: 'build-again',
          fresh: true,
          actor,
          requestedByUserId: 'user-1'
        })
      )

      expect(yield* run(Effect.flip(buildAgain))).toMatchObject({
        code: 'task_run_unsettled',
        message: `GRT-10333 already has Run ${second.run.id}, which has not settled; wait for it, or stop it first`
      })
      expect(
        yield* run(withDb(db => db.select({ id: runs.id }).from(runs).where(eq(runs.taskId, taskId))))
      ).toHaveLength(2)

      yield* run(withStore(store => store.stop(second.run.id)))

      const again = yield* run(buildAgain)

      expect(again.run).toMatchObject({ taskId })
      yield* run(withStore(store => store.stop(again.run.id)))
    })
  )

  it.live('resolves Build in the Task’s Team even when the context Team overrides it with a reader', () =>
    Effect.gen(function* () {
      const taskId = `${id}-build-team`
      const other = `${id}-reader-team`
      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* seedTeam(db, { workspaceId, teamId: other, key: 'RDO' })
            yield* seedTask(db, { id: taskId, workspaceId, teamId, key: 'GRT', number: 10335 })
          })
        )
      )
      yield* run(
        deployedLoop({
          workspaceId,
          teamId: other,
          loopSlug: 'build',
          digest: digestSha256(other, 'hex'),
          manifest: { id: 'build', capabilities: [], checkout: 'read', input: taskInput },
          bundle: 'reader'
        })
      )
      const first = yield* run(startFor('build', taskId))

      const refused = yield* run(
        Effect.flip(
          withOperations(operations =>
            operations.start({
              ...forTask('build', taskId),
              fresh: true,
              context: { teamId: other },
              actor,
              requestedByUserId: 'user-1',
              authorize: authorized =>
                Effect.sync(() => {
                  expect(authorized).toBe(teamId)
                })
            })
          )
        )
      )

      expect(refused).toMatchObject({ code: 'task_run_unsettled' })
      expect(refused.message).toContain(first.run.id)
    })
  )

  it.live('withholds a private Build’s id after the Task moves to a public Team', () =>
    Effect.gen(function* () {
      const taskId = `${id}-moved-build`
      const privateId = `${id}-former-team`
      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* seedTeam(db, { workspaceId, teamId: privateId, key: 'FRM' })
            yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateId))
            yield* seedTask(db, { id: taskId, workspaceId, teamId, key: 'GRT', number: 10334 })
          })
        )
      )
      const first = yield* run(startFor('build', taskId))
      yield* run(withDb(db => db.update(runs).set({ teamId: privateId }).where(eq(runs.id, first.run.id))))

      const refused = yield* run(
        Effect.flip(freshStartFor('build', taskId)).pipe(Effect.provideService(TeamReader, { person: 'user-2' }))
      )

      expect(refused).toMatchObject({ code: 'task_run_unsettled' })
      expect(refused.message).not.toContain(first.run.id)

      const old = yield* run(
        withStore(store =>
          store.admit({
            workspaceId,
            teamId,
            loop: 'build',
            input: { taskId },
            taskId,
            actor,
            requestedByUserId: 'user-1'
          })
        )
      )

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.update(runs).set({ status: 'failed', branch: 'old-branch' }).where(eq(runs.id, old.id))
            yield* db
              .update(tasks)
              .set({ teamId: privateId, stateId: seededStateId(privateId, 'Backlog'), taskKey: 'FRM-10334' })
              .where(eq(tasks.id, taskId))
          })
        )
      )
      const resume = withOperations(operations => operations.resume(old.id))
      const hidden = yield* run(Effect.flip(resume).pipe(Effect.provideService(TeamReader, { person: 'user-2' })))
      expect(hidden).toMatchObject({ code: 'task_run_unsettled' })
      expect(hidden.message).not.toContain('FRM-10334')
      expect(hidden.message).not.toContain(first.run.id)
    })
  )

  it.live('starts a second Run of another writing Loop while the first has not settled', () =>
    Effect.gen(function* () {
      const taskId = `${id}-task-second-writer`

      yield* run(
        withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 10332 }))
      )

      const first = yield* run(startFor(taskBuilderSlug, 'GRT-10332'))
      const second = yield* run(startFor(taskBuilderSlug, 'GRT-10332'))

      expect(second.run.id).not.toBe(first.run.id)
      expect(second.run).toMatchObject({ taskId })
    })
  )

  it.live('asks for a repository to build a Task whose Team owns none, and keeps the Run in the Task’s Team', () =>
    Effect.gen(function* () {
      const taskId = `${id}-task-no-repository`
      const secondTeamId = `${id}-unbound-team`

      yield* run(
        withDb(db =>
          Effect.andThen(seedTeam(db, { workspaceId, teamId: secondTeamId, key: 'UNB', name: 'Unbound' }), () =>
            seedTask(db, { id: taskId, workspaceId, teamId: secondTeamId, key: 'UNB', number: 8702 })
          )
        )
      )

      const previewed = yield* run(previewFor(taskBuilderSlug, taskId))

      expect(previewed).toMatchObject({ missing: ['repository'], teamId: secondTeamId })
      expect(yield* failure(startFor(taskBuilderSlug, taskId))).toBe('launch_input_missing')

      const started = yield* run(startFor(taskBuilderSlug, taskId, { repoBindingId: `${id}-repo` }))

      expect(started).toMatchObject({
        run: { teamId: secondTeamId, taskId },
        inferred: { repoBindingId: `${id}-repo` }
      })
      expect(yield* run(inputOf(started.run.id))).toMatchObject({ taskId })
    })
  )

  it.live('builds in the repository a Team’s earlier Run used when the Team owns none and has no default', () =>
    Effect.gen(function* () {
      const [first, second] = [`${id}-task-used-first`, `${id}-task-used-second`]
      const teamId = `${id}-used-team`

      yield* run(
        withDb(db =>
          Effect.all([
            seedTeam(db, { workspaceId, teamId, key: 'USE', name: 'Used' }),
            seedTask(db, { id: first, workspaceId, teamId, key: 'USE', number: 8730, repoBindingId: `${id}-repo` }),
            seedTask(db, { id: second, workspaceId, teamId, key: 'USE', number: 8731 })
          ])
        )
      )

      const earlier = yield* run(startFor(taskBuilderSlug, first))

      expect(yield* run(previewFor(taskBuilderSlug, second))).toMatchObject({
        missing: [],
        teamId,
        inferred: { repoBindingId: `${id}-repo` }
      })

      const started = yield* run(startFor(taskBuilderSlug, second))
      const [row] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, started.run.id))))

      expect(row?.repoBindingId).toBe(`${id}-repo`)
      expect(started).toMatchObject({ inferred: { repoBindingId: `${id}-repo` } })

      yield* run(withStore(store => Effect.all([store.stop(earlier.run.id), store.stop(started.run.id)])))
    })
  )

  it.live('builds in the repository a Task’s own Runs used, and asks when its Team’s Runs used several', () =>
    Effect.gen(function* () {
      const [inPlatform, inInfra, unnamed, ranInInfra] = [
        `${id}-task-mixed-platform`,
        `${id}-task-mixed-infra`,
        `${id}-task-mixed`,
        `${id}-task-mixed-ran`
      ]

      const [teamId, infra] = [`${id}-mixed-team`, `${id}-repo-mixed-infra`]

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.insert(repoBindings).values({
              id: infra,
              workspaceId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: repositoryOwner,
              name: 'infra',
              defaultTargetBranch: 'master'
            })
            yield* seedTeam(db, { workspaceId, teamId, key: 'MIX', name: 'Mixed' })
            yield* Effect.all([
              seedTask(db, {
                id: inPlatform,
                workspaceId,
                teamId,
                key: 'MIX',
                number: 8740,
                repoBindingId: `${id}-repo`
              }),
              seedTask(db, { id: inInfra, workspaceId, teamId, key: 'MIX', number: 8741, repoBindingId: infra }),
              seedTask(db, { id: unnamed, workspaceId, teamId, key: 'MIX', number: 8742 }),
              seedTask(db, { id: ranInInfra, workspaceId, teamId, key: 'MIX', number: 8743, repoBindingId: infra })
            ])
          })
        )
      )

      const earlier = yield* run(
        Effect.all([
          startFor(taskBuilderSlug, inPlatform),
          startFor(taskBuilderSlug, inInfra),
          startFor(taskBuilderSlug, ranInInfra)
        ])
      )

      yield* run(withDb(db => db.update(tasks).set({ repoBindingId: null }).where(eq(tasks.id, ranInInfra))))

      expect(yield* run(previewFor(taskBuilderSlug, unnamed))).toMatchObject({ missing: ['repository'], teamId })
      expect(yield* failure(startFor(taskBuilderSlug, unnamed))).toBe('launch_input_missing')
      expect(yield* run(previewFor(taskBuilderSlug, ranInInfra))).toMatchObject({
        missing: [],
        teamId,
        inferred: { repoBindingId: infra }
      })

      yield* run(withStore(store => Effect.forEach(earlier, started => store.stop(started.run.id))))
    })
  )

  const typed = (taskId: string, number: number, typeName: string) =>
    run(withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number, typeName })))

  const typeOf = (taskId: string | undefined) =>
    run(
      withDb(db =>
        db
          .select({ name: taskTypes.name })
          .from(tasks)
          .innerJoin(taskTypes, eq(taskTypes.id, tasks.typeId))
          .where(eq(tasks.id, taskId ?? ''))
      )
    ).pipe(Effect.map(([row]) => row?.name))

  it.live('starts a Task’s Type’s default Loop with its Outcome: Build for a Bug, Research for an Investigation', () =>
    Effect.gen(function* () {
      const [bug, investigation] = [`${id}-task-bug`, `${id}-task-investigation`]

      yield* typed(bug, 8720, 'Bug')
      yield* typed(investigation, 8721, 'Investigation')

      expect(yield* run(previewFor(undefined, bug))).toMatchObject({
        loop: { id: 'build' },
        missing: [],
        inferred: { outcome: 'bug' }
      })

      const built = yield* run(startFor(undefined, bug))
      const researched = yield* run(startFor(undefined, 'GRT-8721'))

      expect([built.run.loopId, researched.run.loopId]).toEqual(['build', 'research'])
      expect(yield* run(inputOf(built.run.id))).toEqual({ taskId: bug, outcome: 'bug' })
      expect(yield* run(inputOf(researched.run.id))).toEqual({ taskId: investigation, outcome: 'investigation' })
    })
  )

  it.live(
    'reports the Loop missing for a Type with none or one that no longer resolves, and starts any other Loop',
    () =>
      Effect.gen(function* () {
        const [docs, migration] = [`${id}-task-docs`, `${id}-task-migration`]

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* db
                .update(taskTypes)
                .set({ defaultLoop: null })
                .where(and(eq(taskTypes.workspaceId, workspaceId), eq(taskTypes.name, 'Docs')))
              yield* db
                .update(taskTypes)
                .set({ defaultLoop: `${id}-gone` })
                .where(and(eq(taskTypes.workspaceId, workspaceId), eq(taskTypes.name, 'Migration')))
            })
          )
        )
        yield* typed(docs, 8722, 'Docs')
        yield* typed(migration, 8723, 'Migration')

        expect(yield* run(previewFor(undefined, docs))).toMatchObject({ missing: ['loop'] })
        expect(yield* run(previewFor(undefined, migration))).toMatchObject({
          loop: { id: `${id}-gone` },
          missing: ['loop']
        })
        expect(yield* failure(startFor(undefined, docs))).toBe('launch_input_missing')
        expect(yield* failure(startFor(undefined, migration))).toBe('launch_input_missing')
        expect(yield* run(startFor(taskReaderSlug, docs))).toMatchObject({
          run: { taskId: docs, loopId: taskReaderSlug }
        })
      })
  )

  it.live('gives a Task made from launch words the first Type with the inferred Outcome, else the default', () =>
    Effect.gen(function* () {
      const fixing = yield* run(start('fix the login for Ada', { teamId }))
      const plain = yield* run(start('Ada', { teamId }))

      expect(fixing.inferred.outcome).toBe('bug')
      expect(yield* typeOf(fixing.task?.id)).toBe('Bug')
      expect(yield* typeOf(plain.task?.id)).toBe('Feature')
    })
  )

  it.live('lists a Task’s Runs newest first, with their open Questions and artifacts, and each Task’s latest Run', () =>
    Effect.gen(function* () {
      const taskId = `${id}-task-runs`

      yield* run(
        withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 8703 }))
      )

      expect(yield* run(withOperations(operations => operations.forTask({ workspaceId, task: taskId })))).toEqual({
        items: [],
        changeRequests: []
      })

      const first = yield* run(startFor(taskReaderSlug, taskId))

      const second = yield* run(
        withOperations(operations =>
          operations.start({
            ...forTask(taskReaderSlug, 'GRT-8703'),
            fresh: true,
            actor,
            requestedByUserId: 'user-1'
          })
        )
      )

      const claimed = yield* run(claimAs(second.run.id, { wholeWorkspace: true }))

      if (claimed === undefined) return yield* Effect.die('the Run was not claimed')
      const lease = leaseOf(claimed)
      const question = yield* run(askIn(lease, 'scope'))

      yield* run(
        withStore(store => store.recordActivity(lease, { name: 'ask/scope', attempt: 1, exit: journalSuccess(null) }))
      )

      const { artifactId } = yield* run(
        withStore(store =>
          store.storeArtifact(lease, { step: 'report', kind: 'research_report', title: 'Report', text: 'Done.' })
        )
      )

      yield* run(withStore(store => store.suspend(lease)))

      const listed = yield* run(withOperations(operations => operations.forTask({ workspaceId, task: 'GRT-8703' })))

      expect(listed.items.map(item => item.run.id)).toEqual([second.run.id, first.run.id])
      expect(listed.items[0]).toMatchObject({
        loop: { id: taskReaderSlug },
        questions: [{ id: question.id }],
        artifacts: [{ id: artifactId, kind: 'research_report', title: 'Report' }],
        evidence: 0
      })
      expect(listed.items[1]).toMatchObject({ questions: [], artifacts: [] })
      expect(listed.items[0]?.miniGraph).toEqual(['needs_you'])

      // Both Runs share one Kit version, read once; each gets its Loop's declared manifest.
      const manifests = yield* run(
        withDb(db =>
          Effect.flatMap(
            db
              .select()
              .from(runs)
              .where(inArray(runs.id, [first.run.id, second.run.id])),
            rows => Effect.map(runManifests(db, rows), manifestOf => rows.map(manifestOf))
          )
        )
      )

      expect(manifests).toMatchObject([
        { id: taskReaderSlug, checkout: 'read' },
        { id: taskReaderSlug, checkout: 'read' }
      ])

      // A Run's manifest alone is its Loop's, picked out of a version that declares others around it.
      let picked: readonly (JsonValue | undefined)[] = []

      yield* run(
        withDb(db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              const [row] = yield* tx.select().from(runs).where(eq(runs.id, first.run.id))

              if (row?.kitVersionId == null) return yield* new TestFailure({ message: 'no Kit version' })
              yield* tx
                .update(kitVersions)
                .set({
                  declarationsJson: sql`jsonb_set(${kitVersions.declarationsJson}, '{loops}', '[{"id": "decoy", "checkout": "write"}]'::jsonb || (${kitVersions.declarationsJson} -> 'loops') || '[{"id": "decoy-2"}]'::jsonb)`
                })
                .where(eq(kitVersions.id, row.kitVersionId))
              picked = [yield* runManifest(tx, row), (yield* runManifests(tx, [row]))(row)]

              return yield* new TestFailure({ message: 'rolled back' })
            })
          )
        ).pipe(Effect.flip)
      )

      // Read for many Runs at once, it leaves out the outline, which is most of it.
      expect(picked[0]).toMatchObject({ id: taskReaderSlug, checkout: 'read', outline: expect.any(Array) })
      expect(picked[0]).toEqual({ ...Object(picked[1]), outline: expect.any(Array) })
      expect(picked[1]).not.toHaveProperty('outline')

      const asking = expect.objectContaining({ kind: 'needs_you', reason: question.prompt, action: { kind: 'answer' } })

      expect(
        yield* run(
          withOperations(operations => operations.latestForTasks({ workspaceId, taskIds: [taskId, `${id}-no-runs`] }))
        )
      ).toEqual({
        items: [
          {
            taskId,
            runId: second.run.id,
            status: 'running',
            display: { state: 'needs_you', retried: false, summary: question.prompt },
            projectedStatus: asking,
            agent: {
              runId: second.run.id,
              loop: { id: taskReaderSlug, title: taskReaderSlug },
              display: { state: 'needs_you', retried: false, summary: question.prompt },
              projectedStatus: asking
            }
          }
        ]
      })
    })
  )

  it.live('serves a Task’s Run that completed out of line with its Intent as succeeded, keeping its verdict', () =>
    Effect.gen(function* () {
      const taskId = `${id}-not-aligned`

      yield* run(
        withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 8704 }))
      )

      const started = yield* run(startFor(taskReaderSlug, taskId))
      const judgedAt = toDate(wallClockMillis())

      yield* run(
        withDb(db =>
          db
            .update(runs)
            .set({
              status: 'completed',
              completedAt: judgedAt,
              alignmentJson: {
                verdict: 'not_aligned',
                reasons: ['Skipped the tests'],
                intentVersion: 1,
                judgedAt: judgedAt.toISOString()
              }
            })
            .where(eq(runs.id, started.run.id))
        )
      )

      const succeeded = { state: 'succeeded', retried: false }

      expect(
        (yield* run(withOperations(operations => operations.forTask({ workspaceId, task: taskId })))).items.map(
          item => item.display
        )
      ).toEqual([succeeded])
      expect(
        yield* run(withOperations(operations => operations.latestForTasks({ workspaceId, taskIds: [taskId] })))
      ).toMatchObject({
        items: [{ taskId, runId: started.run.id, display: succeeded, projectedStatus: { kind: 'succeeded' } }]
      })
      expect(
        (yield* run(
          withDb(db => db.select({ alignment: runs.alignmentJson }).from(runs).where(eq(runs.id, started.run.id)))
        ))[0]?.alignment
      ).toMatchObject({ verdict: 'not_aligned', reasons: ['Skipped the tests'] })
    })
  )

  it.live('leaves a Run in no Team to Workspace-wide Runners and its requester’s personal Runner', () =>
    Effect.gen(function* () {
      const started = yield* run(startWithInput(greeterSlug, { name: 'Bo' }))

      expect(yield* run(claimAs(started.run.id, { teamIds: [teamId] }))).toBeUndefined()
      expect(yield* run(claimAs(started.run.id, { owner: 'someone-else' }))).toBeUndefined()

      const claimed = yield* run(claimAs(started.run.id, { owner: 'user-1' }))

      expect(claimed?.runId).toBe(started.run.id)

      if (claimed !== undefined) yield* run(withStore(store => store.suspend(leaseOf(claimed))))
    })
  )

  it.live('gives a Run in one of the Workspace’s Teams to Runners of every Team, which list none', () =>
    Effect.gen(function* () {
      // The personal Runner is its requester's: the Run's Kit is a dev version deployed for them.
      for (const scope of [{ wholeWorkspace: true }, { everyTeam: true, owner: 'user-1' }]) {
        const started = yield* run(start('Ada', { teamId }))

        expect(yield* run(claimAs(started.run.id, { teamIds: [`${id}-another-team`] }))).toBeUndefined()

        const claimed = yield* run(claimAs(started.run.id, scope))

        expect(claimed?.runId).toBe(started.run.id)

        if (claimed !== undefined) yield* run(withStore(store => store.suspend(leaseOf(claimed))))
      }
    })
  )

  const askIn = (lease: ProgramLease, step: string) =>
    withStore(store =>
      store.putQuestion(lease, { step, prompt: `${step}?`, options: ['yes', 'no'], deferredName: `ask/${step}` })
    )

  const answer = (runId: string, value: string, question?: string) =>
    withOperations(operations =>
      operations.answer({
        runId,
        value,
        ...(question === undefined ? undefined : { question }),
        answeredByUserId: 'user-1',
        idempotencyKey: createId(),
        authorize: () => Effect.void
      })
    )

  it.live('answers the only open Question, needs a name or id among several, and changes nothing on a refusal', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(askIn(lease, 'first'))

      const waited = yield* run(
        withOperations(operations => operations.wait({ runId: admitted.id, until: 'attention', timeoutMillis: 5_000 }))
      )

      expect(waited).toMatchObject({
        reason: 'question',
        run: { projectedStatus: { kind: 'needs_you', action: { kind: 'answer' } } },
        questions: [{ stepKey: 'first' }]
      })
      expect(yield* failure(answer(admitted.id, 'maybe'))).toBe('answer_not_offered')
      expect((yield* run(withStore(store => store.waiting(admitted.id)))).map(waiting => waiting.name)).toEqual([
        'first'
      ])

      yield* run(askIn(lease, 'second'))
      expect(yield* failure(answer(admitted.id, 'yes'))).toBe('question_name_required')
      expect(yield* run(answer(admitted.id, 'yes', 'second'))).toMatchObject({ stepKey: 'second', status: 'answered' })
      // By id, as when two Questions share a name.
      const first = waited.questions[0]?.id ?? ''
      expect(yield* run(answer(admitted.id, 'no', first))).toMatchObject({ stepKey: 'first', answer: { value: 'no' } })
      expect(yield* failure(answer(admitted.id, 'no'))).toBe('question_not_open')
    })
  )

  it.live('publishes the Run’s changes to live subscribers of its Team', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(askIn(lease, 'publish'))
      yield* run(withStore(store => store.suspend(lease)))
      yield* run(answer(admitted.id, 'yes'))

      const published = yield* run(
        withDb(db =>
          db
            .select({ type: liveEvents.type, teamId: liveEvents.teamId, data: liveEvents.dataJson })
            .from(liveEvents)
            .where(and(eq(liveEvents.workspaceId, workspaceId), sql`${liveEvents.dataJson}->>'runId' = ${admitted.id}`))
            .orderBy(liveEvents.commitPosition)
        )
      )

      expect(published).toEqual([
        {
          type: 'dev.kitman.run.status.changed.v1',
          teamId,
          data: {
            kind: 'run',
            operation: 'status_changed',
            workspaceId,
            teamId,
            runId: admitted.id,
            status: 'running'
          }
        },
        expect.objectContaining({
          type: 'dev.kitman.run.step.changed.v1',
          data: expect.objectContaining({ stepKey: 'publish' })
        }),
        // Answering changes the Question and resolves its deferred in one transaction, which publishes the Run once.
        expect.objectContaining({
          type: 'dev.kitman.run.step.changed.v1',
          data: expect.objectContaining({ stepKey: 'ask/publish', operation: 'updated' })
        })
      ])
    })
  )

  it.live("publishes an agent's Question being asked and answered, so every open review queue sees it", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'draft'))

      yield* run(withStore(store => store.suspend(lease)))

      const questionId = `${admitted.id}-agent-question`

      const stepChanges = withDb(db =>
        db
          .select({ type: liveEvents.type })
          .from(liveEvents)
          .where(
            and(
              eq(liveEvents.workspaceId, workspaceId),
              eq(liveEvents.type, 'dev.kitman.run.step.changed.v1'),
              sql`${liveEvents.dataJson}->>'runId' = ${admitted.id}`
            )
          )
      )

      const before = (yield* run(stepChanges)).length

      yield* run(
        withDb(db =>
          db.insert(questions).values({
            id: questionId,
            workspaceId,
            teamId,
            runId: admitted.id,
            stepKey: 'draft',
            waitId: `${admitted.id}-agent-wait`,
            prompt: 'Which branch?',
            stepAttemptId: launched.stepAttemptId,
            responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
            status: 'open'
          })
        )
      )

      const asked = (yield* run(stepChanges)).length

      yield* run(withDb(db => db.update(questions).set({ status: 'answered' }).where(eq(questions.id, questionId))))

      expect([asked - before, (yield* run(stepChanges)).length - asked]).toEqual([1, 1])
    })
  )

  it.live('publishes a stopped Run’s status, which stands for the Steps it cancels', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'build'))
      yield* run(withStore(store => store.suspend(lease)))

      const eventsOfRun = withDb(db =>
        db
          .select({ type: liveEvents.type, commitPosition: liveEvents.commitPosition, data: liveEvents.dataJson })
          .from(liveEvents)
          .where(and(eq(liveEvents.workspaceId, workspaceId), sql`${liveEvents.dataJson}->>'runId' = ${admitted.id}`))
          .orderBy(liveEvents.commitPosition)
      )

      const before = (yield* run(eventsOfRun)).length
      yield* run(withStore(store => store.stop(admitted.id)))

      // Stopping cancels the waiting Step in the transaction that cancels the Run.
      expect((yield* run(eventsOfRun)).slice(before)).toEqual([
        expect.objectContaining({
          type: 'dev.kitman.run.status.changed.v1',
          data: expect.objectContaining({ status: 'canceled' })
        })
      ])
    })
  )

  it.live('stops a Run while one of its Steps settles, each taking the Step and then the Run', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const { stepAttemptId } = yield* run(launchStep(lease, 'build'))
      yield* run(withStore(store => store.suspend(lease)))
      const settlerPid = yield* Deferred.make<number>()
      const stopWaits = yield* Deferred.make<void>()
      const ofRun = eq(runs.id, admitted.id)

      // What a settling Step does: lock its attempt, then its Run.
      const settling = yield* Effect.forkChild(
        run(
          withDb(db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const [backend] = yield* tx
                  .select({ pid: sql<number>`pg_backend_pid()` })
                  .from(runs)
                  .where(ofRun)

                yield* tx
                  .select({ id: stepAttempts.id })
                  .from(stepAttempts)
                  .where(eq(stepAttempts.id, stepAttemptId))
                  .for('update')
                yield* Deferred.succeed(settlerPid, backend?.pid ?? 0)
                yield* Deferred.await(stopWaits)
                yield* tx.execute(sql`set local lock_timeout = '500ms'`)
                yield* tx.select({ id: runs.id }).from(runs).where(ofRun).for('no key update')
              })
            )
          )
        )
      )

      const pid = yield* Deferred.await(settlerPid)
      const stopping = yield* Effect.forkChild(run(withStore(store => store.stop(admitted.id))))

      // The stop has reached the settling Step's lock, holding whatever it took first.
      yield* run(
        withDb(db =>
          db
            .select({
              blocked: sql<boolean>`exists (select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid)))`
            })
            .from(runs)
            .where(ofRun)
        )
      ).pipe(Effect.repeat({ until: ([row]) => row?.blocked === true, schedule: Schedule.spaced('20 millis') }))
      yield* Deferred.succeed(stopWaits, undefined)

      yield* Fiber.join(settling)
      yield* Fiber.join(stopping)

      expect(yield* run(withDb(db => db.select({ status: runs.status }).from(runs).where(ofRun)))).toEqual([
        { status: 'canceled' }
      ])
    })
  )

  /** Holds a Run as stopping it does, runs `act` under its lease until that waits on the Run, then takes the Work Unit. */
  const actsWhileRunStops = (
    act: (lease: ReturnType<typeof leaseOf>) => Effect.Effect<unknown, Error, ProgramRunStore>
  ) =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const stopperPid = yield* Deferred.make<number>()
      const actWaits = yield* Deferred.make<void>()
      const ofRun = eq(runs.id, admitted.id)

      // What stopping a Run does: lock the Run, then its Work Unit.
      const stopping = yield* Effect.forkChild(
        run(
          withDb(db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const [backend] = yield* tx
                  .select({ pid: sql<number>`pg_backend_pid()` })
                  .from(runs)
                  .where(ofRun)
                  .for('no key update')

                yield* Deferred.succeed(stopperPid, backend?.pid ?? 0)
                yield* Deferred.await(actWaits)
                yield* tx.execute(sql`set local lock_timeout = '500ms'`)
                yield* tx
                  .select({ id: workUnits.id })
                  .from(workUnits)
                  .where(eq(workUnits.id, lease.workUnitId))
                  .for('update')
              })
            )
          )
        )
      )

      const pid = yield* Deferred.await(stopperPid)
      const acting = yield* Effect.forkChild(run(act(lease)))

      // It has reached the stop's lock, holding whatever it took first.
      yield* run(
        withDb(db =>
          db
            .select({
              blocked: sql<boolean>`exists (select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid)))`
            })
            .from(runs)
            .where(ofRun)
        )
      ).pipe(Effect.repeat({ until: ([row]) => row?.blocked === true, schedule: Schedule.spaced('20 millis') }))
      yield* Deferred.succeed(actWaits, undefined)

      yield* Fiber.join(stopping)
      yield* Fiber.join(acting)
    })

  it.live('launches a Step while its Run is stopped, each taking the Run and then the Work Unit', () =>
    actsWhileRunStops(lease => launchStep(lease, 'build'))
  )

  it.live('starts waiting for an Event while its Run is stopped, each taking the Run and then the Work Unit', () =>
    actsWhileRunStops(lease =>
      withStore(store =>
        store.awaitEvent(lease, {
          deferredName: 'wait_for/approval',
          step: 'approval',
          event: 'change_request.approval',
          startedAt: toDate(wallClockMillis()),
          timeoutAt: toDate(wallClockMillis() + 60_000)
        })
      )
    )
  )

  /**
   * Holds a parent Run as stopping it does, runs `settle` on its Child Run until that waits on the parent, then takes
   * the Child Run as the parent's stop goes on to; it times out if `settle` took the Child first.
   */
  const settlesChildWhileParentStops = (
    settle: (childRunId: string) => Effect.Effect<unknown, Error, ProgramRunStore | RunOperations>,
    before: (childRunId: string) => Effect.Effect<unknown, Error, ProgramRunStore> = () => Effect.void
  ) =>
    Effect.gen(function* () {
      const parent = yield* run(admit())
      const parentLease = leaseOf(yield* run(claimRun(parent.id)))

      const child = yield* run(
        withStore(store =>
          store.admitChild(parentLease, { step: 'child', loop: loopSlug, input: {}, deferredName: 'call/child' })
        )
      )

      yield* run(withStore(store => store.suspend(parentLease)))
      yield* run(before(child.runId))
      const stopperPid = yield* Deferred.make<number>()
      const childWaits = yield* Deferred.make<void>()

      const stopping = yield* Effect.forkChild(
        run(
          withDb(db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const [backend] = yield* tx
                  .select({ pid: sql<number>`pg_backend_pid()` })
                  .from(runs)
                  .where(eq(runs.id, parent.id))
                  .for('no key update')

                yield* Deferred.succeed(stopperPid, backend?.pid ?? 0)
                yield* Deferred.await(childWaits)
                yield* tx.execute(sql`set local lock_timeout = '500ms'`)
                yield* tx.select({ id: runs.id }).from(runs).where(eq(runs.id, child.runId)).for('no key update')
              })
            )
          )
        )
      )

      const pid = yield* Deferred.await(stopperPid)
      const settling = yield* Effect.forkChild(run(settle(child.runId)))

      yield* run(
        withDb(db =>
          db
            .select({
              blocked: sql<boolean>`exists (select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid)))`
            })
            .from(runs)
            .where(eq(runs.id, parent.id))
        )
      ).pipe(Effect.repeat({ until: ([row]) => row?.blocked === true, schedule: Schedule.spaced('20 millis') }))
      yield* Deferred.succeed(childWaits, undefined)

      yield* Fiber.join(stopping)
      yield* Fiber.join(settling)
    })

  it.live('stops a Child Run while its parent stops, each taking the parent and then the Child', () =>
    settlesChildWhileParentStops(childRunId => withStore(store => store.stop(childRunId)))
  )

  it.live('resumes a Child Run while its parent stops, each taking the parent and then the Child', () =>
    settlesChildWhileParentStops(
      childRunId => withOperations(operations => operations.resume(childRunId)),
      childRunId => withStore(store => store.stop(childRunId))
    )
  )

  it.live('finishes a Child Run while its parent stops, each taking the parent and then the Child', () =>
    settlesChildWhileParentStops(childRunId =>
      Effect.gen(function* () {
        const childLease = leaseOf(yield* claimRun(childRunId))
        yield* withStore(store => store.finish(childLease, { status: 'completed', output: {} }))
      })
    )
  )

  it.live('answers a Question while its Run is stopped, each taking the Run and then the Question', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const question = yield* run(askIn(lease, 'confirm'))
      yield* run(withStore(store => store.suspend(lease)))
      const stopperPid = yield* Deferred.make<number>()
      const answerWaits = yield* Deferred.make<void>()
      const ofRun = eq(runs.id, admitted.id)

      // What stopping a Run does: lock the Run, then cancel its open Questions.
      const stopping = yield* Effect.forkChild(
        run(
          withDb(db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const [backend] = yield* tx
                  .select({ pid: sql<number>`pg_backend_pid()` })
                  .from(runs)
                  .where(ofRun)
                  .for('no key update')

                yield* Deferred.succeed(stopperPid, backend?.pid ?? 0)
                yield* Deferred.await(answerWaits)
                yield* tx.execute(sql`set local lock_timeout = '500ms'`)
                yield* tx
                  .select({ id: questions.id })
                  .from(questions)
                  .where(eq(questions.id, question.id))
                  .for('update')
              })
            )
          )
        )
      )

      const pid = yield* Deferred.await(stopperPid)

      const answering = yield* Effect.forkChild(
        run(
          withStore(store =>
            store.answerQuestion({
              questionId: question.id,
              value: 'yes',
              answeredByUserId: 'user-1',
              idempotencyKey: createId()
            })
          )
        )
      )

      yield* run(
        withDb(db =>
          db
            .select({
              blocked: sql<boolean>`exists (select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid)))`
            })
            .from(runs)
            .where(ofRun)
        )
      ).pipe(Effect.repeat({ until: ([row]) => row?.blocked === true, schedule: Schedule.spaced('20 millis') }))
      yield* Deferred.succeed(answerWaits, undefined)

      yield* Fiber.join(stopping)
      yield* Fiber.join(answering)
    })
  )

  it.live('resumes a stopped Run on its digest, retrying unfinished Steps and repeating no finished one', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const done = yield* run(launchStep(lease, 'done'))
      yield* run(launchStep(lease, 'open'))
      yield* run(askIn(lease, 'confirm'))

      const child = yield* run(
        withStore(store =>
          store.admitChild(lease, { step: 'child', loop: loopSlug, input: {}, deferredName: 'call/child' })
        )
      )

      yield* run(withStore(store => store.suspend(lease)))
      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { ok: true } })
            .where(eq(stepAttempts.id, done.stepAttemptId))
        )
      )

      const claimedDone = yield* run(
        Effect.gen(function* () {
          for (let tries = 0; tries < 20; tries++) {
            const claimed = yield* claimStepOf(admitted.id)

            if (claimed.attempt.id === done.stepAttemptId) return claimed
            yield* withStore(store => store.releaseAgentStep(stepLease(claimed)))
          }

          return yield* Effect.die('done Step not claimed')
        })
      )

      yield* run(withStore(store => store.completeAgentStep(stepLease(claimedDone), { status: 'completed' })))

      const stopWait = withOperations(operations =>
        operations.wait({ runId: admitted.id, until: 'finished', timeoutMillis: 5_000 })
      )

      yield* run(withStore(store => store.stop(admitted.id)))
      expect((yield* run(stopWait)).reason).toBe('stopped')

      expect(yield* run(withOperations(operations => operations.actions(admitted.id)))).toEqual([
        { id: 'resume', kind: 'resume', title: 'Resume the Run' }
      ])

      const resumed = yield* run(
        withOperations(operations =>
          operations.action({ runId: admitted.id, actionId: 'resume', actor, requestedByUserId: 'user-1' })
        )
      )

      expect(resumed.run).toMatchObject({ status: 'running', loopDigest: digest })

      const shown = yield* run(withOperations(operations => operations.show(admitted.id)))

      expect(shown.steps).toEqual([
        expect.objectContaining({
          name: 'done',
          status: 'completed',
          startedAt: expect.any(String),
          completedAt: expect.any(String),
          output: { ok: true },
          attempts: [expect.objectContaining({ attempt: 1, status: 'completed' })]
        }),
        {
          name: 'open',
          status: 'waiting',
          startedAt: expect.any(String),
          attempts: [
            expect.objectContaining({ attempt: 1, status: 'canceled' }),
            expect.objectContaining({ attempt: 2, status: 'waiting' })
          ]
        }
      ])
      expect(shown.questions).toEqual([expect.objectContaining({ stepKey: 'confirm', status: 'open' })])
      expect(shown.children).toEqual([
        { runId: child.runId, name: 'child', status: 'running', createdAt: expect.any(String) }
      ])
      expect(shown.activities).toEqual([])
      expect(shown.events).toEqual([])
      expect(
        shown.waiting
          .filter(waiting => waiting.kind !== 'queue')
          .map(waiting => waiting.kind)
          .sort()
      ).toEqual(['child', 'question', 'step'])

      const resumedLease = yield* run(claimRun(admitted.id))

      expect(resumedLease.journal.deferreds).toEqual({ 'agent_work/done': journalSuccess({ ok: true }) })
      expect(yield* failure(withOperations(operations => operations.resume(admitted.id)))).toBe('run_not_resumable')
    })
  )

  it.live('counts anew how often Runners give a check back once its Run resumes', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      yield* run(
        withDb(db =>
          db
            .update(runs)
            .set({ grantedCapabilities: ['verify'] })
            .where(eq(runs.id, admitted.id))
        )
      )
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(
        withStore(store =>
          store.startVerification(lease, { step: 'verify', deferredName: 'verify/verify', checks: ['lint'] })
        )
      )
      yield* run(withStore(store => store.suspend(lease)))
      yield* run(
        withDb(db =>
          db
            .update(workUnits)
            .set({ leaseAttempt: 4 })
            .where(and(eq(workUnits.runId, admitted.id), eq(workUnits.kind, 'verification')))
        )
      )

      const waiting = Effect.map(run(withOperations(operations => operations.show(admitted.id))), shown =>
        shown.waiting.find(place => place.kind === 'queue' && place.name === 'verify')
      )

      expect(yield* waiting).toHaveProperty('givenBack')

      yield* run(withStore(store => store.stop(admitted.id)))
      yield* run(withOperations(operations => operations.resume(admitted.id)))

      expect(yield* waiting).toMatchObject({ kind: 'queue' })
      expect(yield* waiting).not.toHaveProperty('givenBack')
    })
  )

  it.live('offers the Loop’s follow-ups on a settled Run and starts one with its Input, on its branch and head', () =>
    Effect.gen(function* () {
      const previewed = yield* run(
        withOperations(operations =>
          operations.preview({
            workspaceId,
            loop: greeterSlug,
            words: 'Grace',
            context: { repoBindingId: `${id}-repo` },
            authorize: () => Effect.void
          })
        )
      )

      expect(previewed).toMatchObject({
        loop: { id: greeterSlug },
        input: { name: 'Grace' },
        missing: [],
        teamId,
        inferred: { repoBindingId: `${id}-repo` }
      })
      expect(yield* run(withDb(db => programLoops(db, { workspaceId, teamId })))).toContainEqual(
        expect.objectContaining({ id: greeterSlug, layer: 'workspace', digest: greeterDigest })
      )

      const started = yield* run(start('Grace', { teamId }))

      expect(yield* run(withOperations(operations => operations.actions(started.run.id)))).toEqual([
        { id: 'stop', kind: 'stop', title: 'Stop the Run' },
        { id: 'pause', kind: 'pause', title: 'Pause the Run' }
      ])

      const lease = leaseOf(yield* run(claimRun(started.run.id)))

      yield* run(withDb(db => db.update(runs).set({ headRevision: 'greeted-head' }).where(eq(runs.id, started.run.id))))
      yield* run(withStore(store => store.finish(lease, { status: 'completed', output: { greeting: 'hi' } })))

      expect(
        (yield* run(withOperations(operations => operations.actions(started.run.id)))).map(action => action.id)
      ).toEqual(['follow-up', 'retry'])

      const followed = yield* run(
        withOperations(operations =>
          operations.action({ runId: started.run.id, actionId: 'follow-up', actor, requestedByUserId: 'user-1' })
        )
      )

      expect(followed.run).toMatchObject({ teamId, taskId: started.task?.id, status: 'running' })

      const [greeted, follow] = yield* run(
        withDb(db =>
          Effect.all([
            db.select().from(runs).where(eq(runs.id, started.run.id)),
            db.select().from(runs).where(eq(runs.id, followed.run.id))
          ]).pipe(Effect.map(([[first], [second]]) => [first, second] as const))
        )
      )

      expect(follow).toMatchObject({
        inputJson: { name: 'Grace', revision: 'greeted-head', branch: greeted?.branch },
        baseBranch: greeted?.branch,
        headRevision: 'greeted-head'
      })
      expect(
        yield* failure(
          withOperations(operations =>
            operations.action({ runId: started.run.id, actionId: 'resume', actor, requestedByUserId: 'user-1' })
          )
        )
      ).toBe('action_not_offered')
      expect(
        (yield* run(
          withOperations(operations => operations.list({ workspaceId: started.run.workspaceId, teamId }))
        )).items.map(listed => listed.run.id)
      ).toContain(started.run.id)
    })
  )

  it.live('refuses an offer of a Run whose Task moved to a private Team the person is not in', () =>
    Effect.gen(function* () {
      const started = yield* run(start('Grace', { teamId }))
      const taskId = started.task?.id ?? (yield* Effect.die('greeter has no Task'))
      const hidden = `${id}-offer-hidden`

      const lease = leaseOf(yield* run(claimRun(started.run.id)))

      yield* run(withStore(store => store.finish(lease, { status: 'completed', output: { greeting: 'hi' } })))
      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            const now = toDate(wallClockMillis())

            yield* db.insert(teams).values({
              id: hidden,
              organizationId: workspaceId,
              name: 'Hidden',
              visibility: 'private',
              createdAt: now,
              updatedAt: now
            })
            yield* seedTeam(db, { workspaceId, teamId: hidden, key: 'HID' })
            yield* db
              .update(tasks)
              .set({ teamId: hidden, stateId: seededStateId(hidden, 'In Review') })
              .where(eq(tasks.id, taskId))
          })
        )
      )

      expect(
        yield* failure(
          withOperations(operations =>
            operations.action({ runId: started.run.id, actionId: 'follow-up', actor, requestedByUserId: 'user-1' })
          ).pipe(Effect.provideService(TeamReader, { person: 'user-1' }))
        )
      ).toBe('not_found')
    })
  )

  it.live('starts a follow-up of a Run that never pushed its branch from that Run’s base branch instead', () =>
    Effect.gen(function* () {
      const failed = (unpushed: Partial<typeof runs.$inferInsert>) =>
        Effect.gen(function* () {
          const started = yield* start('Grace', { teamId })

          const lease = yield* Effect.map(claimRun(started.run.id), leaseOf)

          yield* withDb(db => db.update(runs).set(unpushed).where(eq(runs.id, started.run.id)))
          yield* withStore(store =>
            store.finish(lease, { status: 'failed', failureSummary: 'the agent exited at once' })
          )

          const [row] = yield* withDb(db => db.select().from(runs).where(eq(runs.id, started.run.id)))

          return row ?? (yield* Effect.die('failed Run gone'))
        })

      const followUpOf = (unpushed: Partial<typeof runs.$inferInsert>) =>
        Effect.gen(function* () {
          const from = yield* failed(unpushed)

          const followed = yield* withOperations(operations =>
            operations.action({ runId: from.id, actionId: 'follow-up', actor, requestedByUserId: 'user-1' })
          )

          const [follow] = yield* withDb(db => db.select().from(runs).where(eq(runs.id, followed.run.id)))

          yield* withStore(store => store.stop(followed.run.id))

          return follow
        })

      expect(yield* run(followUpOf({ baseBranch: 'main' }))).toMatchObject({
        inputJson: { name: 'Grace', branch: 'main' },
        baseBranch: 'main',
        headRevision: null
      })

      const onDefault = yield* run(followUpOf({ baseBranch: null }))

      expect(onDefault).toMatchObject({ baseBranch: null, headRevision: null })
      expect(onDefault?.inputJson).not.toHaveProperty('branch')

      // Its head is the revision it was asked to start from, so it never pushed either.
      expect(
        yield* run(
          followUpOf({ baseBranch: 'main', inputJson: { name: 'Grace', revision: 'asked' }, headRevision: 'asked' })
        )
      ).toMatchObject({
        inputJson: { name: 'Grace', branch: 'main', revision: 'asked' },
        baseBranch: 'main',
        headRevision: 'asked'
      })

      // A retry of a Run that never pushed took that Run's branch as its base; its own retry skips back past it.
      const unpushed = yield* run(failed({ baseBranch: 'main' }))

      expect(
        yield* run(followUpOf({ baseBranch: unpushed.branch, inputJson: { name: 'Grace', branch: unpushed.branch } }))
      ).toMatchObject({ inputJson: { name: 'Grace', branch: 'main' }, baseBranch: 'main', headRevision: null })

      // A field the Run took from an Input Default is resolved for the follow-up afresh, not carried as its own.
      const followUpDefault = (values: JsonObject) =>
        withDb(db =>
          updateInputDefault(db, { workspaceId, teamId }, { loop: followUpSlug, values, clear: true, userId: 'user-1' })
        )

      yield* run(followUpDefault({ name: 'Team' }))

      const resolvedAfresh = yield* run(
        followUpOf({ baseBranch: 'main', inputSourcesJson: [{ field: 'name', layer: 'team', when: 'greeted' }] })
      )

      yield* run(followUpDefault({}))

      expect(resolvedAfresh?.inputJson).toMatchObject({ name: 'Team' })
    })
  )

  it.live('offers a follow-up built from the Output only when the Output has it, and starts it with that Input', () =>
    Effect.gen(function* () {
      const started = yield* run(start('Grace', { teamId }))

      const lease = leaseOf(yield* run(claimRun(started.run.id)))

      yield* run(
        withStore(store =>
          store.finish(lease, {
            status: 'completed',
            output: { greeting: 'hi', next: { name: 'Ada', mood: 'shy', branch: 'main' } }
          })
        )
      )

      expect(
        (yield* run(withOperations(operations => operations.actions(started.run.id)))).map(action => action.id)
      ).toEqual(['follow-up', 'retry', 'greet-next'])

      const greeted = yield* run(
        withOperations(operations =>
          operations.action({ runId: started.run.id, actionId: 'greet-next', actor, requestedByUserId: 'user-1' })
        )
      )

      const [next] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, greeted.run.id))))

      // The Output's fields the offered Loop declares win over the Run's own Input and branch; the rest are left out.
      expect(next?.inputJson).toMatchObject({ name: 'Ada', branch: 'main' })
      expect(next?.inputJson).not.toHaveProperty('mood')
    })
  )

  it.live('admits a retry of a failed Child Run under its parent only while that parent awaits it', () =>
    Effect.gen(function* () {
      const claimedLease = (runId: string) => Effect.map(claimRun(runId), leaseOf)

      const parent = yield* run(start('Ada', { teamId }))
      const parentLease = yield* run(claimedLease(parent.run.id))

      const failedChild = (name: string, step: string) =>
        Effect.gen(function* () {
          const child = yield* run(start(name, { teamId }))

          yield* run(
            withDb(db =>
              db
                .update(runs)
                .set({ parentRunId: parent.run.id, parentDeferredName: step })
                .where(eq(runs.id, child.run.id))
            )
          )
          yield* run(
            Effect.flatMap(claimedLease(child.run.id), lease =>
              withStore(store =>
                store.finish(lease, { status: 'failed', failureSummary: 'the Runner lost its workspace' })
              )
            )
          )

          return child.run.id
        })

      const retry = (from: string) =>
        withOperations(operations =>
          operations.action({ runId: from, actionId: 'retry', actor, requestedByUserId: 'user-1' })
        )

      const placed = (runId: string) =>
        run(
          withDb(db =>
            db
              .select({ parentRunId: runs.parentRunId, parentDeferredName: runs.parentDeferredName })
              .from(runs)
              .where(eq(runs.id, runId))
          )
        ).pipe(Effect.map(([row]) => row))

      // What `childRetried` journals when the parent starts awaiting a retry.
      const awaits = (name: string) =>
        run(withStore(store => store.recordActivity(parentLease, { name, attempt: 1, exit: journalSuccess(null) })))

      const awaited = (name: string) =>
        run(
          withDb(db =>
            db
              .select()
              .from(runJournalDeferreds)
              .where(and(eq(runJournalDeferreds.runId, parent.run.id), eq(runJournalDeferreds.name, name)))
          )
        ).pipe(Effect.map(([row]) => row))

      const stopped = (runId: string) => run(withStore(store => store.stop(runId)))
      const greeted = yield* failedChild('Grace', 'call/greet')
      const awaitedAs = `call/greet/retry:${greeted}`

      // A parent that does not await a retry, such as one no Loop of it races, leaves it a Run of its own.
      const unawaited = yield* run(retry(greeted))

      expect(yield* placed(unawaited.run.id)).toEqual({ parentRunId: null, parentDeferredName: null })
      yield* stopped(unawaited.run.id)

      yield* awaits(awaitedAs)

      const retried = yield* run(retry(greeted))

      expect(yield* placed(retried.run.id)).toEqual({ parentRunId: parent.run.id, parentDeferredName: awaitedAs })

      yield* run(
        Effect.flatMap(claimedLease(retried.run.id), lease =>
          withStore(store => store.finish(lease, { status: 'completed', output: { greeting: 'hi again' } }))
        )
      )

      expect((yield* awaited(awaitedAs))?.exitJson).toEqual(journalSuccess({ greeting: 'hi again' }))

      // The parent has its retry, so another one runs on its own.
      const again = yield* run(retry(greeted))

      expect(yield* placed(again.run.id)).toEqual({ parentRunId: null, parentDeferredName: null })
      yield* stopped(again.run.id)

      // A parent whose `call` follows retries has one before it awaits it, as a plan does while the rest of a wave builds.
      const waved = yield* failedChild('Barbara', 'call/greet-wave')

      yield* awaits(retriesFollowed('greet-wave'))

      const early = yield* run(retry(waved))

      expect(yield* placed(early.run.id)).toEqual({
        parentRunId: parent.run.id,
        parentDeferredName: `call/greet-wave/retry:${waved}`
      })

      yield* run(
        Effect.flatMap(claimedLease(early.run.id), lease =>
          withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'the tests never passed' }))
        )
      )

      // So is a retry of that retry, as the parent asks again with the retry that failed.
      const retriedAgain = yield* run(retry(early.run.id))

      expect(yield* placed(retriedAgain.run.id)).toEqual({
        parentRunId: parent.run.id,
        parentDeferredName: `call/greet-wave/retry:${early.run.id}`
      })
      yield* stopped(retriedAgain.run.id)

      // Once the parent stops awaiting a retry, a later one runs on its own.
      const next = yield* failedChild('Linus', 'call/greet-next')
      const dropped = `call/greet-next/retry:${next}`

      yield* awaits(dropped)
      yield* run(withStore(store => store.stopLaunches(parentLease, { step: 'dropped', deferredNames: [dropped] })))

      expect((yield* awaited(dropped))?.exitJson).toEqual(
        journalFailure(
          JournalChildFailed.make({
            step: `greet-next/retry:${next}`,
            loop: greeterSlug,
            reason: 'Its "dropped" stopped awaiting a retry'
          })
        )
      )

      // A Run lets go only of retries of its own Child Runs, so it learns nothing of another Run.
      const other = yield* run(start('Mallory', { teamId }))

      yield* run(withDb(db => db.update(runs).set({ loopId: 'private-loop' }).where(eq(runs.id, other.run.id))))

      const foreign = `call/greet-other/retry:${other.run.id}`

      yield* run(withStore(store => store.stopLaunches(parentLease, { step: 'dropped', deferredNames: [foreign] })))

      expect((yield* awaited(foreign))?.exitJson).toEqual(
        journalFailure(
          JournalChildFailed.make({
            step: `greet-other/retry:${other.run.id}`,
            loop: parent.run.loopId,
            reason: 'Its "dropped" stopped awaiting a retry'
          })
        )
      )
      yield* stopped(other.run.id)

      const late = yield* run(retry(next))

      expect(yield* placed(late.run.id)).toEqual({ parentRunId: null, parentDeferredName: null })
      yield* stopped(late.run.id)

      // Once its parent settled, nothing awaits a retry, so it starts on its own.
      const settledNext = yield* failedChild('Ken', 'call/greet-last')

      yield* awaits(`call/greet-last/retry:${settledNext}`)
      yield* stopped(parent.run.id)

      const detached = yield* run(retry(settledNext))

      expect(yield* placed(detached.run.id)).toEqual({ parentRunId: null, parentDeferredName: null })
      yield* stopped(detached.run.id)
    })
  )

  it.live('offers one follow-up per object of an Output array, titled by each, and starts the one picked', () =>
    Effect.gen(function* () {
      const started = yield* run(start('Linus', { teamId }))

      const lease = leaseOf(yield* run(claimRun(started.run.id)))

      yield* run(
        withStore(store =>
          store.finish(lease, {
            status: 'completed',
            output: {
              greeting: 'hi',
              next: [{ name: 'Ada', title: 'Greet Ada' }, 'not an object', { name: 'Grace', branch: 'main' }]
            }
          })
        )
      )

      expect(yield* run(withOperations(operations => operations.actions(started.run.id)))).toEqual([
        { id: 'follow-up', title: 'Follow up', kind: 'offer', loop: followUpSlug },
        { id: 'retry', title: 'Retry', kind: 'offer', loop: greeterSlug },
        { id: 'greet-next:1', title: 'Greet Ada', kind: 'offer', loop: followUpSlug },
        { id: 'greet-next:3', title: 'Greet the next one', kind: 'offer', loop: followUpSlug }
      ])

      const greeted = yield* run(
        withOperations(operations =>
          operations.action({ runId: started.run.id, actionId: 'greet-next:3', actor, requestedByUserId: 'user-1' })
        )
      )

      const [next] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, greeted.run.id))))

      expect(next?.inputJson).toMatchObject({ name: 'Grace', branch: 'main' })

      const unoffered = yield* run(
        Effect.flip(
          withOperations(operations =>
            operations.action({ runId: started.run.id, actionId: 'greet-next', actor, requestedByUserId: 'user-1' })
          )
        )
      )

      expect(unoffered).toMatchObject({ code: 'action_not_offered' })
    })
  )

  const steer = (runId: string, text: string, idempotencyKey: string = createId()) =>
    withOperations(operations =>
      operations.steer({ runId, text, sender: { actorType: 'human', actorId: 'user-1' }, idempotencyKey })
    )

  const steersOf = (runId: string) =>
    withOperations(operations => operations.show(runId)).pipe(
      Effect.map(shown => shown.steers.map(({ text, delivery, step }) => ({ text, delivery, step })))
    )

  it.live('queues a steer while no agent Session is live, and delivers it with the next agent Step', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      expect(yield* run(steer(admitted.id, 'Keep the public API unchanged'))).toMatchObject({
        target: 'next_step',
        steer: { text: 'Keep the public API unchanged', delivery: 'queued' }
      })

      yield* run(launchStep(lease, 'draft'))
      yield* run(withStore(store => store.suspend(lease)))
      const claimed = yield* run(claimStepOf(admitted.id))

      expect(claimed.steering).toEqual(['Keep the public API unchanged'])
      expect(yield* run(steersOf(admitted.id))).toEqual([
        { text: 'Keep the public API unchanged', delivery: 'delivered', step: 'draft' }
      ])
    })
  )

  it.live('gives a steer again to a claim asked again, and to the next claim of a Step given back unstarted', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const text = 'Keep the public API unchanged'
      yield* run(steer(admitted.id, text))
      yield* run(launchStep(lease, 'draft'))
      yield* run(withStore(store => store.suspend(lease)))

      const first = yield* run(claimStepOf(admitted.id))

      const askedAgain = yield* run(claimStep({ idempotencyKey: first.unit.claimIdempotencyKey ?? '' }))

      expect(askedAgain?.unit.leaseId).toBe(first.unit.leaseId)
      expect(askedAgain?.steering).toEqual([text])

      yield* run(withStore(store => store.releaseUnstarted(stepLease(first), 'agent_step')))

      expect(yield* run(steersOf(admitted.id))).toEqual([{ text, delivery: 'queued' }])
      expect((yield* run(claimStepOf(admitted.id))).steering).toEqual([text])
      expect(yield* run(steersOf(admitted.id))).toEqual([{ text, delivery: 'delivered', step: 'draft' }])
    })
  )

  it.live(
    'wakes a wait that lists a steer among its Events when no agent Session is live, and keeps the steer queued',
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const now = toDate(wallClockMillis())

        const waitOn = (step: string, or?: readonly { readonly event: string }[]) =>
          withStore(store =>
            store.awaitEvent(lease, {
              step,
              deferredName: `wait_for/${step}`,
              event: 'change_request.closed',
              filter: { merged: true, targetBranch: 'main' },
              ...(or === undefined ? undefined : { or }),
              startedAt: now,
              timeoutAt: toDate(now.getTime() + 600_000)
            })
          )

        yield* run(waitOn('target-moved', [{ event: 'run.steered' }]))
        yield* run(waitOn('approved'))
        yield* run(withStore(store => store.suspend(lease)))

        const sent = yield* run(steer(admitted.id, 'The red is only timeouts; check main again'))

        expect(sent).toMatchObject({ target: 'next_step', steer: { delivery: 'queued' } })
        expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({
          'wait_for/target-moved': journalSuccess({ type: 'run.steered', payload: { steerId: sent.steer.id } })
        })
        expect(yield* run(steersOf(admitted.id))).toEqual([
          { text: 'The red is only timeouts; check main again', delivery: 'queued' }
        ])
      })
  )

  it.live(
    "wakes a wait at once on a steer queued since its steer alternative's since, and not on one from before",
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const before = toDate(wallClockMillis() - 1_000)
        const sent = yield* run(steer(admitted.id, 'Check main again'))
        const after = toDate(wallClockMillis() + 1_000)

        const waitOn = (step: string, since: Date) =>
          withStore(store =>
            store.awaitEvent(lease, {
              step,
              deferredName: `wait_for/${step}`,
              event: 'change_request.closed',
              filter: { merged: true, targetBranch: 'main' },
              or: [{ event: 'run.steered', since: since.toISOString() }],
              startedAt: after,
              timeoutAt: toDate(after.getTime() + 600_000)
            })
          )

        yield* run(waitOn('target-moved', before))
        yield* run(waitOn('acted-on', after))

        expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({
          'wait_for/target-moved': journalSuccess({ type: 'run.steered', payload: { steerId: sent.steer.id } })
        })
      })
  )

  it.live(
    'wakes a nextEvents read that asked for steered on a steer, says steered while one waits, and leaves a read that did not ask waiting',
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))

        const read = (readLease: ProgramLease, step: string, steered?: true) =>
          withStore(store =>
            store.readEvents(readLease, {
              step,
              types: [runQuestionAskedEvent],
              correlate: { runId: admitted.id },
              after: 0,
              ...(steered === undefined ? undefined : { steered }),
              wait: { deferredName: `next_events/${step}` }
            })
          )

        expect(yield* run(read(lease, 'steered', true))).toEqual({ events: [], cursor: 0, waiting: true })
        expect(yield* run(read(lease, 'unsteered'))).toEqual({ events: [], cursor: 0, waiting: true })
        yield* run(withStore(store => store.suspend(lease)))

        const sent = yield* run(steer(admitted.id, 'Answer both Questions now'))

        expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({
          'next_events/steered': journalSuccess({ type: 'run.steered', payload: { steerId: sent.steer.id } })
        })
        expect(yield* run(steersOf(admitted.id))).toEqual([{ text: 'Answer both Questions now', delivery: 'queued' }])

        const again = leaseOf(yield* run(claimRun(admitted.id)))

        expect(yield* run(read(again, 'steered-again', true))).toEqual({ events: [], cursor: 0, steered: true })
      })
  )

  /** A parent Run with Child Runs, each on `branch` of `repoBindingId` unless its entry names another branch. */
  const onBranches = (children: readonly { readonly step: string; readonly branch?: string }[]) =>
    Effect.gen(function* () {
      const parent = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(parent.id)))

      const admitted = yield* Effect.forEach(children, child =>
        run(
          withStore(store =>
            store.admitChild(lease, { step: child.step, loop: loopSlug, input: {}, deferredName: `call/${child.step}` })
          )
        )
      )

      yield* run(withStore(store => store.suspend(lease)))
      const branch = `kit-358/${createId()}`
      const repoBindingId = `${id}-repo`

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.update(runs).set({ repoBindingId, branch }).where(eq(runs.id, parent.id))

            for (const [index, child] of children.entries())
              yield* db
                .update(runs)
                .set({ repoBindingId, branch: child.branch ?? branch })
                .where(eq(runs.id, admitted[index]?.runId ?? ''))
          })
        )
      )

      return { parent, children: admitted.map(child => child.runId), branch, repoBindingId }
    })

  /** Starts an agent Step on a Child Run with the checkout given, and claims it as a Runner would. */
  const stepOn = (runId: string, step: string, checkout: 'read' | 'write') =>
    Effect.gen(function* () {
      const lease = leaseOf(yield* run(claimRun(runId)))
      yield* run(launchStep(lease, step))
      const [row] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, runId))))

      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ checkout, repoBindingId: row?.repoBindingId ?? null, branch: row?.branch ?? null })
            .where(eq(stepAttempts.runId, runId))
        )
      )

      yield* run(withStore(store => store.suspend(lease)))

      return yield* run(claimStepOf(runId))
    })

  it.live(
    'hands a note queued for a branch’s writers only to a Step below that writes the branch, never a read Step or another branch’s',
    () =>
      Effect.gen(function* () {
        const { parent, children } = yield* onBranches([
          { step: 'review' },
          { step: 'other', branch: `kit-358/${createId()}` },
          { step: 'fix' }
        ])

        const [reviewer, other, fixer] = children

        yield* run(
          withOperations(operations =>
            operations.steerBranchWriters({
              runId: parent.id,
              parts: ['Fix the review comments, part one', 'Part two'],
              sender: { actorType: 'human', actorId: 'user-1' },
              idempotencyKey: createId()
            })
          )
        )

        expect((yield* stepOn(reviewer ?? '', 'review', 'read')).steering).toEqual([])
        expect((yield* stepOn(other ?? '', 'other', 'write')).steering).toEqual([])
        expect((yield* stepOn(fixer ?? '', 'fix', 'write')).steering).toEqual([
          'Fix the review comments, part one',
          'Part two'
        ])
      })
  )

  it.live(
    'sends a request for changes to a live Session writing its branch, else the topmost Run on the branch, else starts from its writer',
    () =>
      Effect.gen(function* () {
        const { parent, children, branch, repoBindingId } = yield* onBranches([
          { step: 'other', branch: `kit-358/${createId()}` },
          { step: 'fix' }
        ])

        const [other, fixer] = children
        const changeRequestId = `${id}-cr-${createId()}`
        const now = toDate(wallClockMillis())

        yield* run(
          withDb(db =>
            db.insert(changeRequests).values({
              id: changeRequestId,
              workspaceId,
              teamId,
              repoBindingId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: repositoryOwner,
              repositoryName: 'platform',
              providerRepositoryId: 'platform',
              url: 'https://gitlab.com/acme/platform/-/merge_requests/358',
              externalId: '358',
              title: 'KIT-358',
              sourceBranch: branch,
              targetBranch: 'master',
              status: 'open',
              lastObservedAt: now,
              createdByActorType: 'agent',
              createdByActorId: `run:${parent.id}`,
              createdAt: now,
              updatedAt: now
            })
          )
        )

        const recipient = () => run(withOperations(operations => operations.reviewRecipient(changeRequestId)))

        yield* stepOn(other ?? '', 'other', 'write')
        expect(yield* recipient()).toEqual({ kind: 'working', runId: parent.id })

        // A Run that keeps the branch up to date takes no request for changes.
        const inputOf = (inputJson: JsonObject) =>
          run(withDb(db => db.update(runs).set({ inputJson }).where(eq(runs.id, parent.id))))

        yield* inputOf({ branch, syncsBranch: true })
        expect(yield* recipient()).not.toMatchObject({ kind: 'working', runId: parent.id })
        yield* inputOf({})

        const fixing = yield* stepOn(fixer ?? '', 'fix', 'write')
        expect(yield* recipient()).toEqual({ kind: 'working', runId: fixer, stepAttemptId: fixing.attempt.id })

        yield* run(
          withDb(db =>
            db
              .update(runs)
              .set({ status: 'completed' })
              .where(inArray(runs.id, [parent.id, ...children]))
          )
        )

        expect(yield* recipient()).toEqual({
          kind: 'none',
          reason: `The ${loopSlug} Loop that wrote this ChangeRequest cannot work on an open ChangeRequest, so no Run can be started on it`
        })

        yield* run(
          withDb(db =>
            db
              .update(runs)
              .set({
                loopId: changeRequestLoopSlug,
                inputJson: { words: 'Show given-up deliveries', continuing: { changeRequestId: 'earlier' } }
              })
              .where(eq(runs.id, parent.id))
          )
        )

        expect(yield* recipient()).toEqual({
          kind: 'settled',
          writer: {
            id: parent.id,
            workspaceId,
            teamId,
            loopId: changeRequestLoopSlug,
            repoBindingId,
            input: { words: 'Show given-up deliveries' },
            ...(parent.taskId === undefined ? undefined : { taskId: parent.taskId })
          }
        })

        for (const chosenByAnother of [
          { inputSourcesJson: [{ field: 'words', layer: 'team' as const }] },
          { inputSourcesJson: null, triggerJson: sql`${runs.triggerJson} #- '{metadata,inputGivenBy}'` }
        ]) {
          yield* run(withDb(db => db.update(runs).set(chosenByAnother).where(eq(runs.id, parent.id))))
          expect(yield* recipient()).toMatchObject({ kind: 'settled', writer: { inputNotTheirs: true } })
        }

        const goneLoop = `gone-${createId()}`

        yield* run(withDb(db => db.update(runs).set({ loopId: goneLoop }).where(eq(runs.id, parent.id))))

        expect(yield* recipient()).toEqual({
          kind: 'none',
          reason: `The ${goneLoop} Loop that wrote this ChangeRequest no longer resolves, so no Run can be started on it`
        })
      })
  )

  it.live('keeps a steer queued past a base sync, which only merges, for the Step that works on the change', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      yield* run(steer(admitted.id, 'Keep the public API unchanged'))
      yield* run(launchStep(lease, 'sync:1', 'sync/sync:1'))
      yield* run(withStore(store => store.suspend(lease)))

      expect((yield* run(claimStepOf(admitted.id))).steering).toEqual([])
      expect(yield* run(steersOf(admitted.id))).toEqual([
        { text: 'Keep the public API unchanged', delivery: 'queued', step: undefined }
      ])
    })
  )

  it.live('keeps a steer sent to a live applyChange Session for the next Step, even one that names it', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'apply', 'apply/apply'))
      yield* run(withStore(store => store.suspend(lease)))
      const claimed = yield* run(claimStepOf(admitted.id))

      for (const stepAttemptId of [undefined, claimed.attempt.id])
        expect(
          yield* run(
            withOperations(operations =>
              operations.steer({
                runId: admitted.id,
                ...(stepAttemptId === undefined ? undefined : { stepAttemptId }),
                text: 'Keep the public API unchanged',
                sender: { actorType: 'human', actorId: 'user-1' },
                idempotencyKey: createId()
              })
            )
          )
        ).toMatchObject({ target: 'next_step', steer: { delivery: 'queued' } })

      expect(yield* run(withStore(store => store.pendingSteers(claimed.attempt.id)))).toEqual([])
    })
  )

  it.live(
    'keeps steers from a Step launched to leave them, queued before it or sent while it is live, for the next',
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))

        yield* run(steer(admitted.id, 'Park nothing this week'))
        yield* run(launchStep(lease, 'write', undefined, { steers: 'leave' }))
        yield* run(withStore(store => store.suspend(lease)))
        const writing = yield* run(claimStepOf(admitted.id))

        expect(writing.steering).toEqual([])
        expect(yield* run(steer(admitted.id, 'Ask me first'))).toMatchObject({ target: 'next_step' })
        expect(yield* run(withStore(store => store.pendingSteers(writing.attempt.id)))).toEqual([])

        yield* run(withStore(store => store.completeAgentStep(stepLease(writing), { status: 'completed' })))
        const resumed = leaseOf(yield* run(claimRun(admitted.id)))

        yield* run(launchStep(resumed, 'steered'))
        yield* run(withStore(store => store.suspend(resumed)))

        expect((yield* run(claimStepOf(admitted.id))).steering).toEqual(['Park nothing this week', 'Ask me first'])
      })
  )

  it.live('draws a base sync as an agent Step, ended when its agent is', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const drawn = run(
        Effect.flatMap(RunOperations, operations =>
          Effect.map(operations.show(admitted.id), ({ graph }) =>
            graph.columns
              .flat()
              .map(node => [
                node.id,
                node.name,
                node.kind,
                node.status,
                node.endedAt !== undefined,
                node.attempts.length
              ])
          )
        )
      )

      yield* run(launchStep(lease, 'sync:1', 'sync/sync:1'))
      yield* run(
        withStore(store => store.recordActivity(lease, { name: 'sync/sync:1', attempt: 1, exit: journalSuccess(null) }))
      )
      yield* run(withStore(store => store.suspend(lease)))
      expect(yield* drawn).toEqual([['sync/sync:1', 'sync:1', 'agent', 'queued', false, 1]])

      const claimed = yield* run(claimStepOf(admitted.id))

      expect(yield* drawn).toEqual([['sync/sync:1', 'sync:1', 'agent', 'running', false, 1]])

      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { status: 'up_to_date' } })
            .where(eq(stepAttempts.id, claimed.attempt.id))
        )
      )
      yield* run(withStore(store => store.completeAgentStep(stepLease(claimed), { status: 'completed' })))
      expect(yield* drawn).toEqual([['sync/sync:1', 'sync:1', 'agent', 'succeeded', true, 1]])
    })
  )

  it.live('addresses a steer to the live Session, and records what its Runner reports', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'build'))
      yield* run(withStore(store => store.suspend(lease)))
      const claimed = yield* run(claimStepOf(admitted.id))
      const sent = yield* run(steer(admitted.id, 'Use the existing parser'))

      expect(sent).toMatchObject({ target: 'session', steer: { delivery: 'queued', step: 'build' } })
      expect(yield* run(withStore(store => store.pendingSteers(claimed.attempt.id)))).toEqual([
        { messageId: sent.steer.id, text: 'Use the existing parser' }
      ])

      yield* run(
        withStore(store =>
          store.recordSteerDelivery({ stepAttemptId: claimed.attempt.id, messageId: sent.steer.id, delivered: true })
        )
      )
      expect(yield* run(withStore(store => store.pendingSteers(claimed.attempt.id)))).toEqual([])

      // The Session ends before the next one reaches it.
      yield* run(steer(admitted.id, 'Also update the docs'))
      yield* run(
        withStore(store => store.completeAgentStep(stepLease(claimed), { status: 'failed', failureSummary: 'crashed' }))
      )

      expect(yield* run(steersOf(admitted.id))).toEqual([
        { text: 'Use the existing parser', delivery: 'delivered', step: 'build' },
        { text: 'Also update the docs', delivery: 'failed', step: 'build' }
      ])
    })
  )

  it.live('shows who sent each steer', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      yield* run(steer(admitted.id, 'Keep the public API unchanged'))

      expect((yield* run(withOperations(operations => operations.show(admitted.id)))).steers).toEqual([
        expect.objectContaining({
          text: 'Keep the public API unchanged',
          sender: { actorType: 'human', actorId: 'user-1' }
        })
      ])
    })
  )

  const operator = { actorType: 'human' as const, actorId: 'user-1' }

  /** Claims every orchestration and agent Step on offer, as `claimRun` does, and returns the Runs they were of. */
  const offeredRuns = () =>
    Effect.gen(function* () {
      const offered: string[] = []

      for (let tries = 0; tries < 20; tries++) {
        const claimed = yield* claim(replicaA)

        if (claimed === undefined) break
        offered.push(claimed.runId)
        yield* withStore(store => store.suspend(leaseOf(claimed)))
      }

      for (let tries = 0; tries < 20; tries++) {
        const claimed = yield* claimStep()

        if (claimed === undefined) break
        offered.push(claimed.run.id)
        yield* withStore(store => store.releaseAgentStep(stepLease(claimed)))
      }

      return offered
    })

  it.live('pauses a Run: Runners are offered none of its work until it resumes, and its journal is kept', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'draft'))
      yield* run(withStore(store => store.suspend(lease)))

      const paused = yield* run(withOperations(operations => operations.pause(admitted.id, operator)))

      expect(paused).toMatchObject({ status: 'running', pausedAt: expect.any(String), pausedBy: operator })
      expect((yield* run(withOperations(operations => operations.show(admitted.id)))).display.state).toBe('paused')
      expect(
        (yield* run(withOperations(operations => operations.actions(admitted.id)))).map(action => action.kind)
      ).toEqual(['stop', 'resume'])
      expect(yield* run(offeredRuns())).not.toContain(admitted.id)
      // Pausing again changes nothing.
      expect(yield* run(withOperations(operations => operations.pause(admitted.id, operator)))).toEqual(paused)

      const resumed = yield* run(withOperations(operations => operations.resume(admitted.id, undefined, operator)))

      expect(resumed.status).toBe('running')
      expect(resumed).not.toHaveProperty('pausedAt')
      expect(
        (yield* run(withOperations(operations => operations.actions(admitted.id)))).map(action => action.kind)
      ).toEqual(['stop', 'pause'])

      const claimed = yield* run(claimStepOf(admitted.id))

      expect(claimed.attempt).toMatchObject({ stepKey: 'draft', attempt: 1 })

      const shown = yield* run(withOperations(operations => operations.show(admitted.id)))

      expect(shown.events.filter(event => event.type.startsWith('run.'))).toEqual([
        expect.objectContaining({
          type: 'run.paused',
          actor: operator,
          refs: [expect.objectContaining({ id: operator.actorId, kind: 'person' })]
        }),
        expect.objectContaining({ type: 'run.resumed', actor: operator })
      ])
    })
  )

  it.live('queues a steer sent to a paused Run for its next agent Step', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      yield* run(withOperations(operations => operations.pause(admitted.id, operator)))

      expect(yield* run(steer(admitted.id, 'Use the existing parser'))).toMatchObject({
        target: 'next_step',
        steer: { delivery: 'queued' }
      })
    })
  )

  describe('an idle Run', () => {
    const idleReports = (runId: string) =>
      withDb(db =>
        db
          .select({ data: events.payloadJson })
          .from(events)
          .where(and(eq(events.eventType, 'run.idle'), sql`${events.payloadJson} ->> 'runId' = ${runId}`))
          .orderBy(asc(events.sequence))
      ).pipe(Effect.map(rows => rows.map(row => row.data)))

    const lapseLease = (runId: string, at = toDate(wallClockMillis() - 1_000)) =>
      withDb(db =>
        db
          .update(workUnits)
          .set({ leaseExpiresAt: at })
          .where(and(eq(workUnits.runId, runId), eq(workUnits.kind, 'orchestration'), eq(workUnits.status, 'active')))
      )

    const failStep = (claimed: ClaimedAgentStep) =>
      withStore(store => store.completeAgentStep(stepLease(claimed), { status: 'failed', failureSummary: 'crashed' }))

    const recover = (runId: string, authorize: () => Effect.Effect<void, Error> = () => Effect.void) =>
      withOperations(operations =>
        operations.recover({ runId, reason: 'Nothing would move it', actor: operator, authorize })
      )

    /** A Run whose program suspended with nothing open, so nothing will move it. */
    const idleRun = Effect.gen(function* () {
      const admitted = yield* run(admit())
      yield* run(Effect.flatMap(claimRun(admitted.id), claimed => withStore(store => store.suspend(leaseOf(claimed)))))

      return admitted
    })

    it.live('records run.idle once when its last Step attempt ends and no orchestration is queued or leased', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        yield* run(launchStep(lease, 'draft'))
        const claimed = yield* run(claimStepOf(admitted.id))

        // The orchestration's Runner went away: its lease ran out, and nothing has swept it yet.
        yield* run(lapseLease(admitted.id))
        expect(yield* run(idleReports(admitted.id))).toEqual([])

        yield* run(failStep(claimed))

        const reports = yield* run(idleReports(admitted.id))

        expect(reports).toEqual([{ runId: admitted.id, idleSince: expect.any(String) }])

        // Sweeping the lapsed lease is no new stretch: nothing occupied the Run since.
        yield* reofferEveryExpiredLease
        expect(yield* run(idleReports(admitted.id))).toEqual(reports)
      })
    )

    it.live('records run.idle when its program suspends with nothing open after its Step ended', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        yield* run(launchStep(lease, 'draft'))
        yield* run(withStore(store => store.suspend(lease)))
        yield* run(failStep(yield* run(claimStepOf(admitted.id))))

        // The Step's end offers the program again, which occupies the Run.
        expect(yield* run(idleReports(admitted.id))).toEqual([])

        yield* run(
          Effect.flatMap(claimRun(admitted.id), claimed => withStore(store => store.suspend(leaseOf(claimed))))
        )

        expect(yield* run(idleReports(admitted.id))).toHaveLength(1)
      })
    )

    it.live('records none for a Run a Child Run, Question, Durable Wait, queued attempt or live lease occupies', () =>
      Effect.gen(function* () {
        const occupied = (
          occupy: (lease: ProgramLease, runId: string) => Effect.Effect<unknown, Error, Services>,
          suspend = true
        ) =>
          Effect.gen(function* () {
            const admitted = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(admitted.id)))
            yield* run(occupy(lease, admitted.id))

            if (suspend) yield* run(withStore(store => store.suspend(lease)))

            return admitted.id
          })

        const runIds = [
          yield* occupied(lease =>
            withStore(store =>
              store.admitChild(lease, {
                step: 'child',
                loop: loopSlug,
                input: { name: 'child' },
                deferredName: 'call/child'
              })
            )
          ),
          yield* occupied(lease =>
            withStore(store =>
              store.putQuestion(lease, {
                step: 'proceed',
                prompt: 'Proceed?',
                options: ['yes'],
                deferredName: 'ask/proceed'
              })
            )
          ),
          yield* occupied(lease =>
            withStore(store =>
              store.scheduleClock(lease, {
                name: 'nap',
                deferredName: 'DurableClock/nap',
                firesAt: toDate(wallClockMillis() + 3_600_000)
              })
            )
          ),
          yield* occupied(lease => launchStep(lease, 'draft')),
          // A Step ends while the program's lease, heartbeating, still holds the Run.
          yield* occupied(
            (lease, runId) =>
              Effect.gen(function* () {
                yield* launchStep(lease, 'draft')
                yield* failStep(yield* claimStepOf(runId))
                yield* withStore(store => store.heartbeat(lease, 60))
              }),
            false
          )
        ]

        for (const runId of runIds) expect(yield* run(idleReports(runId))).toEqual([])
      })
    )

    it.live('records run.idle when its orchestration lease expires with nothing else occupying it', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        yield* run(claimRun(admitted.id))
        const expiredAt = toDate(wallClockMillis() - 1_000)
        yield* run(lapseLease(admitted.id, expiredAt))

        yield* reofferEveryExpiredLease

        expect(yield* run(idleReports(admitted.id))).toEqual([
          { runId: admitted.id, idleSince: expiredAt.toISOString() }
        ])
      })
    )

    it.live('records a second run.idle only once the Run was occupied again and became idle again', () =>
      Effect.gen(function* () {
        const admitted = yield* idleRun

        expect(yield* run(idleReports(admitted.id))).toHaveLength(1)
        // Checking it again without anything occupying it in between is the same stretch.
        yield* reofferEveryExpiredLease
        expect(yield* run(idleReports(admitted.id))).toHaveLength(1)

        yield* run(
          withDb(db => db.transaction(tx => Effect.flatMap(currentDate, now => offerResume(tx, admitted.id, now))))
        )
        yield* run(
          Effect.flatMap(claimRun(admitted.id), claimed => withStore(store => store.suspend(leaseOf(claimed))))
        )

        expect(yield* run(idleReports(admitted.id))).toHaveLength(2)
      })
    )

    it.live('recovers an idle Run from its last checkpoint, which then makes progress, saying why', () =>
      Effect.gen(function* () {
        const admitted = yield* idleRun

        const recovery = yield* run(recover(admitted.id))

        expect(recovery).toMatchObject({ outcome: 'recovered', run: { id: admitted.id, status: 'running' } })
        expect(yield* run(activeWorkUnits(admitted.id))).toBe(1)

        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        yield* run(launchStep(lease, 'draft'))
        expect((yield* run(claimStepOf(admitted.id))).attempt).toMatchObject({ stepKey: 'draft', attempt: 1 })

        const recorded = yield* run(
          withDb(db =>
            db
              .select({ actor: runEvents.actorJson, data: runEvents.dataJson })
              .from(runEvents)
              .where(and(eq(runEvents.streamId, admitted.id), eq(runEvents.type, 'run.recovered')))
          )
        )

        expect(recorded).toEqual([
          { actor: operator, data: { type: 'run.recovered', value: { reason: 'Nothing would move it' } } }
        ])
      })
    )

    it.live('changes nothing and says not_idle for a Run occupied since it was reported idle', () =>
      Effect.gen(function* () {
        const admitted = yield* idleRun
        yield* run(
          withDb(db => db.transaction(tx => Effect.flatMap(currentDate, now => offerResume(tx, admitted.id, now))))
        )

        const unitsOf = withDb(db =>
          db.select().from(workUnits).where(eq(workUnits.runId, admitted.id)).orderBy(asc(workUnits.id))
        )

        const before = yield* run(unitsOf)

        expect(yield* run(recover(admitted.id))).toMatchObject({ outcome: 'not_idle' })
        expect(yield* run(unitsOf)).toEqual(before)
        expect(yield* run(activeWorkUnits(admitted.id))).toBe(1)

        const shown = yield* run(withOperations(operations => operations.show(admitted.id)))

        expect(shown.events.filter(event => event.type === 'run.recovered')).toEqual([])
      })
    )

    describe('claimed again and again', () => {
      const askProceed = (lease: ProgramLease) =>
        withStore(store =>
          store.putQuestion(lease, {
            step: 'proceed',
            prompt: 'Proceed?',
            options: ['yes'],
            deferredName: 'ask/proceed'
          })
        )

      const recordStep = (lease: ProgramLease, name: string) =>
        withStore(store => store.recordActivity(lease, { name, attempt: 1, exit: journalSuccess('done') }))

      const claimLease = (runId: string) => Effect.map(claimRun(runId), leaseOf)

      const giveBack = (lease: ProgramLease) => withStore(store => store.release(lease))

      const claimAndGiveBack = (runId: string, times: number) =>
        Effect.forEach(Array.from({ length: times }), () => Effect.flatMap(claimLease(runId), giveBack), {
          discard: true
        })

      /** A Run an open Question occupies, whose program gave back its first lease without recording anything. */
      const askingRun = Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = yield* run(claimLease(admitted.id))
        yield* run(askProceed(lease))
        yield* run(giveBack(lease))

        return admitted
      })

      it.live('is reported once at its tenth claim with nothing recorded, and recovered under a live lease', () =>
        Effect.gen(function* () {
          const admitted = yield* askingRun
          yield* run(claimAndGiveBack(admitted.id, 8))

          expect(yield* run(idleReports(admitted.id))).toEqual([])
          expect(yield* run(recover(admitted.id))).toMatchObject({ outcome: 'not_idle' })

          const tenth = yield* run(claimLease(admitted.id))
          const reports = yield* run(idleReports(admitted.id))

          expect(reports).toEqual([{ runId: admitted.id, idleSince: expect.any(String) }])

          yield* run(giveBack(tenth))
          yield* run(claimAndGiveBack(admitted.id, 2))
          expect(yield* run(idleReports(admitted.id))).toEqual(reports)

          const stuck = yield* run(claimLease(admitted.id))

          expect(yield* run(recover(admitted.id))).toMatchObject({ outcome: 'recovered' })
          expect(yield* run(activeWorkUnits(admitted.id))).toBe(1)
          // Its holder is told to stop, and can record nothing beside the program offered afresh.
          expect(yield* run(withStore(store => store.heartbeat(stuck)))).toEqual({ settled: true })
          expect(yield* failure(recordStep(stuck, 'step/late'))).toBe('stale_lease')

          yield* run(claimAndGiveBack(admitted.id, 9))
          expect(yield* run(idleReports(admitted.id))).toHaveLength(1)
          yield* run(claimLease(admitted.id))
          expect(yield* run(idleReports(admitted.id))).toHaveLength(2)
        })
      )

      it.live(
        'is no longer recovered once its program records something, and is reported anew if it stalls again',
        () =>
          Effect.gen(function* () {
            const admitted = yield* askingRun
            yield* run(claimAndGiveBack(admitted.id, 8))
            const tenth = yield* run(claimLease(admitted.id))
            yield* run(recordStep(tenth, 'step/moved'))

            expect(yield* run(recover(admitted.id))).toMatchObject({ outcome: 'not_idle' })

            yield* run(giveBack(tenth))
            yield* run(claimAndGiveBack(admitted.id, 9))
            expect(yield* run(idleReports(admitted.id))).toHaveLength(1)
            yield* run(claimLease(admitted.id))
            expect(yield* run(idleReports(admitted.id))).toHaveLength(2)
            expect(yield* run(recover(admitted.id))).toMatchObject({ outcome: 'recovered' })
          })
      )

      it.live('is not reported while each claim records something, or while its program waits on purpose', () =>
        Effect.gen(function* () {
          const recording = yield* askingRun

          for (let round = 1; round <= 12; round++)
            yield* run(
              Effect.flatMap(claimLease(recording.id), lease =>
                Effect.andThen(recordStep(lease, `step/${round}`), giveBack(lease))
              )
            )

          expect(yield* run(idleReports(recording.id))).toEqual([])

          const waiting = yield* run(admit())
          yield* run(
            Effect.flatMap(claimLease(waiting.id), lease =>
              Effect.andThen(
                askProceed(lease),
                withStore(store => store.suspend(lease))
              )
            )
          )

          for (let woken = 1; woken <= 12; woken++) {
            yield* run(
              withDb(db => db.transaction(tx => Effect.flatMap(currentDate, now => offerResume(tx, waiting.id, now))))
            )
            yield* run(Effect.flatMap(claimLease(waiting.id), lease => withStore(store => store.suspend(lease))))
          }

          expect(yield* run(idleReports(waiting.id))).toEqual([])
          expect(yield* run(recover(waiting.id))).toMatchObject({ outcome: 'not_idle' })
        })
      )
    })

    it.live('refuses to recover a Run for an actor who may not resume it, and a paused Run', () =>
      Effect.gen(function* () {
        const admitted = yield* idleRun

        expect(
          yield* failure(recover(admitted.id, () => Effect.fail(new ApplicationError('forbidden', 'Not your Run'))))
        ).toBe('forbidden')

        yield* run(withOperations(operations => operations.pause(admitted.id, operator)))

        expect(yield* failure(recover(admitted.id))).toBe('run_not_recoverable')
        expect(yield* run(activeWorkUnits(admitted.id))).toBe(0)
      })
    )
  })

  it.live('resumes a Run stopped while paused as no longer paused', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      yield* run(withOperations(operations => operations.pause(admitted.id, operator)))
      yield* run(withStore(store => store.stop(admitted.id)))

      const resumed = yield* run(withOperations(operations => operations.resume(admitted.id, undefined, operator)))

      expect(resumed.status).toBe('running')
      expect(resumed).not.toHaveProperty('pausedAt')
    })
  )

  it.live('holds the Child Runs of a paused Run, admitted before or after the pause, until it resumes', () =>
    Effect.gen(function* () {
      const parent = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(parent.id)))

      const childOf = (step: string) =>
        run(
          withStore(store => store.admitChild(lease, { step, loop: loopSlug, input: {}, deferredName: `call/${step}` }))
        )

      const before = yield* childOf('before')
      yield* run(withOperations(operations => operations.pause(parent.id, operator)))
      // The parent's orchestration keeps its lease while paused, so it can still admit a Child Run.
      const after = yield* childOf('after')
      yield* run(withStore(store => store.suspend(lease)))

      const held = yield* run(offeredRuns())

      expect(held).not.toContain(before.runId)
      expect(held).not.toContain(after.runId)

      yield* run(withOperations(operations => operations.resume(parent.id, undefined, operator)))

      expect(yield* run(offeredRuns())).toEqual(expect.arrayContaining([before.runId, after.runId]))
    })
  )

  it.live("keeps a Child Run's own pause when its parent resumes, and its parent's when it alone resumes", () =>
    Effect.gen(function* () {
      const parent = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(parent.id)))

      const child = yield* run(
        withStore(store =>
          store.admitChild(lease, { step: 'child', loop: loopSlug, input: {}, deferredName: 'call/child' })
        )
      )

      yield* run(withStore(store => store.suspend(lease)))

      const shownAs = (runId: string) =>
        withOperations(operations => operations.show(runId)).pipe(Effect.map(shown => shown.display.state))

      yield* run(withOperations(operations => operations.pause(child.runId, operator)))
      yield* run(withOperations(operations => operations.pause(parent.id, operator)))
      yield* run(withOperations(operations => operations.resume(parent.id, undefined, operator)))

      expect(yield* run(shownAs(child.runId))).toBe('paused')
      expect(yield* run(offeredRuns())).not.toContain(child.runId)

      yield* run(withOperations(operations => operations.pause(parent.id, operator)))
      yield* run(withOperations(operations => operations.resume(child.runId, undefined, operator)))

      expect(yield* run(shownAs(child.runId))).not.toBe('paused')
      expect(yield* run(offeredRuns())).not.toContain(child.runId)

      yield* run(withOperations(operations => operations.resume(parent.id, undefined, operator)))

      expect(yield* run(offeredRuns())).toContain(child.runId)
    })
  )

  it.live("queues a steer for the next agent Step while paused, though the Run's agent Session is live", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'build'))
      yield* run(withStore(store => store.suspend(lease)))
      const claimed = yield* run(claimStepOf(admitted.id))
      yield* run(withOperations(operations => operations.pause(admitted.id, operator)))

      expect(yield* run(steer(admitted.id, 'Use the existing parser'))).toMatchObject({
        target: 'next_step',
        steer: { delivery: 'queued' }
      })
      expect(yield* run(withStore(store => store.pendingSteers(claimed.attempt.id)))).toEqual([])
    })
  )

  it.live('keeps a steer sent while paused queued when the Runner repeats its claim of the leased Step', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'build'))
      yield* run(withStore(store => store.suspend(lease)))
      const claimed = yield* run(claimStepOf(admitted.id))
      yield* run(withOperations(operations => operations.pause(admitted.id, operator)))
      yield* run(steer(admitted.id, 'Use the existing parser'))

      const repeated = yield* run(claimStep({ idempotencyKey: claimed.unit.claimIdempotencyKey ?? '' }))

      expect(repeated?.attempt.id).toBe(claimed.attempt.id)
      expect(repeated?.steering).toEqual([])
      expect(yield* run(steersOf(admitted.id))).toEqual([expect.objectContaining({ delivery: 'queued' })])
    })
  )

  it.live('refuses to pause a settled Run', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      yield* run(withStore(store => store.stop(admitted.id)))

      expect(yield* failure(withOperations(operations => operations.pause(admitted.id, operator)))).toBe(
        'run_not_pausable'
      )
    })
  )

  it.live('never steers a live judge Session: the steer waits for the next agent Step', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const now = toDate(wallClockMillis())
      const stepAttemptId = createId()

      yield* run(
        withDb(db =>
          db.insert(stepAttempts).values({
            id: stepAttemptId,
            workspaceId: admitted.workspaceId,
            teamId: admitted.teamId,
            runId: admitted.id,
            stepKey: 'judge:1',
            sequence: 0,
            required: false,
            outputRejections: 0,
            reviewEvidenceJson: [],
            attempt: 1,
            status: 'waiting',
            inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
            executionJson: { agent: { id: 'judge' }, metadata: { role: 'judge' } },
            deferredName: 'judgement/j1',
            checkout: 'none',
            createdAt: now,
            updatedAt: now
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
            leaseOwnerId: 'runner-1',
            leaseId: createId(),
            leaseExpiresAt: toDate(wallClockMillis() + 60_000)
          })
        )
      )

      expect(yield* run(steer(admitted.id, 'Keep the public API unchanged'))).toMatchObject({ target: 'next_step' })
    })
  )

  it.live('labels a completed Run whose failed check it caught as partial, in its overview and the Runs list', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.insert(runVerifications).values({
              id: createId(),
              workspaceId,
              teamId,
              runId: admitted.id,
              repoBindingId: `${id}-repo`,
              step: 'verify',
              deferredName: 'verify/verify',
              revision: 'head',
              checksJson: [],
              status: 'failed',
              failureSummary: 'No Runner could check out the revision'
            })
            yield* db.update(runs).set({ status: 'completed' }).where(eq(runs.id, admitted.id))
          })
        )
      )

      const caught = { state: 'partial', summary: 'verify failed' }

      const listed = (states: readonly RunDisplayState[]) =>
        run(withOperations(operations => operations.list({ workspaceId, states, limit: 100 }))).pipe(
          Effect.map(page => page.items.filter(item => item.run.id === admitted.id))
        )

      expect((yield* run(withOperations(operations => operations.show(admitted.id)))).display).toMatchObject(caught)
      expect((yield* listed(['partial'])).map(item => item.display)).toEqual([expect.objectContaining(caught)])
      expect(yield* listed(['succeeded'])).toEqual([])
    })
  )

  it.live('keeps a completed Run succeeded when a judge Step started once it settled fails', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const settledAt = toDate(wallClockMillis())

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.update(runs).set({ status: 'completed', completedAt: settledAt }).where(eq(runs.id, admitted.id))
            yield* db.insert(stepAttempts).values(
              [1, 2].map(attempt => ({
                id: createId(),
                workspaceId: admitted.workspaceId,
                teamId: admitted.teamId,
                runId: admitted.id,
                stepKey: 'judge:1',
                sequence: 0,
                required: false,
                outputRejections: 0,
                reviewEvidenceJson: [],
                attempt,
                status: 'failed' as const,
                failureSummary: 'The weekly limit was reached',
                inputManifestJson: { manifestVersion: 1 as const, assembledAt: settledAt.toISOString(), entries: [] },
                executionJson: { agent: { id: 'judge' }, metadata: { role: 'judge' } },
                deferredName: 'judgement/final',
                checkout: 'none' as const,
                createdAt: toDate(settledAt.getTime() + attempt),
                updatedAt: settledAt
              }))
            )
          })
        )
      )

      const listed = (states: readonly RunDisplayState[]) =>
        run(withOperations(operations => operations.list({ workspaceId, states, limit: 100 }))).pipe(
          Effect.map(page => page.items.filter(item => item.run.id === admitted.id))
        )

      const succeeded = { state: 'succeeded', retried: false }

      expect((yield* run(withOperations(operations => operations.show(admitted.id)))).display).toEqual(succeeded)
      expect((yield* listed(['succeeded'])).map(item => item.display)).toEqual([succeeded])
      expect(yield* listed(['partial'])).toEqual([])
    })
  )

  it.live("shows a Run's own artifacts, and every review finding in its lineage", () =>
    Effect.gen(function* () {
      const root = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(root.id)))

      const childOf = (step: string) =>
        run(
          withStore(store => store.admitChild(lease, { step, loop: loopSlug, input: {}, deferredName: `call/${step}` }))
        )

      const correctness = yield* childOf('correctness')
      const standards = yield* childOf('standards')

      const artifact = (runId: string, kind: string) =>
        withDb(db =>
          Effect.gen(function* () {
            const id = createId()

            yield* db.insert(runArtifacts).values({
              id,
              workspaceId,
              teamId,
              runId,
              rootRunId: root.id,
              step: kind,
              kind,
              title: kind,
              text: kind,
              dataJson: { findings: [] }
            })

            return id
          })
        )

      const plan = yield* run(artifact(root.id, 'plan'))
      const found = yield* run(artifact(correctness.runId, 'review-findings'))
      const alsoFound = yield* run(artifact(standards.runId, 'review-findings'))

      const shown = (runId: string) => run(withOperations(operations => operations.show(runId)))
      const ids = (artifacts: readonly { readonly id: string }[]) => artifacts.map(({ id }) => id)

      const parent = yield* shown(root.id)

      expect(ids(parent.artifacts)).toEqual([plan])
      expect(ids(parent.findings)).toEqual([found, alsoFound])

      const child = yield* shown(correctness.runId)

      expect(ids(child.artifacts)).toEqual([found])
      expect(ids(child.findings)).toEqual([found, alsoFound])
    })
  )

  it.live('steers the chosen one of parallel live Sessions, and only a StepAttempt of that Run', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const other = yield* run(admit())

      const liveAttempt = (runId: string, stepKey: string, sequence: number) =>
        withDb(db =>
          Effect.gen(function* () {
            const now = toDate(wallClockMillis() + sequence)
            const id = createId()

            yield* db.insert(stepAttempts).values({
              id,
              workspaceId: admitted.workspaceId,
              teamId: admitted.teamId,
              runId,
              stepKey,
              sequence,
              required: true,
              outputRejections: 0,
              reviewEvidenceJson: [],
              attempt: 1,
              status: 'waiting',
              inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
              executionJson: { agent: { id: 'reviewer' }, metadata: {} },
              checkout: 'none',
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(workUnits).values({
              id,
              workspaceId: admitted.workspaceId,
              teamId: admitted.teamId,
              runId,
              kind: 'agent_step',
              leaseOwnerId: 'runner-1',
              leaseId: createId(),
              leaseExpiresAt: toDate(wallClockMillis() + 60_000)
            })

            return id
          })
        )

      const correctness = yield* run(liveAttempt(admitted.id, 'review:correctness', 0))
      yield* run(liveAttempt(admitted.id, 'review:standards', 1))
      const elsewhere = yield* run(liveAttempt(other.id, 'review:correctness', 0))

      const steerTo = (stepAttemptId: string) =>
        withOperations(operations =>
          operations.steer({
            runId: admitted.id,
            stepAttemptId,
            text: 'Check the null case',
            sender: { actorType: 'human', actorId: 'user-1' },
            idempotencyKey: createId()
          })
        )

      expect(yield* run(steerTo(correctness))).toMatchObject({
        target: 'session',
        steer: { step: 'review:correctness' }
      })
      expect(yield* failure(steerTo(elsewhere))).toBe('not_found')
    })
  )

  it.live('withdraws the running Judgement no Runner holds when its Run settles, and leaves a held one', () =>
    Effect.gen(function* () {
      const settledJudge = (held: boolean) =>
        Effect.gen(function* () {
          const admitted = yield* run(admit())
          const now = toDate(wallClockMillis())
          const stepAttemptId = createId()
          const judgementId = createId()

          yield* run(
            withDb(db =>
              Effect.andThen(
                db.insert(stepAttempts).values({
                  id: stepAttemptId,
                  workspaceId: admitted.workspaceId,
                  teamId: admitted.teamId,
                  runId: admitted.id,
                  stepKey: 'judge:1',
                  sequence: 0,
                  required: false,
                  outputRejections: 0,
                  reviewEvidenceJson: [],
                  attempt: 1,
                  status: 'waiting',
                  inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
                  executionJson: { agent: { id: 'judge' }, metadata: { role: 'judge' } },
                  deferredName: `judgement/${judgementId}`,
                  checkout: 'none',
                  createdAt: now,
                  updatedAt: now
                }),
                db
                  .insert(runJudgements)
                  .values({ id: judgementId, runId: admitted.id, final: false, status: 'running', stepAttemptId })
              )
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
                ...(held
                  ? {
                      leaseOwnerId: 'runner-1',
                      leaseId: createId(),
                      leaseExpiresAt: toDate(wallClockMillis() + 60_000)
                    }
                  : undefined)
              })
            )
          )

          yield* Effect.promise(() =>
            runtime.runPromise(Effect.flatMap(KitmanDb, db => db.transaction(tx => runSettledIn(tx, admitted.id))))
          )

          const [attempt] = yield* run(
            withDb(db =>
              db.select({ status: stepAttempts.status }).from(stepAttempts).where(eq(stepAttempts.id, stepAttemptId))
            )
          )

          return attempt?.status
        })

      expect(yield* settledJudge(false)).toBe('canceled')
      expect(yield* settledJudge(true)).toBe('waiting')
    })
  )

  it.live("moves a completed Run's Task on, and tells its subscribers how its Runs end but not who ended them", () =>
    Effect.gen(function* () {
      const taskId = `${id}-progress-task`
      const bob = `${id}-bob`

      yield* run(
        withDb(db =>
          Effect.andThen(
            Effect.andThen(
              db.insert(users).values({ id: bob, name: 'Bob', email: `${bob}@example.com` }),
              seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 9720 })
            ),
            db
              .update(tasks)
              .set({ assigneeId: bob, creatorActorType: 'human', creatorActorId: 'user-1' })
              .where(eq(tasks.id, taskId))
          )
        )
      )

      const admitForTask = withStore(store =>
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

      const completed = yield* run(admitForTask)
      const claimed = yield* run(claimRun(completed.id))
      yield* run(
        withStore(store => store.finish(leaseOf(claimed), { status: 'completed', output: { greeting: 'hi' } }))
      )

      const stopped = yield* run(admitForTask)
      yield* run(withStore(store => store.stop(stopped.id, 'Not needed', 'user-1')))

      const { task, progress } = yield* run(
        withDb(db =>
          Effect.all({
            task: db.select({ stateId: tasks.stateId }).from(tasks).where(eq(tasks.id, taskId)),
            progress: db
              .select({ recipient: notifications.recipientUserId, payload: notifications.payloadJson })
              .from(notifications)
              .where(
                and(
                  eq(notifications.subjectKind, 'task'),
                  eq(notifications.subjectId, taskId),
                  eq(notifications.kind, 'run_progress')
                )
              )
          })
        )
      )

      expect(task).toEqual([{ stateId: seededStateId(`${id}-team`, 'In Review') }])
      expect(progress.map(row => `${row.recipient} ${row.payload.cause}`).toSorted()).toEqual(
        [`${bob} canceled`, `${bob} completed`, 'user-1 completed'].toSorted()
      )
    })
  )

  it.live('settles a replayed finish of a settled Run without touching the Run or telling anyone again', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const claimed = yield* run(claimRun(admitted.id))
      yield* run(withStore(store => store.finish(leaseOf(claimed), { status: 'failed', failureSummary: 'boom' })))

      const snapshot = withDb(db =>
        Effect.all([
          db.select().from(runs).where(eq(runs.id, admitted.id)),
          db
            .select({ id: notifications.id })
            .from(notifications)
            .where(and(eq(notifications.subjectKind, 'run'), eq(notifications.subjectId, admitted.id)))
        ])
      )

      const before = yield* run(snapshot)
      const now = toDate(wallClockMillis())
      const replayId = createId()

      yield* run(
        withDb(db =>
          db.insert(workUnits).values({
            id: replayId,
            workspaceId,
            teamId,
            runId: admitted.id,
            kind: 'orchestration',
            leaseOwnerId: runnerId,
            leaseRunnerReplicaId: replicaA,
            leaseId: replayId,
            fencingToken: '1',
            capacitySlot: 'slot-1',
            leaseExpiresAt: toDate(now.getTime() + 60_000),
            createdAt: now,
            updatedAt: now
          })
        )
      )

      yield* run(
        withStore(store =>
          store.finish(
            { ...leaseOf(claimed), workUnitId: replayId, leaseId: replayId, fencingToken: '1' },
            { status: 'completed', output: {} }
          )
        )
      )

      expect(before[1]).toEqual([expect.anything()])
      expect(yield* run(snapshot)).toEqual(before)
      expect(yield* run(activeWorkUnits(admitted.id))).toBe(0)
    })
  )

  /** The Run's Notifications as recipient, kind and whether resolved, oldest first. */
  const noticesOf = (runId: string) =>
    run(
      withDb(db =>
        db
          .select({
            recipient: notifications.recipientUserId,
            kind: notifications.kind,
            resolvedAt: notifications.resolvedAt
          })
          .from(notifications)
          .where(and(eq(notifications.subjectKind, 'run'), eq(notifications.subjectId, runId)))
          .orderBy(asc(notifications.createdAt), asc(notifications.id))
      )
    ).pipe(Effect.map(rows => rows.map(row => [row.recipient, row.kind, row.resolvedAt !== null])))

  it.live(
    "asks the Delivery Owner to take on a Task's open ChangeRequest a Run left work on, until a Run takes it on or it closes",
    () =>
      Effect.gen(function* () {
        const taskId = `${id}-left-open-task`
        const changeRequestId = `${id}-left-open-cr`
        const now = toDate(wallClockMillis())

        const opened = {
          id: changeRequestId,
          workspaceId,
          teamId,
          repoBindingId: `${id}-repo`,
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: `acme-${id}`,
          repositoryName: 'platform',
          providerRepositoryId: '42',
          url: `https://gitlab.com/acme-${id}/platform/-/merge_requests/8750`,
          externalId: '8750',
          title: 'Change 8750',
          sourceBranch: 'change-8750',
          targetBranch: 'master',
          status: 'open',
          lastObservedAt: now,
          createdByActorType: 'human',
          createdByActorId: 'user-1',
          createdAt: now,
          updatedAt: now
        } as const

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 8750 })
              yield* db.insert(changeRequests).values(opened)
              yield* db.insert(changeRequestTasks).values({
                changeRequestId,
                taskId,
                workspaceId,
                linkedByActorType: 'human',
                linkedByActorId: 'user-1'
              })
            })
          )
        )

        const admitForTask = (input: JsonObject = { name: 'Ada' }) =>
          run(
            withStore(store =>
              store.admit({
                workspaceId,
                teamId,
                loop: loopSlug,
                input,
                actor: { actorType: 'human', actorId: 'user-1' },
                requestedByUserId: 'user-1',
                taskId
              })
            )
          )

        const finish = (runId: string, output: JsonObject) =>
          Effect.gen(function* () {
            const claimed = yield* run(claimRun(runId))
            yield* run(withStore(store => store.finish(leaseOf(claimed), { status: 'completed', output })))

            return runId
          })

        const finishForTask = (output: JsonObject) =>
          Effect.flatMap(admitForTask(), admitted => finish(admitted.id, output))

        const causeOf = (runId: string) =>
          run(
            withDb(db =>
              db
                .select({ payload: notifications.payloadJson })
                .from(notifications)
                .where(and(eq(notifications.subjectKind, 'run'), eq(notifications.subjectId, runId)))
            )
          ).pipe(Effect.map(rows => rows.map(row => row.payload.cause)))

        const partial = yield* finishForTask({ greeting: 'hi', unsettled: ['Its fix rounds ran out'] })

        expect(yield* noticesOf(partial)).toEqual([['user-1', 'review_ready', false]])
        expect(yield* causeOf(partial)).toEqual(['partial'])

        // A Run started on the Task takes the work on.
        const settled = yield* finishForTask({ greeting: 'hi' })

        expect(yield* noticesOf(partial)).toEqual([['user-1', 'review_ready', true]])
        expect(yield* noticesOf(settled)).toEqual([['user-1', 'run_finished', false]])

        // A Run that reads partial only because a Check failed.
        const unchecked = yield* admitForTask()
        yield* run(
          withDb(db =>
            db.insert(runVerifications).values({
              id: createId(),
              workspaceId,
              teamId,
              runId: unchecked.id,
              repoBindingId: `${id}-repo`,
              step: 'verify',
              deferredName: 'verify/verify',
              revision: 'head',
              checksJson: [],
              status: 'failed',
              failureSummary: 'The tests failed'
            })
          )
        )
        yield* finish(unchecked.id, { greeting: 'hi' })

        expect(yield* noticesOf(unchecked.id)).toEqual([['user-1', 'review_ready', false]])

        // A judge that never ran its agent, such as one no Harness could start, did none of the Run's work; one that ran did.
        const judged = (ran: boolean) =>
          Effect.gen(function* () {
            const admitted = yield* admitForTask()
            const judgedAt = toDate(wallClockMillis())
            yield* run(
              withDb(db =>
                db.insert(stepAttempts).values({
                  id: createId(),
                  workspaceId,
                  teamId,
                  runId: admitted.id,
                  stepKey: 'judge:2',
                  sequence: 0,
                  required: false,
                  outputRejections: 0,
                  reviewEvidenceJson: [],
                  attempt: 1,
                  status: 'failed',
                  failureSummary: ran
                    ? 'The agent finished without submitting its Output'
                    : 'The antigravity harness cannot run an agent without its own tools',
                  inputManifestJson: { manifestVersion: 1, assembledAt: judgedAt.toISOString(), entries: [] },
                  executionJson: { agent: { id: 'judge' }, metadata: { role: 'judge' } },
                  deferredName: 'judgement/j2',
                  checkout: 'none',
                  ...(ran ? { tokensReported: true, inputTokens: 10, outputTokens: 1, cachedTokens: 0 } : undefined),
                  createdAt: judgedAt,
                  updatedAt: judgedAt,
                  completedAt: judgedAt
                })
              )
            )

            return yield* finish(admitted.id, { greeting: 'hi' })
          })

        expect(yield* noticesOf(yield* judged(false))).toEqual([['user-1', 'run_finished', false]])
        expect(yield* noticesOf(yield* judged(true))).toEqual([['user-1', 'review_ready', false]])

        // A Run that reads partial only through a Child Run below it, as a Build above a Conductor that handed back.
        const above = yield* admitForTask()
        const aboveClaimed = yield* run(claimRun(above.id))
        const below = yield* finishForTask({ greeting: 'hi', unsettled: ['Its fix rounds ran out'] })
        yield* run(withDb(db => db.update(runs).set({ parentRunId: above.id }).where(eq(runs.id, below))))
        yield* run(
          withStore(store => store.finish(leaseOf(aboveClaimed), { status: 'completed', output: { greeting: 'hi' } }))
        )

        expect(yield* noticesOf(above.id)).toEqual([['user-1', 'review_ready', false]])

        yield* Effect.promise(() =>
          runtime.runPromise(
            Effect.flatMap(KitmanDb, db =>
              db.transaction(tx =>
                Effect.andThen(
                  tx.update(changeRequests).set({ status: 'closed' }).where(eq(changeRequests.id, changeRequestId)),
                  observedChangeRequest({
                    tx,
                    before: { status: 'open', providerMetadataJson: {} },
                    after: { ...opened, status: 'closed', providerMetadataJson: {} },
                    taskIds: [taskId],
                    observationId: `${id}-left-open-closed`
                  })
                )
              )
            )
          )
        )

        expect(yield* noticesOf(above.id)).toEqual([['user-1', 'review_ready', true]])
      })
  )

  it.live('tells the Delivery Owner and the Task’s assignee of a waiting Question, and resolves it once answered', () =>
    Effect.gen(function* () {
      const taskId = `${id}-asked-task`

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db
              .insert(users)
              .values({ id: 'user-2', name: 'Second', email: 'user-2@example.com' })
              .onConflictDoNothing()
            yield* seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 8710 })
            yield* db.update(tasks).set({ assigneeId: 'user-2' }).where(eq(tasks.id, taskId))
          })
        )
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

      yield* run(askIn(leaseOf(yield* run(claimRun(admitted.id))), 'scope'))

      expect(yield* noticesOf(admitted.id)).toEqual([
        ['user-1', 'question_waiting', false],
        ['user-2', 'question_waiting', false]
      ])

      yield* run(answer(admitted.id, 'yes'))

      expect(yield* noticesOf(admitted.id)).toEqual([
        ['user-1', 'question_waiting', true],
        ['user-2', 'question_waiting', true]
      ])
    })
  )

  /** Other tests ask Questions of the same person, so its devices go before and after. */
  const forgetDevices = run(withDb(db => db.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, 'user-1'))))

  it.live('pushes a waiting Question to the devices that take it, once a minute per Run', () =>
    Effect.gen(function* () {
      const pushed: { readonly device: string; readonly message: PushMessage }[] = []
      const goneEndpoint = `https://push.example.com/${id}/gone`

      const sender = PushSender.of({
        send: (target, message) =>
          Effect.sync(() => {
            // Other files ask Questions of the same person; only this Run's pushes count.
            if (message.tag.includes(admitted.id)) pushed.push({ device: target.endpoint, message })

            return target.endpoint === goneEndpoint ? ('gone' as const) : ('sent' as const)
          })
      })

      const dispatch = run(dispatchPushes.pipe(Effect.provideService(PushSender, sender)))

      const device = (name: string, input: { readonly events?: readonly PushEvent[] } = {}) =>
        run(
          pushDevices.register('user-1', {
            endpoint: name.startsWith('https:') ? name : `https://push.example.com/${id}/${name}`,
            keys: { p256dh: 'p256dh', auth: 'auth' },
            label: name,
            ...input
          })
        )

      yield* forgetDevices
      yield* device('phone')
      const off = yield* device('off')
      yield* run(pushDevices.change('user-1', off.id, { enabled: false }))
      yield* device('failures-only', { events: ['run_failed'] })
      yield* device(goneEndpoint)

      const admitted = yield* run(
        withStore(store =>
          store.admit({
            workspaceId,
            teamId,
            loop: loopSlug,
            input: { name: 'Ada' },
            actor: { actorType: 'human', actorId: 'user-1' },
            requestedByUserId: 'user-1'
          })
        )
      )

      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const ask = (step: string) =>
        run(
          withStore(store =>
            store.putQuestion(lease, {
              step,
              prompt: `Ship ${step}?\nThe details stay on the page.`,
              options: ['yes', 'no'],
              default: 'yes',
              deferredName: `ask/${step}`
            })
          )
        )

      const first = yield* ask('scope')
      yield* ask('plan')
      yield* dispatch

      // Two Questions before the first push are one push, to the one device on for Questions.
      expect(pushed).toHaveLength(2)
      expect(pushed).toEqual(
        expect.arrayContaining([
          {
            device: `https://push.example.com/${id}/phone`,
            message: {
              title: `${loopSlug} has 2 Questions for you`,
              body: 'Ship scope?\nRecommended: yes',
              tag: `run:${admitted.id}`,
              url: `/runs/${admitted.id}?question=${first.id}`,
              accept: { runId: admitted.id, questionId: first.id, value: 'yes' }
            }
          },
          expect.objectContaining({ device: goneEndpoint })
        ])
      )

      // The push service no longer knew that subscription.
      const devices = yield* run(pushDevices.list('user-1'))

      expect(devices.map(listed => listed.label).filter(label => label !== goneEndpoint)).toEqual(
        expect.arrayContaining(['phone', 'off', 'failures-only'])
      )
      expect(devices.map(listed => listed.label)).not.toContain(goneEndpoint)

      pushed.length = 0
      yield* ask('verify')
      yield* dispatch

      // Within the minute it waits for the minute to end.
      expect(pushed).toEqual([])

      const [held] = yield* run(
        withDb(db =>
          db
            .select({ dueAt: pushOutbox.dueAt })
            .from(pushOutbox)
            .innerJoin(notifications, eq(notifications.id, pushOutbox.notificationId))
            .where(and(eq(pushOutbox.subjectId, admitted.id), isNull(pushOutbox.sentAt)))
        )
      )

      expect(held?.dueAt.getTime()).toBeGreaterThan(wallClockMillis() + 50_000)

      // The minute passes.
      yield* run(
        withDb(db =>
          db
            .update(pushOutbox)
            .set({
              dueAt: sql`${pushOutbox.dueAt} - interval '61 seconds'`,
              sentAt: sql`${pushOutbox.sentAt} - interval '61 seconds'`,
              createdAt: sql`${pushOutbox.createdAt} - interval '61 seconds'`
            })
            .where(eq(pushOutbox.subjectId, admitted.id))
        )
      )
      yield* dispatch

      // It updates the notification the minute began with, so the device does not alert again.
      expect(pushed.map(push => [push.device, push.message.title, push.message.quiet])).toEqual([
        [`https://push.example.com/${id}/phone`, `${loopSlug} has 3 Questions for you`, true]
      ])

      // Answered before its push, a Question is not pushed.
      pushed.length = 0
      yield* run(answer(admitted.id, 'yes', 'scope'))
      yield* run(answer(admitted.id, 'yes', 'plan'))
      yield* run(answer(admitted.id, 'yes', 'verify'))
      yield* ask('again')
      yield* run(answer(admitted.id, 'no', 'again'))
      yield* run(
        withDb(db =>
          db
            .update(pushOutbox)
            .set({ dueAt: sql`${pushOutbox.dueAt} - interval '61 seconds'` })
            .where(and(eq(pushOutbox.subjectId, admitted.id), isNull(pushOutbox.sentAt)))
        )
      )
      yield* dispatch

      expect(pushed).toEqual([])

      // A minute after the last push, one answered before its push does not hold the next.
      yield* run(
        withDb(db =>
          db
            .update(pushOutbox)
            .set({ sentAt: sql`${pushOutbox.sentAt} - interval '61 seconds'` })
            .where(and(eq(pushOutbox.subjectId, admitted.id), isNotNull(pushOutbox.sentAt)))
        )
      )
      yield* ask('quick')
      yield* run(answer(admitted.id, 'yes', 'quick'))
      yield* dispatch
      const next = yield* ask('next')
      yield* dispatch

      // Past the minute, it alerts again even if the last notification is still on the device.
      expect(pushed.map(push => [push.device, push.message.url, push.message.quiet])).toEqual([
        [`https://push.example.com/${id}/phone`, `/runs/${admitted.id}?question=${next.id}`, undefined]
      ])
    }).pipe(Effect.ensuring(Effect.ignore(forgetDevices)))
  )

  it.live('writes a Run’s Notification in the transaction of its cause', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const [row] = yield* tx.select().from(runs).where(eq(runs.id, admitted.id))

                if (row !== undefined) yield* notify(tx, { run: row, kind: 'run_failed', cause: 'failed' })

                return yield* new TestFailure({ message: 'rolled back' })
              })
            )
          ).pipe(Effect.ignore)
        )
      )

      expect(yield* noticesOf(admitted.id)).toEqual([])
    })
  )

  it.live('tells the Delivery Owner a Run failed, and resolves it when the Run is retried', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const claimed = yield* run(claimRun(admitted.id))

      yield* run(withStore(store => store.finish(leaseOf(claimed), { status: 'failed', failureSummary: 'boom' })))

      expect(yield* noticesOf(admitted.id)).toEqual([['user-1', 'run_failed', false]])

      yield* run(withOperations(operations => operations.resume(admitted.id)))

      expect(yield* noticesOf(admitted.id)).toEqual([['user-1', 'run_failed', true]])
    })
  )

  // KIT-369: a delivery Step whose cause a person fixed by hand runs again instead of replaying its failure.
  it.live('a resumed Run merges its ChangeRequest again rather than replaying the merge that failed', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const opened = 'change_request/open'
      const merge = 'merge_change_request/merge:execute-slim-result'

      const refused = journalFailure(
        JournalStepFailed.make({ step: 'merge:execute-slim-result', reason: 'GITLAB_HTTP_422: GitLab rejected it' })
      )

      yield* run(
        withStore(store => store.recordActivity(lease, { name: opened, attempt: 1, exit: journalSuccess(null) }))
      )
      yield* run(withStore(store => store.recordActivity(lease, { name: merge, attempt: 1, exit: refused })))
      yield* run(withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'GITLAB_HTTP_422' })))

      yield* run(withOperations(operations => operations.resume(admitted.id)))

      const journal = yield* run(withStore(store => store.journal(admitted.id)))

      expect(journal.activities).toHaveProperty(`${opened}/1`)
      expect(journal.activities).not.toHaveProperty(`${merge}/1`)
    })
  )

  // KIT-408: a retried visit can end otherwise, so the journal keeps the outcome the Run takes after the retry.
  it.live(
    "a resumed Run journals each defined Step's visit again rather than keeping the outcome before the retry",
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const opened = 'change_request/open'
        const visit = 'step/green'

        const failedVisit = journalSuccess({
          payload: {},
          outcome: 'StepFailed',
          error: { step: 'green/draft', reason: 'flaky' }
        })

        yield* run(
          withStore(store => store.recordActivity(lease, { name: opened, attempt: 1, exit: journalSuccess(null) }))
        )
        yield* run(withStore(store => store.recordActivity(lease, { name: visit, attempt: 1, exit: failedVisit })))
        yield* run(withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'boom' })))

        yield* run(withOperations(operations => operations.resume(admitted.id)))

        const journal = yield* run(withStore(store => store.journal(admitted.id)))

        expect(journal.activities).toHaveProperty(`${opened}/1`)
        expect(journal.activities).not.toHaveProperty(`${visit}/1`)
      })
  )

  // KIT-1461: a forge read that outlasted its waits asks again on resume, with its waits renewed.
  it.live('a resumed Run asks the forge again for what it never answered, and replays what it refused', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const waits = ['looked/pipeline/unconfirmed/1', 'other/unconfirmed/1']

      const failedWith = (step: string, code: string) =>
        journalFailure(JournalStepFailed.make({ step, reason: 'GITLAB_HTTP_503', code }))

      for (const [name, exit] of [
        ['review_threads/refused', failedWith('refused', 'step_refused')],
        ['pipeline_status/other', journalSuccess(null)],
        ['pipeline_status/looked/pipeline', failedWith('looked/pipeline', 'effect_unconfirmed')],
        ['close_change_request/close', failedWith('close', 'effect_unconfirmed')]
      ] as const)
        yield* run(withStore(store => store.recordActivity(lease, { name, attempt: 1, exit })))

      for (const name of waits)
        yield* run(
          withStore(store =>
            store.scheduleClock(lease, {
              name,
              deferredName: `DurableClock/${name}`,
              firesAt: toDate(wallClockMillis() - 1000)
            })
          )
        )
      yield* run(withStore(store => store.fireDueClocks()))
      yield* run(withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'GITLAB_HTTP_503' })))
      yield* run(withOperations(operations => operations.resume(admitted.id)))

      const journal = yield* run(withStore(store => store.journal(admitted.id)))

      expect(Object.keys(journal.activities).toSorted()).toEqual([
        'pipeline_status/other/1',
        'review_threads/refused/1'
      ])
      expect(Object.keys(journal.deferreds)).toEqual(['DurableClock/other/unconfirmed/1'])
      expect(
        yield* run(
          withDb(db =>
            db
              .select({ name: runJournalClocks.name })
              .from(runJournalClocks)
              .where(eq(runJournalClocks.runId, admitted.id))
          )
        )
      ).toEqual([{ name: 'other/unconfirmed/1' }])
    })
  )

  // KIT-1461: entries recorded past a caught failure belong to the path it led to, so the replay must take it again.
  it.live.each([
    {
      title: 'keeps a forge read the Loop caught and carried on from, with its waits',
      failureSummary: 'StepFailed: Step "merge" failed: conflicts',
      asksAgain: false
    },
    {
      title: 'asks again the forge read that ended the Run, though a Step beside it was recorded later',
      failureSummary: 'StepFailed: Step "branches" failed: GITLAB_HTTP_503',
      asksAgain: true
    }
  ])('a resumed Run $title', ({ failureSummary, asksAgain }) =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const wait = 'branches/unconfirmed/1'

      const unread = journalFailure(
        JournalStepFailed.make({ step: 'branches', reason: 'GITLAB_HTTP_503', code: 'effect_unconfirmed' })
      )

      yield* run(
        withStore(store =>
          store.scheduleClock(lease, {
            name: wait,
            deferredName: `DurableClock/${wait}`,
            firesAt: toDate(wallClockMillis() - 1000)
          })
        )
      )
      yield* run(withStore(store => store.fireDueClocks()))

      for (const [name, exit] of [
        ['live_branches/branches', unread],
        ['pipeline_status/later', journalSuccess(null)]
      ] as const) {
        yield* run(withStore(store => store.recordActivity(lease, { name, attempt: 1, exit })))
        yield* Effect.sleep('5 millis')
      }

      yield* run(withStore(store => store.finish(lease, { status: 'failed', failureSummary })))
      yield* run(withOperations(operations => operations.resume(admitted.id)))

      const journal = yield* run(withStore(store => store.journal(admitted.id)))

      expect(Object.keys(journal.activities).toSorted()).toEqual([
        ...(asksAgain ? [] : ['live_branches/branches/1']),
        'pipeline_status/later/1'
      ])
      expect(Object.keys(journal.deferreds)).toEqual(asksAgain ? [] : [`DurableClock/${wait}`])
    })
  )

  // KIT-457: a ChangeRequest the forge could not confirm is looked up again on resume, not failed again from the journal.
  it.live('a resumed Run opens its ChangeRequest again rather than replaying the open that went unconfirmed', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const synced = 'sync/sync:1'
      const opened = 'change_request/change-request'

      const unconfirmed = journalFailure(
        JournalStepFailed.make({
          step: 'change-request',
          reason: 'PROVIDER_UNAVAILABLE: GitLab provider is unavailable'
        })
      )

      yield* run(
        withStore(store => store.recordActivity(lease, { name: synced, attempt: 1, exit: journalSuccess(null) }))
      )
      yield* run(withStore(store => store.recordActivity(lease, { name: opened, attempt: 1, exit: unconfirmed })))
      yield* run(withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'PROVIDER_UNAVAILABLE' })))

      yield* run(withOperations(operations => operations.resume(admitted.id)))

      const journal = yield* run(withStore(store => store.journal(admitted.id)))

      expect(journal.activities).toHaveProperty(`${synced}/1`)
      expect(journal.activities).not.toHaveProperty(`${opened}/1`)
    })
  )

  it.live('refuses to resume a Run onto a branch another Run has worked on since', () =>
    Effect.gen(function* () {
      const first = yield* run(admit())

      const failRun = (runId: string) =>
        Effect.flatMap(run(claimRun(runId)), claimed =>
          run(withStore(store => store.finish(leaseOf(claimed), { status: 'failed', failureSummary: 'boom' })))
        )

      yield* failRun(first.id)

      const second = yield* run(admit())
      const branch = `taken-${createId()}`

      yield* run(
        withDb(db =>
          db
            .update(runs)
            .set({ branch })
            .where(inArray(runs.id, [first.id, second.id]))
        )
      )

      const syncing = (syncsBranch: boolean) =>
        run(
          withDb(db =>
            db
              .update(runs)
              .set({ inputJson: syncsBranch ? { branch, syncsBranch } : {} })
              .where(eq(runs.id, second.id))
          )
        )

      // One that keeps the branch up to date works beside the others there, taking it from none.
      yield* syncing(true)
      expect((yield* run(withOperations(operations => operations.resume(first.id)))).status).toBe('running')
      yield* failRun(first.id)
      yield* syncing(false)

      // The newer Run works the branch, then fails too: it still took the branch over.
      expect(yield* failure(withOperations(operations => operations.resume(first.id)))).toBe('task_branch_busy')
      yield* failRun(second.id)
      expect(yield* failure(withOperations(operations => operations.resume(first.id)))).toBe('task_branch_busy')
      expect((yield* run(withOperations(operations => operations.resume(second.id)))).status).toBe('running')
    })
  )

  // KIT-941: a plan's resume is not refused because a Build it called failed and a retry of that Build took its branch.
  it.live(
    'resumes a Run from its failed merge while a Run outside it works the branch of a Child Run that failed',
    () =>
      Effect.gen(function* () {
        const parent = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(parent.id)))
        const merge = 'merge_change_request/merge'

        const child = yield* run(
          withStore(store =>
            store.admitChild(lease, { step: 'built', loop: loopSlug, input: {}, deferredName: 'call/built' })
          )
        )

        const failRun = (runId: string) =>
          Effect.flatMap(run(claimRun(runId)), claimed =>
            run(withStore(store => store.finish(leaseOf(claimed), { status: 'failed', failureSummary: 'boom' })))
          )

        yield* failRun(child.runId)
        yield* run(
          withStore(store =>
            store.recordActivity(lease, {
              name: merge,
              attempt: 1,
              exit: journalFailure(
                JournalStepFailed.make({ step: 'merge', reason: 'MALFORMED_PROVIDER_RESPONSE: incomplete' })
              )
            })
          )
        )
        yield* run(withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'merge failed' })))

        const retry = yield* run(admit())
        const branch = `ticket-${createId()}`

        yield* run(
          withDb(db =>
            db
              .update(runs)
              .set({ branch })
              .where(inArray(runs.id, [child.runId, retry.id]))
          )
        )

        expect((yield* run(withOperations(operations => operations.resume(parent.id)))).status).toBe('running')

        const statuses = yield* run(
          withDb(db =>
            db
              .select({ id: runs.id, status: runs.status })
              .from(runs)
              .where(inArray(runs.id, [child.runId, retry.id]))
          )
        )

        expect(Object.fromEntries(statuses.map(row => [row.id, row.status]))).toEqual({
          [child.runId]: 'failed',
          [retry.id]: 'running'
        })
        expect((yield* run(withStore(store => store.journal(parent.id)))).activities).not.toHaveProperty(`${merge}/1`)
      })
  )

  it.live('a retry with a steer queues the note for the Step it retries', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const claimed = yield* run(claimRun(admitted.id))

      yield* run(withStore(store => store.finish(leaseOf(claimed), { status: 'failed', failureSummary: 'boom' })))

      const steer = { text: 'Use the v2 endpoint', sender: actor, idempotencyKey: createId() }
      const resumed = yield* run(withOperations(operations => operations.resume(admitted.id, steer)))

      expect(resumed.status).toBe('running')
      expect((yield* run(withOperations(operations => operations.show(admitted.id)))).steers).toEqual([
        expect.objectContaining({ text: 'Use the v2 endpoint', delivery: 'queued' })
      ])
    })
  )

  it.live('tells the Delivery Owner of a Run someone else stopped, but not of one they stopped themselves', () =>
    Effect.gen(function* () {
      const own = yield* run(admit())
      const theirs = yield* run(admit())

      yield* run(withStore(store => store.stop(own.id, 'Stopped', 'user-1')))
      yield* run(withStore(store => store.stop(theirs.id, 'Stopped', 'user-2')))

      expect(yield* noticesOf(own.id)).toEqual([])
      expect(yield* noticesOf(theirs.id)).toEqual([['user-1', 'run_failed', false]])
    })
  )

  it.live(
    'tells the Delivery Owner when no Runner is online to claim a new Run, and resolves it when one claims it',
    () =>
      Effect.gen(function* () {
        const heartbeat = (at: Date) =>
          run(
            withDb(db =>
              db
                .update(runnerReplicas)
                .set({ lastHeartbeatAt: at })
                .where(inArray(runnerReplicas.id, [replicaA, replicaB]))
            )
          )

        yield* heartbeat(toDate(wallClockMillis() - 3_600_000))
        const admitted = yield* run(admit()).pipe(Effect.ensuring(heartbeat(toDate(wallClockMillis()))))

        expect(yield* noticesOf(admitted.id)).toEqual([['user-1', 'no_runner', false]])

        yield* run(claimRun(admitted.id))

        expect(yield* noticesOf(admitted.id)).toEqual([['user-1', 'no_runner', true]])
      })
  )

  it.live('shows a completed Run whose Child Run failed as partial, naming the Child Run', () =>
    Effect.gen(function* () {
      const parent = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(parent.id)))

      const called = yield* run(
        withStore(store =>
          store.admitChild(lease, { step: 'docs', loop: loopSlug, input: { name: 'docs' }, deferredName: 'call/docs' })
        )
      )

      const child = yield* run(claimRun(called.runId))
      yield* run(withStore(store => store.finish(leaseOf(child), { status: 'failed', failureSummary: 'boom' })))
      yield* run(withStore(store => store.finish(lease, { status: 'completed', output: { ok: true } })))

      expect((yield* run(withOperations(operations => operations.show(parent.id)))).display).toEqual({
        state: 'partial',
        retried: false,
        summary: 'docs failed'
      })
    })
  )

  it.live('shows an admitted Run as blocked while no online Runner serves its Team', () =>
    Effect.gen(function* () {
      const heartbeat = (at: Date) =>
        run(
          withDb(db =>
            db
              .update(runnerReplicas)
              .set({ lastHeartbeatAt: at })
              .where(inArray(runnerReplicas.id, [replicaA, replicaB]))
          )
        )

      const admitted = yield* run(admit())

      const shown = yield* heartbeat(toDate(wallClockMillis() - 3_600_000)).pipe(
        Effect.andThen(run(withOperations(operations => operations.show(admitted.id)))),
        Effect.ensuring(heartbeat(toDate(wallClockMillis())))
      )

      expect(shown.display).toEqual({ state: 'blocked', retried: false, summary: 'No eligible Runner is online' })
    })
  )

  it.live(
    'shows a Run queued, not blocked, while its only Runner drains under host pressure but still heartbeats',
    () =>
      Effect.gen(function* () {
        const pressure = {
          code: 'host_overloaded' as const,
          message:
            'The host CPU is saturated (load 30.00 / 28.00 on 24 cores); the Runner paused claiming new work until load subsides.',
          fix: 'Wait for in-flight work to finish, lower the Runner concurrency or verification concurrency, or stop competing workloads on the host.',
          startedAt: toIso(toDate(wallClockMillis()))
        }

        const strain = (under: boolean) =>
          run(
            withDb(db =>
              Effect.all([
                db
                  .update(runnerReplicas)
                  .set({
                    healthStatus: under ? 'degraded' : 'healthy',
                    drainState: under ? 'draining' : 'accepting',
                    lastHeartbeatAt: toDate(wallClockMillis())
                  })
                  .where(inArray(runnerReplicas.id, [replicaA, replicaB])),
                db
                  .update(runners)
                  .set({ problemsJson: under ? [pressure] : [] })
                  .where(eq(runners.id, runnerId))
              ])
            )
          )

        const admitted = yield* run(admit())

        const shown = yield* strain(true).pipe(
          Effect.andThen(run(withOperations(operations => operations.show(admitted.id)))),
          Effect.ensuring(strain(false))
        )

        expect(shown.display).toEqual({
          state: 'queued',
          retried: false,
          summary: expect.stringMatching(/Program runner.*(pressure|overloaded|CPU)/i)
        })
      })
  )

  it.live('shows an admitted Run as queued until a Runner claims it, then running', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const shown = () => run(withOperations(operations => operations.show(admitted.id)))

      expect((yield* shown()).display).toEqual({
        state: 'queued',
        retried: false,
        summary: expect.stringMatching(/^#\d+ in the queue, /)
      })

      yield* run(claimRun(admitted.id))

      expect((yield* shown()).display).toEqual({ state: 'running', retried: false })
    })
  )

  it.live('serves the Run graph: Steps launched together share a column, and later Steps read left to right', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      const launched = (lease: ProgramLease, name: string) =>
        run(withStore(store => store.recordActivity(lease, { name, attempt: 1, exit: journalSuccess(null) })))

      const first = leaseOf(yield* run(claimRun(admitted.id)))

      for (const seat of ['review:correctness', 'review:security']) {
        yield* run(launchStep(first, seat))
        yield* launched(first, `agent_work/${seat}`)
      }

      yield* run(withStore(store => store.suspend(first)))

      const completeNext = run(claimStepOf(admitted.id)).pipe(
        Effect.tap(claimed =>
          run(
            withDb(db =>
              db
                .update(stepAttempts)
                .set({ submittedOutputJson: { summary: 'reviewed' } })
                .where(eq(stepAttempts.id, claimed.attempt.id))
            )
          )
        ),
        Effect.flatMap(claimed =>
          run(withStore(store => store.completeAgentStep(stepLease(claimed), { status: 'completed' })))
        )
      )

      yield* completeNext
      yield* completeNext

      const second = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(askIn(second, 'scope'))
      yield* launched(second, 'ask/scope')
      yield* run(withStore(store => store.suspend(second)))
      yield* run(answer(admitted.id, 'yes'))

      const third = leaseOf(yield* run(claimRun(admitted.id)))

      const called = yield* run(
        withStore(store =>
          store.admitChild(third, { step: 'docs', loop: loopSlug, input: { name: 'docs' }, deferredName: 'call/docs' })
        )
      )

      yield* launched(third, 'call/docs')

      const { graph } = yield* run(withOperations(operations => operations.show(admitted.id)))

      expect(graph.columns.map(column => column.map(node => [node.name, node.kind, node.status]))).toEqual([
        [
          ['review:correctness', 'agent', 'succeeded'],
          ['review:security', 'agent', 'succeeded']
        ],
        [['scope', 'question', 'succeeded']],
        [['docs', 'child', 'queued']]
      ])
      expect(graph.columns[0]?.[0]).toMatchObject({
        id: 'agent_work/review:correctness',
        agent: { id: 'agent-implementer', harness: 'pi', runner: { id: runnerId, name: 'Program runner' } },
        attempts: [{ attempt: 1, status: 'succeeded' }]
      })
      expect(graph.columns[0]?.[0]?.endedAt).toBeDefined()
      expect(graph.columns[2]?.[0]).toMatchObject({
        id: 'call/docs',
        child: { runId: called.runId, loopTitle: loopSlug, display: { state: 'queued', retried: false } }
      })
      expect(graph.columns[2]?.[0]).not.toHaveProperty('endedAt')
    })
  )

  it.live('serves a Plan Run’s tickets in their waves, each with how its journaled visit ended', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const visited = (name: string, outcome: string, payload: JsonValue = {}) =>
        run(
          withStore(store =>
            store.recordActivity(lease, {
              name: `step/${name}`,
              attempt: 1,
              exit: journalSuccess({ payload, outcome, result: { _tag: outcome } })
            })
          )
        )

      const ticket = (key: string, blockedBy: string[] = []) => ({ key, title: `Build ${key}`, blockedBy })
      const tickets = [ticket('api'), ticket('cli'), ticket('web', ['api'])]
      const shown = () => run(withOperations(operations => operations.show(admitted.id)))

      yield* visited('filed', 'Filed', { tickets, revision: 1 })

      expect((yield* shown()).graph).not.toHaveProperty('waves')

      yield* visited('chosen', 'ImplementNow')
      yield* visited('ticketBuilt[api]', 'Merged')
      yield* visited('ticketBuilt[cli]', 'Failed')

      expect((yield* shown()).graph.waves).toMatchObject([
        [
          { key: 'api', title: 'Build api', status: 'succeeded', outcome: 'merged', steps: ['step/ticketBuilt[api]'] },
          { key: 'cli', status: 'failed', outcome: 'failed' }
        ],
        [{ key: 'web', status: 'queued', steps: [] }]
      ])
    })
  )

  it.live('serves each defined Step’s visit as a node with how it ended', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const recorded = (name: string, value: JsonValue) =>
        run(withStore(store => store.recordActivity(lease, { name, attempt: 1, exit: journalSuccess(value) })))

      yield* recorded('change_request/opened', { outcome: 'Kept' })
      yield* recorded('step/climbed', { payload: { cycle: 1 }, outcome: 'Kept', result: null })
      yield* recorded('step/climbed#2', { payload: { cycle: 2 }, outcome: 'Reverted', result: null })
      yield* recorded('step/climbed#3', { payload: { cycle: 3 }, outcome: 'StepFailed', error: { message: 'Held' } })

      const { graph } = yield* run(withOperations(operations => operations.show(admitted.id)))
      const ends = new Map(graph.columns.flat().map(({ name, outcome, status }) => [name, [outcome, status]]))

      expect(ends).toEqual(
        new Map([
          ['change_request/opened', [undefined, 'succeeded']],
          ['step/climbed', ['Kept', 'succeeded']],
          ['step/climbed#2', ['Reverted', 'succeeded']],
          ['step/climbed#3', ['StepFailed', 'failed']]
        ])
      )
    })
  )

  it.live('serves the waves of a filing whose tickets have journal entries of their own, which are no Steps', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const tickets = [
        { key: 'api', title: 'a'.repeat(journalEntryMaxBytes), blockedBy: [] },
        { key: 'web', title: 'Build web', blockedBy: ['api'] }
      ]

      const { kept, parts } = runTicketsPayload('filed', { tickets, revision: 1 })

      const record = (name: string, value: JsonValue) =>
        run(withStore(store => store.recordActivity(lease, { name, attempt: 1, exit: journalSuccess(value) })))

      yield* record('step/chosen', { payload: {}, outcome: 'ImplementNow' })

      for (const { name, text } of parts) yield* record(name, text)

      yield* record('step/filed', { payload: { leftOut: 'Left out', ...kept }, outcome: 'Filed' })

      const shown = yield* run(withOperations(operations => operations.show(admitted.id)))

      expect(parts.length).toBeGreaterThan(1)
      expect(shown.graph.waves).toMatchObject([[{ key: 'api' }], [{ key: 'web', title: 'Build web' }]])
      expect(shown.graph.columns.flat().map(node => node.id)).toEqual(['step/chosen', 'step/filed'])
      expect(shown.activities.map(activity => activity.name)).toEqual(['step/chosen', 'step/filed'])
    })
  )

  it.live('takes a refused Output sent back as the next attempt of its Step, in one node, with no old checkpoint', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      const launched = (lease: ProgramLease, deferredName: string) =>
        run(
          Effect.andThen(
            launchStep(lease, 'plan', deferredName),
            withStore(store =>
              store.recordActivity(lease, { name: deferredName, attempt: 1, exit: journalSuccess(null) })
            )
          )
        )

      const graph = Effect.map(run(withOperations(operations => operations.show(admitted.id))), shown => shown.graph)
      const first = leaseOf(yield* run(claimRun(admitted.id)))

      yield* launched(first, 'agent_work/plan')
      yield* run(withStore(store => store.suspend(first)))

      const drafted = yield* run(claimStepOf(admitted.id))

      yield* run(
        withStore(store =>
          store.recordCheckpoint(stepLease(drafted), {
            ref: `refs/kitman/checkpoints/${admitted.id}/${drafted.attempt.id}`,
            revision: 'rev-before-the-output'
          })
        )
      )

      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { tickets: ['api', 'api'] } })
            .where(eq(stepAttempts.id, drafted.attempt.id))
        )
      )
      yield* run(withStore(store => store.completeAgentStep(stepLease(drafted), { status: 'completed' })))

      const second = leaseOf(yield* run(claimRun(admitted.id)))

      yield* launched(second, 'agent_work#2/plan')
      yield* run(withStore(store => store.suspend(second)))

      const [sentBack] = (yield* graph).columns.flat()

      expect(sentBack).toMatchObject({
        id: 'agent_work/plan',
        name: 'plan',
        status: 'queued',
        attempts: [
          { attempt: 1, status: 'succeeded' },
          { attempt: 2, status: 'queued' }
        ]
      })
      expect(sentBack).not.toHaveProperty('endedAt')

      const redrafted = yield* run(claimStepOf(admitted.id))

      expect(redrafted.attempt).toMatchObject({ stepKey: 'plan', attempt: 2, deferredName: 'agent_work#2/plan' })
      expect(yield* run(withStore(store => store.resumePoint(stepLease(redrafted))))).toBeUndefined()

      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { tickets: ['api'] } })
            .where(eq(stepAttempts.id, redrafted.attempt.id))
        )
      )
      yield* run(withStore(store => store.completeAgentStep(stepLease(redrafted), { status: 'completed' })))

      const nodes = (yield* graph).columns.flat()

      expect(nodes.map(node => [node.name, node.status])).toEqual([['plan', 'succeeded']])
      expect(nodes[0]?.endedAt).toBeDefined()

      const resumed = yield* run(claimRun(admitted.id))

      expect(resumed.journal.deferreds).toEqual({
        'agent_work/plan': journalSuccess({ tickets: ['api', 'api'] }),
        'agent_work#2/plan': journalSuccess({ tickets: ['api'] })
      })
    })
  )

  it.live(
    'shows an agent Step its program failed over an Output as failed, until another round of it is launched',
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        const round = (deferredName: string) =>
          Effect.gen(function* () {
            const lease = leaseOf(yield* run(claimRun(admitted.id)))

            yield* run(launchStep(lease, 'plan', deferredName))
            yield* run(
              withStore(store =>
                store.recordActivity(lease, { name: deferredName, attempt: 1, exit: journalSuccess(null) })
              )
            )
            yield* run(withStore(store => store.suspend(lease)))

            return yield* run(claimStepOf(admitted.id))
          })

        const submitted = (claimed: ClaimedAgentStep) =>
          Effect.andThen(
            run(
              withDb(db =>
                db
                  .update(stepAttempts)
                  .set({ submittedOutputJson: { tickets: ['api', 'api'] } })
                  .where(eq(stepAttempts.id, claimed.attempt.id))
              )
            ),
            run(withStore(store => store.completeAgentStep(stepLease(claimed), { status: 'completed' })))
          )

        const shown = run(withOperations(operations => operations.show(admitted.id)))

        yield* submitted(yield* round('agent_work/plan'))
        yield* submitted(yield* round('agent_work#2/plan'))

        const refusing = leaseOf(yield* run(claimRun(admitted.id)))

        yield* run(
          withStore(store =>
            store.recordActivity(refusing, {
              name: 'output_invalid/agent_work#2/plan',
              attempt: 1,
              exit: journalFailure(JournalOutputInvalid.make({ step: 'plan', message: 'two tickets are one' }))
            })
          )
        )
        yield* run(withStore(store => store.suspend(refusing)))

        const refused = yield* shown

        expect(refused.graph.columns.flat()).toMatchObject([
          {
            id: 'agent_work/plan',
            status: 'failed',
            attempts: [
              { attempt: 1, status: 'succeeded' },
              { attempt: 2, status: 'failed', failureSummary: 'The Output was refused: two tickets are one' }
            ]
          }
        ])
        expect(refused.steps).toMatchObject([{ name: 'plan', status: 'failed' }])
        expect(refused.activities).toEqual([])

        yield* run(withDb(db => db.transaction(tx => offerResume(tx, admitted.id, toDate(wallClockMillis())))))

        const third = yield* round('agent_work#3/plan')

        expect(third.attempt.attempt).toBe(3)
        expect((yield* shown).graph.columns.flat()).toMatchObject([{ id: 'agent_work/plan', status: 'running' }])

        yield* submitted(third)

        expect((yield* shown).graph.columns.flat()).toMatchObject([{ id: 'agent_work/plan', status: 'succeeded' }])
      })
  )

  it.live('starts no round of a Step while the one before has an attempt that submitted no Output', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      yield* run(launchStep(lease, 'plan'))

      expect(yield* failure(launchStep(lease, 'plan', 'agent_work#2/plan'))).toBe('step_refused')
      expect(yield* run(launchStep(lease, 'plan'))).toEqual(yield* run(launchStep(lease, 'plan')))
    })
  )

  describe('a converse Step its Run’s starter attaches to', () => {
    const converseSlug = `${id}-converse`
    const pmAgent = `${id}-pm-agent`
    const someoneElse = 'user-2'

    const outputSchema = {
      type: 'object',
      properties: { goal: { type: 'string' } },
      required: ['goal'],
      additionalProperties: false
    }

    beforeAll(() =>
      runtime.runPromise(
        deployedLoop({
          workspaceId,
          digest: digestSha256(`${id}:converse`, 'hex'),
          loopSlug: converseSlug,
          manifest: { id: converseSlug, capabilities: ['agent_work'], checkout: 'none', agents: { pm: pmAgent } },
          bundle: 'converse',
          agents: { [pmAgent]: { instructions: 'Shape Missions with the person', skills: ['grilling'] } }
        })
      )
    )

    const converse = <A>(use: (operations: RunOperationsValue['converse']) => Effect.Effect<A, Error>) =>
      withOperations(operations => use(operations.converse))

    /** A Run whose program opened the `talk` conversation and suspended, waiting on it. */
    const conversing = Effect.gen(function* () {
      const admitted = yield* run(admit(converseSlug))
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      yield* run(
        withStore(store =>
          store.openConversation(lease, {
            step: 'talk',
            deferredName: 'converse/talk',
            role: 'pm',
            agent: pmAgent,
            prompt: 'Shape the next Mission',
            output: outputSchema
          })
        )
      )
      yield* run(withStore(store => store.suspend(lease)))

      return admitted.id
    })

    const claimTalk = (runId: string, takeOver?: boolean, userId = 'user-1') =>
      converse(operations =>
        operations.claim({ runId, step: 'talk', userId, ...(takeOver === undefined ? undefined : { takeOver }) })
      )

    const deferredsOf = (runId: string) =>
      Effect.map(run(withStore(store => store.journal(runId))), journal => journal.deferreds)

    const lapseConversationLease = (runId: string) =>
      run(
        withDb(db =>
          db
            .update(runConversations)
            .set({ leaseExpiresAt: toDate(wallClockMillis() - 1_000) })
            .where(eq(runConversations.runId, runId))
        )
      )

    it.live(
      'gives the Run’s starter the open Step’s prompt, Agent with its skills and Output schema, and nobody else',
      () =>
        Effect.gen(function* () {
          const runId = yield* conversing

          expect(yield* run(converse(operations => operations.open({ runId, userId: 'user-1' })))).toEqual({
            runId,
            step: 'talk',
            prompt: 'Shape the next Mission',
            agent: expect.objectContaining({ id: pmAgent, role: 'pm', skills: ['grilling'] }),
            output: outputSchema,
            attached: false
          })
          expect(yield* failure(converse(operations => operations.open({ runId, userId: someoneElse })))).toBe(
            'forbidden'
          )

          yield* run(
            withDb(db =>
              db.insert(policyBlocks).values({
                id: createId(),
                workspaceId,
                runId,
                policy: 'webSearch',
                blockedByActorType: 'human',
                blockedByActorId: 'user-1',
                blockedAt: toDate(wallClockMillis())
              })
            )
          )
          expect(yield* run(converse(operations => operations.open({ runId, userId: 'user-1' })))).toMatchObject({
            policies: { webSearch: { level: 'run' } }
          })

          const quiet = yield* run(admit())

          expect(yield* failure(converse(operations => operations.open({ runId: quiet.id, userId: 'user-1' })))).toBe(
            'no_open_conversation'
          )
        })
    )

    it.live('offers no Runner the Step, and refuses a claim by anyone but the Run’s starter', () =>
      Effect.gen(function* () {
        const runId = yield* conversing

        const attempts = yield* run(
          withDb(db => db.select({ id: stepAttempts.id }).from(stepAttempts).where(eq(stepAttempts.runId, runId)))
        )

        expect(attempts).toEqual([])

        for (let tries = 0; tries < 5; tries++) {
          const claimed = yield* run(claimStep())

          if (claimed === undefined) break
          expect(claimed.run.id).not.toBe(runId)
          yield* run(withStore(store => store.releaseAgentStep(stepLease(claimed))))
        }

        expect(yield* failure(claimTalk(runId, undefined, someoneElse))).toBe('forbidden')
      })
    )

    it.live('refuses a second claim while a lease is live, and fences out the old lease once taken over', () =>
      Effect.gen(function* () {
        const runId = yield* conversing
        const first = yield* run(claimTalk(runId))

        expect(first).toEqual({ lease: expect.any(String), epoch: 1, expiresAt: expect.any(Date) })
        expect((yield* run(converse(operations => operations.open({ runId, userId: 'user-1' })))).attached).toBe(true)
        expect(yield* failure(claimTalk(runId))).toBe('conversation_attached')

        const taken = yield* run(claimTalk(runId, true))

        expect(taken.epoch).toBe(2)
        expect(yield* failure(converse(operations => operations.renew(first.lease)))).toBe('conversation_lease_stale')
        expect(
          yield* failure(converse(operations => operations.complete(first.lease, { output: { goal: 'Late' } })))
        ).toBe('conversation_lease_stale')
        expect(yield* run(converse(operations => operations.renew(taken.lease)))).toMatchObject({
          lease: taken.lease,
          epoch: 2
        })
        expect(yield* deferredsOf(runId)).toEqual({})
      })
    )

    it.live('takes a claim once the lease expired, refuses an Output that does not decode, and accepts an end', () =>
      Effect.gen(function* () {
        const runId = yield* conversing
        const expired = yield* run(claimTalk(runId))

        yield* lapseConversationLease(runId)
        expect(yield* failure(converse(operations => operations.renew(expired.lease)))).toBe('conversation_lease_stale')

        const again = yield* run(claimTalk(runId))

        expect(again.epoch).toBe(2)
        expect(yield* failure(converse(operations => operations.complete(again.lease, { output: { goal: 7 } })))).toBe(
          'output_invalid'
        )
        // The lease stays, so the session can submit again.
        expect(yield* run(converse(operations => operations.renew(again.lease)))).toMatchObject({ epoch: 2 })

        expect(yield* run(converse(operations => operations.complete(again.lease, { ended: true })))).toEqual({
          runId,
          step: 'talk',
          ended: true
        })
        expect(yield* deferredsOf(runId)).toEqual({ 'converse/talk': journalSuccess({ ended: true }) })
        expect(yield* failure(converse(operations => operations.open({ runId, userId: 'user-1' })))).toBe(
          'no_open_conversation'
        )
      })
    )

    it.live('settles the Step with the Output the lease holder submits', () =>
      Effect.gen(function* () {
        const runId = yield* conversing
        const claimed = yield* run(claimTalk(runId))

        yield* run(converse(operations => operations.complete(claimed.lease, { output: { goal: 'Ship it' } })))

        expect(yield* deferredsOf(runId)).toEqual({ 'converse/talk': journalSuccess({ output: { goal: 'Ship it' } }) })
        expect(yield* failure(converse(operations => operations.renew(claimed.lease)))).toBe('conversation_lease_stale')
      })
    )

    it.live('lets the Run’s starter end an unclaimed Step as Ended, and nobody else, nor while a lease is live', () =>
      Effect.gen(function* () {
        const runId = yield* conversing
        const end = (userId: string) => converse(operations => operations.end({ runId, step: 'talk', userId }))

        expect(yield* failure(end(someoneElse))).toBe('forbidden')

        yield* run(claimTalk(runId))
        expect(yield* failure(end('user-1'))).toBe('conversation_attached')

        yield* lapseConversationLease(runId)
        expect(yield* run(end('user-1'))).toEqual({ runId, step: 'talk', ended: true })
        expect(yield* deferredsOf(runId)).toEqual({ 'converse/talk': journalSuccess({ ended: true }) })
      })
    )

    it.live('lists an open conversation among what its Run waits on, attached while a lease is live', () =>
      Effect.gen(function* () {
        const runId = yield* conversing

        expect(yield* run(withStore(store => store.waiting(runId)))).toEqual([
          { kind: 'conversation', name: 'talk', attached: false }
        ])

        yield* run(claimTalk(runId))
        expect(yield* run(withStore(store => store.waiting(runId)))).toEqual([
          { kind: 'conversation', name: 'talk', attached: true }
        ])
      })
    )

    it.live('records no run.idle for a Run waiting on an unclaimed conversation with nothing else occupying it', () =>
      Effect.gen(function* () {
        const runId = yield* conversing

        const occupied = yield* run(
          withDb(db => db.transaction(tx => Effect.flatMap(currentDate, now => occupiedIn(tx, runId, now))))
        )

        expect(occupied).toBe(true)
        expect(
          yield* run(
            withDb(db =>
              db
                .select({ data: events.payloadJson })
                .from(events)
                .where(and(eq(events.eventType, 'run.idle'), sql`${events.payloadJson} ->> 'runId' = ${runId}`))
            )
          )
        ).toEqual([])
      })
    )
  })

  describe('resuming a Run that failed over a refused Output', () => {
    const drafted = { tickets: ['api', 'api'] }

    const launched = (runId: string, deferredName: string, claimed?: ProgramLease) =>
      Effect.gen(function* () {
        const lease = claimed ?? leaseOf(yield* run(claimRun(runId)))

        yield* run(launchStep(lease, 'plan', deferredName))
        yield* run(
          withStore(store =>
            store.recordActivity(lease, { name: deferredName, attempt: 1, exit: journalSuccess(null) })
          )
        )
        yield* run(withStore(store => store.suspend(lease)))

        return yield* run(claimStepOf(runId))
      })

    const submitted = (claimed: ClaimedAgentStep, output: JsonObject = drafted, revision?: string) =>
      Effect.andThen(
        run(
          withDb(db =>
            db.update(stepAttempts).set({ submittedOutputJson: output }).where(eq(stepAttempts.id, claimed.attempt.id))
          )
        ),
        run(
          withStore(store =>
            store.completeAgentStep(stepLease(claimed), {
              status: 'completed',
              ...(revision === undefined ? undefined : { revision })
            })
          )
        )
      )

    const refused = (lease: ProgramLease, round: string) =>
      run(
        withStore(store =>
          store.recordActivity(lease, {
            name: `output_invalid/${round}`,
            attempt: 1,
            exit: journalFailure(JournalOutputInvalid.make({ step: 'plan', message: 'two tickets are one' }))
          })
        )
      )

    const failed = (lease: ProgramLease) =>
      run(withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'The plan was refused' })))

    const resumed = (runId: string) => run(withOperations(operations => operations.resume(runId)))

    const nodes = (runId: string) =>
      Effect.map(run(withOperations(operations => operations.show(runId))), shown => shown.graph.columns.flat())

    const activitiesOf = (runId: string) =>
      Effect.map(
        run(
          withDb(db =>
            db
              .select({ name: runJournalActivities.name })
              .from(runJournalActivities)
              .where(eq(runJournalActivities.runId, runId))
          )
        ),
        rows => rows.map(row => row.name).sort()
      )

    it.live('does its last round again, from the Run’s head, with a fresh time budget and no old checkpoint', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        yield* submitted(yield* launched(admitted.id, 'agent_work/plan'))
        const second = yield* launched(admitted.id, 'agent_work#2/plan')

        yield* run(
          withStore(store =>
            store.recordCheckpoint(stepLease(second), {
              ref: `refs/kitman/checkpoints/${admitted.id}/${second.attempt.id}`,
              revision: 'rev-before-the-output'
            })
          )
        )
        yield* run(
          withDb(db =>
            db
              .update(stepAttempts)
              .set({ deadlineAt: toDate(wallClockMillis() - 60_000) })
              .where(eq(stepAttempts.id, second.attempt.id))
          )
        )
        yield* submitted(second, drafted, 'rev-refused')

        const refusing = leaseOf(yield* run(claimRun(admitted.id)))

        yield* refused(refusing, 'agent_work#2/plan')
        yield* failed(refusing)
        yield* resumed(admitted.id)

        expect(yield* nodes(admitted.id)).toMatchObject([
          {
            id: 'agent_work/plan',
            status: 'queued',
            attempts: [
              { attempt: 1, status: 'succeeded' },
              { attempt: 2, status: 'failed' },
              { attempt: 3, status: 'queued' }
            ]
          }
        ])
        expect(yield* activitiesOf(admitted.id)).toEqual(['agent_work#2/plan', 'agent_work/plan'])

        const again = yield* run(claimStepOf(admitted.id))

        expect(again.attempt).toMatchObject({
          attempt: 3,
          deferredName: 'agent_work#2/plan',
          baseRevision: 'rev-refused',
          deadlineAt: null
        })
        expect(again.launch.prompt).toBe(second.launch.prompt)
        expect(yield* run(withStore(store => store.resumePoint(stepLease(again))))).toBeUndefined()

        yield* submitted(again, { tickets: ['api'] })

        const replayed = yield* run(claimRun(admitted.id))

        expect(replayed.journal.deferreds).toEqual({
          'agent_work/plan': journalSuccess(drafted),
          'agent_work#2/plan': journalSuccess({ tickets: ['api'] })
        })
        expect(yield* nodes(admitted.id)).toMatchObject([{ id: 'agent_work/plan', status: 'succeeded' }])
      })
    )

    it.live('refuses the round done again as any other, and takes it up once more', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        yield* submitted(yield* launched(admitted.id, 'agent_work/plan'))
        yield* submitted(yield* launched(admitted.id, 'agent_work#2/plan'))

        for (const attempt of [3, 4]) {
          const refusing = leaseOf(yield* run(claimRun(admitted.id)))

          yield* refused(refusing, 'agent_work#2/plan')
          yield* failed(refusing)

          expect(yield* nodes(admitted.id)).toMatchObject([{ id: 'agent_work/plan', status: 'failed' }])
          yield* resumed(admitted.id)

          const again = yield* run(claimStepOf(admitted.id))

          expect(again.attempt.attempt).toBe(attempt)
          yield* submitted(again)
        }
      })
    )

    it.live('keeps the refusal of a round another one followed', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        yield* submitted(yield* launched(admitted.id, 'agent_work/plan'))
        yield* submitted(yield* launched(admitted.id, 'agent_work#2/plan'))

        const refusing = leaseOf(yield* run(claimRun(admitted.id)))

        yield* refused(refusing, 'agent_work#2/plan')
        yield* submitted(yield* launched(admitted.id, 'agent_work#3/plan', refusing), { tickets: ['api'] })
        yield* failed(leaseOf(yield* run(claimRun(admitted.id))))
        yield* resumed(admitted.id)

        const replayed = yield* run(claimRun(admitted.id))

        expect(Object.keys(replayed.journal.deferreds).sort()).toEqual([
          'agent_work#2/plan',
          'agent_work#3/plan',
          'agent_work/plan'
        ])
        expect(yield* activitiesOf(admitted.id)).toContain('output_invalid/agent_work#2/plan')
        expect(yield* nodes(admitted.id)).toMatchObject([
          { id: 'agent_work/plan', status: 'succeeded', attempts: [{}, {}, {}] }
        ])
      })
    )

    it.live('drops a later round that failed to launch', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        yield* submitted(yield* launched(admitted.id, 'agent_work/plan'))
        yield* submitted(yield* launched(admitted.id, 'agent_work#2/plan'))

        const refusing = leaseOf(yield* run(claimRun(admitted.id)))

        yield* refused(refusing, 'agent_work#2/plan')
        yield* run(
          withStore(store =>
            store.recordActivity(refusing, {
              name: 'agent_work#3/plan',
              attempt: 1,
              exit: journalFailure(JournalStepFailed.make({ step: 'plan', reason: 'No such agent' }))
            })
          )
        )
        yield* failed(refusing)
        yield* resumed(admitted.id)

        expect(yield* activitiesOf(admitted.id)).toEqual(['agent_work#2/plan', 'agent_work/plan'])
        expect(yield* nodes(admitted.id)).toMatchObject([{ id: 'agent_work/plan', status: 'queued' }])
      })
    )
  })

  it.live('shows an agent Step failed when a later round of it failed to launch', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      yield* run(launchStep(lease, 'plan'))
      yield* run(
        withStore(store =>
          store.recordActivity(lease, { name: 'agent_work/plan', attempt: 1, exit: journalSuccess(null) })
        )
      )
      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id))

      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { tickets: ['api', 'api'] } })
            .where(eq(stepAttempts.id, claimed.attempt.id))
        )
      )
      yield* run(withStore(store => store.completeAgentStep(stepLease(claimed), { status: 'completed' })))

      const sendingBack = leaseOf(yield* run(claimRun(admitted.id)))

      yield* run(
        withStore(store =>
          store.recordActivity(sendingBack, {
            name: 'agent_work#2/plan',
            attempt: 1,
            exit: journalFailure(JournalStepFailed.make({ step: 'plan', reason: 'No such agent' }))
          })
        )
      )

      const shown = yield* run(withOperations(operations => operations.show(admitted.id)))

      expect(shown.graph.columns.flat()).toMatchObject([{ id: 'agent_work/plan', status: 'failed' }])
    })
  )

  it.live('starts no round of a Step after one that failed', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      yield* run(launchStep(lease, 'plan'))
      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id))

      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(claimed), { status: 'failed', failureSummary: 'Usage limit reached' })
        )
      )

      const woken = leaseOf(yield* run(claimRun(admitted.id)))

      expect(yield* failure(launchStep(woken, 'plan', 'agent_work#2/plan'))).toBe('step_refused')
    })
  )

  it.live("reads a defined Step's visit as failed when its record keeps the visit's error", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const record = (name: string, entry: Record<string, string | Record<string, string>>) =>
        run(withStore(store => store.recordActivity(lease, { name, attempt: 1, exit: journalSuccess(entry) })))

      yield* record('step/green', { payload: '', outcome: 'succeeded', result: '' })
      yield* record('step/red', { payload: '', outcome: 'failed', error: { message: 'pipeline failed' } })

      const { graph } = yield* run(withOperations(operations => operations.show(admitted.id)))

      expect(
        graph.columns
          .flat()
          .filter(node => node.name.startsWith('step/'))
          .map(node => [node.name, node.status])
      ).toEqual([
        ['step/green', 'succeeded'],
        ['step/red', 'failed']
      ])
    })
  )

  /** Runs `use` while the Loop's manifest in this Run's Kit version holds `outline`. */
  const withOutline = <A, E>(runId: string, outline: JsonValue, use: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const [pinned] = yield* run(
        withDb(db =>
          db
            .select({ id: kitVersions.id, declarations: kitVersions.declarationsJson })
            .from(runs)
            .innerJoin(kitVersions, eq(kitVersions.id, runs.kitVersionId))
            .where(eq(runs.id, runId))
        )
      )

      if (pinned === undefined) return yield* new TestFailure({ message: 'no Kit version' })

      return yield* run(
        withDb(db =>
          db
            .update(kitVersions)
            .set({
              declarationsJson: sql`jsonb_set(${kitVersions.declarationsJson}, '{loops}', (select jsonb_agg(case when loop ->> 'id' = ${loopSlug} then loop || jsonb_build_object('outline', ${encodeJsonStringSync(outline)}::jsonb) else loop end) from jsonb_array_elements(${kitVersions.declarationsJson} -> 'loops') as loop))`
            })
            .where(eq(kitVersions.id, pinned.id))
        )
      ).pipe(
        Effect.andThen(use),
        Effect.ensuring(
          run(
            withDb(db =>
              db.update(kitVersions).set({ declarationsJson: pinned.declarations }).where(eq(kitVersions.id, pinned.id))
            )
          ).pipe(Effect.orDie)
        )
      )
    })

  it.live("serves the Run graph's outline from its Kit version's manifest, as the Loop's page serves it", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      const outline = [
        { kind: 'step', step: 'agentWork', names: ['review'], agent: 'implementer', at: 'src/hello.ts:3' },
        { kind: 'step', step: 'ask', names: ['approve'], at: 'src/hello.ts:4' }
      ]

      const { graph, detail } = yield* withOutline(
        admitted.id,
        outline,
        Effect.gen(function* () {
          const lease = leaseOf(yield* run(claimRun(admitted.id)))

          yield* run(launchStep(lease, 'review'))
          yield* run(
            withStore(store =>
              store.recordActivity(lease, { name: 'agent_work/review', attempt: 1, exit: journalSuccess(null) })
            )
          )

          return {
            graph: (yield* run(withOperations(operations => operations.show(admitted.id)))).graph,
            detail: yield* run(withDb(db => programLoopDetail(db, { workspaceId, teamId, loop: loopSlug })))
          }
        })
      )

      expect(graph.outline?.map(node => [node.label, node.state, node.steps])).toEqual([
        ['agentWork review as implementer', 'running', ['agent_work/review']],
        ['ask approve', 'upcoming', undefined]
      ])
      expect(detail?.outline).toEqual(outline)
    })
  )

  it.live("gives a Loop's Steps as its phases, or as its outline's top-level Steps by name when it has none", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      const stepsWith = (outline: JsonValue) =>
        withOutline(
          admitted.id,
          outline,
          Effect.map(run(withDb(db => programLoopDetail(db, { workspaceId, teamId, loop: loopSlug }))), detail => ({
            steps: detail?.steps,
            stepsSource: detail?.stepsSource
          }))
        )

      const verify = { kind: 'step', step: 'verify', names: ['verify'], at: 'src/hello.ts:5' }

      const reviewed = {
        kind: 'step',
        step: 'reviewed',
        names: [],
        defined: true,
        outline: [verify],
        at: 'src/hello.ts:4'
      }

      expect(
        yield* stepsWith([
          { kind: 'step', step: 'agentWork', names: ['write'], agent: 'implementer', at: 'src/hello.ts:3' },
          { kind: 'repeat', label: 'for', nodes: [reviewed], at: 'src/hello.ts:4' },
          { kind: 'step', step: 'ask', names: ['approve'], at: 'src/hello.ts:6' }
        ])
      ).toEqual({
        stepsSource: 'outline',
        steps: [{ title: 'implementer' }, { title: 'reviewed' }, { title: 'Question' }]
      })
      expect(
        yield* stepsWith([
          { kind: 'phase', title: 'Check', nodes: [reviewed], at: 'src/hello.ts:4' },
          { kind: 'step', step: 'ask', names: ['approve'], at: 'src/hello.ts:6' }
        ])
      ).toEqual({ stepsSource: 'phases', steps: [{ title: 'Check' }] })
    })
  )

  it.live("reads a completed Run's end in its outline by the status the Run returned, not an earlier return", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      const { graph } = yield* withOutline(
        admitted.id,
        [
          { kind: 'step', step: 'command', names: ['check'], at: 'src/hello.ts:3' },
          {
            kind: 'branch',
            paths: [{ label: 'check.ok', nodes: [{ kind: 'end', statuses: ['done'], at: 'src/hello.ts:5' }] }],
            at: 'src/hello.ts:4'
          },
          { kind: 'end', statuses: ['gave_up'], at: 'src/hello.ts:7' }
        ],
        Effect.gen(function* () {
          const lease = leaseOf(yield* run(claimRun(admitted.id)))

          yield* run(
            withStore(store =>
              store.recordActivity(lease, { name: 'command/check', attempt: 1, exit: journalSuccess(null) })
            )
          )
          yield* run(withStore(store => store.finish(lease, { status: 'completed', output: { status: 'gave_up' } })))

          return yield* run(withOperations(operations => operations.show(admitted.id)))
        })
      )

      expect(graph.outline?.map(node => [node.label, node.state])).toEqual([
        ['command check', 'succeeded'],
        ['branch', 'not_taken'],
        ['end gave_up', 'succeeded']
      ])
      expect(graph.outline?.[1]?.paths).toMatchObject([
        { label: 'check.ok', taken: false, nodes: [{ label: 'end done', state: 'not_taken' }] }
      ])
    })
  )

  it.live('reads a `first` in its outline by the entry its record says won', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      const { graph } = yield* withOutline(
        admitted.id,
        [
          {
            kind: 'first',
            names: ['either'],
            paths: [
              { label: 'evt', nodes: [{ kind: 'step', step: 'waitFor', names: ['evt'], at: 'src/hello.ts:4' }] },
              {
                label: 'built',
                nodes: [
                  { kind: 'step', step: 'command', names: ['build'], at: 'src/hello.ts:5' },
                  { kind: 'step', step: 'waitFor', names: ['pipeline'], at: 'src/hello.ts:6' }
                ]
              }
            ],
            at: 'src/hello.ts:3'
          }
        ],
        Effect.gen(function* () {
          const lease = leaseOf(yield* run(claimRun(admitted.id)))

          const launched = (name: string) =>
            run(withStore(store => store.recordActivity(lease, { name, attempt: 1, exit: journalSuccess(null) })))

          yield* launched('wait_for/evt')
          yield* launched('command/build')
          yield* launched('wait_for/pipeline')
          yield* run(
            withStore(store => store.deferredDone(lease, { name: 'wait_for/evt', exit: journalSuccess(null) }))
          )
          yield* run(
            withStore(store =>
              store.deferredDone(lease, {
                name: 'first/either',
                exit: journalSuccess({
                  winner: 'evt',
                  stopped: [
                    {
                      entry: 'built',
                      names: ['build', 'pipeline'],
                      visits: [],
                      launches: [{ step: 'pipeline', deferredName: 'wait_for/pipeline' }]
                    }
                  ],
                  kept: []
                })
              })
            )
          )
          yield* launched('stop/either')

          return yield* run(withOperations(operations => operations.show(admitted.id)))
        })
      )

      expect(graph.outline).toMatchObject([
        {
          label: 'first either',
          state: 'succeeded',
          paths: [
            { label: 'evt', taken: true, nodes: [{ state: 'succeeded' }] },
            { label: 'built', taken: false, nodes: [{ state: 'succeeded' }, { state: 'not_taken' }] }
          ]
        }
      ])
      expect(graph.outline).toHaveLength(1)
    })
  )

  it.live(
    'serves needs edges between Child Runs whose Tasks block each other, and none for a Child Run with no Task',
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskOf = (ticket: string) => `${id}-fan-out-${ticket}`

        for (const ticket of ['a', 'b', 'c', 'loose'])
          yield* run(
            withStore(store =>
              store.admitChild(lease, {
                step: `build:${ticket}`,
                loop: loopSlug,
                input: { name: ticket },
                deferredName: `call/build:${ticket}`
              })
            )
          ).pipe(
            Effect.andThen(
              run(
                withStore(store =>
                  store.recordActivity(lease, { name: `call/build:${ticket}`, attempt: 1, exit: journalSuccess(null) })
                )
              )
            )
          )

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              const tickets = [
                ['a', 8801, 'Retry budget'],
                ['b', 8802, 'Give-up log'],
                ['c', 8803, 'Show give-ups'],
                ['outside', 8804, 'Not in this Run']
              ] as const

              for (const [ticket, number, title] of tickets)
                yield* seedTask(db, {
                  id: taskOf(ticket),
                  workspaceId,
                  teamId: `${id}-team`,
                  key: 'GRT',
                  number,
                  title
                })

              for (const ticket of ['a', 'b', 'c'])
                yield* db
                  .update(runs)
                  .set({ taskId: taskOf(ticket) })
                  .where(and(eq(runs.parentRunId, admitted.id), eq(runs.parentDeferredName, `call/build:${ticket}`)))

              yield* db.insert(taskRelations).values(
                (
                  [
                    ['a', 'c', 'blocks'],
                    ['b', 'c', 'blocks'],
                    ['outside', 'c', 'blocks'],
                    ['a', 'b', 'related']
                  ] as const
                ).map(([blocker, blocked, kind]) => ({
                  id: `${id}-fan-out-${blocker}-${blocked}`,
                  workspaceId,
                  kind,
                  taskId: taskOf(blocker),
                  relatedTaskId: taskOf(blocked),
                  createdByActorType: 'human' as const,
                  createdByActorId: 'user-1',
                  createdAt: toDate(wallClockMillis())
                }))
              )
            })
          )
        )

        const { graph } = yield* run(withOperations(operations => operations.show(admitted.id)))

        expect(graph.needs).toEqual([
          { from: 'call/build:c', to: 'call/build:a' },
          { from: 'call/build:c', to: 'call/build:b' }
        ])
        expect(graph.columns.flat().find(node => node.id === 'call/build:a')?.child?.task).toEqual({
          id: taskOf('a'),
          key: 'GRT-8801',
          title: 'Retry budget'
        })
        expect(graph.columns.flat().find(node => node.id === 'call/build:loose')?.child).not.toHaveProperty('task')
      })
  )

  it.live("serves the header: the Loop title, who started it, its branch and that branch's newest ChangeRequest", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const unbranched = yield* run(admit())
      const taskId = `${id}-header-task`

      const changeRequest = (suffix: string, sourceBranch: string, createdAt: Date) => ({
        id: `${id}-header-cr-${suffix}`,
        workspaceId,
        teamId,
        taskId,
        repoBindingId: `${id}-repo`,
        provider: 'gitlab' as const,
        host: 'gitlab.com',
        owner: repositoryOwner,
        repositoryName: 'platform',
        providerRepositoryId: '42',
        url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/${suffix}`,
        externalId: suffix,
        title: `Change ${suffix}`,
        sourceBranch,
        targetBranch: 'master',
        status: 'open' as const,
        lastObservedAt: createdAt,
        createdByActorType: 'human' as const,
        createdByActorId: 'user-1',
        createdAt,
        updatedAt: createdAt
      })

      const branch = yield* run(
        withDb(db =>
          Effect.gen(function* () {
            const [row] = yield* db.select({ branch: runs.branch }).from(runs).where(eq(runs.id, admitted.id))

            yield* seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 8791 })
            yield* db
              .insert(changeRequests)
              .values([
                changeRequest('1', row?.branch ?? '', toDate(Date.parse('2026-10-01T10:00:00.000Z'))),
                changeRequest('2', row?.branch ?? '', toDate(Date.parse('2026-10-02T10:00:00.000Z'))),
                changeRequest('3', 'someone-else', toDate(Date.parse('2026-10-03T10:00:00.000Z')))
              ])
            yield* db.update(runs).set({ branch: null }).where(eq(runs.id, unbranched.id))

            return row?.branch
          })
        )
      )

      const header = (runId: string) =>
        withOperations(operations => operations.show(runId)).pipe(Effect.map(shown => shown.header))

      expect(yield* run(header(admitted.id))).toEqual({
        loopTitle: loopSlug,
        branch,
        baseBranch: { branch: 'master', layer: 'default' },
        changeRequest: {
          id: `${id}-header-cr-2`,
          title: 'Change 2',
          url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/2`
        },
        startedBy: { kind: 'person', name: 'User' }
      })
      expect(yield* run(header(unbranched.id))).toEqual({
        loopTitle: loopSlug,
        baseBranch: { branch: 'master', layer: 'default' },
        startedBy: { kind: 'person', name: 'User' }
      })
    })
  )

  it.live('sends a steer once per idempotency key, fails waiting steers on stop, and refuses a stopped Run', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const first = yield* run(steer(admitted.id, 'Prefer small commits', 'steer-1'))

      expect(yield* run(steer(admitted.id, 'Prefer small commits', 'steer-1'))).toEqual(first)

      yield* run(withStore(store => store.stop(admitted.id)))

      expect(yield* run(steersOf(admitted.id))).toEqual([
        { text: 'Prefer small commits', delivery: 'failed', step: undefined }
      ])
      expect(yield* failure(steer(admitted.id, 'Too late'))).toBe('run_not_running')
    })
  )
})
