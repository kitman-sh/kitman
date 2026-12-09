import { PgClient } from '@effect/sql-pg'
import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId, renderNotification } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { events, notifications, releases as releasesTable, runs } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { MissionCommands, TaskCommands, TaskProgress, TeamCommands, VisionCommands } from '@kitman/tasks/application'
import {
  GateInMilestone,
  GateNotReady,
  GateStartNotAllowed,
  UserId,
  type Actor,
  type MissionId,
  type StateCategory,
  type Task,
  type Team
} from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { MissionEventsLive, missionGateReadyEvent } from './mission-events'
import { ProgramEventsLive } from './program-events'
import { ProgramRunStoreLive } from './program-run.store'
import { readPendingRelease, recordReleaseIn, ReleaseHistories, type ReleaseHistory } from './release-records'
import { RunLauncherLive } from './run-launcher'
import { RunOperations, RunOperationsLive } from './run-operations'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `mission-gate-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const noticed = NotificationsPgLive.pipe(Layer.provide(client))

const ports = Layer.mergeAll(TaskEventAdmissionLive, RunLauncherLive, MissionEventsLive).pipe(
  Layer.provide(Layer.merge(database, noticed))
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
  Layer.provideMerge(
    RunOperationsLive,
    Layer.provideMerge(
      ProgramRunStoreLive,
      Layer.mergeAll(
        database,
        noticed,
        TasksLive.pipe(Layer.provide(ports)),
        ProgramEventsLive.pipe(Layer.provide(Layer.merge(database, noticed))),
        Layer.succeed(ReleaseHistories)({ of: () => Effect.succeed(history) })
      )
    )
  ).pipe(Layer.provideMerge(client))
)

afterAll(() => runtime.dispose())

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

/** A refused effect's refusal, without failing the test. */
const refusal = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(
  effect: Effect.Effect<A, E, R>
) =>
  Effect.map(
    Effect.promise(() => runtime.runPromiseExit(Effect.flip(effect))),
    exit => (Exit.isSuccess(exit) ? exit.value : undefined)
  )

const stateNamed = (team: Team, name: string) => {
  const state = team.states.find(candidate => candidate.name === name)

  if (state === undefined) throw new Error(`${team.key} has no ${name}`)

  return state.id
}

const stateIn = (team: Team, category: StateCategory) => {
  const state = team.states.find(candidate => candidate.category === category)

  if (state === undefined) throw new Error(`${team.key} has no ${category} state`)

  return state.id
}

let changes = 0

/** A Workspace with Ada, who leads its Mission, Bob, a member, and Cleo, an admin; a Team, a repository and Build. */
const workspace = (name: string) =>
  run(
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const workspaceId = `${id}-${name}`
      const ada = UserId.make(`${workspaceId}-ada`)
      const bob = UserId.make(`${workspaceId}-bob`)
      const cleo = UserId.make(`${workspaceId}-cleo`)
      const as = (person: UserId): Actor => ({ type: 'human', id: person })

      yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`

      for (const [person, role] of [
        [ada, 'member'],
        [bob, 'member'],
        [cleo, 'admin']
      ] as const) {
        yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
          VALUES (${person}, ${person}, ${`${person}@example.com`}, true, now(), now())`
        yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
          VALUES (${`${person}-member`}, ${workspaceId}, ${person}, ${role}, now())`
      }

      const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor: as(ada) })
      const repoBindingId = `${workspaceId}-repo`

      yield* sql`INSERT INTO repo_bindings (id, workspace_id, team_id, provider, host, owner, name, default_target_branch)
        VALUES (${repoBindingId}, ${workspaceId}, ${team.id}, 'gitlab', 'gitlab.com', 'acme', ${workspaceId}, 'main')`

      yield* deployedLoop({
        workspaceId,
        digest: digestSha256(`${workspaceId}:build`, 'hex'),
        loopSlug: 'build',
        manifest: {
          id: 'build',
          capabilities: [],
          checkout: 'none',
          input: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] }
        },
        bundle: 'build'
      })

      const mission = yield* (yield* MissionCommands).create({ workspaceId, name: 'Launch', actor: as(ada) })

      return { workspaceId, ada, bob, cleo, as, team, repoBindingId, missionId: mission.id }
    })
  )

type Place = Effect.Success<ReturnType<typeof workspace>>

const create = (place: Place, title: string, category: StateCategory, missionId?: MissionId) =>
  run(
    Effect.gen(function* () {
      const commands = yield* TaskCommands
      const actor = place.as(place.ada)

      const task = yield* commands.create({
        workspaceId: place.workspaceId,
        teamId: place.team.id,
        title,
        stateId: stateIn(place.team, category),
        origin: { kind: 'manual' },
        actor
      })

      return missionId === undefined
        ? task
        : yield* commands.plan({ workspaceId: place.workspaceId, taskId: task.id, actor, projectId: missionId })
    })
  )

const move = (place: Place, task: Task, state: string, actor: Actor = place.as(place.ada)) =>
  Effect.flatMap(TaskCommands, commands =>
    commands.changeState({
      workspaceId: place.workspaceId,
      taskId: task.id,
      stateId: stateNamed(place.team, state),
      actor
    })
  )

const setGate = (place: Place, gate: Task) =>
  Effect.flatMap(MissionCommands, commands =>
    commands.update({
      workspaceId: place.workspaceId,
      projectId: place.missionId,
      actor: place.as(place.ada),
      gateTaskId: gate.id
    })
  )

/** A merged ChangeRequest of the Task at `revision`. */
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
    })
  )

/** Publishes `tag` holding `commits` and lets Kitman read it from the forge. */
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

const gateReadies = (place: Place) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      db
        .select({ data: events.payloadJson })
        .from(events)
        .where(and(eq(events.workspaceId, place.workspaceId), eq(events.eventType, missionGateReadyEvent)))
    )
  )

const inboxOf = (place: Place, person: UserId) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      db
        .select({ kind: notifications.kind, subjectId: notifications.subjectId, payload: notifications.payloadJson })
        .from(notifications)
        .where(and(eq(notifications.workspaceId, place.workspaceId), eq(notifications.recipientUserId, person)))
    ).pipe(
      Effect.map(rows =>
        rows.map(row => ({
          kind: row.kind,
          subjectId: row.subjectId,
          title: renderNotification({
            kind: row.kind,
            subject: { kind: 'mission', id: row.subjectId },
            payload: row.payload
          }).title
        }))
      )
    )
  )

/** A gate in Backlog and a completed Task of the Mission that merged one change, not yet released. */
const shipping = (name: string) =>
  Effect.gen(function* () {
    const place = yield* workspace(name)
    const gate = yield* create(place, 'Prove it', 'backlog', place.missionId)
    const work = yield* create(place, 'Build it', 'started', place.missionId)
    const revision = `${place.workspaceId}-w1`

    yield* merged(place, work, revision)
    yield* run(move(place, work, 'Done'))
    yield* run(setGate(place, gate))

    return { place, gate, work, revision }
  })

contract('a gate Task becomes ready once every other Task of its Mission is released, on Postgres', () => {
  it.effect(
    'refuses moving the gate to pickup while a Task is only in a prerelease, and allows it after a full Release',
    () =>
      Effect.gen(function* () {
        const { place, gate, revision } = yield* shipping('Prerelease')

        yield* released(place, 'v1.0.0-rc.1', [revision])

        const refused = yield* refusal(move(place, gate, 'Ready for agents'))

        expect(refused).toBeInstanceOf(GateNotReady)
        expect(refused).toMatchObject({ notReleased: 1 })
        expect(refused?.message).toContain('1 Task is not yet released')
        expect(yield* gateReadies(place)).toEqual([])

        yield* released(place, 'v1.0.0', [revision])

        expect(yield* run(move(place, gate, 'Ready for agents'))).toMatchObject({ id: gate.id })
      })
  )

  it.effect('records mission.gate_ready once and tells the lead as the last other Task is released', () =>
    Effect.gen(function* () {
      const { place, gate, work, revision } = yield* shipping('Ready')

      yield* released(place, 'v1.0.0', [revision])

      expect(yield* gateReadies(place)).toEqual([{ data: { missionId: place.missionId, gateTaskId: gate.id } }])
      expect(yield* inboxOf(place, place.ada)).toContainEqual({
        kind: 'gate_ready',
        subjectId: place.missionId,
        title: 'Gate ready: Launch'
      })

      // Unrelated changes, in and out of the Mission, leave it ready and record nothing more.
      yield* run(
        Effect.flatMap(TaskCommands, commands =>
          commands.setPriority({
            workspaceId: place.workspaceId,
            taskId: work.id,
            priority: 'high',
            actor: place.as(place.ada)
          })
        )
      )
      yield* create(place, 'Elsewhere', 'completed')
      yield* released(place, 'v1.0.1', [revision])

      expect(yield* gateReadies(place)).toHaveLength(1)
      expect((yield* inboxOf(place, place.ada)).filter(item => item.kind === 'gate_ready')).toHaveLength(1)
    })
  )

  it.effect(
    'lets only the lead, the Vision’s owner, an admin or an agent of their Run move a ready gate to pickup',
    () =>
      Effect.gen(function* () {
        const { place, gate, revision } = yield* shipping('Allowed')

        yield* released(place, 'v1.0.0', [revision])

        const byBob = yield* refusal(move(place, gate, 'Ready for agents', place.as(place.bob)))

        expect(byBob).toBeInstanceOf(GateStartNotAllowed)

        const backToBacklog = () => run(move(place, gate, 'Backlog'))

        expect(yield* run(move(place, gate, 'Ready for agents', place.as(place.cleo)))).toMatchObject({ id: gate.id })
        yield* backToBacklog()

        const vision = yield* run(
          Effect.flatMap(VisionCommands, commands =>
            commands.create({
              workspaceId: place.workspaceId,
              actor: place.as(place.ada),
              name: 'North',
              ownerId: place.bob
            })
          )
        )

        yield* run(
          Effect.flatMap(VisionCommands, commands =>
            commands.linkProject({
              workspaceId: place.workspaceId,
              visionId: vision.id,
              projectId: place.missionId,
              actor: place.as(place.ada)
            })
          )
        )

        expect(yield* run(move(place, gate, 'Ready for agents', place.as(place.bob)))).toMatchObject({ id: gate.id })
        yield* backToBacklog()

        // A Run Ada owns, on a Task outside the Mission.
        const helper = yield* create(place, 'Helper', 'backlog')

        const { run: owned } = yield* run(
          Effect.flatMap(RunOperations, operations =>
            operations.start({
              workspaceId: place.workspaceId,
              task: helper.id,
              loop: 'build',
              actor: { actorType: 'human', actorId: place.ada },
              requestedByUserId: place.ada,
              authorize: () => Effect.void
            })
          )
        )

        const agent: Actor = { type: 'agent', id: `run:${owned.id}` }

        expect(yield* run(move(place, gate, 'Ready for agents', agent))).toMatchObject({ id: gate.id })
      })
  )

  it.effect('refuses runs.start of a Build on a gate that is not ready, and admits it once ready', () =>
    Effect.gen(function* () {
      const place = yield* workspace('Started')
      const gate = yield* create(place, 'Prove it', 'backlog', place.missionId)
      const work = yield* create(place, 'Build it', 'started', place.missionId)

      yield* run(setGate(place, gate))

      const start = Effect.flatMap(RunOperations, operations =>
        operations.start({
          workspaceId: place.workspaceId,
          task: gate.id,
          loop: 'build',
          actor: { actorType: 'human', actorId: place.ada },
          requestedByUserId: place.ada,
          authorize: () => Effect.void
        })
      )

      expect(yield* refusal(start)).toMatchObject({ code: 'GateNotReady' })
      expect(
        yield* run(
          Effect.flatMap(KitmanDb, db => db.select({ id: runs.id }).from(runs).where(eq(runs.taskId, gate.id)))
        )
      ).toEqual([])

      yield* run(move(place, work, 'Canceled'))

      const { run: started } = yield* run(start)

      expect(started.id).toBeDefined()
    })
  )

  it.effect('refuses a gate Task into a Milestone, and a Task in a Milestone as the gate, with GateInMilestone', () =>
    Effect.gen(function* () {
      const place = yield* workspace('Milestone')
      const gate = yield* create(place, 'Prove it', 'backlog', place.missionId)
      const planned = yield* create(place, 'Planned', 'backlog', place.missionId)

      const mission = yield* run(
        Effect.flatMap(MissionCommands, commands =>
          commands.addMilestone({
            workspaceId: place.workspaceId,
            projectId: place.missionId,
            actor: place.as(place.ada),
            name: 'First'
          })
        )
      )

      const milestoneId = mission.milestones[0]?.id

      if (milestoneId === undefined) return yield* Effect.die('no Milestone')

      yield* run(setGate(place, gate))

      const plan = (task: Task) =>
        Effect.flatMap(TaskCommands, commands =>
          commands.plan({
            workspaceId: place.workspaceId,
            taskId: task.id,
            actor: place.as(place.ada),
            projectId: place.missionId,
            milestoneId
          })
        )

      const intoMilestone = yield* refusal(plan(gate))

      expect(intoMilestone).toBeInstanceOf(GateInMilestone)
      expect(intoMilestone).toMatchObject({ taskId: gate.id })

      yield* run(plan(planned))

      const adopted = yield* refusal(setGate(place, planned))

      expect(adopted).toBeInstanceOf(GateInMilestone)
      expect(adopted).toMatchObject({ taskId: planned.id })
    })
  )

  it.effect('lets Kitman progress a started gate whoever owns its Run, even once it is not ready again', () =>
    Effect.gen(function* () {
      const { place, gate, revision } = yield* shipping('Progress')

      yield* released(place, 'v1.0.0', [revision])

      const { run: bobs } = yield* run(
        Effect.flatMap(RunOperations, operations =>
          operations.start({
            workspaceId: place.workspaceId,
            task: gate.id,
            loop: 'build',
            actor: { actorType: 'human', actorId: place.bob },
            requestedByUserId: place.bob,
            authorize: () => Effect.void
          })
        )
      )

      const progress = (
        milestone: 'started' | 'change_request_opened',
        source: { kind: 'run' | 'change_request'; id: string }
      ) =>
        run(
          Effect.flatMap(TaskProgress, progressed => progressed.applyMilestone({ taskId: gate.id, milestone, source }))
        )

      yield* progress('started', { kind: 'run', id: bobs.id })
      yield* create(place, 'Late', 'backlog', place.missionId)
      yield* progress('change_request_opened', { kind: 'change_request', id: `${place.workspaceId}-cr-late` })

      const moved = yield* run(move(place, gate, 'In Progress', place.as(place.bob)))

      expect(moved.stateCategory).toBe('started')
    })
  )
})
