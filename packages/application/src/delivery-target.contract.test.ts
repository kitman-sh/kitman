import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  changeRequests,
  events,
  members,
  missionMembers,
  organizations,
  missions,
  missions as projects,
  repoBindings,
  runs,
  tasks,
  teamDeliverySettings,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { MissionCommands as ProjectCommands, TaskCommands, TeamCommands } from '@kitman/tasks/application'
import {
  UserId,
  type Actor,
  type MilestoneId,
  type MissionId as ProjectId,
  type Task,
  type TaskId
} from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, asc, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { DeliveryTargets, DeliveryTargetsLive } from './delivery-target'
import { ReleaseTriggers, ReleaseTriggersLive } from './release-trigger'
import { deployedLoop } from './deployed-loop.test-support'
import * as ChangeRequestTasks from './change-request-tasks'
import { admitIn, recordMergeIn } from './program-run.store'
import { runHeaderOf } from './run-header'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `delivery-target-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const admission = TaskEventAdmissionLive.pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

const runtime = ManagedRuntime.make(
  Layer.mergeAll(
    database,
    DeliveryTargetsLive.pipe(Layer.provide(database)),
    ReleaseTriggersLive.pipe(Layer.provide(database)),
    NotificationsPgLive,
    TasksLive.pipe(Layer.provide(admission))
  ).pipe(Layer.provideMerge(client))
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

/** A Loop's manifest whose Input declares where its delivery lands, as Build, Conductor and Land epic do. */
const delivering = (
  loop: string,
  extra: Record<string, { readonly type: string }> = {},
  more: { readonly checkout?: string; readonly when?: readonly JsonValue[] } = {}
) => ({
  id: loop,
  capabilities: [],
  checkout: more.checkout ?? 'write',
  ...(more.when === undefined ? undefined : { when: more.when }),
  input: {
    type: 'object',
    properties: {
      taskId: { type: 'string' },
      deliveryTarget: { type: 'string' },
      deliversTo: { type: 'object' },
      epic: { type: 'object' },
      ...extra
    }
  }
})

/** A Workspace with Ada, a first Team owning a repository, and Build and Land epic deployed. */
/** The ids of the Tasks a `release.due` Event's scope ships. */
const shippedIds = (data: JsonValue | undefined) => {
  const scope = RuntimeType.isJsonObject(data) ? data.releaseScope : undefined
  const tasks = RuntimeType.isJsonObject(scope) && Array.isArray(scope.tasks) ? scope.tasks : []

  return new Set(
    tasks.flatMap(task => (RuntimeType.isJsonObject(task) && RuntimeType.isString(task.id) ? [task.id] : []))
  )
}

const workspace = (name: string) =>
  run(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const workspaceId = `${id}-${name}`
      const ada = UserId.make(`${workspaceId}-ada`)
      const now = toDate(wallClockMillis())

      yield* db.insert(organizations).values({ id: workspaceId, name, slug: workspaceId, createdAt: now })
      yield* db.insert(users).values({ id: ada, name: 'Ada', email: `${ada}@example.com` })
      yield* db
        .insert(members)
        .values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, createdAt: now })

      for (const [loopSlug, manifest] of [
        ['build', delivering('build')],
        [
          'land-epic',
          delivering(
            'land-epic',
            { landsEpic: { type: 'boolean' } },
            { when: [{ event: 'epic.ready', input: { taskId: 'taskId' } }] }
          )
        ],
        ['plan', delivering('plan', { missionId: { type: 'string' }, branch: { type: 'string' } })],
        ['release', delivering('release', { missionId: { type: 'string' } }, { checkout: 'read' })],
        ['land', delivering('land', { source: { type: 'string' } }, { checkout: 'read' })]
      ] as const)
        yield* deployedLoop({
          workspaceId,
          deployedForUserId: ada,
          digest: digestSha256(`${workspaceId}:${loopSlug}`, 'hex'),
          loopSlug,
          manifest,
          bundle: loopSlug
        })

      const actor: Actor = { type: 'human', id: ada }
      const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor })
      const repoBindingId = `${workspaceId}-repo`

      yield* db.insert(repoBindings).values({
        id: repoBindingId,
        workspaceId,
        teamId: team.id,
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: workspaceId,
        name: 'platform',
        defaultTargetBranch: 'master',
        createdAt: now,
        updatedAt: now
      })

      const newTask = (
        title: string,
        {
          milestoneId,
          ...place
        }: { readonly parentId?: TaskId; readonly projectId?: ProjectId; readonly milestoneId?: MilestoneId } = {}
      ) =>
        Effect.gen(function* () {
          const commands = yield* TaskCommands

          const task = yield* commands.create({
            workspaceId,
            teamId: team.id,
            title,
            origin: { kind: 'manual' },
            actor,
            ...place
          })

          if (milestoneId === undefined) return task

          return yield* commands.plan({
            workspaceId,
            taskId: task.id,
            actor,
            ...(place.projectId === undefined ? undefined : { projectId: place.projectId }),
            milestoneId
          })
        })

      const start = (loop: string, task: Task | undefined, input: Record<string, JsonValue> = {}) =>
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx =>
            admitIn(tx, {
              workspaceId,
              teamId: team.id,
              loop,
              input: { ...(task === undefined ? undefined : { taskId: task.id }), ...input },
              ...(task === undefined ? undefined : { taskId: task.id }),
              actor: { actorType: 'human', actorId: ada },
              requestedByUserId: ada
            })
          )
        ).pipe(
          Effect.flatMap(admitted =>
            Effect.flatMap(KitmanDb, db => db.select().from(runs).where(eq(runs.id, admitted.id)))
          ),
          Effect.flatMap(([row]) => (row === undefined ? Effect.die('no Run') : Effect.succeed(row)))
        )

      const header = (row: typeof runs.$inferSelect) =>
        Effect.flatMap(KitmanDb, db => runHeaderOf(db, row)).pipe(Effect.provideService(TeamReader, { person: ada }))

      const eventsOf = (eventType: string) =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ data: events.payloadJson })
              .from(events)
              .where(and(eq(events.workspaceId, workspaceId), eq(events.eventType, eventType)))
          )
        )

      /**
       * Opens a ChangeRequest from `source` into `target`, linked to every Task a key in its branch names, as the
       * forge's report links it, and merges it as a Run's merge records it unless told not to.
       */
      const openChangeRequest = (
        source: string,
        target: string,
        named: readonly Task[],
        { openedBy = 'conductor', merge = true }: { readonly openedBy?: string; readonly merge?: boolean } = {}
      ) =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const changeRequestId = createId()
                const now = toDate(wallClockMillis())

                yield* tx.insert(changeRequests).values({
                  id: changeRequestId,
                  workspaceId,
                  teamId: team.id,
                  repoBindingId,
                  provider: 'gitlab',
                  host: 'gitlab.com',
                  owner: workspaceId,
                  repositoryName: 'platform',
                  providerRepositoryId: `${workspaceId}/platform`,
                  url: `https://gitlab.com/${workspaceId}/platform/-/merge_requests/${changeRequestId}`,
                  externalId: changeRequestId,
                  title: source,
                  sourceBranch: source,
                  targetBranch: target,
                  status: 'open',
                  lastObservedAt: now,
                  createdByActorType: 'agent',
                  createdByActorId: `run:${openedBy}`,
                  createdAt: now,
                  updatedAt: now
                })

                for (const task of named)
                  yield* ChangeRequestTasks.linkBySignal(tx, {
                    changeRequestId,
                    teamId: team.id,
                    taskId: task.id,
                    workspaceId,
                    actor: { type: 'human', id: 'provider:gitlab' }
                  })

                if (merge) yield* recordMergeIn(tx, mergeOf(changeRequestId))

                return changeRequestId
              })
            )
          )
        )

      const mergeOf = (changeRequestId: string) => ({
        workspaceId,
        changeRequestId,
        observationId: `${changeRequestId}:merged`
      })

      const mergeOpenChangeRequest = (changeRequestId: string) =>
        run(Effect.flatMap(KitmanDb, db => db.transaction(tx => recordMergeIn(tx, mergeOf(changeRequestId)))))

      const mergeChangeRequest = (source: string, target: string, named: readonly Task[]) =>
        openChangeRequest(source, target, named)

      return {
        workspaceId,
        ada,
        actor,
        team,
        repoBindingId,
        newTask,
        start,
        header,
        eventsOf,
        openChangeRequest,
        mergeChangeRequest,
        mergeOpenChangeRequest
      }
    })
  )

contract('where delivery lands, on Postgres', () => {
  afterAll(() => runtime.dispose())

  it.effect('inherits the Workspace through a Team to a Project, and the most specific layer wins', () =>
    Effect.gen(function* () {
      const { workspaceId, actor, team } = yield* workspace('Layers')

      const settings = yield* run(
        Effect.gen(function* () {
          const targets = yield* DeliveryTargets
          const project = yield* (yield* ProjectCommands).create({ workspaceId, actor, name: '0.11.0' })
          const before = yield* targets.team(workspaceId, team.id)

          yield* targets.setWorkspace(workspaceId, 'epic_branch')
          const inherited = yield* targets.mission(workspaceId, project.id, team.id)

          yield* targets.setTeam(workspaceId, team.id, 'default_branch')
          const ofTeam = yield* targets.mission(workspaceId, project.id, team.id)
          const own = yield* targets.setMission(workspaceId, project.id, 'epic_branch')
          const resolved = yield* targets.mission(workspaceId, project.id, team.id)
          const reset = yield* targets.setWorkspace(workspaceId, null)

          return { before, inherited, ofTeam, own, resolved, reset }
        })
      )

      expect(settings.before).toEqual({ target: null, resolved: { target: 'default_branch', layer: 'workspace' } })
      expect(settings.inherited.resolved).toEqual({ target: 'epic_branch', layer: 'workspace' })
      expect(settings.ofTeam.resolved).toEqual({ target: 'default_branch', layer: 'team' })
      expect(settings.own).toEqual({ target: 'epic_branch', resolved: { target: 'epic_branch', layer: 'mission' } })
      expect(settings.resolved.resolved).toEqual({ target: 'epic_branch', layer: 'mission' })
      expect(settings.reset).toEqual({
        target: 'default_branch',
        resolved: { target: 'default_branch', layer: 'workspace' }
      })
    })
  )

  it.effect(
    'smoke: two sub-tasks merge into the epic branch, the epic lands on master and only then releases; a hotfix Run lands on master',
    () =>
      Effect.gen(function* () {
        const {
          workspaceId,
          actor,
          team,
          newTask,
          start,
          header,
          eventsOf,
          openChangeRequest,
          mergeChangeRequest,
          mergeOpenChangeRequest
        } = yield* workspace('Smoke')

        const { epic, first, second, other } = yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const projects = yield* ProjectCommands
            const commands = yield* TaskCommands
            const project = yield* projects.create({ workspaceId, actor, name: '0.11.0' })
            const planned = yield* projects.addMilestone({ workspaceId, projectId: project.id, actor, name: 'Epic' })
            const milestone = planned.milestones[0]

            if (milestone === undefined) return yield* Effect.die('no Milestone')

            yield* (yield* DeliveryTargets).setMission(workspaceId, project.id, 'epic_branch')
            // The Team releases per Milestone; the sub-tasks' Milestone closes before their work reaches master.
            yield* db
              .insert(teamDeliverySettings)
              .values({ teamId: team.id, workspaceId, releaseTrigger: 'milestone' })
              .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { releaseTrigger: 'milestone' } })

            const epic = yield* newTask('The epic', { projectId: project.id })
            const first = yield* newTask('First sub-task', { projectId: project.id, parentId: epic.id })
            const second = yield* newTask('Second sub-task', { projectId: project.id, parentId: epic.id })
            // Still open, so the Project does not close when the epic lands.
            const other = yield* newTask('Later work', { projectId: project.id })

            for (const task of [first, second])
              yield* commands.plan({
                workspaceId,
                taskId: task.id,
                projectId: project.id,
                milestoneId: milestone.id,
                actor
              })

            return { epic, first, second, other }
          })
        )

        const epicBranch = `feature/${epic.key}`
        const fromProject = { target: 'epic_branch', layer: 'mission' }

        const stateOf = (task: Task) =>
          run(
            Effect.map(
              Effect.flatMap(KitmanDb, db =>
                db.select({ category: tasks.stateCategory }).from(tasks).where(eq(tasks.id, task.id))
              ),
              ([row]) => row?.category
            )
          )

        const runsOf = (loopSlug: string, task: Task) =>
          run(
            Effect.flatMap(KitmanDb, db =>
              db
                .select()
                .from(runs)
                .where(and(eq(runs.taskId, task.id), eq(runs.loopId, loopSlug)))
                .orderBy(asc(runs.createdAt))
            )
          )

        const finishRun = (row: typeof runs.$inferSelect) =>
          run(Effect.flatMap(KitmanDb, db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, row.id))))

        // Each sub-task's Build branches from the epic branch, and so targets it.
        const firstBuild = yield* run(start('build', first))
        const secondBuild = yield* run(start('build', second))

        for (const [built, task] of [
          [firstBuild, first],
          [secondBuild, second]
        ] as const) {
          expect(built.branch).toBe(`feature/${epic.key}-${task.key}`)
          expect(built.baseBranch).toBe(epicBranch)
          expect(built.inputJson).toMatchObject({
            deliversTo: fromProject,
            epic: { taskId: epic.id, key: epic.key, branch: epicBranch, defaultBranch: 'master', subTasksDone: false }
          })
          expect((yield* run(header(built))).deliversTo).toEqual(fromProject)
        }

        // A caller's own epic never stands: Kitman sets it.
        const told = yield* run(
          start('build', other, { epic: { taskId: 'elsewhere' }, deliversTo: { target: 'default_branch' } })
        )

        expect(told.inputJson).not.toHaveProperty('epic')
        expect(told.inputJson).toMatchObject({ deliversTo: fromProject })

        // The first sub-task merges into the epic branch. Its branch names the epic too, which stays open.
        yield* finishRun(firstBuild)
        yield* mergeChangeRequest(firstBuild.branch ?? '', epicBranch, [first, epic])

        expect(yield* stateOf(first)).toBe('completed')
        expect(yield* stateOf(epic)).not.toBe('completed')

        // Conductor's Land epic syncs the epic branch and waits on the second sub-task.
        const early = yield* run(start('land-epic', epic))

        expect(early.branch).toBe(epicBranch)
        expect(early.inputJson).toMatchObject({ epic: { subTasksDone: false, done: false } })
        expect(yield* eventsOf('epic.ready')).toEqual([])

        // The second merges while that landing still works the branch: epic.ready records the last sub-task closing.
        yield* finishRun(secondBuild)
        yield* mergeChangeRequest(secondBuild.branch ?? '', epicBranch, [second, epic])

        expect(yield* stateOf(second)).toBe('completed')
        expect(yield* stateOf(epic)).not.toBe('completed')
        expect(yield* eventsOf('epic.ready')).toEqual([{ data: { taskId: epic.id, key: epic.key } }])

        // Its Milestone closed, but their work is on the epic branch, not on master: nothing releases yet.
        expect(yield* eventsOf('release.due')).toEqual([])

        // The busy branch refused epic.ready's Land epic, so the second sub-task's Conductor calls it again once the
        // first landing ends; it sees every sub-task done and works on the epic branch as the forge has it.
        expect(yield* runsOf('land-epic', epic)).toHaveLength(1)
        expect(yield* run(Effect.flip(start('land-epic', epic)))).toMatchObject({ code: 'task_branch_busy' })
        yield* finishRun(early)

        const landing = yield* run(start('land-epic', epic))

        expect(landing.branch).toBe(epicBranch)
        expect(landing.baseBranch).toBeNull()
        expect(landing.headRevision).toBe(`origin/${epicBranch}`)
        expect(landing.inputJson).toMatchObject({ deliversTo: fromProject, epic: { subTasksDone: true, done: false } })

        // A Conductor calling Land epic now is told the epic is landing already, so it leaves the landing to that Run.
        expect(yield* run(Effect.flip(start('land-epic', epic)))).toMatchObject({ code: 'epic_landing' })

        // Once it opens the epic's ChangeRequest a Conductor's call would continue that, and is told the same.
        const toMaster = yield* openChangeRequest(epicBranch, 'master', [epic], { openedBy: landing.id, merge: false })

        expect(yield* run(Effect.flip(start('land-epic', epic)))).toMatchObject({ code: 'epic_landing' })

        // Its ChangeRequest to master merges: the epic is done, and only now does the Milestone release.
        yield* mergeOpenChangeRequest(toMaster)

        expect(yield* stateOf(epic)).toBe('completed')

        const [due] = yield* eventsOf('release.due')

        expect(due?.data).toMatchObject({
          releaseScope: { kind: 'milestone', tasks: [{ id: first.id }, { id: second.id }] }
        })

        // The Release release.due starts names the Project, not a Task, and still records its layer.
        const release = yield* run(start('release', undefined, { missionId: String(Object(due?.data).missionId) }))

        expect(release.inputJson).toMatchObject({ deliversTo: fromProject })
        expect(release.inputJson).not.toHaveProperty('epic')

        // An epic ready again once landed lands nothing more.
        yield* finishRun(landing)
        expect((yield* run(start('land-epic', epic))).inputJson).toMatchObject({ epic: { done: true } })

        // A hotfix Run overrides the Project for itself, landing a sub-task straight on master.
        const hotfix = yield* run(start('build', first, { deliveryTarget: 'default_branch' }))

        expect(hotfix.branch).toBe(`feature/${first.key}`)
        expect(hotfix.baseBranch).toBeNull()
        expect(hotfix.inputJson).not.toHaveProperty('epic')
        expect((yield* run(header(hotfix))).deliversTo).toEqual({ target: 'default_branch', layer: 'run' })

        // The override was that Run's alone: the next Build on the sub-task lands on the epic branch again.
        expect((yield* run(start('build', first))).baseBranch).toBe(epicBranch)
      })
  )

  it.effect(
    "builds a sub-task naming its own target branch there, not on its epic's, and an epic from its own layers",
    () =>
      Effect.gen(function* () {
        const { workspaceId, actor, newTask, start } = yield* workspace('Epic layers')

        const { epic, ownBranch, inMilestone } = yield* run(
          Effect.gen(function* () {
            const triggers = yield* ReleaseTriggers
            const projects = yield* ProjectCommands
            const project = yield* projects.create({ workspaceId, actor, name: '0.17.0' })

            const { milestones } = yield* projects.addMilestone({
              workspaceId,
              projectId: project.id,
              actor,
              name: 'M1'
            })

            const [milestone] = milestones

            if (milestone === undefined) return yield* Effect.die('no Milestone')

            yield* (yield* DeliveryTargets).setMission(workspaceId, project.id, 'epic_branch')
            yield* triggers.setTargetBranch(workspaceId, project.id, 'release/next')
            yield* triggers.setMilestoneTargetBranch(workspaceId, project.id, milestone.id, 'release/next-m1')

            const epic = yield* newTask('The epic', { projectId: project.id })
            const ownBranch = yield* newTask('Backport', { projectId: project.id, parentId: epic.id })

            const inMilestone = yield* newTask('Milestone part', {
              projectId: project.id,
              milestoneId: milestone.id,
              parentId: epic.id
            })

            yield* triggers.setTaskTargetBranch(workspaceId, ownBranch.id, 'release/1.x')

            return { epic, ownBranch, inMilestone }
          })
        )

        const backport = yield* run(start('build', ownBranch))

        expect(backport).toMatchObject({ baseBranch: 'release/1.x', baseBranchLayer: 'task' })
        expect(backport.inputJson).not.toHaveProperty('epic')

        // The epic branch is made from the epic's own layers, not from its sub-task's Milestone.
        const part = yield* run(start('build', inMilestone))

        expect(part).toMatchObject({ baseBranch: `feature/${epic.key}`, baseBranchLayer: 'epic' })
        expect(part.inputJson).toMatchObject({ epic: { taskId: epic.id, defaultBranch: 'release/next' } })
      })
  )

  it.effect("starts a Build on the epic on its own branch, not on a sub-task's ChangeRequest that names it", () =>
    Effect.gen(function* () {
      const { workspaceId, actor, newTask, start, openChangeRequest } = yield* workspace('Continuation')

      const { epic, sub } = yield* run(
        Effect.gen(function* () {
          const project = yield* (yield* ProjectCommands).create({ workspaceId, actor, name: '0.13.0' })

          yield* (yield* DeliveryTargets).setMission(workspaceId, project.id, 'epic_branch')
          const epic = yield* newTask('Epic', { projectId: project.id })
          const sub = yield* newTask('Sub-task', { projectId: project.id, parentId: epic.id })

          return { epic, sub }
        })
      )

      const subBuild = yield* run(start('build', sub))

      // The sub-task's branch names the epic too, so the forge links the epic to its open ChangeRequest.
      yield* openChangeRequest(subBuild.branch ?? '', `feature/${epic.key}`, [sub, epic], {
        openedBy: subBuild.id,
        merge: false
      })

      const epicBuild = yield* run(start('build', epic))

      expect(epicBuild.branch).not.toBe(subBuild.branch)
      expect(epicBuild.contextJson).not.toHaveProperty('continuing')

      // The sub-task's own next Build still continues it.
      yield* run(
        Effect.flatMap(KitmanDb, db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, subBuild.id)))
      )
      expect((yield* run(start('build', sub))).contextJson).toMatchObject({ continuing: { branch: subBuild.branch } })
    })
  )

  it.effect("delivers a Task moved under an epic to the epic's branch, and one moved out to master again", () =>
    Effect.gen(function* () {
      const { workspaceId, actor, newTask, start } = yield* workspace('Moved under epic')

      const { epic, moved } = yield* run(
        Effect.gen(function* () {
          const project = yield* (yield* ProjectCommands).create({ workspaceId, actor, name: '0.14.0' })

          yield* (yield* DeliveryTargets).setMission(workspaceId, project.id, 'epic_branch')
          const epic = yield* newTask('Epic', { projectId: project.id })
          // A Team Task, in no Project, given the epic as its parent after it was made.
          const created = yield* newTask('Team Task')

          const moved = yield* (yield* TaskCommands).setParent({
            workspaceId,
            taskId: created.id,
            parentId: epic.id,
            actor
          })

          return { epic, moved }
        })
      )

      const finish = (row: typeof runs.$inferSelect) =>
        run(Effect.flatMap(KitmanDb, db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, row.id))))

      const underEpic = yield* run(start('build', moved))

      expect(underEpic).toMatchObject({
        branch: `feature/${epic.key}-${moved.key}`,
        baseBranch: `feature/${epic.key}`,
        baseBranchLayer: 'epic'
      })
      expect(underEpic.inputJson).toMatchObject({
        deliversTo: { target: 'epic_branch', layer: 'mission' },
        epic: { taskId: epic.id, branch: `feature/${epic.key}` }
      })
      yield* finish(underEpic)

      yield* run(Effect.flatMap(TaskCommands, commands => commands.setParent({ workspaceId, taskId: moved.id, actor })))

      const outOfEpic = yield* run(start('build', moved))

      expect(outOfEpic).toMatchObject({ branch: `feature/${moved.key}`, baseBranch: null })
      expect(outOfEpic.inputJson).not.toHaveProperty('epic')
      expect(outOfEpic.inputJson).toMatchObject({ deliversTo: { target: 'default_branch' } })
    })
  )

  it.effect("delivers a sub-task by its epic's Project, not its own, both ways", () =>
    Effect.gen(function* () {
      const { workspaceId, actor, newTask, start } = yield* workspace('Across Projects')

      const { epic, moved, misplaced } = yield* run(
        Effect.gen(function* () {
          const projects = yield* ProjectCommands
          const targets = yield* DeliveryTargets
          const epicProject = yield* projects.create({ workspaceId, actor, name: '0.14.0' })
          const inheriting = yield* projects.create({ workspaceId, actor, name: '0.15.0' })
          const defaultProject = yield* projects.create({ workspaceId, actor, name: '0.16.0' })
          const epicBranchProject = yield* projects.create({ workspaceId, actor, name: '0.17.0' })

          yield* targets.setMission(workspaceId, epicProject.id, 'epic_branch')
          yield* targets.setMission(workspaceId, epicBranchProject.id, 'epic_branch')
          const epic = yield* newTask('Epic', { projectId: epicProject.id })
          const defaultEpic = yield* newTask('Default epic', { projectId: defaultProject.id })
          const created = yield* newTask('Inheriting Task', { projectId: inheriting.id })
          const placed = yield* newTask('Epic branch Task', { projectId: epicBranchProject.id })
          const commands = yield* TaskCommands

          const moved = yield* commands.setParent({ workspaceId, taskId: created.id, parentId: epic.id, actor })

          const misplaced = yield* commands.setParent({
            workspaceId,
            taskId: placed.id,
            parentId: defaultEpic.id,
            actor
          })

          return { epic, moved, misplaced }
        })
      )

      const underEpic = yield* run(start('build', moved))

      expect(underEpic).toMatchObject({ branch: `feature/${epic.key}-${moved.key}`, baseBranch: `feature/${epic.key}` })
      expect(underEpic.inputJson).toMatchObject({
        deliversTo: { target: 'epic_branch', layer: 'mission' },
        epic: { taskId: epic.id }
      })

      // Its epic lands on master, so it does too, though its own Project names the epic branch.
      const underDefault = yield* run(start('build', misplaced))

      expect(underDefault).toMatchObject({ branch: `feature/${misplaced.key}`, baseBranch: null })
      expect(underDefault.inputJson).not.toHaveProperty('epic')
      expect(underDefault.inputJson).toMatchObject({ deliversTo: { target: 'default_branch' } })
    })
  )

  it.effect("delivers a Task moved under another Team's epic to that epic's branch", () =>
    Effect.gen(function* () {
      const { workspaceId, ada, actor, newTask, start } = yield* workspace('Across Teams')

      const { epic, moved } = yield* run(
        Effect.gen(function* () {
          const other = yield* (yield* TeamCommands).create({ workspaceId, name: 'Other', creator: ada, actor })

          yield* (yield* DeliveryTargets).setTeam(workspaceId, other.id, 'epic_branch')
          const commands = yield* TaskCommands

          const epic = yield* commands.create({
            workspaceId,
            teamId: other.id,
            title: 'Epic',
            origin: { kind: 'manual' },
            actor
          })

          const created = yield* newTask('Team Task')
          const moved = yield* commands.setParent({ workspaceId, taskId: created.id, parentId: epic.id, actor })

          return { epic, moved }
        })
      )

      const underEpic = yield* run(start('build', moved))

      expect(underEpic).toMatchObject({ baseBranch: `feature/${epic.key}`, baseBranchLayer: 'epic' })
      expect(underEpic.inputJson).toMatchObject({
        deliversTo: { target: 'epic_branch', layer: 'team' },
        epic: { taskId: epic.id, branch: `feature/${epic.key}` }
      })
    })
  )

  it.effect("holds a sub-task's Milestone in its own Project while its work is on another Project's epic branch", () =>
    Effect.gen(function* () {
      const { workspaceId, actor, team, newTask, eventsOf, mergeChangeRequest } = yield* workspace('Held across')

      const { epic, sub } = yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const projects = yield* ProjectCommands
          const epicProject = yield* projects.create({ workspaceId, actor, name: '0.14.0' })
          const own = yield* projects.create({ workspaceId, actor, name: '0.15.0' })
          const planned = yield* projects.addMilestone({ workspaceId, projectId: own.id, actor, name: 'Own' })
          const milestone = planned.milestones[0]

          if (milestone === undefined) return yield* Effect.die('no Milestone')

          yield* (yield* DeliveryTargets).setMission(workspaceId, epicProject.id, 'epic_branch')
          yield* db
            .insert(teamDeliverySettings)
            .values({ teamId: team.id, workspaceId, releaseTrigger: 'milestone' })
            .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { releaseTrigger: 'milestone' } })

          const epic = yield* newTask('Epic', { projectId: epicProject.id })
          const sub = yield* newTask('Sub-task', { projectId: own.id, milestoneId: milestone.id })

          yield* (yield* TaskCommands).setParent({ workspaceId, taskId: sub.id, parentId: epic.id, actor })

          return { epic, sub }
        })
      )

      yield* mergeChangeRequest(`feature/${epic.key}-${sub.key}`, `feature/${epic.key}`, [sub])

      expect(yield* eventsOf('release.due')).toEqual([])
    })
  )

  it.effect(
    'a Release that completes the last sub-task readies its epic, and one that moves it on does not again',
    () =>
      Effect.gen(function* () {
        const { workspaceId, actor, team, newTask, eventsOf } = yield* workspace('ReleasedSubTask')

        const epic = yield* run(
          Effect.gen(function* () {
            const commands = yield* TaskCommands
            const project = yield* (yield* ProjectCommands).create({ workspaceId, actor, name: '0.15.0' })

            yield* (yield* DeliveryTargets).setMission(workspaceId, project.id, 'epic_branch')

            const epic = yield* newTask('Epic', { projectId: project.id })
            const sub = yield* newTask('Sub-task', { projectId: project.id, parentId: epic.id })

            const { states } = yield* (yield* TeamCommands).addState({
              workspaceId,
              teamId: team.id,
              actor,
              name: 'Released',
              category: 'completed',
              color: '#6366f1'
            })

            for (const { id: stateId } of states.filter(state => state.category === 'completed'))
              yield* commands.changeState({
                workspaceId,
                taskId: sub.id,
                stateId,
                actor,
                cause: { kind: 'release', releaseId: 'release-1', milestone: 'released' }
              })

            return epic
          })
        )

        expect(yield* eventsOf('epic.ready')).toEqual([{ data: { taskId: epic.id, key: epic.key } }])
      })
  )

  it.effect("releases a hotfix sub-task's Milestone once its work merged into master, before its epic lands", () =>
    Effect.gen(function* () {
      const { workspaceId, actor, team, newTask, eventsOf, mergeChangeRequest } = yield* workspace('Hotfix')

      const fix = yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const projects = yield* ProjectCommands
          const project = yield* projects.create({ workspaceId, actor, name: '0.14.0' })
          const planned = yield* projects.addMilestone({ workspaceId, projectId: project.id, actor, name: 'Hotfix' })
          const milestone = planned.milestones[0]

          if (milestone === undefined) return yield* Effect.die('no Milestone')

          yield* (yield* DeliveryTargets).setMission(workspaceId, project.id, 'epic_branch')
          yield* db
            .insert(teamDeliverySettings)
            .values({ teamId: team.id, workspaceId, releaseTrigger: 'milestone' })
            .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { releaseTrigger: 'milestone' } })

          const epic = yield* newTask('Epic', { projectId: project.id })
          const fix = yield* newTask('Hotfix', { projectId: project.id, parentId: epic.id })

          yield* newTask('Still open', { projectId: project.id, parentId: epic.id })
          yield* (yield* TaskCommands).plan({
            workspaceId,
            taskId: fix.id,
            projectId: project.id,
            milestoneId: milestone.id,
            actor
          })

          return fix
        })
      )

      // A Run overrode the Project, so the sub-task's ChangeRequest went straight to master.
      yield* mergeChangeRequest(`feature/${fix.key}`, 'master', [fix])

      const [due] = yield* eventsOf('release.due')

      expect(yield* eventsOf('epic.ready')).toEqual([])
      expect(due?.data).toMatchObject({ releaseScope: { kind: 'milestone', tasks: [{ id: fix.id }] } })
    })
  )

  it.effect(
    "holds a sub-task's Milestone while its work is on the epic branch, though a later merge went to master",
    () =>
      Effect.gen(function* () {
        const { workspaceId, actor, team, newTask, eventsOf, mergeChangeRequest } = yield* workspace('Tidied')

        const { epic, sub, standalone } = yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const projects = yield* ProjectCommands
            const project = yield* projects.create({ workspaceId, actor, name: '0.15.0' })
            const planned = yield* projects.addMilestone({ workspaceId, projectId: project.id, actor, name: 'Tidied' })
            const milestone = planned.milestones[0]

            if (milestone === undefined) return yield* Effect.die('no Milestone')

            yield* (yield* DeliveryTargets).setMission(workspaceId, project.id, 'epic_branch')
            yield* db
              .insert(teamDeliverySettings)
              .values({ teamId: team.id, workspaceId, releaseTrigger: 'milestone' })
              .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { releaseTrigger: 'milestone' } })

            const epic = yield* newTask('Epic', { projectId: project.id })
            const sub = yield* newTask('Sub-task', { projectId: project.id, parentId: epic.id })
            const standalone = yield* newTask('Standalone', { projectId: project.id })

            for (const task of [sub, standalone])
              yield* (yield* TaskCommands).plan({
                workspaceId,
                taskId: task.id,
                projectId: project.id,
                milestoneId: milestone.id,
                actor
              })

            return { epic, sub, standalone }
          })
        )

        // The sub-task's Build lands on the epic branch; the Tidy it offers declares no delivery, so it goes to master.
        yield* mergeChangeRequest(`feature/${epic.key}-${sub.key}`, `feature/${epic.key}`, [sub, epic])
        yield* mergeChangeRequest(`tidy/${sub.key}`, 'master', [sub])
        yield* mergeChangeRequest(`feature/${standalone.key}`, 'master', [standalone])

        expect(yield* eventsOf('release.due')).toEqual([])
      })
  )

  it.effect(
    "lands a Task only once its change reaches the default branch, not when it merges into an earlier Run's branch",
    () =>
      Effect.gen(function* () {
        const { workspaceId, actor, team, newTask, eventsOf, mergeChangeRequest } = yield* workspace('Stacked')

        const task = yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const projects = yield* ProjectCommands
            const project = yield* projects.create({ workspaceId, actor, name: '0.16.0' })
            const planned = yield* projects.addMilestone({ workspaceId, projectId: project.id, actor, name: 'Stacked' })
            const milestone = planned.milestones[0]

            if (milestone === undefined) return yield* Effect.die('no Milestone')

            yield* db
              .insert(teamDeliverySettings)
              .values({ teamId: team.id, workspaceId, releaseTrigger: 'milestone' })
              .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { releaseTrigger: 'milestone' } })

            const task = yield* newTask('Continued work', { projectId: project.id })

            yield* (yield* TaskCommands).plan({
              workspaceId,
              taskId: task.id,
              projectId: project.id,
              milestoneId: milestone.id,
              actor
            })

            return task
          })
        )

        const stateOf = () =>
          run(
            Effect.map(
              Effect.flatMap(KitmanDb, db =>
                db.select({ category: tasks.stateCategory }).from(tasks).where(eq(tasks.id, task.id))
              ),
              ([row]) => row?.category
            )
          )

        // A Build continuing a failed Run's branch merged into that branch: nothing reached master.
        const earlier = `kitman/${task.key}/earlier-run`

        yield* mergeChangeRequest(`kitman/${task.key}/later-run`, earlier, [task])

        expect(yield* stateOf()).not.toBe('completed')
        expect(yield* eventsOf('release.due')).toEqual([])

        // Its work reaches master: only now is the Task done and its Milestone released.
        yield* mergeChangeRequest(earlier, 'master', [task])

        expect(yield* stateOf()).toBe('completed')
        expect(yield* eventsOf('release.due')).toHaveLength(1)
      })
  )

  it.effect('lands a grandchild Task through its top-most epic', () =>
    Effect.gen(function* () {
      const { workspaceId, actor, newTask, start } = yield* workspace('Nested')

      const { top, middle, leaf } = yield* run(
        Effect.gen(function* () {
          const project = yield* (yield* ProjectCommands).create({ workspaceId, actor, name: '0.12.0' })

          yield* (yield* DeliveryTargets).setMission(workspaceId, project.id, 'epic_branch')
          const top = yield* newTask('Top', { projectId: project.id })
          const middle = yield* newTask('Middle', { projectId: project.id, parentId: top.id })
          const leaf = yield* newTask('Leaf', { projectId: project.id, parentId: middle.id })

          return { top, middle, leaf }
        })
      )

      for (const task of [middle, leaf]) {
        const built = yield* run(start('build', task))

        expect(built.branch).toBe(`feature/${top.key}-${task.key}`)
        expect(built.baseBranch).toBe(`feature/${top.key}`)
        expect(built.inputJson).toMatchObject({ epic: { taskId: top.id } })
      }
    })
  )

  it.effect(
    "starts a Project's Task from its target branch, under the Run's own branch and a continued ChangeRequest, and releases that branch",
    () =>
      Effect.gen(function* () {
        const { workspaceId, actor, team, newTask, start, header, eventsOf, openChangeRequest } =
          yield* workspace('Target branch')

        const { project, inProject, outside, setting, cleared } = yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const triggers = yield* ReleaseTriggers
            const project = yield* (yield* ProjectCommands).create({ workspaceId, actor, name: '0.14.0' })

            const cleared = yield* triggers
              .setTargetBranch(workspaceId, project.id, 'release/next')
              .pipe(Effect.andThen(triggers.setTargetBranch(workspaceId, project.id, null)))

            yield* triggers.setTargetBranch(workspaceId, project.id, 'release/next')
            const setting = yield* triggers.targetBranch(workspaceId, project.id)

            yield* db
              .insert(teamDeliverySettings)
              .values({ teamId: team.id, workspaceId, releaseTrigger: 'mission' })
              .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { releaseTrigger: 'mission' } })

            return {
              project,
              inProject: yield* newTask('Release work', { projectId: project.id }),
              outside: yield* newTask('Other work'),
              setting,
              cleared
            }
          })
        )

        expect(cleared).toEqual({ targetBranch: null })
        expect(setting).toEqual({ targetBranch: 'release/next' })

        const build = yield* run(start('build', inProject))

        expect(build).toMatchObject({ baseBranch: 'release/next', baseBranchLayer: 'mission' })
        // Told so Kitman makes the branch before its first Step.
        expect(build.inputJson).toMatchObject({ targetBranch: 'release/next' })
        expect((yield* run(header(build))).baseBranch).toEqual({ branch: 'release/next', layer: 'mission' })

        // The Run's own branch wins, as a launch from a checkout gives it.
        const own = yield* run(start('build', inProject, { branch: 'hotfix/base' }))

        expect(own).toMatchObject({ baseBranch: 'hotfix/base', baseBranchLayer: 'input' })
        expect(own.inputJson).not.toHaveProperty('targetBranch')

        // A Task outside the Project keeps the default branch, and a caller's own targetBranch never stands.
        const elsewhere = yield* run(start('build', outside, { targetBranch: 'release/next' }))

        expect(elsewhere).toMatchObject({ baseBranch: null, baseBranchLayer: 'default' })
        expect(elsewhere.inputJson).not.toHaveProperty('targetBranch')
        expect((yield* run(header(elsewhere))).baseBranch).toEqual({ branch: 'master', layer: 'default' })

        // A Build continuing an open ChangeRequest keeps that ChangeRequest's target, opened before the setting.
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(runs)
              .set({ status: 'completed' })
              .where(inArray(runs.id, [build.id, own.id, elsewhere.id]))
          )
        )

        const toMaster = yield* openChangeRequest(`feature/${inProject.key}`, 'master', [inProject], {
          openedBy: build.id,
          merge: false
        })

        const continuing = yield* run(start('build', inProject))

        expect(continuing).toMatchObject({ baseBranch: 'master', baseBranchLayer: 'change_request' })
        expect(continuing.inputJson).not.toHaveProperty('targetBranch')

        // A merge into the target branch lands the Task, and the Project's release.due names that branch.
        yield* run(
          Effect.flatMap(KitmanDb, db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, continuing.id)))
        )
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.update(changeRequests).set({ status: 'closed' }).where(eq(changeRequests.id, toMaster))
          )
        )
        yield* openChangeRequest(`feature/${inProject.key}-2`, 'release/next', [inProject])

        const [due] = yield* eventsOf('release.due')

        expect(due?.data).toMatchObject({ missionId: project.id, branch: 'release/next', base: 'master' })
      })
  )
  it.effect(
    'keeps a hotfix on the default branch, and makes no target branch equal to the default or on a plain git remote',
    () =>
      Effect.gen(function* () {
        const { workspaceId, actor, newTask, start, repoBindingId } = yield* workspace('Target branch edges')

        const { project, task } = yield* run(
          Effect.gen(function* () {
            const project = yield* (yield* ProjectCommands).create({ workspaceId, actor, name: '0.14.1' })

            yield* (yield* ReleaseTriggers).setTargetBranch(workspaceId, project.id, 'release/next')

            return { project, task: yield* newTask('Edge work', { projectId: project.id }) }
          })
        )

        const done = (runId: string) =>
          run(Effect.flatMap(KitmanDb, db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, runId))))

        // A Run's own default_branch ships a hotfix to the default branch, over the Project's target branch.
        const hotfix = yield* run(start('build', task, { deliveryTarget: 'default_branch' }))

        expect(hotfix).toMatchObject({ baseBranch: null, baseBranchLayer: 'default' })
        expect(hotfix.inputJson).not.toHaveProperty('targetBranch')
        yield* done(hotfix.id)

        // A target branch that is the repository's default is there already: no Step makes it.
        yield* run(
          Effect.flatMap(ReleaseTriggers, triggers => triggers.setTargetBranch(workspaceId, project.id, 'master'))
        )

        const onDefault = yield* run(start('build', task))

        expect(onDefault).toMatchObject({ baseBranch: 'master', baseBranchLayer: 'mission' })
        expect(onDefault.inputJson).not.toHaveProperty('targetBranch')
        yield* done(onDefault.id)

        // Kitman cannot make a branch on a plain git remote, so its Runs keep the default branch.
        yield* run(
          Effect.gen(function* () {
            yield* (yield* ReleaseTriggers).setTargetBranch(workspaceId, project.id, 'release/next')
            yield* (yield* KitmanDb)
              .update(repoBindings)
              .set({ provider: 'generic_git' })
              .where(eq(repoBindings.id, repoBindingId))
          })
        )

        const plain = yield* run(start('build', task))

        expect(plain).toMatchObject({ baseBranch: null, baseBranchLayer: 'default' })
        expect(plain.inputJson).not.toHaveProperty('targetBranch')
      })
  )
  it.effect(
    "takes a Task's own target branch over its Milestone's, a Milestone's over its Project's, and releases the Milestone's",
    () =>
      Effect.gen(function* () {
        const { workspaceId, actor, team, newTask, start, header, eventsOf, openChangeRequest } =
          yield* workspace('Target branch layers')

        const { project, milestone, last, inMilestone, ownBranch, inLast, namesLast, cleared } = yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const triggers = yield* ReleaseTriggers
            const projects = yield* ProjectCommands
            const created = yield* projects.create({ workspaceId, actor, name: '0.15.0' })

            const withMilestone = yield* projects.addMilestone({
              workspaceId,
              projectId: created.id,
              actor,
              name: 'First cut'
            })

            const milestone = withMilestone.milestones[0]

            const withLast = yield* projects.addMilestone({
              workspaceId,
              projectId: created.id,
              actor,
              name: 'Last cut'
            })

            const last = withLast.milestones.find(entry => entry.name === 'Last cut')

            if (milestone === undefined || last === undefined) return yield* Effect.die('no Milestone')

            yield* triggers.setTargetBranch(workspaceId, created.id, 'release/0.15')
            yield* triggers.setMilestoneTargetBranch(workspaceId, created.id, last.id, 'release/0.15-m2')

            const cleared = yield* triggers
              .setMilestoneTargetBranch(workspaceId, created.id, milestone.id, 'release/0.15-m1')
              .pipe(Effect.andThen(triggers.setMilestoneTargetBranch(workspaceId, created.id, milestone.id, null)))

            yield* triggers.setMilestoneTargetBranch(workspaceId, created.id, milestone.id, 'release/0.15-m1')

            yield* db
              .insert(teamDeliverySettings)
              .values({ teamId: team.id, workspaceId, releaseTrigger: 'milestone' })
              .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { releaseTrigger: 'milestone' } })

            const inMilestone = yield* newTask('Milestone work', { projectId: created.id, milestoneId: milestone.id })
            const ownBranch = yield* newTask('Maintenance fix', { projectId: created.id, milestoneId: milestone.id })

            const inLast = yield* newTask('Last work', { projectId: created.id, milestoneId: last.id })
            const namesLast = yield* newTask('Names its Milestone', { projectId: created.id, milestoneId: last.id })

            yield* triggers.setTaskTargetBranch(workspaceId, ownBranch.id, 'release/1.x')
            yield* triggers.setTaskTargetBranch(workspaceId, namesLast.id, 'release/0.15-m2')

            return { project: created, milestone, last, inMilestone, ownBranch, inLast, namesLast, cleared }
          })
        )

        expect(cleared).toEqual({ targetBranch: null })
        expect(
          yield* run(
            Effect.flatMap(ReleaseTriggers, triggers =>
              Effect.all([
                triggers.milestoneTargetBranch(workspaceId, project.id, milestone.id),
                triggers.taskTargetBranch(workspaceId, ownBranch.id)
              ])
            )
          )
        ).toEqual([{ targetBranch: 'release/0.15-m1' }, { targetBranch: 'release/1.x' }])

        const build = yield* run(start('build', inMilestone))

        expect(build).toMatchObject({ baseBranch: 'release/0.15-m1', baseBranchLayer: 'milestone' })
        expect(build.inputJson).toMatchObject({ targetBranch: 'release/0.15-m1' })
        expect((yield* run(header(build))).baseBranch).toEqual({ branch: 'release/0.15-m1', layer: 'milestone' })

        // A Task's own target branch wins whatever its Milestone and Project say.
        const fix = yield* run(start('build', ownBranch))

        expect(fix).toMatchObject({ baseBranch: 'release/1.x', baseBranchLayer: 'task' })
        expect(fix.inputJson).toMatchObject({ targetBranch: 'release/1.x' })

        // A merge into the Task's own branch lands it; one into the Milestone's lands and closes the Milestone.
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(runs)
              .set({ status: 'completed' })
              .where(inArray(runs.id, [build.id, fix.id]))
          )
        )
        yield* openChangeRequest(`feature/${ownBranch.key}`, 'release/1.x', [ownBranch])
        yield* openChangeRequest(`feature/${inMilestone.key}`, 'release/0.15-m1', [inMilestone])

        const [due] = yield* eventsOf('release.due')

        // The Milestone's release tags its branch, without the Task that ships on its own.
        expect(due?.data).toMatchObject({
          missionId: project.id,
          releaseScope: { kind: 'milestone', milestoneId: milestone.id, tasks: [{ id: inMilestone.id }] },
          branch: 'release/0.15-m1',
          base: 'release/0.15',
          milestoneId: milestone.id,
          closesMission: false
        })

        // The last Milestone to close releases the Project's close, which tags the Project's branch.
        const lastBuild = yield* run(start('build', inLast))

        yield* run(
          Effect.flatMap(KitmanDb, db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, lastBuild.id)))
        )
        yield* openChangeRequest(`feature/${namesLast.key}`, 'release/0.15-m2', [namesLast])
        yield* openChangeRequest(`feature/${inLast.key}`, 'release/0.15-m2', [inLast])

        const [, version] = yield* eventsOf('release.due')

        expect(version?.data).toMatchObject({
          missionId: project.id,
          releaseScope: { milestoneId: last.id },
          branch: 'release/0.15',
          base: 'master',
          closesMission: true
        })

        // A Task naming its Milestone's branch delivers through it into the Project's, so the close ships it.
        expect(shippedIds(version?.data)).toEqual(new Set([inLast.id, namesLast.id]))
      })
  )

  it.effect("releases the Project's close from its other work when its last Milestone's all ships elsewhere", () =>
    Effect.gen(function* () {
      const { workspaceId, actor, team, newTask, eventsOf, mergeChangeRequest } = yield* workspace('Last elsewhere')

      const { first, backport, closing } = yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const triggers = yield* ReleaseTriggers
          const projects = yield* ProjectCommands
          const project = yield* projects.create({ workspaceId, actor, name: '0.18.0' })

          yield* projects.addMilestone({ workspaceId, projectId: project.id, actor, name: 'M1' })
          const { milestones } = yield* projects.addMilestone({ workspaceId, projectId: project.id, actor, name: 'M2' })
          const m1 = milestones.find(entry => entry.name === 'M1')
          const m2 = milestones.find(entry => entry.name === 'M2')

          if (m1 === undefined || m2 === undefined) return yield* Effect.die('no Milestone')

          yield* triggers.setTargetBranch(workspaceId, project.id, 'release/0.18')
          yield* db
            .insert(teamDeliverySettings)
            .values({ teamId: team.id, workspaceId, releaseTrigger: 'milestone' })
            .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { releaseTrigger: 'milestone' } })

          const first = yield* newTask('First work', { projectId: project.id, milestoneId: m1.id })
          const backport = yield* newTask('Backport', { projectId: project.id, milestoneId: m2.id })

          yield* triggers.setTaskTargetBranch(workspaceId, backport.id, 'release/1.x')

          return { first, backport, closing: m2.id }
        })
      )

      yield* mergeChangeRequest(`feature/${first.key}`, 'release/0.18', [first])
      yield* mergeChangeRequest(`feature/${backport.key}`, 'release/1.x', [backport])

      const [, version] = yield* eventsOf('release.due')

      // The Milestone that closed the Project is named, though what ships here is the Project's.
      expect(version?.data).toMatchObject({
        releaseScope: { kind: 'mission' },
        milestoneId: closing,
        branch: 'release/0.18',
        base: 'master',
        closesMission: true
      })
      expect(shippedIds(version?.data)).toEqual(new Set([first.id]))
    })
  )

  it.effect('closes a Milestone once its sub-task naming its own target branch is done, before its epic lands', () =>
    Effect.gen(function* () {
      const { workspaceId, actor, team, newTask, eventsOf, mergeChangeRequest } = yield* workspace('Own over epic')

      const { backport, standalone } = yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const projects = yield* ProjectCommands
          const project = yield* projects.create({ workspaceId, actor, name: '0.19.0' })
          const { milestones } = yield* projects.addMilestone({ workspaceId, projectId: project.id, actor, name: 'M1' })
          const [milestone] = milestones

          if (milestone === undefined) return yield* Effect.die('no Milestone')

          yield* (yield* DeliveryTargets).setMission(workspaceId, project.id, 'epic_branch')
          yield* db
            .insert(teamDeliverySettings)
            .values({ teamId: team.id, workspaceId, releaseTrigger: 'milestone' })
            .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { releaseTrigger: 'milestone' } })

          const epic = yield* newTask('Epic', { projectId: project.id })

          const backport = yield* newTask('Backport', {
            projectId: project.id,
            milestoneId: milestone.id,
            parentId: epic.id
          })

          const standalone = yield* newTask('Standalone', { projectId: project.id, milestoneId: milestone.id })

          yield* newTask('Still open', { projectId: project.id, parentId: epic.id })
          yield* (yield* ReleaseTriggers).setTaskTargetBranch(workspaceId, backport.id, 'release/1.x')

          return { backport, standalone }
        })
      )

      const done = team.states.find(state => state.category === 'completed')

      if (done === undefined) return yield* Effect.die('no done state')

      // Done by hand, with no ChangeRequest that shows where it merged.
      yield* run(
        Effect.flatMap(TaskCommands, commands =>
          commands.changeState({ workspaceId, taskId: backport.id, stateId: done.id, actor })
        )
      )
      yield* mergeChangeRequest(`feature/${standalone.key}`, 'master', [standalone])

      const [due] = yield* eventsOf('release.due')

      // The backport is done on its own branch, so it holds the Milestone no longer, though it ships elsewhere.
      expect(due?.data).toMatchObject({ releaseScope: { kind: 'milestone' } })
      expect(shippedIds(due?.data)).toEqual(new Set([standalone.id]))
    })
  )

  it.effect("tells a Run given a Milestone's or Project's branch where that branch delivers into", () =>
    Effect.gen(function* () {
      const { workspaceId, actor, newTask, start } = yield* workspace('Delivers into')

      const inMilestone = yield* run(
        Effect.gen(function* () {
          const triggers = yield* ReleaseTriggers
          const projects = yield* ProjectCommands
          const project = yield* projects.create({ workspaceId, actor, name: '0.16.0' })
          const { milestones } = yield* projects.addMilestone({ workspaceId, projectId: project.id, actor, name: 'M1' })
          const [milestone] = milestones

          if (milestone === undefined) return yield* Effect.die('no Milestone')

          yield* triggers.setTargetBranch(workspaceId, project.id, 'release/0.16')
          yield* triggers.setMilestoneTargetBranch(workspaceId, project.id, milestone.id, 'release/0.16-m1')

          return yield* newTask('In 0.16.0', { projectId: project.id, milestoneId: milestone.id })
        })
      )

      const done = (runId: string) =>
        run(Effect.flatMap(KitmanDb, db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, runId))))

      const ofMilestone = yield* run(start('release', undefined, { branch: 'release/0.16-m1', deliversInto: 'x' }))

      expect(ofMilestone.inputJson).toMatchObject({ branch: 'release/0.16-m1', deliversInto: 'release/0.16' })
      yield* done(ofMilestone.id)

      const ofProject = yield* run(start('release', undefined, { branch: 'release/0.16' }))

      expect(ofProject.inputJson).toMatchObject({ branch: 'release/0.16', deliversInto: 'master' })
      yield* done(ofProject.id)

      // Any other branch delivers nowhere Kitman knows, and a caller's own `deliversInto` never stands.
      const other = yield* run(start('release', undefined, { branch: 'topic/x', deliversInto: 'master' }))

      expect(other.inputJson).not.toHaveProperty('deliversInto')
      yield* done(other.id)

      // A landing Run is told where its `source` delivers, as one given it as `branch` is.
      const landing = yield* run(start('land', undefined, { source: 'release/0.16-m1', deliversInto: 'x' }))

      expect(landing.inputJson).toMatchObject({ source: 'release/0.16-m1', deliversInto: 'release/0.16' })
      yield* done(landing.id)

      const landingOther = yield* run(start('land', undefined, { source: 'topic/x', deliversInto: 'master' }))

      expect(landingOther.inputJson).not.toHaveProperty('deliversInto')
      yield* done(landingOther.id)

      // A Run given no branch, which starts from its Task's Milestone branch, is told where that branch delivers too.
      const fromTask = yield* run(start('release', inMilestone, { land: true }))

      expect(fromTask.baseBranch).toBe('release/0.16-m1')
      expect(fromTask.inputJson).toMatchObject({ land: true, deliversInto: 'release/0.16' })
    })
  )

  it.effect("starts a plan for a Mission from the Mission's target branch, or tells it what took its place", () =>
    Effect.gen(function* () {
      const { workspaceId, actor, repoBindingId, newTask, start } = yield* workspace('Plan for a Mission')
      const missionBranch = 'integration/decision-inbox'

      const { missionId, unnamed, own } = yield* run(
        Effect.gen(function* () {
          const triggers = yield* ReleaseTriggers
          const mission = yield* (yield* ProjectCommands).create({ workspaceId, actor, name: 'Decision inbox' })

          yield* triggers.setTargetBranch(workspaceId, mission.id, missionBranch)

          const own = yield* newTask('Names its own')

          yield* Effect.flatMap(KitmanDb, db =>
            db.update(tasks).set({ targetBranch: 'release/1.x' }).where(eq(tasks.id, own.id))
          )

          return { missionId: mission.id, unnamed: yield* newTask('Names none'), own }
        })
      )

      const planned = (input: Record<string, JsonValue>, task?: Task) =>
        run(start('plan', task, { missionId, ...input }))

      const forMission = yield* planned({ missionBranchUnused: { branch: 'x', layer: 'input' } })

      expect(forMission).toMatchObject({ baseBranch: missionBranch, baseBranchLayer: 'mission' })
      expect(forMission.inputJson).toMatchObject({ targetBranch: missionBranch })
      expect(forMission.inputJson).not.toHaveProperty('missionBranchUnused')

      expect(yield* planned({}, unnamed)).toMatchObject({ baseBranch: missionBranch, baseBranchLayer: 'mission' })

      const given = yield* planned({ branch: 'develop' })

      expect(given.baseBranch).toBe('develop')
      expect(given.inputJson).toMatchObject({ missionBranchUnused: { branch: missionBranch, layer: 'input' } })
      expect(given.inputJson).not.toHaveProperty('targetBranch')

      const ofTask = yield* planned({}, own)

      expect(ofTask.baseBranch).toBe('release/1.x')
      expect(ofTask.inputJson).toMatchObject({ missionBranchUnused: { branch: missionBranch, layer: 'task' } })

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.update(repoBindings).set({ provider: 'generic_git' }).where(eq(repoBindings.id, repoBindingId))
        )
      )

      const plain = yield* planned({})

      expect(plain.baseBranch).toBeNull()
      expect(plain.inputJson).toMatchObject({ missionBranchUnused: { branch: missionBranch, layer: 'default' } })

      // One the requester cannot read stays unnamed.
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.update(missions).set({ visibility: 'private' }).where(eq(missions.id, missionId))
        )
      )
      yield* run(
        Effect.flatMap(KitmanDb, db => db.delete(missionMembers).where(eq(missionMembers.missionId, missionId)))
      )

      expect((yield* planned({})).inputJson).not.toHaveProperty('missionBranchUnused')
    })
  )

  it.effect("answers a reused Milestone branch from the Run's own Task, else from open, visible Projects alone", () =>
    Effect.gen(function* () {
      const { workspaceId, actor, newTask, start } = yield* workspace('Reused Milestone branch')

      const release = (name: string, branch: string) =>
        run(
          Effect.gen(function* () {
            const triggers = yield* ReleaseTriggers
            const commands = yield* ProjectCommands
            const project = yield* commands.create({ workspaceId, actor, name })
            const added = yield* commands.addMilestone({ workspaceId, projectId: project.id, actor, name: 'M1' })
            const [milestone] = added.milestones

            if (milestone === undefined) return yield* Effect.die('no Milestone')

            yield* triggers.setTargetBranch(workspaceId, project.id, branch)
            yield* triggers.setMilestoneTargetBranch(workspaceId, project.id, milestone.id, 'm1')

            const task = yield* newTask(`In ${name}`, { projectId: project.id, milestoneId: milestone.id })

            return { project, task }
          })
        )

      const setProject = (projectId: string, values: Partial<typeof projects.$inferInsert>) =>
        run(Effect.flatMap(KitmanDb, db => db.update(projects).set(values).where(eq(projects.id, projectId))))

      const done = (runId: string) =>
        run(Effect.flatMap(KitmanDb, db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, runId))))

      const older = yield* release('0.15.0', 'release/0.15')
      const newer = yield* release('0.16.0', 'release/0.16')
      const secret = yield* release('0.17.0', 'release/0.17')

      yield* setProject(secret.project.id, { visibility: 'private' })

      // The Run's own Task says which Milestone it means.
      const ofTask = yield* run(start('release', newer.task, { branch: 'm1' }))

      expect(ofTask.inputJson).toMatchObject({ branch: 'm1', deliversInto: 'release/0.16' })
      yield* done(ofTask.id)

      // Two open Projects disagree, so a Run with no Task is told nothing.
      const ambiguous = yield* run(start('release', undefined, { branch: 'm1' }))

      expect(ambiguous.inputJson).not.toHaveProperty('deliversInto')
      yield* done(ambiguous.id)

      // A completed Project and a private one no longer count.
      yield* setProject(older.project.id, { status: 'completed' })

      const settled = yield* run(start('release', undefined, { branch: 'm1' }))

      expect(settled.inputJson).toMatchObject({ branch: 'm1', deliversInto: 'release/0.16' })
      yield* done(settled.id)

      // A Project whose work is in another repository does not count either.
      const elsewhere = `${workspaceId}-elsewhere`
      const now = toDate(wallClockMillis())

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.gen(function* () {
            yield* db.insert(repoBindings).values({
              id: elsewhere,
              workspaceId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: workspaceId,
              name: 'elsewhere',
              defaultTargetBranch: 'master',
              createdAt: now,
              updatedAt: now
            })
            yield* db.update(tasks).set({ repoBindingId: elsewhere }).where(eq(tasks.id, newer.task.id))
          })
        )
      )

      const other = yield* run(start('release', undefined, { branch: 'm1' }))

      expect(other.inputJson).not.toHaveProperty('deliversInto')
    })
  )
})
