import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { events, members, organizations, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { MissionCommands, TaskCommands, TeamCommands, VisionCommands } from '@kitman/tasks/application'
import { UserId, type Actor, type Team } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, asc, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { MissionEventsLive } from './mission-events'
import { TaskEventAdmissionLive } from './task-events'
import { VisionEventAdmissionLive } from './vision-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `pm-events-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const recorders = Layer.mergeAll(TaskEventAdmissionLive, MissionEventsLive, VisionEventAdmissionLive).pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

const runtime = ManagedRuntime.make(
  Layer.mergeAll(database, TasksLive.pipe(Layer.provide(recorders))).pipe(Layer.provideMerge(client))
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

/** A Workspace with Ada in it and her first Team. */
const workspace = (name: string) =>
  run(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const workspaceId = `${id}-${name}`
      const ada = UserId.make(`${workspaceId}-ada`)
      const bob = UserId.make(`${workspaceId}-bob`)
      const now = toDate(wallClockMillis())

      yield* db.insert(organizations).values({ id: workspaceId, name, slug: workspaceId, createdAt: now })

      for (const person of [ada, bob]) {
        yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.com` })
        yield* db
          .insert(members)
          .values({ id: `${person}-member`, organizationId: workspaceId, userId: person, createdAt: now })
      }

      const actor: Actor = { type: 'human', id: ada }
      const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor })

      return { workspaceId, ada, bob, actor, team }
    })
  )

const recorded = (workspaceId: string, types: readonly string[]) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      db
        .select({ eventType: events.eventType, data: events.payloadJson, correlation: events.correlationJson })
        .from(events)
        .where(and(eq(events.workspaceId, workspaceId), inArray(events.eventType, [...types])))
        .orderBy(asc(events.sequence))
    )
  )

const stateOf = (team: Team, name: string) => {
  const state = team.states.find(candidate => candidate.name === name)

  if (state === undefined) throw new Error(`no ${name}`)

  return state.id
}

contract('Events a PM drives on, recorded on Postgres', () => {
  afterAll(() => runtime.dispose())

  it.live("correlates a Task's state change with its Mission and that Mission's Vision", () =>
    Effect.gen(function* () {
      const { workspaceId, actor, team } = yield* workspace('Correlated')

      const taskId = yield* run(
        Effect.gen(function* () {
          const vision = yield* (yield* VisionCommands).create({ workspaceId, name: 'Calm', actor })
          const mission = yield* (yield* MissionCommands).create({ workspaceId, name: 'Stable', actor })

          yield* (yield* VisionCommands).linkProject({ workspaceId, visionId: vision.id, projectId: mission.id, actor })

          const tasks = yield* TaskCommands

          const task = yield* tasks.create({
            workspaceId,
            teamId: team.id,
            title: 'Placed',
            projectId: mission.id,
            origin: { kind: 'manual' },
            actor
          })

          yield* tasks.changeState({ workspaceId, taskId: task.id, stateId: stateOf(team, 'Todo'), actor })

          return { taskId: task.id, missionId: mission.id, visionId: vision.id }
        })
      )

      const [moved] = yield* recorded(workspaceId, ['task.state_changed'])

      expect(moved?.correlation).toEqual({
        taskId: taskId.taskId,
        missionId: taskId.missionId,
        visionId: taskId.visionId
      })
    })
  )

  it.live(
    'records milestone.closed once as its last open Task closes, with no release trigger set, and again after a reopen',
    () =>
      Effect.gen(function* () {
        const { workspaceId, actor, team } = yield* workspace('Milestone')

        const placed = yield* run(
          Effect.gen(function* () {
            const missions = yield* MissionCommands
            const mission = yield* missions.create({ workspaceId, name: 'Shipping', actor })

            const withMilestone = yield* missions.addMilestone({
              workspaceId,
              projectId: mission.id,
              name: 'Beta',
              actor
            })

            const milestoneId = withMilestone.milestones[0]?.id

            if (milestoneId === undefined) return yield* Effect.die('no Milestone')

            const tasks = yield* TaskCommands

            const inMilestone = yield* Effect.forEach(['One', 'Two'], title =>
              Effect.flatMap(
                tasks.create({
                  workspaceId,
                  teamId: team.id,
                  title,
                  projectId: mission.id,
                  origin: { kind: 'manual' },
                  actor
                }),
                task => tasks.plan({ workspaceId, taskId: task.id, projectId: mission.id, milestoneId, actor })
              )
            )

            return { missionId: mission.id, milestoneId, tasks: inMilestone.map(task => task.id) }
          })
        )

        const [one, two] = placed.tasks

        if (one === undefined || two === undefined) return yield* Effect.die('no Tasks')

        const move = (taskId: (typeof placed.tasks)[number], state: string) =>
          run(
            Effect.flatMap(TaskCommands, tasks =>
              tasks.changeState({ workspaceId, taskId, stateId: stateOf(team, state), actor })
            )
          )

        yield* move(one, 'Done')
        expect(yield* recorded(workspaceId, ['milestone.closed'])).toEqual([])

        yield* move(two, 'Canceled')
        yield* move(two, 'Duplicate')

        const closed = { missionId: placed.missionId, milestoneId: placed.milestoneId }

        expect((yield* recorded(workspaceId, ['milestone.closed'])).map(event => event.data)).toEqual([closed])

        yield* move(two, 'Todo')
        yield* move(two, 'Done')

        expect((yield* recorded(workspaceId, ['milestone.closed'])).map(event => event.data)).toEqual([closed, closed])
      })
  )

  it.live('records Mission and Vision status, lead, owner and Vision-link changes with the ids they name', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, bob, actor } = yield* workspace('Changes')

      const ids = yield* run(
        Effect.gen(function* () {
          const missions = yield* MissionCommands
          const visions = yield* VisionCommands
          const standalone = yield* missions.create({ workspaceId, name: 'Alone', actor })

          yield* missions.update({ workspaceId, projectId: standalone.id, status: 'active', actor })
          yield* missions.update({ workspaceId, projectId: standalone.id, leadId: bob, actor })
          // As a PM moves it, for the person it acts for.
          yield* missions.update({
            workspaceId,
            projectId: standalone.id,
            targetDate: '2027-01-10',
            actor: { type: 'agent', id: 'run:pm-1', onBehalfOf: bob }
          })
          yield* missions.update({ workspaceId, projectId: standalone.id, targetDate: '2027-01-10', actor })
          yield* missions.update({ workspaceId, projectId: standalone.id, targetDate: null, actor })

          const first = yield* visions.create({ workspaceId, name: 'First', actor })
          const second = yield* visions.create({ workspaceId, name: 'Second', actor })

          yield* visions.update({ workspaceId, visionId: first.id, status: 'active', actor })
          yield* visions.update({ workspaceId, visionId: first.id, ownerId: bob, actor })
          // Bob leads the Mission now, so he moves it between Visions.
          const lead: Actor = { type: 'human', id: bob }

          yield* visions.linkProject({ workspaceId, visionId: first.id, projectId: standalone.id, actor: lead })
          yield* visions.linkProject({ workspaceId, visionId: second.id, projectId: standalone.id, actor: lead })

          return { missionId: standalone.id, first: first.id, second: second.id }
        })
      )

      const changes = yield* recorded(workspaceId, [
        'mission.status_changed',
        'mission.lead_changed',
        'mission.target_date_changed',
        'mission.vision_changed',
        'vision.status_changed',
        'vision.owner_changed'
      ])

      expect(changes.map(event => [event.eventType, event.data, event.correlation])).toEqual([
        [
          'mission.status_changed',
          { missionId: ids.missionId, from: 'planned', to: 'active' },
          { missionId: ids.missionId }
        ],
        ['mission.lead_changed', { missionId: ids.missionId, from: ada, to: bob }, { missionId: ids.missionId }],
        ['mission.target_date_changed', { missionId: ids.missionId, to: '2027-01-10' }, { missionId: ids.missionId }],
        ['mission.target_date_changed', { missionId: ids.missionId, from: '2027-01-10' }, { missionId: ids.missionId }],
        ['vision.status_changed', { visionId: ids.first, from: 'planned', to: 'active' }, { visionId: ids.first }],
        ['vision.owner_changed', { visionId: ids.first, from: ada, to: bob }, { visionId: ids.first }],
        [
          'mission.vision_changed',
          { missionId: ids.missionId, to: ids.first },
          { missionId: ids.missionId, visionId: [ids.first] }
        ],
        [
          'mission.vision_changed',
          { missionId: ids.missionId, from: ids.first, to: ids.second },
          { missionId: ids.missionId, visionId: [ids.first, ids.second] }
        ]
      ])
    })
  )
})
