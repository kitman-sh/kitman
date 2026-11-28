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
  InboxQueries,
  InitiativeCommands,
  InitiativeQueries,
  ProjectCommands,
  ProjectQueries,
  TaskCommands,
  TaskQueries,
  TeamCommands
} from './application'
import { InitiativeNotFound, LastMember, PeopleOnly, ProjectNotFound, UserId, type Actor } from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `private-projects-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const person = (workspaceId: string, name: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const userId = UserId.make(`${workspaceId}-${name}`)

    yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
      VALUES (${userId}, ${name}, ${`${userId}@example.com`}, true, now(), now())`
    yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
      VALUES (${`${userId}-member`}, ${workspaceId}, ${userId}, 'owner', now())`

    return userId
  })

/** What Cy reads, as Cy. */
const asCy = <A, E, R>(cy: UserId, read: Effect.Effect<A, E, R>) =>
  Effect.provideService(read, TeamReader, { person: cy })

contract('Private Projects and Initiatives on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect('hides a private Project and Initiative from a non-member until they are invited', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const workspaceId = `${id}-workspace`

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, 'Private', ${workspaceId}, now())`

        const ada = yield* person(workspaceId, 'ada')
        const cy = yield* person(workspaceId, 'cy')
        const actor: Actor = { type: 'human', id: ada }
        const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name: 'Platform', member: ada, actor })
        const projects = yield* ProjectCommands
        const initiatives = yield* InitiativeCommands
        const projectQueries = yield* ProjectQueries
        const initiativeQueries = yield* InitiativeQueries
        const taskQueries = yield* TaskQueries

        const stealth = yield* projects.create({ workspaceId, name: 'Stealth', actor })

        yield* projects.update({ workspaceId, projectId: stealth.id, visibility: 'private', actor })

        const moonshot = yield* initiatives.create({ workspaceId, name: 'Moonshot', actor })

        yield* initiatives.update({ workspaceId, initiativeId: moonshot.id, visibility: 'private', actor })

        const roadmap = yield* initiatives.create({ workspaceId, name: 'Roadmap', actor })

        yield* initiatives.linkProject({ workspaceId, initiativeId: roadmap.id, projectId: stealth.id, actor })

        const task = yield* (yield* TaskCommands).create({
          workspaceId,
          teamId: team.id,
          title: 'Quiet launch',
          origin: { kind: 'manual' },
          actor
        })

        yield* (yield* TaskCommands).plan({ workspaceId, taskId: task.id, actor, projectId: stealth.id })
        yield* projects.draftUpdate({
          workspaceId,
          projectId: stealth.id,
          ownerId: cy,
          health: 'on_track',
          note: 'Going quietly',
          writtenFrom: { runs: 0, taskChanges: 0 },
          actor: { type: 'agent', id: 'agent-1' }
        })

        const seen = asCy(
          cy,
          Effect.gen(function* () {
            const read = yield* taskQueries.get({ workspaceId, ref: task.id })
            const found = yield* taskQueries.search({ workspaceId, query: 'Quiet launch' })
            const all = yield* initiativeQueries.list({ workspaceId })
            const inbox = yield* (yield* InboxQueries).items({ workspaceId, userId: cy, filter: 'inbox' })

            return {
              project: yield* Effect.match(projectQueries.get({ workspaceId, projectId: stealth.id }), {
                onFailure: error => error._tag,
                onSuccess: () => 'found'
              }),
              initiative: yield* Effect.match(initiativeQueries.get({ workspaceId, initiativeId: moonshot.id }), {
                onFailure: error => error._tag,
                onSuccess: () => 'found'
              }),
              projects: (yield* projectQueries.list({ workspaceId })).items.map(project => project.name),
              initiatives: all.items.map(initiative => initiative.name),
              roadmap: all.items
                .find(initiative => initiative.id === roadmap.id)
                ?.projects.map(project => project.name),
              task: { title: read.title, projectId: read.projectId },
              search: found.items.map(item => item.title),
              inbox: inbox.map(item => item.subject.kind)
            }
          })
        )

        expect(yield* seen).toEqual({
          project: new ProjectNotFound({ projectId: stealth.id })._tag,
          initiative: new InitiativeNotFound({ initiativeId: moonshot.id })._tag,
          projects: [],
          initiatives: ['Roadmap'],
          roadmap: [],
          task: { title: 'Quiet launch', projectId: undefined },
          search: ['Quiet launch'],
          inbox: []
        })

        yield* projects.addMember({ workspaceId, projectId: stealth.id, userId: cy, actor })
        yield* initiatives.addMember({ workspaceId, initiativeId: moonshot.id, userId: cy, actor })

        expect(yield* seen).toEqual({
          project: 'found',
          initiative: 'found',
          projects: ['Stealth'],
          initiatives: ['Moonshot', 'Roadmap'],
          roadmap: ['Stealth'],
          task: { title: 'Quiet launch', projectId: stealth.id },
          search: ['Quiet launch'],
          inbox: ['project_update']
        })
      })
    )

    it.effect('keeps a member in a private Project and leaves its visibility to people', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const workspaceId = `${id}-rules`

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, 'Rules', ${workspaceId}, now())`

        const ada = yield* person(workspaceId, 'ada')
        const actor: Actor = { type: 'human', id: ada }
        const projects = yield* ProjectCommands
        const initiatives = yield* InitiativeCommands
        const project = yield* projects.create({ workspaceId, name: 'Vault', actor })
        const initiative = yield* initiatives.create({ workspaceId, name: 'Vault goal', actor })
        const agent: Actor = { type: 'agent', id: 'agent-1' }

        expect(
          yield* Effect.flip(
            projects.update({ workspaceId, projectId: project.id, visibility: 'private', actor: agent })
          )
        ).toBeInstanceOf(PeopleOnly)

        yield* projects.update({ workspaceId, projectId: project.id, visibility: 'private', actor })
        yield* initiatives.update({ workspaceId, initiativeId: initiative.id, visibility: 'private', actor })

        expect(
          yield* Effect.flip(projects.removeMember({ workspaceId, projectId: project.id, userId: ada, actor }))
        ).toBeInstanceOf(LastMember)
        expect(
          yield* Effect.flip(initiatives.removeMember({ workspaceId, initiativeId: initiative.id, userId: ada, actor }))
        ).toBeInstanceOf(LastMember)
      })
    )
  })
})
