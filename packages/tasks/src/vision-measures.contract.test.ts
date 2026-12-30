import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { TestClock } from 'effect/testing'
import { TeamReader } from '@kitman/db/team-reader'
import {
  MissionCommands,
  TaskCommands,
  TeamCommands,
  VisionCommands,
  VisionEventAdmission,
  VisionMeasures,
  type MeasureMoved
} from './application'
import {
  CatalogMeasureRecorded,
  MeasureNameTaken,
  MeasuresNotAllowed,
  MeasureValueInFuture,
  UserId,
  VisionNotFound,
  VisionDeleteNotAllowed,
  VisionOwnerNotAllowed,
  type Actor,
  type CatalogMeasureKey
} from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `measures-${createId()}`

const client = kitmanPgClientLayer({
  url: Redacted.make(testPostgresUrl ?? 'postgres://unused')
})

const moved: MeasureMoved[] = []

const admission = Layer.succeed(VisionEventAdmission)({
  measureMoved: event => Effect.sync(() => void moved.push(event)),
  statusChanged: () => Effect.void,
  ownerChanged: () => Effect.void
})

/** A Workspace with Ada, who owns a Vision, Grace, an admin, and Bob, a member. */
const workspace = (name: string, status: 'planned' | 'active' = 'active') =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const workspaceId = `${id}-${name}`

    const person = (who: string, role: string) =>
      Effect.gen(function* () {
        const userId = UserId.make(`${workspaceId}-${who}`)

        yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
          VALUES (${userId}, ${who}, ${`${userId}@example.com`}, true, now(), now())`
        yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
          VALUES (${`${userId}-member`}, ${workspaceId}, ${userId}, ${role}, now())`

        return { type: 'human', id: userId } satisfies Actor
      })

    yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`

    const ada = yield* person('ada', 'member')
    const grace = yield* person('grace', 'admin')
    const bob = yield* person('bob', 'member')
    const agent: Actor = { type: 'agent', id: `${workspaceId}-agent` }

    const vision = yield* (yield* VisionCommands).create({
      workspaceId,
      name: 'Growth',
      status,
      actor: ada
    })

    return { workspaceId, ada, grace, bob, agent, visionId: vision.id }
  })

contract('Vision measures on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, Layer.merge(client, admission)), {
    timeout: 60_000
  })(it => {
    const users = { name: 'Users', unit: 'users', direction: 'up', target: 10 } as const

    it.effect("its owner and a Workspace admin change its measures; a member who is neither and an agent can't", () =>
      Effect.gen(function* () {
        const { workspaceId, ada, grace, bob, agent, visionId } = yield* workspace('Owners')
        const measures = yield* VisionMeasures
        const of = { workspaceId, visionId }

        const added = yield* measures.add({
          ...of,
          actor: ada,
          name: 'Weekly users',
          unit: 'users',
          direction: 'up',
          target: 100
        })

        expect(added).toMatchObject({
          name: 'Weekly users',
          unit: 'users',
          direction: 'up',
          target: 100,
          source: 'recorded',
          values: []
        })

        expect(yield* measures.update({ ...of, measureId: added.id, actor: ada, unit: 'people' })).toMatchObject({
          unit: 'people',
          target: 100
        })

        const updated = yield* measures.update({
          ...of,
          measureId: added.id,
          actor: grace,
          target: 120,
          baseline: 40
        })

        expect(updated).toMatchObject({ unit: 'people', target: 120, baseline: 40 })

        const second = yield* measures.add({
          ...of,
          actor: grace,
          name: 'Churn',
          unit: '%',
          direction: 'down',
          target: 2
        })

        for (const actor of [bob, agent]) {
          expect(
            yield* Effect.flip(
              measures.add({
                ...of,
                actor,
                name: 'Other',
                unit: '',
                direction: 'up',
                target: 1
              })
            )
          ).toBeInstanceOf(MeasuresNotAllowed)
          expect(
            yield* Effect.flip(
              measures.update({
                ...of,
                measureId: added.id,
                actor,
                target: 1
              })
            )
          ).toBeInstanceOf(MeasuresNotAllowed)
          expect(yield* Effect.flip(measures.remove({ ...of, measureId: added.id, actor }))).toBeInstanceOf(
            MeasuresNotAllowed
          )
        }

        yield* measures.remove({ ...of, measureId: added.id, actor: ada })
        yield* measures.remove({ ...of, measureId: second.id, actor: grace })

        expect((yield* measures.list(of)).items).toEqual([])
      })
    )

    it.effect('hands on the authority over its measures only through someone who has it', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, grace, bob, agent, visionId } = yield* workspace('Handover')
        const measures = yield* VisionMeasures
        const visions = yield* VisionCommands
        const of = { workspaceId, visionId }

        yield* measures.add({ ...of, actor: ada, ...users })

        for (const actor of [bob, agent])
          expect(yield* Effect.flip(visions.update({ ...of, actor, ownerId: UserId.make(bob.id) }))).toBeInstanceOf(
            VisionOwnerNotAllowed
          )

        yield* visions.update({ ...of, actor: bob, name: 'Growth 2027', ownerId: UserId.make(ada.id) })
        yield* visions.update({ ...of, actor: grace, ownerId: UserId.make(bob.id) })

        expect(yield* measures.add({ ...of, actor: bob, ...users, name: 'Signups' })).toMatchObject({ name: 'Signups' })

        yield* visions.update({ ...of, actor: bob, ownerId: UserId.make(ada.id) })

        expect(yield* Effect.flip(visions.delete({ ...of, actor: bob }))).toBeInstanceOf(VisionDeleteNotAllowed)
        expect(yield* Effect.flip(visions.delete({ ...of, actor: agent }))).toBeInstanceOf(VisionDeleteNotAllowed)
        expect((yield* measures.list(of)).items).toHaveLength(2)

        yield* visions.delete({ ...of, actor: ada })

        expect(yield* Effect.flip(measures.list(of))).toBeInstanceOf(VisionNotFound)

        const empty = yield* visions.create({ workspaceId, name: 'Empty', actor: ada })

        expect(yield* Effect.flip(visions.delete({ workspaceId, visionId: empty.id, actor: agent }))).toBeInstanceOf(
          VisionDeleteNotAllowed
        )
        yield* visions.delete({ workspaceId, visionId: empty.id, actor: ada })
      })
    )

    it.effect('keeps values a person and an agent record, and refuses a catalog measure and a future one', () =>
      TestClock.withLive(
        Effect.gen(function* () {
          const { workspaceId, ada, agent, visionId } = yield* workspace('Record', 'planned')
          const measures = yield* VisionMeasures
          const of = { workspaceId, visionId }

          const counted = yield* measures.add({ ...of, actor: ada, ...users, target: 100 })

          const bugs = yield* measures.add({
            ...of,
            actor: ada,
            name: 'Bugs',
            target: 0,
            source: 'open_bugs'
          })

          const yesterday = new Date(Date.now() - 86_400_000)

          const first = yield* measures.record({
            ...of,
            measureId: counted.id,
            actor: ada,
            value: 10,
            at: yesterday
          })

          expect(first.recorded).toMatchObject({ value: 10, at: yesterday.toISOString() })

          const { recorded, measure } = yield* measures.record({
            ...of,
            measureId: counted.id,
            actor: agent,
            value: 20
          })

          expect(recorded).toEqual({
            value: 20,
            at: recorded.recordedAt,
            recordedAt: recorded.recordedAt,
            recorder: { type: 'agent', id: agent.id }
          })
          expect(measure.values.map(value => [value.value, value.at, value.recorder])).toEqual([
            [10, yesterday.toISOString(), { type: 'human', id: ada.id }],
            [20, recorded.recordedAt, { type: 'agent', id: agent.id }]
          ])
          expect(new Date(first.recorded.recordedAt).getTime()).toBeGreaterThan(yesterday.getTime())
          expect(measure.latest).toEqual(recorded)

          expect(
            yield* Effect.flip(
              measures.record({
                ...of,
                measureId: bugs.id,
                actor: agent,
                value: 3
              })
            )
          ).toBeInstanceOf(CatalogMeasureRecorded)
          expect(
            yield* Effect.flip(
              measures.record({
                ...of,
                measureId: counted.id,
                actor: ada,
                value: 30,
                at: new Date(Date.now() + 3_600_000)
              })
            )
          ).toBeInstanceOf(MeasureValueInFuture)
          expect((yield* measures.list(of)).items.find(item => item.id === counted.id)?.values).toHaveLength(2)

          const again = yield* measures.record({
            ...of,
            measureId: counted.id,
            actor: agent,
            value: 99,
            valueId: `${workspaceId}-run:1:s`
          })

          expect(
            yield* measures.record({
              ...of,
              measureId: counted.id,
              actor: agent,
              value: 98,
              valueId: `${workspaceId}-run:1:s`
            })
          ).toEqual(again)
          expect((yield* measures.list(of)).items.find(item => item.id === counted.id)?.values).toHaveLength(3)
        })
      )
    )

    it.effect('says what a catalog measure counts, and why a measure without a visible value has none', () =>
      TestClock.withLive(
        Effect.gen(function* () {
          const { workspaceId, ada, visionId } = yield* workspace('Reasons')
          const sql = yield* PgClient.PgClient
          const measures = yield* VisionMeasures
          const visions = yield* VisionCommands
          const missions = yield* MissionCommands
          const of = { workspaceId, visionId, actor: ada }
          const schedule = { cron: '0 * * * *', timezone: 'UTC' }

          const countsOpenBugs = "Open Bug Tasks in this Vision's visible Missions (ignores window)."
          const recordedNothing = 'Kitman handled a change or Schedule fire for this measure, but recorded no value.'

          const team = yield* (yield* TeamCommands).createFirstTeam({
            workspaceId,
            name: 'Builders',
            member: UserId.make(ada.id),
            actor: ada
          })

          const catalog = (name: string, source: CatalogMeasureKey) => measures.add({ ...of, name, target: 0, source })

          const mission = (name: string, visibility: 'workspace' | 'private') =>
            Effect.gen(function* () {
              const made = yield* missions.create({ workspaceId, name, actor: ada })

              yield* missions.update({ workspaceId, projectId: made.id, visibility, actor: ada })
              yield* visions.linkProject({ ...of, projectId: made.id })

              return made.id
            })

          const bugIn = (projectId: Effect.Success<ReturnType<typeof mission>>) =>
            Effect.flatMap(TaskCommands, tasks =>
              tasks.create({
                workspaceId,
                teamId: team.id,
                title: 'Broken',
                origin: { kind: 'manual' },
                projectId,
                outcome: 'bug',
                actor: ada
              })
            )

          // Recorded from a private Mission while only its reader could see the Vision.
          yield* visions.update({ ...of, visibility: 'private' })

          const secret = yield* mission('Secret', 'private')
          const hidden = yield* catalog('Hidden', 'open_bugs')

          yield* bugIn(secret)
          yield* measures.update({ ...of, measureId: hidden.id, record: schedule })
          yield* visions.update({ ...of, visibility: 'workspace' })

          const open = yield* mission('Open', 'workspace')
          const shown = yield* catalog('Shown', 'open_bugs')
          const overdue = yield* catalog('Overdue', 'open_bugs')

          expect(shown).toMatchObject({ counts: countsOpenBugs, noValue: 'no_change', values: [] })
          expect(shown).not.toHaveProperty('overdueReason')

          yield* bugIn(open)
          // As if Kitman had never recorded the measure's values.
          yield* sql`DELETE FROM vision_measure_values WHERE measure_id = ${overdue.id}`
          yield* sql`UPDATE vision_measures SET value_count = 0 WHERE id = ${overdue.id}`

          yield* catalog('Unchanged', 'task_lead_time')

          const awaiting = yield* catalog('Awaiting', 'released_tasks')

          expect(yield* measures.update({ ...of, measureId: awaiting.id, record: schedule })).toMatchObject({
            noValue: 'awaiting_schedule'
          })
          expect(yield* measures.update({ ...of, measureId: overdue.id, target: 1 })).toMatchObject({
            counts: countsOpenBugs,
            noValue: 'overdue',
            overdueReason: recordedNothing
          })
          expect(yield* measures.add({ ...of, ...users, name: 'Unrecorded' })).toMatchObject({ noValue: 'unrecorded' })

          const counted = yield* measures.add({ ...of, ...users, name: 'Recorded' })
          const { measure } = yield* measures.record({ ...of, measureId: counted.id, value: 4 })

          expect(measure).toMatchObject({ latest: { value: 4 } })

          for (const field of ['counts', 'noValue', 'overdueReason']) expect(measure).not.toHaveProperty(field)

          const { items } = yield* measures.list(of)

          expect(
            items.map(({ name, latest, counts, noValue, overdueReason }) => ({
              name,
              latest: latest?.value,
              counts,
              noValue,
              overdueReason
            }))
          ).toEqual([
            { name: 'Hidden', counts: countsOpenBugs, noValue: 'hidden' },
            { name: 'Shown', latest: 1, counts: countsOpenBugs },
            { name: 'Overdue', counts: countsOpenBugs, noValue: 'overdue', overdueReason: recordedNothing },
            {
              name: 'Unchanged',
              counts:
                "Median hours from latest pickup move to completion for Tasks in this Vision's visible Missions completed in window.",
              noValue: 'no_change'
            },
            {
              name: 'Awaiting',
              counts:
                "Tasks in this Vision's visible Missions shipped in a full Release in window (excluding prereleases) once every linked merged ChangeRequest is released.",
              noValue: 'awaiting_schedule'
            },
            { name: 'Unrecorded', noValue: 'unrecorded' },
            { name: 'Recorded', latest: 4 }
          ])

          for (const item of items)
            expect([item.name, 'counts' in item, 'noValue' in item, 'overdueReason' in item]).toEqual([
              item.name,
              item.source !== 'recorded',
              item.latest === undefined,
              item.name === 'Overdue'
            ])
        })
      )
    )

    it.effect(
      'charts values from when the Vision first became active, and shows the newest value whatever its date',
      () =>
        TestClock.withLive(
          Effect.gen(function* () {
            const { workspaceId, ada, visionId } = yield* workspace('Chart', 'planned')
            const measures = yield* VisionMeasures
            const visions = yield* VisionCommands
            const of = { workspaceId, visionId }
            const counted = yield* measures.add({ ...of, actor: ada, ...users })
            const record = (value: number) => measures.record({ ...of, measureId: counted.id, actor: ada, value })

            yield* record(1)
            yield* visions.update({ ...of, actor: ada, status: 'active' })

            const charted = (yield* measures.list(of)).items[0]

            expect(charted?.values).toEqual([])
            expect(charted?.latest).toMatchObject({ value: 1 })

            yield* record(2)
            yield* visions.update({ ...of, actor: ada, status: 'paused' })
            yield* record(3)
            yield* visions.update({ ...of, actor: ada, status: 'active' })

            expect((yield* measures.list(of)).items[0]?.values.map(value => value.value)).toEqual([2, 3])
          })
        )
    )

    it.effect('keeps a private Vision’s measures, history and activity to its members', () =>
      TestClock.withLive(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const { workspaceId, ada, grace, agent, visionId } = yield* workspace('Private')
          const measures = yield* VisionMeasures
          const of = { workspaceId, visionId }

          yield* (yield* VisionCommands).update({ ...of, actor: ada, visibility: 'private' })

          const counted = yield* measures.add({ ...of, actor: ada, ...users })
          const as = (person: string | undefined) => Effect.provideService(TeamReader, { person })

          expect(
            (yield* measures.record({ ...of, measureId: counted.id, actor: agent, value: 4 }).pipe(as(ada.id))).recorded
          ).toMatchObject({ value: 4 })

          for (const person of [grace.id, undefined]) {
            expect(yield* Effect.flip(measures.list(of).pipe(as(person)))).toBeInstanceOf(VisionNotFound)
            expect(
              yield* Effect.flip(
                measures.record({ ...of, measureId: counted.id, actor: agent, value: 5 }).pipe(as(person))
              )
            ).toBeInstanceOf(VisionNotFound)
          }

          expect(
            yield* Effect.flip(measures.remove({ ...of, measureId: counted.id, actor: grace }).pipe(as(grace.id)))
          ).toBeInstanceOf(VisionNotFound)

          const audited = yield* sql<{ readonly id: string }>`SELECT id FROM audit_events
            WHERE workspace_id = ${workspaceId} AND entity_type = 'vision_measure'`

          expect(audited).toEqual([])
        })
      )
    )

    it.effect('refuses deletion by an owner whose transfer commits while the deletion waits for the Vision', () =>
      TestClock.withLive(
        Effect.gen(function* () {
          const { workspaceId, ada, bob, visionId } = yield* workspace('Transferred')
          const sql = yield* PgClient.PgClient
          const visions = yield* VisionCommands
          const transferred = yield* Deferred.make<void>()
          const commit = yield* Deferred.make<void>()

          const transfer = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`UPDATE visions SET owner_id = ${bob.id} WHERE id = ${visionId}`
                yield* Deferred.succeed(transferred, undefined)
                yield* Deferred.await(commit)
              })
            )
            .pipe(Effect.forkChild)

          yield* Deferred.await(transferred)

          const deletion = yield* Effect.flip(visions.delete({ workspaceId, visionId, actor: ada })).pipe(
            Effect.forkChild
          )

          yield* Effect.sleep('200 millis')
          yield* Deferred.succeed(commit, undefined)
          yield* Fiber.join(transfer)

          expect(yield* Fiber.join(deletion)).toBeInstanceOf(VisionDeleteNotAllowed)
        })
      )
    )

    it.effect('refuses a concurrent rename to a name another measure took as MeasureNameTaken', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, visionId } = yield* workspace('Renames')
        const measures = yield* VisionMeasures
        const of = { workspaceId, visionId }
        const one = yield* measures.add({ ...of, actor: ada, ...users, name: 'One' })
        const two = yield* measures.add({ ...of, actor: ada, ...users, name: 'Two' })

        const renamed = yield* Effect.forEach(
          [one, two],
          measure => Effect.result(measures.update({ ...of, measureId: measure.id, actor: ada, name: 'Same' })),
          { concurrency: 2 }
        )

        expect(renamed.filter(result => result._tag === 'Success')).toHaveLength(1)
        expect(renamed.flatMap(result => (result._tag === 'Failure' ? [result.failure] : []))).toEqual([
          expect.any(MeasureNameTaken)
        ])
      })
    )

    it.effect('records vision.measure_moved only for a newest value that differs from its predecessor', () =>
      TestClock.withLive(
        Effect.gen(function* () {
          const { workspaceId, ada, visionId } = yield* workspace('Moves', 'planned')
          const measures = yield* VisionMeasures
          const of = { workspaceId, visionId }

          const up = yield* measures.add({ ...of, actor: ada, ...users })
          const down = yield* measures.add({ ...of, actor: ada, ...users, name: 'Bugs', direction: 'down', target: 3 })

          const record = (measureId: typeof up.id, value: number, at: Date) =>
            measures.record({ ...of, measureId, actor: ada, value, at })

          const minute = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n))

          const of_ = (measureId: string) =>
            moved.flatMap(({ measureId: id, previous, value, moved, onTarget, target }) =>
              id === measureId ? [{ previous, value, moved, onTarget, target }] : []
            )

          yield* record(up.id, 5, minute(1))
          yield* record(up.id, 5, minute(2))
          expect(of_(up.id)).toEqual([])

          yield* record(up.id, 7, minute(3))
          yield* record(up.id, 12, minute(4))
          yield* record(up.id, 1, minute(2))
          yield* record(up.id, 11, minute(4))
          yield* record(up.id, 8, minute(5))

          expect(of_(up.id)).toEqual([
            { previous: 5, value: 7, moved: 'toward', onTarget: false, target: 10 },
            { previous: 7, value: 12, moved: 'toward', onTarget: true, target: 10 },
            { previous: 12, value: 11, moved: 'away', onTarget: true, target: 10 },
            { previous: 11, value: 8, moved: 'away', onTarget: false, target: 10 }
          ])

          yield* record(down.id, 5, minute(1))
          yield* record(down.id, 2, minute(2))
          yield* record(down.id, 1, minute(3))
          yield* record(down.id, 2.5, minute(4))
          yield* record(down.id, 4, minute(5))

          expect(of_(down.id)).toEqual([
            { previous: 5, value: 2, moved: 'toward', onTarget: true, target: 3 },
            { previous: 2, value: 1, moved: 'toward', onTarget: true, target: 3 },
            { previous: 1, value: 2.5, moved: 'away', onTarget: true, target: 3 },
            { previous: 2.5, value: 4, moved: 'away', onTarget: false, target: 3 }
          ])
          expect(moved.find(event => event.measureId === up.id)).toMatchObject({ workspaceId, visionId })
          expect((yield* measures.list(of)).items[0]?.values.map(value => value.value)).toEqual([5, 5, 1, 7, 12, 11, 8])
        })
      )
    )

    it.effect('orders values tied on their time and their recorded time by when they were recorded', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, visionId } = yield* workspace('Ties', 'planned')
        const measures = yield* VisionMeasures
        const of = { workspaceId, visionId }
        const counted = yield* measures.add({ ...of, actor: ada, ...users })
        const at = new Date(0)
        const record = (value: number) => measures.record({ ...of, measureId: counted.id, actor: ada, value, at })

        yield* record(5)
        yield* record(6)

        const { measure } = yield* record(4)

        expect(moved.flatMap(event => (event.measureId === counted.id ? [[event.previous, event.value]] : []))).toEqual(
          [
            [5, 6],
            [6, 4]
          ]
        )
        expect(measure.latest).toMatchObject({ value: 4 })
        expect(measure.values.map(value => value.value)).toEqual([5, 6, 4])
      })
    )
  })
})
