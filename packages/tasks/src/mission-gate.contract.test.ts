import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { MissionCommands, MissionGate, MissionQueries, TaskCommands, TaskQueries, TeamCommands } from './application'
import {
  MilestoneId,
  TaskId,
  TeamKey,
  UserId,
  type MissionId,
  type Actor,
  type StateCategory,
  type Team
} from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `mission-gate-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const stateIn = (team: Team, category: StateCategory) => {
  const state = team.states.find(candidate => candidate.category === category)

  if (state === undefined) throw new Error(`${team.key} has no ${category} state`)

  return state.id
}

/** A Workspace with Ada in it, a Team, and a Mission she leads with a Promise. */
const workspace = (name: string, promise: string | null = 'Builds finish') =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const workspaceId = `${id}-${name}`
    const ada = UserId.make(`${workspaceId}-ada`)

    yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`
    yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
      VALUES (${ada}, 'Ada', ${`${ada}@example.com`}, true, now(), now())`
    yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
      VALUES (${`${ada}-member`}, ${workspaceId}, ${ada}, 'member', now())`

    const actor: Actor = { type: 'human', id: ada }
    const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor })
    const missions = yield* MissionCommands

    const mission = yield* missions.create({
      workspaceId,
      name: `${name} Mission`,
      ...(promise === null ? undefined : { promise }),
      actor
    })

    const tasks = yield* TaskCommands

    const task = (title: string, category: StateCategory = 'backlog', projectId: MissionId | undefined = mission.id) =>
      tasks.create({
        workspaceId,
        teamId: team.id,
        title,
        stateId: stateIn(team, category),
        ...(projectId === undefined ? undefined : { projectId }),
        origin: { kind: 'manual' },
        actor
      })

    const ensure = (input: {
      readonly criteria?: readonly string[]
      readonly blockerTaskIds?: readonly string[]
      readonly fromTaskId?: string
      readonly missionId?: MissionId
    }) =>
      Effect.flatMap(MissionGate, gate =>
        gate.ensure({
          workspaceId,
          missionId: input.missionId ?? mission.id,
          criteria: input.criteria ?? [],
          blockerTaskIds: (input.blockerTaskIds ?? []).map(each => TaskId.make(each)),
          ...(input.fromTaskId === undefined ? undefined : { fromTaskId: TaskId.make(input.fromTaskId) }),
          actor
        })
      )

    const gateOf = (missionId: MissionId = mission.id) =>
      Effect.map(
        Effect.flatMap(MissionQueries, queries => queries.get({ workspaceId, projectId: missionId })),
        view => view.gateTaskId
      )

    return { workspaceId, ada, actor, team, mission, task, ensure, gateOf, tasks, missions }
  })

const blockersOf = (taskId: string) =>
  Effect.flatMap(PgClient.PgClient, sql =>
    Effect.map(
      sql<{
        taskId: string
      }>`SELECT task_id AS "taskId" FROM task_relations WHERE related_task_id = ${taskId} AND kind = 'blocks'`,
      rows => rows.map(row => row.taskId).sort()
    )
  )

contract("A Mission's gate Task through missions.gate.ensure on Postgres", () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect(
      'makes one gate in Backlog with its criteria and the Promise, relates blockers, and appends each criterion once',
      () =>
        Effect.gen(function* () {
          const { ensure, task, gateOf } = yield* workspace('Makes')
          const api = yield* task('API')
          const web = yield* task('Web')

          const gate = yield* ensure({ criteria: ['Deployed'], blockerTaskIds: [api.id] })

          expect(gate).toMatchObject({
            title: 'Gate: Makes Mission',
            stateCategory: 'backlog',
            promise: 'Builds finish',
            acceptanceCriteria: ['Deployed', "The Mission's Promise holds: Builds finish"]
          })
          expect(gate.milestoneId).toBeUndefined()
          expect(yield* gateOf()).toBe(gate.id)

          const again = yield* ensure({ criteria: ['Deployed', 'Measured'], blockerTaskIds: [api.id, web.id] })

          expect(again.id).toBe(gate.id)
          expect(again.acceptanceCriteria).toEqual([
            'Deployed',
            "The Mission's Promise holds: Builds finish",
            'Measured'
          ])
          expect(yield* blockersOf(gate.id)).toEqual([api.id, web.id].sort())

          const replayed = yield* ensure({ criteria: ['Deployed', 'Measured'], blockerTaskIds: [api.id, web.id] })

          expect(replayed.acceptanceCriteria).toEqual(again.acceptanceCriteria)
        })
    )

    it.effect('ends two concurrent calls for a Mission without a gate with one gate Task', () =>
      Effect.gen(function* () {
        const { ensure, gateOf, mission } = yield* workspace('Concurrent')
        const sql = yield* PgClient.PgClient

        const [first, second] = yield* Effect.all([ensure({ criteria: ['One'] }), ensure({ criteria: ['Two'] })], {
          concurrency: 'unbounded'
        })

        expect(first.id).toBe(second.id)
        expect(yield* gateOf()).toBe(first.id)

        const made = yield* sql<{
          count: string
        }>`SELECT count(*)::text AS count FROM tasks WHERE mission_id = ${mission.id}`

        expect(made[0]?.count).toBe('1')
      })
    )

    it.effect('refuses a blocker the gate already blocks with GateCycle, and changes nothing', () =>
      Effect.gen(function* () {
        const { ensure, task, workspaceId, actor, tasks } = yield* workspace('Cycle')
        const gate = yield* ensure({ criteria: [] })
        const after = yield* task('After the gate')
        const later = yield* task('Later still')

        yield* tasks.addRelation({ workspaceId, taskId: gate.id, relatedTaskId: after.id, kind: 'blocks', actor })
        yield* tasks.addRelation({ workspaceId, taskId: after.id, relatedTaskId: later.id, kind: 'blocks', actor })

        const refused = yield* Effect.flip(ensure({ criteria: ['New'], blockerTaskIds: [later.id] }))

        expect(refused).toMatchObject({ _tag: 'GateCycle', taskId: later.key })

        const unchanged = yield* Effect.flatMap(TaskQueries, queries => queries.get({ workspaceId, ref: gate.id }))

        expect(unchanged.acceptanceCriteria).not.toContain('New')
      })
    )

    it.effect('takes the gate itself among its blockers as no blocker', () =>
      Effect.gen(function* () {
        const { ensure, task } = yield* workspace('Itself')
        const gate = yield* ensure({ criteria: [] })
        const api = yield* task('API')

        expect((yield* ensure({ blockerTaskIds: [gate.id, api.id] })).id).toBe(gate.id)
        expect(yield* blockersOf(gate.id)).toEqual([api.id])
      })
    )

    it.effect(
      'keeps a gate in a private Team the caller cannot read as the gate, never making another or naming it',
      () =>
        Effect.gen(function* () {
          const { ensure, workspaceId, ada, actor, mission, tasks, gateOf } = yield* workspace('Hidden')
          const sql = yield* PgClient.PgClient
          const teams = yield* TeamCommands
          const bob = UserId.make(`${workspaceId}-bob`)

          const hiddenTeam = yield* teams.create({
            workspaceId,
            name: 'Private',
            key: TeamKey.make('PRV'),
            creator: ada,
            actor
          })

          yield* teams.setVisibility({ teamId: hiddenTeam.id, workspaceId, visibility: 'private', actor })

          const hidden = yield* tasks.create({
            workspaceId,
            teamId: hiddenTeam.id,
            title: 'Prove it',
            stateId: stateIn(hiddenTeam, 'backlog'),
            projectId: mission.id,
            origin: { kind: 'manual' },
            actor
          })

          yield* ensure({ fromTaskId: hidden.id })
          yield* tasks.changeState({ workspaceId, taskId: hidden.id, stateId: stateIn(hiddenTeam, 'started'), actor })

          const asBob = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            Effect.provideService(effect, TeamReader, { person: bob })

          const refusedToBob = () =>
            Effect.map(Effect.flip(asBob(ensure({ criteria: ['More'] }))), error => {
              expect(error).toEqual(expect.objectContaining({ _tag: 'GateUnreadable', missionId: mission.id }))
              expect(`${JSON.stringify(error)} ${error.message}`).not.toMatch(
                new RegExp(`${hidden.key}|${hidden.id}|started`)
              )
            })

          yield* refusedToBob()
          yield* tasks.changeState({ workspaceId, taskId: hidden.id, stateId: stateIn(hiddenTeam, 'backlog'), actor })
          yield* refusedToBob()

          const kept = yield* Effect.flatMap(TaskQueries, queries => queries.get({ workspaceId, ref: hidden.id }))

          expect(kept.acceptanceCriteria).not.toContain('More')

          expect(yield* gateOf()).toBe(hidden.id)

          const made = yield* sql<{
            count: string
          }>`SELECT count(*)::text AS count FROM tasks WHERE mission_id = ${mission.id}`

          expect(made[0]?.count).toBe('1')
        })
    )

    it.effect('files no gate into a Mission without a Promise', () =>
      Effect.gen(function* () {
        const { ensure, gateOf, mission } = yield* workspace('Unpromised', null)
        const sql = yield* PgClient.PgClient

        expect(yield* Effect.flip(ensure({ criteria: ['Deployed'] }))).toMatchObject({ _tag: 'MissionHasNoPromise' })
        expect(yield* gateOf()).toBeUndefined()

        const made = yield* sql<{
          count: string
        }>`SELECT count(*)::text AS count FROM tasks WHERE mission_id = ${mission.id}`

        expect(made[0]?.count).toBe('0')
      })
    )

    it.effect('refuses with GateInProgress once the gate is in pickup or completed, never moving it back', () =>
      Effect.gen(function* () {
        const { ensure, team, tasks, workspaceId, actor } = yield* workspace('Proving')
        const gate = yield* ensure({ criteria: [] })

        for (const category of ['unstarted', 'completed'] as const) {
          yield* tasks.changeState({ workspaceId, taskId: gate.id, stateId: stateIn(team, category), actor })

          expect(yield* Effect.flip(ensure({ criteria: ['More'] }))).toMatchObject({
            _tag: 'GateInProgress',
            taskId: gate.key,
            state: category
          })

          const kept = yield* Effect.flatMap(TaskQueries, queries => queries.get({ workspaceId, ref: gate.id }))

          expect(kept.acceptanceCriteria).not.toContain('More')
        }
      })
    )

    it.effect('adopts a Backlog Task of the Mission, and refuses one in a Milestone or another Mission', () =>
      Effect.gen(function* () {
        const { ensure, task, missions, workspaceId, actor, mission, tasks, gateOf } = yield* workspace('Adopts')
        const other = yield* missions.create({ workspaceId, name: 'Other', promise: 'Other holds', actor })
        const elsewhere = yield* task('Elsewhere', 'backlog', other.id)

        expect(yield* Effect.flip(ensure({ fromTaskId: elsewhere.id }))).toMatchObject({
          _tag: 'GateAdoptionRefused',
          reason: 'it is not a Task in this Mission'
        })

        const staged = yield* missions.addMilestone({ workspaceId, projectId: mission.id, name: 'Alpha', actor })
        const milestoneId = staged.milestones[0]?.id ?? MilestoneId.make('')
        const planned = yield* task('In Alpha')

        yield* tasks.plan({ workspaceId, taskId: planned.id, actor, projectId: mission.id, milestoneId })

        expect(yield* Effect.flip(ensure({ fromTaskId: planned.id }))).toMatchObject({
          _tag: 'GateAdoptionRefused',
          reason: 'it is in a Milestone'
        })
        expect(yield* gateOf()).toBeUndefined()

        const chosen = yield* task('Prove it')
        const adopted = yield* ensure({ fromTaskId: chosen.id, criteria: ['Shown'] })

        expect(adopted).toMatchObject({ id: chosen.id, title: 'Gate: Adopts Mission', promise: 'Builds finish' })
        expect(yield* gateOf()).toBe(chosen.id)
      })
    )
  })
})
