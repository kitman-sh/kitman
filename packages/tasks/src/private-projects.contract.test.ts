import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import * as Schedule from 'effect/Schedule'
import { TestClock } from 'effect/testing'
import {
  InboxQueries,
  Notifications,
  VisionCommands,
  VisionQueries,
  MissionCommands,
  MissionQueries,
  TaskCommands,
  TaskQueries,
  TeamCommands
} from './application'
import { VisionNotFound, LastMember, PeopleOnly, MissionNotFound, UserId, type Actor } from './domain'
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

contract('Private Projects and Visions on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect('hides a private Project and Vision from a non-member until they are invited', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const workspaceId = `${id}-workspace`

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, 'Private', ${workspaceId}, now())`

        const ada = yield* person(workspaceId, 'ada')
        const cy = yield* person(workspaceId, 'cy')
        const actor: Actor = { type: 'human', id: ada }
        const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name: 'Platform', member: ada, actor })
        const missions = yield* MissionCommands
        const visions = yield* VisionCommands
        const projectQueries = yield* MissionQueries
        const visionQueries = yield* VisionQueries
        const taskQueries = yield* TaskQueries

        const stealth = yield* missions.create({ workspaceId, name: 'Stealth', actor })

        yield* missions.update({ workspaceId, projectId: stealth.id, visibility: 'private', actor })

        const moonshot = yield* visions.create({ workspaceId, name: 'Moonshot', actor })

        yield* visions.update({ workspaceId, visionId: moonshot.id, visibility: 'private', actor })

        const roadmap = yield* visions.create({ workspaceId, name: 'Roadmap', actor })

        yield* visions.linkProject({ workspaceId, visionId: roadmap.id, projectId: stealth.id, actor })

        const task = yield* (yield* TaskCommands).create({
          workspaceId,
          teamId: team.id,
          title: 'Quiet launch',
          origin: { kind: 'manual' },
          actor
        })

        yield* (yield* TaskCommands).plan({ workspaceId, taskId: task.id, actor, projectId: stealth.id })

        const draft = yield* missions.draftUpdate({
          workspaceId,
          projectId: stealth.id,
          draftKey: 'quiet',
          health: 'on_track',
          note: 'Going quietly',
          writtenFrom: { runs: 0, taskChanges: 0 },
          actor: { type: 'agent', id: 'agent-1' }
        })

        // An Inbox item for Cy about a draft on a Mission Cy cannot see, as one left after losing sight of it.
        yield* (yield* Notifications).notify({
          workspaceId,
          kind: 'update_drafted',
          owner: cy,
          subject: { kind: 'mission_update', id: draft.id },
          cause: 'stale',
          payload: { projectId: stealth.id, projectName: stealth.name, writtenFrom: draft.writtenFrom },
          actor
        })

        const seen = asCy(
          cy,
          Effect.gen(function* () {
            const read = yield* taskQueries.get({ workspaceId, ref: task.id })
            const found = yield* taskQueries.search({ workspaceId, query: 'Quiet launch' })
            const all = yield* visionQueries.list({ workspaceId })
            const inbox = yield* (yield* InboxQueries).items({ workspaceId, userId: cy, filter: 'inbox' })

            return {
              project: yield* Effect.match(projectQueries.get({ workspaceId, projectId: stealth.id }), {
                onFailure: error => error._tag,
                onSuccess: () => 'found'
              }),
              vision: yield* Effect.match(visionQueries.get({ workspaceId, visionId: moonshot.id }), {
                onFailure: error => error._tag,
                onSuccess: () => 'found'
              }),
              projects: (yield* projectQueries.list({ workspaceId })).items.map(project => project.name),
              visions: all.items.map(vision => vision.name),
              roadmap: all.items.find(vision => vision.id === roadmap.id)?.projects.map(project => project.name),
              task: { title: read.title, projectId: read.projectId },
              search: found.items.map(item => item.title),
              inbox: inbox.map(item => item.subject.kind)
            }
          })
        )

        expect(yield* seen).toEqual({
          project: new MissionNotFound({ projectId: stealth.id })._tag,
          vision: new VisionNotFound({ visionId: moonshot.id })._tag,
          projects: [],
          visions: ['Roadmap'],
          roadmap: [],
          task: { title: 'Quiet launch', projectId: undefined },
          search: ['Quiet launch'],
          inbox: []
        })

        const cyActor: Actor = { type: 'human', id: cy }

        const unlinked = visions.unlinkProject({
          workspaceId,
          visionId: roadmap.id,
          projectId: stealth.id,
          actor: cyActor
        })

        const relinked = visions.linkProject({
          workspaceId,
          visionId: moonshot.id,
          projectId: stealth.id,
          actor: cyActor
        })

        expect(yield* asCy(cy, Effect.flip(unlinked))).toBeInstanceOf(MissionNotFound)
        expect(yield* asCy(cy, Effect.flip(relinked))).toBeInstanceOf(VisionNotFound)
        expect((yield* projectQueries.get({ workspaceId, projectId: stealth.id })).visionId).toBe(roadmap.id)

        yield* missions.addMember({ workspaceId, projectId: stealth.id, userId: cy, actor })
        yield* visions.addMember({ workspaceId, visionId: moonshot.id, userId: cy, actor })

        expect(yield* seen).toEqual({
          project: 'found',
          vision: 'found',
          projects: ['Stealth'],
          visions: ['Moonshot', 'Roadmap'],
          roadmap: ['Stealth'],
          task: { title: 'Quiet launch', projectId: stealth.id },
          search: ['Quiet launch'],
          inbox: ['mission_update']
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
        const missions = yield* MissionCommands
        const visions = yield* VisionCommands
        const project = yield* missions.create({ workspaceId, name: 'Vault', actor })
        const vision = yield* visions.create({ workspaceId, name: 'Vault goal', actor })
        const agent: Actor = { type: 'agent', id: 'agent-1' }

        expect(
          yield* Effect.flip(
            missions.update({ workspaceId, projectId: project.id, visibility: 'private', actor: agent })
          )
        ).toBeInstanceOf(PeopleOnly)

        yield* missions.update({ workspaceId, projectId: project.id, visibility: 'private', actor })
        yield* visions.update({ workspaceId, visionId: vision.id, visibility: 'private', actor })

        expect(
          yield* Effect.flip(missions.removeMember({ workspaceId, projectId: project.id, userId: ada, actor }))
        ).toBeInstanceOf(LastMember)
        expect(
          yield* Effect.flip(visions.removeMember({ workspaceId, visionId: vision.id, userId: ada, actor }))
        ).toBeInstanceOf(LastMember)
      })
    )
    it.effect('shows a removed Vision link only to a reader who can see its Project and its Vision', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const workspaceId = `${id}-removed`

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, 'Removed', ${workspaceId}, now())`

        const ada = yield* person(workspaceId, 'ada')
        // Cy owns the Workspace but is a member of neither private one.
        const cy = yield* person(workspaceId, 'cy')
        const actor: Actor = { type: 'human', id: ada }
        const missions = yield* MissionCommands
        const visions = yield* VisionCommands
        const projectQueries = yield* MissionQueries
        const visionQueries = yield* VisionQueries

        const open = yield* missions.create({ workspaceId, name: 'Open', actor })
        const hidden = yield* missions.create({ workspaceId, name: 'Hidden', actor })
        const roadmap = yield* visions.create({ workspaceId, name: 'Roadmap', actor })
        const secret = yield* visions.create({ workspaceId, name: 'Secret', actor })

        yield* missions.update({ workspaceId, projectId: hidden.id, visibility: 'private', actor })
        yield* visions.update({ workspaceId, visionId: secret.id, visibility: 'private', actor })
        yield* sql`INSERT INTO removed_vision_links (mission_id, vision_id, linked_at, removed_at) VALUES
          (${open.id}, ${roadmap.id}, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'),
          (${open.id}, ${secret.id}, '2026-01-02T00:00:00Z', '2026-02-01T00:00:00Z'),
          (${hidden.id}, ${roadmap.id}, '2026-01-03T00:00:00Z', '2026-02-01T00:00:00Z')`

        const seen = Effect.gen(function* () {
          const linksOf = (links: readonly { readonly projectName: string; readonly visionName: string }[]) =>
            links.map(link => `${link.projectName} → ${link.visionName}`)

          return {
            open: linksOf((yield* projectQueries.get({ workspaceId, projectId: open.id })).removedVisionLinks),
            projects: (yield* projectQueries.list({ workspaceId })).items.flatMap(project =>
              linksOf(project.removedVisionLinks)
            ),
            roadmap: linksOf((yield* visionQueries.get({ workspaceId, visionId: roadmap.id })).removedVisionLinks),
            visions: (yield* visionQueries.list({ workspaceId })).items.flatMap(vision =>
              linksOf(vision.removedVisionLinks)
            )
          }
        })

        expect(yield* Effect.provideService(seen, TeamReader, { person: ada })).toEqual({
          open: ['Open → Roadmap', 'Open → Secret'],
          projects: ['Hidden → Roadmap', 'Open → Roadmap', 'Open → Secret'],
          roadmap: ['Open → Roadmap', 'Hidden → Roadmap'],
          visions: ['Open → Roadmap', 'Hidden → Roadmap', 'Open → Secret']
        })
        expect(yield* asCy(cy, seen)).toEqual({
          open: ['Open → Roadmap'],
          projects: ['Open → Roadmap'],
          roadmap: ['Open → Roadmap'],
          visions: ['Open → Roadmap']
        })
        expect(
          (yield* asCy(cy, projectQueries.get({ workspaceId, projectId: open.id }))).removedVisionLinks[0]
        ).toEqual({
          projectId: open.id,
          projectName: 'Open',
          visionId: roadmap.id,
          visionName: 'Roadmap',
          linkedAt: '2026-01-01T00:00:00.000Z',
          removedAt: '2026-02-01T00:00:00.000Z'
        })
      })
    )
    it.effect(
      'a link change that waited on a Project or Vision made private meanwhile checks access again, changes nothing and is not found',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const workspaceId = `${id}-revoked`

          yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, 'Revoked', ${workspaceId}, now())`

          const ada = yield* person(workspaceId, 'ada')
          const cy = yield* person(workspaceId, 'cy')
          const actor: Actor = { type: 'human', id: ada }
          const cyActor: Actor = { type: 'human', id: cy }
          const missions = yield* MissionCommands
          const visions = yield* VisionCommands
          const open = yield* missions.create({ workspaceId, name: 'Open', actor })
          const roadmap = yield* visions.create({ workspaceId, name: 'Roadmap', actor })
          const next = yield* visions.create({ workspaceId, name: 'Next', actor })

          yield* visions.linkProject({ workspaceId, visionId: roadmap.id, projectId: open.id, actor })

          const whileMadePrivate = <A, E, R>(
            table: 'missions' | 'visions',
            target: string,
            change: Effect.Effect<A, E, R>
          ) =>
            Effect.gen(function* () {
              const holder = yield* Deferred.make<number>()
              const release = yield* Deferred.make<void>()

              const privacy = yield* Effect.forkChild(
                sql.withTransaction(
                  Effect.gen(function* () {
                    yield* sql`UPDATE ${sql(table)} SET visibility = 'private' WHERE id = ${target}`
                    const [backend] = yield* sql<{ readonly pid: number }>`SELECT pg_backend_pid() AS pid`
                    yield* Deferred.succeed(holder, backend?.pid ?? 0)
                    yield* Deferred.await(release)
                  })
                )
              )

              const pid = yield* Deferred.await(holder)
              const changing = yield* Effect.forkChild(Effect.flip(asCy(cy, change)))

              const blocked = sql<{
                readonly pid: number
              }>`SELECT pid FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`

              yield* blocked.pipe(
                Effect.flatMap(rows => (rows.length > 0 ? Effect.void : Effect.fail('not waiting yet'))),
                Effect.retry(Schedule.spaced('20 millis')),
                Effect.timeout('5 seconds'),
                TestClock.withLive
              )
              yield* Deferred.succeed(release, undefined)
              yield* Fiber.join(privacy)
              const refused = yield* Fiber.join(changing)
              yield* sql`UPDATE ${sql(table)} SET visibility = 'workspace' WHERE id = ${target}`

              return refused
            })

          const servedBy = Effect.map(
            sql<{ readonly vision_id: string | null }>`SELECT vision_id FROM missions WHERE id = ${open.id}`,
            ([row]) => row?.vision_id
          )

          const link = visions.linkProject({ workspaceId, visionId: next.id, projectId: open.id, actor: cyActor })

          const unlink = visions.unlinkProject({
            workspaceId,
            visionId: roadmap.id,
            projectId: open.id,
            actor: cyActor
          })

          expect(yield* whileMadePrivate('missions', open.id, link)).toEqual(
            new MissionNotFound({ projectId: open.id })
          )
          expect(yield* servedBy).toBe(roadmap.id)
          expect(yield* whileMadePrivate('missions', open.id, unlink)).toEqual(
            new MissionNotFound({ projectId: open.id })
          )
          expect(yield* servedBy).toBe(roadmap.id)
          expect(yield* whileMadePrivate('visions', next.id, link)).toEqual(new VisionNotFound({ visionId: next.id }))
          expect(yield* servedBy).toBe(roadmap.id)
          expect(yield* whileMadePrivate('visions', roadmap.id, unlink)).toEqual(
            new VisionNotFound({ visionId: roadmap.id })
          )
          expect(yield* servedBy).toBe(roadmap.id)

          const recorded = yield* sql<{ readonly action: string }>`SELECT action FROM audit_events
          WHERE workspace_id = ${workspaceId} AND actor_id = ${cy}`

          expect(recorded).toEqual([])
        })
    )

    it.effect('replacing a private Vision as the Vision a Project serves records no audit row naming it', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const workspaceId = `${id}-replaced`

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, 'Replaced', ${workspaceId}, now())`

        const ada = yield* person(workspaceId, 'ada')
        const actor: Actor = { type: 'human', id: ada }
        const visions = yield* VisionCommands
        const open = yield* (yield* MissionCommands).create({ workspaceId, name: 'Open', actor })
        const secret = yield* visions.create({ workspaceId, name: 'Secret', actor })
        const roadmap = yield* visions.create({ workspaceId, name: 'Roadmap', actor })

        yield* visions.update({ workspaceId, visionId: secret.id, visibility: 'private', actor })
        yield* visions.linkProject({ workspaceId, visionId: secret.id, projectId: open.id, actor })
        yield* visions.linkProject({ workspaceId, visionId: roadmap.id, projectId: open.id, actor })

        const recorded = yield* sql<{ readonly action: string; readonly entity_id: string }>`SELECT action, entity_id
          FROM audit_events WHERE workspace_id = ${workspaceId} AND action LIKE 'vision.project_%'`

        expect(recorded.map(row => `${row.action} ${row.entity_id}`).toSorted()).toEqual(
          [`vision.project_linked ${roadmap.id}`, `vision.project_linked ${secret.id}`].toSorted()
        )
      })
    )
  })
})
