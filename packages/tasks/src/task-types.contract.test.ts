import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { TaskCommands, TaskQueries, TaskTypeCommands, TaskTypeQueries, TeamCommands } from './application'
import { TaskTypeId, UserId, type Actor } from './domain'
import { TasksLive } from './infrastructure'

const admin: Actor = { type: 'system', id: 'contract-test' }

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `task-types-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

/** A new Workspace with Ada in it and her first Team. */
const workspace = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const workspaceId = `${id}-${name}`
    const ada = UserId.make(`${workspaceId}-ada`)
    const actor: Actor = { type: 'human', id: ada }

    yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`
    yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
      VALUES (${ada}, 'Ada', ${`${ada}@example.com`}, true, now(), now())`
    yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
      VALUES (${`${ada}-member`}, ${workspaceId}, ${ada}, 'member', now())`

    const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor })

    const types = Effect.map(
      Effect.flatMap(TaskTypeQueries, queries => queries.list({ workspaceId })),
      list => list.items
    )

    const typeNamed = (typeName: string) =>
      Effect.flatMap(types, items => {
        const found = items.find(item => item.name === typeName)

        return found === undefined ? Effect.die(`no Type ${typeName}`) : Effect.succeed(found)
      })

    return { workspaceId, ada, actor, team, types, typeNamed }
  })

contract('Task Types through the application services on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect('gives a new Workspace the six Types, Feature the default', () =>
      Effect.gen(function* () {
        const { types } = yield* workspace('Fresh')

        expect((yield* types).map(type => [type.name, type.outcome, type.defaultLoop, type.isDefault])).toEqual([
          ['Feature', 'feature', 'build', true],
          ['Bug', 'bug', 'build', false],
          ['Refactor', 'refactor', 'build', false],
          ['Docs', 'docs', 'build', false],
          ['Migration', 'migration', 'build', false],
          ['Investigation', 'investigation', 'research', false],
          ['Performance', 'performance', 'hillclimb', false]
        ])
      })
    )

    it.effect('makes a Task with the default Type, or the one it names', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, team, typeNamed } = yield* workspace('Create')
        const commands = yield* TaskCommands
        const bug = yield* typeNamed('Bug')

        const plain = yield* commands.create({
          workspaceId,
          teamId: team.id,
          title: 'Plain',
          origin: { kind: 'manual' },
          actor
        })

        const broken = yield* commands.create({
          workspaceId,
          teamId: team.id,
          title: 'Broken',
          typeId: bug.id,
          origin: { kind: 'manual' },
          actor
        })

        const queries = yield* TaskQueries

        expect((yield* queries.get({ workspaceId, ref: plain.key })).type).toMatchObject({
          name: 'Feature',
          outcome: 'feature'
        })
        expect((yield* queries.get({ workspaceId, ref: broken.key })).type).toMatchObject({
          name: 'Bug',
          defaultLoop: 'build'
        })
      })
    )

    it.effect('adds a Type with no Outcome, refuses a name taken in any case, and sets the default', () =>
      Effect.gen(function* () {
        const { workspaceId, types } = yield* workspace('Add')
        const commands = yield* TaskTypeCommands

        const query = yield* commands.create({
          actor: admin,
          workspaceId,
          name: 'Query',
          defaultLoop: 'monitoring-query'
        })

        expect(query).toMatchObject({ name: 'Query', defaultLoop: 'monitoring-query', isDefault: false })
        expect(query.outcome).toBeUndefined()

        const taken = yield* Effect.flip(commands.create({ actor: admin, workspaceId, name: 'bug' }))

        expect(taken._tag).toBe('TaskTypeNameTaken')

        yield* commands.setDefault({ actor: admin, workspaceId, typeId: query.id })

        expect((yield* types).filter(type => type.isDefault).map(type => type.name)).toEqual(['Query'])

        const cleared = yield* commands.update({
          actor: admin,
          workspaceId,
          typeId: query.id,
          defaultLoop: null,
          color: '#26b5ce'
        })

        expect(cleared.defaultLoop).toBeUndefined()
        expect(cleared.color).toBe('#26b5ce')
      })
    )

    it.effect('makes the first Type of a Workspace with none its default', () =>
      Effect.gen(function* () {
        const { workspaceId } = yield* workspace('Bare')
        const sql = yield* PgClient.PgClient

        yield* sql`DELETE FROM task_types WHERE workspace_id = ${workspaceId}`

        expect(yield* (yield* TaskTypeCommands).create({ actor: admin, workspaceId, name: 'Query' })).toMatchObject({
          isDefault: true
        })
      })
    )

    it.effect('moves a removed Type’s Tasks to the replacement with history, and refuses the default Type', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, team, types, typeNamed } = yield* workspace('Remove')
        const tasks = yield* TaskCommands
        const commands = yield* TaskTypeCommands
        const [feature, bug] = [yield* typeNamed('Feature'), yield* typeNamed('Bug')]

        const first = yield* tasks.create({
          workspaceId,
          teamId: team.id,
          title: 'First',
          origin: { kind: 'manual' },
          actor
        })

        const second = yield* tasks.create({
          workspaceId,
          teamId: team.id,
          title: 'Second',
          origin: { kind: 'manual' },
          actor
        })

        expect((yield* types).find(type => type.id === feature.id)?.taskCount).toBe(2)

        const defaultRefused = yield* Effect.flip(
          commands.remove({ workspaceId, typeId: feature.id, replacementId: bug.id, actor })
        )

        expect(defaultRefused._tag).toBe('TaskTypeIsDefault')

        yield* commands.setDefault({ workspaceId, typeId: bug.id, actor })
        yield* commands.remove({ workspaceId, typeId: feature.id, replacementId: bug.id, actor })

        const remaining = yield* types

        expect(remaining.map(type => type.name)).not.toContain('Feature')
        expect(remaining.find(type => type.id === bug.id)).toMatchObject({ isDefault: true, taskCount: 2 })

        const queries = yield* TaskQueries

        for (const task of [first, second]) {
          const history = yield* queries.history({ workspaceId, taskId: task.id })

          expect(history.items.at(-1)?.change).toEqual({
            event: 'TaskTypeChanged',
            typeId: bug.id,
            previousTypeId: feature.id
          })
        }

        const refused = yield* Effect.flip(
          commands.remove({ workspaceId, typeId: bug.id, replacementId: bug.id, actor })
        )

        expect(refused._tag).toBe('TaskTypeReplacementInvalid')
      })
    )

    it.effect('sets the Type of one Task or many', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, team, typeNamed } = yield* workspace('Set')
        const tasks = yield* TaskCommands
        const docs = yield* typeNamed('Docs')

        const [first, second] = [
          yield* tasks.create({ workspaceId, teamId: team.id, title: 'First', origin: { kind: 'manual' }, actor }),
          yield* tasks.create({ workspaceId, teamId: team.id, title: 'Second', origin: { kind: 'manual' }, actor })
        ]

        const changed = yield* tasks.setTypes({ workspaceId, taskIds: [first.id, second.id], typeId: docs.id, actor })

        expect(changed.map(task => task.typeId)).toEqual([docs.id, docs.id])

        const missing = yield* Effect.flip(
          tasks.setType({ workspaceId, taskId: first.id, typeId: TaskTypeId.make('elsewhere'), actor })
        )

        expect(missing._tag).toBe('TaskTypeNotFound')
      })
    )
  })
})
