import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import type { JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  changeRequests,
  events,
  members,
  organizations,
  repoBindings,
  runs,
  tasks,
  teamDeliverySettings,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { ProjectCommands, TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { UserId, type Actor, type ProjectId, type Task, type TaskId } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, asc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { DeliveryTargets, DeliveryTargetsLive } from './delivery-target'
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
    NotificationsPgLive,
    TasksLive.pipe(Layer.provide(admission))
  ).pipe(Layer.provideMerge(client))
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

/** A Loop's manifest whose Input declares where its delivery lands, as Build, Shepherd and Land epic do. */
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
        ['release', delivering('release', { projectId: { type: 'string' } }, { checkout: 'read' })]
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

      const newTask = (title: string, place: { readonly parentId?: TaskId; readonly projectId?: ProjectId } = {}) =>
        Effect.flatMap(TaskCommands, commands =>
          commands.create({ workspaceId, teamId: team.id, title, origin: { kind: 'manual' }, actor, ...place })
        )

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
        { openedBy = 'shepherd', merge = true }: { readonly openedBy?: string; readonly merge?: boolean } = {}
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
          const inherited = yield* targets.project(workspaceId, project.id, team.id)

          yield* targets.setTeam(workspaceId, team.id, 'default_branch')
          const ofTeam = yield* targets.project(workspaceId, project.id, team.id)
          const own = yield* targets.setProject(workspaceId, project.id, 'epic_branch')
          const resolved = yield* targets.project(workspaceId, project.id, team.id)
          const reset = yield* targets.setWorkspace(workspaceId, null)

          return { before, inherited, ofTeam, own, resolved, reset }
        })
      )

      expect(settings.before).toEqual({ target: null, resolved: { target: 'default_branch', layer: 'workspace' } })
      expect(settings.inherited.resolved).toEqual({ target: 'epic_branch', layer: 'workspace' })
      expect(settings.ofTeam.resolved).toEqual({ target: 'default_branch', layer: 'team' })
      expect(settings.own).toEqual({ target: 'epic_branch', resolved: { target: 'epic_branch', layer: 'project' } })
      expect(settings.resolved.resolved).toEqual({ target: 'epic_branch', layer: 'project' })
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

            yield* (yield* DeliveryTargets).setProject(workspaceId, project.id, 'epic_branch')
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
        const fromProject = { target: 'epic_branch', layer: 'project' }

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

        // Shepherd's Land epic syncs the epic branch and waits on the second sub-task.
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

        // The busy branch refused epic.ready's Land epic, so the second sub-task's Shepherd calls it again once the
        // first landing ends; it sees every sub-task done and works on the epic branch as the forge has it.
        expect(yield* runsOf('land-epic', epic)).toHaveLength(1)
        expect(yield* run(Effect.flip(start('land-epic', epic)))).toMatchObject({ code: 'task_branch_busy' })
        yield* finishRun(early)

        const landing = yield* run(start('land-epic', epic))

        expect(landing.branch).toBe(epicBranch)
        expect(landing.baseBranch).toBeNull()
        expect(landing.headRevision).toBe(`origin/${epicBranch}`)
        expect(landing.inputJson).toMatchObject({ deliversTo: fromProject, epic: { subTasksDone: true, done: false } })

        // A Shepherd calling Land epic now is told the epic is landing already, so it leaves the landing to that Run.
        expect(yield* run(Effect.flip(start('land-epic', epic)))).toMatchObject({ code: 'epic_landing' })

        // Once it opens the epic's ChangeRequest a Shepherd's call would continue that, and is told the same.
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
        const release = yield* run(start('release', undefined, { projectId: String(Object(due?.data).projectId) }))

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

  it.effect("starts a Build on the epic on its own branch, not on a sub-task's ChangeRequest that names it", () =>
    Effect.gen(function* () {
      const { workspaceId, actor, newTask, start, openChangeRequest } = yield* workspace('Continuation')

      const { epic, sub } = yield* run(
        Effect.gen(function* () {
          const project = yield* (yield* ProjectCommands).create({ workspaceId, actor, name: '0.13.0' })

          yield* (yield* DeliveryTargets).setProject(workspaceId, project.id, 'epic_branch')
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
      expect(epicBuild.inputJson).not.toHaveProperty('continuing')

      // The sub-task's own next Build still continues it.
      yield* run(
        Effect.flatMap(KitmanDb, db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, subBuild.id)))
      )
      expect((yield* run(start('build', sub))).inputJson).toMatchObject({ continuing: { branch: subBuild.branch } })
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

          yield* (yield* DeliveryTargets).setProject(workspaceId, project.id, 'epic_branch')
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

            yield* (yield* DeliveryTargets).setProject(workspaceId, project.id, 'epic_branch')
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

          yield* (yield* DeliveryTargets).setProject(workspaceId, project.id, 'epic_branch')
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
})
