import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { changeRequests, members, organizations, repoBindings, runEvents, runs, teams, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { TaskId, UserId, type Actor, type TaskRelationId } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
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
import { pauseIn } from './run-pause'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const workspaceId = `task-blocked-builds-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const admission = TaskEventAdmissionLive.pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

const objects = Layer.effect(ObjectStorage)(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-task-blocked-builds-' })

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

  return yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name: 'Blockers', member: ada, actor })
})

let team: Effect.Success<typeof seed>

const stateNamed = (name: string) => {
  const found = team.states.find(state => state.name === name)

  if (found === undefined) throw new Error(`no state ${name}`)

  return found.id
}

const newTaskIn = (teamId: typeof team.id) =>
  Effect.flatMap(TaskCommands, commands =>
    commands.create({
      workspaceId,
      teamId,
      title: 'Fix the login',
      acceptanceCriteria: ['Login works'],
      origin: { kind: 'manual' },
      actor
    })
  )

const newTask = Effect.suspend(() => newTaskIn(team.id))

/** A Team only its members read. */
const privateTeam = Effect.gen(function* () {
  const made = yield* (yield* TeamCommands).create({ workspaceId, name: 'Hidden', creator: ada, actor })

  yield* (yield* KitmanDb).update(teams).set({ visibility: 'private' }).where(eq(teams.id, made.id))

  return made
})

const admitBuild = (taskId: string, overrideBlockers?: true) =>
  Effect.flatMap(KitmanDb, db =>
    db.transaction(tx =>
      admitIn(tx, {
        workspaceId,
        teamId: team.id,
        loop: 'build',
        input: { taskId },
        taskId,
        actor: { actorType: 'human', actorId: ada },
        requestedByUserId: ada,
        ...(overrideBlockers === undefined ? undefined : { overrideBlockers })
      })
    )
  )

const moveTo = (taskId: string, stateName: string) =>
  Effect.flatMap(TaskCommands, commands =>
    commands.changeState({ workspaceId, taskId: TaskId.make(taskId), stateId: stateNamed(stateName), actor })
  )

const blocks = (blocker: string, blocked: string) =>
  Effect.flatMap(TaskCommands, commands =>
    commands.addRelation({
      workspaceId,
      taskId: TaskId.make(blocker),
      kind: 'blocks',
      relatedTaskId: TaskId.make(blocked),
      actor
    })
  )

const unrelate = (blocker: string, relationId: TaskRelationId) =>
  Effect.flatMap(TaskCommands, commands =>
    commands.removeRelation({ workspaceId, taskId: TaskId.make(blocker), relationId, actor })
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

const pauseOf = (runId: string) =>
  Effect.flatMap(KitmanDb, db =>
    db.select({ pausedAt: runs.pausedAt, pausedBy: runs.pausedByJson }).from(runs).where(eq(runs.id, runId))
  ).pipe(Effect.map(([row]) => row))

const pauseReason = (runId: string) =>
  Effect.flatMap(KitmanDb, db =>
    db
      .select({ data: runEvents.dataJson })
      .from(runEvents)
      .where(and(eq(runEvents.streamId, runId), eq(runEvents.type, 'run.paused')))
  ).pipe(Effect.map(rows => JSON.stringify(rows.at(-1)?.data)))

const stop = (runId: string) => Effect.flatMap(ProgramRunStore, store => store.stop(runId))

contract("A Task's new blocker pauses its Build on Postgres", () => {
  beforeAll(() => runtime.runPromise(seed).then(seeded => void (team = seeded)))

  afterAll(() => runtime.dispose())

  it.live('a Build with no ChangeRequest pauses when an open Task starts blocking its Task, naming the blocker', () =>
    Effect.gen(function* () {
      const blocker = yield* run(newTask)
      const task = yield* run(newTask)
      const other = yield* run(newTask)
      const build = yield* run(admitBuild(task.id))
      const otherBuild = yield* run(admitBuild(other.id))

      yield* run(blocks(blocker.id, task.id))

      const paused = yield* run(pauseOf(build.id))
      const going = yield* run(pauseOf(otherBuild.id))
      const reason = yield* run(pauseReason(build.id))

      yield* run(Effect.all([stop(build.id), stop(otherBuild.id)]))

      expect(paused?.pausedAt).not.toBeNull()
      expect(paused?.pausedBy).toMatchObject({ actorId: 'kitman-task-blockers' })
      expect(reason).toContain(`${task.key} is waiting on ${blocker.key}`)
      expect(going?.pausedAt).toBeNull()
    })
  )

  it.live('a Build that opened its ChangeRequest goes on when its Task gets a blocker', () =>
    Effect.gen(function* () {
      const blocker = yield* run(newTask)
      const task = yield* run(newTask)
      const build = yield* run(admitBuild(task.id))

      yield* run(openOwnChangeRequest(build.id, 'open'))
      yield* run(blocks(blocker.id, task.id))

      const after = yield* run(pauseOf(build.id))

      yield* run(stop(build.id))

      expect(after?.pausedAt).toBeNull()
    })
  )

  it.live('a blocker already Done pauses nothing', () =>
    Effect.gen(function* () {
      const blocker = yield* run(newTask)
      const task = yield* run(newTask)
      const build = yield* run(admitBuild(task.id))

      yield* run(moveTo(blocker.id, 'Done'))
      yield* run(blocks(blocker.id, task.id))

      const after = yield* run(pauseOf(build.id))

      yield* run(stop(build.id))

      expect(after?.pausedAt).toBeNull()
    })
  )

  it.live('the paused Build resumes once its last blocker is Done', () =>
    Effect.gen(function* () {
      const first = yield* run(newTask)
      const second = yield* run(newTask)
      const task = yield* run(newTask)
      const build = yield* run(admitBuild(task.id))

      yield* run(blocks(first.id, task.id))
      yield* run(blocks(second.id, task.id))
      yield* run(moveTo(first.id, 'Done'))

      const stillHeld = yield* run(pauseOf(build.id))

      yield* run(moveTo(second.id, 'Done'))

      const after = yield* run(pauseOf(build.id))

      yield* run(stop(build.id))

      expect(stillHeld?.pausedAt).not.toBeNull()
      expect(after?.pausedAt).toBeNull()
    })
  )

  it.live('a Build started over a blocker resumes once the new blocker that paused it is Done', () =>
    Effect.gen(function* () {
      const overridden = yield* run(newTask)
      const added = yield* run(newTask)
      const task = yield* run(newTask)

      yield* run(blocks(overridden.id, task.id))

      const build = yield* run(admitBuild(task.id, true))

      yield* run(blocks(added.id, task.id))

      const paused = yield* run(pauseOf(build.id))
      const reason = yield* run(pauseReason(build.id))

      yield* run(moveTo(added.id, 'Done'))

      const after = yield* run(pauseOf(build.id))

      yield* run(stop(build.id))

      expect(paused?.pausedAt).not.toBeNull()
      expect(reason).toContain(`${task.key} is waiting on ${added.key}`)
      expect(reason).not.toContain(overridden.key)
      expect(after?.pausedAt).toBeNull()
    })
  )

  it.live('a blocker a Build was started over does not pause it when it reopens', () =>
    Effect.gen(function* () {
      const overridden = yield* run(newTask)
      const task = yield* run(newTask)

      yield* run(blocks(overridden.id, task.id))

      const build = yield* run(admitBuild(task.id, true))

      yield* run(moveTo(overridden.id, 'Done'))
      yield* run(moveTo(overridden.id, 'In Progress'))

      const after = yield* run(pauseOf(build.id))

      yield* run(stop(build.id))

      expect(after?.pausedAt).toBeNull()
    })
  )

  it.live('the paused Build resumes once the blocks relation is removed', () =>
    Effect.gen(function* () {
      const blocker = yield* run(newTask)
      const task = yield* run(newTask)
      const build = yield* run(admitBuild(task.id))
      const relation = yield* run(blocks(blocker.id, task.id))

      yield* run(unrelate(blocker.id, relation.id))

      const after = yield* run(pauseOf(build.id))

      yield* run(stop(build.id))

      expect(after?.pausedAt).toBeNull()
    })
  )

  it.live('names no blocker from a Team the Build’s readers cannot see', () =>
    Effect.gen(function* () {
      const hidden = yield* run(privateTeam)
      const blocker = yield* run(newTaskIn(hidden.id))
      const task = yield* run(newTask)
      const build = yield* run(admitBuild(task.id))

      yield* run(blocks(blocker.id, task.id))

      const paused = yield* run(pauseOf(build.id))
      const reason = yield* run(pauseReason(build.id))

      yield* run(stop(build.id))

      expect(paused?.pausedAt).not.toBeNull()
      expect(reason).toContain(`${task.key} is waiting on 1 Task you cannot see`)
      expect(reason).not.toContain(blocker.key)
    })
  )

  it.live('a blocker that leaves Done pauses the Build again', () =>
    Effect.gen(function* () {
      const blocker = yield* run(newTask)
      const task = yield* run(newTask)
      const build = yield* run(admitBuild(task.id))

      yield* run(blocks(blocker.id, task.id))
      yield* run(moveTo(blocker.id, 'Done'))

      const released = yield* run(pauseOf(build.id))

      yield* run(moveTo(blocker.id, 'In Progress'))

      const after = yield* run(pauseOf(build.id))

      yield* run(stop(build.id))

      expect(released?.pausedAt).toBeNull()
      expect(after?.pausedAt).not.toBeNull()
      expect(after?.pausedBy).toMatchObject({ actorId: 'kitman-task-blockers' })
    })
  )

  it.live('a Build a person paused stays paused when its Task is unblocked', () =>
    Effect.gen(function* () {
      const blocker = yield* run(newTask)
      const task = yield* run(newTask)
      const build = yield* run(admitBuild(task.id))

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx => pauseIn(tx, build.id, { actorType: 'human', actorId: ada }))
        )
      )
      yield* run(blocks(blocker.id, task.id))
      yield* run(moveTo(blocker.id, 'Done'))

      const after = yield* run(pauseOf(build.id))

      yield* run(stop(build.id))

      expect(after?.pausedBy).toMatchObject({ actorId: ada })
    })
  )
})
