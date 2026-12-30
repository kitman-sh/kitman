import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { visionMeasures, visionMeasureValues } from '@kitman/db'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { MeasureList, MissionCommands, TaskCommands, TeamCommands, VisionCommands } from '@kitman/tasks/application'
import { UserId, type Actor } from '@kitman/tasks/domain'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { jsonOf, signedInApp } from '../signed-in.test-support'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const app = signedInApp()

afterAll(app.dispose)

const Identified = Schema.Struct({ id: Schema.String })

contract("A Vision's measures over HTTP", () => {
  it.live(
    'say what a catalog measure counts, and why a measure without a value has none',
    () =>
      Effect.gen(function* () {
        const owner = yield* app.person(`owner-${createId()}`)
        const workspaceId = yield* app.workspace({ owner, admin: undefined, member: undefined })
        const actor: Actor = { type: 'human', id: owner.id }

        const { team, vision, mission } = yield* app.inApp(
          Effect.gen(function* () {
            const visions = yield* VisionCommands
            const member = UserId.make(owner.id)
            const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name: 'Builders', member, actor })
            const vision = yield* visions.create({ workspaceId, name: 'Growth', status: 'active', actor })
            const mission = yield* (yield* MissionCommands).create({ workspaceId, name: 'Launch', actor })

            yield* visions.linkProject({ workspaceId, visionId: vision.id, projectId: mission.id, actor })

            return { team, vision, mission }
          })
        )

        const path = `/v1/workspaces/${workspaceId}/visions/${vision.id}/measures`

        const add = (body: Record<string, string | number>) =>
          Effect.gen(function* () {
            const response = yield* app.call('POST', path, { cookie: owner.cookie, body })

            expect(response.status).toBe(200)

            return yield* jsonOf(Identified, response)
          })

        yield* add({ name: 'Bugs', target: 0, source: 'open_bugs' })

        const missed = yield* add({ name: 'Missed bugs', target: 0, source: 'open_bugs' })

        yield* add({ name: 'Lead time', target: 24, source: 'task_lead_time' })
        yield* add({ name: 'Users', target: 10, unit: 'users', direction: 'up' })
        yield* app.inApp(
          Effect.flatMap(TaskCommands, tasks =>
            tasks.create({
              workspaceId,
              teamId: team.id,
              title: 'Broken',
              origin: { kind: 'manual' },
              projectId: mission.id,
              outcome: 'bug',
              actor
            })
          )
        )
        // As if Kitman had never recorded the measure's value.
        yield* app.db(db =>
          Effect.andThen(
            db.delete(visionMeasureValues).where(eq(visionMeasureValues.measureId, missed.id)),
            db.update(visionMeasures).set({ valueCount: 0 }).where(eq(visionMeasures.id, missed.id))
          )
        )

        const response = yield* app.call('GET', path, { cookie: owner.cookie })

        expect(response.status).toBe(200)

        const body = yield* jsonOf(Schema.Struct({ items: Schema.Array(Schema.JsonObject) }), response)

        expect(Schema.is(Schema.toEncoded(MeasureList))(body)).toBe(true)

        const automatic = { visionId: vision.id, window: 'auto', record: 'auto' }
        const openBugs = "Open Bug Tasks in this Vision's visible Missions (ignores window)."

        const value = {
          value: 1,
          at: expect.any(String),
          recordedAt: expect.any(String),
          recorder: { type: 'system', id: 'kitman' }
        }

        const bugs = { ...automatic, id: expect.any(String), target: 0, unit: 'count', direction: 'down' }

        expect(body.items).toStrictEqual([
          { ...bugs, name: 'Bugs', source: 'open_bugs', counts: openBugs, latest: value, values: [value] },
          {
            ...bugs,
            name: 'Missed bugs',
            source: 'open_bugs',
            counts: openBugs,
            noValue: 'overdue',
            overdueReason: 'Kitman handled a change or Schedule fire for this measure, but recorded no value.',
            values: []
          },
          {
            ...bugs,
            name: 'Lead time',
            target: 24,
            unit: 'hours',
            source: 'task_lead_time',
            counts:
              "Median hours from latest pickup move to completion for Tasks in this Vision's visible Missions completed in window.",
            noValue: 'no_change',
            values: []
          },
          {
            id: expect.any(String),
            visionId: vision.id,
            name: 'Users',
            target: 10,
            unit: 'users',
            direction: 'up',
            source: 'recorded',
            noValue: 'unrecorded',
            values: []
          }
        ])
      }),
    60_000
  )
})
