import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { TaskCommands, TaskKeys, TaskQueries, TeamCommands } from './application'
import { TaskId, TeamKey, UserId, type Actor, type Team } from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `move-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

/** A Workspace with Ada in Engineering and Bob in Operations, each the only member. */
const workspace = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const workspaceId = `${id}-${name}`
    const [ada, bob] = ['ada', 'bob'].map(person => UserId.make(`${workspaceId}-${person}`))

    if (ada === undefined || bob === undefined) return yield* Effect.die('no people')

    yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`

    for (const person of [ada, bob]) {
      yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
        VALUES (${person}, ${person}, ${`${person}@example.com`}, true, now(), now())`
      yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
        VALUES (${`${person}-member`}, ${workspaceId}, ${person}, 'member', now())`
    }

    const as = (person: UserId): Actor => ({ type: 'human', id: person })
    const teams = yield* TeamCommands

    const eng = yield* teams.createFirstTeam({ workspaceId, name: 'Engineering', member: ada, actor: as(ada) })

    const ops = yield* teams.create({
      workspaceId,
      name: 'Operations',
      key: TeamKey.make('OPS'),
      creator: bob,
      actor: as(bob)
    })

    const make = (title: string) =>
      Effect.flatMap(TaskCommands, commands =>
        commands.create({ workspaceId, teamId: eng.id, title, origin: { kind: 'manual' }, actor: as(ada) })
      )

    return { workspaceId, ada, bob, as, eng, ops, make }
  })

const stateNamed = (team: Team, name: string) => {
  const state = team.states.find(candidate => candidate.name === name)

  if (state === undefined) throw new Error(`${team.key} has no ${name}`)

  return state
}

contract('Moving and batching Tasks through the application services on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect('gives a moved Task the next key in its new Team, and its old key still finds it', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, as, eng, ops, make } = yield* workspace('Keys')
        const commands = yield* TaskCommands
        const [first, second] = yield* Effect.forEach(['One', 'Two'], make)

        const opsOwn = yield* commands.create({
          workspaceId,
          teamId: ops.id,
          title: 'Ops own',
          origin: { kind: 'manual' },
          actor: as(ada)
        })

        if (first === undefined || second === undefined) return yield* Effect.die('no Tasks')

        const moved = yield* commands.moveToTeam({ workspaceId, taskId: second.id, actor: as(ada), teamId: ops.id })

        const next = yield* commands.create({
          workspaceId,
          teamId: ops.id,
          title: 'After',
          origin: { kind: 'manual' },
          actor: as(ada)
        })

        const keys = yield* TaskKeys

        expect([opsOwn.key, second.key, moved.key, next.key]).toEqual(['OPS-1', `${eng.key}-2`, 'OPS-2', 'OPS-3'])
        expect(moved.teamId).toBe(ops.id)
        expect(yield* keys.resolve(workspaceId, second.key)).toEqual({ taskId: second.id, key: 'OPS-2' })
        expect(yield* keys.resolve(workspaceId, 'ops-2')).toEqual({ taskId: second.id, key: 'OPS-2' })
      })
    )

    it.effect('previews the key and state a move gives, and records it as one history entry', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, bob, as, eng, ops, make } = yield* workspace('History')
        const commands = yield* TaskCommands
        const task = yield* make('Moving')

        const started = yield* commands.changeState({
          workspaceId,
          taskId: task.id,
          actor: as(ada),
          stateId: stateNamed(eng, 'In Review').id
        })

        const preview = yield* (yield* TaskQueries).previewMove({
          workspaceId,
          taskId: task.id,
          actor: as(bob),
          teamId: ops.id
        })

        const moved = yield* commands.moveToTeam({ workspaceId, taskId: task.id, actor: as(bob), teamId: ops.id })
        const history = yield* (yield* TaskQueries).history({ workspaceId, taskId: task.id })

        expect(preview).toMatchObject({
          key: moved.key,
          state: { id: moved.stateId, name: 'In Progress', category: 'started' },
          triage: false
        })
        expect(history.items.at(-1)).toMatchObject({
          cause: { kind: 'person', userId: bob },
          change: {
            event: 'TaskMovedTeam',
            fromTeamId: eng.id,
            toTeamId: ops.id,
            fromKey: started.key,
            toKey: moved.key,
            fromStateId: stateNamed(eng, 'In Review').id,
            toStateId: stateNamed(ops, 'In Progress').id
          }
        })
        expect(history.items.filter(entry => entry.change.event === 'TaskMovedTeam')).toHaveLength(1)
      })
    )

    it.effect('diverts a non-member’s move of an open Task into the destination’s Triage', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, as, ops, make } = yield* workspace('Triage')
        const task = yield* make('Misfiled')

        const preview = yield* (yield* TaskQueries).previewMove({
          workspaceId,
          taskId: task.id,
          actor: as(ada),
          teamId: ops.id
        })

        const moved = yield* (yield* TaskCommands).moveToTeam({
          workspaceId,
          taskId: task.id,
          actor: as(ada),
          teamId: ops.id
        })

        expect(preview).toMatchObject({ state: { category: 'triage' }, triage: true })
        expect([moved.stateCategory, moved.triageReason]).toEqual(['triage', 'non_member'])
      })
    )

    it.effect('applies one command to many Tasks', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, as, eng, ops, make } = yield* workspace('Batch')
        const commands = yield* TaskCommands
        const tasks = yield* Effect.forEach(['One', 'Two', 'Three'], make)
        const taskIds = tasks.map(task => task.id)
        const change = { workspaceId, taskIds, actor: as(ada) }

        const todo = yield* commands.batch({
          ...change,
          command: { kind: 'changeState', stateId: stateNamed(eng, 'Todo').id }
        })

        const urgent = yield* commands.batch({ ...change, command: { kind: 'setPriority', priority: 'urgent' } })
        const assigned = yield* commands.batch({ ...change, command: { kind: 'assign', assigneeId: ada } })
        const moved = yield* commands.batch({ ...change, command: { kind: 'moveToTeam', teamId: ops.id } })

        expect(todo.map(task => task.stateId)).toEqual(taskIds.map(() => stateNamed(eng, 'Todo').id))
        expect(urgent.map(task => task.priority)).toEqual(['urgent', 'urgent', 'urgent'])
        expect(assigned.map(task => task.assigneeId)).toEqual([ada, ada, ada])
        expect(moved.map(task => task.key)).toEqual(['OPS-1', 'OPS-2', 'OPS-3'])
      })
    )

    it.effect('changes nothing when one Task of a batch is refused, and names that Task', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, as, eng, ops, make } = yield* workspace('Refused')
        const commands = yield* TaskCommands
        const queries = yield* TaskQueries
        const [first, second] = yield* Effect.forEach(['One', 'Two'], make)

        if (first === undefined || second === undefined) return yield* Effect.die('no Tasks')

        const elsewhere = yield* commands.moveToTeam({ workspaceId, taskId: second.id, actor: as(ada), teamId: ops.id })

        const failure = yield* Effect.flip(
          commands.batch({
            workspaceId,
            taskIds: [first.id, second.id],
            actor: as(ada),
            command: { kind: 'changeState', stateId: stateNamed(eng, 'Todo').id }
          })
        )

        const after = yield* queries.get({ workspaceId, ref: first.id })

        expect(failure).toMatchObject({
          _tag: 'TaskBatchFailed',
          taskId: second.id,
          key: elsewhere.key,
          error: { _tag: 'StateNotInTeam' }
        })
        expect(after.state.id).toBe(first.stateId)
      })
    )

    it.effect('reads a batch of Tasks in the order asked, leaving out ids its Workspace has no Task for', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, as, ops, make } = yield* workspace('Views')
        const other = yield* workspace('Elsewhere')
        const commands = yield* TaskCommands
        const queries = yield* TaskQueries
        const [first, second] = yield* Effect.forEach(['One', 'Two'], make)
        const foreign = yield* other.make('Foreign')

        if (first === undefined || second === undefined) return yield* Effect.die('no Tasks')

        yield* commands.moveToTeam({ workspaceId, taskId: second.id, actor: as(ada), teamId: ops.id })

        const views = yield* queries.getAll({
          workspaceId,
          taskIds: [second.id, foreign.id, TaskId.make('missing'), first.id]
        })

        expect(views.map(view => [view.key, view.team.key])).toEqual([
          ['OPS-1', 'OPS'],
          [first.key, first.key.split('-')[0]]
        ])
        expect(views).toEqual(
          yield* Effect.forEach([second, first], task => queries.get({ workspaceId, ref: task.id }))
        )
      })
    )
  })
})
