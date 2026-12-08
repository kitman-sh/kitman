import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { VisionCommands, MissionCommands, MissionQueries, TeamCommands } from './application'
import { MemberNotInWorkspace, PeopleOnly, UserId, type Actor } from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `project-updates-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const person = (workspaceId: string, name: string, member: boolean) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const userId = UserId.make(`${workspaceId}-${name}`)

    yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
      VALUES (${userId}, ${name}, ${`${userId}@example.com`}, true, now(), now())`

    if (member)
      yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
        VALUES (${`${userId}-member`}, ${workspaceId}, ${userId}, 'member', now())`

    return userId
  })

/** A Workspace where Ada posts on a Project Ben leads, and Eve is not a member. */
const workspace = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const workspaceId = `${id}-${name}`

    yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`

    const ada = yield* person(workspaceId, 'ada', true)
    const ben = yield* person(workspaceId, 'ben', true)
    const eve = yield* person(workspaceId, 'eve', false)
    const actor: Actor = { type: 'human', id: ada }

    yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor })

    const project = yield* (yield* MissionCommands).create({ workspaceId, name: 'Launch', leadId: ben, actor })

    /** Ben leads the Project, so he puts it in a Vision. */
    const lead: Actor = { type: 'human', id: ben }

    return { workspaceId, ada, eve, actor, lead, project }
  })

const notificationsIn = (workspaceId: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient

    const [row] = yield* sql<{
      count: string
    }>`SELECT count(*)::text AS count FROM notifications WHERE workspace_id = ${workspaceId}`

    return Number(row?.count)
  })

contract('Project Updates on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect("a member's Update is the Project's health, on its read and its Vision's, and notifies nobody", () =>
      Effect.gen(function* () {
        const { workspaceId, ada, actor, lead, project } = yield* workspace('Posted')
        const commands = yield* MissionCommands
        const queries = yield* MissionQueries
        const target = { workspaceId, projectId: project.id }

        const goals = yield* (yield* VisionCommands).create({ workspaceId, name: 'Goals', actor })

        yield* (yield* VisionCommands).linkProject({
          workspaceId,
          visionId: goals.id,
          projectId: project.id,
          actor: lead
        })

        expect((yield* queries.get(target)).health).toBeUndefined()

        const before = yield* notificationsIn(workspaceId)

        const first = yield* commands.postUpdate({ ...target, actor, health: 'at_risk', note: 'Waiting on the API.' })
        const second = yield* commands.postUpdate({ ...target, actor, health: 'on_track', note: 'Unblocked.' })

        expect(first).toMatchObject({
          projectId: project.id,
          authorId: ada,
          health: 'at_risk',
          note: 'Waiting on the API.'
        })
        expect((yield* queries.get(target)).health).toBe('on_track')
        expect((yield* queries.list({ workspaceId })).items.find(item => item.id === project.id)?.health).toBe(
          'on_track'
        )
        expect((yield* queries.updates(target)).items.map(update => update.id)).toEqual([second.id, first.id])

        const vision = yield* (yield* VisionCommands).linkProject({
          workspaceId,
          visionId: goals.id,
          projectId: project.id,
          actor
        })

        expect(vision.health).toEqual({ off_track: 0, at_risk: 0, on_track: 1, no_update: 0 })
        expect(yield* notificationsIn(workspaceId)).toBe(before)
      })
    )

    it.effect('refuses a non-member, a Run’s agent and a delegated tool, recording nothing', () =>
      Effect.gen(function* () {
        const { workspaceId, eve, project } = yield* workspace('Refused')
        const commands = yield* MissionCommands
        const target = { workspaceId, projectId: project.id, health: 'off_track' as const, note: 'Stalled.' }

        const stranger = yield* Effect.flip(commands.postUpdate({ ...target, actor: { type: 'human', id: eve } }))

        expect(stranger).toEqual(new MemberNotInWorkspace({ userId: eve }))

        // The API records a Run's agent identity and a delegated tool acting for a member both as an agent.
        for (const agent of [`run-agent-${id}`, `delegated-${id}`]) {
          const refused = yield* Effect.flip(commands.postUpdate({ ...target, actor: { type: 'agent', id: agent } }))

          expect(refused).toBeInstanceOf(PeopleOnly)
        }

        expect((yield* (yield* MissionQueries).updates({ workspaceId, projectId: project.id })).items).toEqual([])
        expect((yield* (yield* MissionQueries).get({ workspaceId, projectId: project.id })).health).toBeUndefined()
      })
    )
  })
})
