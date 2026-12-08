import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import {
  VisionCommands,
  VisionQueries,
  MissionCommands,
  MissionQueries,
  TaskCommands,
  TeamCommands
} from './application'
import {
  MissionLinkNotAllowed,
  VisionDeleteNotAllowed,
  VisionOwnerNotAllowed,
  VisionNotFound,
  MissionNotFound,
  UserId,
  type Actor,
  type StateCategory
} from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `visions-${createId()}`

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
    const project = yield* (yield* MissionCommands).create({ workspaceId, name: 'Launch', actor })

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

contract('Visions grouping Projects on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect('lets only its owner or an admin replace or remove its owner', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const { workspaceId, ada, actor } = yield* workspace('Owners')
        const bob = UserId.make(`${workspaceId}-bob`)
        const eve = UserId.make(`${workspaceId}-eve`)

        for (const [person, role] of [
          [bob, 'member'],
          [eve, 'admin']
        ] as const) {
          yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
            VALUES (${person}, ${person}, ${`${person}@example.com`}, true, now(), now())`
          yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
            VALUES (${`${person}-member`}, ${workspaceId}, ${person}, ${role}, now())`
        }

        const commands = yield* VisionCommands
        const bobActs: Actor = { type: 'human', id: bob }
        const growth = yield* commands.create({ workspaceId, name: 'Growth', actor: bobActs })
        const visionId = growth.id

        expect(yield* Effect.flip(commands.update({ workspaceId, visionId, ownerId: ada, actor }))).toEqual(
          new VisionOwnerNotAllowed({ visionId })
        )
        expect(yield* Effect.flip(commands.update({ workspaceId, visionId, ownerId: null, actor }))).toEqual(
          new VisionOwnerNotAllowed({ visionId })
        )
        expect(yield* commands.update({ workspaceId, visionId, ownerId: ada, actor: bobActs })).toMatchObject({
          ownerId: ada
        })
        expect(
          yield* commands.update({ workspaceId, visionId, ownerId: bob, actor: { type: 'human', id: eve } })
        ).toMatchObject({ ownerId: bob })
      })
    )

    it.effect(
      "lets only a Mission's lead, its Vision's owner or an admin change the Vision a led or served Mission serves",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const { workspaceId, actor, project } = yield* workspace('Relinks')
          const bob = UserId.make(`${workspaceId}-bob`)
          const eve = UserId.make(`${workspaceId}-eve`)

          for (const [person, role] of [
            [bob, 'member'],
            [eve, 'admin']
          ] as const) {
            yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
            VALUES (${person}, ${person}, ${`${person}@example.com`}, true, now(), now())`
            yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
            VALUES (${`${person}-member`}, ${workspaceId}, ${person}, ${role}, now())`
          }

          const commands = yield* VisionCommands
          const bobActs: Actor = { type: 'human', id: bob }
          const eveActs: Actor = { type: 'human', id: eve }
          const loneAgent: Actor = { type: 'agent', id: 'agent-1' }
          const projectId = project.id
          const growth = yield* commands.create({ workspaceId, name: 'Growth', actor })
          const takeover = yield* commands.create({ workspaceId, name: 'Takeover', actor: bobActs })
          const refused = new MissionLinkNotAllowed({ projectId })

          const servedBy = Effect.map(
            sql<{ readonly vision_id: string | null }>`SELECT vision_id FROM missions WHERE id = ${projectId}`,
            ([row]) => row?.vision_id
          )

          for (const someone of [bobActs, loneAgent])
            expect(
              yield* Effect.flip(
                commands.linkProject({ workspaceId, visionId: takeover.id, projectId, actor: someone })
              )
            ).toEqual(refused)

          yield* commands.linkProject({ workspaceId, visionId: growth.id, projectId, actor })
          expect(yield* servedBy).toBe(growth.id)
          expect(
            yield* Effect.flip(commands.unlinkProject({ workspaceId, visionId: growth.id, projectId, actor: bobActs }))
          ).toEqual(refused)

          yield* commands.linkProject({ workspaceId, visionId: takeover.id, projectId, actor: eveActs })
          expect(yield* servedBy).toBe(takeover.id)

          yield* (yield* MissionCommands).update({ workspaceId, projectId, leadId: null, actor })

          expect(
            yield* Effect.flip(commands.linkProject({ workspaceId, visionId: growth.id, projectId, actor }))
          ).toEqual(refused)
          expect(yield* servedBy).toBe(takeover.id)

          yield* commands.unlinkProject({ workspaceId, visionId: takeover.id, projectId, actor: bobActs })
          expect(yield* servedBy).toBe(null)

          yield* commands.linkProject({ workspaceId, visionId: takeover.id, projectId, actor: bobActs })
          yield* commands.unlinkProject({
            workspaceId,
            visionId: takeover.id,
            projectId,
            actor: { type: 'agent', id: 'agent-1', onBehalfOf: bob }
          })
          expect(yield* servedBy).toBe(null)
        })
    )

    it.effect('rolls up progress from the Tasks of the Projects it groups', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, actor, project } = yield* workspace('Goals')
        const commands = yield* VisionCommands

        const growth = yield* commands.create({ workspaceId, name: 'Growth', targetDate: '2026-12-31', actor })

        expect(growth).toMatchObject({
          name: 'Growth',
          status: 'planned',
          ownerId: ada,
          targetDate: '2026-12-31',
          progress: { completed: 0, total: 0 },
          projects: [],
          removedVisionLinks: []
        })

        yield* commands.linkProject({ workspaceId, projectId: project.id, actor, visionId: growth.id })

        const again = yield* commands.linkProject({ workspaceId, projectId: project.id, actor, visionId: growth.id })

        expect(again).toMatchObject({
          progress: { completed: 1, total: 2 },
          health: { off_track: 0, at_risk: 0, on_track: 0, no_update: 1 },
          projects: [{ id: project.id, name: 'Launch', status: 'planned', progress: { completed: 1, total: 2 } }]
        })

        const updated = yield* commands.update({
          workspaceId,
          visionId: growth.id,
          name: 'Growth 2027',
          description: 'More users',
          status: 'active',
          actor
        })

        expect(updated).toMatchObject({
          name: 'Growth 2027',
          description: 'More users',
          status: 'active',
          revision: growth.revision + 1
        })
      })
    )

    it.effect('linking a Project to a second Vision replaces its first, without recording a removed link', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, project } = yield* workspace('Replace')
        const commands = yield* VisionCommands
        const queries = yield* VisionQueries

        const growth = yield* commands.create({ workspaceId, name: 'Growth', actor })
        const quality = yield* commands.create({ workspaceId, name: 'Quality', status: 'active', actor })
        const linked = { workspaceId, projectId: project.id, actor }

        yield* commands.linkProject({ ...linked, visionId: growth.id })
        yield* commands.linkProject({ ...linked, visionId: quality.id })

        const listed = yield* queries.list({ workspaceId })

        expect(listed.items.map(item => [item.name, item.projects.map(grouped => grouped.id)])).toEqual([
          ['Growth', []],
          ['Quality', [project.id]]
        ])

        const read = yield* (yield* MissionQueries).get({ workspaceId, projectId: project.id })

        expect(read).toMatchObject({ visionId: quality.id, removedVisionLinks: [] })

        const sql = yield* PgClient.PgClient

        const recorded = yield* sql<{
          readonly action: string
          readonly entity_id: string
        }>`SELECT action, entity_id FROM audit_events
          WHERE workspace_id = ${workspaceId} AND action LIKE 'vision.project_%'`

        const byText = (a: string, b: string) => a.localeCompare(b)

        expect(recorded.map(row => `${row.action} ${row.entity_id}`).toSorted(byText)).toEqual(
          [
            `vision.project_linked ${growth.id}`,
            `vision.project_linked ${quality.id}`,
            `vision.project_unlinked ${growth.id}`
          ].toSorted(byText)
        )

        yield* commands.unlinkProject({ ...linked, visionId: growth.id })

        expect((yield* (yield* MissionQueries).get({ workspaceId, projectId: project.id })).visionId).toBe(quality.id)

        yield* commands.unlinkProject({ ...linked, visionId: quality.id })

        expect((yield* (yield* MissionQueries).get({ workspaceId, projectId: project.id })).visionId).toBeUndefined()
      })
    )

    it.effect(
      'lets only its owner or an admin, in person, delete a Vision, and only an admin delete an ownerless one',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const { workspaceId, ada, actor } = yield* workspace('Deletes')
          const bob = UserId.make(`${workspaceId}-bob`)
          const eve = UserId.make(`${workspaceId}-eve`)

          for (const [person, role] of [
            [bob, 'member'],
            [eve, 'admin']
          ] as const) {
            yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
            VALUES (${person}, ${person}, ${`${person}@example.com`}, true, now(), now())`
            yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
            VALUES (${`${person}-member`}, ${workspaceId}, ${person}, ${role}, now())`
          }

          const commands = yield* VisionCommands
          const bobActs: Actor = { type: 'human', id: bob }
          const eveActs: Actor = { type: 'human', id: eve }
          const loneAgent: Actor = { type: 'agent', id: 'tool-1' }
          const agentForAda: Actor = { type: 'agent', id: 'tool-2', onBehalfOf: ada }
          const agentForBob: Actor = { type: 'agent', id: 'tool-3', onBehalfOf: bob }
          const owned = yield* commands.create({ workspaceId, name: 'Owned', actor: bobActs })
          const ownerless = yield* commands.create({ workspaceId, name: 'Ownerless', actor: loneAgent })

          for (const someone of [actor, loneAgent, agentForAda, agentForBob])
            expect(yield* Effect.flip(commands.delete({ workspaceId, visionId: owned.id, actor: someone }))).toEqual(
              new VisionDeleteNotAllowed({ visionId: owned.id })
            )

          for (const someone of [actor, bobActs, loneAgent])
            expect(
              yield* Effect.flip(commands.delete({ workspaceId, visionId: ownerless.id, actor: someone }))
            ).toEqual(new VisionDeleteNotAllowed({ visionId: ownerless.id }))

          yield* commands.delete({ workspaceId, visionId: owned.id, actor: bobActs })
          yield* commands.delete({ workspaceId, visionId: ownerless.id, actor: eveActs })

          expect((yield* (yield* VisionQueries).list({ workspaceId })).items.map(vision => vision.name)).not.toContain(
            'Owned'
          )
        })
    )

    it.effect('deleting a Vision leaves its Projects; deleting a Project removes its links', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, project } = yield* workspace('Cleanup')
        const commands = yield* VisionCommands
        const queries = yield* VisionQueries
        const missions = yield* MissionCommands

        const doomed = yield* commands.create({ workspaceId, name: 'Doomed', actor })
        const kept = yield* commands.create({ workspaceId, name: 'Kept', actor })
        const side = yield* missions.create({ workspaceId, name: 'Side', actor })

        yield* commands.linkProject({ workspaceId, visionId: doomed.id, projectId: project.id, actor })
        yield* commands.linkProject({ workspaceId, visionId: kept.id, projectId: side.id, actor })
        yield* commands.delete({ workspaceId, visionId: doomed.id, actor })

        expect(yield* (yield* MissionQueries).get({ workspaceId, projectId: project.id })).toMatchObject({
          name: 'Launch',
          progress: { completed: 1, total: 2 }
        })
        expect(yield* Effect.flip(queries.get({ workspaceId, visionId: doomed.id }))).toBeInstanceOf(VisionNotFound)

        yield* missions.delete({ workspaceId, projectId: side.id, actor })

        expect((yield* queries.get({ workspaceId, visionId: kept.id })).projects).toEqual([])
      })
    )

    it.effect("refuses another Workspace's Vision or Project", () =>
      Effect.gen(function* () {
        const mine = yield* workspace('Mine')
        const theirs = yield* workspace('Theirs')
        const commands = yield* VisionCommands

        const goal = yield* commands.create({ workspaceId: mine.workspaceId, name: 'Goal', actor: mine.actor })

        const strangers = [
          commands.linkProject({
            workspaceId: mine.workspaceId,
            visionId: goal.id,
            projectId: theirs.project.id,
            actor: mine.actor
          }),
          commands.linkProject({
            workspaceId: theirs.workspaceId,
            visionId: goal.id,
            projectId: theirs.project.id,
            actor: theirs.actor
          })
        ]

        expect(yield* Effect.forEach(strangers, Effect.flip)).toEqual([
          new MissionNotFound({ projectId: theirs.project.id }),
          new VisionNotFound({ visionId: goal.id })
        ])
      })
    )
  })
})
