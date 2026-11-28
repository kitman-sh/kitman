import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { TaskCommands, TaskQueries, TeamCommands } from './application'
import { UserId, type Actor, type StateCategory, type Task, type Team } from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `relations-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const stateIn = (team: Team, category: StateCategory) => {
  const state = team.states.find(candidate => candidate.category === category)

  if (state === undefined) throw new Error(`${team.key} has no ${category} state`)

  return state.id
}

/** A Workspace with Ada in it and two Teams. */
const workspace = (name: string) =>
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
    const teams = yield* TeamCommands
    const first = yield* teams.createFirstTeam({ workspaceId, name, member: ada, actor })
    const second = yield* teams.create({ workspaceId, name: `${name} Ops`, creator: ada, actor })

    const task = (team: Team, title: string, category: StateCategory = 'unstarted') =>
      Effect.flatMap(TaskCommands, commands =>
        commands.create({
          workspaceId,
          teamId: team.id,
          title,
          stateId: stateIn(team, category),
          origin: { kind: 'manual' },
          actor
        })
      )

    const relate = (from: Task, kind: 'blocks' | 'related' | 'duplicate', to: Task) =>
      Effect.flatMap(TaskCommands, commands =>
        commands.addRelation({ workspaceId, taskId: from.id, relatedTaskId: to.id, kind, actor })
      )

    const relationsOf = (of: Task) =>
      Effect.flatMap(TaskQueries, queries => queries.relations({ workspaceId, taskId: of.id }))

    const historyOf = (of: Task) =>
      Effect.map(
        Effect.flatMap(TaskQueries, queries => queries.history({ workspaceId, taskId: of.id })),
        history => history.items.map(entry => entry.change)
      )

    return { workspaceId, actor, first, second, task, relate, relationsOf, historyOf }
  })

const refusal = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), error => error._tag)

contract('Task Relations and sub-tasks through the application services on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect('relates Tasks of two Teams by every kind, listed and recorded on both, and removes a Relation', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, first, second, task, relate, relationsOf, historyOf } = yield* workspace('Kinds')
        const api = yield* task(first, 'API')
        const deploy = yield* task(second, 'Deploy')

        for (const kind of ['blocks', 'related', 'duplicate'] as const) yield* relate(api, kind, deploy)

        expect((yield* relationsOf(api)).items.map(item => [item.kind, item.inverse, item.task.key])).toEqual([
          ['blocks', false, deploy.key],
          ['related', false, deploy.key],
          ['duplicate', false, deploy.key]
        ])
        expect(
          (yield* relationsOf(deploy)).items.map(item => [item.kind, item.inverse, item.task.key, item.task.team.name])
        ).toEqual([
          ['blocks', true, api.key, first.name],
          ['related', true, api.key, first.name],
          ['duplicate', true, api.key, first.name]
        ])

        const [blocks] = (yield* relationsOf(api)).items

        expect(blocks).toBeDefined()

        if (blocks === undefined) return

        yield* (yield* TaskCommands).removeRelation({ workspaceId, taskId: deploy.id, relationId: blocks.id, actor })

        expect((yield* relationsOf(deploy)).items.map(item => item.kind)).toEqual(['related', 'duplicate'])
        expect(yield* historyOf(api)).toEqual([
          expect.objectContaining({ event: 'TaskCreated' }),
          expect.objectContaining({
            event: 'TaskRelated',
            kind: 'blocks',
            otherTask: { id: deploy.id, key: deploy.key }
          }),
          expect.objectContaining({ event: 'TaskRelated', kind: 'related', inverse: false }),
          expect.objectContaining({ event: 'TaskRelated', kind: 'duplicate', inverse: false }),
          expect.objectContaining({ event: 'TaskUnrelated', kind: 'blocks', inverse: false })
        ])
        expect((yield* historyOf(deploy)).slice(1)).toEqual([
          expect.objectContaining({
            event: 'TaskRelated',
            kind: 'blocks',
            inverse: true,
            otherTask: { id: api.id, key: api.key }
          }),
          expect.objectContaining({ event: 'TaskRelated', kind: 'related', inverse: true }),
          expect.objectContaining({ event: 'TaskRelated', kind: 'duplicate', inverse: true }),
          expect.objectContaining({ event: 'TaskUnrelated', kind: 'blocks', inverse: true })
        ])
      })
    )

    it.effect('refuses a Relation to itself, a repeated one, and a blocks cycle, across Teams', () =>
      Effect.gen(function* () {
        const { first, second, task, relate, relationsOf } = yield* workspace('Refusals')
        const schema = yield* task(first, 'Schema')
        const api = yield* task(second, 'API')
        const web = yield* task(first, 'Web')

        yield* relate(schema, 'blocks', api)
        yield* relate(api, 'blocks', web)
        yield* relate(api, 'related', web)

        expect(yield* refusal(relate(schema, 'related', schema))).toBe('RelationToSelf')
        expect(yield* refusal(relate(schema, 'blocks', api))).toBe('RelationExists')
        expect(yield* refusal(relate(web, 'related', api))).toBe('RelationExists')
        expect(yield* refusal(relate(web, 'blocks', schema))).toBe('BlockingCycle')
        expect(yield* refusal(relate(api, 'blocks', schema))).toBe('BlockingCycle')
        expect((yield* relationsOf(schema)).items).toHaveLength(1)
      })
    )

    it.effect('marks a duplicate: relates it to the canonical Task and moves it to the duplicate state', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, first, second, task, relationsOf, historyOf } = yield* workspace('Duplicates')
        const canonical = yield* task(second, 'Login fails')
        const copy = yield* task(first, 'Cannot log in')

        const marked = yield* (yield* TaskCommands).markDuplicate({
          workspaceId,
          taskId: copy.id,
          canonicalTaskId: canonical.id,
          actor
        })

        expect(marked.stateId).toBe(stateIn(first, 'duplicate'))
        expect(marked.canceledAt).toBeInstanceOf(Date)
        expect((yield* relationsOf(canonical)).items.map(item => [item.kind, item.inverse, item.task.key])).toEqual([
          ['duplicate', true, copy.key]
        ])
        expect((yield* historyOf(copy)).slice(1)).toEqual([
          expect.objectContaining({ event: 'TaskRelated', kind: 'duplicate', inverse: false }),
          expect.objectContaining({ event: 'TaskStateChanged', toStateId: stateIn(first, 'duplicate') })
        ])
        expect((yield* historyOf(canonical)).slice(1)).toEqual([
          expect.objectContaining({ event: 'TaskRelated', kind: 'duplicate', inverse: true })
        ])
        expect(
          yield* refusal(
            (yield* TaskCommands).markDuplicate({ workspaceId, taskId: copy.id, canonicalTaskId: copy.id, actor })
          )
        ).toBe('RelationToSelf')
      })
    )

    it.effect('nests sub-tasks across Teams, counts the completed ones, and refuses a parent cycle', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, first, second, task, relationsOf, historyOf } = yield* workspace('Nesting')
        const commands = yield* TaskCommands
        const epic = yield* task(first, 'Epic')
        const done = yield* task(second, 'Done part', 'completed')
        const open = yield* task(first, 'Open part')
        const dropped = yield* task(second, 'Dropped part', 'canceled')
        const leaf = yield* task(first, 'Leaf')

        const parentOf = (child: Task, parent: Task) =>
          commands.setParent({ workspaceId, taskId: child.id, parentId: parent.id, actor })

        for (const child of [done, open, dropped]) yield* parentOf(child, epic)
        yield* parentOf(leaf, open)

        const subTasks = yield* (yield* TaskQueries).subTasks({ workspaceId, taskId: epic.id })

        expect(subTasks.items.map(item => [item.key, item.team.name, item.state.category])).toEqual([
          [done.key, second.name, 'completed'],
          [open.key, first.name, 'unstarted'],
          [dropped.key, second.name, 'canceled']
        ])
        expect([subTasks.completed, subTasks.total]).toEqual([1, 2])
        expect((yield* relationsOf(done)).parent).toMatchObject({ key: epic.key, team: { name: first.name } })

        expect(yield* refusal(parentOf(epic, epic))).toBe('ParentCycle')
        expect(yield* refusal(parentOf(epic, leaf))).toBe('ParentCycle')
        expect(yield* refusal(parentOf(open, leaf))).toBe('ParentCycle')

        const cleared = yield* commands.setParent({ workspaceId, taskId: leaf.id, actor })

        expect(cleared.parentId).toBeUndefined()
        expect((yield* historyOf(leaf)).slice(1)).toEqual([
          { event: 'TaskParentSet', parentId: open.id },
          { event: 'TaskParentSet', previousParentId: open.id }
        ])
      })
    )
  })
})
