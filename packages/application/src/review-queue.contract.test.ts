import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, forgeReviewActionKinds, type Memory } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  changeRequestReviews,
  changeRequests,
  changeRequestTasks,
  members,
  organizations,
  questions,
  repoBindings,
  runArtifacts,
  runEventWaits,
  stepAttempts,
  teamMembers,
  tasks,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seededStateId, seedTask, seedTeam } from '@kitman/db/test-tasks'
import { and, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { RunOperations, RunOperationsLive } from './run-operations'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `review-queue-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const otherTeamId = `${id}-other-team`

const privateTeamId = `${id}-private-team`

const loop = { slug: `${id}-build`, digest: digestSha256(`${id}:build`, 'hex') }

/** Ada is in Engineering and started every Run; Bob is in Operations; no one is in the private Security Team. */
const ada = `${id}-ada`

const bob = `${id}-bob`

const changeRequestId = `${id}-cr`

const finishedChangeRequestId = `${id}-finished-cr`

const ids = {
  question: `${id}-question`,
  plan: `${id}-plan-question`,
  theirs: `${id}-theirs`,
  forBob: `${id}-for-bob`,
  secret: `${id}-secret`
}

const secretTaskId = `${id}-secret-task`

let approvalRunId = ''

let finishedRunId = ''

let theirRunId = ''

const ask = (questionId: string, runId: string, team: string, at: Date, eligible: readonly string[] = [ada]) =>
  Effect.flatMap(KitmanDb, db =>
    db.insert(questions).values({
      id: questionId,
      workspaceId,
      teamId: team,
      runId,
      stepKey: 'next:1',
      waitId: `${runId}:${questionId}`,
      prompt: `Asked by ${questionId}?`,
      deferredName: `ask/${questionId}`,
      responderPolicyJson: { eligibleMemberIds: [...eligible], allowWorkspaceAdmins: true },
      createdAt: at,
      updatedAt: at
    })
  )

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const store = yield* ProgramRunStore
  const now = wallClockMillis()
  const minutesAgo = (minutes: number) => toDate(now - minutes * 60_000)

  yield* db
    .insert(organizations)
    .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: toDate(now) })
  yield* seedTeam(db, { workspaceId, teamId, key: 'ENG', name: 'Engineering' })
  yield* seedTeam(db, { workspaceId, teamId: otherTeamId, key: 'OPS', name: 'Operations' })
  yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'SEC', name: 'Security' })
  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))

  for (const [userId, memberOf, name] of [
    [ada, teamId, 'Ada Lovelace'],
    [bob, otherTeamId, 'Bob Smith']
  ] as const) {
    yield* db.insert(users).values({ id: userId, name, email: `${userId}@example.com` })
    yield* db
      .insert(members)
      .values({ id: `${userId}-workspace`, organizationId: workspaceId, userId, createdAt: toDate(now) })
    yield* db.insert(teamMembers).values({ id: `${userId}-member`, teamId: memberOf, userId, createdAt: toDate(now) })
  }

  yield* deployedLoop({
    workspaceId,
    digest: loop.digest,
    loopSlug: loop.slug,
    manifest: { id: loop.slug, title: 'Build', capabilities: ['agent_work'], checkout: 'read' },
    bundle: loop.slug
  })

  const taskId = `${id}-task`

  yield* seedTask(db, { id: taskId, workspaceId, teamId, key: 'ENG', number: 1, title: 'Add the queue' })
  yield* seedTask(db, { id: secretTaskId, workspaceId, teamId, key: 'ENG', number: 2, title: 'Secret' })

  const start = (team: string, task?: string) =>
    store.admit({
      workspaceId,
      teamId: team,
      loop: loop.slug,
      input: {},
      actor: { actorType: 'human', actorId: ada },
      requestedByUserId: ada,
      ...(task === undefined ? undefined : { taskId: task })
    })

  const asking = yield* start(teamId, taskId)
  const planning = yield* start(teamId)
  const approving = yield* start(teamId, taskId)
  const theirs = yield* start(otherTeamId)
  const finished = yield* start(teamId)
  const moved = yield* start(teamId, secretTaskId)
  const secret = yield* start(privateTeamId)

  // The Task moves into the private Team after its Run in Engineering began.
  yield* db
    .update(tasks)
    .set({ teamId: privateTeamId, stateId: seededStateId(privateTeamId, 'Backlog') })
    .where(eq(tasks.id, secretTaskId))

  approvalRunId = approving.id
  finishedRunId = finished.id
  theirRunId = theirs.id

  yield* ask(ids.question, asking.id, teamId, minutesAgo(10))
  yield* ask(ids.plan, planning.id, teamId, minutesAgo(30))
  yield* ask(ids.theirs, theirs.id, otherTeamId, minutesAgo(40), [bob])
  yield* ask(ids.forBob, moved.id, teamId, minutesAgo(5), [bob])
  yield* ask(ids.secret, secret.id, privateTeamId, minutesAgo(50))
  yield* db.insert(runArtifacts).values({
    id: `${id}-spec`,
    workspaceId,
    teamId,
    runId: planning.id,
    rootRunId: planning.id,
    step: 'spec',
    kind: 'plan_spec',
    title: 'The queue',
    text: 'One page.'
  })

  const repoBindingId = `${id}-repo`

  yield* db.insert(repoBindings).values({
    id: repoBindingId,
    workspaceId,
    teamId,
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: `acme-${id}`,
    name: 'platform',
    defaultTargetBranch: 'main',
    createdAt: toDate(now),
    updatedAt: toDate(now)
  })

  const openChangeRequest = (changeRequest: { readonly id: string; readonly number: string; readonly runId: string }) =>
    db.insert(changeRequests).values({
      id: changeRequest.id,
      workspaceId,
      teamId,
      repoBindingId,
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: `acme-${id}`,
      repositoryName: 'platform',
      providerRepositoryId: '42',
      url: `https://gitlab.com/acme/platform/-/merge_requests/${changeRequest.number}`,
      externalId: changeRequest.number,
      title: `ENG-1 Add the queue, ${changeRequest.number}`,
      sourceBranch: `feature/queue-${changeRequest.number}`,
      targetBranch: 'main',
      status: 'open',
      providerMetadataJson: { headCommitSha: 'def456' },
      lastObservedAt: toDate(now),
      createdByActorType: 'agent',
      createdByActorId: `run:${changeRequest.runId}`,
      createdAt: minutesAgo(90),
      updatedAt: minutesAgo(90)
    })

  yield* openChangeRequest({ id: changeRequestId, number: '7', runId: approving.id })
  // Its Build finished without landing it, so no Run waits on it, and it delivers the Task.
  yield* openChangeRequest({ id: finishedChangeRequestId, number: '8', runId: finished.id })
  yield* db.insert(changeRequestTasks).values({
    changeRequestId: finishedChangeRequestId,
    taskId,
    workspaceId,
    linkedByActorType: 'agent',
    linkedByActorId: `run:${finished.id}`
  })

  // A private Team's Run waiting on it earlier lends it neither its head nor its age.
  yield* db.insert(runEventWaits).values({
    runId: secret.id,
    deferredName: 'approval',
    step: 'approval',
    eventType: 'change_request.approval',
    filterJson: { changeRequestId, head: 'feed999' },
    startedAt: minutesAgo(80),
    timeoutAt: toDate(now + 3_600_000)
  })

  for (const [deferredName, filterJson] of [
    ['approval', { changeRequestId, head: 'abc123' }],
    // A look for an approval already on its way asks no one.
    ['approval-on-its-way', { changeRequestId, source: 'kitman' }]
  ] as const)
    yield* db.insert(runEventWaits).values({
      runId: approving.id,
      deferredName,
      step: deferredName,
      eventType: 'change_request.approval',
      filterJson,
      startedAt: minutesAgo(20),
      timeoutAt: toDate(now + 3_600_000)
    })
})

const proposed: Memory = {
  id: `${id}-memory`,
  workspaceId,
  scopeType: 'task',
  scopeId: `${id}-task`,
  kind: 'rule',
  content: 'Name versions in full semver.',
  status: 'proposed',
  confidence: 'medium',
  createdByActorType: 'human',
  createdByActorId: bob,
  createdAt: toDate(wallClockMillis() - 60 * 60_000).toISOString(),
  updatedAt: toDate(wallClockMillis() - 60 * 60_000).toISOString()
}

const fromTheirRun: Memory = {
  ...proposed,
  id: `${id}-memory-from-operations`,
  scopeType: 'workspace',
  scopeId: workspaceId,
  createdByActorType: 'agent',
  createdByActorId: `${id}-agent`,
  sourceType: 'run',
  sourceId: `${id}-placeholder`,
  createdAt: toDate(wallClockMillis() - 2 * 60 * 60_000).toISOString()
}

contract('Review queue read', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))
  const programs = Layer.provideMerge(ProgramRunStoreLive, database)
  const runtime = ManagedRuntime.make(Layer.provideMerge(RunOperationsLive, programs))

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  const read = (userId: string, options: { readonly memories?: readonly Memory[]; readonly admin?: boolean } = {}) =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.flatMap(RunOperations, operations =>
          operations.reviewQueue({
            workspaceId,
            userId,
            workspaceAdmin: options.admin ?? false,
            memories: options.memories ?? []
          })
        )
      )
    )

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb>) => Effect.promise(() => runtime.runPromise(effect))

  it.effect("lists the person's Teams' ChangeRequests to review, plans, Questions and Memory, oldest first", () =>
    Effect.gen(function* () {
      const queue = yield* read(ada, { memories: [proposed] })

      expect(queue.items.map(item => [item.kind, item.key])).toEqual([
        ['change_request', `change_request:${finishedChangeRequestId}`],
        ['memory', `memory:${proposed.id}`],
        ['plan', `question:${ids.plan}`],
        ['change_request', `change_request:${changeRequestId}`],
        ['question', `question:${ids.question}`]
      ])
      expect(queue.items[3]).toMatchObject({
        task: { key: 'ENG-1', title: 'Add the queue' },
        run: { id: approvalRunId, loopTitle: 'Build' },
        askedBy: { kind: 'run', name: 'Build', onBehalfOf: 'Ada Lovelace' },
        changeRequest: { id: changeRequestId, status: 'open', head: 'abc123' }
      })
      expect(queue.items[0]).toMatchObject({
        task: { key: 'ENG-1' },
        run: { id: finishedRunId },
        askedBy: { kind: 'run', name: 'Build', onBehalfOf: 'Ada Lovelace' }
      })
      expect(queue.items[0]?.changeRequest?.head).toBeUndefined()
      expect(queue.items[1]).toMatchObject({ task: { key: 'ENG-1' }, askedBy: { kind: 'person', name: 'Bob Smith' } })
    })
  )

  it.effect('lists the Questions the person may answer, in any Team they may read, and no others', () =>
    Effect.gen(function* () {
      const queue = yield* read(bob)

      expect(queue.items.map(item => item.key)).toEqual([`question:${ids.theirs}`, `question:${ids.forBob}`])
      // The Run's Task moved into a Team Bob may not read.
      expect(queue.items[1]?.task).toBeUndefined()
      expect(queue.items[1]?.run).toBeDefined()
    })
  )

  it.effect("an admin answers what allows admins in any Team they may read, never a private Team's", () =>
    Effect.gen(function* () {
      const questionKeys = (yield* read(ada, { admin: true })).items.flatMap(item =>
        item.kind === 'question' || item.kind === 'plan' ? [item.key] : []
      )

      expect(questionKeys).toEqual([
        `question:${ids.theirs}`,
        `question:${ids.plan}`,
        `question:${ids.question}`,
        `question:${ids.forBob}`
      ])
    })
  )

  it.effect('names the Run a proposed Memory came from in another Team the reviewer may read', () =>
    Effect.gen(function* () {
      const queue = yield* read(ada, { memories: [{ ...fromTheirRun, sourceId: theirRunId }] })

      expect(queue.items[0]).toMatchObject({
        key: `memory:${fromTheirRun.id}`,
        run: { id: theirRunId, loopTitle: 'Build' },
        askedBy: { kind: 'run', name: 'Build', onBehalfOf: 'Ada Lovelace' }
      })
    })
  )

  it.effect(
    "names the Run a ChangeRequest was recorded in, leaving out the person's own, their tool's and those a person reviewed on the forge",
    () =>
      Effect.gen(function* () {
        const now = toDate(wallClockMillis())
        const tool = `${id}-tool`
        const attempt = `${id}-attempt`
        const recorded = `${id}-recorded-cr`
        const byTool = `${id}-tool-cr`
        const approvedOnForge = `${id}-forge-approved-cr`
        const forgeReviewedEarlier = `${id}-forge-earlier-cr`
        const refreshedApproved = `${id}-refreshed-approved-cr`
        const forgeReviews = [approvedOnForge, forgeReviewedEarlier].map(reviewed => `${reviewed}-forge-review`)

        const changeRequest = (
          changeRequestKey: string,
          fields: Partial<typeof changeRequests.$inferInsert>
        ): typeof changeRequests.$inferInsert => ({
          id: changeRequestKey,
          workspaceId,
          teamId,
          repoBindingId: `${id}-repo`,
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: `acme-${id}`,
          repositoryName: 'platform',
          providerRepositoryId: '42',
          url: `https://gitlab.com/acme/platform/-/merge_requests/${changeRequestKey}`,
          externalId: changeRequestKey,
          title: changeRequestKey,
          sourceBranch: `feature/${changeRequestKey}`,
          targetBranch: 'main',
          status: 'open',
          providerMetadataJson: { headCommitSha: 'bbb2222' },
          lastObservedAt: now,
          createdByActorType: 'human',
          createdByActorId: bob,
          createdAt: now,
          updatedAt: now,
          ...fields
        })

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            Effect.gen(function* () {
              yield* db.insert(agentHosts).values({ id: `${tool}-host`, userId: ada, createdAt: now, updatedAt: now })
              yield* db.insert(agents).values({
                id: tool,
                name: 'Ada laptop',
                userId: ada,
                hostId: `${tool}-host`,
                publicKey: '{}',
                createdAt: now,
                updatedAt: now
              })
              yield* db.insert(stepAttempts).values({
                id: attempt,
                workspaceId,
                teamId,
                runId: finishedRunId,
                stepKey: 'implement',
                sequence: 0,
                required: true,
                outputRejections: 0,
                reviewEvidenceJson: [],
                attempt: 1,
                inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
                executionJson: { agent: { id: 'implementer' }, metadata: {} },
                createdAt: now,
                updatedAt: now
              })
              yield* db.insert(changeRequests).values([
                changeRequest(recorded, { stepAttemptId: attempt }),
                changeRequest(byTool, { createdByActorType: 'delegated_agent', createdByActorId: tool }),
                changeRequest(approvedOnForge, {}),
                changeRequest(forgeReviewedEarlier, {}),
                // A refresh writes `approved` when the forge's approval rules pass, which names no person.
                changeRequest(refreshedApproved, {
                  providerMetadataJson: {
                    headCommitSha: 'bbb2222',
                    reviewState: 'approved',
                    reviewHeadCommitSha: 'bbb2222',
                    reviewObservedAt: now.toISOString()
                  }
                })
              ])
              yield* db.insert(changeRequestReviews).values(
                (
                  [
                    [approvedOnForge, 'approved', 'BBB2222'],
                    [forgeReviewedEarlier, 'changes_requested', 'aaa1111']
                  ] as const
                ).map(([reviewed, outcome, head], index) => ({
                  id: forgeReviews[index] ?? '',
                  workspaceId,
                  teamId,
                  changeRequestId: reviewed,
                  outcome,
                  headCommitSha: head,
                  summary: 'Reviewed on GitLab',
                  providerActionRefsJson: [
                    {
                      kind: forgeReviewActionKinds[outcome],
                      provider: 'gitlab' as const,
                      host: 'gitlab.com',
                      externalId: `${reviewed}-review`
                    }
                  ],
                  createdAt: now,
                  updatedAt: now
                }))
              )
            })
          )
        )

        const items = (yield* read(ada)).items.filter(item => item.title.startsWith(id))

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            Effect.gen(function* () {
              yield* db.delete(changeRequestReviews).where(inArray(changeRequestReviews.id, forgeReviews))
              yield* db
                .delete(changeRequests)
                .where(
                  inArray(changeRequests.id, [
                    recorded,
                    byTool,
                    approvedOnForge,
                    forgeReviewedEarlier,
                    refreshedApproved
                  ])
                )
              yield* db.delete(stepAttempts).where(eq(stepAttempts.id, attempt))
              yield* db.delete(agents).where(eq(agents.id, tool))
              yield* db.delete(agentHosts).where(eq(agentHosts.id, `${tool}-host`))
            })
          )
        )

        expect(items.map(item => item.key).sort()).toEqual(
          [
            `change_request:${forgeReviewedEarlier}`,
            `change_request:${recorded}`,
            `change_request:${refreshedApproved}`
          ].sort()
        )
        expect(items.find(item => item.key === `change_request:${recorded}`)).toMatchObject({
          run: { id: finishedRunId },
          askedBy: { kind: 'run', name: 'Build', onBehalfOf: 'Ada Lovelace' }
        })
      })
  )

  it.effect('drops an item as soon as it is resolved, wherever that happened', () =>
    Effect.gen(function* () {
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.all([
            db.update(questions).set({ status: 'answered' }).where(eq(questions.id, ids.question)),
            db
              .update(runEventWaits)
              .set({ settledAt: toDate(wallClockMillis()) })
              .where(and(eq(runEventWaits.runId, approvalRunId), eq(runEventWaits.deferredName, 'approval'))),
            db.insert(changeRequestReviews).values({
              id: `${id}-changes`,
              workspaceId,
              teamId,
              changeRequestId: finishedChangeRequestId,
              reviewerActorType: 'human',
              reviewerActorId: ada,
              outcome: 'changes_requested',
              headCommitSha: 'DEF456',
              summary: 'Name the queue.'
            })
          ])
        )
      )

      // With no Run waiting on it, the ChangeRequest still waits, since it was opened, on a person to review its head.
      expect((yield* read(ada)).items.map(item => item.key)).toEqual([
        `change_request:${changeRequestId}`,
        `question:${ids.plan}`
      ])

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.insert(changeRequestReviews).values({
            id: `${id}-approval`,
            workspaceId,
            teamId,
            changeRequestId,
            reviewerActorType: 'human',
            reviewerActorId: ada,
            outcome: 'approved',
            headCommitSha: 'def456',
            summary: 'Approved def456 in Kitman.'
          })
        )
      )

      expect((yield* read(ada)).items.map(item => item.key)).toEqual([`question:${ids.plan}`])
    })
  )
})
