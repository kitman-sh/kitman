import { PgClient } from '@effect/sql-pg'
import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  events,
  members,
  organizations,
  projectMembers,
  projects,
  repoBindings,
  teamMembers,
  runs,
  tasks as taskRows,
  teamDeliverySettings,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { LabelCommands, ProjectCommands, TaskCommands, TeamCommands } from '@kitman/tasks/application'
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
        toStateId: other.stateId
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
                  version: { type: 'string' },
                  candidate: { type: 'boolean' },
                  releaseScope: { type: 'object' },
                  releaseTrigger: { type: 'string' },
                  releaseWhen: { type: 'object' }
                }
              },
              when: [
                {
                  event: 'release.due',
                  input: { version: 'version', candidate: 'candidate', releaseScope: 'releaseScope' }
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
          version: '0.11.0',
          candidate: true,
          releaseWhen: { trigger: 'milestone', layer: 'team' },
          releaseScope: {
            kind: 'milestone',
            projectId: project.id,
            projectName: '0.11.0',
            milestoneName: 'First',
            tasks: [
              { id: tasks[0]?.id, title: 'One' },
              { id: tasks[1]?.id, title: 'Two' }
            ]
          }
        })

        // Release numbers the candidate from the repository's tags, which Kitman never reads.
        expect(candidate?.data).not.toHaveProperty('tag')

        // Reopening and closing again does not release the Milestone twice.
        yield* move(1, 'Todo')
        yield* move(1, 'Done')
        expect(yield* due()).toHaveLength(1)

        yield* move(3, 'Done')

        const [, final] = yield* due()

        expect(final?.data).toMatchObject({
          version: '0.11.0',
          candidate: false,
          releaseScope: { kind: 'milestone', milestoneName: 'Second', tasks: [{ id: tasks[3]?.id }] }
        })

        const started = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ input: runs.inputJson })
              .from(runs)
              .where(eq(runs.workspaceId, workspaceId))
              .orderBy(asc(runs.createdAt), asc(runs.id))
          )
        )

        expect(started.map(entry => entry.input)).toMatchObject([
          { version: '0.11.0', candidate: true, releaseWhen: { trigger: 'milestone', layer: 'team' } },
          { version: '0.11.0', candidate: false, releaseWhen: { trigger: 'milestone', layer: 'team' } }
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
            .values({ teamId: team.id, workspaceId, releaseTrigger: 'project' })
            .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { releaseTrigger: 'project' } })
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

  /** A Project named 0.11.0 with Milestones First and Second, and a Release Loop for `release.due`. */
  const releasing = (name: string, manifest: { readonly checkout: 'none' | 'read' } = { checkout: 'none' }) =>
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
            checkout: manifest.checkout,
            input: {
              type: 'object',
              properties: {
                version: { type: 'string' },
                candidate: { type: 'boolean' },
                repoBindingId: { type: 'string' },
                releaseScope: { type: 'object' },
                releaseTrigger: { type: 'string' },
                releaseWhen: { type: 'object' }
              }
            },
            when: [
              {
                event: 'release.due',
                input: {
                  version: 'version',
                  candidate: 'candidate',
                  releaseScope: 'releaseScope',
                  releaseWhen: 'releaseWhen',
                  repoBindingId: 'repoBindingId'
                }
              }
            ]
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

          yield* projectCommands.addMilestone({ workspaceId, projectId: created.id, actor, name: 'First' })

          const { milestones } = yield* projectCommands.addMilestone({
            workspaceId,
            projectId: created.id,
            actor,
            name: 'Second'
          })

          const [first, second] = milestones

          if (first === undefined || second === undefined) return yield* Effect.die('no Milestones')

          return { projectId: created.id, first: first.id, second: second.id }
        })
      )

      const add = (team: Team, title: string, milestoneId: MilestoneId, by = ada) =>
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
              projectId: planned.projectId,
              milestoneId,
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

      const trigger = (team: Team, releaseTrigger: 'milestone' | 'project') =>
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
    'cuts the Project’s version once canceled and duplicate Tasks are all that is left of its last Milestone',
    () =>
      Effect.gen(function* () {
        const { team, first, second, add, move, due, trigger } = yield* releasing('LastDropped')

        yield* trigger(team, 'milestone')

        const one = yield* add(team, 'One', first)
        const two = yield* add(team, 'Two', second)
        const three = yield* add(team, 'Three', second)

        yield* run(move(team, one.id, 'Done'))
        expect((yield* due()).map(event => event.data)).toMatchObject([{ version: '0.11.0', candidate: true }])

        yield* run(move(team, two.id, 'Canceled'))
        yield* run(move(team, three.id, 'Duplicate'))

        const [, final] = yield* due()

        expect(final?.data).toMatchObject({
          version: '0.11.0',
          candidate: false,
          releaseScope: { kind: 'project', projectName: '0.11.0', tasks: [{ id: one.id, title: 'One' }] }
        })
        expect(yield* due()).toHaveLength(2)
      })
  )

  it.effect('cuts a release candidate for each Milestone a batch closes, and the version for the last', () =>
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
          version: '0.11.0',
          candidate: true,
          releaseScope: { kind: 'milestone', milestoneName: 'First', tasks: [{ id: one.id }] }
        },
        {
          version: '0.11.0',
          candidate: false,
          releaseScope: { kind: 'milestone', milestoneName: 'Second', tasks: [{ id: two.id }] }
        }
      ])
    })
  )

  it.effect('releases nothing more once the Project’s version is cut, however its Milestones reopen', () =>
    Effect.gen(function* () {
      const { team, first, second, add, move, due, trigger } = yield* releasing('Reopened')

      yield* trigger(team, 'milestone')

      const one = yield* add(team, 'One', first)
      const two = yield* add(team, 'Two', second)

      yield* run(move(team, one.id, 'Done'))
      yield* run(move(team, two.id, 'Done'))
      expect((yield* due()).map(event => event.data)).toMatchObject([
        { version: '0.11.0', candidate: true },
        { version: '0.11.0', candidate: false }
      ])

      yield* run(move(team, one.id, 'Todo'))
      yield* run(move(team, two.id, 'Todo'))
      yield* run(move(team, two.id, 'Done'))
      yield* run(move(team, one.id, 'Done'))
      expect(yield* due()).toHaveLength(2)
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

      yield* trigger(team, 'project')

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
            version: '0.11.0',
            candidate: false,
            repoBindingId: explicit,
            releaseScope: expect.objectContaining({ tasks: [expect.objectContaining({ id: elsewhere.id })] })
          }),
          expect.objectContaining({
            version: '0.11.0',
            candidate: false,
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
            version: '0.11.0',
            candidate: true,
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
          version: '0.11.0',
          candidate: true,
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
      const { workspaceId, ada, bob, as, team, projectId, first, add, move, due, trigger } = yield* releasing('Private')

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
          yield* db.insert(projectMembers).values({ projectId, userId: ada }).onConflictDoNothing()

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

      // Hiding the Project's name keeps the version it is named by.
      expect(data).toMatchObject({
        version: '0.11.0',
        candidate: false,
        releaseScope: { kind: 'milestone', projectId, tasks: [{ id: shown.id, title: 'Shown' }] }
      })
      expect(data).not.toHaveProperty('releaseScope.projectName')
      expect(data).not.toHaveProperty('releaseScope.milestoneName')
    })
  )

  it.effect('runs a private Project’s Release in a shipped Team whose readers can all see it, with its version', () =>
    Effect.gen(function* () {
      const { workspaceId, olga, ada, bob, as, team, projectId, first, add, move, due, trigger } =
        yield* releasing('Members')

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
              { projectId, userId: ada },
              { projectId, userId: bob }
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
        version: '0.11.0',
        candidate: false,
        releaseScope: { kind: 'milestone', projectName: '0.11.0', milestoneName: 'First' }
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

      expect((yield* headerAs(bob, started)).releaseScope).toMatchObject({ projectName: '0.11.0' })

      const later = (yield* headerAs(olga, started)).releaseScope

      expect(later).toMatchObject({ kind: 'milestone', projectId })
      expect(later?.tasks.map(task => task.id).toSorted()).toEqual([open.id, inner.id].toSorted())
      expect(later).not.toHaveProperty('projectName')
      expect(later).not.toHaveProperty('milestoneName')
    })
  )

  it.effect('cuts a private Project’s version for its public Team’s Tasks without naming it or its Milestone', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, bob, team, projectId, first, add, move, due, trigger } = yield* releasing('Hidden')

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* db.update(projects).set({ visibility: 'private' }).where(eq(projects.id, projectId))
          yield* db.insert(projectMembers).values({ projectId, userId: ada }).onConflictDoNothing()
        })
      )

      yield* trigger(team, 'project')

      const one = yield* add(team, 'One', first)
      const two = yield* add(team, 'Two', first)

      yield* run(move(team, one.id, 'Done'))
      yield* run(move(team, two.id, 'Done'))

      const released = yield* due()

      expect(released).toHaveLength(1)
      expect(released[0]?.teamId).toBe(team.id)

      const data = released[0]?.data

      expect(data).toMatchObject({
        version: '0.11.0',
        candidate: false,
        releaseWhen: { trigger: 'project', layer: 'team' },
        releaseScope: {
          kind: 'project',
          projectId,
          tasks: [
            { id: one.id, title: 'One' },
            { id: two.id, title: 'Two' }
          ]
        }
      })
      expect(data).not.toHaveProperty('releaseScope.projectName')
      expect(data).not.toHaveProperty('releaseScope.milestoneName')

      const [started] = yield* runsOf(workspaceId)

      if (started === undefined) return yield* Effect.die('no Release Run')

      expect(started.inputJson).toMatchObject({
        version: '0.11.0',
        candidate: false,
        releaseWhen: { trigger: 'project', layer: 'team' }
      })

      const header = yield* headerAs(bob, started)

      expect(header.releaseScope).toMatchObject({ projectId, tasks: [{ id: one.id }, { id: two.id }] })
      expect(header.releaseScope).not.toHaveProperty('projectName')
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

      yield* trigger(team, 'project')
      yield* trigger(hidden, 'project')

      const shown = yield* add(team, 'Shown', first)
      const secret = yield* add(hidden, 'Secret', first, bob)

      yield* run(move(hidden, secret.id, 'Done', bob))
      yield* run(move(team, shown.id, 'Done'))

      const released = yield* due()

      expect(released).toHaveLength(1)
      expect(released[0]?.teamId).toBe(team.id)
      expect(released[0]?.data).toMatchObject({
        version: '0.11.0',
        candidate: false,
        releaseScope: { kind: 'project', projectName: '0.11.0', tasks: [{ id: shown.id, title: 'Shown' }] }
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
      const { workspaceId, ada, bob, as, team, projectId, first, second, add, move, due, trigger } =
        yield* releasing('Rerouted')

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
              { projectId, userId: ada },
              { projectId, userId: bob }
            ])
            .onConflictDoNothing()

          return other
        })
      )

      // The public Team releases per Milestone; the private one, whose readers all see the Project, per Project.
      yield* trigger(team, 'milestone')
      yield* trigger(insiders, 'project')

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
        version: '0.11.0',
        candidate: true,
        releaseWhen,
        releaseScope: { kind: 'milestone', projectName: '0.11.0', milestoneName: 'First' }
      })

      const [started] = yield* runsOf(workspaceId)

      if (started === undefined) return yield* Effect.die('no Release Run')

      expect(started.teamId).toBe(insiders.id)
      expect(started.inputJson).toMatchObject({ version: '0.11.0', candidate: true, releaseWhen })
      expect((yield* headerAs(bob, started)).releaseWhen).toEqual(releaseWhen)
    })
  )

  it.effect('takes the release lock only before commit, after the transaction’s Task writes', () =>
    Effect.gen(function* () {
      const { workspaceId, team, first, add, move, due, trigger } = yield* releasing('Together')

      yield* trigger(team, 'project')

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
      expect((yield* due()).map(event => event.data)).toMatchObject([{ version: '0.11.0', candidate: false }])
    })
  )
})
