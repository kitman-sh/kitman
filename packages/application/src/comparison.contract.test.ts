import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, type CommitHistory } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  changeRequests,
  changeRequestTasks,
  labels,
  members,
  organizations,
  repoBindings,
  taskLabels,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { UserId, type Actor, type Task } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { comparisonOf, mergedAsIn } from './program-run/comparison'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `comparison-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const admission = TaskEventAdmissionLive.pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

const runtime = ManagedRuntime.make(
  Layer.mergeAll(database, NotificationsPgLive, TasksLive.pipe(Layer.provide(admission))).pipe(
    Layer.provideMerge(client)
  )
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

const sha = (name: string) => Buffer.from(name).toString('hex').padEnd(40, '0').slice(0, 40)

/**
 * A Workspace whose public Team owns a repository, and whose private Team only Bo is in; and a history whose
 * first-parent line, newest first, is a push, a rebase's two commits, a merge commit, a squash and a commit the
 * private Team's ChangeRequest merged as.
 */
const seedWorkspace = Effect.gen(function* () {
  const db = yield* KitmanDb
  const workspaceId = `${id}-workspace`
  const ada = UserId.make(`${workspaceId}-ada`)
  const bo = UserId.make(`${workspaceId}-bo`)
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: 'Comparing', slug: workspaceId, createdAt: now })

  for (const [user, name] of [
    [ada, 'Ada'],
    [bo, 'Bo']
  ] as const) {
    yield* db.insert(users).values({ id: user, name, email: `${user}@example.com` })
    yield* db
      .insert(members)
      .values({ id: `${user}-member`, organizationId: workspaceId, userId: user, createdAt: now })
  }

  const teamCommands = yield* TeamCommands
  const adaActor: Actor = { type: 'human', id: ada }
  const team = yield* teamCommands.createFirstTeam({ workspaceId, name: 'Platform', member: ada, actor: adaActor })

  const secret = yield* teamCommands.createFirstTeam({
    workspaceId,
    name: 'Secret',
    member: bo,
    actor: { type: 'human', id: bo }
  })

  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, secret.id))

  const repoBindingId = `${workspaceId}-repo`
  const otherRepoBindingId = `${workspaceId}-other-repo`

  for (const [binding, name] of [
    [repoBindingId, 'platform'],
    [otherRepoBindingId, 'other']
  ] as const)
    yield* db.insert(repoBindings).values({
      id: binding,
      workspaceId,
      teamId: team.id,
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: workspaceId,
      name,
      defaultTargetBranch: 'main',
      createdAt: now,
      updatedAt: now
    })

  const newTask = (title: string, teamId = team.id, actor = adaActor) =>
    Effect.flatMap(TaskCommands, commands =>
      commands.create({ workspaceId, teamId, title, origin: { kind: 'manual' }, actor })
    )

  const squashTask = yield* newTask('Squashed work')
  const mergeTask = yield* newTask('Merged work')
  const secretTask = yield* newTask('Secret work', secret.id, { type: 'human', id: bo })

  const minor = `${workspaceId}-label-minor`

  yield* db.insert(labels).values({ id: minor, workspaceId, name: 'semver:minor', color: '#000000' })
  yield* db.insert(taskLabels).values({ taskId: squashTask.id, labelId: minor })

  const merged = (
    number: string,
    mergeRevision: string | null,
    delivers: readonly Task[],
    more: {
      readonly teamId?: string
      readonly repoBindingId?: string
      readonly status?: 'merged' | 'open'
      readonly mergedAt?: string
    } = {}
  ) =>
    Effect.gen(function* () {
      const changeRequestId = `${workspaceId}-cr-${number}`
      const teamId = more.teamId ?? team.id

      yield* db.insert(changeRequests).values({
        id: changeRequestId,
        workspaceId,
        teamId,
        repoBindingId: more.repoBindingId ?? repoBindingId,
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: workspaceId,
        repositoryName: 'platform',
        providerRepositoryId: `${workspaceId}/platform`,
        url: `https://gitlab.com/${workspaceId}/platform/-/merge_requests/${number}`,
        externalId: number,
        title: `Change ${number}`,
        sourceBranch: `change-${number}`,
        targetBranch: 'main',
        status: more.status ?? 'merged',
        mergeRevision,
        mergedAt: toDate(Date.parse(more.mergedAt ?? '2026-11-23T12:00:00.000Z')),
        lastObservedAt: toDate(Date.parse('2026-11-24T12:00:00.000Z')),
        createdByActorType: 'agent',
        createdByActorId: 'run:conductor',
        createdAt: now,
        updatedAt: now
      })

      for (const task of delivers)
        yield* db.insert(changeRequestTasks).values({
          changeRequestId,
          taskId: task.id,
          workspaceId,
          linkedByActorType: 'human',
          linkedByActorId: 'provider:gitlab'
        })

      return changeRequestId
    })

  const squash = yield* merged('1', sha('squash'), [squashTask], { mergedAt: '2026-11-20T09:30:00.000Z' })
  const mergeCommit = yield* merged('2', sha('merge'), [mergeTask, secretTask])
  const rebase = yield* merged('3', sha('rebase-2'), [])
  yield* merged('4', sha('hidden'), [secretTask], { teamId: secret.id })
  // Neither another repository's merge nor a ChangeRequest still open is what a commit here merged as.
  yield* merged('5', sha('push'), [], { repoBindingId: otherRepoBindingId })
  yield* merged('6', sha('push'), [], { status: 'open' })
  // A squash into main, a Land ChangeRequest that fast-forwarded a release branch onto it, and the private Team's
  // ChangeRequest that did the same, all merged as one commit.
  yield* merged('7', sha('main-work'), [squashTask])
  yield* merged('8', sha('main-work'), [])
  yield* merged('9', sha('main-work'), [secretTask], { teamId: secret.id })

  const history: CommitHistory = {
    base: sha('base'),
    head: sha('push'),
    mergeBase: sha('base'),
    ahead: {
      commits: [
        sha('push'),
        sha('rebase-2'),
        sha('rebase-1'),
        sha('merge'),
        sha('merged-2'),
        sha('merged-1'),
        sha('squash'),
        sha('hidden')
      ],
      firstParent: [sha('push'), sha('rebase-2'), sha('rebase-1'), sha('merge'), sha('squash'), sha('hidden')]
    },
    behind: { commits: [], firstParent: [] }
  }

  return {
    workspaceId,
    repoBindingId,
    team,
    secret,
    history,
    ids: { squash, mergeCommit, rebase },
    tasks: { squashTask, mergeTask, secretTask }
  }
})

let seeded: Promise<Effect.Success<typeof seedWorkspace>> | undefined

const workspace = Effect.promise(() => (seeded ??= runtime.runPromise(seedWorkspace)))

const compared = (
  setup: Effect.Success<typeof seedWorkspace>,
  teamId: string,
  history: CommitHistory = setup.history
) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      db.transaction(tx =>
        Effect.map(
          mergedAsIn(tx, { workspaceId: setup.workspaceId, repoBindingId: setup.repoBindingId, teamId }, [
            ...history.ahead.commits,
            ...history.behind.commits
          ]),
          mergedAs => comparisonOf(history, mergedAs)
        )
      )
    )
  )

const taskOf = (task: Task) => ({ id: task.id, key: task.key, title: task.title })

contract('a comparison against Postgres', () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(workspace)))
  afterAll(() => runtime.dispose())

  it.effect('finds a squash, a merge commit and a rebase by what each merged as, with the Tasks the Run may show', () =>
    Effect.gen(function* () {
      const setup = yield* workspace
      const comparison = yield* compared(setup, setup.team.id)

      expect(comparison.ahead.changeRequests.map(change => change.id)).toEqual([
        setup.ids.rebase,
        setup.ids.mergeCommit,
        setup.ids.squash
      ])

      const [rebase, mergeCommit, squash] = comparison.ahead.changeRequests

      expect(squash).toMatchObject({
        number: '1',
        title: 'Change 1',
        url: expect.stringContaining('/merge_requests/1'),
        mergedAt: '2026-11-20T09:30:00.000Z',
        tasks: [expect.objectContaining({ ...taskOf(setup.tasks.squashTask), labels: ['semver:minor'] })]
      })
      // The private Team's Task is left out for a Run its readers may not all see it in.
      expect(mergeCommit?.tasks).toEqual([expect.objectContaining(taskOf(setup.tasks.mergeTask))])
      expect(mergeCommit?.tasks[0]).not.toHaveProperty('labels')
      expect(mergeCommit?.mergedAt).toBe('2026-11-23T12:00:00.000Z')
      expect(rebase?.tasks).toEqual([])
      // The push and the rebase's first commit; the private Team's ChangeRequest is neither listed nor unlinked.
      expect(comparison.ahead).toMatchObject({ commits: 8, unlinked: 2 })
      expect(comparison.behind).toEqual({ commits: 0, changeRequests: [], unlinked: 0 })
      expect(comparison.truncated).toBeUndefined()
    })
  )

  it.effect('shows the private Team’s Task and ChangeRequest to a Run in that Team', () =>
    Effect.gen(function* () {
      const setup = yield* workspace
      const comparison = yield* compared(setup, setup.secret.id)

      expect(comparison.ahead.changeRequests.map(change => change.number)).toEqual(['3', '2', '1', '4'])
      expect(comparison.ahead.changeRequests[1]?.tasks.map(task => task.id).sort()).toEqual(
        [setup.tasks.mergeTask.id, setup.tasks.secretTask.id].sort()
      )
    })
  )

  it.effect('lists what base has that head lacks behind', () =>
    Effect.gen(function* () {
      const setup = yield* workspace

      const comparison = yield* compared(setup, setup.team.id, {
        ...setup.history,
        ahead: { commits: [], firstParent: [] },
        behind: { commits: [sha('merge'), sha('push')], firstParent: [sha('merge'), sha('push')] }
      })

      expect(comparison.behind).toMatchObject({ commits: 2, unlinked: 1 })
      expect(comparison.behind.changeRequests.map(change => change.id)).toEqual([setup.ids.mergeCommit])
      expect(comparison.ahead).toEqual({ commits: 0, changeRequests: [], unlinked: 0 })
    })
  )

  it.effect('lists every ChangeRequest that merged as one commit, off the first-parent line too', () =>
    Effect.gen(function* () {
      const setup = yield* workspace

      // A release branch that main was merged into by a push, bringing main's squash in on the second parent.
      const landed: CommitHistory = {
        ...setup.history,
        ahead: { commits: [sha('land'), sha('main-work')], firstParent: [sha('land')] },
        behind: { commits: [], firstParent: [] }
      }

      const shown = yield* compared(setup, setup.team.id, landed)

      expect(shown.ahead).toMatchObject({ commits: 2, unlinked: 1 })
      expect(shown.ahead.changeRequests.map(change => change.number)).toEqual(['8', '7'])

      const inSecret = yield* compared(setup, setup.secret.id, landed)

      expect(inSecret.ahead.changeRequests.map(change => change.number)).toEqual(['9', '8', '7'])
    })
  )
})
