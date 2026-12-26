import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import {
  LabelCommands,
  MissionCommands,
  TaskCommands,
  TaskQueries,
  TaskTemplateCommands,
  TaskTemplateQueries,
  TaskTypeQueries,
  TeamCommands
} from './application'
import { TaskTemplateNotFound, UserId, type Actor } from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `task-templates-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

/** A new Workspace with Ada in it, its first Team and a second one. */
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

    const teams = yield* TeamCommands
    const platform = yield* teams.createFirstTeam({ workspaceId, name, member: ada, actor })
    const design = yield* teams.create({ workspaceId, name: 'Design', creator: ada, actor })
    const bug = (yield* (yield* TaskTypeQueries).list({ workspaceId })).items.find(type => type.name === 'Bug')

    if (bug === undefined) return yield* Effect.die('no Bug Type')

    return { workspaceId, actor, platform, design, bug }
  })

contract('Task templates through the application services on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect("lists the Workspace's templates for every Team, and a Team's only for that Team", () =>
      Effect.gen(function* () {
        const { workspaceId, actor, platform, design } = yield* workspace('Scope')
        const commands = yield* TaskTemplateCommands
        const queries = yield* TaskTemplateQueries

        const everywhere = yield* commands.create({ workspaceId, actor, name: 'Bug report' })
        const platformOnly = yield* commands.create({ workspaceId, actor, name: 'Incident', teamId: platform.id })

        expect((yield* queries.list({ workspaceId, teamId: platform.id })).items.map(item => item.id)).toEqual([
          everywhere.id,
          platformOnly.id
        ])
        expect((yield* queries.list({ workspaceId, teamId: design.id })).items.map(item => item.id)).toEqual([
          everywhere.id
        ])
        expect((yield* queries.list({ workspaceId })).items).toHaveLength(2)
      })
    )

    it.effect("keeps a private Team's templates from who cannot read it", () =>
      Effect.gen(function* () {
        const { workspaceId, actor, design } = yield* workspace('Private')
        const sql = yield* PgClient.PgClient
        const commands = yield* TaskTemplateCommands
        const queries = yield* TaskTemplateQueries
        const hidden = yield* commands.create({ workspaceId, actor, name: 'Moodboard', teamId: design.id })

        yield* sql`UPDATE teams SET visibility = 'private' WHERE id = ${design.id}`

        const outsider = Effect.provideService(TeamReader, { person: `${workspaceId}-outsider` })

        expect((yield* queries.list({ workspaceId }).pipe(outsider)).items).toEqual([])
        expect(
          yield* Effect.flip(
            commands.update({ workspaceId, actor, templateId: hidden.id, body: 'Theirs' }).pipe(outsider)
          )
        ).toBeInstanceOf(TaskTemplateNotFound)
        expect(
          (yield* queries.list({ workspaceId }).pipe(Effect.provideService(TeamReader, { person: actor.id }))).items
        ).toMatchObject([{ id: hidden.id, body: '' }])
      })
    )

    it.effect("keeps a Task's fields when the template it was made from changes or goes", () =>
      Effect.gen(function* () {
        const { workspaceId, actor, platform, bug } = yield* workspace('Copy')
        const commands = yield* TaskTemplateCommands
        const flaky = yield* (yield* LabelCommands).create({ workspaceId, actor, name: 'flaky' })
        const project = yield* (yield* MissionCommands).create({ workspaceId, actor, name: 'Reliability' })

        const template = yield* commands.create({
          workspaceId,
          actor,
          name: 'Bug report',
          typeId: bug.id,
          loop: 'build',
          body: 'What happened, and what you expected.',
          acceptanceCriteria: ['A test reproduces it'],
          labelIds: [flaky.id]
        })

        const task = yield* (yield* TaskCommands).create({
          workspaceId,
          teamId: platform.id,
          title: 'Retries are invisible',
          description: template.body,
          acceptanceCriteria: template.acceptanceCriteria,
          labelIds: template.labelIds,
          typeId: bug.id,
          projectId: project.id,
          origin: { kind: 'manual' },
          actor
        })

        yield* commands.update({
          workspaceId,
          actor,
          templateId: template.id,
          body: 'Rewritten',
          acceptanceCriteria: ['Something else'],
          labelIds: [],
          typeId: null
        })

        const read = () =>
          Effect.flatMap(TaskQueries, queries => queries.get({ workspaceId, ref: task.id })).pipe(
            Effect.map(view => ({
              description: view.description,
              acceptanceCriteria: view.acceptanceCriteria,
              labels: view.labels.map(label => label.id),
              type: view.type.id,
              project: view.projectId
            }))
          )

        const created = {
          description: 'What happened, and what you expected.',
          acceptanceCriteria: ['A test reproduces it'],
          labels: [flaky.id],
          type: bug.id,
          project: project.id
        }

        expect(yield* read()).toEqual(created)

        yield* commands.delete({ workspaceId, actor, templateId: template.id })

        expect(yield* read()).toEqual(created)
        expect(
          yield* Effect.flip(commands.update({ workspaceId, actor, templateId: template.id, name: 'Gone' }))
        ).toEqual(new TaskTemplateNotFound({ templateId: template.id }))
      })
    )

    it.effect("refuses a template for another Workspace's Team", () =>
      Effect.gen(function* () {
        const { workspaceId, actor } = yield* workspace('Mine')
        const other = yield* workspace('Theirs')

        expect(
          (yield* Effect.flip(
            (yield* TaskTemplateCommands).create({ workspaceId, actor, name: 'Stray', teamId: other.platform.id })
          ))._tag
        ).toBe('TeamNotFound')
      })
    )
  })
})
