import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { changeRequests, members, organizations, repoBindings, runs, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { TaskId, UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Path from 'effect/Path'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { makeLocalObjectStorage, ObjectStorage } from './object-storage'
import { ProgramRunStore, ProgramRunStoreLive, admitIn } from './program-run.store'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const workspaceId = `task-closes-builds-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const admission = TaskEventAdmissionLive.pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

const objects = Layer.effect(ObjectStorage)(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-task-closes-builds-' })

    return makeLocalObjectStorage(fs, yield* Path.Path, { baseUrl: 'http://localhost:3000', rootDir, maxBytes: 1024 })
  })
).pipe(Layer.provide(BunServices.layer))

const runtime = ManagedRuntime.make(
  Layer.provideMerge(
    ProgramRunStoreLive,
    Layer.mergeAll(database, TasksLive.pipe(Layer.provide(admission)), objects)
  ).pipe(Layer.provideMerge(client))
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

const ada = UserId.make(`${workspaceId}-ada`)

const actor: Actor = { type: 'human', id: ada }

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: ada, name: 'Ada', email: `${ada}@example.com` })
  yield* db.insert(members).values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, createdAt: now })
  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(`${workspaceId}:build`, 'hex'),
    loopSlug: 'build',
    manifest: {
      id: 'build',
      capabilities: ['agent_work'],
      checkout: 'none',
      input: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] },
      intent: 'task'
    },
    bundle: 'build'
  })

  return yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name: 'Closers', member: ada, actor })
})

let team: Effect.Success<typeof seed>

const stateNamed = (name: string) => {
  const found = team.states.find(state => state.name === name)

  if (found === undefined) throw new Error(`no state ${name}`)

  return found.id
}

const newTask = Effect.flatMap(TaskCommands, commands =>
  commands.create({
    workspaceId,
    teamId: team.id,
    title: 'Fix the login',
    acceptanceCriteria: ['Login works'],
    origin: { kind: 'manual' },
    actor
  })
)

const admitBuild = (taskId: string) =>
  Effect.flatMap(KitmanDb, db =>
    db.transaction(tx =>
      admitIn(tx, {
        workspaceId,
        teamId: team.id,
        loop: 'build',
        input: { taskId },
        taskId,
        actor: { actorType: 'human', actorId: ada },
        requestedByUserId: ada
      })
    )
  )

const moveTo = (taskId: string, stateName: string, byRun?: string) =>
  Effect.flatMap(TaskCommands, commands =>
    commands.changeState({
      workspaceId,
      taskId: TaskId.make(taskId),
      stateId: stateNamed(stateName),
      ...(byRun === undefined
        ? { actor }
        : { actor: { type: 'agent', id: `run:${byRun}` }, cause: { kind: 'run', runId: byRun } })
    })
  )

/** Puts the Build on a branch with a ChangeRequest of its own, and returns the ChangeRequest's id. */
const openOwnChangeRequest = (runId: string, status: 'open' | 'merged') =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const now = toDate(wallClockMillis())
    const repository = `${runId}-repository`
    const branch = `kitman/${runId}`

    yield* db.insert(repoBindings).values({
      id: repository,
      workspaceId,
      teamId: team.id,
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: 'acme',
      name: repository,
      defaultTargetBranch: 'master',
      createdAt: now,
      updatedAt: now
    })
    yield* db.update(runs).set({ repoBindingId: repository, branch }).where(eq(runs.id, runId))

    const id = createId()

    yield* db.insert(changeRequests).values({
      id,
      workspaceId,
      teamId: team.id,
      repoBindingId: repository,
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: 'acme',
      repositoryName: repository,
      providerRepositoryId: repository,
      url: `https://gitlab.com/acme/${repository}/-/merge_requests/1`,
      externalId: createId(),
      title: 'Fix the login',
      sourceBranch: branch,
      targetBranch: 'master',
      status,
      mergedAt: status === 'merged' ? now : null,
      lastObservedAt: now,
      createdByActorType: 'agent',
      createdByActorId: `run:${runId}`,
      createdAt: now,
      updatedAt: now
    })

    return id
  })

const mergedBy = (taskId: string, changeRequestId: string) =>
  Effect.flatMap(TaskCommands, commands =>
    commands.changeState({
      workspaceId,
      taskId: TaskId.make(taskId),
      stateId: stateNamed('Done'),
      actor: { type: 'system', id: `change_request:${changeRequestId}` },
      cause: { kind: 'change_request', changeRequestId, milestone: 'merged' }
    })
  )

const runOf = (runId: string) =>
  Effect.flatMap(KitmanDb, db =>
    db.select({ status: runs.status, reason: runs.failureSummary }).from(runs).where(eq(runs.id, runId))
  ).pipe(Effect.map(([row]) => row))

const stop = (runId: string) => Effect.flatMap(ProgramRunStore, store => store.stop(runId))

contract('A Task that closes stops its active Builds on Postgres', () => {
  beforeAll(() => runtime.runPromise(seed).then(seeded => void (team = seeded)))

  afterAll(() => runtime.dispose())

  for (const [stateName, reason] of [
    ['Done', 'its Task is Done'],
    ['Canceled', 'its Task is Canceled']
  ] as const)
    it.live(`a Task moved to ${stateName} stops its going Build and says why`, () =>
      Effect.gen(function* () {
        const task = yield* run(newTask)
        const other = yield* run(newTask)
        const build = yield* run(admitBuild(task.id))
        const otherBuild = yield* run(admitBuild(other.id))

        yield* run(moveTo(task.id, stateName))

        const stopped = yield* run(runOf(build.id))
        const going = yield* run(runOf(otherBuild.id))

        yield* run(Effect.all([stop(build.id), stop(otherBuild.id)]))

        expect(stopped?.status).toBe('canceled')
        expect(stopped?.reason?.toLowerCase()).toContain(reason.toLowerCase())
        expect(going?.status).not.toBe('canceled')
      })
    )

  it.live('a Build whose own Run moved its Task to Done goes on', () =>
    Effect.gen(function* () {
      const task = yield* run(newTask)
      const build = yield* run(admitBuild(task.id))

      yield* run(moveTo(task.id, 'Done', build.id))

      const after = yield* run(runOf(build.id))

      yield* run(stop(build.id))

      expect(after?.status).not.toBe('canceled')
    })
  )

  it.live('a ChangeRequest merged outside the Build that moves its Task to Done stops the Build', () =>
    Effect.gen(function* () {
      const task = yield* run(newTask)
      const build = yield* run(admitBuild(task.id))

      yield* run(mergedBy(task.id, createId()))

      const after = yield* run(runOf(build.id))

      yield* run(stop(build.id))

      expect(after?.status).toBe('canceled')
      expect(after?.reason?.toLowerCase()).toContain('its task is done')
    })
  )

  it.live("a Build goes on when its own ChangeRequest's merge moves its Task to Done", () =>
    Effect.gen(function* () {
      const task = yield* run(newTask)
      const build = yield* run(admitBuild(task.id))
      const own = yield* run(openOwnChangeRequest(build.id, 'open'))

      yield* run(mergedBy(task.id, own))

      const after = yield* run(runOf(build.id))

      yield* run(stop(build.id))

      expect(after?.status).not.toBe('canceled')
    })
  )

  it.live("stops the Build once the Task's change commits, in a transaction of its own", () =>
    Effect.gen(function* () {
      const task = yield* run(newTask)
      const build = yield* run(admitBuild(task.id))

      const before = yield* run(
        Effect.flatMap(KitmanDb, db => db.transaction(() => Effect.andThen(moveTo(task.id, 'Done'), runOf(build.id))))
      )

      const after = yield* run(runOf(build.id))

      yield* run(stop(build.id))

      expect(before?.status).not.toBe('canceled')
      expect(after?.status).toBe('canceled')
    })
  )

  it.live('a Build whose own ChangeRequest merged goes on landing when its Task is Done', () =>
    Effect.gen(function* () {
      const task = yield* run(newTask)
      const build = yield* run(admitBuild(task.id))

      yield* run(openOwnChangeRequest(build.id, 'merged'))
      yield* run(moveTo(task.id, 'Done'))

      const after = yield* run(runOf(build.id))

      yield* run(stop(build.id))

      expect(after?.status).not.toBe('canceled')
    })
  )
})
