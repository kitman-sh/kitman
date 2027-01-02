import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, decodeJournalExit, questionChoices } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  changeRequestReviews,
  changeRequests,
  members,
  notifications,
  organizations,
  pmRuns,
  questions,
  repoBindings,
  runVerifications,
  runnerReplicas,
  runners,
  runs,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import type { Notifications } from '@kitman/tasks/application'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { questionFromRow } from './run.service'
import { ProgramRunStore, ProgramRunStoreLive, type ClaimedOrchestration, type ProgramLease } from './program-run.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `approval-questions-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const ownerId = `${id}-owner`

const strangerId = `${id}-stranger`

const outsiderId = `${id}-outsider`

const runnerId = `${id}-runner`

const buildSlug = `${id}-build`

const head = 'a'.repeat(40)

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const hostId = `${id}-host`

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db
    .insert(teams)
    .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })

  for (const [userId, role] of [
    [ownerId, 'owner'],
    [strangerId, 'member'],
    [outsiderId, 'admin']
  ] as const) {
    yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.com` })
    yield* db
      .insert(members)
      .values({ id: `${userId}-member`, organizationId: workspaceId, userId, role, createdAt: now })
  }

  yield* db.insert(repoBindings).values({
    id: `${id}-repo`,
    workspaceId,
    teamId,
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: `acme-${id}`,
    name: 'platform',
    defaultTargetBranch: 'master',
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now })
  yield* db.insert(agents).values({
    id: `${runnerId}-agent`,
    name: 'runner',
    hostId,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId, runnerId }),
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: runnerId,
    workspaceId,
    agentIdentityId: `${runnerId}-agent`,
    scopeKind: 'workspace',
    teamAccessMode: 'all',
    name: runnerId,
    status: 'active',
    capabilitiesJson: {
      harnesses: [],
      configWriters: [],
      sandboxBackends: [],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: [],
      resourceLimits: {}
    },
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runnerReplicas).values({
    id: `${runnerId}-replica`,
    workspaceId,
    runnerId,
    name: runnerId,
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: {},
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(`${id}:build`, 'hex'),
    loopSlug: buildSlug,
    manifest: { id: buildSlug, capabilities: [], checkout: 'none', input: { type: 'object' }, when: [] },
    bundle: 'b'
  })
})

contract('An approval a PM-started Run waits on is a human-only Question', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))
  const store = ProgramRunStoreLive.pipe(Layer.provide(database))
  const runtime = ManagedRuntime.make(Layer.mergeAll(database, store))

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | ProgramRunStore | Notifications>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const withDb = <A, E>(use: (db: KitmanDb['Service']) => Effect.Effect<A, E, Notifications>) =>
    run(Effect.flatMap(KitmanDb, use))

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  const leaseOf = (claimed: ClaimedOrchestration): ProgramLease => ({
    workUnitId: claimed.id,
    leaseOwnerId: claimed.lease.leaseOwnerId,
    runnerReplicaId: claimed.lease.runnerReplicaId,
    leaseId: claimed.lease.leaseId,
    attempt: claimed.lease.attempt,
    fencingToken: claimed.lease.fencingToken,
    capacitySlot: claimed.lease.capacitySlot
  })

  const claimOn = (runId: string) =>
    run(
      Effect.gen(function* () {
        const programs = yield* ProgramRunStore

        for (let tries = 0; tries < 20; tries++) {
          const claimed = yield* programs.claimOrchestration({
            workspaceId,
            teamIds: [teamId],
            runnerId,
            runnerReplicaId: `${runnerId}-replica`,
            capacitySlot: 'slot-1',
            idempotencyKey: createId(),
            leaseDurationSeconds: 60
          })

          if (claimed === undefined) return undefined

          if (claimed.runId === runId) return claimed
          yield* programs.suspend(leaseOf(claimed))
        }

        return undefined
      })
    )

  const admit = () =>
    run(
      Effect.flatMap(ProgramRunStore, programs =>
        programs.admit({
          workspaceId,
          teamId,
          loop: buildSlug,
          input: {},
          actor: { actorType: 'human', actorId: ownerId },
          requestedByUserId: ownerId
        })
      )
    )

  type VerifiedCheck = { readonly name: string; readonly status: string; readonly preExisting: boolean }

  /**
   * A Build waiting for a person to approve the head of a ChangeRequest it opened, or `openedBy` opened; the PM started
   * it when `byPm`.
   */
  const buildAwaitingApproval = (byPm: boolean, openedBy?: string, verified: readonly VerifiedCheck[] = []) =>
    Effect.gen(function* () {
      const build = yield* admit()

      if (byPm) {
        const pm = yield* admit()

        yield* withDb(db =>
          Effect.andThen(
            db.insert(pmRuns).values({ runId: pm.id, workspaceId, startedBy: ownerId, idempotencyKey: createId() }),
            db.update(runs).set({ startedByRunId: pm.id }).where(eq(runs.id, build.id))
          )
        )
      }

      const changeRequestId = createId()
      const now = toDate(wallClockMillis())

      yield* withDb(db =>
        db.insert(changeRequests).values({
          id: changeRequestId,
          workspaceId,
          teamId,
          repoBindingId: `${id}-repo`,
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: `acme-${id}`,
          repositoryName: 'platform',
          providerRepositoryId: 'platform',
          url: `https://gitlab.com/acme/platform/-/merge_requests/${changeRequestId}`,
          externalId: changeRequestId,
          title: 'Fix login',
          sourceBranch: 'fix',
          targetBranch: 'master',
          status: 'open',
          providerMetadataJson: {
            headCommitSha: head,
            ...(verified.length === 0 ? undefined : { checkState: 'success', checkHeadCommitSha: head })
          },
          lastObservedAt: now,
          createdByActorType: openedBy === undefined ? 'agent' : 'human',
          createdByActorId: openedBy ?? `run:${build.id}`,
          createdAt: now,
          updatedAt: now
        })
      )

      if (verified.length > 0)
        yield* withDb(db =>
          db.insert(runVerifications).values(
            [head, 'c'.repeat(40)].map(revision => ({
              id: createId(),
              workspaceId,
              teamId,
              runId: build.id,
              repoBindingId: `${id}-repo`,
              step: `verify-${revision}`,
              deferredName: `verify/${revision}`,
              revision,
              checksJson: [],
              status: 'completed' as const,
              resultJson: {
                revision,
                passed: false,
                checks: revision === head ? [...verified] : [{ name: 'of another head', status: 'failed' }]
              },
              completedAt: now
            }))
          )
        )

      const claimed = yield* claimOn(build.id)

      if (claimed === undefined) return yield* Effect.die('the Build was not offered')
      const startedAt = toDate(wallClockMillis())

      yield* run(
        Effect.flatMap(ProgramRunStore, programs =>
          programs.awaitEvent(leaseOf(claimed), {
            step: 'approved',
            deferredName: 'wait_for/approved',
            event: 'change_request.approval',
            filter: { changeRequestId, head, approved: true },
            startedAt,
            timeoutAt: toDate(startedAt.getTime() + 60_000)
          })
        )
      )

      return { buildId: build.id, changeRequestId }
    })

  const askedOf = (runId: string) => withDb(db => db.select().from(questions).where(eq(questions.runId, runId)))

  const noticesOf = (runId: string) =>
    withDb(db =>
      db
        .select({ kind: notifications.kind, recipient: notifications.recipientUserId })
        .from(notifications)
        .where(and(eq(notifications.subjectKind, 'run'), eq(notifications.subjectId, runId)))
    )

  const answer = (questionId: string, by: string, value: string) =>
    run(
      Effect.flatMap(ProgramRunStore, programs =>
        programs.answerQuestion({ questionId, value, answeredByUserId: by, idempotencyKey: createId() })
      )
    )

  /** Why answering `approve` is refused. */
  const refusal = (questionId: string, by: string, byAgent?: true, value = 'approve') =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.flip(
          Effect.flatMap(ProgramRunStore, programs =>
            programs.answerQuestion({
              questionId,
              value,
              answeredByUserId: by,
              ...(byAgent === undefined ? undefined : { byAgent }),
              idempotencyKey: createId()
            })
          )
        )
      )
    )

  it.live(
    'asks an eligible approver with a human-only Question, sends no review_ready, and approves as the person who answers',
    () =>
      Effect.gen(function* () {
        const { buildId, changeRequestId } = yield* buildAwaitingApproval(true)
        const asked = yield* askedOf(buildId)

        expect(asked).toEqual([
          expect.objectContaining({
            prompt: `Approve Fix login at ${head.slice(0, 8)}?`,
            contract: 'decision',
            options: null,
            humanOnly: true,
            status: 'open',
            approvesChangeRequestId: changeRequestId,
            approvesHeadCommitSha: head,
            responderPolicyJson: { eligibleMemberIds: [ownerId], allowWorkspaceAdmins: true }
          })
        ])
        expect(yield* noticesOf(buildId)).toEqual([{ kind: 'question_waiting', recipient: ownerId }])

        const [question] = asked

        if (question === undefined) return yield* Effect.die('no Question')
        const answered = yield* answer(question.id, ownerId, 'approve')

        expect(answered).toMatchObject({ status: 'answered', changeRequestId, answer: { value: 'approve' } })
        expect(
          yield* withDb(db =>
            db
              .select({
                outcome: changeRequestReviews.outcome,
                reviewerActorType: changeRequestReviews.reviewerActorType,
                reviewerActorId: changeRequestReviews.reviewerActorId,
                headCommitSha: changeRequestReviews.headCommitSha
              })
              .from(changeRequestReviews)
              .where(eq(changeRequestReviews.changeRequestId, changeRequestId))
          )
        ).toEqual([{ outcome: 'approved', reviewerActorType: 'human', reviewerActorId: ownerId, headCommitSha: head }])

        // The approval's Event settles the wait, as approving on the ChangeRequest's page does.
        const journal = yield* run(Effect.flatMap(ProgramRunStore, programs => programs.journal(buildId)))
        expect(yield* Effect.orDie(decodeJournalExit(journal.deferreds['wait_for/approved']))).toEqual(
          Exit.succeed({
            type: 'change_request.approval',
            payload: expect.objectContaining({ changeRequestId, head, approved: true, source: 'kitman' })
          })
        )
      })
  )

  it.live(
    'reads as a human-only decision: its diff, the checks at its head, and actions naming the ChangeRequest',
    () =>
      Effect.gen(function* () {
        const { buildId, changeRequestId } = yield* buildAwaitingApproval(true, undefined, [
          { name: 'lint', status: 'passed', preExisting: false },
          { name: 'flaky', status: 'failed', preExisting: true },
          { name: 'test', status: 'failed', preExisting: false }
        ])

        const [row] = yield* askedOf(buildId)

        if (row === undefined) return yield* Effect.die('no Question')
        const read = questionFromRow(row)

        expect(read).toMatchObject({
          humanOnly: true,
          changeRequestId,
          decision: {
            kind: 'person_approval',
            unanswered: { waits: true },
            recommendation: { option: 'request_changes', why: 'These checks fail at this head: test.' },
            blocks: [
              { kind: 'diff', changeRequestId },
              {
                kind: 'table',
                columns: ['Check', 'Result', 'Reported by'],
                rows: [
                  ['test', 'Failed', 'Kitman'],
                  ['lint', 'Passed', 'Kitman'],
                  ['flaky', 'Failed, and before this change too', 'Kitman'],
                  ['Pipeline', 'Passed', 'GitLab']
                ]
              }
            ]
          }
        })
        expect(read.decision?.options?.map(option => [option.id, option.action])).toEqual([
          ['approve', `Approve !${changeRequestId}`],
          ['request_changes', 'Request changes']
        ])
        expect(questionChoices(read)).toMatchObject({
          takesOther: true,
          options: [
            { answer: 'approve', label: 'Approve' },
            { answer: 'request_changes', label: 'Request changes' }
          ],
          recommended: { answer: 'request_changes' }
        })
        expect(read.options).toBeUndefined()
        expect(read.decision).not.toHaveProperty('auto')
      })
  )

  it.live('records the words of a request for changes as the review of the head, and refuses blank words', () =>
    Effect.gen(function* () {
      const { buildId, changeRequestId } = yield* buildAwaitingApproval(true)
      const [question] = yield* askedOf(buildId)

      if (question === undefined) return yield* Effect.die('no Question')

      for (const refused of ['Approve', 'Rename the flag', '{"option":"request_changes","summary":"  "}'])
        expect(yield* refusal(question.id, ownerId, undefined, refused)).toMatchObject({ code: 'answer_not_accepted' })

      yield* answer(question.id, ownerId, '{"option":"request_changes","summary":"Rename the flag to fit the docs."}')

      expect(
        yield* withDb(db =>
          db
            .select({
              outcome: changeRequestReviews.outcome,
              summary: changeRequestReviews.summary,
              headCommitSha: changeRequestReviews.headCommitSha
            })
            .from(changeRequestReviews)
            .where(eq(changeRequestReviews.changeRequestId, changeRequestId))
        )
      ).toEqual([{ outcome: 'changes_requested', summary: 'Rename the flag to fit the docs.', headCommitSha: head }])
      expect((yield* askedOf(buildId))[0]?.status).toBe('answered')
    })
  )

  /** Sets the head Kitman last saw of the ChangeRequest. */
  const moveHead = (changeRequestId: string, to: string) =>
    withDb(db =>
      db
        .update(changeRequests)
        .set({ providerMetadataJson: { headCommitSha: to } })
        .where(eq(changeRequests.id, changeRequestId))
    )

  const reviewsOf = (changeRequestId: string) =>
    withDb(db =>
      db
        .select({ id: changeRequestReviews.id })
        .from(changeRequestReviews)
        .where(eq(changeRequestReviews.changeRequestId, changeRequestId))
    )

  it.live('refuses an agent, and a person the approval path does not allow, and records no review', () =>
    Effect.gen(function* () {
      const { buildId, changeRequestId } = yield* buildAwaitingApproval(true)
      const [question] = yield* askedOf(buildId)

      if (question === undefined) return yield* Effect.die('no Question')

      expect(yield* refusal(question.id, ownerId, true)).toMatchObject({ code: 'HumanOnly' })
      expect(yield* refusal(question.id, strangerId)).toMatchObject({ code: 'question_responder_refused' })

      // A Workspace admin answers it, but cannot see the Run while its Team is private to them.
      yield* withDb(db => db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, teamId)))
      const hidden = yield* refusal(question.id, outsiderId)
      yield* withDb(db => db.update(teams).set({ visibility: 'workspace' }).where(eq(teams.id, teamId)))

      expect(hidden).toMatchObject({
        code: 'approval_refused',
        message: expect.stringContaining('its Team is private')
      })

      // A head pushed after the Question opened is not the head it asks about.
      yield* moveHead(changeRequestId, 'b'.repeat(40))
      expect(yield* refusal(question.id, ownerId)).toMatchObject({
        code: 'approval_refused',
        message: expect.stringContaining('moved past aaaaaaaa')
      })
      yield* moveHead(changeRequestId, head)

      expect((yield* askedOf(buildId))[0]?.status).toBe('open')
      expect(yield* reviewsOf(changeRequestId)).toEqual([])
    })
  )

  it.live('refuses the person who opened the ChangeRequest, as approving it on its page does', () =>
    Effect.gen(function* () {
      const { buildId, changeRequestId } = yield* buildAwaitingApproval(true, ownerId)
      const [question] = yield* askedOf(buildId)

      if (question === undefined) return yield* Effect.die('no Question')

      expect(question.responderPolicyJson.eligibleMemberIds).not.toContain(ownerId)
      // A Workspace owner may answer any approval Question, but not approve their own ChangeRequest.
      expect(yield* refusal(question.id, ownerId)).toMatchObject({
        code: 'approval_refused',
        message: 'You cannot approve a ChangeRequest you opened'
      })
      expect(yield* reviewsOf(changeRequestId)).toEqual([])
    })
  )

  it.live('keeps review_ready, and asks no Question, for a Build no PM started', () =>
    Effect.gen(function* () {
      const { buildId } = yield* buildAwaitingApproval(false)

      expect(yield* askedOf(buildId)).toEqual([])
      expect(yield* noticesOf(buildId)).toEqual([{ kind: 'review_ready', recipient: ownerId }])
    })
  )
})
