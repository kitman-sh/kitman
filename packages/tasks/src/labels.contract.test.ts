import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { LabelCommands, LabelQueries, TaskCommands, TaskQueries, TeamCommands } from './application'
import { LabelId, LabelNameTaken, LabelNotFound, UserId, type Actor } from './domain'
import { TasksLive } from './infrastructure'

const admin: Actor = { type: 'system', id: 'contract-test' }

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `labels-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

/** A Workspace with Ada in it and a first Team. */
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
    const first = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor })

    const task = (title: string, labelIds?: readonly LabelId[]) =>
      Effect.flatMap(TaskCommands, commands =>
        commands.create({
          workspaceId,
          teamId: first.id,
          title,
          ...(labelIds === undefined ? undefined : { labelIds }),
          origin: { kind: 'manual' },
          actor
        })
      )

    return { workspaceId, actor, task }
  })

contract('Labels through the application services on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect('makes Labels whose names are unique in the Workspace ignoring case, each with a colour', () =>
      Effect.gen(function* () {
        const { workspaceId } = yield* workspace('Names')
        const other = yield* workspace('Elsewhere')
        const labels = yield* LabelCommands

        const bug = yield* labels.create({ actor: admin, workspaceId, name: 'Bug' })

        const docs = yield* labels.create({
          actor: admin,
          workspaceId,
          name: 'Docs',
          color: '#26b5ce',
          description: 'Writing'
        })

        expect(bug.color).toMatch(/^#[0-9a-f]{6}$/)
        expect(yield* Effect.flip(labels.create({ actor: admin, workspaceId, name: 'bug' }))).toEqual(
          new LabelNameTaken({ labelName: 'bug' })
        )
        expect(yield* labels.create({ actor: admin, workspaceId: other.workspaceId, name: 'bug' })).toMatchObject({
          name: 'bug'
        })
        expect(yield* Effect.flip(labels.update({ actor: admin, workspaceId, labelId: docs.id, name: 'BUG' }))).toEqual(
          new LabelNameTaken({ labelName: 'BUG' })
        )
        expect(
          yield* labels.update({ actor: admin, workspaceId, labelId: bug.id, name: 'BUG', color: '#eb5757' })
        ).toEqual({
          id: bug.id,
          name: 'BUG',
          color: '#eb5757'
        })
        expect(
          yield* labels.update({ actor: admin, workspaceId, labelId: docs.id, description: '' })
        ).not.toHaveProperty('description')
        expect(
          yield* Effect.flip(
            labels.update({ actor: admin, workspaceId: other.workspaceId, labelId: bug.id, name: 'Mine' })
          )
        ).toEqual(new LabelNotFound({ labelId: bug.id }))
        expect((yield* (yield* LabelQueries).list({ workspaceId })).items.map(label => label.name)).toEqual([
          'BUG',
          'Docs'
        ])
      })
    )

    it.effect('adds and removes Labels on a Task, writing each change to its history', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, task } = yield* workspace('Tagging')
        const other = yield* workspace('Strangers')
        const labels = yield* LabelCommands
        const commands = yield* TaskCommands

        const bug = yield* labels.create({ actor: admin, workspaceId, name: 'Bug' })
        const ux = yield* labels.create({ actor: admin, workspaceId, name: 'UX' })
        const foreign = yield* labels.create({ actor: admin, workspaceId: other.workspaceId, name: 'Foreign' })
        const made = yield* task('Label me', [bug.id])
        const change = { workspaceId, taskId: made.id, actor }

        const added = yield* commands.addLabels({ ...change, labelIds: [ux.id, bug.id] })

        expect((yield* (yield* TaskQueries).present(added)).labels.map(label => label.name).toSorted()).toEqual([
          'Bug',
          'UX'
        ])
        yield* commands.removeLabels({ ...change, labelIds: [bug.id] })

        expect(yield* Effect.flip(commands.addLabels({ ...change, labelIds: [foreign.id] }))).toEqual(
          new LabelNotFound({ labelId: foreign.id })
        )
        expect((yield* (yield* TaskQueries).get({ workspaceId, ref: made.key })).labels).toEqual([
          { id: ux.id, name: 'UX', color: ux.color }
        ])
        expect(
          (yield* (yield* TaskQueries).history({ workspaceId, taskId: made.id })).items.map(entry => entry.change)
        ).toEqual([
          { event: 'TaskCreated', title: 'Label me', stateId: made.stateId },
          { event: 'TaskLabelsChanged', added: [ux.id], removed: [] },
          { event: 'TaskLabelsChanged', added: [], removed: [bug.id] }
        ])
      })
    )

    it.effect('deleting a Label takes it off every Task that had it', () =>
      Effect.gen(function* () {
        const { workspaceId, task } = yield* workspace('Deleting')
        const labels = yield* LabelCommands
        const queries = yield* TaskQueries

        const doomed = yield* labels.create({ actor: admin, workspaceId, name: 'Doomed' })
        const kept = yield* labels.create({ actor: admin, workspaceId, name: 'Kept' })
        const first = yield* task('First', [doomed.id, kept.id])
        const second = yield* task('Second', [doomed.id])

        yield* labels.delete({ actor: admin, workspaceId, labelId: doomed.id })

        expect((yield* queries.get({ workspaceId, ref: first.id })).labels.map(label => label.name)).toEqual(['Kept'])
        expect((yield* queries.get({ workspaceId, ref: second.id })).labels).toEqual([])
        expect((yield* (yield* LabelQueries).list({ workspaceId })).items.map(label => label.id)).toEqual([kept.id])
        expect(yield* Effect.flip(labels.delete({ actor: admin, workspaceId, labelId: doomed.id }))).toEqual(
          new LabelNotFound({ labelId: doomed.id })
        )
        expect(
          yield* Effect.flip(labels.delete({ actor: admin, workspaceId, labelId: LabelId.make('nowhere') }))
        ).toEqual(new LabelNotFound({ labelId: 'nowhere' }))
      })
    )
  })
})
