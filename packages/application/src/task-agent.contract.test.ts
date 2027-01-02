import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { organizations, runs, tasks, teams, users } from '@kitman/db'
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
  input: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] },
  offers:
    loop === 'build'
      ? [{ id: 'retry', title: 'Retry', loop: 'build' }]
      : [
          { id: 'build', title: 'Build it', loop: 'build' },
          { id: 'research-more', title: 'Research more', loop: 'research' }
        ]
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
        display: expect.objectContaining({ state: 'blocked', summary: 'No eligible Runner is online' }),
        projectedStatus: expect.objectContaining({ kind: 'blocked', reason: 'No eligible Runner is online' })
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

  it.live('starting a Build on a Task whose Build is unsettled returns that Run and starts no second one', () =>
    Effect.gen(function* () {
      const { taskId, key } = yield* bobsTask()
      const running = yield* admitted(taskId, 'build')

      const started = yield* run(
        Effect.flatMap(RunOperations, operations =>
          operations.start({
            workspaceId,
            task: key,
            loop: 'build',
            actor: { actorType: 'human', actorId: ada },
            requestedByUserId: ada,
            authorize: () => Effect.void
          })
        )
      )

      expect(started.run.id).toBe(running.id)
      expect((yield* runsOf(taskId)).map(row => row.id)).toEqual([running.id])
    })
  )

  it.live('says the Build it answers with is the one already going, and starts a second only when asked fresh', () =>
    Effect.gen(function* () {
      const { taskId, key } = yield* bobsTask()
      const running = yield* admitted(taskId, 'build')

      const start = (fresh: boolean) =>
        run(
          Effect.flatMap(RunOperations, operations =>
            operations.start({
              workspaceId,
              task: key,
              loop: 'build',
              ...(fresh ? { fresh: true } : undefined),
              actor: { actorType: 'human', actorId: ada },
              requestedByUserId: ada,
              authorize: () => Effect.void
            })
          )
        )

      const reused = yield* start(false)
      const fresh = yield* start(true)

      expect(reused).toMatchObject({ run: { id: running.id }, reused: true, task: { id: taskId } })
      expect(fresh.reused).toBeUndefined()
      expect(fresh.run.id).not.toBe(running.id)
      expect((yield* runsOf(taskId)).map(row => row.id).toSorted()).toEqual([running.id, fresh.run.id].toSorted())
    })
  )

  it.live('assigning the Loop whose Run is already unsettled on the Task returns that Run', () =>
    Effect.gen(function* () {
      const { taskId, key } = yield* bobsTask()
      const first = yield* assign(key, 'build')

      const again = yield* assign(key, 'build')

      expect(again).toMatchObject({ run: { id: first.run.id }, reused: true })
      expect((yield* runsOf(taskId)).map(row => row.id)).toEqual([first.run.id])
    })
  )

  it.live('starting a Build returns the Task’s unsettled Build though a newer Run of another Loop is going', () =>
    Effect.gen(function* () {
      const { taskId, key } = yield* bobsTask()
      const building = yield* admitted(taskId, 'build')

      yield* admitted(taskId, 'research')

      const started = yield* run(
        Effect.flatMap(RunOperations, operations =>
          operations.start({
            workspaceId,
            task: key,
            loop: 'build',
            actor: { actorType: 'human', actorId: ada },
            requestedByUserId: ada,
            authorize: () => Effect.void
          })
        )
      )

      expect(started).toMatchObject({ run: { id: building.id }, reused: true })
      expect((yield* runsOf(taskId)).filter(row => row.loopId === 'build')).toHaveLength(1)
    })
  )

  it.live('a review’s requested changes are refused, not handed to the Build already going', () =>
    Effect.gen(function* () {
      const { taskId, key } = yield* bobsTask()
      const first = yield* assign(key, 'build')

      const refused = yield* Effect.flip(assign(key, 'build', 'review-2'))

      expect(refused).toMatchObject({ code: 'task_agent_active' })
      expect((yield* runsOf(taskId)).map(row => row.id)).toEqual([first.run.id])
    })
  )

  const startOn = (key: string, loop: string, words?: string) =>
    run(
      Effect.flatMap(RunOperations, operations =>
        operations.start({
          workspaceId,
          task: key,
          loop,
          ...(words === undefined ? undefined : { words }),
          actor: { actorType: 'human', actorId: ada },
          requestedByUserId: ada,
          authorize: () => Effect.void
        })
      )
    )

  it.live('starting another Loop than Build on a Task whose Run of it is going starts a second, as it asks', () =>
    Effect.gen(function* () {
      const { taskId, key } = yield* bobsTask()
      const first = yield* admitted(taskId, 'research')

      const second = yield* startOn(key, 'research', 'question B')

      expect(second.reused).toBeUndefined()
      expect(second.run.id).not.toBe(first.id)
      expect((yield* runsOf(taskId)).filter(row => row.loopId === 'research')).toHaveLength(2)
    })
  )

  it.live('a reused Build’s answer describes that Build, not the start that found it', () =>
    Effect.gen(function* () {
      const { taskId, key } = yield* bobsTask()
      const going = yield* admitted(taskId, 'build')

      yield* run(
        Effect.flatMap(KitmanDb, db => db.update(runs).set({ branch: 'kitman/going' }).where(eq(runs.id, going.id)))
      )

      const reused = yield* startOn(key, 'build')

      expect(reused.inferred).toEqual({ branch: 'kitman/going', trackerKeys: [key] })
    })
  )

  /** A Run of the Loop on the Task that has settled, as `status` says. */
  const settledRun = (taskId: string, loop: string, status: 'completed' | 'failed') =>
    Effect.gen(function* () {
      const settled = yield* admitted(taskId, loop)

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(runs)
            .set({ status, completedAt: toDate(wallClockMillis()) })
            .where(eq(runs.id, settled.id))
        )
      )

      return settled
    })

  const take = (runId: string, actionId: string, fresh?: true) =>
    run(
      Effect.flatMap(RunOperations, operations =>
        operations.action({
          runId,
          actionId,
          actor: { actorType: 'human', actorId: ada },
          requestedByUserId: ada,
          ...(fresh === undefined ? undefined : { fresh })
        })
      )
    )

  it.live('taking a settled Run’s offered Build returns the Task’s unsettled Build, and a second only when fresh', () =>
    Effect.gen(function* () {
      const { taskId } = yield* bobsTask()
      const research = yield* settledRun(taskId, 'research', 'completed')
      const going = yield* admitted(taskId, 'build')

      const reused = yield* take(research.id, 'build')

      expect(reused).toMatchObject({ action: 'build', run: { id: going.id }, reused: true })
      expect((yield* runsOf(taskId)).filter(row => row.loopId === 'build')).toHaveLength(1)

      const fresh = yield* take(research.id, 'build', true)

      expect(fresh.reused).toBeUndefined()
      expect(fresh.run.id).not.toBe(going.id)
      expect((yield* runsOf(taskId)).filter(row => row.loopId === 'build')).toHaveLength(2)
    })
  )

  it.live('retrying a failed Build while another Build is going on its Task returns that Build', () =>
    Effect.gen(function* () {
      const { taskId } = yield* bobsTask()
      const failed = yield* settledRun(taskId, 'build', 'failed')
      const going = yield* admitted(taskId, 'build')

      const retried = yield* take(failed.id, 'retry')

      expect(retried).toMatchObject({ run: { id: going.id }, reused: true })
      expect((yield* runsOf(taskId)).filter(row => row.loopId === 'build')).toHaveLength(2)
    })
  )

  it.live('an offered Loop other than Build starts beside its unsettled Run, as before', () =>
    Effect.gen(function* () {
      const { taskId } = yield* bobsTask()
      const research = yield* settledRun(taskId, 'research', 'completed')
      const going = yield* admitted(taskId, 'research')

      const taken = yield* take(research.id, 'research-more')

      expect(taken.reused).toBeUndefined()
      expect(taken.run.id).not.toBe(going.id)
    })
  )

  /** A Run of the Loop left in a private Team Ada is not in, as moving its Task out of that Team leaves it. */
  const hiddenRun = (taskId: string, loop: string) =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const hiddenTeamId = `${id}-hidden-${number}`

        yield* seedTeam(db, { workspaceId, teamId: hiddenTeamId, key: `H${number}` })
        yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, hiddenTeamId))

        const admittedRun = yield* Effect.flatMap(ProgramRunStore, store =>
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

        yield* db.update(runs).set({ teamId: hiddenTeamId }).where(eq(runs.id, admittedRun.id))

        return admittedRun
      })
    )

  it.live('does not hand back a Build in a private Team the requester is not in', () =>
    Effect.gen(function* () {
      const { taskId, key } = yield* bobsTask()

      const hidden = yield* hiddenRun(taskId, 'build')

      const refused = yield* Effect.flip(
        run(
          Effect.flatMap(RunOperations, operations =>
            operations.start({
              workspaceId,
              task: key,
              loop: 'build',
              actor: { actorType: 'human', actorId: ada },
              requestedByUserId: ada,
              authorize: () => Effect.void
            })
          )
        )
      )

      expect(refused).toMatchObject({ code: 'task_agent_active' })
      expect(String(refused.message)).not.toContain(hidden.id)
    })
  )

  it.live('an offered Build refuses to hand back a Build in a private Team, saying it can be taken fresh', () =>
    Effect.gen(function* () {
      const { taskId } = yield* bobsTask()
      const research = yield* settledRun(taskId, 'research', 'completed')
      const hidden = yield* hiddenRun(taskId, 'build')

      const refused = yield* Effect.flip(take(research.id, 'build'))

      expect(refused).toMatchObject({ code: 'task_agent_active' })
      expect(String(refused.message)).toContain('Take it fresh')
      expect(String(refused.message)).not.toContain(hidden.id)
    })
  )

  it.live('assigning Build past one in a private Team says it must stop, which that route can ask', () =>
    Effect.gen(function* () {
      const { taskId, key } = yield* bobsTask()

      yield* hiddenRun(taskId, 'build')

      const refused = yield* Effect.flip(assign(key, 'build'))

      expect(refused).toMatchObject({ code: 'task_agent_active' })
      expect(String(refused.message)).toContain('It must stop before another starts.')
      expect(String(refused.message)).not.toContain('fresh')
    })
  )

  it.live('refusing a second agent does not name a Run in a private Team the requester is not in', () =>
    Effect.gen(function* () {
      const { taskId, key } = yield* bobsTask()

      const hidden = yield* hiddenRun(taskId, 'build')

      const refused = yield* Effect.flip(assign(key, 'research'))

      expect(refused).toMatchObject({ code: 'task_agent_active' })
      expect(String(refused.message)).not.toContain(hidden.id)
      expect(yield* runsOf(taskId)).toEqual([expect.objectContaining({ id: hidden.id })])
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
