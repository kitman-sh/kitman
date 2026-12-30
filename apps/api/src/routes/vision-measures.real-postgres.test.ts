import { afterAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb, readPendingRelease, recordReleaseIn, ReleaseHistories } from '@kitman/application'
import { createId } from '@kitman/core'
import type { JsonValue } from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import {
  changeRequests,
  changeRequestTasks,
  releases,
  repoBindings,
  visionMeasures,
  visionMeasureValues
} from '@kitman/db'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { MeasureList, MissionCommands, TaskCommands, TeamCommands, VisionCommands } from '@kitman/tasks/application'
import { MissionId, UserId, type Actor } from '@kitman/tasks/domain'
import { eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { jsonOf, signedInApp } from '../signed-in.test-support'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const app = signedInApp()

afterAll(app.dispose)

const Identified = Schema.Struct({ id: Schema.String })

const Accepted = Schema.Struct({ missionId: Schema.String })

const Revised = Schema.Struct({ revisions: Schema.NonEmptyArray(Identified) })

/** A repository whose forge says each Release holds the commits published with it. */
const repository = (workspaceId: string, teamId: string) =>
  Effect.gen(function* () {
    const repoBindingId = createId()
    const contents = new Map<string, readonly string[]>()

    yield* app.db(db =>
      db.insert(repoBindings).values({
        id: repoBindingId,
        workspaceId,
        teamId,
        provider: 'gitlab',
        host: 'gitlab.example.com',
        owner: 'acme',
        name: repoBindingId,
        defaultTargetBranch: 'main'
      })
    )

    /** A merged ChangeRequest of the Task, by the revision it merged as. */
    const merged = (taskId: string) =>
      Effect.gen(function* () {
        const changeRequestId = createId()
        const mergeRevision = createId()
        const lastObservedAt = yield* currentDate

        yield* app.db(db =>
          Effect.andThen(
            db.insert(changeRequests).values({
              id: changeRequestId,
              workspaceId,
              teamId,
              repoBindingId,
              provider: 'gitlab',
              host: 'gitlab.example.com',
              owner: 'acme',
              repositoryName: repoBindingId,
              providerRepositoryId: repoBindingId,
              url: `https://gitlab.example.com/acme/${repoBindingId}/-/merge_requests/${changeRequestId}`,
              externalId: changeRequestId,
              title: 'Work',
              sourceBranch: 'work',
              targetBranch: 'main',
              status: 'merged',
              mergeRevision,
              lastObservedAt,
              createdByActorType: 'agent',
              createdByActorId: 'run:build'
            }),
            db.insert(changeRequestTasks).values({
              changeRequestId,
              taskId,
              workspaceId,
              linkedByActorType: 'agent',
              linkedByActorId: 'run:build'
            })
          )
        )

        return mergeRevision
      })

    /** Records the tag's Release and reads what it holds from the forge. */
    const publish = (tag: string, commits: readonly string[]) =>
      app.inApp(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const revision = createId()
          const publishedAt = yield* currentDate

          contents.set(revision, commits)

          const releaseId = yield* db.transaction(tx =>
            Effect.gen(function* () {
              const facts = {
                workspaceId,
                teamId,
                repoBindingId,
                tag,
                revision,
                previousTag: null,
                notes: '',
                publishedAt
              }

              const release = yield* recordReleaseIn(tx, facts)

              if (release === undefined) return yield* Effect.die(`${tag} was not recorded`)

              // Keeps the API's own pass, which would ask the real forge, from reading it first.
              yield* tx
                .update(releases)
                .set({ readAskedAt: sql`'infinity'` })
                .where(eq(releases.id, release.id))

              return release.id
            })
          )

          yield* readPendingRelease(releaseId)
        }).pipe(
          Effect.provideService(ReleaseHistories, {
            of: () =>
              Effect.succeed({
                tags: () => Effect.succeed([]),
                resolve: () => Effect.succeed(null),
                reaches: () => Effect.succeed(false),
                commits: (_, head) => Effect.succeed({ commits: contents.get(head) ?? [], complete: true })
              })
          })
        )
      )

    return { merged, publish }
  })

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

  it.live(
    'show open bugs and released Tasks after each change they count, from an empty Vision on',
    () =>
      Effect.gen(function* () {
        const owner = yield* app.person(`owner-${createId()}`)
        const member = yield* app.person(`member-${createId()}`)
        const workspaceId = yield* app.workspace({ owner, admin: undefined, member })
        const actor: Actor = { type: 'human', id: owner.id }

        const send = <S extends Schema.Top & { readonly DecodingServices: never }>(
          schema: S,
          method: string,
          path: string,
          { as = owner, body }: { readonly as?: typeof owner; readonly body?: JsonValue } = {}
        ) =>
          Effect.gen(function* () {
            const response = yield* app.call(method, path, {
              cookie: as.cookie,
              ...(body === undefined ? undefined : { body })
            })

            expect(response.status).toBe(200)

            return yield* jsonOf(schema, response)
          })

        const team = yield* app.inApp(
          Effect.flatMap(TeamCommands, teams =>
            teams.createFirstTeam({ workspaceId, name: 'Builders', member: UserId.make(owner.id), actor })
          )
        )

        const visions = `/v1/workspaces/${workspaceId}/visions`
        const vision = yield* send(Identified, 'POST', visions, { body: { name: 'Quality' } })
        const measures = `${visions}/${vision.id}/measures`

        const bugs = yield* send(Identified, 'POST', measures, {
          body: { name: 'Open bugs', target: 0, source: 'open_bugs' }
        })

        yield* send(Identified, 'POST', measures, {
          body: { name: 'Released Tasks', target: 5, source: 'released_tasks' }
        })

        const shown = Effect.map(send(MeasureList, 'GET', measures), ({ items }) =>
          items.map(({ latest, noValue }) => latest?.value ?? noValue)
        )

        yield* send(Identified, 'PATCH', `${visions}/${vision.id}`, { body: { status: 'active' } })
        expect(yield* shown).toEqual(['no_change', 'no_change'])

        const proposal = yield* send(Identified, 'POST', `/v1/visions/${vision.id}/mission-proposals`, {
          as: member,
          body: {
            name: 'Faster triage',
            promise: 'Every new bug is triaged within a day.',
            scope: { in: ['Triage rules'], out: ['Support tooling'] },
            rationale: 'Open bugs falls when triage is quick.',
            measureIds: [bugs.id],
            rank: 1,
            teamId: team.id
          }
        })

        const { revisions } = yield* send(Revised, 'GET', `/v1/proposals/${proposal.id}`)
        const revision = { body: { revisionId: revisions[0].id } }

        yield* send(Identified, 'POST', `/v1/proposals/${proposal.id}/approve`, revision)

        const { missionId } = yield* send(Accepted, 'POST', `/v1/proposals/${proposal.id}/apply`, revision)

        expect(yield* shown).toEqual([0, 0])

        const task = (outcome: 'bug' | 'feature') =>
          app.inApp(
            Effect.flatMap(TaskCommands, tasks =>
              tasks.create({
                workspaceId,
                teamId: team.id,
                title: 'Work',
                origin: { kind: 'manual' },
                projectId: MissionId.make(missionId),
                outcome,
                actor
              })
            )
          )

        const bug = yield* task('bug')

        expect(yield* shown).toEqual([1, 0])

        const done = team.states.find(state => state.category === 'completed')

        if (done === undefined) return yield* Effect.die('The Team has no completed state')

        yield* app.inApp(
          Effect.flatMap(TaskCommands, tasks =>
            tasks.changeState({ workspaceId, taskId: bug.id, stateId: done.id, actor })
          )
        )
        expect(yield* shown).toEqual([0, 0])

        const feature = yield* task('feature')
        const { merged, publish } = yield* repository(workspaceId, team.id)
        const first = yield* merged(feature.id)
        const second = yield* merged(feature.id)

        yield* publish('v1.0.0', [first])
        expect(yield* shown).toEqual([0, 0])

        yield* publish('v1.1.0-rc.1', [second])
        expect(yield* shown).toEqual([0, 0])

        yield* publish('v1.1.0', [second])
        expect(yield* shown).toEqual([0, 1])
      }),
    60_000
  )
})
