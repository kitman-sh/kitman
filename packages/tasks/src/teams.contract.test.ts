import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { createId } from '@kitman/core'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { TaskCommands, TaskQueries, TeamCommands, TeamQueries } from './application'
import {
  MemberNotInWorkspace,
  TeamId,
  TeamKey,
  TeamKeyTaken,
  TeamNotFound,
  UserId,
  WorkflowChangeRefused,
  type Actor,
  type Team,
  type WorkflowStateId
} from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `teams-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const actor: Actor = { type: 'human', id: `${id}-ada` }

/** A Workspace with two people in it, and a team made the way Repositories make one today. */
const workspace = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const workspaceId = `${id}-${name}`

    yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`

    for (const person of ['ada', 'bob', 'eve']) {
      const userId = `${workspaceId}-${person}`

      yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
        VALUES (${userId}, ${person}, ${`${userId}@example.com`}, true, now(), now())`

      if (person !== 'eve')
        yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
          VALUES (${`${userId}-member`}, ${workspaceId}, ${userId}, 'member', now())`
    }

    return {
      workspaceId,
      ada: UserId.make(`${workspaceId}-ada`),
      bob: UserId.make(`${workspaceId}-bob`),
      /** Has an account, but is not in this Workspace. */
      eve: UserId.make(`${workspaceId}-eve`),
      team: (teamName: string) =>
        Effect.gen(function* () {
          const teamId = TeamId.make(`${workspaceId}-${teamName}`)

          yield* sql`INSERT INTO teams (id, name, organization_id, created_at, updated_at)
            VALUES (${teamId}, ${teamName}, ${workspaceId}, now(), now())`

          return teamId
        })
    }
  })

contract('Teams through the application services on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client))(it => {
    it.effect('creates a Workspace’s first Team, named after it, with its creator in it', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, bob } = yield* workspace('Acme')

        const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name: 'Acme', member: ada, actor })

        expect(team).toMatchObject({ name: 'Acme', key: 'ACM', triageEnabled: true })
        expect(team.states.map(state => state.name)).toEqual([
          'Triage',
          'Backlog',
          'Todo',
          'Ready for agents',
          'In Progress',
          'In Review',
          'Blocked',
          'Done',
          'Canceled',
          'Duplicate'
        ])

        const queries = yield* TeamQueries

        expect(yield* queries.list({ workspaceId, viewer: ada })).toEqual({
          items: [
            {
              id: team.id,
              key: 'ACM',
              name: 'Acme',
              visibility: 'workspace',
              memberCount: 1,
              isMember: true,
              openTaskCount: 0
            }
          ]
        })
        expect((yield* queries.list({ workspaceId, viewer: bob })).items[0]?.isMember).toBe(false)
      })
    )

    it.effect('gives a team a Team record once, with a key no other Team key or reserved prefix has', () =>
      Effect.gen(function* () {
        const { workspaceId, team } = yield* workspace('Ops')
        const sql = yield* PgClient.PgClient
        const commands = yield* TeamCommands

        yield* sql`INSERT INTO team_keys (workspace_id, key, status) VALUES (${workspaceId}, 'OPS', 'reserved')`

        const ops = yield* commands.register({ teamId: yield* team('Ops'), workspaceId, name: 'Ops', actor })
        const again = yield* commands.register({ teamId: ops.id, workspaceId, name: 'Ops', actor })

        const platform = yield* commands.register({
          teamId: yield* team('Platform'),
          workspaceId,
          name: 'Platform',
          actor
        })

        expect([ops.key, again.key, platform.key]).toEqual(['OPS2', 'OPS2', 'PLA'])
        expect(again.states).toEqual(ops.states)
        expect(
          (yield* (yield* TeamQueries).list({ workspaceId })).items.map(item => [item.name, item.key, item.memberCount])
        ).toEqual([
          ['Ops', 'OPS2', 0],
          ['Platform', 'PLA', 0]
        ])
      })
    )

    it.effect('creates a Team with its creator in it and the default workflow', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, bob } = yield* workspace('Make')
        const commands = yield* TeamCommands

        const team = yield* commands.create({ workspaceId, name: 'Data Platform', creator: ada, actor })

        const chosen = yield* commands.create({
          workspaceId,
          name: 'Mobile',
          key: TeamKey.make('APP'),
          description: 'iOS and Android',
          creator: bob,
          actor
        })

        expect(team).toMatchObject({ key: 'DP', triageEnabled: true, revision: 1 })
        expect(team.states).toHaveLength(10)
        expect(yield* (yield* TeamQueries).get({ teamId: team.id, workspaceId, viewer: ada })).toMatchObject({
          memberCount: 1,
          isMember: true,
          members: [{ id: ada, name: 'ada' }],
          nonMembers: [{ id: bob, name: 'bob' }]
        })
        expect(chosen).toMatchObject({ key: 'APP', description: 'iOS and Android' })
        expect(
          yield* Effect.flip(commands.create({ workspaceId, name: 'X', key: TeamKey.make('APP'), creator: ada, actor }))
        ).toEqual(new TeamKeyTaken({ key: 'APP' }))
        expect((yield* (yield* TeamQueries).list({ workspaceId })).items.map(item => item.name)).toEqual([
          'Data Platform',
          'Mobile'
        ])
      })
    )

    it.effect('lists each Team with how many of its Tasks are still open', () =>
      Effect.gen(function* () {
        const { workspaceId, ada } = yield* workspace('Open')
        const teams = yield* TeamCommands
        const tasks = yield* TaskCommands
        const web = yield* teams.create({ workspaceId, name: 'Web', creator: ada, actor })

        yield* teams.create({ workspaceId, name: 'Api', creator: ada, actor })

        const inCategory = (category: string) => web.states.find(state => state.category === category)?.id

        const task = (stateId: WorkflowStateId | undefined) =>
          tasks.create({
            workspaceId,
            teamId: web.id,
            title: 'Work',
            ...(stateId === undefined ? undefined : { stateId }),
            origin: { kind: 'manual' },
            actor
          })

        for (const category of ['triage', 'backlog', 'started', 'completed', 'canceled', 'duplicate'])
          yield* task(inCategory(category))

        expect(
          (yield* (yield* TeamQueries).list({ workspaceId })).items.map(item => [item.name, item.openTaskCount])
        ).toEqual([
          ['Api', 0],
          ['Web', 3]
        ])
      })
    )

    it.effect('renames a Team and changes its description', () =>
      Effect.gen(function* () {
        const { workspaceId, ada } = yield* workspace('Rename')
        const commands = yield* TeamCommands
        const team = yield* commands.create({ workspaceId, name: 'Web', description: 'Site', creator: ada, actor })

        const renamed = yield* commands.update({ teamId: team.id, workspaceId, name: 'Web Platform', actor })
        const cleared = yield* commands.update({ teamId: team.id, workspaceId, description: '', actor })

        expect(renamed).toMatchObject({ name: 'Web Platform', key: 'WEB', description: 'Site', revision: 2 })
        expect(cleared).not.toHaveProperty('description')
        expect(yield* (yield* TeamQueries).get({ teamId: team.id, workspaceId })).toMatchObject({
          name: 'Web Platform',
          key: 'WEB'
        })
      })
    )

    it.effect('keeps the previous key, and refuses any current, previous or reserved key', () =>
      Effect.gen(function* () {
        const { workspaceId, ada } = yield* workspace('Keys')
        const sql = yield* PgClient.PgClient
        const commands = yield* TeamCommands
        const web = yield* commands.create({ workspaceId, name: 'Web', creator: ada, actor })
        const api = yield* commands.create({ workspaceId, name: 'Api', creator: ada, actor })

        yield* sql`INSERT INTO team_keys (workspace_id, key, status) VALUES (${workspaceId}, 'OLD', 'reserved')`

        const rekeyed = yield* commands.update({ teamId: web.id, workspaceId, key: TeamKey.make('SITE'), actor })

        const refusal = (key: string) =>
          Effect.flip(commands.update({ teamId: api.id, workspaceId, key: TeamKey.make(key), actor }))

        expect(rekeyed.key).toBe('SITE')
        expect(
          yield* sql<{ readonly key: string; readonly status: string }>`
            SELECT key, status FROM team_keys WHERE team_id = ${web.id} ORDER BY key`
        ).toEqual([
          { key: 'SITE', status: 'current' },
          { key: 'WEB', status: 'previous' }
        ])
        expect(yield* refusal('SITE')).toEqual(new TeamKeyTaken({ key: 'SITE' }))
        expect(yield* refusal('WEB')).toEqual(new TeamKeyTaken({ key: 'WEB' }))
        expect(yield* refusal('OLD')).toEqual(new TeamKeyTaken({ key: 'OLD' }))
        expect((yield* (yield* TeamQueries).get({ teamId: api.id, workspaceId })).key).toBe('API')
      })
    )

    it.effect('lets a Workspace member join and leave a Team', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, bob } = yield* workspace('Join')
        const commands = yield* TeamCommands
        const queries = yield* TeamQueries
        const team = yield* commands.create({ workspaceId, name: 'Ops', creator: ada, actor })
        const asBob: Actor = { type: 'human', id: bob }

        yield* commands.addMember({ teamId: team.id, workspaceId, userId: bob, actor: asBob })
        yield* commands.addMember({ teamId: team.id, workspaceId, userId: bob, actor: asBob })
        const joined = yield* queries.get({ teamId: team.id, workspaceId, viewer: bob })

        yield* commands.removeMember({ teamId: team.id, workspaceId, userId: bob, actor: asBob })
        const left = yield* queries.get({ teamId: team.id, workspaceId, viewer: bob })

        expect(joined).toMatchObject({ memberCount: 2, isMember: true })
        expect(left).toMatchObject({ memberCount: 1, isMember: false, nonMembers: [{ id: bob }] })
      })
    )

    it.effect('adds and removes another member, but only someone in the Workspace', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, bob, eve } = yield* workspace('Members')
        const commands = yield* TeamCommands
        const queries = yield* TeamQueries
        const team = yield* commands.create({ workspaceId, name: 'Design', creator: ada, actor })
        const membership = { teamId: team.id, workspaceId, actor }

        yield* commands.addMember({ ...membership, userId: bob })
        const added = yield* queries.get({ teamId: team.id, workspaceId })

        yield* commands.removeMember({ ...membership, userId: ada })
        const removed = yield* queries.get({ teamId: team.id, workspaceId })

        expect(added.members.map(member => member.id)).toEqual([ada, bob])
        expect(removed.members.map(member => member.id)).toEqual([bob])
        expect(yield* Effect.flip(commands.addMember({ ...membership, userId: eve }))).toEqual(
          new MemberNotInWorkspace({ userId: eve })
        )
      })
    )

    it.effect('finds no Team in another Workspace', () =>
      Effect.gen(function* () {
        const { workspaceId, ada } = yield* workspace('Here')
        const other = yield* workspace('There')
        const team = yield* (yield* TeamCommands).create({ workspaceId, name: 'Core', creator: ada, actor })
        const missing = new TeamNotFound({ teamId: team.id })

        expect(
          yield* Effect.flip(
            (yield* TeamCommands).update({ teamId: team.id, workspaceId: other.workspaceId, name: 'X', actor })
          )
        ).toEqual(missing)
        expect(
          yield* Effect.flip((yield* TeamQueries).get({ teamId: team.id, workspaceId: other.workspaceId }))
        ).toEqual(missing)
      })
    )
  })
})

contract('A Team’s workflow through the application services on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client))(it => {
    const flowTeam = (name: string) =>
      Effect.gen(function* () {
        const { workspaceId, ada } = yield* workspace(name)
        const team = yield* (yield* TeamCommands).create({ workspaceId, name, creator: ada, actor })

        const stateNamed = (stateName: string, of: Team = team) => {
          const found = of.states.find(state => state.name === stateName)

          if (found === undefined) throw new Error(`no ${stateName} state`)

          return found.id
        }

        const member: Actor = { type: 'human', id: ada }

        return { workspaceId, team, member, ref: { teamId: team.id, workspaceId, actor }, stateNamed }
      })

    it.effect('deletes a state, moving its Tasks to the replacement with history caused by the workflow change', () =>
      Effect.gen(function* () {
        const { workspaceId, team, member, ref, stateNamed } = yield* flowTeam('Delete')
        const tasks = yield* TaskCommands

        const reviewing = yield* tasks.create({
          workspaceId,
          teamId: team.id,
          title: 'Under review',
          stateId: stateNamed('In Review'),
          origin: { kind: 'manual' },
          actor: member
        })

        const waiting = yield* tasks.create({
          workspaceId,
          teamId: team.id,
          title: 'Waiting',
          origin: { kind: 'manual' },
          actor: member
        })

        const before = yield* (yield* TeamQueries).get({ teamId: team.id, workspaceId })

        expect(before.states.find(state => state.name === 'In Review')?.taskCount).toBe(1)

        yield* (yield* TeamCommands).deleteState({
          ...ref,
          stateId: stateNamed('In Review'),
          replacementStateId: stateNamed('In Progress')
        })

        const after = yield* (yield* TeamQueries).get({ teamId: team.id, workspaceId })

        expect(after.states.map(state => [state.name, state.taskCount])).toEqual([
          ['Triage', 0],
          ['Backlog', 1],
          ['Todo', 0],
          ['Ready for agents', 0],
          ['In Progress', 1],
          ['Blocked', 0],
          ['Done', 0],
          ['Canceled', 0],
          ['Duplicate', 0]
        ])

        const history = yield* (yield* TaskQueries).history({ workspaceId, taskId: reviewing.id })

        expect(history.items.at(-1)).toMatchObject({
          actor,
          cause: { kind: 'workflow', teamId: team.id },
          change: {
            event: 'TaskStateChanged',
            fromStateId: stateNamed('In Review'),
            toStateId: stateNamed('In Progress')
          }
        })
        expect((yield* (yield* TaskQueries).history({ workspaceId, taskId: waiting.id })).items).toHaveLength(1)
      })
    )

    it.effect('reorders the states of a category', () =>
      Effect.gen(function* () {
        const { workspaceId, team, ref, stateNamed } = yield* flowTeam('Reorder')

        yield* (yield* TeamCommands).reorderStates({
          ...ref,
          category: 'started',
          stateIds: [stateNamed('In Review'), stateNamed('In Progress'), stateNamed('Blocked')]
        })

        expect(
          (yield* (yield* TeamQueries).get({ teamId: team.id, workspaceId })).states.map(state => state.name)
        ).toEqual([
          'Triage',
          'Backlog',
          'Todo',
          'Ready for agents',
          'In Review',
          'In Progress',
          'Blocked',
          'Done',
          'Canceled',
          'Duplicate'
        ])
      })
    )

    it.effect('adds, renames and recolours a state, and refuses a triage one', () =>
      Effect.gen(function* () {
        const { workspaceId, team, ref } = yield* flowTeam('Shape')
        const commands = yield* TeamCommands

        const added = yield* commands.addState({ ...ref, name: 'Waiting', category: 'started', color: '#ef4444' })
        const waiting = added.states.find(state => state.name === 'Waiting')

        if (waiting === undefined) throw new Error('no Waiting state')

        yield* commands.updateState({ ...ref, stateId: waiting.id, name: 'Stuck', color: '#dc2626' })

        expect(
          (yield* (yield* TeamQueries).get({ teamId: team.id, workspaceId })).states.find(
            state => state.id === waiting.id
          )
        ).toMatchObject({ name: 'Stuck', category: 'started', color: '#dc2626', position: 7, taskCount: 0 })
        expect(
          yield* Effect.flip(commands.addState({ ...ref, name: 'Inbox', category: 'triage', color: '#000000' }))
        ).toBeInstanceOf(WorkflowChangeRefused)
      })
    )

    it.effect('sets the default state, which new Tasks then land in', () =>
      Effect.gen(function* () {
        const { workspaceId, team, member, ref, stateNamed } = yield* flowTeam('Default')

        yield* (yield* TeamCommands).setDefaultState({ ...ref, stateId: stateNamed('Todo') })

        const task = yield* (yield* TaskCommands).create({
          workspaceId,
          teamId: team.id,
          title: 'Lands in Todo',
          origin: { kind: 'manual' },
          actor: member
        })

        expect(task.stateId).toBe(stateNamed('Todo'))
        expect((yield* (yield* TeamQueries).get({ teamId: team.id, workspaceId })).defaultStateId).toBe(
          stateNamed('Todo')
        )
      })
    )

    it.effect('sets the milestone mapping, and replaces a deleted mapped state with its replacement', () =>
      Effect.gen(function* () {
        const { workspaceId, team, ref, stateNamed } = yield* flowTeam('Milestones')
        const commands = yield* TeamCommands

        yield* commands.setMilestoneMapping({
          ...ref,
          milestoneMapping: { started: stateNamed('In Progress'), failed: stateNamed('Todo') }
        })

        expect((yield* (yield* TeamQueries).get({ teamId: team.id, workspaceId })).milestoneMapping).toEqual({
          started: stateNamed('In Progress'),
          failed: stateNamed('Todo')
        })

        yield* commands.deleteState({ ...ref, stateId: stateNamed('Todo'), replacementStateId: stateNamed('Backlog') })

        expect((yield* (yield* TeamQueries).get({ teamId: team.id, workspaceId })).milestoneMapping).toEqual({
          started: stateNamed('In Progress'),
          failed: stateNamed('Backlog')
        })
      })
    )
  })
})
