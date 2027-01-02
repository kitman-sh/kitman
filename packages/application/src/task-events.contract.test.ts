import { PgClient } from '@effect/sql-pg'
import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { isJsonObject } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  changeRequests,
  changeRequestTasks,
  eventLoopStarts,
  events,
  loopInputDefaults,
  members,
  organizations,
  missionMembers as projectMembers,
  missions as projects,
  repoBindings,
  teamMembers,
  runs,
  tasks as taskRows,
  releaseCommits,
  releases,
  teamDeliverySettings,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import {
  LabelCommands,
  MissionCommands as ProjectCommands,
  TaskCommands,
  TeamCommands
} from '@kitman/tasks/application'
import { TaskId, UserId, type Actor, type MilestoneId, type Team } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { asc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { runHeaderOf } from './run-header'
import { TaskEventAdmissionLive } from './task-events'

const admin: Actor = { type: 'system', id: 'contract-test' }

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `task-events-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const admission = TaskEventAdmissionLive.pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

const runtime = ManagedRuntime.make(
  Layer.mergeAll(database, TasksLive.pipe(Layer.provide(admission))).pipe(Layer.provideMerge(client))
)

type Services =
  | Layer.Success<typeof database>
  | TaskCommands
  | TeamCommands
  | LabelCommands
  | ProjectCommands
  | PgClient.PgClient

const run = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

/** A Workspace with a Team, the Loop owner Olga and Ada and Bob in it, and a first Team. */
const workspace = (name: string) =>
  run(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const workspaceId = `${id}-${name}`
      const [olga, ada, bob] = ['olga', 'ada', 'bob'].map(person => UserId.make(`${workspaceId}-${person}`))
      const now = toDate(wallClockMillis())

      if (olga === undefined || ada === undefined || bob === undefined) return yield* Effect.die('no people')

      yield* db.insert(organizations).values({ id: workspaceId, name, slug: workspaceId, createdAt: now })

      for (const person of [olga, ada, bob]) {
        yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.com` })
        yield* db
          .insert(members)
          .values({ id: `${person}-member`, organizationId: workspaceId, userId: person, createdAt: now })
      }

      const as = (person: UserId): Actor => ({ type: 'human', id: person })
      const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor: as(ada) })

      return { workspaceId, olga, ada, bob, as, team }
    })
  )

const eventsOf = (workspaceId: string) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      db
        .select({ eventType: events.eventType, teamId: events.teamId, data: events.payloadJson })
        .from(events)
        .where(eq(events.workspaceId, workspaceId))
        .orderBy(asc(events.occurredAt), asc(events.createdAt), asc(events.id))
    )
  )

const runsOf = (workspaceId: string) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      db.select().from(runs).where(eq(runs.workspaceId, workspaceId)).orderBy(asc(runs.createdAt), asc(runs.id))
    )
  )

/** A Run's header as `person` reads it. */
const headerAs = (person: UserId, started: typeof runs.$inferSelect) =>
  run(Effect.flatMap(KitmanDb, db => runHeaderOf(db, started)).pipe(Effect.provideService(TeamReader, { person })))

contract('Task Events reach Event admission on Postgres', () => {
  afterAll(() => runtime.dispose())

  it.effect('admits each Task Event in the transaction of its change, with the Task’s Team', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, bob, as, team } = yield* workspace('Admitted')

      const task = yield* run(
        Effect.gen(function* () {
          const commands = yield* TaskCommands
          const actor = as(ada)
          const label = yield* (yield* LabelCommands).create({ actor: admin, workspaceId, name: 'agent' })

          const task = yield* commands.create({
            workspaceId,
            teamId: team.id,
            title: 'Placed',
            origin: { kind: 'manual' },
            actor
          })

          const todo = team.states.find(state => state.name === 'Todo')

          if (todo === undefined) return yield* Effect.die('no Todo')
          yield* commands.changeState({ workspaceId, taskId: task.id, stateId: todo.id, actor })
          yield* commands.addLabels({ workspaceId, taskId: task.id, labelIds: [label.id], actor })
          yield* commands.assign({ workspaceId, taskId: task.id, assigneeId: bob, actor })
          yield* commands.edit({ workspaceId, taskId: task.id, title: 'Placed again', actor })

          return task
        })
      )

      const admitted = yield* eventsOf(workspaceId)

      expect(admitted.map(event => [event.eventType, event.teamId])).toEqual([
        ['task.created', team.id],
        ['task.state_changed', team.id],
        ['task.labeled', team.id],
        ['task.assigned', team.id]
      ])
      expect(admitted[0]?.data).toMatchObject({
        taskId: task.id,
        key: task.key,
        teamId: team.id,
        stateCategory: 'backlog'
      })
      expect(admitted[1]?.data).toMatchObject({ taskId: task.id, stateCategory: 'unstarted' })
      expect(admitted[2]?.data).toMatchObject({ taskId: task.id, labelName: 'agent' })
      expect(admitted[3]?.data).toMatchObject({ taskId: task.id, assigneeId: bob })

      yield* run(
        Effect.flatMap(PgClient.PgClient, sql =>
          sql.withTransaction(
            Effect.andThen(
              Effect.flatMap(TaskCommands, commands =>
                commands.create({
                  workspaceId,
                  teamId: team.id,
                  title: 'Rolled back',
                  origin: { kind: 'manual' },
                  actor: as(ada)
                })
              ),
              Effect.fail('rolled back')
            )
          )
        ).pipe(Effect.ignore)
      )

      expect(yield* eventsOf(workspaceId)).toHaveLength(4)
    })
  )

  it.effect('starts a Loop whose When Clause names task.labeled with the Task, its assignee owning the Run', () =>
    Effect.gen(function* () {
      const { workspaceId, olga, ada, bob, as, team } = yield* workspace('Labeled')
      const loopSlug = `${id}-commenter`

      yield* run(
        deployedLoop({
          workspaceId,
          digest: digestSha256(`${id}:commenter`, 'hex'),
          loopSlug,
          manifest: {
            id: loopSlug,
            capabilities: [],
            checkout: 'none',
            input: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] },
            when: [{ event: 'task.labeled', filter: { labelName: 'agent' }, input: { taskId: 'taskId' } }]
          },
          bundle: 'c',
          deployedForUserId: olga
        })
      )

      const { owned, unowned } = yield* run(
        Effect.gen(function* () {
          const commands = yield* TaskCommands
          const actor = as(ada)
          const label = yield* (yield* LabelCommands).create({ actor: admin, workspaceId, name: 'agent' })

          const owned = yield* commands.create({
            workspaceId,
            teamId: team.id,
            title: 'Owned',
            assigneeId: bob,
            origin: { kind: 'manual' },
            actor
          })

          const unowned = yield* commands.create({
            workspaceId,
            teamId: team.id,
            title: 'Unowned',
            origin: { kind: 'manual' },
            actor
          })

          for (const task of [owned, unowned])
            yield* commands.addLabels({ workspaceId, taskId: task.id, labelIds: [label.id], actor })

          return { owned, unowned }
        })
      )

      const started = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({
              taskId: runs.taskId,
              loopId: runs.loopId,
              inputJson: runs.inputJson,
              triggerJson: runs.triggerJson
            })
            .from(runs)
            .where(eq(runs.workspaceId, workspaceId))
        )
      )

      const ownerOf = (taskId: string) =>
        started.find(row => row.taskId === taskId)?.triggerJson.metadata.requestedByUserId

      expect(started.map(row => `${row.taskId} ${row.loopId}`).toSorted()).toEqual(
        [`${owned.id} ${loopSlug}`, `${unowned.id} ${loopSlug}`].toSorted()
      )
      expect(started.find(row => row.taskId === owned.id)?.inputJson).toEqual({ taskId: owned.id })
      expect(ownerOf(owned.id)).toBe(bob)
      expect(ownerOf(unowned.id)).toBe(olga)
    })
  )

  it.effect('starts a Loop whose When Clause names task.entered_triage, and admits leaving Triage', () =>
    Effect.gen(function* () {
      const { workspaceId, olga, ada, bob, as, team } = yield* workspace('Triaged')
      const loopSlug = `${id}-triager`

      yield* run(
        deployedLoop({
          workspaceId,
          digest: digestSha256(`${id}:triager`, 'hex'),
          loopSlug,
          manifest: {
            id: loopSlug,
            capabilities: [],
            checkout: 'none',
            input: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] },
            when: [{ event: 'task.entered_triage', input: { taskId: 'taskId' } }]
          },
          bundle: 'c',
          deployedForUserId: olga
        })
      )

      const requested = yield* run(
        Effect.gen(function* () {
          const commands = yield* TaskCommands

          const requested = yield* commands.create({
            workspaceId,
            teamId: team.id,
            title: 'From outside',
            origin: { kind: 'manual' },
            actor: as(bob)
          })

          yield* commands.create({
            workspaceId,
            teamId: team.id,
            title: 'Own',
            origin: { kind: 'manual' },
            actor: as(ada)
          })
          yield* commands.accept({ workspaceId, taskId: requested.id, actor: as(ada) })

          return requested
        })
      )

      const started = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.select({ taskId: runs.taskId, loopId: runs.loopId }).from(runs).where(eq(runs.workspaceId, workspaceId))
        )
      )

      expect(started).toEqual([{ taskId: requested.id, loopId: loopSlug }])
      expect((yield* eventsOf(workspaceId)).map(event => event.eventType)).toEqual([
        'task.created',
        'task.entered_triage',
        'task.created',
        'task.state_changed',
        'task.left_triage'
      ])
      expect((yield* eventsOf(workspaceId))[1]?.data).toMatchObject({
        taskId: requested.id,
        triageReason: 'non_member'
      })
    })
  )

  it.effect('admits a move to another Team as a state change, and entering that Team’s Triage', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, bob, as, team } = yield* workspace('Moved')

      const { task, other } = yield* run(
        Effect.gen(function* () {
          const commands = yield* TaskCommands

          const other = yield* (yield* TeamCommands).create({
            workspaceId,
            name: 'Operations',
            creator: bob,
            actor: as(bob)
          })

          const task = yield* commands.create({
            workspaceId,
            teamId: team.id,
            title: 'Misfiled',
            origin: { kind: 'manual' },
            actor: as(ada)
          })

          return {
            task,
            other: yield* commands.moveToTeam({ workspaceId, taskId: task.id, teamId: other.id, actor: as(ada) })
          }
        })
      )

      const admitted = yield* eventsOf(workspaceId)

      expect(admitted.map(event => event.eventType)).toEqual([
        'task.created',
        'task.state_changed',
        'task.entered_triage'
      ])
      expect(admitted[1]?.data).toMatchObject({
        taskId: task.id,
        key: other.key,
        teamId: other.teamId,
        fromStateId: task.stateId,
        toStateId: other.stateId,
        previousCategory: task.stateCategory,
        stateCategory: other.stateCategory
      })
    })
  )
  it.effect(
    'records release.due once a Milestone or its Project closes under the Project’s trigger, and starts Release on it',
    () =>
      Effect.gen(function* () {
        const { workspaceId, olga, ada, as, team } = yield* workspace('Released')
        const loopSlug = `${id}-release`

        yield* run(
          deployedLoop({
            workspaceId,
            digest: digestSha256(`${id}:release`, 'hex'),
            loopSlug,
            manifest: {
              id: loopSlug,
              capabilities: [],
              checkout: 'none',
              input: {
                type: 'object',
                properties: {
                  closesMission: { type: 'boolean' },
                  releaseScope: { type: 'object' },
                  releaseTrigger: { type: 'string' }
                }
              },
              when: [
                {
                  name: 'milestone',
                  event: 'release.due',
                  filter: { closesMission: false },
                  input: { closesMission: 'closesMission', releaseScope: 'releaseScope' }
                },
                {
                  name: 'mission',
                  event: 'release.due',
                  filter: { closesMission: true },
                  input: { closesMission: 'closesMission', releaseScope: 'releaseScope' }
                }
              ]
            },
            bundle: 'r',
            deployedForUserId: olga
          })
        )

        const { tasks, project } = yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const commands = yield* TaskCommands
            const projectCommands = yield* ProjectCommands
            const actor = as(ada)
            const created = yield* projectCommands.create({ workspaceId, actor, name: '0.11.0' })
            const projectId = created.id

            yield* projectCommands.update({ workspaceId, projectId, actor, plannedVersion: '0.11.0' })

            yield* projectCommands.addMilestone({ workspaceId, projectId, actor, name: 'First' })
            const planned = yield* projectCommands.addMilestone({ workspaceId, projectId, actor, name: 'Second' })
            const [first, second] = planned.milestones

            if (first === undefined || second === undefined) return yield* Effect.die('no Milestones')

            // The Team releases per Milestone; the Project inherits it.
            yield* db
              .insert(teamDeliverySettings)
              .values({ teamId: team.id, workspaceId, releaseTrigger: 'milestone' })
              .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { releaseTrigger: 'milestone' } })

            const tasks = []

            for (const [title, milestone] of [
              ['One', first],
              ['Two', first],
              ['Dropped', first],
              ['Three', second]
            ] as const) {
              const task = yield* commands.create({
                workspaceId,
                teamId: team.id,
                title,
                origin: { kind: 'manual' },
                actor
              })

              yield* commands.plan({ workspaceId, taskId: task.id, projectId, milestoneId: milestone.id, actor })
              tasks.push(task)
            }

            return { tasks, project: created }
          })
        )

        const stateNamed = (name: string) => {
          const state = team.states.find(candidate => candidate.name === name)

          if (state === undefined) throw new Error(`no ${name}`)

          return state.id
        }

        const move = (index: number, state: string) =>
          run(
            Effect.flatMap(TaskCommands, commands =>
              commands.changeState({
                workspaceId,
                taskId: tasks[index]?.id ?? TaskId.make('missing'),
                stateId: stateNamed(state),
                actor: as(ada)
              })
            )
          )

        const due = () =>
          Effect.map(eventsOf(workspaceId), admitted => admitted.filter(event => event.eventType === 'release.due'))

        yield* move(0, 'Done')
        expect(yield* due()).toEqual([])

        // A canceled Task does not hold the Milestone open.
        yield* move(2, 'Canceled')
        yield* move(1, 'Done')

        const [candidate] = yield* due()

        expect(candidate?.data).toMatchObject({
          closesMission: false,
          releaseWhen: { trigger: 'milestone', layer: 'team' },
          releaseScope: {
            kind: 'milestone',
            missionId: project.id,
            missionName: '0.11.0',
            milestoneName: 'First',
            // With the Outcome its Task Type gives and its labels, which the Bump Policy reads.
            tasks: [
              { id: tasks[0]?.id, title: 'One', outcome: 'feature', labels: [] },
              { id: tasks[1]?.id, title: 'Two', outcome: 'feature', labels: [] }
            ]
          }
        })

        // Release's Version Scheme picks the version from the repository's tags, which Kitman never reads.
        expect(candidate?.data).not.toHaveProperty('tag')
        expect(candidate?.data).not.toHaveProperty('version')

        // Reopening and closing again does not release the Milestone twice.
        yield* move(1, 'Todo')
        yield* move(1, 'Done')
        expect(yield* due()).toHaveLength(1)

        yield* move(3, 'Done')

        const [, final] = yield* due()

        expect(final?.data).toMatchObject({
          closesMission: true,
          releaseScope: { kind: 'milestone', milestoneName: 'Second', tasks: [{ id: tasks[3]?.id }] }
        })

        const started = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ input: runs.inputJson, context: runs.contextJson })
              .from(runs)
              .where(eq(runs.workspaceId, workspaceId))
              .orderBy(asc(runs.createdAt), asc(runs.id))
          )
        )

        // One Run for each release.due, by the When Clause named for what closed.
        expect(started.map(entry => entry.input)).toMatchObject([{ closesMission: false }, { closesMission: true }])
        expect(started.map(entry => entry.context?.startedBy)).toMatchObject([
          { kind: 'event', type: 'release.due', whenClause: 'milestone' },
          { kind: 'event', type: 'release.due', whenClause: 'mission' }
        ])
        expect(started.map(entry => entry.context?.releaseTrigger)).toEqual([
          { trigger: 'milestone', layer: 'team' },
          { trigger: 'milestone', layer: 'team' }
        ])
      })
  )

  it.effect('records no release.due while the Project releases on each merge', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, as, team } = yield* workspace('PerMerge')

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const commands = yield* TaskCommands
          const actor = as(ada)
          const created = yield* (yield* ProjectCommands).create({ workspaceId, actor, name: '1.0.0' })

          yield* db
            .insert(teamDeliverySettings)
            .values({ teamId: team.id, workspaceId, releaseTrigger: 'mission' })
            .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { releaseTrigger: 'mission' } })
          yield* db.update(projects).set({ releaseTrigger: 'merge' }).where(eq(projects.id, created.id))

          const task = yield* commands.create({
            workspaceId,
            teamId: team.id,
            title: 'Only',
            origin: { kind: 'manual' },
            actor
          })

          yield* commands.plan({ workspaceId, taskId: task.id, projectId: created.id, actor })

          const done = team.states.find(state => state.name === 'Done')

          if (done === undefined) return yield* Effect.die('no Done')
          yield* commands.changeState({ workspaceId, taskId: task.id, stateId: done.id, actor })
        })
      )

      expect((yield* eventsOf(workspaceId)).filter(event => event.eventType === 'release.due')).toEqual([])
    })
  )

  it.effect('records the Mission-close release.due once every Task but its open gate Task is done', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, as, team } = yield* workspace('GateOpen')

      const work = yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const commands = yield* TaskCommands
          const missionCommands = yield* ProjectCommands
          const actor = as(ada)
          const created = yield* missionCommands.create({ workspaceId, actor, name: '1.0.0' })

          yield* db
            .insert(teamDeliverySettings)
            .values({ teamId: team.id, workspaceId, releaseTrigger: 'mission' })
            .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { releaseTrigger: 'mission' } })

          const [work, gate] = yield* Effect.forEach(['Build it', 'Prove it'], title =>
            Effect.flatMap(
              commands.create({ workspaceId, teamId: team.id, title, origin: { kind: 'manual' }, actor }),
              task => commands.plan({ workspaceId, taskId: task.id, projectId: created.id, actor })
            )
          )

          if (work === undefined || gate === undefined) return yield* Effect.die('no Tasks')

          yield* missionCommands.update({ workspaceId, projectId: created.id, actor, gateTaskId: gate.id })

          return { work, missionId: created.id }
        })
      )

      const done = team.states.find(state => state.name === 'Done')

      if (done === undefined) return yield* Effect.die('no Done')

      yield* run(
        Effect.flatMap(TaskCommands, commands =>
          commands.changeState({ workspaceId, taskId: work.work.id, stateId: done.id, actor: as(ada) })
        )
      )

      const due = (yield* eventsOf(workspaceId)).filter(event => event.eventType === 'release.due')

      expect(due).toHaveLength(1)
      expect(due[0]?.data).toMatchObject({
        closesMission: true,
        releaseScope: { kind: 'mission', missionId: work.missionId, tasks: [{ id: work.work.id }] }
      })
    })
  )

  it.effect('records no release.due for a closed Milestone or Project while its Team releases by hand', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, as, team } = yield* workspace('Manual')

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const commands = yield* TaskCommands
          const actor = as(ada)
          const created = yield* (yield* ProjectCommands).create({ workspaceId, actor, name: '1.0.0' })

          const planned = yield* (yield* ProjectCommands).addMilestone({
            workspaceId,
            projectId: created.id,
            actor,
            name: 'Only'
          })

          const [milestone] = planned.milestones

          if (milestone === undefined) return yield* Effect.die('no Milestone')

          yield* db
            .insert(teamDeliverySettings)
            .values({ teamId: team.id, workspaceId, releaseTrigger: 'manual' })
            .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { releaseTrigger: 'manual' } })

          const task = yield* commands.create({
            workspaceId,
            teamId: team.id,
            title: 'Only',
            origin: { kind: 'manual' },
            actor
          })

          yield* commands.plan({
            workspaceId,
            taskId: task.id,
            projectId: created.id,
            milestoneId: milestone.id,
            actor
          })

          const done = team.states.find(state => state.name === 'Done')

          if (done === undefined) return yield* Effect.die('no Done')
          yield* commands.changeState({ workspaceId, taskId: task.id, stateId: done.id, actor })
        })
      )

      expect((yield* eventsOf(workspaceId)).filter(event => event.eventType === 'release.due')).toEqual([])
    })
  )

  it.effect('a Release that moves a Task closes no scope, so starts no other Release', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, as, team } = yield* workspace('Shipped')

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const commands = yield* TaskCommands
          const actor = as(ada)

          const withReleased = yield* (yield* TeamCommands).addState({
            workspaceId,
            teamId: team.id,
            actor,
            name: 'Released',
            category: 'completed',
            color: '#6366f1'
          })

          const stateNamed = (name: string) => withReleased.states.find(state => state.name === name)?.id
          const [started, done, released] = ['In Progress', 'Done', 'Released'].map(stateNamed)

          if (started === undefined || done === undefined || released === undefined)
            return yield* Effect.die('a state is missing')

          yield* db
            .insert(teamDeliverySettings)
            .values({ teamId: team.id, workspaceId, releaseTrigger: 'mission' })
            .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { releaseTrigger: 'mission' } })

          for (const [name, before] of [
            ['1.1.0', done],
            ['1.2.0', started]
          ] as const) {
            const { id: projectId } = yield* (yield* ProjectCommands).create({ workspaceId, actor, name })

            const { id: taskId } = yield* commands.create({
              workspaceId,
              teamId: team.id,
              title: name,
              origin: { kind: 'manual' },
              actor
            })

            yield* commands.changeState({ workspaceId, taskId, stateId: before, actor })
            yield* commands.plan({ workspaceId, taskId, projectId, actor })
            yield* commands.changeState({
              workspaceId,
              taskId,
              stateId: released,
              actor,
              cause: { kind: 'release', releaseId: `release-${name}`, milestone: 'released' }
            })
          }
        })
      )

      expect((yield* eventsOf(workspaceId)).filter(event => event.eventType === 'release.due')).toEqual([])
    })
  )

  const releaseDueInput = {
    closesMission: 'closesMission',
    releaseScope: 'releaseScope',
    repoBindingId: 'repoBindingId'
  }

  const releaseClauses = [
    { name: 'milestone', event: 'release.due', filter: { closesMission: false }, input: releaseDueInput },
    { name: 'mission', event: 'release.due', filter: { closesMission: true }, input: releaseDueInput }
  ]

  // A Release built before release.due said what closed: one clause, given the release candidate as `candidate`.
  const legacyReleaseClauses = [
    {
      event: 'release.due',
      input: {
        version: 'version',
        candidate: 'candidate',
        releaseScope: 'releaseScope',
        repoBindingId: 'repoBindingId'
      }
    }
  ]

  /** A Project named and planned 0.11.0 with Milestones First and Second, and a Release Loop for `release.due`. */
  const releasing = (
    name: string,
    manifest: { readonly checkout: 'none' | 'read'; readonly legacy?: boolean } = { checkout: 'none' }
  ) =>
    Effect.gen(function* () {
      const people = yield* workspace(name)
      const { workspaceId, olga, ada, as } = people
      const loopSlug = `${id}-${name}-release`

      yield* run(
        deployedLoop({
          workspaceId,
          digest: digestSha256(`${id}:${name}:release`, 'hex'),
          loopSlug,
          manifest: {
            id: loopSlug,
            capabilities: [],
            output: { type: 'object', properties: { releaseWhen: { type: 'object' } } },
            checkout: manifest.checkout,
            input: {
              type: 'object',
              properties: {
                closesMission: { type: 'boolean' },
                version: { type: 'string' },
                candidate: { type: 'boolean' },
                repoBindingId: { type: 'string' },
                releaseScope: { type: 'object' },
                releaseTrigger: { type: 'string' }
              }
            },
            when: manifest.legacy === true ? legacyReleaseClauses : releaseClauses
          },
          bundle: 'r',
          deployedForUserId: olga
        })
      )

      const planned = yield* run(
        Effect.gen(function* () {
          const projectCommands = yield* ProjectCommands
          const actor = as(ada)
          const created = yield* projectCommands.create({ workspaceId, actor, name: '0.11.0' })

          yield* projectCommands.update({ workspaceId, projectId: created.id, actor, plannedVersion: '0.11.0' })
          yield* projectCommands.addMilestone({ workspaceId, projectId: created.id, actor, name: 'First' })

          const { milestones } = yield* projectCommands.addMilestone({
            workspaceId,
            projectId: created.id,
            actor,
            name: 'Second'
          })

          const [first, second] = milestones

          if (first === undefined || second === undefined) return yield* Effect.die('no Milestones')

          return { missionId: created.id, first: first.id, second: second.id }
        })
      )

      const add = (
        team: Team,
        title: string,
        milestoneId: MilestoneId | undefined,
        by = ada,
        projectId = planned.missionId
      ) =>
        run(
          Effect.gen(function* () {
            const commands = yield* TaskCommands

            const task = yield* commands.create({
              workspaceId,
              teamId: team.id,
              title,
              origin: { kind: 'manual' },
              actor: as(by)
            })

            yield* commands.plan({
              workspaceId,
              taskId: task.id,
              projectId,
              ...(milestoneId === undefined ? undefined : { milestoneId }),
              actor: as(by)
            })

            return task
          })
        )

      const stateOf = (team: Team, name: string) => {
        const state = team.states.find(candidate => candidate.name === name)

        if (state === undefined) throw new Error(`no ${name}`)

        return state.id
      }

      const move = (team: Team, taskId: TaskId, state: string, by = ada) =>
        Effect.flatMap(TaskCommands, commands =>
          commands.changeState({ workspaceId, taskId, stateId: stateOf(team, state), actor: as(by) })
        )

      const due = () =>
        Effect.map(eventsOf(workspaceId), admitted => admitted.filter(event => event.eventType === 'release.due'))

      const trigger = (team: Team, releaseTrigger: 'milestone' | 'mission') =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db
              .insert(teamDeliverySettings)
              .values({ teamId: team.id, workspaceId, releaseTrigger })
              .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { releaseTrigger } })
          )
        )

      return { ...people, ...planned, add, stateOf, move, due, trigger }
    })

  it.effect(
    'releases the Project’s close once canceled and duplicate Tasks are all that is left of its last Milestone',
    () =>
      Effect.gen(function* () {
        const { team, first, second, add, move, due, trigger } = yield* releasing('LastDropped')

        yield* trigger(team, 'milestone')

        const one = yield* add(team, 'One', first)
        const two = yield* add(team, 'Two', second)
        const three = yield* add(team, 'Three', second)

        yield* run(move(team, one.id, 'Done'))
        expect((yield* due()).map(event => event.data)).toMatchObject([{ closesMission: false }])

        yield* run(move(team, two.id, 'Canceled'))
        yield* run(move(team, three.id, 'Duplicate'))

        const [, final] = yield* due()

        expect(final?.data).toMatchObject({
          milestoneId: second,
          closesMission: true,
          releaseScope: { kind: 'mission', missionName: '0.11.0', tasks: [{ id: one.id, title: 'One' }] }
        })
        expect(yield* due()).toHaveLength(2)
      })
  )

  it.effect('releases a Project with no Milestones once, at its close, under the milestone trigger', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, as, team, add, move, due, trigger } = yield* releasing('NoMilestones')

      const releaseRuns = () =>
        Effect.map(runsOf(workspaceId), started =>
          started.map(entry => ({ input: entry.inputJson, whenClause: entry.contextJson?.startedBy }))
        )

      yield* trigger(team, 'milestone')

      const bare = yield* run(
        Effect.flatMap(ProjectCommands, commands =>
          commands.create({ workspaceId, actor: as(ada), name: 'Release flows' })
        )
      )

      const one = yield* add(team, 'One', undefined, ada, bare.id)
      const two = yield* add(team, 'Two', undefined, ada, bare.id)

      yield* run(move(team, one.id, 'Done'))
      expect(yield* due()).toHaveLength(0)
      expect(yield* releaseRuns()).toEqual([])

      yield* run(move(team, two.id, 'Done'))

      const released = yield* due()

      expect(released.map(event => event.data)).toMatchObject([
        {
          missionId: bare.id,
          closesMission: true,
          releaseWhen: { trigger: 'milestone', layer: 'team' },
          releaseScope: {
            kind: 'mission',
            missionName: 'Release flows',
            tasks: [{ id: one.id }, { id: two.id }]
          }
        }
      ])
      expect(released[0]?.data).not.toHaveProperty('milestoneId')

      // One Release, by the When Clause for a Project's close, shipping the Project alone.
      expect(yield* releaseRuns()).toMatchObject([
        {
          input: { closesMission: true, releaseScope: { kind: 'mission', missionId: bare.id } },
          whenClause: { kind: 'event', type: 'release.due', whenClause: 'mission' }
        }
      ])
      expect((yield* releaseRuns())[0]?.input).not.toHaveProperty('releaseScope.milestoneId')
    })
  )

  it.effect('ships a Task in the Project and no Milestone with the Release that closes the Project, not on merge', () =>
    Effect.gen(function* () {
      const { workspaceId, team, first, second, add, move, due, trigger } = yield* releasing('Unplanned')

      yield* trigger(team, 'milestone')

      const loose = yield* add(team, 'Loose', undefined)
      const one = yield* add(team, 'One', first)
      const two = yield* add(team, 'Two', second)

      // Done before any Milestone closes, it starts no Release of its own.
      yield* run(move(team, loose.id, 'Done'))
      expect(yield* due()).toHaveLength(0)

      yield* run(move(team, one.id, 'Done'))

      const [milestone] = yield* due()

      expect(milestone?.data).toMatchObject({ closesMission: false, releaseScope: { tasks: [{ id: one.id }] } })

      yield* run(move(team, two.id, 'Done'))

      const [, close] = yield* due()

      // The last Milestone's Release closes the Project, and ships the Task in no Milestone with its own.
      expect(close?.data).toMatchObject({
        closesMission: true,
        releaseScope: { kind: 'milestone', tasks: [{ id: loose.id }, { id: two.id }] }
      })
      expect(yield* due()).toHaveLength(2)

      const started = yield* runsOf(workspaceId)

      expect(started.map(entry => entry.contextJson?.startedBy)).toMatchObject([
        { whenClause: 'milestone' },
        { whenClause: 'mission' }
      ])
      expect(started[1]?.inputJson).toMatchObject({
        closesMission: true,
        releaseScope: { kind: 'milestone', milestoneId: second, tasks: [{ id: loose.id }, { id: two.id }] }
      })
    })
  )

  it.effect('releases each Milestone a batch closes, and the Project’s close with the last', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, as, team, first, second, add, stateOf, due, trigger } = yield* releasing('Batched')

      yield* trigger(team, 'milestone')

      const one = yield* add(team, 'One', first)
      const two = yield* add(team, 'Two', second)

      yield* run(
        Effect.flatMap(TaskCommands, commands =>
          commands.batch({
            workspaceId,
            taskIds: [one.id, two.id],
            command: { kind: 'changeState', stateId: stateOf(team, 'Done') },
            actor: as(ada)
          })
        )
      )

      expect((yield* due()).map(event => event.data)).toMatchObject([
        {
          closesMission: false,
          releaseScope: { kind: 'milestone', milestoneName: 'First', tasks: [{ id: one.id }] }
        },
        {
          closesMission: true,
          releaseScope: { kind: 'milestone', milestoneName: 'Second', tasks: [{ id: two.id }] }
        }
      ])
    })
  )

  it.effect(
    'gives a Release built before closesMission the release candidate and version it binds, so its close cuts the version',
    () =>
      Effect.gen(function* () {
        const { workspaceId, team, first, second, add, move, trigger } = yield* releasing('Legacy', {
          checkout: 'none',
          legacy: true
        })

        yield* trigger(team, 'milestone')

        const one = yield* add(team, 'One', first)
        const two = yield* add(team, 'Two', second)

        yield* run(move(team, one.id, 'Done'))
        yield* run(move(team, two.id, 'Done'))

        const started = yield* runsOf(workspaceId)

        // The final Milestone's scope is still a Milestone, which such a Release would take for a candidate on its own,
        // and it stops for want of a version unless it is given one.
        expect(started.map(entry => entry.inputJson)).toMatchObject([
          { version: '0.11.0', candidate: true, releaseScope: { kind: 'milestone' } },
          { version: '0.11.0', candidate: false, releaseScope: { kind: 'milestone' } }
        ])
      })
  )

  it.effect('refuses, and says why, a Release built before closesMission whose readers may not read the Project', () =>
    Effect.gen(function* () {
      const {
        workspaceId,
        ada,
        team,
        missionId: projectId,
        first,
        add,
        move,
        trigger
      } = yield* releasing('LegacyHidden', {
        checkout: 'none',
        legacy: true
      })

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* db.update(projects).set({ visibility: 'private' }).where(eq(projects.id, projectId))
          yield* db.insert(projectMembers).values({ missionId: projectId, userId: ada }).onConflictDoNothing()
        })
      )

      yield* trigger(team, 'mission')

      const one = yield* add(team, 'One', first)

      yield* run(move(team, one.id, 'Done'))

      expect(yield* runsOf(workspaceId)).toEqual([])

      const refused = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ rejection: eventLoopStarts.rejection })
            .from(eventLoopStarts)
            .where(eq(eventLoopStarts.workspaceId, workspaceId))
        )
      )

      expect(refused).toEqual([{ rejection: expect.stringContaining('update its Kit') }])
    })
  )

  it.effect('releases nothing more once the Project’s close is released, however its Milestones reopen', () =>
    Effect.gen(function* () {
      const { team, first, second, add, move, due, trigger } = yield* releasing('Reopened')

      yield* trigger(team, 'milestone')

      const one = yield* add(team, 'One', first)
      const two = yield* add(team, 'Two', second)

      yield* run(move(team, one.id, 'Done'))
      yield* run(move(team, two.id, 'Done'))
      expect((yield* due()).map(event => event.data)).toMatchObject([{ closesMission: false }, { closesMission: true }])

      yield* run(move(team, one.id, 'Todo'))
      yield* run(move(team, two.id, 'Todo'))
      yield* run(move(team, two.id, 'Done'))
      yield* run(move(team, one.id, 'Done'))
      expect(yield* due()).toHaveLength(2)
    })
  )

  it.effect('releases a Milestone and its Project again once Tasks a revert reopened close again', () =>
    Effect.gen(function* () {
      const { workspaceId, team, first, second, add, move, due, trigger } = yield* releasing('Reverted')
      const changeRequestId = `${workspaceId}-change`

      yield* trigger(team, 'milestone')

      const one = yield* add(team, 'One', first)
      const two = yield* add(team, 'Two', second)

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.gen(function* () {
            const now = toDate(wallClockMillis())
            const repoBindingId = `${workspaceId}-repo`

            yield* db.insert(repoBindings).values({
              id: repoBindingId,
              workspaceId,
              teamId: team.id,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: `acme-${id}`,
              name: repoBindingId,
              defaultTargetBranch: 'main',
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(changeRequests).values({
              id: changeRequestId,
              workspaceId,
              teamId: team.id,
              repoBindingId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: 'acme',
              repositoryName: 'platform',
              providerRepositoryId: '42',
              url: 'https://gitlab.com/acme/platform/-/merge_requests/7',
              externalId: '7',
              title: 'One',
              sourceBranch: 'one',
              targetBranch: 'main',
              status: 'merged',
              lastObservedAt: now,
              createdByActorType: 'human',
              createdByActorId: 'user-1',
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(changeRequestTasks).values({
              changeRequestId,
              taskId: one.id,
              workspaceId,
              linkedByActorType: 'human',
              linkedByActorId: 'user-1',
              createdAt: now,
              updatedAt: now
            })
          })
        )
      )

      yield* run(move(team, one.id, 'Done'))
      yield* run(move(team, two.id, 'Done'))
      expect(yield* due()).toHaveLength(2)

      // A revert of one's merged change records when it took it out, and moves one back to its first started state.
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(changeRequests)
            .set({ revertedAt: toDate(wallClockMillis()) })
            .where(eq(changeRequests.id, changeRequestId))
        )
      )
      yield* run(move(team, one.id, 'In Progress'))
      yield* run(move(team, two.id, 'Todo'))
      yield* run(move(team, two.id, 'Done'))
      expect(yield* due()).toHaveLength(2)

      yield* run(move(team, one.id, 'Done'))

      const [, , again] = yield* due()

      // The Project's close released before the revert, so it is marked reopened and its scheme moves to the next patch.
      expect(again?.data).toMatchObject({
        reopened: true,
        closesMission: true,
        releaseScope: { kind: 'milestone', milestoneName: 'First', tasks: [{ id: one.id }] }
      })
      expect(yield* due()).toHaveLength(3)
    })
  )

  it.effect('marks a close reopened by a second revert after a first that came before the Project closed', () =>
    Effect.gen(function* () {
      const { workspaceId, team, first, second, add, move, due, trigger } = yield* releasing('RevertedTwice', {
        checkout: 'none',
        legacy: true
      })

      yield* trigger(team, 'milestone')

      const one = yield* add(team, 'One', first)
      const two = yield* add(team, 'Two', second)
      const repoBindingId = `${workspaceId}-repo`

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.gen(function* () {
            const now = toDate(wallClockMillis())

            yield* db.insert(repoBindings).values({
              id: repoBindingId,
              workspaceId,
              teamId: team.id,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: `acme-${id}`,
              name: repoBindingId,
              defaultTargetBranch: 'main',
              createdAt: now,
              updatedAt: now
            })

            for (const task of [one, two]) {
              const changeRequestId = `${workspaceId}-${task.id}`

              yield* db.insert(changeRequests).values({
                id: changeRequestId,
                workspaceId,
                teamId: team.id,
                repoBindingId,
                provider: 'gitlab',
                host: 'gitlab.com',
                owner: 'acme',
                repositoryName: 'platform',
                providerRepositoryId: '42',
                url: `https://gitlab.com/acme/platform/-/merge_requests/${task.id}`,
                externalId: task.id,
                title: task.id,
                sourceBranch: task.id,
                targetBranch: 'main',
                status: 'merged',
                lastObservedAt: now,
                createdByActorType: 'human',
                createdByActorId: 'user-1',
                createdAt: now,
                updatedAt: now
              })
              yield* db.insert(changeRequestTasks).values({
                changeRequestId,
                taskId: task.id,
                workspaceId,
                linkedByActorType: 'human',
                linkedByActorId: 'user-1',
                createdAt: now,
                updatedAt: now
              })
            }
          })
        )
      )

      const revert = (taskId: TaskId) =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(changeRequests)
              .set({ revertedAt: toDate(wallClockMillis()) })
              .where(eq(changeRequests.id, `${workspaceId}-${taskId}`))
          )
        )

      // One's change is reverted before anything closes, so the Project's first close is a round after that revert.
      yield* revert(one.id)
      yield* run(move(team, one.id, 'Done'))
      yield* run(move(team, two.id, 'Done'))
      expect((yield* due()).map(event => event.data)).toEqual([
        expect.not.objectContaining({ reopened: true }),
        expect.not.objectContaining({ reopened: true })
      ])

      yield* revert(two.id)
      yield* run(move(team, two.id, 'In Progress'))
      yield* run(move(team, two.id, 'Done'))

      const [, , again] = yield* due()

      expect(again?.data).toMatchObject({ reopened: true, closesMission: true })

      // A Release built before release.due named what closed is given the next patch, as it was.
      expect((yield* runsOf(workspaceId)).map(entry => entry.inputJson)).toMatchObject([
        { version: '0.11.0', candidate: true },
        { version: '0.11.0', candidate: false },
        { version: '0.11.1', candidate: false }
      ])
    })
  )

  it.effect('releases each repository its shipped Tasks are in, not the Team’s default', () =>
    Effect.gen(function* () {
      const { workspaceId, team, first, add, move, due, trigger } = yield* releasing('Repositories', {
        checkout: 'read'
      })

      const [teamDefault, explicit] = yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const now = toDate(wallClockMillis())
          const bound = [`${workspaceId}-default`, `${workspaceId}-explicit`]

          for (const repoId of bound)
            yield* db.insert(repoBindings).values({
              id: repoId,
              workspaceId,
              teamId: team.id,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: `acme-${id}`,
              name: repoId,
              defaultTargetBranch: 'main',
              createdAt: now,
              updatedAt: now
            })

          yield* db
            .insert(teamDeliverySettings)
            .values({ teamId: team.id, workspaceId, defaultRepoBindingId: bound[0] ?? '' })
            .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { defaultRepoBindingId: bound[0] ?? '' } })

          return bound
        })
      )

      yield* trigger(team, 'mission')

      const elsewhere = yield* add(team, 'Elsewhere', first)
      const usual = yield* add(team, 'Usual', first)

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(taskRows)
            .set({ repoBindingId: explicit ?? '' })
            .where(eq(taskRows.id, elsewhere.id))
        )
      )
      yield* run(move(team, elsewhere.id, 'Done'))
      yield* run(move(team, usual.id, 'Done'))

      const released = yield* due()

      expect(released.map(event => event.data)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            closesMission: true,
            repoBindingId: explicit,
            releaseScope: expect.objectContaining({ tasks: [expect.objectContaining({ id: elsewhere.id })] })
          }),
          expect.objectContaining({
            closesMission: true,
            repoBindingId: teamDefault,
            releaseScope: expect.objectContaining({ tasks: [expect.objectContaining({ id: usual.id })] })
          })
        ])
      )
      expect(released).toHaveLength(2)

      const started = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.select({ repoBindingId: runs.repoBindingId }).from(runs).where(eq(runs.workspaceId, workspaceId))
        )
      )

      expect(started.map(entry => entry.repoBindingId)).toEqual(expect.arrayContaining([teamDefault, explicit]))
      expect(started).toHaveLength(2)
    })
  )

  it.effect(
    'records one release.due for all the repositories when the Project’s release-set default says together',
    () =>
      Effect.gen(function* () {
        const {
          workspaceId,
          olga,
          team,
          missionId: projectId,
          first,
          add,
          move,
          due,
          trigger
        } = yield* releasing('ReleasedTogether', {
          checkout: 'read'
        })

        const [api, web] = yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const now = toDate(wallClockMillis())
            const bound = [`${workspaceId}-api`, `${workspaceId}-web`]

            for (const repoId of bound)
              yield* db.insert(repoBindings).values({
                id: repoId,
                workspaceId,
                teamId: team.id,
                provider: 'gitlab',
                host: 'gitlab.com',
                owner: `acme-${id}`,
                name: repoId,
                defaultTargetBranch: 'main',
                createdAt: now,
                updatedAt: now
              })

            yield* db.insert(loopInputDefaults).values({
              workspaceId,
              missionId: projectId,
              loopSlug: 'release-set',
              valuesJson: { together: true },
              off: false,
              changedByUserId: olga
            })

            return bound
          })
        )

        yield* trigger(team, 'mission')

        const inApi = yield* add(team, 'In api', first)
        const inWeb = yield* add(team, 'In web', first)

        for (const [task, repoBindingId] of [
          [inApi, api],
          [inWeb, web]
        ] as const)
          yield* run(
            Effect.flatMap(KitmanDb, db =>
              db
                .update(taskRows)
                .set({ repoBindingId: repoBindingId ?? '' })
                .where(eq(taskRows.id, task.id))
            )
          )

        yield* run(move(team, inApi.id, 'Done'))
        expect(yield* due()).toEqual([])
        yield* run(move(team, inWeb.id, 'Done'))

        const released = yield* due()

        expect(released).toHaveLength(1)
        expect(released[0]?.data).toMatchObject({
          missionId: projectId,
          closesMission: true,
          releaseSet: true,
          releaseWhen: { trigger: 'mission', layer: 'team' },
          releaseScope: {
            kind: 'mission',
            tasks: expect.arrayContaining([
              expect.objectContaining({ id: inApi.id }),
              expect.objectContaining({ id: inWeb.id })
            ])
          },
          repositories: expect.arrayContaining([
            {
              repoBindingId: api,
              repository: `acme-${id}/${api}`,
              closesMission: true,
              releaseScope: expect.objectContaining({ tasks: [expect.objectContaining({ id: inApi.id })] })
            },
            {
              repoBindingId: web,
              repository: `acme-${id}/${web}`,
              closesMission: true,
              releaseScope: expect.objectContaining({ tasks: [expect.objectContaining({ id: inWeb.id })] })
            }
          ])
        })
        expect(released[0]?.data).not.toHaveProperty('repoBindingId')
      })
  )

  const twoRepositories = (workspaceId: string, teamId: string) =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const now = toDate(wallClockMillis())
        const bound = [`${workspaceId}-api`, `${workspaceId}-web`] as const

        for (const repoId of bound)
          yield* db.insert(repoBindings).values({
            id: repoId,
            workspaceId,
            teamId,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: `acme-${id}`,
            name: repoId,
            defaultTargetBranch: 'main',
            createdAt: now,
            updatedAt: now
          })

        return bound
      })
    )

  const inRepository = (taskId: TaskId, repoBindingId: string) =>
    run(Effect.flatMap(KitmanDb, db => db.update(taskRows).set({ repoBindingId }).where(eq(taskRows.id, taskId))))

  it.effect('records a release.due for each repository when the set’s Team turned release-set’s clause off', () =>
    Effect.gen(function* () {
      const {
        workspaceId,
        olga,
        team,
        missionId: projectId,
        first,
        add,
        move,
        due,
        trigger
      } = yield* releasing('SetTeamOff', {
        checkout: 'read'
      })

      const [api, web] = yield* twoRepositories(workspaceId, team.id)

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.insert(loopInputDefaults).values([
            {
              workspaceId,
              missionId: projectId,
              loopSlug: 'release-set',
              valuesJson: { together: true },
              off: false,
              changedByUserId: olga
            },
            {
              workspaceId,
              teamId: team.id,
              loopSlug: 'release-set',
              whenClause: 'release-due',
              valuesJson: {},
              off: true,
              changedByUserId: olga
            }
          ])
        )
      )

      yield* trigger(team, 'mission')

      const inApi = yield* add(team, 'In api', first)
      const inWeb = yield* add(team, 'In web', first)

      yield* inRepository(inApi.id, api)
      yield* inRepository(inWeb.id, web)
      yield* run(move(team, inApi.id, 'Done'))
      yield* run(move(team, inWeb.id, 'Done'))

      const released = yield* due()

      expect(released.map(event => event.data)).toEqual([
        expect.objectContaining({ repoBindingId: api }),
        expect.objectContaining({ repoBindingId: web })
      ])
      expect(released.map(event => event.data)).not.toContainEqual(expect.objectContaining({ releaseSet: true }))
    })
  )

  it.effect('runs a set in a gated Team that shipped some of it, though the closing Task’s Team is full auto', () =>
    Effect.gen(function* () {
      const {
        workspaceId,
        olga,
        bob,
        as,
        team,
        missionId: projectId,
        first,
        add,
        move,
        due,
        trigger
      } = yield* releasing('SetGated', { checkout: 'read' })

      const [api, web] = yield* twoRepositories(workspaceId, team.id)

      const gated = yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* db.insert(loopInputDefaults).values({
            workspaceId,
            missionId: projectId,
            loopSlug: 'release-set',
            valuesJson: { together: true },
            off: false,
            changedByUserId: olga
          })

          return yield* (yield* TeamCommands).create({ workspaceId, name: 'Gated', creator: bob, actor: as(bob) })
        })
      )

      yield* trigger(team, 'mission')
      yield* trigger(gated, 'mission')
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.update(teamDeliverySettings).set({ delivery: 'auto' }).where(eq(teamDeliverySettings.teamId, team.id))
        )
      )

      const inWeb = yield* add(gated, 'In web', first, bob)
      const inApi = yield* add(team, 'In api', first)

      yield* inRepository(inWeb.id, web)
      yield* inRepository(inApi.id, api)
      yield* run(move(gated, inWeb.id, 'Done', bob))
      yield* run(move(team, inApi.id, 'Done'))

      const released = yield* due()

      expect(released).toHaveLength(1)
      expect(released[0]?.data).toMatchObject({ releaseSet: true })
      expect(released[0]?.teamId).toBe(gated.id)
    })
  )

  it.effect('records a release.due for each repository when the Project’s release-set default turns together off', () =>
    Effect.gen(function* () {
      const {
        workspaceId,
        olga,
        team,
        missionId: projectId,
        first,
        add,
        move,
        due,
        trigger
      } = yield* releasing('ReleasedApart', {
        checkout: 'read'
      })

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const now = toDate(wallClockMillis())

          for (const repoId of [`${workspaceId}-api`, `${workspaceId}-web`])
            yield* db.insert(repoBindings).values({
              id: repoId,
              workspaceId,
              teamId: team.id,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: `acme-${id}`,
              name: repoId,
              defaultTargetBranch: 'main',
              createdAt: now,
              updatedAt: now
            })

          // The Workspace releases together, and this Project says not to.
          yield* db.insert(loopInputDefaults).values([
            { workspaceId, loopSlug: 'release-set', valuesJson: { together: true }, off: false, changedByUserId: olga },
            {
              workspaceId,
              missionId: projectId,
              loopSlug: 'release-set',
              valuesJson: { together: false },
              off: false,
              changedByUserId: olga
            }
          ])
        })
      )

      yield* trigger(team, 'mission')

      const tasks = [yield* add(team, 'In api', first), yield* add(team, 'In web', first)]

      for (const [index, task] of tasks.entries())
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(taskRows)
              .set({ repoBindingId: `${workspaceId}-${index === 0 ? 'api' : 'web'}` })
              .where(eq(taskRows.id, task.id))
          )
        )

      for (const task of tasks) yield* run(move(team, task.id, 'Done'))

      const released = yield* due()

      expect(released).toHaveLength(2)
      expect(released.map(event => event.data)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ repoBindingId: `${workspaceId}-api` }),
          expect.objectContaining({ repoBindingId: `${workspaceId}-web` })
        ])
      )
    })
  )

  it.effect(
    'marks a close reopened once Release now cut the Project’s version, so its scheme moves to the next patch',
    () =>
      Effect.gen(function* () {
        const { workspaceId, team, first, add, move, due, trigger } = yield* releasing('Released now')
        const repoBindingId = `${workspaceId}-repo`

        yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const now = toDate(wallClockMillis())

            yield* db.insert(repoBindings).values({
              id: repoBindingId,
              workspaceId,
              teamId: team.id,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: `acme-${id}`,
              name: repoBindingId,
              defaultTargetBranch: 'main',
              createdAt: now,
              updatedAt: now
            })
            yield* db
              .insert(teamDeliverySettings)
              .values({ teamId: team.id, workspaceId, defaultRepoBindingId: repoBindingId })
              .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { defaultRepoBindingId: repoBindingId } })
            // Release now released the Project's version before it closed.
            yield* db.insert(releases).values({
              id: `${workspaceId}-release`,
              workspaceId,
              teamId: team.id,
              repoBindingId,
              tag: '0.11.0',
              version: '0.11.0',
              prerelease: false,
              branch: 'main',
              source: 'forge',
              state: 'read',
              publishedAt: now
            })
          })
        )

        yield* trigger(team, 'mission')

        const one = yield* add(team, 'One', first)

        yield* run(move(team, one.id, 'Done'))

        const [closed] = yield* due()

        expect(closed?.data).toMatchObject({ closesMission: true, reopened: true, repoBindingId })
      })
  )

  const releasedNow = (
    name: string,
    releaseTrigger: 'milestone' | 'mission' = 'mission',
    releasedAs = '0.11.0',
    cutByProjectRun = false
  ) =>
    Effect.gen(function* () {
      const setup = yield* releasing(name)
      const { workspaceId, team, missionId: projectId, first, add, trigger } = setup
      const repoBindingId = `${workspaceId}-repo`

      yield* trigger(team, releaseTrigger)

      const one = yield* add(team, 'One', first)
      const two = yield* add(team, 'Two', first)

      const merge = (task: { readonly id: TaskId }, mergeRevision: string) =>
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const now = toDate(wallClockMillis())
          const changeRequestId = `${workspaceId}-${task.id}`

          yield* db.insert(changeRequests).values({
            id: changeRequestId,
            workspaceId,
            teamId: team.id,
            repoBindingId,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: 'acme',
            repositoryName: 'platform',
            providerRepositoryId: '42',
            url: `https://gitlab.com/acme/platform/-/merge_requests/${task.id}`,
            externalId: task.id,
            title: task.id,
            sourceBranch: task.id,
            targetBranch: 'main',
            status: 'merged',
            mergeRevision,
            mergedAt: now,
            lastObservedAt: now,
            createdByActorType: 'human',
            createdByActorId: 'user-1',
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(changeRequestTasks).values({
            changeRequestId,
            taskId: task.id,
            workspaceId,
            linkedByActorType: 'human',
            linkedByActorId: 'user-1',
            createdAt: now,
            updatedAt: now
          })
        })

      const oneRevision = digestSha256(`${id}:${name}:one`, 'hex').slice(0, 40)

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const now = toDate(wallClockMillis())

          yield* db.insert(repoBindings).values({
            id: repoBindingId,
            workspaceId,
            teamId: team.id,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: `acme-${id}`,
            name: repoBindingId,
            defaultTargetBranch: 'main',
            createdAt: now,
            updatedAt: now
          })
          yield* db
            .insert(teamDeliverySettings)
            .values({ teamId: team.id, workspaceId, defaultRepoBindingId: repoBindingId })
            .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { defaultRepoBindingId: repoBindingId } })
          yield* merge(one, oneRevision)

          if (cutByProjectRun)
            yield* db.insert(runs).values({
              id: `${workspaceId}-release-run`,
              workspaceId,
              loopId: 'release',
              role: 'release',
              inputJson: { releaseScope: { kind: 'mission', missionId: projectId } },
              // SAFETY: nothing here reads the Run's trigger.
              triggerJson: {} as never,
              // SAFETY: nor its state.
              stateJson: {} as never,
              status: 'completed',
              resourceVersion: 1,
              claimable: false
            })

          // Release now released One's merge as the Project's version before it closed.
          yield* db.insert(releases).values({
            id: `${workspaceId}-release`,
            workspaceId,
            teamId: team.id,
            repoBindingId,
            tag: releasedAs,
            version: releasedAs,
            prerelease: false,
            branch: 'main',
            source: 'forge',
            state: 'read',
            publishedAt: now,
            runId: cutByProjectRun ? `${workspaceId}-release-run` : null
          })
          yield* db.insert(releaseCommits).values({ releaseId: `${workspaceId}-release`, revision: oneRevision })
        })
      )

      return { ...setup, one, two, repoBindingId, merge }
    })

  it.effect('leaves the Tasks Release now released out of the Project’s close', () =>
    Effect.gen(function* () {
      const { team, one, two, repoBindingId, merge, move, due } = yield* releasedNow('ReleasedNowThenMerged')

      yield* run(merge(two, digestSha256(`${id}:two`, 'hex').slice(0, 40)))
      yield* run(move(team, one.id, 'Done'))
      yield* run(move(team, two.id, 'Done'))

      const [closed] = yield* due()

      expect(closed?.data).toMatchObject({ closesMission: true, reopened: true, repoBindingId })
      expect(closed?.data).toMatchObject({ releaseScope: { tasks: [{ id: two.id }] } })
    })
  )

  it.effect('leaves the Tasks Release now released out of a Milestone’s close', () =>
    Effect.gen(function* () {
      const { team, one, two, second, add, merge, move, due } = yield* releasedNow('ReleasedNowMilestone', 'milestone')

      yield* add(team, 'Later', second)
      yield* run(merge(two, digestSha256(`${id}:milestone-two`, 'hex').slice(0, 40)))
      yield* run(move(team, one.id, 'Done'))
      yield* run(move(team, two.id, 'Done'))

      const [closed] = yield* due()

      expect(closed?.data).toMatchObject({ closesMission: false, reopened: true })
      expect(closed?.data).toMatchObject({ releaseScope: { tasks: [{ id: two.id }] } })
    })
  )

  it.effect('releases nothing at the Project’s close when Release now released all of it', () =>
    Effect.gen(function* () {
      const { team, one, two, move, due } = yield* releasedNow('ReleasedNowAll')

      yield* run(move(team, two.id, 'Canceled'))
      yield* run(move(team, one.id, 'Done'))

      expect(yield* due()).toEqual([])
    })
  )

  it.effect('still cuts the Project’s version when only another version line’s Release holds its merges', () =>
    Effect.gen(function* () {
      const { team, one, two, repoBindingId, move, due } = yield* releasedNow('OtherLine', 'mission', '0.12.0')

      yield* run(move(team, two.id, 'Canceled'))
      yield* run(move(team, one.id, 'Done'))

      const [closed] = yield* due()

      expect(closed?.data).toMatchObject({ closesMission: true, repoBindingId })
      expect(closed?.data).toMatchObject({ releaseScope: { tasks: [{ id: one.id }] } })
    })
  )

  it.effect(
    'releases nothing at the close when the Project’s own Release Run cut its work outside its version line',
    () =>
      Effect.gen(function* () {
        const { team, one, two, move, due } = yield* releasedNow('OwnRunOtherLine', 'mission', '0.10.4', true)

        yield* run(move(team, two.id, 'Canceled'))
        yield* run(move(team, one.id, 'Done'))

        expect(yield* due()).toEqual([])
      })
  )

  it.effect('releases nothing at the close of a Project named for no version whose Release now released it all', () =>
    Effect.gen(function* () {
      const {
        team,
        missionId: projectId,
        one,
        two,
        move,
        due
      } = yield* releasedNow('Unversioned', 'mission', '0.14.3', true)

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.update(projects).set({ name: 'Loop stability' }).where(eq(projects.id, projectId))
        )
      )
      yield* run(move(team, two.id, 'Canceled'))
      yield* run(move(team, one.id, 'Done'))

      expect(yield* due()).toEqual([])
    })
  )

  it.effect(
    'releases a Milestone once when Tasks with no RepoBinding of their own ship in their Team’s repository',
    () =>
      Effect.gen(function* () {
        const { workspaceId, team, first, second, add, move, due, trigger } = yield* releasing('OneRepository', {
          checkout: 'read'
        })

        // The Team's only repository, named by no delivery setting, as Kitman's own Team is.
        const repository = `${workspaceId}-platform`

        yield* run(
          Effect.flatMap(KitmanDb, db => {
            const now = toDate(wallClockMillis())

            return db.insert(repoBindings).values({
              id: repository,
              workspaceId,
              teamId: team.id,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: `acme-${id}`,
              name: repository,
              defaultTargetBranch: 'master',
              createdAt: now,
              updatedAt: now
            })
          })
        )

        yield* trigger(team, 'milestone')

        const bound = yield* add(team, 'Bound', first)
        const unbound = yield* add(team, 'Unbound', first)

        yield* add(team, 'Later', second)
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.update(taskRows).set({ repoBindingId: repository }).where(eq(taskRows.id, bound.id))
          )
        )
        yield* run(move(team, bound.id, 'Done'))
        yield* run(move(team, unbound.id, 'Done'))

        const released = yield* due()

        expect(released.map(event => event.data)).toEqual([
          expect.objectContaining({
            closesMission: false,
            repoBindingId: repository,
            releaseScope: expect.objectContaining({
              tasks: expect.arrayContaining([
                expect.objectContaining({ id: bound.id }),
                expect.objectContaining({ id: unbound.id })
              ])
            })
          })
        ])
      })
  )

  it.effect('releases a Milestone once when its Team owns no repository and only its bound Tasks name one', () =>
    Effect.gen(function* () {
      const { workspaceId, team, first, second, add, move, due, trigger } = yield* releasing('OnlyBound', {
        checkout: 'read'
      })

      // A repository no Team owns and no delivery setting names, so only the bound Task's own RepoBinding tells it.
      const repository = `${workspaceId}-unowned`

      yield* run(
        Effect.flatMap(KitmanDb, db => {
          const now = toDate(wallClockMillis())

          return db.insert(repoBindings).values({
            id: repository,
            workspaceId,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: `acme-${id}`,
            name: repository,
            defaultTargetBranch: 'master',
            createdAt: now,
            updatedAt: now
          })
        })
      )

      yield* trigger(team, 'milestone')

      const bound = yield* add(team, 'Bound', first)
      const unbound = yield* add(team, 'Unbound', first)

      yield* add(team, 'Later', second)
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.update(taskRows).set({ repoBindingId: repository }).where(eq(taskRows.id, bound.id))
        )
      )
      yield* run(move(team, bound.id, 'Done'))
      yield* run(move(team, unbound.id, 'Done'))

      const released = yield* due()

      expect(released.map(event => event.data)).toEqual([
        expect.objectContaining({
          closesMission: false,
          repoBindingId: repository,
          releaseScope: expect.objectContaining({
            tasks: expect.arrayContaining([
              expect.objectContaining({ id: bound.id }),
              expect.objectContaining({ id: unbound.id })
            ])
          })
        })
      ])
    })
  )

  it.effect('names no private Project, Milestone or Team’s Task to those who can see the Release but not them', () =>
    Effect.gen(function* () {
      const {
        workspaceId,
        ada,
        bob,
        as,
        team,
        missionId: projectId,
        first,
        add,
        move,
        due,
        trigger
      } = yield* releasing('Private')

      const hidden = yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          const other = yield* (yield* TeamCommands).create({
            workspaceId,
            name: 'Security',
            creator: bob,
            actor: as(bob)
          })

          yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, other.id))
          yield* db.update(projects).set({ visibility: 'private' }).where(eq(projects.id, projectId))
          yield* db.insert(projectMembers).values({ missionId: projectId, userId: ada }).onConflictDoNothing()

          return other
        })
      )

      yield* trigger(team, 'milestone')
      yield* trigger(hidden, 'milestone')

      const shown = yield* add(team, 'Shown', first)
      const secret = yield* add(hidden, 'Secret', first, bob)

      yield* run(move(hidden, secret.id, 'Done', bob))
      yield* run(move(team, shown.id, 'Done'))

      const released = yield* due()

      expect(released).toHaveLength(1)
      expect(released[0]?.teamId).toBe(team.id)

      const data = released[0]?.data

      // Hiding the Project's name leaves the version to the next Version Scheme.
      expect(data).toMatchObject({
        closesMission: true,
        releaseScope: { kind: 'milestone', missionId: projectId, tasks: [{ id: shown.id, title: 'Shown' }] }
      })
      expect(data).not.toHaveProperty('releaseScope.missionName')
      expect(data).not.toHaveProperty('releaseScope.milestoneName')
    })
  )

  it.effect('runs a private Project’s Release in a shipped Team whose readers can all see it, with its name', () =>
    Effect.gen(function* () {
      const {
        workspaceId,
        olga,
        ada,
        bob,
        as,
        team,
        missionId: projectId,
        first,
        add,
        move,
        due,
        trigger
      } = yield* releasing('Members')

      const members = yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          const other = yield* (yield* TeamCommands).create({
            workspaceId,
            name: 'Insiders',
            creator: bob,
            actor: as(bob)
          })

          yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, other.id))
          yield* db.update(projects).set({ visibility: 'private' }).where(eq(projects.id, projectId))
          yield* db
            .insert(projectMembers)
            .values([
              { missionId: projectId, userId: ada },
              { missionId: projectId, userId: bob }
            ])
            .onConflictDoNothing()

          return other
        })
      )

      yield* trigger(team, 'milestone')
      yield* trigger(members, 'milestone')

      const open = yield* add(team, 'Open', first)
      const inner = yield* add(members, 'Inner', first, bob)

      yield* run(move(members, inner.id, 'Done', bob))
      yield* run(move(team, open.id, 'Done'))

      const released = yield* due()

      expect(released).toHaveLength(1)
      expect(released[0]?.teamId).toBe(members.id)
      expect(released[0]?.data).toMatchObject({
        closesMission: true,
        releaseScope: { kind: 'milestone', missionName: '0.11.0', milestoneName: 'First' }
      })

      // Someone who joins the Team later, but not the Project, sees the Run without the Project's names.
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .insert(teamMembers)
            .values({ id: `${olga}-insider`, teamId: members.id, userId: olga, createdAt: toDate(wallClockMillis()) })
        )
      )

      const [started] = yield* runsOf(workspaceId)

      if (started === undefined) return yield* Effect.die('no Release Run')

      expect((yield* headerAs(bob, started)).releaseScope).toMatchObject({ missionName: '0.11.0' })

      const later = (yield* headerAs(olga, started)).releaseScope

      expect(later).toMatchObject({ kind: 'milestone', missionId: projectId })
      expect(later?.tasks.map(task => task.id).toSorted()).toEqual([open.id, inner.id].toSorted())
      expect(later).not.toHaveProperty('missionName')
      expect(later).not.toHaveProperty('milestoneName')
    })
  )

  it.effect('releases a private Project for its public Team’s Tasks without naming it or its Milestone', () =>
    Effect.gen(function* () {
      const {
        workspaceId,
        ada,
        bob,
        team,
        missionId: projectId,
        first,
        add,
        move,
        due,
        trigger
      } = yield* releasing('Hidden')

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* db.update(projects).set({ visibility: 'private' }).where(eq(projects.id, projectId))
          yield* db.insert(projectMembers).values({ missionId: projectId, userId: ada }).onConflictDoNothing()
        })
      )

      yield* trigger(team, 'mission')

      const one = yield* add(team, 'One', first)
      const two = yield* add(team, 'Two', first)

      yield* run(move(team, one.id, 'Done'))
      yield* run(move(team, two.id, 'Done'))

      const released = yield* due()

      expect(released).toHaveLength(1)
      expect(released[0]?.teamId).toBe(team.id)

      const data = released[0]?.data

      expect(data).toMatchObject({
        closesMission: true,
        releaseWhen: { trigger: 'mission', layer: 'team' },
        releaseScope: {
          kind: 'mission',
          missionId: projectId,
          tasks: [
            { id: one.id, title: 'One' },
            { id: two.id, title: 'Two' }
          ]
        }
      })
      expect(data).not.toHaveProperty('releaseScope.missionName')
      expect(data).not.toHaveProperty('releaseScope.milestoneName')

      const [started] = yield* runsOf(workspaceId)

      if (started === undefined) return yield* Effect.die('no Release Run')

      expect(started.inputJson).toMatchObject({ closesMission: true })
      expect(started.contextJson?.releaseTrigger).toEqual({ trigger: 'mission', layer: 'team' })

      const header = yield* headerAs(bob, started)

      expect(header.releaseScope).toMatchObject({ missionId: projectId, tasks: [{ id: one.id }, { id: two.id }] })
      expect(header.releaseScope).not.toHaveProperty('missionName')
      expect(header.releaseScope).not.toHaveProperty('milestoneName')
    })
  )

  it.effect('leaves a private Team’s Tasks out of a Release that runs in a public Team, and out of its header', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, bob, as, team, first, add, move, due, trigger } = yield* releasing('Mixed')

      const hidden = yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          const other = yield* (yield* TeamCommands).create({
            workspaceId,
            name: 'Vault',
            creator: bob,
            actor: as(bob)
          })

          yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, other.id))

          return other
        })
      )

      yield* trigger(team, 'mission')
      yield* trigger(hidden, 'mission')

      const shown = yield* add(team, 'Shown', first)
      const secret = yield* add(hidden, 'Secret', first, bob)

      yield* run(move(hidden, secret.id, 'Done', bob))
      yield* run(move(team, shown.id, 'Done'))

      const released = yield* due()

      expect(released).toHaveLength(1)
      expect(released[0]?.teamId).toBe(team.id)
      expect(released[0]?.data).toMatchObject({
        closesMission: true,
        releaseScope: { kind: 'mission', missionName: '0.11.0', tasks: [{ id: shown.id, title: 'Shown' }] }
      })

      const [started] = yield* runsOf(workspaceId)

      if (started === undefined) return yield* Effect.die('no Release Run')

      for (const reader of [ada, bob])
        expect((yield* headerAs(reader, started)).releaseScope?.tasks).toEqual([
          expect.objectContaining({ id: shown.id })
        ])
    })
  )

  it.effect('keeps the trigger a Milestone’s Release was scheduled under when it runs in another Team', () =>
    Effect.gen(function* () {
      const {
        workspaceId,
        ada,
        bob,
        as,
        team,
        missionId: projectId,
        first,
        second,
        add,
        move,
        due,
        trigger
      } = yield* releasing('Rerouted')

      const insiders = yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          const other = yield* (yield* TeamCommands).create({
            workspaceId,
            name: 'Insiders',
            creator: bob,
            actor: as(bob)
          })

          yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, other.id))
          yield* db.update(projects).set({ visibility: 'private' }).where(eq(projects.id, projectId))
          yield* db
            .insert(projectMembers)
            .values([
              { missionId: projectId, userId: ada },
              { missionId: projectId, userId: bob }
            ])
            .onConflictDoNothing()

          return other
        })
      )

      // The public Team releases per Milestone; the private one, whose readers all see the Project, per Project.
      yield* trigger(team, 'milestone')
      yield* trigger(insiders, 'mission')

      const open = yield* add(team, 'Open', first)
      const inner = yield* add(insiders, 'Inner', first, bob)

      yield* add(team, 'Later', second)
      yield* run(move(insiders, inner.id, 'Done', bob))
      yield* run(move(team, open.id, 'Done'))

      const released = yield* due()
      const releaseWhen = { trigger: 'milestone', layer: 'team' }

      expect(released).toHaveLength(1)
      expect(released[0]?.teamId).toBe(insiders.id)
      expect(released[0]?.data).toMatchObject({
        closesMission: false,
        releaseWhen,
        releaseScope: { kind: 'milestone', missionName: '0.11.0', milestoneName: 'First' }
      })

      const [started] = yield* runsOf(workspaceId)

      if (started === undefined) return yield* Effect.die('no Release Run')

      expect(started.teamId).toBe(insiders.id)
      expect(started.inputJson).toMatchObject({ closesMission: false })
      expect(started.contextJson?.releaseTrigger).toEqual(releaseWhen)
      expect((yield* headerAs(bob, started)).releaseWhen).toEqual(releaseWhen)

      // A Run admitted before `context_json` holds its trigger in its Input, and its page still shows it.
      if (!isJsonObject(started.inputJson)) return yield* Effect.die('no Input')

      const admittedBefore = { ...started, contextJson: null, inputJson: { ...started.inputJson, releaseWhen } }

      expect((yield* headerAs(bob, admittedBefore)).releaseWhen).toEqual(releaseWhen)
    })
  )

  it.effect('takes the release lock only before commit, after the transaction’s Task writes', () =>
    Effect.gen(function* () {
      const { workspaceId, team, first, add, move, due, trigger } = yield* releasing('Together')

      yield* trigger(team, 'mission')

      const one = yield* add(team, 'One', first)
      const two = yield* add(team, 'Two', first)

      // Another session could take it between the writes, so neither waits on the other's Task while holding it.
      const freeElsewhere = () =>
        run(
          Effect.flatMap(PgClient.PgClient, client =>
            Effect.map(
              client.withTransaction(
                client.unsafe<{ free: boolean }>('select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as free', [
                  `release_due:${workspaceId}`
                ])
              ),
              rows => rows[0]?.free
            )
          )
        )

      const between = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(() =>
            Effect.gen(function* () {
              yield* move(team, one.id, 'Done')
              const free = yield* freeElsewhere()
              yield* move(team, two.id, 'Done')

              return free
            })
          )
        )
      )

      expect(between).toBe(true)
      expect((yield* due()).map(event => event.data)).toMatchObject([{ closesMission: true }])
    })
  )
})
