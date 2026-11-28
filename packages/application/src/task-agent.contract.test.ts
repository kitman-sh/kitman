import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { organizations, runs, tasks, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { TeamId } from '@kitman/tasks/domain'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { ApplicationError } from './errors'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { RunOperations, RunOperationsLive } from './run-operations'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `task-agent-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

/** Numbers its Tasks itself, unlike the Team whose Tasks are seeded with numbers. */
const newTaskTeamId = `${id}-new-tasks`

const ada = `${id}-ada`

const bob = `${id}-bob`

const loops = ['build', 'research'] as const

const manifest = (loop: string) => ({
  id: loop,
  title: loop === 'build' ? 'Build' : 'Research',
  capabilities: [],
  checkout: 'none',
  input: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] }
})

let number = 0

contract('Assigning a Task to a Loop on Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))

  const runtime = ManagedRuntime.make(
    Layer.provideMerge(RunOperationsLive, Layer.provideMerge(ProgramRunStoreLive, database))
  )

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | ProgramRunStore | RunOperations>) =>
    Effect.flatten(Effect.promise(() => runtime.runPromiseExit(effect)))

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const now = toDate(wallClockMillis())

        yield* db
          .insert(organizations)
          .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
        yield* seedTeam(db, { workspaceId, teamId, key: 'AGT' })
        yield* seedTeam(db, { workspaceId, teamId: newTaskTeamId, key: 'NEW' })

        for (const person of [ada, bob])
          yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.com` })

        for (const loop of loops)
          yield* deployedLoop({
            workspaceId,
            digest: digestSha256(`${id}:${loop}`, 'hex'),
            loopSlug: loop,
            manifest: manifest(loop),
            bundle: loop
          })
      })
    )
  )

  afterAll(() => runtime.dispose())

  /** A Task in the Team that Bob is assigned. */
  const bobsTask = () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const taskId = `${id}-task-${++number}`

        yield* seedTask(db, { id: taskId, workspaceId, teamId, key: 'AGT', number })
        yield* db.update(tasks).set({ assigneeId: bob }).where(eq(tasks.id, taskId))

        return { taskId, key: `AGT-${number}` }
      })
    )

  const assign = (task: string, loop: string, review?: string) =>
    run(
      Effect.flatMap(RunOperations, operations =>
        operations.assign({
          workspaceId,
          task,
          loop,
          actor: { actorType: 'human', actorId: ada },
          requestedByUserId: ada,
          authorize: () => Effect.void,
          ...(review === undefined ? undefined : { review })
        })
      )
    )

  const agentOf = (taskId: string) =>
    run(
      Effect.flatMap(RunOperations, operations => operations.latestForTasks({ workspaceId, taskIds: [taskId] }))
    ).pipe(Effect.map(latest => latest.items.find(item => item.taskId === taskId)?.agent))

  const runsOf = (taskId: string) =>
    run(
      Effect.flatMap(KitmanDb, db =>
        db
          .select({ id: runs.id, loopId: runs.loopId, trigger: runs.triggerJson })
          .from(runs)
          .where(eq(runs.taskId, taskId))
      )
    )

  const assigneeOf = (taskId: string) =>
    run(
      Effect.flatMap(KitmanDb, db =>
        db.select({ assigneeId: tasks.assigneeId }).from(tasks).where(eq(tasks.id, taskId))
      )
    ).pipe(Effect.map(([task]) => task?.assigneeId))

  const admitted = (taskId: string, loop: string) =>
    run(
      Effect.flatMap(ProgramRunStore, store =>
        store.admit({
          workspaceId,
          teamId,
          loop,
          input: { taskId },
          actor: { actorType: 'human', actorId: bob },
          requestedByUserId: bob,
          taskId
        })
      )
    )

  it.live('starts one Run of the Loop, owned by the person who assigned it, and leaves the assignee as it was', () =>
    Effect.gen(function* () {
      const { taskId, key } = yield* bobsTask()

      const started = yield* assign(key, 'build')

      expect(yield* runsOf(taskId)).toEqual([
        expect.objectContaining({
          id: started.run.id,
          loopId: 'build',
          trigger: expect.objectContaining({ metadata: expect.objectContaining({ requestedByUserId: ada }) })
        })
      ])
      expect(yield* assigneeOf(taskId)).toBe(bob)
    })
  )

  it.live('a Run started for a ChangeRequestReview names that review as what it was started about', () =>
    Effect.gen(function* () {
      const { taskId, key } = yield* bobsTask()

      const started = yield* assign(key, 'build', 'review-1')

      expect(yield* runsOf(taskId)).toEqual([
        expect.objectContaining({
          id: started.run.id,
          trigger: expect.objectContaining({
            event: 'manual.requested',
            subject: { kind: 'change_request_review', id: 'review-1' },
            metadata: expect.objectContaining({ requestedByUserId: ada })
          })
        })
      ])
    })
  )

  it.live("shows the Loop as the Task's agent while its Run is unsettled, and no agent once it settles", () =>
    Effect.gen(function* () {
      const { taskId, key } = yield* bobsTask()
      const started = yield* assign(key, 'research')

      expect(yield* agentOf(taskId)).toEqual({
        runId: started.run.id,
        loop: { id: 'research', title: 'Research' },
        display: expect.objectContaining({ state: 'blocked', summary: 'No eligible Runner is online' })
      })

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(runs)
            .set({ status: 'completed', completedAt: toDate(wallClockMillis()) })
            .where(eq(runs.id, started.run.id))
        )
      )

      expect(yield* agentOf(taskId)).toBeUndefined()
    })
  )

  it.live('refuses a second Loop while the first Run is unsettled, naming that Run, and starts nothing', () =>
    Effect.gen(function* () {
      const { taskId, key } = yield* bobsTask()
      const first = yield* assign(key, 'build')

      const refused = yield* Effect.flip(assign(key, 'research'))

      expect(refused).toBeInstanceOf(ApplicationError)
      expect(refused).toMatchObject({ code: 'task_agent_active' })
      expect(refused.message).toContain(first.run.id)
      expect((yield* runsOf(taskId)).map(row => row.id)).toEqual([first.run.id])
    })
  )

  it.live('shows the more recently started of two unsettled Runs started another way', () =>
    Effect.gen(function* () {
      const { taskId } = yield* bobsTask()

      yield* admitted(taskId, 'build')
      const later = yield* admitted(taskId, 'research')

      expect(yield* agentOf(taskId)).toMatchObject({ runId: later.id, loop: { id: 'research' } })
    })
  )

  const created = (title: string, loop: string) =>
    run(
      Effect.flatMap(RunOperations, operations =>
        operations.createTask({
          workspaceId,
          task: { teamId: TeamId.make(newTaskTeamId), title },
          loop,
          actor: { actorType: 'human', actorId: ada },
          requestedByUserId: ada,
          authorize: () => Effect.void
        })
      )
    )

  it.live('creating a Task with a Loop makes the Task and starts one Run of the Loop on it, owned by its creator', () =>
    Effect.gen(function* () {
      const handed = yield* created('Show webhook retries', 'build')

      expect(handed.refused).toBeUndefined()
      expect(yield* runsOf(handed.task.id)).toEqual([
        expect.objectContaining({
          id: handed.started?.run.id,
          loopId: 'build',
          trigger: expect.objectContaining({ metadata: expect.objectContaining({ requestedByUserId: ada }) })
        })
      ])
    })
  )

  it.live('a refused start still leaves the Task, starts no Run, and says why', () =>
    Effect.gen(function* () {
      const handed = yield* created('Ship the docs site', 'undeployed')

      expect(handed.started).toBeUndefined()
      expect(handed.refused?.reason).toContain('undeployed')
      expect(yield* runsOf(handed.task.id)).toEqual([])
      expect(
        yield* run(
          Effect.flatMap(KitmanDb, db => db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, handed.task.id)))
        )
      ).toEqual([{ id: handed.task.id }])
    })
  )

  it.live('a Loop counts as deployed in the Workspace from any of its Teams, and one nobody deployed is refused', () =>
    Effect.gen(function* () {
      yield* run(
        deployedLoop({
          workspaceId,
          teamId,
          digest: digestSha256(`${id}:team-only`, 'hex'),
          loopSlug: 'team-only',
          manifest: manifest('team-only'),
          bundle: 'team-only'
        })
      )

      const deployed = (loop: string) =>
        run(Effect.flatMap(RunOperations, operations => operations.requireDeployedLoop({ workspaceId, loop })))

      yield* deployed('build')
      yield* deployed('team-only')

      const refused = yield* Effect.flip(deployed('undeployed'))

      expect(refused).toMatchObject({ code: 'loop_not_deployed' })
      expect(refused.message).toContain('undeployed')
    })
  )

  it.live('stopping the agent stops that Run and leaves the assignee as it was', () =>
    Effect.gen(function* () {
      const { taskId, key } = yield* bobsTask()
      const started = yield* assign(key, 'build')

      yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(started.run.id, 'Stopped', ada)))

      expect(yield* runsOf(taskId)).toEqual([expect.objectContaining({ id: started.run.id })])
      expect(yield* agentOf(taskId)).toBeUndefined()
      expect(yield* assigneeOf(taskId)).toBe(bob)
      expect(
        (yield* run(
          Effect.flatMap(RunOperations, operations => operations.latestForTasks({ workspaceId, taskIds: [taskId] }))
        )).items[0]?.display.state
      ).toBe('stopped')
    })
  )
})
