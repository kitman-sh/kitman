import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  organizations,
  runIntents,
  runJudgements,
  runnerReplicas,
  runners,
  stepAttempts,
  tasks,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { Intent, Intents } from '@kitman/oversight'
import { TaskCommands, TaskProgress, TeamCommands } from '@kitman/tasks/application'
import { TaskId, UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { asc, eq, sql } from 'drizzle-orm'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Path from 'effect/Path'
import * as Redacted from 'effect/Redacted'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as Exit from 'effect/Exit'
import * as Cause from 'effect/Cause'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { makeLocalObjectStorage, ObjectStorage } from './object-storage'
import { intentBriefIn, intentsOn } from './oversight'
import { ProgramRunStore, ProgramRunStoreLive, type ProgramLease } from './program-run.store'
import { admitIn } from './program-run.store'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const workspaceId = `intent-follows-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const admission = TaskEventAdmissionLive.pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

const objects = Layer.effect(ObjectStorage)(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-intent-follows-' })

    return makeLocalObjectStorage(fs, yield* Path.Path, { baseUrl: 'http://localhost:3000', rootDir, maxBytes: 1024 })
  })
).pipe(Layer.provide(BunServices.layer))

const runtime = ManagedRuntime.make(
  Layer.provideMerge(
    ProgramRunStoreLive,
    Layer.mergeAll(database, TasksLive.pipe(Layer.provide(admission)), objects)
  ).pipe(Layer.provideMerge(client))
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

const runnerId = `${workspaceId}-runner`

const replica = `${workspaceId}-replica`

const ada = UserId.make(`${workspaceId}-ada`)

const actor: Actor = { type: 'human', id: ada }

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const hostId = `${workspaceId}-host`

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: ada, name: 'Ada', email: `${ada}@example.com` })
  yield* db.insert(members).values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, createdAt: now })
  yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now })
  yield* db.insert(agents).values({
    id: `${workspaceId}-agent`,
    name: 'runner',
    hostId,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId, runnerId }),
    createdAt: now,
    updatedAt: now
  })
  // Online and offering a harness, so a final Judgement launches.
  yield* db.insert(runners).values({
    id: runnerId,
    workspaceId,
    agentIdentityId: `${workspaceId}-agent`,
    scopeKind: 'workspace',
    teamAccessMode: 'all',
    name: 'Runner',
    status: 'active',
    capabilitiesJson: {
      harnesses: ['pi'],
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

  const taskInput = { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] }

  for (const [loop, intent] of [
    ['build', 'task'],
    ['release', { goal: 'Ship the next release', doneWhen: ['The release is deployed'] }],
    ['predates', undefined]
  ] as const)
    yield* deployedLoop({
      workspaceId,
      digest: digestSha256(`${workspaceId}:${loop}`, 'hex'),
      loopSlug: loop,
      manifest: {
        id: loop,
        capabilities: ['agent_work', 'call'],
        checkout: 'none',
        input: taskInput,
        ...(intent === undefined ? undefined : { intent })
      },
      bundle: loop
    })

  return yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name: 'Followers', member: ada, actor })
})

let team: Effect.Success<typeof seed>

const before = ['Login works', 'Logout works']

const after = ['Login works', 'SSO works']

const newTask = Effect.flatMap(TaskCommands, commands =>
  commands.create({
    workspaceId,
    teamId: team.id,
    title: 'Sign in',
    acceptanceCriteria: before,
    origin: { kind: 'manual' },
    actor
  })
)

const admit = (taskId: string, loop = 'build', parent?: string) =>
  Effect.flatMap(KitmanDb, db =>
    db.transaction(tx =>
      admitIn(tx, {
        workspaceId,
        teamId: team.id,
        loop,
        input: { taskId },
        taskId,
        actor: { actorType: 'human', actorId: ada },
        requestedByUserId: ada,
        ...(parent === undefined
          ? undefined
          : { parent: { runId: parent, deferredName: `call/${createId()}`, granted: [] } })
      })
    )
  )

const editCriteria = (taskId: string, acceptanceCriteria: readonly string[]) =>
  Effect.gen(function* () {
    const [read] = yield* (yield* KitmanDb).select({ revision: tasks.revision }).from(tasks).where(eq(tasks.id, taskId))

    return yield* (yield* TaskCommands).edit({
      workspaceId,
      taskId: TaskId.make(taskId),
      acceptanceCriteria,
      expectedRevision: read?.revision ?? 0,
      actor
    })
  })

const versionsOf = (runId: string) =>
  Effect.flatMap(KitmanDb, db =>
    db
      .select({
        version: runIntents.version,
        intent: runIntents.intentJson,
        change: runIntents.change,
        author: runIntents.authorActorId
      })
      .from(runIntents)
      .where(eq(runIntents.runId, runId))
      .orderBy(asc(runIntents.version))
  ).pipe(
    Effect.flatMap(rows =>
      Effect.forEach(rows, row =>
        Effect.map(Effect.orDie(Schema.decodeUnknownEffect(Intent)(row.intent)), intent => ({ ...row, intent }))
      )
    )
  )

const criteriaOf = (taskId: string) =>
  Effect.flatMap(KitmanDb, db =>
    db.select({ criteria: tasks.acceptanceCriteriaJson }).from(tasks).where(eq(tasks.id, taskId))
  ).pipe(Effect.map(([row]) => row?.criteria))

const briefOf = (runId: string) => Effect.flatMap(KitmanDb, db => intentBriefIn(db, runId))

const amend = (runId: string, goal: string) =>
  Effect.flatMap(KitmanDb, db =>
    Effect.flatMap(Intents, intents =>
      intents.amend({
        runId,
        amendment: { kind: 'set_goal', goal },
        author: { actorType: 'human', actorId: ada },
        userId: ada
      })
    ).pipe(Effect.provide(intentsOn(db)))
  )

const leaseOf = (runId: string) =>
  Effect.gen(function* () {
    const store = yield* ProgramRunStore

    for (let tries = 0; tries < 40; tries++) {
      const claimed = yield* store.claimOrchestration({
        workspaceId,
        teamIds: [team.id],
        runnerId,
        runnerReplicaId: replica,
        capacitySlot: 'slot-1',
        idempotencyKey: createId(),
        leaseDurationSeconds: 60
      })

      if (claimed === undefined) yield* Effect.sleep('50 millis')
      else if (claimed.runId === runId)
        return {
          workUnitId: claimed.id,
          leaseOwnerId: claimed.lease.leaseOwnerId,
          runnerReplicaId: claimed.lease.runnerReplicaId,
          leaseId: claimed.lease.leaseId,
          attempt: claimed.lease.attempt,
          fencingToken: claimed.lease.fencingToken,
          capacitySlot: claimed.lease.capacitySlot
        } satisfies ProgramLease
      else
        yield* store.suspend({
          workUnitId: claimed.id,
          leaseOwnerId: claimed.lease.leaseOwnerId,
          runnerReplicaId: claimed.lease.runnerReplicaId,
          leaseId: claimed.lease.leaseId,
          attempt: claimed.lease.attempt,
          fencingToken: claimed.lease.fencingToken,
          capacitySlot: claimed.lease.capacitySlot
        })
    }

    return yield* Effect.die(`no Work Unit for ${runId}`)
  })

/**
 * Gives the Task the milestone a completed Run gives it, so the finish leaves it where it is: a finish and an edit that
 * both write the Task conflict on its revision, which is no part of this.
 */
const completedAlready = (taskId: string) =>
  Effect.flatMap(TaskProgress, progress =>
    progress.applyMilestone({
      taskId: TaskId.make(taskId),
      milestone: 'completed',
      source: { kind: 'run', id: createId() }
    })
  )

/** The final Judgement's recorded Intent version and the prompt its judge StepAttempt was launched with. */
const finalJudgementOf = (runId: string) =>
  Effect.flatMap(KitmanDb, db =>
    db
      .select({
        intentVersion: runJudgements.intentVersion,
        status: runJudgements.status,
        launch: stepAttempts.launchJson
      })
      .from(runJudgements)
      .leftJoin(stepAttempts, eq(stepAttempts.id, runJudgements.stepAttemptId))
      .where(eq(runJudgements.runId, runId))
  ).pipe(
    Effect.map(([row]) => ({
      intentVersion: row?.intentVersion,
      status: row?.status,
      prompt: row?.launch?.prompt ?? ''
    }))
  )

const backendPid = Effect.flatMap(KitmanDb, db =>
  db.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
).pipe(Effect.map(result => Number(result.rows[0]?.pid)))

/** Waits until a session is blocked by backend `pid`. */
const blockedBy = (pid: number) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      db.execute<{ blocked: boolean }>(
        sql`select exists (select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))) as blocked`
      )
    )
  ).pipe(
    Effect.map(result => result.rows[0]?.blocked === true),
    Effect.repeat({ until: blocked => blocked, schedule: Schedule.spaced('20 millis') }),
    Effect.timeoutOrElse({ duration: '10 seconds', orElse: () => Effect.die(`nothing waited for backend ${pid}`) })
  )

/**
 * Runs `first` in a transaction held open after it, starts `second` once `first` ran, waits until `second` is blocked by
 * that transaction, then commits it.
 */
const holdThen = <A, B, E1, E2>(
  first: Effect.Effect<A, E1, ManagedRuntime.ManagedRuntime.Services<typeof runtime>>,
  second: Effect.Effect<B, E2, ManagedRuntime.ManagedRuntime.Services<typeof runtime>>
) =>
  Effect.gen(function* () {
    const ran = yield* Deferred.make<number>()
    const commit = yield* Deferred.make<void>()

    const holding = yield* Effect.forkChild(
      run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(() =>
            Effect.gen(function* () {
              const pid = yield* backendPid
              const result = yield* first
              yield* Deferred.succeed(ran, pid)
              yield* Deferred.await(commit)

              return result
            })
          )
        )
      )
    )

    const pid = yield* Deferred.await(ran)
    const waiting = yield* Effect.forkChild(run(Effect.exit(second)))

    yield* blockedBy(pid)
    yield* Deferred.succeed(commit, undefined)

    return { first: yield* Fiber.join(holding), second: yield* Fiber.join(waiting) }
  })

const doneWhenOf = (intent: Intent) => intent.doneWhen

contract('A Run’s Intent follows its Task’s acceptance criteria on Postgres', () => {
  beforeAll(() => runtime.runPromise(seed).then(seeded => void (team = seeded)))

  afterAll(() => runtime.dispose())

  it.live('adds one version holding the new list, authored by the editor, and keeps an amended goal', () =>
    Effect.gen(function* () {
      const task = yield* run(newTask)
      const admitted = yield* run(admit(task.id))

      yield* run(amend(admitted.id, 'People sign in with SSO'))
      yield* run(editCriteria(task.id, ['Login works', '  ', ' SSO works ']))

      const versions = yield* run(versionsOf(admitted.id))

      expect(versions.map(version => version.version)).toEqual([1, 2, 3])
      expect(versions[2]).toMatchObject({
        change: 'Acceptance criteria changed on the Task',
        author: ada,
        intent: { ...versions[1]?.intent, version: 3, doneWhen: after }
      })

      const brief = yield* run(briefOf(admitted.id))

      expect(brief).toContain('People sign in with SSO')
      expect(brief).toContain('- SSO works')
      expect(brief).not.toContain('Logout works')

      yield* run(editCriteria(task.id, [' Login works', 'SSO works  ', '']))

      expect(yield* run(versionsOf(admitted.id))).toHaveLength(3)

      yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(admitted.id)))
    })
  )

  it.live('adds no version to a settled, closed or Child Run, or to a Run of a Loop that declares its goal', () =>
    Effect.gen(function* () {
      const task = yield* run(newTask)
      const settled = yield* run(admit(task.id))
      const closed = yield* run(admit(task.id))
      const going = yield* run(admit(task.id))
      const child = yield* run(admit(task.id, 'build', going.id))
      const declares = yield* run(admit(task.id, 'release'))
      const predates = yield* run(admit(task.id, 'predates'))

      yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(settled.id)))
      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.close({ runId: closed.id, closedByUserId: ada, kind: 'abandoned' })
        )
      )
      yield* run(editCriteria(task.id, after))

      for (const unchanged of [settled, closed, child, declares, predates])
        expect(yield* run(versionsOf(unchanged.id))).toHaveLength(1)

      expect((yield* run(versionsOf(going.id))).map(version => doneWhenOf(version.intent))).toEqual([before, after])

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          Effect.all([store.stop(going.id), store.stop(declares.id), store.stop(predates.id)])
        )
      )
    })
  )

  it.live('gives each going Run on the Task its own version', () =>
    Effect.gen(function* () {
      const task = yield* run(newTask)
      const first = yield* run(admit(task.id))
      const second = yield* run(admit(task.id))

      yield* run(editCriteria(task.id, after))

      for (const going of [first, second]) {
        expect((yield* run(versionsOf(going.id))).map(version => version.version)).toEqual([1, 2])
        yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(going.id)))
      }
    })
  )

  describe('an edit and the end of its Run', () => {
    it.live('a finish waits for an edit holding the lock, and judges the edit’s version', () =>
      Effect.gen(function* () {
        const task = yield* run(newTask)
        const admitted = yield* run(admit(task.id))
        const lease = yield* run(leaseOf(admitted.id))
        yield* run(completedAlready(task.id))

        const { second } = yield* holdThen(
          editCriteria(task.id, after),
          Effect.flatMap(ProgramRunStore, store => store.finish(lease, { status: 'completed', output: { done: true } }))
        )

        expect(second._tag).toBe('Success')
        expect((yield* run(versionsOf(admitted.id))).map(version => doneWhenOf(version.intent))).toEqual([
          before,
          after
        ])

        const judgement = yield* run(finalJudgementOf(admitted.id))

        expect(judgement).toMatchObject({ intentVersion: 2, status: 'running' })
        expect(judgement.prompt).toContain('SSO works')
        expect(judgement.prompt).not.toContain('Logout works')
      })
    )

    it.live('an edit that waits for a finish holding the lock is saved and adds no version', () =>
      Effect.gen(function* () {
        const task = yield* run(newTask)
        const admitted = yield* run(admit(task.id))
        const lease = yield* run(leaseOf(admitted.id))
        yield* run(completedAlready(task.id))

        const { second } = yield* holdThen(
          Effect.flatMap(ProgramRunStore, store =>
            store.finish(lease, { status: 'completed', output: { done: true } })
          ),
          editCriteria(task.id, after)
        )

        expect(second._tag).toBe('Success')
        expect(yield* run(criteriaOf(task.id))).toEqual(after)
        expect(yield* run(versionsOf(admitted.id))).toHaveLength(1)

        const judgement = yield* run(finalJudgementOf(admitted.id))

        expect(judgement).toMatchObject({ intentVersion: 1, status: 'running' })
        expect(judgement.prompt).toContain('Logout works')
        expect(judgement.prompt).not.toContain('SSO works')
      })
    )

    const stop = (runId: string) => Effect.flatMap(ProgramRunStore, store => store.stop(runId))

    const close = (runId: string) =>
      Effect.flatMap(ProgramRunStore, store => store.close({ runId, closedByUserId: ada, kind: 'abandoned' }))

    for (const [name, end] of [
      ['stop', stop],
      ['close', close]
    ] as const) {
      it.live(`a ${name} waits for an edit holding the lock, and the edit's version stands`, () =>
        Effect.gen(function* () {
          const task = yield* run(newTask)
          const admitted = yield* run(admit(task.id))

          const { second } = yield* holdThen(editCriteria(task.id, after), end(admitted.id))

          expect(second._tag).toBe('Success')
          expect((yield* run(versionsOf(admitted.id))).map(version => doneWhenOf(version.intent))).toEqual([
            before,
            after
          ])
        })
      )

      it.live(`an edit that waits for a ${name} holding the lock is saved and adds no version`, () =>
        Effect.gen(function* () {
          const task = yield* run(newTask)
          const admitted = yield* run(admit(task.id))

          const { second } = yield* holdThen(end(admitted.id), editCriteria(task.id, after))

          expect(second._tag).toBe('Success')
          expect(yield* run(criteriaOf(task.id))).toEqual(after)
          expect(yield* run(versionsOf(admitted.id))).toHaveLength(1)
        })
      )
    }

    it.live('refuses an amendment that waited for a stop holding the lock', () =>
      Effect.gen(function* () {
        const task = yield* run(newTask)
        const admitted = yield* run(admit(task.id))

        const { second } = yield* holdThen(stop(admitted.id), amend(admitted.id, 'Too late'))

        expect(Exit.isFailure(second) ? Cause.pretty(second.cause) : 'succeeded').toContain('IntentNotAmendable')
        expect(yield* run(versionsOf(admitted.id))).toHaveLength(1)
      })
    )

    it.live('appends an amendment that waited for an edit holding the lock after the edit’s version', () =>
      Effect.gen(function* () {
        const task = yield* run(newTask)
        const admitted = yield* run(admit(task.id))

        const { second } = yield* holdThen(editCriteria(task.id, after), amend(admitted.id, 'People sign in with SSO'))

        expect(second._tag).toBe('Success')

        const versions = yield* run(versionsOf(admitted.id))

        expect(versions.map(version => [version.version, version.change])).toEqual([
          [1, 'Seeded'],
          [2, 'Acceptance criteria changed on the Task'],
          [3, 'Set the goal']
        ])
        expect(versions[2]?.intent).toMatchObject({ goal: 'People sign in with SSO', doneWhen: after })

        yield* run(stop(admitted.id))
      })
    )
  })
})
