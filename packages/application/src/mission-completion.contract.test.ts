import { afterAll, describe, expect, it } from '@effect/vitest'
import { PgClient } from '@effect/sql-pg'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  changeRequests as changeRequestsTable,
  changeRequestTasks as changeRequestTasksTable,
  events,
  releases as releasesTable
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { MissionCommands, MissionCompletion, TaskCommands, TeamCommands } from '@kitman/tasks/application'
import {
  MissionNotActive,
  MissionNotDone,
  UserId,
  type Actor,
  type MissionId,
  type MissionStatus,
  type StateCategory,
  type Task,
  type Team
} from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, sql } from 'drizzle-orm'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schedule from 'effect/Schedule'
import { linkBySignal, unlink } from './change-request-tasks'
import { KitmanDb, KitmanDbLive } from './db'
import { eventSeenIn } from './event-audience'
import { occurrenceFromRow } from './event.service'
import { missionCompletedEvent, MissionEventsLive, settleChangeRequestsIn } from './mission-events'
import { readPendingRelease, recordReleaseIn, ReleaseHistories, type ReleaseHistory } from './release-records'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `mission-completion-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const ports = Layer.merge(TaskEventAdmissionLive, MissionEventsLive).pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

/** What each tag's Release holds, by the revision it is at. */
const contents = new Map<string, readonly string[]>()

const history: ReleaseHistory = {
  tags: () => Effect.succeed([]),
  resolve: () => Effect.succeed(null),
  reaches: () => Effect.succeed(false),
  commits: (_, head) => Effect.succeed({ commits: contents.get(head) ?? [], complete: true })
}

const runtime = ManagedRuntime.make(
  Layer.mergeAll(
    database,
    NotificationsPgLive,
    TasksLive.pipe(Layer.provide(ports)),
    Layer.succeed(ReleaseHistories)({ of: () => Effect.succeed(history) })
  ).pipe(Layer.provideMerge(client))
)

afterAll(() => runtime.dispose())

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

const stateIn = (team: Team, category: StateCategory) => {
  const state = team.states.find(candidate => candidate.category === category)

  if (state === undefined) throw new Error(`${team.key} has no ${category} state`)

  return state.id
}

const stateNamed = (team: Team, category: StateCategory) =>
  team.states.find(candidate => candidate.category === category)?.name ?? category

/** A Workspace with Ada, a Team, a repository and a Mission led by Ada, with a gate Task and the Tasks it holds. */
const workspace = (name: string) =>
  run(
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

      const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor })
      const repoBindingId = `${workspaceId}-repo`

      yield* sql`INSERT INTO repo_bindings (id, workspace_id, team_id, provider, host, owner, name, default_target_branch)
        VALUES (${repoBindingId}, ${workspaceId}, ${team.id}, 'gitlab', 'gitlab.com', 'acme', ${workspaceId}, 'main')`

      return { workspaceId, ada, actor, team, repoBindingId }
    })
  )

type Place = Effect.Success<ReturnType<typeof workspace>>

const tasksOf = (place: Place) => ({
  create: (title: string, category: StateCategory, missionId?: MissionId) =>
    run(
      Effect.gen(function* () {
        const commands = yield* TaskCommands

        const task = yield* commands.create({
          workspaceId: place.workspaceId,
          teamId: place.team.id,
          title,
          stateId: stateIn(place.team, category),
          origin: { kind: 'manual' },
          actor: place.actor
        })

        return missionId === undefined
          ? task
          : yield* commands.plan({
              workspaceId: place.workspaceId,
              taskId: task.id,
              actor: place.actor,
              projectId: missionId
            })
      })
    ),
  complete: (task: Task) =>
    run(
      Effect.flatMap(TaskCommands, commands =>
        commands.changeState({
          workspaceId: place.workspaceId,
          taskId: task.id,
          actor: place.actor,
          stateId: stateIn(place.team, 'completed')
        })
      )
    )
})

let changes = 0

/** A merged ChangeRequest of the Task at `revision`, merged before any Release here. */
const merged = (place: Place, task: Task, revision: string) =>
  run(
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const changeRequestId = `${place.workspaceId}-cr-${++changes}`

      yield* sql`INSERT INTO change_requests (id, workspace_id, team_id, repo_binding_id, provider, host, owner, repository_name,
          provider_repository_id, url, external_id, title, source_branch, target_branch, status, merge_revision, merged_after,
          last_observed_at, created_by_actor_type, created_by_actor_id)
        VALUES (${changeRequestId}, ${place.workspaceId}, ${place.team.id}, ${place.repoBindingId}, 'gitlab', 'gitlab.com', 'acme',
          'platform', ${place.repoBindingId}, ${`https://gitlab.com/acme/-/merge_requests/${changes}`}, ${String(changes)},
          ${task.title}, ${`feature/${changes}`}, 'main', 'merged', ${revision}, now() - interval '1 hour', now(), 'agent', 'run:build')`
      yield* sql`INSERT INTO change_request_tasks (change_request_id, task_id, workspace_id, linked_by_actor_type, linked_by_actor_id)
        VALUES (${changeRequestId}, ${task.id}, ${place.workspaceId}, 'agent', 'run:build')`

      return changeRequestId
    })
  )

/** Publishes `tag` holding `commits` and lets Kitman read it from the forge, as it resolves a Release's contents. */
const released = (place: Place, tag: string, commits: readonly string[]) =>
  run(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const revision = `${place.workspaceId}-${tag}`

      contents.set(revision, commits)

      const release = yield* db.transaction(tx =>
        Effect.gen(function* () {
          const recorded = yield* recordReleaseIn(tx, {
            workspaceId: place.workspaceId,
            teamId: place.team.id,
            repoBindingId: place.repoBindingId,
            tag,
            revision,
            branch: 'main',
            previousTag: null,
            notes: '',
            publishedAt: toDate(wallClockMillis())
          })

          // Committed already out of other tests' sweeps, which read with forges of their own.
          if (recorded !== undefined)
            yield* tx
              .update(releasesTable)
              .set({ readAskedAt: sql`'infinity'` })
              .where(eq(releasesTable.id, recorded.id))

          return recorded
        })
      )

      if (release === undefined) return yield* Effect.die(`${tag} was not recorded`)

      yield* readPendingRelease(release.id)
    })
  )

const missions = (place: Place) => ({
  create: (name: string) =>
    run(
      Effect.flatMap(MissionCommands, commands =>
        commands.create({ workspaceId: place.workspaceId, name, promise: `${name} holds`, actor: place.actor })
      )
    ),
  update: (missionId: MissionId, edit: { readonly status?: MissionStatus; readonly gateTaskId?: Task['id'] }) =>
    run(
      Effect.flatMap(MissionCommands, commands =>
        commands.update({ workspaceId: place.workspaceId, projectId: missionId, actor: place.actor, ...edit })
      )
    ),
  attempt: (missionId: MissionId, edit: { readonly status?: MissionStatus; readonly gateTaskId?: null }) =>
    run(
      Effect.flatMap(MissionCommands, commands =>
        Effect.flip(
          commands.update({ workspaceId: place.workspaceId, projectId: missionId, actor: place.actor, ...edit })
        )
      )
    ),
  status: (missionId: MissionId) =>
    run(
      Effect.flatMap(MissionCommands, () =>
        Effect.flatMap(PgClient.PgClient, sql =>
          Effect.map(
            sql<{ status: string }>`SELECT status FROM missions WHERE id = ${missionId}`,
            rows => rows[0]?.status
          )
        )
      )
    ),
  completions: (missionId: MissionId) =>
    run(
      Effect.flatMap(KitmanDb, db =>
        db
          .select({ data: events.payloadJson })
          .from(events)
          .where(
            and(
              eq(events.workspaceId, place.workspaceId),
              eq(events.eventType, missionCompletedEvent),
              eq(events.dedupeScope, `mission_completed:${missionId}`)
            )
          )
      )
    )
})

/** An active Mission with a completed gate and a completed Task that merged `revisions`, not yet released. */
const shipping = (name: string, revisions: readonly string[]) =>
  Effect.gen(function* () {
    const place = yield* workspace(name)
    const mission = yield* missions(place).create('Launch')
    const tasks = tasksOf(place)
    const gate = yield* tasks.create('Prove it', 'started', mission.id)
    const work = yield* tasks.create('Build it', 'started', mission.id)

    for (const revision of revisions) yield* merged(place, work, `${place.workspaceId}-${revision}`)

    yield* tasks.complete(work)
    yield* tasks.complete(gate)
    yield* missions(place).update(mission.id, { gateTaskId: gate.id, status: 'active' })

    return { place, mission, gate, work, rev: (revision: string) => `${place.workspaceId}-${revision}` }
  })

contract('a Mission completes once its gate is done and its Tasks are closed by delivery status, on Postgres', () => {
  it.effect('completes, with one mission.completed, as its last Task’s change is resolved into a full Release', () =>
    Effect.gen(function* () {
      const { place, mission, rev } = yield* shipping('Ships', ['a1'])
      const of = missions(place)

      expect(yield* of.status(mission.id)).toBe('active')
      expect(yield* of.completions(mission.id)).toEqual([])

      yield* released(place, 'v1.0.0', [rev('a1')])

      expect(yield* of.status(mission.id)).toBe('completed')
      expect(yield* of.completions(mission.id)).toEqual([{ data: { missionId: mission.id, by: 'auto' } }])
    })
  )

  it.effect('stays active while a Task’s change is only in a prerelease', () =>
    Effect.gen(function* () {
      const { place, mission, rev } = yield* shipping('Prerelease', ['p1'])

      yield* released(place, 'v1.0.0-rc.1', [rev('p1')])

      expect(yield* missions(place).status(mission.id)).toBe('active')
      expect(yield* missions(place).completions(mission.id)).toEqual([])
    })
  )

  it.effect('stays active while a Task has one change released and another unreleased', () =>
    Effect.gen(function* () {
      const { place, mission, rev } = yield* shipping('Half', ['h1', 'h2'])

      yield* released(place, 'v1.0.0', [rev('h1')])

      expect(yield* missions(place).status(mission.id)).toBe('active')
    })
  )

  it.effect('stays active while a Task’s changes were all reverted', () =>
    Effect.gen(function* () {
      const { place, mission, work, rev } = yield* shipping('Reverted', ['r1'])
      yield* run(
        Effect.flatMap(
          PgClient.PgClient,
          sql => sql`UPDATE change_requests SET reverted_at = now() + interval '1 hour', reverted_by_revision = 'undo'
            WHERE id IN (SELECT change_request_id FROM change_request_tasks WHERE task_id = ${work.id})`
        )
      )
      yield* released(place, 'v1.0.0', [rev('r1')])

      expect(yield* missions(place).status(mission.id)).toBe('active')
    })
  )

  it.effect('completes when its gate is set to a completed Task with every other Task released', () =>
    Effect.gen(function* () {
      const place = yield* workspace('Gated late')
      const of = missions(place)
      const tasks = tasksOf(place)
      const mission = yield* of.create('Launch')
      const gate = yield* tasks.create('Prove it', 'completed', mission.id)
      const work = yield* tasks.create('Build it', 'started', mission.id)

      yield* merged(place, work, `${place.workspaceId}-g1`)
      yield* tasks.complete(work)
      yield* of.update(mission.id, { status: 'active' })
      yield* released(place, 'v1.0.0', [`${place.workspaceId}-g1`])

      expect(yield* of.status(mission.id)).toBe('active')

      expect(yield* of.update(mission.id, { gateTaskId: gate.id })).toMatchObject({ status: 'completed' })
      expect(yield* of.completions(mission.id)).toHaveLength(1)
    })
  )

  it.effect('stays paused as its last Task ships, and completes once it is resumed', () =>
    Effect.gen(function* () {
      const place = yield* workspace('Resumed')
      const of = missions(place)
      const tasks = tasksOf(place)
      const mission = yield* of.create('Launch')
      const gate = yield* tasks.create('Prove it', 'completed', mission.id)
      const work = yield* tasks.create('Build it', 'started', mission.id)
      const revision = `${place.workspaceId}-s1`

      yield* tasks.create('Nothing to merge', 'completed', mission.id)
      yield* tasks.create('Dropped', 'canceled', mission.id)
      yield* merged(place, work, revision)
      yield* tasks.complete(work)
      yield* of.update(mission.id, { gateTaskId: gate.id, status: 'paused' })
      yield* released(place, 'v1.0.0', [revision])

      expect(yield* of.status(mission.id)).toBe('paused')
      expect(yield* of.completions(mission.id)).toEqual([])

      expect(yield* of.update(mission.id, { status: 'active' })).toMatchObject({ status: 'completed' })
      expect(yield* of.completions(mission.id)).toHaveLength(1)
    })
  )

  it.effect('records one mission.completed when two re-evaluations complete it at once', () =>
    Effect.gen(function* () {
      const place = yield* workspace('Racing')
      const of = missions(place)
      const tasks = tasksOf(place)
      const mission = yield* of.create('Launch')
      const gate = yield* tasks.create('Prove it', 'started', mission.id)

      yield* of.update(mission.id, { gateTaskId: gate.id, status: 'active' })
      // Done-when holds, but nothing has re-evaluated it since.
      yield* run(
        Effect.flatMap(
          PgClient.PgClient,
          sql =>
            sql`UPDATE tasks SET state_category = 'completed', state_id = ${stateIn(place.team, 'completed')} WHERE id = ${gate.id}`
        )
      )

      const settle = run(
        Effect.flatMap(PgClient.PgClient, sql =>
          sql.withTransaction(
            Effect.flatMap(MissionCompletion, completion =>
              Effect.andThen(Effect.sleep('50 millis'), completion.settle([mission.id]))
            )
          )
        )
      )

      yield* Effect.all([settle, settle], { concurrency: 'unbounded' })

      expect(yield* of.status(mission.id)).toBe('completed')
      expect(yield* of.completions(mission.id)).toHaveLength(1)
    })
  )

  it.effect('completes when the changes that close it commit at once, each unseen by the other', () =>
    Effect.gen(function* () {
      const place = yield* workspace('Together')
      const of = missions(place)
      const tasks = tasksOf(place)
      const mission = yield* of.create('Launch')
      const gate = yield* tasks.create('Prove it', 'started', mission.id)
      const work = yield* tasks.create('Build it', 'started', mission.id)

      yield* of.update(mission.id, { gateTaskId: gate.id, status: 'active' })

      // Each holds its change uncommitted until the other has made its own.
      const completeSlowly = (task: Task) =>
        run(
          Effect.flatMap(PgClient.PgClient, sql =>
            sql.withTransaction(
              Effect.flatMap(TaskCommands, commands =>
                Effect.andThen(
                  commands.changeState({
                    workspaceId: place.workspaceId,
                    taskId: task.id,
                    actor: place.actor,
                    stateId: stateIn(place.team, 'completed')
                  }),
                  Effect.sleep('300 millis')
                )
              )
            )
          )
        )

      yield* Effect.all([completeSlowly(gate), completeSlowly(work)], { concurrency: 'unbounded' })

      expect(yield* of.status(mission.id)).toBe('completed')
      expect(yield* of.completions(mission.id)).toHaveLength(1)
    })
  )

  it.effect('completes when it is resumed while its last change is resolved into a full Release', () =>
    Effect.gen(function* () {
      const place = yield* workspace('Resolving')
      const of = missions(place)
      const tasks = tasksOf(place)
      const mission = yield* of.create('Launch')
      const gate = yield* tasks.create('Prove it', 'completed', mission.id)
      const work = yield* tasks.create('Build it', 'started', mission.id)
      const revision = `${place.workspaceId}-l1`
      const changeRequestId = yield* merged(place, work, revision)

      yield* tasks.complete(work)
      yield* of.update(mission.id, { gateTaskId: gate.id, status: 'paused' })
      // Its merge revision is not known yet, so the Release holds no change of it.
      yield* run(
        Effect.flatMap(
          PgClient.PgClient,
          sql => sql`UPDATE change_requests SET merge_revision = NULL WHERE id = ${changeRequestId}`
        )
      )
      yield* released(place, 'v1.0.0', [revision])

      const resolving = run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              yield* tx
                .update(changeRequestsTable)
                .set({ mergeRevision: revision })
                .where(eq(changeRequestsTable.id, changeRequestId))
              yield* settleChangeRequestsIn(tx, place.workspaceId, [changeRequestId])
              yield* Effect.sleep('400 millis')
            })
          )
        )
      )

      const resuming = Effect.andThen(run(Effect.sleep('100 millis')), of.update(mission.id, { status: 'active' }))

      yield* Effect.all([resolving, resuming], { concurrency: 'unbounded' })

      expect(yield* of.status(mission.id)).toBe('completed')
      expect(yield* of.completions(mission.id)).toHaveLength(1)
    })
  )

  it.effect('starts Loops from its mission.completed only while everyone who sees their Runs may see its Mission', () =>
    Effect.gen(function* () {
      const place = yield* workspace('Private')
      const of = missions(place)
      const open = yield* of.create('Open')
      const hidden = yield* of.create('Hidden')

      yield* run(
        Effect.flatMap(MissionCommands, commands =>
          commands.update({
            workspaceId: place.workspaceId,
            projectId: hidden.id,
            visibility: 'private',
            actor: place.actor
          })
        )
      )
      yield* of.update(open.id, { status: 'completed' })
      yield* of.update(hidden.id, { status: 'completed' })

      const seen = (missionId: MissionId) =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const [row] = yield* tx
                  .select()
                  .from(events)
                  .where(
                    and(
                      eq(events.workspaceId, place.workspaceId),
                      eq(events.dedupeScope, `mission_completed:${missionId}`)
                    )
                  )

                if (row === undefined) return yield* Effect.die('no mission.completed')

                return yield* eventSeenIn(tx, occurrenceFromRow(row), null)
              })
            )
          )
        )

      expect(yield* seen(open.id)).toBe(true)
      expect(yield* seen(hidden.id)).toBe(false)

      yield* run(Effect.flatMap(PgClient.PgClient, sql => sql`DELETE FROM missions WHERE id = ${open.id}`))

      expect(yield* seen(open.id)).toBe(false)
    })
  )

  it.effect('never completes a planned, paused, canceled or gate-less Mission by itself', () =>
    Effect.gen(function* () {
      const place = yield* workspace('Still')
      const of = missions(place)
      const tasks = tasksOf(place)

      for (const status of ['planned', 'paused', 'canceled', 'active'] as const) {
        const mission = yield* of.create(`Launch ${status}`)
        const gate = yield* tasks.create('Prove it', 'started', mission.id)

        yield* of.update(mission.id, { status, ...(status === 'active' ? undefined : { gateTaskId: gate.id }) })
        yield* tasks.complete(gate)

        expect(yield* of.status(mission.id)).toBe(status)
        expect(yield* of.completions(mission.id)).toEqual([])
      }
    })
  )

  it.effect(
    'refuses completing a gated Mission by hand while a Task is unreleased, and completes it once done, or a gate-less one',
    () =>
      Effect.gen(function* () {
        const place = yield* workspace('By hand')
        const of = missions(place)
        const tasks = tasksOf(place)
        const mission = yield* of.create('Launch')
        const gate = yield* tasks.create('Prove it', 'completed', mission.id)
        const work = yield* tasks.create('Build it', 'started', mission.id)

        yield* merged(place, work, `${place.workspaceId}-m1`)
        yield* tasks.complete(work)
        yield* of.update(mission.id, { gateTaskId: gate.id })

        const done = stateNamed(place.team, 'completed')
        const notDone = new MissionNotDone({ missionId: mission.id, gateState: done, notClosed: 1 })

        // Held open whatever its status: the merged change is not in a full Release yet.
        expect(yield* of.attempt(mission.id, { status: 'completed' })).toEqual(notDone)

        yield* run(
          Effect.flatMap(PgClient.PgClient, sql => sql`UPDATE missions SET status = 'active' WHERE id = ${mission.id}`)
        )

        const refused = yield* of.attempt(mission.id, { status: 'completed' })

        expect(refused).toEqual(notDone)
        expect(refused.message).toBe(`The Mission is not done: its gate Task is ${done}, and 1 Task is not yet closed`)

        // Clearing the gate in the same edit does not lift it, and the refusal names the gate it cleared.
        expect(yield* of.attempt(mission.id, { status: 'completed', gateTaskId: null })).toEqual(notDone)
        expect(yield* of.status(mission.id)).toBe('active')

        // Planned while its last Task ships, so Kitman leaves it for the person, who completes it once it is active.
        yield* run(
          Effect.flatMap(PgClient.PgClient, sql => sql`UPDATE missions SET status = 'planned' WHERE id = ${mission.id}`)
        )
        yield* released(place, 'v1.0.0', [`${place.workspaceId}-m1`])

        expect(yield* of.attempt(mission.id, { status: 'completed' })).toEqual(
          new MissionNotActive({ missionId: mission.id, status: 'planned' })
        )

        yield* run(
          Effect.flatMap(PgClient.PgClient, sql => sql`UPDATE missions SET status = 'active' WHERE id = ${mission.id}`)
        )

        expect(yield* of.update(mission.id, { status: 'completed' })).toMatchObject({ status: 'completed' })
        expect(yield* of.completions(mission.id)).toEqual([
          { data: { missionId: mission.id, by: 'person', personId: place.ada } }
        ])

        const gateless = yield* of.create('Gate-less')

        yield* tasks.create('Open', 'started', gateless.id)

        expect(yield* of.update(gateless.id, { status: 'completed' })).toMatchObject({ status: 'completed' })
        expect(yield* of.completions(gateless.id)).toHaveLength(1)

        // An agent acting for no one completes by hand as a person does, and Kitman is named as completing it.
        const byAgent = yield* of.create('By an agent')

        expect(
          yield* run(
            Effect.flatMap(MissionCommands, commands =>
              commands.update({
                workspaceId: place.workspaceId,
                projectId: byAgent.id,
                status: 'completed',
                actor: { type: 'agent', id: 'run:pm' }
              })
            )
          )
        ).toMatchObject({ status: 'completed' })
        expect(yield* of.completions(byAgent.id)).toEqual([{ data: { missionId: byAgent.id, by: 'auto' } }])
      })
  )

  it.effect(
    'takes the completion lock for a link to a merged change only at commit, after the Task rows it writes',
    () =>
      Effect.gen(function* () {
        const place = yield* workspace('Linking')
        const mission = yield* missions(place).create('Launch')
        const work = yield* tasksOf(place).create('Build it', 'completed', mission.id)
        const changeRequestId = yield* merged(place, work, `${place.workspaceId}-k1`)

        yield* run(
          Effect.flatMap(
            PgClient.PgClient,
            sql => sql`DELETE FROM change_request_tasks WHERE change_request_id = ${changeRequestId}`
          )
        )

        const lockFree = run(
          Effect.flatMap(PgClient.PgClient, sql =>
            sql.withTransaction(
              Effect.map(
                sql<{
                  free: boolean
                }>`SELECT pg_try_advisory_xact_lock(hashtextextended(${`mission_completion:${place.workspaceId}`}, 0)) AS free`,
                rows => rows[0]?.free
              )
            )
          )
        )

        const freeWhileLinking = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              Effect.andThen(
                linkBySignal(tx, {
                  changeRequestId,
                  teamId: place.team.id,
                  taskId: work.id,
                  workspaceId: place.workspaceId,
                  actor: { type: 'agent', id: 'run:build' }
                }),
                lockFree
              )
            )
          )
        )

        expect(freeWhileLinking).toBe(true)
      })
  )

  it.effect('completes a gated Mission at commit once an unlink leaves its last Task with no merged change', () =>
    Effect.gen(function* () {
      const { place, mission, work } = yield* shipping('Unlinking', ['u1'])
      const of = missions(place)

      expect(yield* of.status(mission.id)).toBe('active')

      const unlinked = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              const [link] = yield* tx
                .select({ changeRequestId: changeRequestTasksTable.changeRequestId })
                .from(changeRequestTasksTable)
                .where(eq(changeRequestTasksTable.taskId, work.id))

              if (link === undefined) return yield* Effect.die('Build it has no link')

              return yield* unlink(tx, link.changeRequestId, work.id)
            })
          )
        )
      )

      expect(unlinked).toBe(true)
      expect(yield* of.status(mission.id)).toBe('completed')
      expect(yield* of.completions(mission.id)).toEqual([{ data: { missionId: mission.id, by: 'auto' } }])
    })
  )

  it.effect('takes the completion lock as a Milestone is deleted before it writes the Mission row', () =>
    Effect.gen(function* () {
      const place = yield* workspace('Milestones')
      const mission = yield* missions(place).create('Launch')

      const withAlpha = yield* run(
        Effect.flatMap(MissionCommands, commands =>
          commands.addMilestone({
            workspaceId: place.workspaceId,
            projectId: mission.id,
            name: 'Alpha',
            actor: place.actor
          })
        )
      )

      const milestoneId = withAlpha.milestones[0]?.id

      if (milestoneId === undefined) return yield* Effect.die('Alpha was not added')

      const work = yield* tasksOf(place).create('Build it', 'started')

      yield* run(
        Effect.flatMap(TaskCommands, commands =>
          commands.plan({
            workspaceId: place.workspaceId,
            taskId: work.id,
            actor: place.actor,
            projectId: mission.id,
            milestoneId
          })
        )
      )

      const key = `mission_completion:${place.workspaceId}`
      const locked = yield* Deferred.make<void>()

      // Holds the lock until the deletion waits on it, then asks for the Mission row without waiting.
      const holding = run(
        Effect.flatMap(PgClient.PgClient, sql =>
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`
              yield* Deferred.succeed(locked, undefined)

              const waiting = sql<{ waiting: boolean }>`
                SELECT EXISTS (
                  SELECT 1 FROM pg_locks
                  WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
                    AND classid::bigint = (hashtextextended(${key}, 0) >> 32) & 4294967295
                    AND objid::bigint = hashtextextended(${key}, 0) & 4294967295
                ) AS waiting`.pipe(Effect.map(rows => rows[0]?.waiting === true))

              const deletionWaited = yield* waiting.pipe(
                Effect.repeat({ until: Boolean, schedule: Schedule.spaced('20 millis') }),
                Effect.timeoutOption('10 seconds'),
                Effect.map(Option.isSome)
              )

              const missionRowFree = Exit.isSuccess(
                yield* Effect.exit(sql`SELECT id FROM missions WHERE id = ${mission.id} FOR UPDATE NOWAIT`)
              )

              return { deletionWaited, missionRowFree }
            })
          )
        )
      )

      const deleting = Effect.andThen(
        Deferred.await(locked),
        run(
          Effect.flatMap(MissionCommands, commands =>
            commands.deleteMilestone({
              workspaceId: place.workspaceId,
              projectId: mission.id,
              milestoneId,
              actor: place.actor
            })
          )
        )
      )

      const [held, after] = yield* Effect.all([holding, deleting], { concurrency: 'unbounded' })

      expect(held).toEqual({ deletionWaited: true, missionRowFree: true })
      expect(after.milestones).toEqual([])
    })
  )
})
