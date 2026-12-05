import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  changeRequests,
  changeRequestTasks,
  driftReports,
  organizations,
  questions,
  repoBindings,
  runs,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { deployedLoop } from './deployed-loop.test-support'
import { RunOperations, RunOperationsLive } from './run-operations'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `my-teams-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const otherTeamId = `${id}-other-team`

const privateTeamId = `${id}-private-team`

const loop = { slug: `${id}-build`, digest: digestSha256(`${id}:build`, 'hex') }

const human = { actorType: 'human' as const, actorId: 'user-1' }

/** Ada is in Engineering, Bob in Operations, and Cy in no Team. */
const ada = `${id}-ada`

const bob = `${id}-bob`

const cy = `${id}-cy`

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const store = yield* ProgramRunStore
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* seedTeam(db, { workspaceId, teamId, key: 'ENG', name: 'Engineering' })
  yield* seedTeam(db, { workspaceId, teamId: otherTeamId, key: 'OPS', name: 'Operations' })

  for (const [userId, memberOf] of [
    [ada, teamId],
    [bob, otherTeamId],
    [cy, undefined]
  ] as const) {
    yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.com` })

    if (memberOf !== undefined)
      yield* db.insert(teamMembers).values({ id: `${userId}-member`, teamId: memberOf, userId, createdAt: now })
  }

  let number = 0

  yield* deployedLoop({
    workspaceId,
    digest: loop.digest,
    loopSlug: loop.slug,
    manifest: { id: loop.slug, capabilities: ['agent_work'], checkout: 'read' },
    bundle: loop.slug
  })

  /** A Task in `team` with one Run, settled as `status`. */
  const taskWithRun = (name: string, status: 'running' | 'failed' | 'completed', team = teamId) =>
    Effect.gen(function* () {
      const taskId = `${id}-${name}`

      number += 1
      yield* seedTask(db, {
        id: taskId,
        workspaceId,
        teamId: team,
        key: team === teamId ? 'ENG' : 'OPS',
        number,
        title: name
      })

      const run = yield* store.admit({
        workspaceId,
        teamId: team,
        loop: loop.slug,
        input: {},
        actor: human,
        requestedByUserId: 'user-1',
        taskId
      })

      if (status !== 'running')
        yield* db
          .update(runs)
          .set({ status, ...(status === 'completed' ? { completedAt: now } : undefined) })
          .where(eq(runs.id, run.id))

      return { taskId, runId: run.id }
    })

  const asked = yield* taskWithRun('asked', 'running')

  yield* db.insert(questions).values({
    id: `${id}-question`,
    workspaceId,
    teamId,
    runId: asked.runId,
    stepKey: 'scope',
    waitId: `${asked.runId}:ask/scope`,
    prompt: 'Which scope?',
    deferredName: 'ask/scope',
    responderPolicyJson: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: true }
  })

  const failed = yield* taskWithRun('failed', 'failed')

  const earlier = yield* store.admit({
    workspaceId,
    teamId,
    loop: loop.slug,
    input: {},
    actor: human,
    requestedByUserId: 'user-1',
    taskId: failed.taskId
  })

  yield* db
    .update(runs)
    .set({ status: 'completed', completedAt: now, createdAt: toDate(now.getTime() - 3_600_000) })
    .where(eq(runs.id, earlier.id))

  const review = yield* taskWithRun('review', 'completed')
  yield* taskWithRun('working', 'running')
  yield* taskWithRun('finished', 'completed')
  yield* taskWithRun('theirs', 'running', otherTeamId)

  const escalated = yield* taskWithRun('escalated', 'running')

  yield* db.insert(driftReports).values({
    runId: escalated.runId,
    workspaceId,
    constraintId: 'no-new-deps',
    constraintText: 'Add no dependencies',
    kind: 'semantic',
    severity: 'block',
    intentVersion: 1,
    citedPathsJson: [],
    truncated: false,
    status: 'escalated'
  })
  yield* store.admit({
    workspaceId,
    teamId,
    loop: loop.slug,
    input: {},
    actor: human,
    requestedByUserId: 'user-1'
  })
  yield* store.admit({ workspaceId, loop: loop.slug, input: {}, actor: human, requestedByUserId: 'user-1' })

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
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(changeRequests).values({
    id: `${id}-cr`,
    workspaceId,
    teamId,
    repoBindingId,
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: `acme-${id}`,
    repositoryName: 'platform',
    providerRepositoryId: '42',
    url: 'https://gitlab.com/acme/platform/-/merge_requests/7',
    externalId: '7',
    title: 'Fix the cache key',
    sourceBranch: 'fix/cache-key',
    targetBranch: 'main',
    status: 'open',
    lastObservedAt: now,
    createdByActorType: 'human',
    createdByActorId: 'user-1',
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(changeRequestTasks).values({
    changeRequestId: `${id}-cr`,
    taskId: review.taskId,
    workspaceId,
    linkedByActorType: 'human',
    linkedByActorId: 'user-1',
    createdAt: now,
    updatedAt: now
  })

  yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'SEC', name: 'Secret' })
  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))

  const delivered = yield* taskWithRun('delivered from elsewhere', 'completed')

  for (const [externalId, title, crTeamId] of [
    ['8', 'Teamless fix', null],
    ['9', 'Secret fix', privateTeamId]
  ] as const) {
    yield* db.insert(changeRequests).values({
      id: `${id}-cr-${externalId}`,
      workspaceId,
      teamId: crTeamId,
      repoBindingId,
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: `acme-${id}`,
      repositoryName: 'platform',
      providerRepositoryId: '42',
      url: `https://gitlab.com/acme/platform/-/merge_requests/${externalId}`,
      externalId,
      title,
      sourceBranch: `fix/${externalId}`,
      targetBranch: 'main',
      status: 'open',
      lastObservedAt: now,
      createdByActorType: 'human',
      createdByActorId: 'user-1',
      createdAt: now,
      updatedAt: now
    })
    yield* db.insert(changeRequestTasks).values({
      changeRequestId: `${id}-cr-${externalId}`,
      taskId: delivered.taskId,
      workspaceId,
      linkedByActorType: 'human',
      linkedByActorId: 'user-1',
      createdAt: now,
      updatedAt: now
    })
  }
})

contract('My Teams view read', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))
  const programs = Layer.provideMerge(ProgramRunStoreLive, database)
  const runtime = ManagedRuntime.make(Layer.provideMerge(RunOperationsLive, programs))

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  const read = (input: { readonly userId: string; readonly teamId?: string }) =>
    Effect.promise(() =>
      runtime.runPromise(Effect.flatMap(RunOperations, operations => operations.myTeams({ workspaceId, ...input })))
    )

  /** The cards' Task titles, sorted, with `(no Task)` for a Run that has none. */
  const titles = (cards: Effect.Success<ReturnType<typeof read>>['needsYou']) =>
    cards.map(card => card.task?.title ?? '(no Task)').toSorted((left, right) => left.localeCompare(right))

  it.effect('reads a person’s view with a card in every section, for the Team asked for', () =>
    Effect.gen(function* () {
      const view = yield* read({ userId: ada, teamId })

      expect({
        needsYou: titles(view.needsYou),
        waitingOnYou: titles(view.waitingOnYou),
        working: titles(view.working),
        finished: titles(view.finished)
      }).toEqual({
        needsYou: ['asked', 'escalated', 'failed'],
        waitingOnYou: ['delivered from elsewhere', 'review'],
        working: ['(no Task)', 'working'],
        finished: ['finished']
      })
      expect(view.needsYou.find(card => card.task?.title === 'asked')?.questions).toMatchObject([
        { prompt: 'Which scope?' }
      ])
      expect(view.waitingOnYou.find(card => card.task?.title === 'review')?.changeRequests).toMatchObject([
        { status: 'open', title: 'Fix the cache key' }
      ])
      expect(view.working.find(card => card.task !== undefined)?.task).toMatchObject({
        key: 'ENG-4',
        team: { key: 'ENG', name: 'Engineering' },
        state: { name: 'Backlog', category: 'backlog' }
      })
    })
  )

  it.effect('shows a Task’s ChangeRequest from another Team only to who may read that Team', () =>
    Effect.gen(function* () {
      const delivered = (view: Effect.Success<ReturnType<typeof read>>) =>
        view.waitingOnYou
          .find(card => card.task?.title === 'delivered from elsewhere')
          ?.changeRequests.map(changeRequest => changeRequest.title)

      expect(delivered(yield* read({ userId: ada }))).toEqual(['Teamless fix'])
      expect(delivered(yield* read({ userId: ada, teamId }))).toEqual(['Teamless fix'])
    })
  )

  it.effect('serves every listed Run’s display state, from an open Question to no Runner online', () =>
    Effect.gen(function* () {
      const view = yield* read({ userId: ada, teamId })
      const cards = Object.values(view).flat()
      const displays = (title: string) => cards.find(card => card.task?.title === title)?.runs.map(run => run.display)

      expect(displays('asked')).toEqual([{ state: 'needs_you', retried: false, summary: 'Which scope?' }])
      expect(displays('working')).toEqual([
        { state: 'blocked', retried: false, summary: 'No eligible Runner is online' }
      ])
      expect(displays('failed')).toEqual([
        { state: 'failed', retried: false },
        { state: 'succeeded', retried: false }
      ])
      expect(cards.filter(card => 'noEligibleRunner' in card)).toEqual([])
    })
  )

  it.effect('shows only Tasks of the person’s Teams, and Runs with no Task', () =>
    Effect.gen(function* () {
      expect(titles((yield* read({ userId: ada })).working)).toEqual(['(no Task)', '(no Task)', 'working'])
      expect(titles((yield* read({ userId: bob })).working)).toEqual(['(no Task)', 'theirs'])
      expect(
        Object.values(yield* read({ userId: cy }))
          .flat()
          .map(card => card.task)
      ).toEqual([undefined])
    })
  )

  it.effect('shows a Run in no Team in the whole Workspace’s view, and not in a Team’s', () =>
    Effect.gen(function* () {
      const outside = (yield* read({ userId: bob })).working.find(card => card.task === undefined)

      expect(outside).toMatchObject({ runs: [{ status: 'running', display: { state: 'blocked' } }] })
      expect(outside).not.toHaveProperty('teamId')
      expect(outside?.runs[0]).not.toHaveProperty('teamId')
      expect(titles((yield* read({ userId: bob, teamId: otherTeamId })).working)).toEqual(['theirs'])
    })
  )
})
