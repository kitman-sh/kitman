import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import {
  InitiativeCommands,
  InitiativeQueries,
  ProjectCommands,
  ProjectQueries,
  TaskCommands,
  TeamCommands
} from './application'
import { InitiativeNotFound, ProjectNotFound, UserId, type Actor, type StateCategory } from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `initiatives-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

/** A Workspace with Ada in it, a Team, and a Project with a Task done and one to do. */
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
    const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor })
    const project = yield* (yield* ProjectCommands).create({ workspaceId, name: 'Launch', actor })

    const stateId = (category: StateCategory) => {
      const state = team.states.find(candidate => candidate.category === category)

      if (state === undefined) throw new Error(`${team.key} has no ${category} state`)

      return state.id
    }

    for (const category of ['completed', 'unstarted'] as const) {
      const tasks = yield* TaskCommands

      const made = yield* tasks.create({
        workspaceId,
        teamId: team.id,
        title: category,
        stateId: stateId(category),
        origin: { kind: 'manual' },
        actor
      })

      yield* tasks.plan({ workspaceId, taskId: made.id, projectId: project.id, actor })
    }

    return { workspaceId, ada, actor, project }
  })

contract('Initiatives grouping Projects on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect('links one Project to two Initiatives, once each, and unlinking one leaves the other', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, actor, project } = yield* workspace('Goals')
        const commands = yield* InitiativeCommands
        const queries = yield* InitiativeQueries

        const growth = yield* commands.create({ workspaceId, name: 'Growth', targetDate: '2026-12-31', actor })
        const quality = yield* commands.create({ workspaceId, name: 'Quality', status: 'active', actor })

        expect(growth).toMatchObject({
          name: 'Growth',
          status: 'planned',
          ownerId: ada,
          targetDate: '2026-12-31',
          progress: { completed: 0, total: 0 },
          projects: []
        })

        const linked = { workspaceId, projectId: project.id, actor }

        yield* commands.linkProject({ ...linked, initiativeId: growth.id })
        yield* commands.linkProject({ ...linked, initiativeId: quality.id })

        const again = yield* commands.linkProject({ ...linked, initiativeId: growth.id })

        expect(again.projects.map(grouped => grouped.id)).toEqual([project.id])
        expect(again).toMatchObject({
          progress: { completed: 1, total: 2 },
          health: { off_track: 0, at_risk: 0, on_track: 0, no_update: 1 },
          projects: [{ id: project.id, name: 'Launch', status: 'planned', progress: { completed: 1, total: 2 } }]
        })

        yield* commands.unlinkProject({ ...linked, initiativeId: growth.id })

        const listed = yield* queries.list({ workspaceId })

        expect(listed.items.map(item => [item.name, item.projects.map(grouped => grouped.id)])).toEqual([
          ['Growth', []],
          ['Quality', [project.id]]
        ])
      })
    )

    it.effect('deleting an Initiative leaves its Projects; deleting a Project removes its links', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, project } = yield* workspace('Cleanup')
        const commands = yield* InitiativeCommands
        const queries = yield* InitiativeQueries
        const projects = yield* ProjectCommands

        const doomed = yield* commands.create({ workspaceId, name: 'Doomed', actor })
        const kept = yield* commands.create({ workspaceId, name: 'Kept', actor })
        const side = yield* projects.create({ workspaceId, name: 'Side', actor })

        yield* commands.linkProject({ workspaceId, initiativeId: doomed.id, projectId: project.id, actor })
        yield* commands.linkProject({ workspaceId, initiativeId: kept.id, projectId: side.id, actor })
        yield* commands.delete({ workspaceId, initiativeId: doomed.id, actor })

        expect(yield* (yield* ProjectQueries).get({ workspaceId, projectId: project.id })).toMatchObject({
          name: 'Launch',
          progress: { completed: 1, total: 2 }
        })
        expect(yield* Effect.flip(queries.get({ workspaceId, initiativeId: doomed.id }))).toBeInstanceOf(
          InitiativeNotFound
        )

        yield* projects.delete({ workspaceId, projectId: side.id, actor })

        expect((yield* queries.get({ workspaceId, initiativeId: kept.id })).projects).toEqual([])
      })
    )

    it.effect("refuses another Workspace's Initiative or Project", () =>
      Effect.gen(function* () {
        const mine = yield* workspace('Mine')
        const theirs = yield* workspace('Theirs')
        const commands = yield* InitiativeCommands

        const goal = yield* commands.create({ workspaceId: mine.workspaceId, name: 'Goal', actor: mine.actor })

        const strangers = [
          commands.linkProject({
            workspaceId: mine.workspaceId,
            initiativeId: goal.id,
            projectId: theirs.project.id,
            actor: mine.actor
          }),
          commands.linkProject({
            workspaceId: theirs.workspaceId,
            initiativeId: goal.id,
            projectId: theirs.project.id,
            actor: theirs.actor
          })
        ]

        expect(yield* Effect.forEach(strangers, Effect.flip)).toEqual([
          new ProjectNotFound({ projectId: theirs.project.id }),
          new InitiativeNotFound({ initiativeId: goal.id })
        ])
      })
    )
  })
})
