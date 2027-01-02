import { PgClient } from '@effect/sql-pg'
import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  auditEvents,
  eventLoopStarts,
  events,
  members,
  notifications,
  organizations,
  repoBindings,
  runnerReplicas,
  runners,
  runs,
  tasks,
  taskRelations,
  taskTypes,
  teamMembers,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import {
  LabelCommands,
  MissionCommands,
  MissionGate,
  MissionQueries,
  TaskCommands,
  TaskQueries,
  TeamCommands,
  TriageRules
} from '@kitman/tasks/application'
import { MissionId, TaskId, TaskTypeId, TeamKey, UserId, type Actor, type Task } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, inArray, or, sql } from 'drizzle-orm'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as Schedule from 'effect/Schedule'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { ApplicationError } from './errors'
import { ProgramEvents, ProgramEventsLive } from './program-events'
import { admitIn, ProgramRunStore, ProgramRunStoreLive, type ProgramLease } from './program-run.store'
import { RunLauncherLive } from './run-launcher'
import { RunOperations, RunOperationsLive } from './run-operations'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `task-hold-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const noticed = NotificationsPgLive.pipe(Layer.provide(client))

const orchestration = Layer.merge(TaskEventAdmissionLive, RunLauncherLive).pipe(
  Layer.provide(Layer.merge(database, noticed))
)

const runtime = ManagedRuntime.make(
  Layer.provideMerge(
    RunOperationsLive,
    Layer.provideMerge(
      ProgramRunStoreLive,
      Layer.mergeAll(
        database,
        noticed,
        TasksLive.pipe(Layer.provide(orchestration)),
        ProgramEventsLive.pipe(Layer.provide(Layer.merge(database, noticed)))
      )
    )
  ).pipe(Layer.provideMerge(client))
)

/**
 * Admitting a Task's Event takes a Workspace lock until commit, which happens to serialise moves. This runtime admits
 * none, so only the dependant's row lock stands between two blockers finishing together.
 */
const eventless = ManagedRuntime.make(
  Layer.mergeAll(
    database,
    TasksLive.pipe(Layer.provide(RunLauncherLive.pipe(Layer.provide(Layer.merge(database, noticed)))))
  ).pipe(Layer.provideMerge(client))
)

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

const taskInput = {
  type: 'object',
  properties: { taskId: { type: 'string' } },
  required: ['taskId']
}

const workspace = (name: string) =>
  run(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const workspaceId = `${id}-${name}`
      const ada = UserId.make(`${workspaceId}-ada`)
      const bob = UserId.make(`${workspaceId}-bob`)
      const now = toDate(wallClockMillis())

      yield* db.insert(organizations).values({ id: workspaceId, name, slug: workspaceId, createdAt: now })

      for (const person of [ada, bob]) {
        yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.com` })
        yield* db
          .insert(members)
          .values({ id: `${person}-member`, organizationId: workspaceId, userId: person, createdAt: now })
      }

      for (const loopSlug of ['build', 'hillclimb'])
        yield* deployedLoop({
          workspaceId,
          digest: digestSha256(`${workspaceId}:${loopSlug}`, 'hex'),
          loopSlug,
          manifest: { id: loopSlug, capabilities: [], checkout: 'none', input: taskInput },
          bundle: loopSlug
        })

      const as = (person: UserId): Actor => ({ type: 'human', id: person })
      const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor: as(ada) })

      yield* db.insert(repoBindings).values({
        id: `${workspaceId}-repo`,
        workspaceId,
        teamId: team.id,
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: workspaceId,
        name: 'platform',
        defaultTargetBranch: 'master',
        createdAt: now,
        updatedAt: now
      })

      const stateNamed = (stateName: string) => {
        const found = team.states.find(state => state.name === stateName)

        if (found === undefined) throw new Error(`no ${stateName}`)

        return found.id
      }

      const newTask = (input: { readonly title: string; readonly type?: string; readonly actor?: Actor }) =>
        Effect.gen(function* () {
          const [type] = yield* db
            .select({ id: taskTypes.id })
            .from(taskTypes)
            .where(and(eq(taskTypes.workspaceId, workspaceId), eq(taskTypes.name, input.type ?? 'Bug')))

          return yield* (yield* TaskCommands).create({
            workspaceId,
            teamId: team.id,
            title: input.title,
            typeId: TaskTypeId.make(type?.id ?? ''),
            origin: { kind: 'manual' },
            actor: input.actor ?? as(bob)
          })
        }).pipe(Effect.orDie)

      const blocks = (blocker: Task, dependant: Task) =>
        Effect.flatMap(TaskCommands, commands =>
          commands.addRelation({
            workspaceId,
            taskId: blocker.id,
            kind: 'blocks',
            relatedTaskId: dependant.id,
            actor: as(ada)
          })
        ).pipe(Effect.orDie)

      const move = (task: Task, stateName: string, actor: Actor = as(ada)) =>
        Effect.flatMap(TaskCommands, commands =>
          commands.changeState({ workspaceId, taskId: task.id, stateId: stateNamed(stateName), actor })
        ).pipe(Effect.orDie)

      const runsOf = (task: Pick<Task, 'id'>) =>
        db
          .select({
            id: runs.id,
            loopId: runs.loopId,
            status: runs.status,
            parentRunId: runs.parentRunId,
            triggerJson: runs.triggerJson
          })
          .from(runs)
          .where(eq(runs.taskId, task.id))

      const asked = (task: Pick<Task, 'id'>) =>
        db
          .select({ recipient: notifications.recipientUserId, payload: notifications.payloadJson })
          .from(notifications)
          .where(
            and(
              eq(notifications.subjectKind, 'task'),
              eq(notifications.subjectId, task.id),
              eq(notifications.kind, 'start_blocked')
            )
          )

      const start = (task: Task, input: { readonly actorType?: 'human' | 'delegated_agent' | 'agent' } & Over = {}) =>
        Effect.flatMap(RunOperations, operations =>
          operations.start({
            workspaceId,
            task: task.id,
            loop: 'build',
            ...(input.overrideBlockers === undefined ? undefined : { overrideBlockers: input.overrideBlockers }),
            ...(input.fresh === undefined ? undefined : { fresh: input.fresh }),
            actor: { actorType: input.actorType ?? 'human', actorId: ada },
            requestedByUserId: ada,
            authorize: () => Effect.void
          })
        )

      /** What `loops.automaticStarts` lists for the Team, oldest first. */
      const automaticStarts = Effect.map(
        Effect.flatMap(ProgramEvents, events => events.starts({ workspaceId, teamId: team.id })),
        starts =>
          starts.toReversed().map(({ eventType, loop, runId, rejection }) => ({ eventType, loop, runId, rejection }))
      )

      return {
        workspaceId,
        ada,
        bob,
        team,
        as,
        newTask,
        blocks,
        move,
        runsOf,
        asked,
        start,
        stateNamed,
        automaticStarts
      }
    })
  )

type Over = { readonly overrideBlockers?: boolean; readonly fresh?: boolean }

/** A Run of a Loop that may create Tasks, leased to ada's personal Runner as its program would hold it. */
const programLease = (workspaceId: string, teamId: string, ada: UserId) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const store = yield* ProgramRunStore
    const now = toDate(wallClockMillis())
    const runnerId = `${workspaceId}-runner`
    const replica = `${workspaceId}-replica`
    const loop = 'plan'

    yield* db.insert(agentHosts).values({ id: `${workspaceId}-host`, createdAt: now, updatedAt: now })
    yield* db.insert(agents).values({
      id: `${workspaceId}-agent`,
      name: 'runner',
      hostId: `${workspaceId}-host`,
      mode: 'autonomous',
      publicKey: '{}',
      metadata: encodeJsonStringSync({ workspaceId, runnerId }),
      createdAt: now,
      updatedAt: now
    })
    yield* db.insert(runners).values({
      id: runnerId,
      workspaceId,
      agentIdentityId: `${workspaceId}-agent`,
      scopeKind: 'personal',
      ownerUserId: ada,
      teamAccessMode: 'all',
      name: 'Planning runner',
      status: 'active',
      capabilitiesJson: {
        harnesses: [],
        configWriters: [],
        sandboxBackends: [],
        deliveryTools: [],
        bun: { available: true },
        secretProviderTypes: [],
        resourceLimits: {}
      },
      lastHeartbeatAt: now,
      createdAt: now,
      updatedAt: now
    })
    yield* db.insert(runnerReplicas).values({
      id: replica,
      workspaceId,
      runnerId,
      name: replica,
      status: 'active',
      healthStatus: 'healthy',
      drainState: 'accepting',
      capacityJson: {},
      lastHeartbeatAt: now,
      createdAt: now,
      updatedAt: now
    })
    yield* deployedLoop({
      workspaceId,
      digest: digestSha256(`${workspaceId}:${loop}`, 'hex'),
      loopSlug: loop,
      manifest: { id: loop, capabilities: ['call', 'create_tasks'], checkout: 'none' },
      bundle: loop
    })

    const admitted = yield* store.admit({
      workspaceId,
      teamId,
      loop,
      input: {},
      actor: { actorType: 'human', actorId: ada },
      requestedByUserId: ada
    })

    const claimed = yield* store.claimOrchestration({
      workspaceId,
      teamIds: [teamId],
      runnerId,
      runnerReplicaId: replica,
      capacitySlot: 'slot-1',
      idempotencyKey: createId(),
      personalOwnerUserId: ada,
      leaseDurationSeconds: 60
    })

    if (claimed?.runId !== admitted.id) return yield* Effect.die(`no orchestration for ${admitted.id}`)

    const lease: ProgramLease = {
      workUnitId: claimed.id,
      leaseOwnerId: claimed.lease.leaseOwnerId,
      runnerReplicaId: claimed.lease.runnerReplicaId,
      leaseId: claimed.lease.leaseId,
      attempt: claimed.lease.attempt,
      fencingToken: claimed.lease.fencingToken,
      capacitySlot: claimed.lease.capacitySlot
    }

    return { runId: admitted.id, lease }
  }).pipe(Effect.orDie)

const waitingOn = (workspaceId: string, task: Task) =>
  Effect.map(
    Effect.flatMap(TaskQueries, queries => queries.get({ workspaceId, ref: task.id })),
    view => view.waitingOn
  ).pipe(Effect.orDie)

contract('holding blocked Tasks on Postgres', () => {
  afterAll(() => Promise.all([runtime.dispose(), eventless.dispose()]))

  it.effect('holds a Task moved to pickup with an open blocker, and shows what it waits on', () =>
    Effect.gen(function* () {
      const { workspaceId, newTask, blocks, move, runsOf, asked } = yield* workspace('Hold')
      const blocker = yield* run(newTask({ title: 'First' }))
      const held = yield* run(newTask({ title: 'Second' }))

      yield* run(blocks(blocker, held))

      expect(yield* run(waitingOn(workspaceId, held))).toBeUndefined()

      const moved = yield* run(move(held, 'Ready for agents'))

      expect(yield* run(runsOf(held))).toEqual([])
      expect(yield* run(asked(held))).toEqual([])
      expect(yield* run(waitingOn(workspaceId, moved))).toEqual({ keys: [blocker.key], hidden: 0 })
    })
  )

  it.effect('starts the Task through the existing launch for whoever moved it once its last blocker completes', () =>
    Effect.gen(function* () {
      const { ada, newTask, blocks, move, runsOf, automaticStarts } = yield* workspace('Release')
      const first = yield* run(newTask({ title: 'First' }))
      const second = yield* run(newTask({ title: 'Second' }))
      const held = yield* run(newTask({ title: 'Third' }))

      yield* run(blocks(first, held))
      yield* run(blocks(second, held))
      yield* run(move(held, 'Ready for agents'))
      yield* run(move(first, 'Done'))

      expect(yield* run(runsOf(held))).toEqual([])

      yield* run(move(second, 'Done'))

      const started = yield* run(runsOf(held))

      expect(started).toMatchObject([{ loopId: 'build', status: 'running' }])
      expect(started[0]?.triggerJson.metadata.requestedByUserId).toBe(ada)
      expect(yield* run(automaticStarts)).toEqual([
        {
          eventType: 'task.picked_up',
          loop: 'build',
          runId: undefined,
          rejection: `${held.key} is waiting on ${first.key} and ${second.key}`
        },
        { eventType: 'task.unblocked', loop: 'build', runId: started[0]?.id, rejection: undefined }
      ])
    })
  )

  it.effect(
    'releases when two blockers complete together, each transaction seeing the other as open',
    () =>
      Effect.gen(function* () {
        const { newTask, blocks, move, runsOf } = yield* workspace('Together')

        for (const round of [1, 2, 3]) {
          const first = yield* run(newTask({ title: `First ${round}` }))
          const second = yield* run(newTask({ title: `Second ${round}` }))
          const held = yield* run(newTask({ title: `Third ${round}` }))

          yield* run(blocks(first, held))
          yield* run(blocks(second, held))
          yield* run(move(held, 'Ready for agents'))

          const firstMoved = yield* Deferred.make<void>()
          const secondMoved = yield* Deferred.make<void>()

          const moveThen = (task: Task, untilCommit: (pid: number) => Effect.Effect<void>) =>
            Effect.promise(() =>
              eventless.runPromise(
                Effect.flatMap(PgClient.PgClient, sql =>
                  sql.withTransaction(
                    Effect.gen(function* () {
                      const [{ pid } = { pid: 0 }] = yield* sql<{
                        readonly pid: number
                      }>`SELECT pg_backend_pid() AS pid`

                      yield* move(task, 'Done')
                      yield* untilCommit(pid)
                    })
                  )
                ).pipe(Effect.orDie)
              )
            )

          // With the lock the second waits on it inside its move; without it, the second moves and reads the first as open.
          const secondWaitsOnLock = (holderPid: number) =>
            run(
              Effect.flatMap(
                PgClient.PgClient,
                sql =>
                  sql<{ readonly waiting: number }>`
                SELECT count(*)::int AS waiting FROM pg_stat_activity
                WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))`
              ).pipe(
                Effect.orDie,
                Effect.repeat({
                  until: rows => (rows[0]?.waiting ?? 0) > 0,
                  schedule: Schedule.spaced('10 millis'),
                  times: 500
                }),
                Effect.asVoid
              )
            )

          yield* Effect.all(
            [
              moveThen(first, pid =>
                Effect.andThen(
                  Deferred.succeed(firstMoved, undefined),
                  Effect.race(secondWaitsOnLock(pid), Deferred.await(secondMoved))
                )
              ),
              Effect.andThen(
                Deferred.await(firstMoved),
                moveThen(second, () => Effect.asVoid(Deferred.succeed(secondMoved, undefined)))
              )
            ],
            { concurrency: 'unbounded' }
          )

          expect(yield* run(runsOf(held))).toHaveLength(1)
        }
      }),
    30_000
  )

  it.effect(
    'locks what a release starts before its Event, so moving the dependant at that moment waits in one order',
    () =>
      Effect.gen(function* () {
        const { newTask, blocks, move, runsOf } = yield* workspace('Order')
        const blocker = yield* run(newTask({ title: 'First' }))
        const held = yield* run(newTask({ title: 'Second' }))

        yield* run(blocks(blocker, held))
        yield* run(move(held, 'Ready for agents'))

        const rowHeld = yield* Deferred.make<void>()

        const blockerWaits = (holderPid: number) =>
          Effect.flatMap(
            PgClient.PgClient,
            sql =>
              sql<{ readonly waiting: number }>`
            SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))`
          ).pipe(
            Effect.orDie,
            Effect.repeat({
              until: rows => (rows[0]?.waiting ?? 0) > 0,
              schedule: Schedule.spaced('10 millis'),
              times: 500
            })
          )

        // A lock timeout under Postgres' deadlock timeout, so the wrong order fails here and is not rerun as a victim.
        const moveDependant = Effect.flatMap(PgClient.PgClient, sql =>
          sql.withTransaction(
            Effect.gen(function* () {
              const [{ pid } = { pid: 0 }] = yield* sql<{ readonly pid: number }>`SELECT pg_backend_pid() AS pid`

              yield* sql`SET LOCAL lock_timeout = '500ms'`
              yield* sql`SELECT id FROM tasks WHERE id = ${held.id} FOR NO KEY UPDATE`
              yield* Deferred.succeed(rowHeld, undefined)
              yield* Effect.promise(() => runtime.runPromise(blockerWaits(pid)))
              yield* move(held, 'In Progress')
            })
          )
        ).pipe(Effect.orDie)

        yield* Effect.all([run(moveDependant), Effect.andThen(Deferred.await(rowHeld), run(move(blocker, 'Done')))], {
          concurrency: 'unbounded'
        })

        expect(yield* run(runsOf(held))).toEqual([])
      }),
    30_000
  )

  it.effect('releases nothing for a blocker in review or canceled, until its edge is removed', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, as, newTask, blocks, move, runsOf } = yield* workspace('Canceled')
      const blocker = yield* run(newTask({ title: 'First' }))
      const held = yield* run(newTask({ title: 'Second' }))

      yield* run(blocks(blocker, held))
      yield* run(move(held, 'Ready for agents'))
      yield* run(move(blocker, 'In Review'))

      expect(yield* run(runsOf(held))).toEqual([])

      yield* run(move(blocker, 'Canceled'))

      expect(yield* run(runsOf(held))).toEqual([])

      yield* run(
        Effect.gen(function* () {
          const [relation] = (yield* (yield* TaskQueries).relations({ workspaceId, taskId: held.id })).items

          yield* (yield* TaskCommands).removeRelation({
            workspaceId,
            taskId: held.id,
            relationId: relation?.id ?? (yield* Effect.die('no relation')),
            actor: as(ada)
          })
        }).pipe(Effect.orDie)
      )

      expect(yield* run(runsOf(held))).toMatchObject([{ loopId: 'build' }])
    })
  )

  it.effect('leaves a Task that left pickup, or has an unsettled Run, to what already happened', () =>
    Effect.gen(function* () {
      const { newTask, blocks, move, runsOf, start } = yield* workspace('Double')
      const blocker = yield* run(newTask({ title: 'First' }))
      const left = yield* run(newTask({ title: 'Left' }))
      const overridden = yield* run(newTask({ title: 'Overridden' }))

      yield* run(blocks(blocker, left))
      yield* run(blocks(blocker, overridden))
      yield* run(move(left, 'Ready for agents'))
      yield* run(move(left, 'Todo'))
      yield* run(move(overridden, 'Ready for agents'))
      yield* run(start(overridden, { overrideBlockers: true }))
      yield* run(move(blocker, 'Done'))

      expect(yield* run(runsOf(left))).toEqual([])
      expect(yield* run(runsOf(overridden))).toHaveLength(1)
    })
  )

  it.effect('starts nothing when the edge removed is to a blocker that already finished', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, as, newTask, blocks, move, runsOf } = yield* workspace('Stale')
      const blocker = yield* run(newTask({ title: 'First' }))
      const held = yield* run(newTask({ title: 'Second' }))

      yield* run(blocks(blocker, held))
      yield* run(move(held, 'Ready for agents'))
      yield* run(move(blocker, 'Done'))

      const [started] = yield* run(runsOf(held))

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* db
            .update(runs)
            .set({ status: 'canceled' })
            .where(eq(runs.id, started?.id ?? ''))

          const [relation] = (yield* (yield* TaskQueries).relations({ workspaceId, taskId: held.id })).items

          yield* (yield* TaskCommands).removeRelation({
            workspaceId,
            taskId: held.id,
            relationId: relation?.id ?? (yield* Effect.die('no relation')),
            actor: as(ada)
          })
        }).pipe(Effect.orDie)
      )

      expect(yield* run(runsOf(held))).toMatchObject([{ status: 'canceled' }])
    })
  )

  it.effect('tells the Workspace admins when a Task nobody would own is in a Team with no members', () =>
    Effect.gen(function* () {
      const { workspaceId, bob, team, newTask, blocks, move, runsOf, asked } = yield* workspace('Memberless')
      const agent: Actor = { type: 'agent', id: 'an-agent' }
      const blocker = yield* run(newTask({ title: 'First' }))
      const held = yield* run(newTask({ title: 'Second', actor: agent }))

      yield* run(blocks(blocker, held))
      yield* run(move(held, 'Ready for agents', agent))
      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* db.delete(teamMembers).where(eq(teamMembers.teamId, team.id))
          yield* db
            .update(members)
            .set({ role: 'admin' })
            .where(and(eq(members.organizationId, workspaceId), eq(members.userId, bob)))
        }).pipe(Effect.orDie)
      )
      yield* run(move(blocker, 'Done'))

      expect(yield* run(runsOf(held))).toEqual([])
      expect(yield* run(asked(held))).toMatchObject([{ recipient: bob, payload: { missing: ['owner'] } }])
    })
  )

  it.effect('starts a held Task an agent made for the person whose tool moved it', () =>
    Effect.gen(function* () {
      const { bob, newTask, blocks, move, runsOf, asked } = yield* workspace('ToolHeld')
      const blocker = yield* run(newTask({ title: 'First' }))
      const held = yield* run(newTask({ title: 'Second', actor: { type: 'agent', id: 'a-tool' } }))

      yield* run(blocks(blocker, held))
      yield* run(move(held, 'Ready for agents', { type: 'agent', id: 'a-tool', onBehalfOf: bob }))
      yield* run(move(blocker, 'Done'))

      expect((yield* run(runsOf(held)))[0]?.triggerJson.metadata.requestedByUserId).toBe(bob)
      expect(yield* run(asked(held))).toEqual([])
    })
  )

  it.effect('leaves a Task nobody would own held, and tells its Team', () =>
    Effect.gen(function* () {
      const { ada, newTask, blocks, move, runsOf, asked } = yield* workspace('Ownerless')
      const agent: Actor = { type: 'agent', id: 'an-agent' }
      const blocker = yield* run(newTask({ title: 'First' }))
      const held = yield* run(newTask({ title: 'Second', actor: agent }))

      yield* run(blocks(blocker, held))
      yield* run(move(held, 'Ready for agents', agent))
      yield* run(move(blocker, 'Done'))

      expect(yield* run(runsOf(held))).toEqual([])
      expect(yield* run(asked(held))).toMatchObject([{ recipient: ada, payload: { missing: ['owner'] } }])
    })
  )

  it.effect('refuses a manual start, naming the blockers, and records an override for this one start', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, newTask, blocks, runsOf, start } = yield* workspace('Override')
      const blocker = yield* run(newTask({ title: 'First' }))
      const held = yield* run(newTask({ title: 'Second' }))

      yield* run(blocks(blocker, held))

      const refused = yield* refusal(start(held))

      expect(refused).toBeInstanceOf(ApplicationError)
      expect(refused).toMatchObject({ code: 'task_blocked', message: `${held.key} is waiting on ${blocker.key}` })
      expect(yield* run(runsOf(held))).toEqual([])

      const { run: started } = yield* run(start(held, { overrideBlockers: true }))

      expect(started.trigger.metadata.blockersOverridden).toEqual({
        actorType: 'human',
        actorId: ada,
        blockers: [blocker.key]
      })

      const audit = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({
              actorType: auditEvents.actorType,
              actorId: auditEvents.actorId,
              metadata: auditEvents.metadataJson
            })
            .from(auditEvents)
            .where(and(eq(auditEvents.action, 'run.blockers_overridden'), eq(auditEvents.entityId, started.id)))
        )
      )

      expect(audit).toMatchObject([
        { actorType: 'human', actorId: ada, metadata: { taskId: held.id, blockers: [{ key: blocker.key }] } }
      ])

      // The edge stays: nothing is waived. A plain start would return the Build the override started.
      expect(yield* run(waitingOn(workspaceId, held))).toBeUndefined()
      expect(yield* refusal(start(held, { fresh: true }))).toMatchObject({ code: 'task_blocked' })
    })
  )

  it.effect('holds a Task an Input names by key, in any case, and records its override', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, newTask, blocks } = yield* workspace('Keyed')
      const blocker = yield* run(newTask({ title: 'First' }))
      const held = yield* run(newTask({ title: 'Second' }))

      yield* run(blocks(blocker, held))

      const startNaming = (taskId: string, over: Over = {}) =>
        Effect.flatMap(RunOperations, operations =>
          operations.start({
            workspaceId,
            loop: 'build',
            input: { taskId },
            ...over,
            actor: { actorType: 'human', actorId: ada },
            requestedByUserId: ada,
            authorize: () => Effect.void
          })
        )

      const waiting = { code: 'task_blocked', message: `${held.key} is waiting on ${blocker.key}` }

      expect(yield* refusal(startNaming(held.key))).toMatchObject(waiting)
      expect(yield* refusal(startNaming(` ${held.key.toLowerCase()} `))).toMatchObject(waiting)
      expect(yield* refusal(startNaming(held.id))).toMatchObject(waiting)

      const { run: started } = yield* run(startNaming(held.key, { overrideBlockers: true }))

      expect(started.trigger.metadata.blockersOverridden).toMatchObject({ blockers: [blocker.key] })

      const audit = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ metadata: auditEvents.metadataJson })
            .from(auditEvents)
            .where(and(eq(auditEvents.action, 'run.blockers_overridden'), eq(auditEvents.entityId, started.id)))
        )
      )

      expect(audit).toMatchObject([{ metadata: { taskId: held.id, blockers: [{ key: blocker.key }] } }])
    })
  )

  it.effect('checks the hold as a start would, for a caller with something to record first', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, newTask, blocks } = yield* workspace('Check')
      const blocker = yield* run(newTask({ title: 'First' }))
      const held = yield* run(newTask({ title: 'Second' }))

      yield* run(blocks(blocker, held))

      const check = (overrideBlockers?: boolean) =>
        Effect.flatMap(RunOperations, operations =>
          operations.checkHold({ workspaceId, taskId: held.id, requestedByUserId: ada, overrideBlockers })
        )

      expect(yield* refusal(check())).toMatchObject({ code: 'task_blocked' })

      yield* run(check(true))
    })
  )

  it.effect('says what a Task waits on in the view a move answers with', () =>
    Effect.gen(function* () {
      const { workspaceId, newTask, blocks, move } = yield* workspace('Moved')
      const blocker = yield* run(newTask({ title: 'First' }))
      const held = yield* run(newTask({ title: 'Second' }))

      yield* run(blocks(blocker, held))

      const moved = yield* run(move(held, 'Ready for agents'))
      const queries = yield* run(TaskQueries)
      const shown = { keys: [blocker.key], hidden: 0 }

      expect((yield* run(queries.present(moved))).waitingOn).toEqual(shown)
      expect(yield* run(queries.presentAll({ workspaceId, tasks: [moved] }))).toMatchObject([{ waitingOn: shown }])
      expect(yield* run(queries.getAll({ workspaceId, taskIds: [moved.id] }))).toMatchObject([{ waitingOn: shown }])
    })
  )

  it.effect('lets a delegated agent override, and refuses an autonomous agent even with no blocker', () =>
    Effect.gen(function* () {
      const { newTask, blocks, start } = yield* workspace('Authority')
      const blocker = yield* run(newTask({ title: 'First' }))
      const held = yield* run(newTask({ title: 'Second' }))
      const free = yield* run(newTask({ title: 'Third' }))

      yield* run(blocks(blocker, held))

      const { run: delegated } = yield* run(start(held, { actorType: 'delegated_agent', overrideBlockers: true }))

      expect(delegated.trigger.metadata.blockersOverridden).toMatchObject({ actorType: 'delegated_agent' })
      expect(yield* refusal(start(held, { actorType: 'agent', overrideBlockers: true }))).toMatchObject({
        code: 'forbidden'
      })
      expect(yield* refusal(start(free, { actorType: 'agent', overrideBlockers: true }))).toMatchObject({
        code: 'forbidden'
      })
    })
  )

  it.effect('names a blocker in a Team the requester cannot see only as a count', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, bob, as, newTask, blocks, start } = yield* workspace('Private')

      const hiddenTeam = yield* run(
        Effect.gen(function* () {
          const commands = yield* TeamCommands

          const team = yield* commands.create({
            workspaceId,
            name: 'Secret',
            key: TeamKey.make('SEC'),
            actor: as(bob),
            creator: bob
          })

          return yield* commands.setVisibility({ workspaceId, teamId: team.id, visibility: 'private', actor: as(bob) })
        }).pipe(Effect.orDie)
      )

      const hidden = yield* run(
        Effect.flatMap(TaskCommands, commands =>
          commands.create({
            workspaceId,
            teamId: hiddenTeam.id,
            title: 'Hidden',
            origin: { kind: 'manual' },
            actor: as(bob)
          })
        ).pipe(Effect.orDie)
      )

      const held = yield* run(newTask({ title: 'Second' }))

      yield* run(blocks(hidden, held))

      expect(ada).not.toBe(bob)
      expect(yield* refusal(start(held))).toMatchObject({
        message: `${held.key} is waiting on 1 Task you cannot see`
      })
    })
  )

  it.effect('records a pickup held by a private Team’s blocker only as a count, even when its owner sees it', () =>
    Effect.gen(function* () {
      const { workspaceId, bob, as, newTask, blocks, move, automaticStarts } = yield* workspace('PrivatePickup')

      const hiddenTeam = yield* run(
        Effect.gen(function* () {
          const commands = yield* TeamCommands

          const team = yield* commands.create({
            workspaceId,
            name: 'Secret',
            key: TeamKey.make('SEC'),
            actor: as(bob),
            creator: bob
          })

          return yield* commands.setVisibility({ workspaceId, teamId: team.id, visibility: 'private', actor: as(bob) })
        }).pipe(Effect.orDie)
      )

      const hidden = yield* run(
        Effect.flatMap(TaskCommands, commands =>
          commands.create({
            workspaceId,
            teamId: hiddenTeam.id,
            title: 'Hidden',
            origin: { kind: 'manual' },
            actor: as(bob)
          })
        ).pipe(Effect.orDie)
      )

      const open = yield* run(newTask({ title: 'First' }))
      const held = yield* run(newTask({ title: 'Second' }))

      yield* run(blocks(hidden, held))
      yield* run(blocks(open, held))
      yield* run(move(held, 'Ready for agents', as(bob)))

      expect(yield* run(automaticStarts)).toEqual([
        {
          eventType: 'task.picked_up',
          loop: 'build',
          runId: undefined,
          rejection: `${held.key} is waiting on ${open.key} and 1 Task you cannot see`
        }
      ])
    })
  )

  it.effect('starts only the chosen Loop for a Task created in a pickup state to hand to it', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, team, stateNamed, runsOf, automaticStarts } = yield* workspace('Handed')

      const handed = yield* run(
        Effect.flatMap(RunOperations, operations =>
          operations.createTask({
            workspaceId,
            task: { teamId: team.id, title: 'Handed', stateId: stateNamed('Ready for agents') },
            loop: 'hillclimb',
            actor: { actorType: 'human', actorId: ada },
            requestedByUserId: ada,
            authorize: () => Effect.void
          })
        )
      )

      expect(handed.refused).toBeUndefined()
      expect(yield* run(runsOf(handed.task))).toMatchObject([{ id: handed.started?.run.id, loopId: 'hillclimb' }])
      expect(yield* run(automaticStarts)).toEqual([])
    })
  )

  it.effect('starts only the asked-for Loop on a Task its words make in a Team that defaults to pickup', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, team, as, stateNamed, automaticStarts } = yield* workspace('Worded')

      yield* run(
        Effect.flatMap(TeamCommands, commands =>
          commands.setDefaultState({
            workspaceId,
            teamId: team.id,
            stateId: stateNamed('Ready for agents'),
            actor: as(ada)
          })
        ).pipe(Effect.orDie)
      )

      const started = yield* run(
        Effect.flatMap(RunOperations, operations =>
          operations.start({
            workspaceId,
            loop: 'hillclimb',
            words: 'Tidy the docs',
            actor: { actorType: 'human', actorId: ada },
            requestedByUserId: ada,
            authorize: () => Effect.void
          })
        )
      )

      const db = yield* run(KitmanDb)

      const taskRuns = yield* run(
        db
          .select({ loopId: runs.loopId })
          .from(runs)
          .where(eq(runs.taskId, started.run.taskId ?? ''))
      )

      expect(taskRuns).toEqual([{ loopId: 'hillclimb' }])
      expect(yield* run(automaticStarts)).toEqual([])
    })
  )

  it.effect('starts only the chosen Loop when a Triage rule accepts the Task it creates into pickup', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, bob, team, as, stateNamed, runsOf, automaticStarts } = yield* workspace('Accepted')
      const ready = stateNamed('Ready for agents')

      yield* run(
        Effect.flatMap(TeamCommands, commands =>
          commands.setTriageEnabled({ workspaceId, teamId: team.id, enabled: true, actor: as(ada) })
        ).pipe(Effect.orDie)
      )
      yield* run(
        Effect.flatMap(TriageRules, rules =>
          rules.create({
            actor: { type: 'system', id: 'contract-test' },
            workspaceId,
            teamId: team.id,
            rule: {
              name: 'Accept outsiders',
              enabled: true,
              match: 'all',
              conditions: [{ field: 'creatorIsMember', negate: true }],
              actions: [{ kind: 'accept', stateId: ready }]
            }
          })
        ).pipe(Effect.orDie)
      )

      const handed = yield* run(
        Effect.flatMap(RunOperations, operations =>
          operations.createTask({
            workspaceId,
            task: { teamId: team.id, title: 'From outside' },
            loop: 'hillclimb',
            actor: { actorType: 'human', actorId: bob },
            requestedByUserId: bob,
            authorize: () => Effect.void
          })
        )
      )

      const accepted = yield* run(
        Effect.flatMap(TaskQueries, queries => queries.get({ workspaceId, ref: handed.task.id })).pipe(Effect.orDie)
      )

      expect(accepted.state).toMatchObject({ id: ready })
      expect(handed.refused).toBeUndefined()
      expect(yield* run(runsOf(handed.task))).toMatchObject([{ id: handed.started?.run.id, loopId: 'hillclimb' }])
      expect(yield* run(automaticStarts)).toEqual([])
    })
  )

  it.effect('never holds a Child Run: Plan builds tickets ahead of their blockers’ Tasks', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, newTask, blocks, move, runsOf, start } = yield* workspace('Child')
      const blocker = yield* run(newTask({ title: 'First' }))
      const ticket = yield* run(newTask({ title: 'Second' }))
      const plan = yield* run(newTask({ title: 'Plan' }))

      yield* run(blocks(blocker, ticket))

      const { run: parent } = yield* run(start(plan))

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx =>
            admitIn(tx, {
              workspaceId,
              loop: 'build',
              input: { taskId: ticket.id },
              taskId: ticket.id,
              actor: { actorType: 'human', actorId: ada },
              requestedByUserId: ada,
              parent: { runId: parent.id, deferredName: 'call/ticket', granted: [] }
            })
          )
        )
      )

      expect(yield* run(runsOf(ticket))).toMatchObject([{ parentRunId: parent.id }])

      // Its unsettled Child Run also keeps a release from starting a second agent on the ticket.
      yield* run(move(ticket, 'Ready for agents'))
      yield* run(move(blocker, 'Done'))

      expect(yield* run(runsOf(ticket))).toHaveLength(1)
    })
  )

  it.effect(
    'picks up neither the tickets a Plan builds nor a Firewatch alert’s Task in a Team whose default state is pickup',
    () =>
      Effect.gen(function* () {
        const { workspaceId, ada, team, as, runsOf, asked, stateNamed, automaticStarts } = yield* workspace('Programs')

        yield* run(
          Effect.flatMap(TeamCommands, commands =>
            commands.setDefaultState({
              workspaceId,
              teamId: team.id,
              stateId: stateNamed('Ready for agents'),
              actor: as(ada)
            })
          ).pipe(Effect.orDie)
        )

        const { lease, runId } = yield* run(programLease(workspaceId, team.id, ada))

        const tickets = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.createPlanTasks(
              lease,
              [
                { key: 'api', title: 'Add the API', body: '', acceptanceCriteria: [], blockedBy: [] },
                { key: 'web', title: 'Add the page', body: '', acceptanceCriteria: [], blockedBy: ['api'] }
              ],
              undefined,
              { builds: true }
            )
          )
        )

        const alert = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.alertTask(lease, {
              step: 'task',
              fingerprint: `${workspaceId}-cpu`,
              title: 'CPU high',
              windowHours: 6
            })
          )
        )

        const ticketTasks = tickets.map(ticket => ({ id: TaskId.make(ticket.taskId) }))
        const alertTask = { id: TaskId.make(alert.taskId ?? '') }

        expect(ticketTasks).toHaveLength(2)

        for (const task of [...ticketTasks, alertTask]) expect(yield* run(asked(task))).toEqual([])

        for (const task of ticketTasks) expect(yield* run(runsOf(task))).toEqual([])

        expect((yield* run(runsOf(alertTask))).map(row => row.id)).toEqual([runId])
        expect(yield* run(automaticStarts)).toEqual([])
      })
  )

  it.effect('picks up the tickets File as Tasks files once their blockers are related, and records each', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, team, as, runsOf, asked, stateNamed, automaticStarts } = yield* workspace('Filed')

      yield* run(
        Effect.flatMap(TeamCommands, commands =>
          commands.setDefaultState({
            workspaceId,
            teamId: team.id,
            stateId: stateNamed('Ready for agents'),
            actor: as(ada)
          })
        ).pipe(Effect.orDie)
      )

      const { lease } = yield* run(programLease(workspaceId, team.id, ada))

      const fileTasks = Effect.flatMap(ProgramRunStore, store =>
        store.createPlanTasks(lease, [
          { key: 'api', title: 'Add the API', body: '', acceptanceCriteria: [], blockedBy: [] },
          { key: 'web', title: 'Add the page', body: '', acceptanceCriteria: [], blockedBy: ['api'] }
        ])
      )

      const filed = yield* run(
        Effect.flatMap(fileTasks, made =>
          Effect.flatMap(TaskQueries, queries =>
            Effect.forEach(made, ticket => queries.get({ workspaceId, ref: TaskId.make(ticket.taskId) }))
          )
        ).pipe(Effect.orDie)
      )

      const [api, web] = filed.map(view => ({ id: TaskId.make(view.id), key: view.key }))

      if (api === undefined || web === undefined) return expect.fail('File as Tasks made no Tasks')

      // The filing Plan's owner owns the unblocked one's Run.
      const [apiRun] = yield* run(runsOf(api))

      expect(apiRun?.triggerJson.metadata.requestedByUserId).toBe(ada)
      expect(yield* run(asked(api))).toEqual([])
      expect(yield* run(asked(web))).toEqual([])
      expect(yield* run(runsOf(web))).toEqual([])

      // Filing again replays the Step, and picks up nothing twice.
      yield* run(fileTasks)

      yield* run(
        Effect.flatMap(TaskCommands, commands =>
          Effect.andThen(
            commands.assign({ workspaceId, taskId: web.id, assigneeId: ada, actor: as(ada) }),
            commands.changeState({ workspaceId, taskId: api.id, stateId: stateNamed('Done'), actor: as(ada) })
          )
        ).pipe(Effect.orDie)
      )

      const started = yield* run(runsOf(web))

      expect(started).toMatchObject([{ loopId: 'build', status: 'running' }])
      const [firstPickup, secondPickup, ...afterwards] = yield* run(automaticStarts)

      // Both pickups are recorded in the filing's transaction, so neither comes first.
      expect([firstPickup, secondPickup]).toEqual(
        expect.arrayContaining([
          { eventType: 'task.picked_up', loop: 'build', runId: apiRun?.id, rejection: undefined },
          {
            eventType: 'task.picked_up',
            loop: 'build',
            runId: undefined,
            rejection: `${web.key} is waiting on ${api.key}`
          }
        ])
      )
      expect(afterwards).toEqual([
        { eventType: 'task.unblocked', loop: 'build', runId: started[0]?.id, rejection: undefined }
      ])
    })
  )

  it.effect(
    'holds the tickets a Plan files while it could still build them, gives Implement now the same Tasks, and picks up the ones it releases',
    () =>
      Effect.gen(function* () {
        const { workspaceId, ada, team, as, runsOf, asked, stateNamed, automaticStarts } = yield* workspace('Held')

        yield* run(
          Effect.flatMap(TeamCommands, commands =>
            commands.setDefaultState({
              workspaceId,
              teamId: team.id,
              stateId: stateNamed('Ready for agents'),
              actor: as(ada)
            })
          ).pipe(Effect.orDie)
        )

        const { lease } = yield* run(programLease(workspaceId, team.id, ada))

        const ticket = (key: string, blockedBy: readonly string[]) => ({
          key,
          title: `Add the ${key}`,
          body: '',
          acceptanceCriteria: [],
          blockedBy
        })

        const api = ticket('api', [])
        const web = ticket('web', ['api'])

        const createTasks = (
          tickets: readonly ReturnType<typeof ticket>[],
          pickup: { readonly builds?: boolean; readonly releases?: boolean }
        ) => run(Effect.flatMap(ProgramRunStore, store => store.createPlanTasks(lease, tickets, undefined, pickup)))

        const filed = yield* createTasks([api, web], { builds: true })
        const ticketTasks = filed.map(ticket => ({ id: TaskId.make(ticket.taskId) }))

        // Implement now builds what File as Tasks filed, and nothing else has started on them.
        expect(yield* createTasks([api], { builds: true })).toEqual(filed.slice(0, 1))

        for (const task of ticketTasks) {
          expect(yield* run(asked(task))).toEqual([])
          expect(yield* run(runsOf(task))).toEqual([])
        }

        expect(yield* run(automaticStarts)).toEqual([])

        yield* createTasks([web], { releases: true })

        const [apiTask, webTask] = ticketTasks

        if (apiTask === undefined || webTask === undefined) return expect.fail('File as Tasks made no Tasks')

        expect(yield* run(runsOf(webTask))).toEqual([])
        expect(yield* run(asked(apiTask))).toEqual([])
        expect(yield* run(automaticStarts)).toMatchObject([{ eventType: 'task.picked_up', runId: undefined }])
      })
  )

  it.effect('refuses a Plan’s Child Run on a held ticket pickup started once its blocker was done', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, team, as, runsOf, stateNamed } = yield* workspace('Released')

      yield* run(
        Effect.flatMap(TeamCommands, commands =>
          commands.setDefaultState({
            workspaceId,
            teamId: team.id,
            stateId: stateNamed('Ready for agents'),
            actor: as(ada)
          })
        ).pipe(Effect.orDie)
      )

      const { lease, runId } = yield* run(programLease(workspaceId, team.id, ada))

      const [api, web] = (yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.createPlanTasks(
            lease,
            [
              { key: 'api', title: 'Add the API', body: '', acceptanceCriteria: [], blockedBy: [] },
              { key: 'web', title: 'Add the page', body: '', acceptanceCriteria: [], blockedBy: ['api'] }
            ],
            undefined,
            { builds: true }
          )
        )
      )).map(ticket => ({ id: TaskId.make(ticket.taskId) }))

      if (api === undefined || web === undefined) return expect.fail('File as Tasks made no Tasks')

      const buildChild = (task: { readonly id: TaskId }, step: string) =>
        Effect.flatMap(ProgramRunStore, store =>
          store.admitChild(lease, { step, loop: 'build', input: { taskId: task.id }, deferredName: `call/${step}` })
        )

      yield* run(buildChild(api, 'build:api'))

      // While the Plan waits, a person owns web and finishes api, so pickup starts web's own Build.
      yield* run(
        Effect.flatMap(TaskCommands, commands =>
          Effect.andThen(
            commands.assign({ workspaceId, taskId: web.id, assigneeId: ada, actor: as(ada) }),
            commands.changeState({ workspaceId, taskId: api.id, stateId: stateNamed('Done'), actor: as(ada) })
          )
        ).pipe(Effect.orDie)
      )

      const picked = yield* run(runsOf(web))

      expect(picked).toMatchObject([{ loopId: 'build', parentRunId: null }])

      const refused = yield* run(Effect.flip(buildChild(web, 'build:web')))

      expect(refused).toMatchObject({ code: 'task_run_unsettled' })
      expect(yield* run(runsOf(web))).toEqual(picked)
      expect(yield* run(runsOf(api))).toMatchObject([{ parentRunId: runId }])
    })
  )

  it.effect('gives each filed ticket’s Task the repository the ticket names, when the Workspace has it', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, team } = yield* workspace('Repositories')
      const now = toDate(wallClockMillis())
      const other = `${workspaceId}-other-repo`

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.insert(repoBindings).values({
            id: other,
            workspaceId,
            teamId: team.id,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: workspaceId,
            name: 'web',
            defaultTargetBranch: 'master',
            createdAt: now,
            updatedAt: now
          })
        ).pipe(Effect.orDie)
      )

      const { lease } = yield* run(programLease(workspaceId, team.id, ada))

      const made = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.createPlanTasks(lease, [
            {
              key: 'web',
              title: 'Add the page',
              body: '',
              acceptanceCriteria: [],
              blockedBy: [],
              repoBindingId: other
            },
            {
              key: 'cli',
              title: 'Add the CLI',
              body: '',
              acceptanceCriteria: [],
              blockedBy: [],
              repoBindingId: 'gone'
            },
            { key: 'api', title: 'Add the API', body: '', acceptanceCriteria: [], blockedBy: [] }
          ])
        )
      )

      const repositories = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ id: tasks.id, repoBindingId: tasks.repoBindingId })
            .from(tasks)
            .where(
              inArray(
                tasks.id,
                made.map(ticket => ticket.taskId)
              )
            )
        ).pipe(Effect.orDie)
      )

      expect(made.map(ticket => repositories.find(row => row.id === ticket.taskId)?.repoBindingId ?? null)).toEqual([
        other,
        null,
        null
      ])
    })
  )

  it.effect('files the tickets in the Team a caller names, and refuses a private or unknown one', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, bob, team, as } = yield* workspace('Named Team')

      const { other, closed } = yield* run(
        Effect.flatMap(TeamCommands, teams =>
          Effect.gen(function* () {
            const other = yield* teams.create({ workspaceId, name: 'Other', creator: ada, actor: as(ada) })
            const closed = yield* teams.create({ workspaceId, name: 'Closed', creator: bob, actor: as(bob) })

            yield* teams.setVisibility({ workspaceId, teamId: closed.id, visibility: 'private', actor: as(bob) })

            return { other, closed }
          })
        ).pipe(Effect.orDie)
      )

      const { lease } = yield* run(programLease(workspaceId, team.id, ada))
      const api = { key: 'api', title: 'Add the API', body: '', acceptanceCriteria: [], blockedBy: [] }

      const filedIn = (teamId: string) =>
        Effect.flatMap(ProgramRunStore, store => store.createPlanTasks(lease, [api], undefined, { teamId }))

      const made = yield* run(filedIn(other.id))

      const [filed] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ teamId: tasks.teamId })
            .from(tasks)
            .where(eq(tasks.id, made[0]?.taskId ?? ''))
        ).pipe(Effect.orDie)
      )

      expect(filed?.teamId).toBe(other.id)

      for (const refused of [closed.id, `${workspaceId}-no-team`])
        expect(yield* run(Effect.flip(filedIn(refused)))).toMatchObject({ code: 'step_refused' })
    })
  )

  it.effect('records why a When Clause on a blocked Task started nothing', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, as, newTask, blocks, runsOf } = yield* workspace('When')
      const loopSlug = `${id}-when`

      yield* run(
        deployedLoop({
          workspaceId,
          digest: digestSha256(`${id}:when`, 'hex'),
          loopSlug,
          manifest: {
            id: loopSlug,
            capabilities: [],
            checkout: 'none',
            input: taskInput,
            when: [{ event: 'task.labeled', filter: { labelName: 'agent' }, input: { taskId: 'taskId' } }]
          },
          bundle: 'w',
          deployedForUserId: ada
        })
      )

      const blocker = yield* run(newTask({ title: 'First' }))
      const held = yield* run(newTask({ title: 'Second' }))

      yield* run(blocks(blocker, held))
      yield* run(
        Effect.gen(function* () {
          const label = yield* (yield* LabelCommands).create({ actor: as(ada), workspaceId, name: 'agent' })

          yield* (yield* TaskCommands).addLabels({
            workspaceId,
            taskId: held.id,
            labelIds: [label.id],
            actor: as(ada)
          })
        }).pipe(Effect.orDie)
      )

      expect(yield* run(runsOf(held))).toEqual([])

      const starts = yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.flatMap(db.select({ id: events.id }).from(events).where(eq(events.workspaceId, workspaceId)), found =>
            db
              .select({ runId: eventLoopStarts.runId, rejection: eventLoopStarts.rejection })
              .from(eventLoopStarts)
              .where(
                and(
                  inArray(
                    eventLoopStarts.eventId,
                    found.map(event => event.id)
                  ),
                  eq(eventLoopStarts.loopSlug, loopSlug)
                )
              )
          )
        )
      )

      expect(starts).toEqual([{ runId: null, rejection: `${held.key} is waiting on ${blocker.key}` }])
    })
  )

  it.effect('starts Hillclimb through pickup for a Task of the Performance Type', () =>
    Effect.gen(function* () {
      const { newTask, move, runsOf } = yield* workspace('Performance')
      const climb = yield* run(newTask({ title: 'Faster sign-in', type: 'Performance' }))

      yield* run(move(climb, 'Ready for agents'))

      expect(yield* run(runsOf(climb))).toMatchObject([{ loopId: 'hillclimb', status: 'running' }])
    })
  )

  it.effect(
    'holds every ticket of a call with hold in Backlog, related, in a Team whose default state starts a Build',
    () =>
      Effect.gen(function* () {
        const { workspaceId, ada, team, as, runsOf, asked, stateNamed, automaticStarts } = yield* workspace('Hold all')

        yield* run(
          Effect.flatMap(TeamCommands, commands =>
            commands.setDefaultState({
              workspaceId,
              teamId: team.id,
              stateId: stateNamed('Ready for agents'),
              actor: as(ada)
            })
          ).pipe(Effect.orDie)
        )

        const { lease } = yield* run(programLease(workspaceId, team.id, ada))

        const filed = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.createPlanTasks(
              lease,
              [
                { key: 'api', title: 'Add the API', body: '', acceptanceCriteria: [], blockedBy: [] },
                { key: 'web', title: 'Add the page', body: '', acceptanceCriteria: [], blockedBy: ['api'] }
              ],
              undefined,
              { hold: true }
            )
          )
        )

        const views = yield* run(
          Effect.flatMap(TaskQueries, queries =>
            Effect.forEach(filed, ticket => queries.get({ workspaceId, ref: TaskId.make(ticket.taskId) }))
          ).pipe(Effect.orDie)
        )

        expect(views.map(view => view.state.id)).toEqual([stateNamed('Backlog'), stateNamed('Backlog')])

        for (const view of views) {
          expect(yield* run(runsOf({ id: TaskId.make(view.id) }))).toEqual([])
          expect(yield* run(asked({ id: TaskId.make(view.id) }))).toEqual([])
        }

        expect(yield* run(automaticStarts)).toEqual([])
      })
  )

  it.effect('holds a held ticket in the first Backlog state agents do not pick up from, not in Triage', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, team, as, runsOf, stateNamed, automaticStarts } = yield* workspace('Parked')

      const parked = yield* run(
        Effect.flatMap(TeamCommands, commands =>
          Effect.gen(function* () {
            yield* commands.setDefaultState({
              workspaceId,
              teamId: team.id,
              stateId: stateNamed('Todo'),
              actor: as(ada)
            })
            yield* commands.updateState({
              workspaceId,
              teamId: team.id,
              stateId: stateNamed('Backlog'),
              agentPickup: true,
              actor: as(ada)
            })

            const added = yield* commands.addState({
              workspaceId,
              teamId: team.id,
              name: 'Parked',
              category: 'backlog',
              color: '#94a3b8',
              actor: as(ada)
            })

            const state = added.states.find(each => each.name === 'Parked')

            return state === undefined ? yield* Effect.die('Parked was not added') : state.id
          })
        ).pipe(Effect.orDie)
      )

      const { lease } = yield* run(programLease(workspaceId, team.id, ada))

      const filed = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.createPlanTasks(lease, [
            { key: 'api', title: 'Add the API', body: '', acceptanceCriteria: [], blockedBy: [], hold: true },
            { key: 'web', title: 'Add the page', body: '', acceptanceCriteria: [], blockedBy: [] }
          ])
        )
      )

      const [api, web] = yield* run(
        Effect.flatMap(TaskQueries, queries =>
          Effect.forEach(filed, ticket => queries.get({ workspaceId, ref: TaskId.make(ticket.taskId) }))
        ).pipe(Effect.orDie)
      )

      expect(api?.state.id).toBe(parked)
      expect(web?.state.id).toBe(stateNamed('Todo'))
      expect(yield* run(runsOf({ id: TaskId.make(api?.id ?? '') }))).toEqual([])
      expect(yield* run(automaticStarts)).toEqual([])
    })
  )

  it.effect('refuses held tickets, filing nothing, in a Team whose every Backlog state agents pick up from', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, team, as, stateNamed } = yield* workspace('Unholding')

      yield* run(
        Effect.flatMap(TeamCommands, commands =>
          commands.updateState({
            workspaceId,
            teamId: team.id,
            stateId: stateNamed('Backlog'),
            agentPickup: true,
            actor: as(ada)
          })
        ).pipe(Effect.orDie)
      )

      const { lease, runId } = yield* run(programLease(workspaceId, team.id, ada))
      const api = { key: 'api', title: 'Add the API', body: '', acceptanceCriteria: [], blockedBy: [] }

      for (const [tickets, options] of [
        [[api, { key: 'web', title: 'Add the page', body: '', acceptanceCriteria: [], blockedBy: [], hold: true }], {}],
        [[api], { hold: true }]
      ] as const) {
        const refused = yield* refusal(
          Effect.flatMap(ProgramRunStore, store => store.createPlanTasks(lease, tickets, undefined, options))
        )

        expect(refused).toMatchObject({ code: 'team_cannot_hold_tickets' })
        expect(refused?.message).toBe(
          `Team ${team.id} has no Backlog state with agent pickup off to hold held tickets in: add a Backlog state with agent pickup off`
        )
      }

      const filed = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ id: tasks.id })
            .from(tasks)
            .where(and(eq(tasks.workspaceId, workspaceId), sql`${tasks.originJson} ->> 'runId' = ${runId}`))
        )
      )

      expect(filed).toEqual([])
    })
  )

  it.effect(
    'holds the tickets of a scheduled Run in Backlog, past Triage and its rules, while unheld ones meet them',
    () =>
      Effect.gen(function* () {
        const { workspaceId, ada, team, runsOf, stateNamed } = yield* workspace('Scheduled hold')
        const ready = stateNamed('Ready for agents')

        yield* run(
          Effect.flatMap(TriageRules, rules =>
            rules.create({
              actor: { type: 'system', id: 'contract-test' },
              workspaceId,
              teamId: team.id,
              rule: {
                name: 'Accept everything unattended',
                enabled: true,
                match: 'all',
                conditions: [{ field: 'creatorIsMember', negate: true }],
                actions: [{ kind: 'accept', stateId: ready }]
              }
            })
          ).pipe(Effect.orDie)
        )

        const { lease, runId } = yield* run(programLease(workspaceId, team.id, ada))

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(runs)
              .set({
                triggerJson: {
                  event: 'schedule.fired',
                  eventId: createId(),
                  occurredAt: toIso(wallClockMillis()),
                  metadata: { requestedByUserId: ada }
                }
              })
              .where(eq(runs.id, runId))
          )
        )

        const ticket = (key: string, hold?: boolean) => ({
          key,
          title: key,
          body: '',
          acceptanceCriteria: [],
          blockedBy: [],
          ...(hold === undefined ? undefined : { hold })
        })

        const file = (tickets: readonly ReturnType<typeof ticket>[], options: { readonly hold?: boolean } = {}) =>
          run(Effect.flatMap(ProgramRunStore, store => store.createPlanTasks(lease, tickets, undefined, options)))

        const filed = [
          ...(yield* file([ticket('held', true), ticket('open')])),
          ...(yield* file([ticket('all', false)], { hold: true }))
        ]

        const stateOf = new Map(
          yield* run(
            Effect.flatMap(TaskQueries, queries =>
              Effect.forEach(filed, each =>
                Effect.map(
                  queries.get({ workspaceId, ref: TaskId.make(each.taskId) }),
                  view => [each.key, view] as const
                )
              )
            ).pipe(Effect.orDie)
          )
        )

        expect(stateOf.get('held')?.state.id).toBe(stateNamed('Backlog'))
        expect(stateOf.get('all')?.state.id).toBe(stateNamed('Backlog'))
        expect(stateOf.get('open')?.state.id).toBe(ready)

        for (const key of ['held', 'all'])
          expect(yield* run(runsOf({ id: TaskId.make(stateOf.get(key)?.id ?? '') }))).toEqual([])
      })
  )

  it.effect('holds a non-member’s tickets in a named Team’s Backlog, while an unheld one goes to its Triage', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, bob, team, as } = yield* workspace('Outsider hold')

      const other = yield* run(
        Effect.flatMap(TeamCommands, teams =>
          teams.create({ workspaceId, name: 'Elsewhere', creator: bob, actor: as(bob) })
        ).pipe(Effect.orDie)
      )

      const otherState = (name: string) => other.states.find(state => state.name === name)?.id
      const { lease } = yield* run(programLease(workspaceId, team.id, ada))
      const ticket = { body: '', acceptanceCriteria: [], blockedBy: [] }

      const filed = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.createPlanTasks(
            lease,
            [
              { ...ticket, key: 'held', title: 'Held', hold: true },
              { ...ticket, key: 'open', title: 'Open' }
            ],
            undefined,
            { teamId: other.id }
          )
        )
      )

      const [held, open] = yield* run(
        Effect.flatMap(TaskQueries, queries =>
          Effect.forEach(filed, each => queries.get({ workspaceId, ref: TaskId.make(each.taskId) }))
        ).pipe(Effect.orDie)
      )

      expect(held?.state.id).toBe(otherState('Backlog'))
      expect(open?.state.id).toBe(otherState('Triage'))
    })
  )

  it.effect(
    'refuses held tickets once a workflow edit in flight turns pickup on in the only Backlog state',
    () =>
      Effect.gen(function* () {
        const { workspaceId, ada, team, as, stateNamed } = yield* workspace('Edit in flight')
        const { lease, runId } = yield* run(programLease(workspaceId, team.id, ada))
        const edited = yield* Deferred.make<number>()
        const filed = yield* Deferred.make<void>()

        const edit = Effect.promise(() =>
          eventless.runPromise(
            Effect.flatMap(PgClient.PgClient, sql =>
              sql.withTransaction(
                Effect.gen(function* () {
                  const [{ pid } = { pid: 0 }] = yield* sql<{ readonly pid: number }>`SELECT pg_backend_pid() AS pid`

                  yield* Effect.flatMap(TeamCommands, commands =>
                    commands.updateState({
                      workspaceId,
                      teamId: team.id,
                      stateId: stateNamed('Backlog'),
                      agentPickup: true,
                      actor: as(ada)
                    })
                  )
                  yield* Deferred.succeed(edited, pid)
                  yield* Deferred.await(filed)
                })
              )
            ).pipe(Effect.orDie)
          )
        )

        const fileWhileEditing = Effect.gen(function* () {
          const holder = yield* Deferred.await(edited)

          const filing = yield* Effect.forkChild(
            refusal(
              Effect.flatMap(ProgramRunStore, store =>
                store.createPlanTasks(
                  lease,
                  [{ key: 'api', title: 'Add the API', body: '', acceptanceCriteria: [], blockedBy: [] }],
                  undefined,
                  { hold: true }
                )
              )
            )
          )

          yield* run(
            Effect.flatMap(
              PgClient.PgClient,
              sql =>
                sql<{ readonly waiting: number }>`
                  SELECT count(*)::int AS waiting FROM pg_stat_activity
                  WHERE ${holder}::int = ANY(pg_blocking_pids(pid))`
            ).pipe(
              Effect.orDie,
              Effect.repeat({
                until: rows => (rows[0]?.waiting ?? 0) > 0,
                schedule: Schedule.spaced('10 millis'),
                times: 500
              })
            )
          )
          yield* Deferred.succeed(filed, undefined)

          return yield* Fiber.join(filing)
        })

        const [, refused] = yield* Effect.all([edit, fileWhileEditing], { concurrency: 'unbounded' })

        expect(refused).toMatchObject({ code: 'team_cannot_hold_tickets' })

        const made = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ id: tasks.id })
              .from(tasks)
              .where(and(eq(tasks.workspaceId, workspaceId), sql`${tasks.originJson} ->> 'runId' = ${runId}`))
          )
        )

        expect(made).toEqual([])
      }),
    30_000
  )

  it.effect("files the gate ticket held in Backlog as the Mission's gate, blocked by every other ticket, once", () =>
    Effect.gen(function* () {
      const { workspaceId, ada, team, as, runsOf, stateNamed } = yield* workspace('Gated')

      yield* run(
        Effect.flatMap(TeamCommands, commands =>
          commands.setDefaultState({
            workspaceId,
            teamId: team.id,
            stateId: stateNamed('Ready for agents'),
            actor: as(ada)
          })
        ).pipe(Effect.orDie)
      )

      const mission = yield* run(
        Effect.flatMap(MissionCommands, commands =>
          commands.create({ workspaceId, name: 'Sign-in', promise: 'People sign in', actor: as(ada) })
        ).pipe(Effect.orDie)
      )

      const { lease } = yield* run(programLease(workspaceId, team.id, ada))

      const fileTasks = Effect.flatMap(ProgramRunStore, store =>
        store.createPlanTasks(
          lease,
          [
            { key: 'api', title: 'Add the API', body: '', acceptanceCriteria: [], blockedBy: [] },
            { key: 'web', title: 'Add the page', body: '', acceptanceCriteria: [], blockedBy: ['api'] },
            {
              key: 'gate',
              title: 'Prove sign-in',
              body: '',
              acceptanceCriteria: ['Shown live'],
              blockedBy: [],
              hold: true
            }
          ],
          mission.id,
          { afterMerge: ['Sign-ins are measured'] }
        )
      )

      const made = yield* run(fileTasks)
      const taskOf = new Map(made.map(entry => [entry.key, TaskId.make(entry.taskId)]))
      const gateId = taskOf.get('gate')

      if (gateId === undefined) return expect.fail('the gate ticket was not filed')

      const view = (taskId: TaskId) =>
        run(Effect.flatMap(TaskQueries, queries => queries.get({ workspaceId, ref: taskId })).pipe(Effect.orDie))

      const gate = yield* view(gateId)

      expect(gate).toMatchObject({
        title: 'Gate: Sign-in',
        promise: 'People sign in',
        acceptanceCriteria: ['Shown live', 'Sign-ins are measured', "The Mission's Promise holds: People sign in"]
      })
      expect(gate.state.category).toBe('backlog')
      expect(yield* run(runsOf({ id: gateId }))).toEqual([])
      expect(
        yield* run(Effect.flatMap(MissionQueries, queries => queries.get({ workspaceId, projectId: mission.id })))
      ).toMatchObject({ gateTaskId: gateId })

      const blockers = () =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ taskId: taskRelations.taskId })
              .from(taskRelations)
              .where(and(eq(taskRelations.relatedTaskId, gateId), eq(taskRelations.kind, 'blocks')))
          ).pipe(Effect.map(rows => rows.map(row => row.taskId).sort()))
        )

      expect(new Set(yield* blockers())).toEqual(new Set([taskOf.get('api'), taskOf.get('web')]))

      // A replay files no second gate and appends nothing.
      expect(yield* run(fileTasks)).toEqual(made)
      expect((yield* view(gateId)).acceptanceCriteria).toEqual(gate.acceptanceCriteria)
    })
  )

  it.effect(
    "files nothing, relates nothing and picks up nothing when the gate refuses a blocker it already blocks, in Plan's builds call too",
    () =>
      Effect.gen(function* () {
        const { workspaceId, ada, team, as, runsOf, stateNamed } = yield* workspace('Cycled')

        yield* run(
          Effect.flatMap(TeamCommands, commands =>
            commands.setDefaultState({
              workspaceId,
              teamId: team.id,
              stateId: stateNamed('Ready for agents'),
              actor: as(ada)
            })
          ).pipe(Effect.orDie)
        )

        const mission = yield* run(
          Effect.flatMap(MissionCommands, commands =>
            commands.create({ workspaceId, name: 'Cycle', promise: 'It holds', actor: as(ada) })
          ).pipe(Effect.orDie)
        )

        const gate = yield* run(
          Effect.flatMap(MissionGate, gates =>
            gates.ensure({
              workspaceId,
              missionId: MissionId.make(mission.id),
              criteria: [],
              blockerTaskIds: [],
              actor: as(ada)
            })
          ).pipe(Effect.orDie)
        )

        const { lease } = yield* run(programLease(workspaceId, team.id, ada))
        const api = { key: 'api', title: 'Add the API', body: '', acceptanceCriteria: [], blockedBy: [] }

        const elsewhere = yield* run(
          Effect.flatMap(MissionCommands, commands =>
            commands.create({ workspaceId, name: 'Elsewhere', actor: as(ada) })
          ).pipe(Effect.orDie)
        )

        // Filed by the same Run into another Mission, so it gates nothing yet.
        const [held] = yield* run(
          Effect.flatMap(ProgramRunStore, store => store.createPlanTasks(lease, [api], elsewhere.id, { builds: true }))
        )

        if (held === undefined) return expect.fail('the held ticket was not filed')

        // The gate already blocks the Run's earlier Task, so it cannot also block the gate.
        yield* run(
          Effect.flatMap(TaskCommands, commands =>
            commands.addRelation({
              workspaceId,
              taskId: gate.id,
              kind: 'blocks',
              relatedTaskId: TaskId.make(held.taskId),
              actor: as(ada)
            })
          ).pipe(Effect.orDie)
        )

        const refused = yield* refusal(
          Effect.flatMap(ProgramRunStore, store =>
            store.createPlanTasks(
              lease,
              [api, { key: 'web', title: 'Add the page', body: '', acceptanceCriteria: [], blockedBy: ['api'] }],
              mission.id,
              { builds: true }
            )
          )
        )

        expect(refused).toBeInstanceOf(ApplicationError)
        expect(refused?.message).toContain('cannot block the Mission')

        const inMission = yield* run(
          Effect.flatMap(KitmanDb, db => db.select({ id: tasks.id }).from(tasks).where(eq(tasks.missionId, mission.id)))
        )

        expect(inMission.map(task => task.id)).toEqual([gate.id])

        const related = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ id: taskRelations.id })
              .from(taskRelations)
              .where(or(eq(taskRelations.taskId, held.taskId), eq(taskRelations.relatedTaskId, held.taskId)))
          )
        )

        expect(related).toHaveLength(1)
        expect(yield* run(runsOf({ id: TaskId.make(held.taskId) }))).toEqual([])
      })
  )

  it.effect(
    'stores planned paths on filed Tasks, leaves them empty when absent, and refuses invalid paths even when the Loop schema was bypassed',
    () =>
      Effect.gen(function* () {
        const { workspaceId, team, ada } = yield* workspace('planned-paths')
        const { lease } = yield* run(programLease(workspaceId, team.id, ada))

        const invalidRefusal = yield* refusal(
          Effect.flatMap(ProgramRunStore, store =>
            store.createPlanTasks(lease, [
              {
                key: 'good',
                title: 'Valid ticket',
                body: '',
                acceptanceCriteria: [],
                blockedBy: [],
                paths: ['packages/core/src/task.ts']
              },
              {
                key: 'bad',
                title: 'Invalid ticket',
                body: '',
                acceptanceCriteria: [],
                blockedBy: [],
                paths: ['src/../escape.ts']
              }
            ])
          )
        )

        expect(invalidRefusal).toBeInstanceOf(ApplicationError)
        expect(invalidRefusal?.message).toContain('Ticket "bad" has invalid paths')

        const afterRefusal = yield* run(
          Effect.flatMap(KitmanDb, db => db.select({ id: tasks.id }).from(tasks).where(eq(tasks.teamId, team.id)))
        )

        expect(afterRefusal).toEqual([])

        for (const badPaths of [['/abs.ts'], ['dir/'], ['src/*.ts'], ['src/a?.ts'], ['src/[a].ts'], ['src/{a,b}.ts']]) {
          const refused = yield* refusal(
            Effect.flatMap(ProgramRunStore, store =>
              store.createPlanTasks(lease, [
                { key: 'bad', title: 'Bad', body: '', acceptanceCriteria: [], blockedBy: [], paths: badPaths }
              ])
            )
          )

          expect(refused).toBeInstanceOf(ApplicationError)
          expect(refused?.message).toContain('invalid paths')
        }

        const filed = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.createPlanTasks(lease, [
              {
                key: 'with-paths',
                title: 'With planned paths',
                body: '',
                acceptanceCriteria: [],
                blockedBy: [],
                paths: ['packages/core/src/task.ts', 'apps/api/src/services/task.service.ts']
              },
              {
                key: 'without-paths',
                title: 'Without planned paths',
                body: '',
                acceptanceCriteria: [],
                blockedBy: []
              }
            ])
          )
        )

        const withPathsId = filed.find(entry => entry.key === 'with-paths')?.taskId
        const withoutPathsId = filed.find(entry => entry.key === 'without-paths')?.taskId

        if (withPathsId === undefined || withoutPathsId === undefined)
          return expect.fail('expected both tickets to be filed')

        const withPathsView = yield* run(
          Effect.flatMap(TaskQueries, queries => queries.get({ workspaceId, ref: withPathsId }))
        )

        const withoutPathsView = yield* run(
          Effect.flatMap(TaskQueries, queries => queries.get({ workspaceId, ref: withoutPathsId }))
        )

        expect(withPathsView.plannedPaths).toEqual([
          'packages/core/src/task.ts',
          'apps/api/src/services/task.service.ts'
        ])
        expect(withoutPathsView.plannedPaths).toBeUndefined()
      })
  )
})
