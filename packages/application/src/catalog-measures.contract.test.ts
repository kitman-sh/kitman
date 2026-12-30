import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  changeRequests,
  changeRequestTasks,
  events,
  members,
  organizations,
  releaseCommits,
  releases,
  repoBindings,
  runnerReplicas,
  runs,
  runners,
  scheduleVersions,
  taskReleases,
  users,
  visionMeasures,
  visionMeasureValues
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import {
  CatalogMeasures,
  MissionCommands,
  TaskCommands,
  TeamCommands,
  VisionCommands,
  VisionMeasures
} from '@kitman/tasks/application'
import {
  MeasureScheduleInvalid,
  UserId,
  VisionId,
  type Actor,
  type CatalogMeasureKey,
  type TaskId
} from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Path from 'effect/Path'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { ApplicationError } from './errors'
import { eventSeenIn } from './event-audience'
import { EventService, occurrenceFromRow } from './event.service'
import { MeasureSchedulesLive } from './measure-schedules'
import { makeLocalObjectStorage, ObjectStorage } from './object-storage'
import { groundsMeasures } from './program-run/pm-proposals'
import { admitIn, ProgramRunStore, ProgramRunStoreLive, type ProgramLease } from './program-run.store'
import { ScheduleDispatcherLive } from './schedule-dispatcher'
import { ScheduleHost, ScheduleHostLive } from './schedule-host'
import { publishScheduleVersion } from './schedule-version.store'
import { TaskEventAdmissionLive } from './task-events'
import { settleTaskReleasesIn } from './task-releases'
import { VisionEventAdmissionLive } from './vision-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const workspaceId = `catalog-app-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const notifications = NotificationsPgLive.pipe(Layer.provide(client))

const ports = Layer.mergeAll(TaskEventAdmissionLive, VisionEventAdmissionLive, MeasureSchedulesLive).pipe(
  Layer.provide(Layer.merge(database, notifications))
)

const tasks = TasksLive.pipe(Layer.provide(ports))

const objects = Layer.effect(ObjectStorage)(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-catalog-measures-' })

    return makeLocalObjectStorage(fs, yield* Path.Path, { baseUrl: 'http://localhost:3000', rootDir, maxBytes: 1024 })
  })
).pipe(Layer.provide(BunServices.layer))

const host = ScheduleHostLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      database,
      tasks,
      ScheduleDispatcherLive.pipe(Layer.provide(database)),
      Layer.succeed(EventService, EventService.of({ ingest: () => Effect.die('A measure Schedule starts no Run') }))
    )
  )
)

const runtime = ManagedRuntime.make(
  Layer.mergeAll(Layer.provideMerge(ProgramRunStoreLive, Layer.mergeAll(database, tasks, objects)), host).pipe(
    Layer.provideMerge(client)
  )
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
  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(`${workspaceId}:build`, 'hex'),
    loopSlug: 'build',
    manifest: {
      id: 'build',
      capabilities: ['agent_work'],
      checkout: 'none',
      input: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] }
    },
    bundle: 'build'
  })

  const teams = yield* TeamCommands
  const team = yield* teams.createFirstTeam({ workspaceId, name: 'Builders', member: ada, actor })
  const hidden = yield* teams.create({ workspaceId, name: 'Hidden', creator: ada, actor })

  yield* teams.setVisibility({ workspaceId, teamId: hidden.id, visibility: 'private', actor })

  return { team, hidden }
})

let seeded: Effect.Success<typeof seed>

/** An active public Vision with a public Mission and a private one, each linked to it. */
const vision = (name: string) =>
  Effect.gen(function* () {
    const visions = yield* VisionCommands
    const missions = yield* MissionCommands
    const made = yield* visions.create({ workspaceId, name, status: 'active', actor })
    const open = yield* missions.create({ workspaceId, name: `${name} open`, actor })
    const secret = yield* missions.create({ workspaceId, name: `${name} secret`, actor })

    yield* missions.update({ workspaceId, projectId: secret.id, visibility: 'private', actor })

    for (const mission of [open, secret])
      yield* visions.linkProject({ workspaceId, visionId: made.id, projectId: mission.id, actor })

    return { visionId: made.id, missionId: open.id, secretId: secret.id }
  })

type Space = Effect.Success<ReturnType<typeof vision>>

const measureOf = (space: Space, source: CatalogMeasureKey) =>
  Effect.flatMap(VisionMeasures, measures =>
    measures.add({
      workspaceId,
      visionId: space.visionId,
      actor,
      name: source,
      target: source === 'build_finish_rate' ? 90 : 1,
      source
    })
  )

const valuesOf = (space: Space, measureId: string) =>
  Effect.map(
    Effect.flatMap(VisionMeasures, measures => measures.list({ workspaceId, visionId: space.visionId })),
    list => list.items.find(item => item.id === measureId)?.values.map(value => value.value) ?? []
  )

const movedOf = (measureId: string) =>
  Effect.flatMap(KitmanDb, db =>
    db
      .select({ data: events.payloadJson })
      .from(events)
      .where(
        and(
          eq(events.workspaceId, workspaceId),
          eq(events.eventType, 'vision.measure_moved'),
          sql`${events.payloadJson} ->> 'measureId' = ${measureId}`
        )
      )
  ).pipe(Effect.map(rows => rows.map(row => row.data)))

const taskIn = (missionId: string, teamId = seeded.team.id) =>
  Effect.flatMap(TaskCommands, commands =>
    commands.create({
      workspaceId,
      teamId,
      title: 'Work',
      origin: { kind: 'manual' },
      // SAFETY: the id is a Mission this test created.
      projectId: missionId as never,
      actor
    })
  )

const admit = (taskId: string, teamId = seeded.team.id) =>
  Effect.flatMap(KitmanDb, db =>
    db.transaction(tx =>
      admitIn(tx, {
        workspaceId,
        teamId,
        loop: 'build',
        input: { taskId },
        taskId,
        actor: { actorType: 'human', actorId: ada },
        requestedByUserId: ada
      })
    )
  )

const leaseOf = (runId: string) =>
  Effect.gen(function* () {
    const store = yield* ProgramRunStore

    for (let tries = 0; tries < 40; tries++) {
      const claimed = yield* store.claimOrchestration({
        workspaceId,
        teamIds: [seeded.team.id, seeded.hidden.id],
        runnerId,
        runnerReplicaId: replica,
        capacitySlot: 'slot-1',
        idempotencyKey: createId(),
        leaseDurationSeconds: 60
      })

      if (claimed === undefined) {
        yield* Effect.sleep('50 millis')
        continue
      }

      const lease: ProgramLease = {
        workUnitId: claimed.id,
        leaseOwnerId: claimed.lease.leaseOwnerId,
        runnerReplicaId: claimed.lease.runnerReplicaId,
        leaseId: claimed.lease.leaseId,
        attempt: claimed.lease.attempt,
        fencingToken: claimed.lease.fencingToken,
        capacitySlot: claimed.lease.capacitySlot
      }

      if (claimed.runId === runId) return lease

      yield* store.suspend(lease)
    }

    return yield* Effect.die(`no Work Unit for ${runId}`)
  })

/** A Build of the Task that the Runner settles as `outcome` says. */
const build = (taskId: string, outcome: 'succeeded' | 'partial' | 'failed', teamId = seeded.team.id) =>
  Effect.gen(function* () {
    const admitted = yield* run(admit(taskId, teamId))
    const lease = yield* run(leaseOf(admitted.id))

    yield* run(
      Effect.flatMap(ProgramRunStore, store =>
        store.finish(
          lease,
          outcome === 'failed'
            ? { status: 'failed', failureSummary: 'The checks failed' }
            : { status: 'completed', output: outcome === 'partial' ? { unsettled: ['The docs'] } : {} }
        )
      )
    )
  })

/** A repository, and a merged ChangeRequest of it linked to the Task. */
const merged = (taskId: string) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const repoBindingId = createId()
    const changeRequestId = createId()
    const revision = createId()

    yield* db.insert(repoBindings).values({
      id: repoBindingId,
      workspaceId,
      provider: 'gitlab',
      host: 'gitlab.example.com',
      owner: 'acme',
      name: repoBindingId,
      defaultTargetBranch: 'main'
    })
    yield* db.insert(changeRequests).values({
      id: changeRequestId,
      workspaceId,
      repoBindingId,
      provider: 'gitlab',
      host: 'gitlab.example.com',
      owner: 'acme',
      repositoryName: repoBindingId,
      providerRepositoryId: '1',
      url: `https://gitlab.example.com/acme/${repoBindingId}/-/merge_requests/1`,
      externalId: '1',
      title: 'Work',
      sourceBranch: 'work',
      targetBranch: 'main',
      status: 'merged',
      mergeRevision: revision,
      lastObservedAt: toDate(wallClockMillis()),
      createdByActorType: 'human',
      createdByActorId: ada
    })
    yield* db.insert(changeRequestTasks).values({
      changeRequestId,
      taskId,
      workspaceId,
      linkedByActorType: 'human',
      linkedByActorId: ada
    })

    return { taskId, repoBindingId, changeRequestId, revision }
  })

type Merged = Effect.Success<ReturnType<typeof merged>>

/** Publishes a Release that contains the change, by the forge's clock `ahead` milliseconds ahead of Kitman's. */
const publish = (
  { taskId, repoBindingId, revision }: Merged,
  { version = '1.0.0', prerelease = false, ahead = 0 } = {}
) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const releaseId = createId()
    const publishedAt = toDate(wallClockMillis() + ahead)

    yield* db.insert(releases).values({
      id: releaseId,
      workspaceId,
      repoBindingId,
      tag: `v${version}`,
      version,
      prerelease,
      source: 'forge',
      publishedAt
    })
    yield* db.insert(releaseCommits).values({ releaseId, revision })
    yield* db.transaction(tx => settleTaskReleasesIn(tx, [taskId]))

    return { releaseId, publishedAt }
  })

/** A Task released when a full Release contains the revision its merged ChangeRequest left. */
const shipped = (taskId: string) =>
  Effect.gen(function* () {
    const change = yield* merged(taskId)

    yield* publish(change)

    return change.changeRequestId
  })

const releasesOf = (taskId: string) =>
  Effect.flatMap(KitmanDb, db => db.select().from(taskReleases).where(eq(taskReleases.taskId, taskId)))

const reverted = (taskId: string, changeRequestId: string) =>
  Effect.flatMap(KitmanDb, db =>
    db.transaction(tx =>
      Effect.andThen(
        tx
          .update(changeRequests)
          .set({ revertedAt: toDate(wallClockMillis()) })
          .where(eq(changeRequests.id, changeRequestId)),
        settleTaskReleasesIn(tx, [taskId])
      )
    )
  )

contract('Catalog measures from Kitman’s own facts on Postgres', () => {
  beforeAll(() => runtime.runPromise(seed).then(made => void (seeded = made)))

  afterAll(() => runtime.dispose())

  it.live('records build_finish_rate when a Build settles, from succeeded and failed Builds alone', () =>
    Effect.gen(function* () {
      const space = yield* run(vision('Builds'))
      const rate = yield* run(measureOf(space, 'build_finish_rate'))
      const work = yield* run(taskIn(space.missionId))

      yield* build(work.id, 'succeeded')
      yield* build(work.id, 'partial')
      yield* build(work.id, 'failed')

      expect(yield* run(valuesOf(space, rate.id))).toEqual([100, 50])
      expect(yield* run(movedOf(rate.id))).toEqual([
        expect.objectContaining({ previous: 100, value: 50, moved: 'away', onTarget: false })
      ])
    })
  )

  it.live('records the first build_finish_rate on a succeeded or failed Build, not a partial or stopped one', () =>
    Effect.gen(function* () {
      for (const { outcome, value } of [
        { outcome: 'succeeded', value: 100 },
        { outcome: 'failed', value: 0 }
      ] as const) {
        const space = yield* run(vision(`First ${outcome}`))
        const rate = yield* run(measureOf(space, 'build_finish_rate'))
        const work = yield* run(taskIn(space.missionId))

        yield* build(work.id, 'partial')

        const stopping = yield* run(admit(work.id))

        yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(stopping.id, 'Not needed')))
        expect(yield* run(valuesOf(space, rate.id))).toEqual([])

        yield* build(work.id, outcome)
        expect(yield* run(valuesOf(space, rate.id))).toEqual([value])
      }
    })
  )

  it.live('tells a measure no change has reached yet from one that should have a value', () =>
    Effect.gen(function* () {
      const space = yield* run(vision('Awaited'))
      const rate = yield* run(measureOf(space, 'build_finish_rate'))
      const lead = yield* run(measureOf(space, 'task_lead_time'))
      const work = yield* run(taskIn(space.missionId))

      const awaited = run(
        Effect.flatMap(CatalogMeasures, measures => measures.awaited(space.visionId)).pipe(
          Effect.map(reasons => Object.fromEntries(reasons))
        )
      )

      expect(yield* awaited).toEqual({ [rate.id]: { reason: 'no_change' }, [lead.id]: { reason: 'no_change' } })

      yield* build(work.id, 'succeeded')

      expect(yield* awaited).toEqual({ [lead.id]: { reason: 'no_change' } })

      // As if Kitman had missed the Build's end.
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.andThen(
            db.delete(visionMeasureValues).where(eq(visionMeasureValues.measureId, rate.id)),
            db.update(visionMeasures).set({ valueCount: 0 }).where(eq(visionMeasures.id, rate.id))
          )
        )
      )

      expect(yield* awaited).toEqual({
        [rate.id]: {
          reason: 'overdue',
          overdueReason:
            "A finished Build of a Task in this Vision's visible Missions fell in the window, so a value should have been recorded."
        },
        [lead.id]: { reason: 'no_change' }
      })
    })
  )

  it.live('tells the PM and the Vision’s readers alike what each measure counts and why one has no value', () =>
    Effect.gen(function* () {
      const space = yield* run(vision('Grounds'))
      const measures = yield* run(VisionMeasures)
      const of = { workspaceId, visionId: space.visionId, actor }
      const schedule = { cron: '0 * * * *', timezone: 'UTC' }
      const people = { unit: 'people', direction: 'up', target: 10 } as const

      const add = (name: string, source: CatalogMeasureKey) => run(measures.add({ ...of, name, target: 1, source }))

      const lose = (measureId: string) =>
        run(
          Effect.flatMap(KitmanDb, db =>
            Effect.andThen(
              db.delete(visionMeasureValues).where(eq(visionMeasureValues.measureId, measureId)),
              db.update(visionMeasures).set({ valueCount: 0 }).where(eq(visionMeasures.id, measureId))
            )
          )
        )

      const grounds = run(
        Effect.flatMap(KitmanDb, db => db.transaction(tx => groundsMeasures(tx, space.visionId))).pipe(
          Effect.map(found =>
            found.map(({ name, counts, noValue, overdueReason }) => ({ name, counts, noValue, overdueReason }))
          )
        )
      )

      const listed = run(
        measures
          .list(of)
          .pipe(
            Effect.map(({ items }) =>
              items.map(({ name, counts, noValue, overdueReason }) => ({ name, counts, noValue, overdueReason }))
            )
          )
      )

      const hidden = yield* add('Hidden', 'open_bugs')
      const missedBugs = yield* add('Missed bugs', 'open_bugs')
      const missedRelease = yield* add('Missed release', 'released_tasks')
      const work = yield* run(taskIn(space.missionId))

      yield* run(shipped(work.id))

      // Added after the only release, so nothing it counts has happened since.
      const missedZero = yield* add('Missed zero', 'released_tasks')

      yield* run(taskIn(space.missionId))

      for (const missed of [missedBugs, missedRelease, missedZero]) yield* lose(missed.id)

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(visionMeasureValues)
            .set({ sources: [{ kind: 'mission', id: space.secretId, private: true }] })
            .where(eq(visionMeasureValues.measureId, hidden.id))
        )
      )

      yield* add('Unchanged', 'task_lead_time')

      const awaiting = yield* add('Awaiting', 'build_finish_rate')

      yield* run(measures.update({ ...of, measureId: awaiting.id, record: schedule }))
      yield* run(measures.add({ ...of, ...people, name: 'Unrecorded' }))

      const recorded = yield* run(measures.add({ ...of, ...people, name: 'Recorded' }))

      yield* run(measures.record({ ...of, measureId: recorded.id, value: 3 }))

      const handled = 'Kitman handled a change or Schedule fire for this measure, but recorded no value.'
      const openBugs = "Open Bug Tasks in this Vision's visible Missions (ignores window)."

      const releasedTasks =
        "Tasks in this Vision's visible Missions shipped in a full Release in window (excluding prereleases) once every linked merged ChangeRequest is released."

      const expected = [
        { name: 'Hidden', counts: openBugs, noValue: 'hidden' },
        { name: 'Missed bugs', counts: openBugs, noValue: 'overdue', overdueReason: handled },
        {
          name: 'Missed release',
          counts: releasedTasks,
          noValue: 'overdue',
          overdueReason:
            "A full Release of a Task in this Vision's visible Missions fell in the window, so a value should have been recorded."
        },
        { name: 'Missed zero', counts: releasedTasks, noValue: 'overdue', overdueReason: handled },
        {
          name: 'Unchanged',
          counts:
            "Median hours from latest pickup move to completion for Tasks in this Vision's visible Missions completed in window.",
          noValue: 'no_change'
        },
        {
          name: 'Awaiting',
          counts:
            "Succeeded vs failed Builds of Tasks in this Vision's visible Missions in window (excluding partial and stopped Builds).",
          noValue: 'awaiting_schedule'
        },
        { name: 'Unrecorded', noValue: 'unrecorded' },
        { name: 'Recorded' }
      ]

      expect(yield* grounds).toEqual(expected)
      expect(yield* listed).toEqual(expected)
    })
  )

  it.live('records nothing for a Build in a private Mission, or run in a private Team, of a public Vision', () =>
    Effect.gen(function* () {
      const space = yield* run(vision('Hidden builds'))
      const rate = yield* run(measureOf(space, 'build_finish_rate'))
      const work = yield* run(taskIn(space.missionId))

      yield* build(work.id, 'succeeded')

      const secret = yield* run(taskIn(space.secretId))
      const moved = yield* run(taskIn(space.missionId, seeded.hidden.id))

      yield* build(secret.id, 'failed')

      // The Task left the private Team; the Build it ran there did not.
      const admitted = yield* run(admit(moved.id, seeded.hidden.id))
      const lease = yield* run(leaseOf(admitted.id))

      yield* run(
        Effect.flatMap(TaskCommands, commands =>
          // SAFETY: the id is a Task this test created.
          commands.moveToTeam({ workspaceId, taskId: moved.id as TaskId, teamId: seeded.team.id, actor })
        )
      )
      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.finish(lease, { status: 'failed', failureSummary: 'The checks failed' })
        )
      )

      expect(yield* run(valuesOf(space, rate.id))).toEqual([100])
      expect(yield* run(movedOf(rate.id))).toEqual([])
    })
  )

  it.live('records released_tasks when a task_releases row is written or reverted, in the Mission it records', () =>
    Effect.gen(function* () {
      const space = yield* run(vision('Releases'))
      const released = yield* run(measureOf(space, 'released_tasks'))
      const work = yield* run(taskIn(space.missionId))
      const changeRequestId = yield* run(shipped(work.id))
      const other = yield* run(vision('Elsewhere'))

      // The release stays with the Mission it was in when its Task moved on.
      yield* run(
        Effect.flatMap(TaskCommands, commands =>
          // SAFETY: the id is a Mission this test created.
          commands.plan({ workspaceId, taskId: work.id, projectId: other.missionId as never, actor })
        )
      )
      yield* run(reverted(work.id, changeRequestId))

      expect(yield* run(valuesOf(space, released.id))).toEqual([0, 1, 0])
      // SAFETY: vision.measure_moved payloads carry the recorded value.
      expect((yield* run(movedOf(released.id))).map(event => (event as { value: number }).value)).toEqual([1, 0])
    })
  )

  it.live('counts a Release the forge dates ahead of Kitman from when Kitman reads it, and its revert after that', () =>
    Effect.gen(function* () {
      const space = yield* run(vision('Ahead'))
      const released = yield* run(measureOf(space, 'released_tasks'))
      const work = yield* run(taskIn(space.missionId))
      const change = yield* run(merged(work.id))
      const { releaseId, publishedAt } = yield* run(publish(change, { ahead: 5000 }))
      const readBy = wallClockMillis()

      expect(yield* run(valuesOf(space, released.id))).toEqual([0, 1])

      const [row] = yield* run(releasesOf(work.id))

      expect(row?.releasedAt.getTime()).toBeLessThanOrEqual(readBy)

      const [kept] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.select({ publishedAt: releases.publishedAt }).from(releases).where(eq(releases.id, releaseId))
        )
      )

      expect(kept?.publishedAt).toEqual(publishedAt)

      yield* Effect.sleep('1 second')
      yield* run(reverted(work.id, change.changeRequestId))
      expect(wallClockMillis()).toBeLessThan(publishedAt.getTime())

      const { items } = yield* run(
        Effect.flatMap(VisionMeasures, measures => measures.list({ workspaceId, visionId: space.visionId }))
      )

      const measure = items.find(item => item.id === released.id)

      expect(measure?.values.map(({ value }) => value)).toEqual([0, 1, 0])
      expect(measure?.latest?.value).toBe(0)

      for (const { at, recordedAt } of measure?.values ?? [])
        expect(Date.parse(at)).toBeLessThanOrEqual(Date.parse(recordedAt))
    })
  )

  it.live('dates a Task to the earlier of two Releases the forge dates ahead, whichever Kitman reads first', () =>
    Effect.gen(function* () {
      const space = yield* run(vision('Ahead twice'))
      const work = yield* run(taskIn(space.missionId))
      const change = yield* run(merged(work.id))

      yield* run(publish(change, { version: '1.0.1', ahead: 60_000 }))
      yield* run(publish(change, { version: '1.0.0', ahead: 30_000 }))

      const readBy = wallClockMillis()
      const rows = yield* run(releasesOf(work.id))

      expect(rows.map(row => row.releaseTag)).toEqual(['v1.0.0'])
      expect(rows[0]?.releasedAt.getTime()).toBeLessThanOrEqual(readBy)
    })
  )

  it.live('counts no Task a prerelease contains, or one of whose merged ChangeRequests no full Release does', () =>
    Effect.gen(function* () {
      const space = yield* run(vision('Unreleased'))
      const work = yield* run(taskIn(space.missionId))
      const halfway = yield* run(taskIn(space.missionId))
      const released = yield* run(measureOf(space, 'released_tasks'))
      const change = yield* run(merged(work.id))

      yield* run(publish(change, { version: '1.0.0-rc.1', prerelease: true }))

      const first = yield* run(merged(halfway.id))
      const second = yield* run(merged(halfway.id))

      yield* run(publish(first))

      expect([...(yield* run(releasesOf(work.id))), ...(yield* run(releasesOf(halfway.id)))]).toEqual([])
      expect(yield* run(valuesOf(space, released.id))).toEqual([])

      yield* run(publish(change))
      yield* run(publish(second))
      expect(yield* run(valuesOf(space, released.id))).toEqual([1, 2])
    })
  )

  it.live('records on each fire of the recording Schedule its owner set, while it is the current one', () =>
    Effect.gen(function* () {
      const space = yield* run(vision('Scheduled'))
      const measures = yield* run(VisionMeasures)
      const of = { workspaceId, visionId: space.visionId, actor }
      const released = yield* run(measureOf(space, 'released_tasks'))
      const broken = yield* run(measureOf(space, 'open_bugs'))
      const work = yield* run(taskIn(space.missionId))

      const set = yield* run(
        measures.update({
          ...of,
          measureId: released.id,
          window: { seconds: 3600 },
          record: { cron: '0 * * * *', timezone: 'UTC' }
        })
      )

      const scheduleId = set.record !== undefined && set.record !== 'auto' ? set.record.scheduleId : ''

      // A Schedule kept before its time zone was checked cannot stop the others firing.
      const brokenId = `00000000-${createId()}`

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.andThen(
            db.insert(scheduleVersions).values({
              id: createId(),
              scheduleId: brokenId,
              workspaceId,
              version: 1,
              status: 'published',
              timezone: 'Mars/Olympus',
              ruleJson: { cron: '0 * * * *' },
              misfirePolicy: 'fire_once',
              overlapPolicy: 'allow',
              maxCatchUp: 1,
              definitionDigest: digestSha256(brokenId, 'hex'),
              createdByActorType: 'human',
              createdByActorId: ada,
              createdAt: toDate(wallClockMillis()),
              publishedAt: toDate(wallClockMillis())
            }),
            db.update(visionMeasures).set({ recordScheduleId: brokenId }).where(eq(visionMeasures.id, broken.id))
          )
        )
      )

      yield* run(shipped(work.id))

      const hour = 3_600_000
      const nextHour = Math.ceil(wallClockMillis() / hour) * hour

      const tick = (after: number) =>
        run(
          Effect.flatMap(ScheduleHost, scheduled => {
            const at = toDate(nextHour + after).toISOString()

            return scheduled.tick({ now: at, receivedAt: at, workspaceId })
          })
        )

      yield* tick(30_000)
      yield* tick(40_000)
      yield* tick(hour + 30_000)

      const fired = yield* run(valuesOf(space, released.id))

      expect(fired.slice(-2)).toEqual([1, 0])

      // A version replaced since the fire was read records nothing.
      const [stale] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ id: scheduleVersions.id })
            .from(scheduleVersions)
            .where(eq(scheduleVersions.scheduleId, scheduleId))
        )
      )

      yield* run(measures.update({ ...of, measureId: released.id, record: { cron: '30 * * * *', timezone: 'UTC' } }))
      // As at the first fire it would count the release, unlike the newest value.
      yield* run(
        Effect.flatMap(CatalogMeasures, catalog =>
          catalog.recordScheduled({ scheduleId, versionId: stale?.id ?? '', fireKey: 'stale', at: toDate(nextHour) })
        )
      )

      expect(yield* run(valuesOf(space, released.id))).toEqual(fired)
    })
  )

  it.live('refuses a recording Schedule out of range, and a Loop’s Schedule published over one', () =>
    Effect.gen(function* () {
      const space = yield* run(vision('Guarded'))
      const measures = yield* run(VisionMeasures)
      const released = yield* run(measureOf(space, 'released_tasks'))

      const set = yield* run(
        measures.update({
          workspaceId,
          visionId: VisionId.make(space.visionId),
          actor,
          measureId: released.id,
          record: { cron: '0 * * * *', timezone: 'UTC' }
        })
      )

      const scheduleId = set.record !== undefined && set.record !== 'auto' ? set.record.scheduleId : ''

      const refused = yield* run(
        Effect.flip(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              publishScheduleVersion(tx, {
                scheduleId,
                workspaceId,
                teamId: seeded.team.id,
                loopId: 'build',
                timezone: 'UTC',
                rule: { cron: '0 0 * * *' },
                misfirePolicy: 'fire_once',
                overlapPolicy: 'allow',
                maxCatchUp: 1,
                actor: { actorType: 'human', actorId: ada }
              })
            )
          )
        )
      )

      expect(refused).toBeInstanceOf(ApplicationError)
      expect(refused).toMatchObject({ code: 'schedule_scope_mismatch' })

      for (const record of [
        { cron: '61 * * * *', timezone: 'UTC' },
        { cron: '0 * * * *', timezone: 'Mars/Olympus' }
      ])
        expect(
          yield* run(
            Effect.flip(
              measures.update({
                workspaceId,
                visionId: VisionId.make(space.visionId),
                actor,
                measureId: released.id,
                record
              })
            )
          )
        ).toBeInstanceOf(MeasureScheduleInvalid)
    })
  )
  it.live(
    'reads a Build as its Vision’s readers do: a failed Child Run in a Team they cannot see leaves it succeeded',
    () =>
      Effect.gen(function* () {
        const space = yield* run(vision('Hidden child'))
        const rate = yield* run(measureOf(space, 'build_finish_rate'))
        const work = yield* run(taskIn(space.missionId))
        const hiddenWork = yield* run(taskIn(space.secretId, seeded.hidden.id))

        yield* build(work.id, 'failed')

        const parent = yield* run(admit(work.id))
        const lease = yield* run(leaseOf(parent.id))
        const child = yield* run(admit(hiddenWork.id, seeded.hidden.id))

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(runs)
              .set({ parentRunId: parent.id, status: 'failed', completedAt: toDate(wallClockMillis()) })
              .where(eq(runs.id, child.id))
          )
        )
        yield* run(Effect.flatMap(ProgramRunStore, store => store.finish(lease, { status: 'completed', output: {} })))

        expect(yield* run(valuesOf(space, rate.id))).toEqual([0, 50])
      })
  )

  it.live('delivers no movement once a reader of its Vision can no longer see what its values were computed from', () =>
    Effect.gen(function* () {
      const space = yield* run(vision('Widened'))
      const of = { workspaceId, visionId: space.visionId, actor }

      yield* run(Effect.flatMap(VisionCommands, visions => visions.update({ ...of, visibility: 'private' })))

      const bugs = yield* run(measureOf(space, 'open_bugs'))

      const bug = (missionId: string) =>
        Effect.flatMap(TaskCommands, commands =>
          commands.create({
            workspaceId,
            teamId: seeded.team.id,
            title: 'Broken',
            origin: { kind: 'manual' },
            // SAFETY: the id is a Mission this test created.
            projectId: missionId as never,
            outcome: 'bug',
            actor
          })
        )

      yield* run(bug(space.missionId))
      yield* run(bug(space.secretId))

      const seen = run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              const [row] = yield* tx
                .select()
                .from(events)
                .where(
                  and(
                    eq(events.workspaceId, workspaceId),
                    eq(events.eventType, 'vision.measure_moved'),
                    sql`${events.payloadJson} ->> 'measureId' = ${bugs.id}`
                  )
                )

              if (row === undefined) return yield* Effect.die('no vision.measure_moved')

              // A private Team, whose Runs Ada alone reads.
              return yield* eventSeenIn(tx, occurrenceFromRow(row), seeded.hidden.id)
            })
          )
        )
      )

      expect(yield* seen).toBe(true)

      yield* run(Effect.flatMap(VisionCommands, visions => visions.update({ ...of, visibility: 'workspace' })))

      expect(yield* seen).toBe(false)
    })
  )

  it.live('publishes a Loop’s version over a Schedule kept before Schedules were bound to a Loop', () =>
    Effect.gen(function* () {
      const legacyId = `legacy-${createId()}`
      const now = toDate(wallClockMillis())

      const published = yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.andThen(
            db.insert(scheduleVersions).values({
              id: createId(),
              scheduleId: legacyId,
              workspaceId,
              version: 1,
              status: 'published',
              timezone: 'UTC',
              ruleJson: { cron: '0 * * * *' },
              misfirePolicy: 'fire_once',
              overlapPolicy: 'allow',
              maxCatchUp: 1,
              definitionDigest: digestSha256(legacyId, 'hex'),
              createdByActorType: 'human',
              createdByActorId: ada,
              createdAt: now,
              publishedAt: now
            }),
            db.transaction(tx =>
              publishScheduleVersion(tx, {
                scheduleId: legacyId,
                workspaceId,
                teamId: seeded.team.id,
                loopId: 'build',
                timezone: 'UTC',
                rule: { cron: '0 0 * * *' },
                misfirePolicy: 'fire_once',
                overlapPolicy: 'allow',
                maxCatchUp: 1,
                actor: { actorType: 'human', actorId: ada }
              })
            )
          )
        )
      )

      expect(published).toMatchObject({ scheduleId: legacyId, loopId: 'build', version: 2 })
    })
  )
  it.live('recomputes build_finish_rate when a resumed Build is stopped, as its failure no longer counts', () =>
    Effect.gen(function* () {
      const space = yield* run(vision('Stopped'))
      const rate = yield* run(measureOf(space, 'build_finish_rate'))
      const work = yield* run(taskIn(space.missionId))

      yield* build(work.id, 'succeeded')

      const admitted = yield* run(admit(work.id))
      const lease = yield* run(leaseOf(admitted.id))

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.finish(lease, { status: 'failed', failureSummary: 'The checks failed' })
        )
      )
      expect(yield* run(valuesOf(space, rate.id))).toEqual([100, 50])

      // As a resume leaves it, running again under the same id.
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.update(runs).set({ status: 'running', completedAt: null }).where(eq(runs.id, admitted.id))
        )
      )
      yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(admitted.id, 'Not needed')))

      expect(yield* run(valuesOf(space, rate.id))).toEqual([100, 50, 100])
    })
  )

  it.live('keeps a recorded measure’s movement deliverable after the measure is removed', () =>
    Effect.gen(function* () {
      const space = yield* run(vision('Recorded'))
      const measures = yield* run(VisionMeasures)
      const of = { workspaceId, visionId: space.visionId, actor }
      const users = yield* run(measures.add({ ...of, name: 'Users', target: 10, unit: 'users', direction: 'up' }))

      yield* run(measures.record({ ...of, measureId: users.id, value: 1 }))
      yield* run(measures.record({ ...of, measureId: users.id, value: 5 }))

      const seen = run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              const [row] = yield* tx
                .select()
                .from(events)
                .where(
                  and(
                    eq(events.workspaceId, workspaceId),
                    eq(events.eventType, 'vision.measure_moved'),
                    sql`${events.payloadJson} ->> 'measureId' = ${users.id}`
                  )
                )

              if (row === undefined) return yield* Effect.die('no vision.measure_moved')

              return yield* eventSeenIn(tx, occurrenceFromRow(row), null)
            })
          )
        )
      )

      expect(yield* seen).toBe(true)

      yield* run(measures.remove({ ...of, measureId: users.id }))

      expect(yield* seen).toBe(true)
    })
  )
})
