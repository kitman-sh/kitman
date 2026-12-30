import { describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { branchSyncs, members, missions, organizations, pmRuns, repoBindings, runs, users, visions } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { MissionCommands, VisionCommands } from '@kitman/tasks/application'
import {
  MissionHasOwnPm,
  MissionId,
  PmAlreadyOn,
  PmMissionInVision,
  PmNotAllowed,
  PmNotOn,
  PmSubjectClosed,
  UserId,
  VisionId,
  type Actor
} from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationNotFoundError } from './errors'
import { deployedLoop } from './deployed-loop.test-support'
import { isPersonStartedRun } from './mission-delivery-grant'
import { MissionEventsLive } from './mission-events'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { runSettledEventIn } from './run-events'
import { RunOperations, RunOperationsLive } from './run-operations'
import { VisionEventAdmissionLive } from './vision-events'
import type { PmSubject } from './pm'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `pm-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const owner = UserId.make(`${id}-owner`)

const admin = UserId.make(`${id}-admin`)

const stranger = UserId.make(`${id}-stranger`)

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const ports = Layer.mergeAll(VisionEventAdmissionLive, MissionEventsLive).pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

const tasks = TasksLive.pipe(Layer.provide(ports), Layer.provideMerge(client))

const runtime = ManagedRuntime.make(
  Layer.provideMerge(RunOperationsLive, Layer.provideMerge(ProgramRunStoreLive, Layer.merge(database, tasks)))
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

const failure = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(
  effect: Effect.Effect<A, E, R>
) => run(Effect.flip(effect))

const as = (person: string): Actor => ({ type: 'human', id: person })

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })

  for (const [person, role] of [
    [owner, 'member'],
    [admin, 'admin'],
    [stranger, 'member']
  ] as const) {
    yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.com` })
    yield* db
      .insert(members)
      .values({ id: `${person}-member`, organizationId: workspaceId, userId: person, role, createdAt: now })
  }

  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(`${id}:pm`, 'hex'),
    loopSlug: 'pm',
    manifest: {
      id: 'pm',
      capabilities: ['call'],
      checkout: 'none',
      input: { type: 'object', properties: { visionId: { type: 'string' }, missionId: { type: 'string' } } }
    },
    bundle: 'pm'
  })
})

const visionOf = (name: string, status: 'planned' | 'active' | 'completed' = 'active') =>
  Effect.map(
    Effect.flatMap(VisionCommands, commands =>
      commands.create({ workspaceId, name, status, ownerId: owner, actor: as(owner) })
    ),
    vision => vision.id
  )

const missionOf = (name: string) =>
  Effect.gen(function* () {
    const missionId = MissionId.make(`${id}-${createId()}`)
    const db = yield* KitmanDb

    yield* db.insert(missions).values({
      id: missionId,
      workspaceId,
      name,
      status: 'active',
      leadId: owner,
      visibility: 'workspace'
    })

    return missionId
  })

const start = (subject: PmSubject, personId: string = owner, idempotencyKey = createId()) =>
  Effect.flatMap(ProgramRunStore, store => store.startPm({ workspaceId, subject, personId, idempotencyKey }))

const stop = (subject: PmSubject, personId: string = owner) =>
  Effect.flatMap(ProgramRunStore, store => store.stopPm({ workspaceId, subject, personId }))

const runRow = (runId: string) =>
  Effect.flatMap(KitmanDb, db => Effect.map(db.select().from(runs).where(eq(runs.id, runId)).limit(1), ([row]) => row))

const visionPm = (visionId: string) =>
  Effect.flatMap(KitmanDb, db =>
    Effect.map(
      db.select({ pmRunId: visions.pmRunId }).from(visions).where(eq(visions.id, visionId)),
      ([row]) => row?.pmRunId
    )
  )

/** A Child Run of the PM Run, as `startChild` admits one, driving `missionId`. */
const childOf = (pmRunId: string, missionId: string) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const parent = yield* runRow(pmRunId)
    const childId = createId()

    if (parent === undefined) return yield* Effect.die('No PM Run')

    yield* db
      .insert(runs)
      .values({ ...parent, id: childId, parentRunId: pmRunId, loopId: 'pm-mission', startKey: null })
    yield* db.update(missions).set({ pmChildRunId: childId }).where(eq(missions.id, missionId))

    return childId
  })

const fail = (runId: string) =>
  Effect.flatMap(KitmanDb, db =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const [failed] = yield* tx
          .update(runs)
          .set({ status: 'failed', completedAt: toDate(wallClockMillis()) })
          .where(eq(runs.id, runId))
          .returning()

        if (failed !== undefined) yield* runSettledEventIn(tx, failed)
      })
    )
  )

contract('a PM turned on for a Vision or a standalone Mission, against Postgres', () => {
  it.live(
    'starts one PM Run for two concurrent turn-ons, refusing the other with PmAlreadyOn, and a retry returns it',
    () =>
      Effect.gen(function* () {
        yield* run(seed)

        const visionId = yield* run(visionOf('Concurrent'))
        const subject = { kind: 'vision', id: visionId } as const

        const [first, second] = yield* Effect.all(
          [Effect.exit(run(start(subject, owner, 'key-a'))), Effect.exit(run(start(subject, admin, 'key-b')))],
          { concurrency: 'unbounded' }
        )

        const started = [first, second].flatMap(exit => (Exit.isSuccess(exit) ? [exit.value] : []))
        const refused = [first, second].filter(Exit.isFailure)

        expect(started).toHaveLength(1)
        expect(refused).toHaveLength(1)

        const winner = started[0]?.runId ?? ''

        expect(yield* run(visionPm(visionId))).toBe(winner)

        const winnerKey = Exit.isSuccess(first) ? ([owner, 'key-a'] as const) : ([admin, 'key-b'] as const)
        const loserKey = Exit.isSuccess(first) ? ([admin, 'key-b'] as const) : ([owner, 'key-a'] as const)

        expect(yield* failure(start(subject, loserKey[0], loserKey[1]))).toEqual(new PmAlreadyOn({ runId: winner }))
        expect((yield* run(start(subject, winnerKey[0], winnerKey[1]))).runId).toBe(winner)

        const row = yield* run(runRow(winner))

        expect(row).toMatchObject({ loopId: 'pm', purpose: 'pm', inputJson: { visionId } })
        expect(row?.triggerJson).toMatchObject({ metadata: { requestedByUserId: winnerKey[0] } })
        expect(row?.contextJson).toMatchObject({ vision: { id: visionId } })

        const recorded = yield* run(
          Effect.flatMap(KitmanDb, db => db.select().from(pmRuns).where(eq(pmRuns.visionId, visionId)))
        )

        expect(recorded).toEqual([expect.objectContaining({ runId: winner, startedBy: winnerKey[0], endedAt: null })])
      })
  )

  it.live('refuses a PM for a Mission under a Vision, naming it, for a completed Vision, and for a stranger', () =>
    Effect.gen(function* () {
      const visionId = yield* run(visionOf('Grouping'))
      const missionId = yield* run(missionOf('Grouped'))

      yield* run(
        Effect.flatMap(VisionCommands, commands =>
          commands.linkProject({
            workspaceId,
            visionId: VisionId.make(visionId),
            projectId: missionId,
            actor: as(owner)
          })
        )
      )

      expect(yield* failure(start({ kind: 'mission', id: missionId }))).toEqual(
        new PmMissionInVision({ missionId, visionId })
      )

      const done = yield* run(visionOf('Done', 'completed'))

      expect(yield* failure(start({ kind: 'vision', id: done }))).toEqual(new PmSubjectClosed({ status: 'completed' }))
      expect(yield* failure(start({ kind: 'vision', id: visionId }, stranger))).toEqual(new PmNotAllowed())
    })
  )

  it.live('refuses attaching a Mission that has its own PM to a Vision, naming that PM Run', () =>
    Effect.gen(function* () {
      const missionId = yield* run(missionOf('Standalone'))
      const pm = yield* run(start({ kind: 'mission', id: missionId }))
      const visionId = yield* run(visionOf('Attaching'))

      expect(
        yield* failure(
          Effect.flatMap(VisionCommands, commands =>
            commands.linkProject({
              workspaceId,
              visionId: VisionId.make(visionId),
              projectId: missionId,
              actor: as(owner)
            })
          )
        )
      ).toEqual(new MissionHasOwnPm({ missionId, runId: pm.runId }))
    })
  )

  it.live('clears the PM when its Run fails, so a new one starts, and refuses retrying the failed one then', () =>
    Effect.gen(function* () {
      const visionId = yield* run(visionOf('Failing'))
      const subject = { kind: 'vision', id: visionId } as const
      const failed = yield* run(start(subject))

      yield* run(fail(failed.runId))

      expect(yield* run(visionPm(visionId))).toBeNull()

      const again = yield* run(start(subject))

      expect(again.runId).not.toBe(failed.runId)
      expect(yield* run(visionPm(visionId))).toBe(again.runId)
      expect(yield* failure(Effect.flatMap(RunOperations, operations => operations.resume(failed.runId)))).toEqual(
        new PmAlreadyOn({ runId: again.runId })
      )

      yield* run(stop(subject))

      expect(yield* run(visionPm(visionId))).toBeNull()

      const retried = yield* run(Effect.flatMap(RunOperations, operations => operations.resume(failed.runId)))

      expect(retried.status).toBe('running')
      expect(yield* run(visionPm(visionId))).toBe(failed.runId)
    })
  )

  it.live('pauses and resumes the PM Run with its Vision, and cancels it with its Child Runs when the Vision is', () =>
    Effect.gen(function* () {
      const visionId = yield* run(visionOf('Following'))
      const missionId = yield* run(missionOf('Followed'))
      const pm = yield* run(start({ kind: 'vision', id: visionId }))
      const child = yield* run(childOf(pm.runId, missionId))

      const setStatus = (status: 'paused' | 'active' | 'canceled') =>
        run(
          Effect.flatMap(VisionCommands, commands =>
            commands.update({ workspaceId, visionId: VisionId.make(visionId), status, actor: as(owner) })
          )
        )

      yield* setStatus('paused')
      expect((yield* run(runRow(pm.runId)))?.pausedAt).not.toBeNull()

      yield* setStatus('active')
      expect((yield* run(runRow(pm.runId)))?.pausedAt).toBeNull()

      yield* setStatus('canceled')
      expect((yield* run(runRow(pm.runId)))?.status).toBe('canceled')
      expect((yield* run(runRow(child)))?.status).toBe('canceled')
      expect(yield* run(visionPm(visionId))).toBeNull()

      const [mission] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.select({ pmChildRunId: missions.pmChildRunId }).from(missions).where(eq(missions.id, missionId))
        )
      )

      expect(mission?.pmChildRunId).toBeNull()
    })
  )

  it.live(
    'turns a PM off: cancels its Run and Child Runs and lets go of its Missions, and a later turn on starts anew',
    () =>
      Effect.gen(function* () {
        const missionId = yield* run(missionOf('Turned off'))
        const subject = { kind: 'mission', id: missionId } as const
        const pm = yield* run(start(subject, admin))
        const child = yield* run(childOf(pm.runId, missionId))

        expect(yield* failure(stop(subject, stranger))).toEqual(new PmNotAllowed())

        expect(yield* run(stop(subject))).toEqual({ runId: pm.runId, status: 'canceled' })
        expect((yield* run(runRow(child)))?.status).toBe('canceled')

        const [mission] = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ pmRunId: missions.pmRunId, pmChildRunId: missions.pmChildRunId })
              .from(missions)
              .where(eq(missions.id, missionId))
          )
        )

        expect(mission).toEqual({ pmRunId: null, pmChildRunId: null })
        expect(yield* failure(stop(subject))).toEqual(new PmNotOn())
        expect((yield* run(start(subject))).runId).not.toBe(pm.runId)
      })
  )

  it.live('counts as started by a person when they turn it on themselves, and not when their agent does', () =>
    Effect.gen(function* () {
      const byPerson = yield* run(start({ kind: 'vision', id: yield* run(visionOf('Turned on')) }))

      const byAgent = yield* run(
        Effect.flatMap(visionOf('Turned on through an agent'), visionId =>
          Effect.flatMap(ProgramRunStore, store =>
            store.startPm({
              workspaceId,
              subject: { kind: 'vision', id: visionId },
              personId: owner,
              idempotencyKey: createId(),
              through: { personId: owner, agentId: 'agent-1', agentName: 'Claude', words: 'Turn it on' }
            })
          )
        )
      )

      const startedByPerson = (runId: string) =>
        Effect.map(run(runRow(runId)), row => row !== undefined && isPersonStartedRun(row))

      expect(yield* startedByPerson(byPerson.runId)).toBe(true)
      expect(yield* startedByPerson(byAgent.runId)).toBe(false)
    })
  )

  it.live('starts a PM for each of two subjects turned on at once with one key', () =>
    Effect.gen(function* () {
      const visionId = yield* run(visionOf('One key, first'))
      const missionId = yield* run(missionOf('One key, second'))

      const [forVision, forMission] = yield* Effect.all(
        [
          run(start({ kind: 'vision', id: visionId }, owner, 'one-key')),
          run(start({ kind: 'mission', id: missionId }, owner, 'one-key'))
        ],
        { concurrency: 'unbounded' }
      )

      expect(forVision.runId).not.toBe(forMission.runId)
      expect(yield* run(visionPm(visionId))).toBe(forVision.runId)
    })
  )

  it.live('answers a member who cannot see a private Vision as if it did not exist', () =>
    Effect.gen(function* () {
      const visionId = yield* run(visionOf('Private'))

      yield* run(
        Effect.flatMap(VisionCommands, commands =>
          commands.update({ workspaceId, visionId: VisionId.make(visionId), visibility: 'private', actor: as(owner) })
        )
      )

      const notFound = new ApplicationNotFoundError('Vision not found')

      expect(yield* failure(start({ kind: 'vision', id: visionId }, stranger))).toEqual(notFound)
      expect(yield* failure(stop({ kind: 'vision', id: visionId }, stranger))).toEqual(notFound)
      expect((yield* run(start({ kind: 'vision', id: visionId }))).runId).toBe(yield* run(visionPm(visionId)))
    })
  )

  it.live('refuses retrying a failed PM Run of a Mission that has since joined a Vision', () =>
    Effect.gen(function* () {
      const missionId = yield* run(missionOf('Joined after failing'))
      const failed = yield* run(start({ kind: 'mission', id: missionId }))

      yield* run(fail(failed.runId))

      const visionId = yield* run(visionOf('Joined'))

      yield* run(
        Effect.flatMap(VisionCommands, commands =>
          commands.linkProject({
            workspaceId,
            visionId: VisionId.make(visionId),
            projectId: missionId,
            actor: as(owner)
          })
        )
      )

      expect(yield* failure(Effect.flatMap(RunOperations, operations => operations.resume(failed.runId)))).toEqual(
        new PmMissionInVision({ missionId, visionId })
      )
    })
  )

  it.live('has the branches synced again once a PM is turned on, and once its Vision or Mission is active again', () =>
    Effect.gen(function* () {
      const branch = `integration/${createId()}`
      const missionId = yield* run(missionOf('Synced'))
      const visionId = yield* run(visionOf('Synced'))

      const synced = Effect.gen(function* () {
        const db = yield* KitmanDb

        yield* db.update(missions).set({ targetBranch: branch }).where(eq(missions.id, missionId))
        const now = toDate(wallClockMillis())
        const row = { workspaceId, repoBindingId: `${id}-repo`, branch, baseBranch: 'main' }

        yield* db
          .insert(repoBindings)
          .values({
            id: row.repoBindingId,
            workspaceId,
            provider: 'github',
            host: 'github.com',
            owner: 'acme',
            name: 'app',
            defaultTargetBranch: 'main'
          })
          .onConflictDoNothing()
        yield* db
          .insert(branchSyncs)
          .values({ ...row, checkedAt: now, syncedAt: now })
          .onConflictDoUpdate({
            target: [branchSyncs.repoBindingId, branchSyncs.branch],
            set: { checkedAt: now, syncedAt: now }
          })
      })

      const isDue = Effect.flatMap(KitmanDb, db =>
        Effect.map(
          db.select().from(branchSyncs).where(eq(branchSyncs.branch, branch)),
          ([row]) => row?.checkedAt === null && row.syncedAt === null
        )
      )

      const missionBecomes = (status: 'paused' | 'active') =>
        Effect.flatMap(MissionCommands, commands =>
          commands.update({ workspaceId, projectId: missionId, status, actor: as(owner) })
        )

      const visionBecomes = (status: 'paused' | 'active') =>
        Effect.flatMap(VisionCommands, commands =>
          commands.update({ workspaceId, visionId: VisionId.make(visionId), status, actor: as(owner) })
        )

      yield* run(synced)
      expect(yield* run(isDue)).toBe(false)

      yield* run(start({ kind: 'mission', id: missionId }))
      expect(yield* run(isDue)).toBe(true)

      yield* run(synced)
      yield* run(missionBecomes('paused'))
      expect(yield* run(isDue)).toBe(false)
      yield* run(missionBecomes('active'))
      expect(yield* run(isDue)).toBe(true)

      yield* run(stop({ kind: 'mission', id: missionId }))
      yield* run(
        Effect.flatMap(VisionCommands, commands =>
          commands.linkProject({
            workspaceId,
            visionId: VisionId.make(visionId),
            projectId: missionId,
            actor: as(owner)
          })
        )
      )
      yield* run(synced)
      yield* run(start({ kind: 'vision', id: visionId }))
      expect(yield* run(isDue)).toBe(true)

      yield* run(synced)
      yield* run(visionBecomes('paused'))
      yield* run(visionBecomes('active'))
      expect(yield* run(isDue)).toBe(true)
    })
  )

  it.live('pauses a standalone Mission’s PM Run with its Mission', () =>
    Effect.gen(function* () {
      const missionId = yield* run(missionOf('Paused alone'))
      const pm = yield* run(start({ kind: 'mission', id: missionId }))

      yield* run(
        Effect.flatMap(MissionCommands, commands =>
          commands.update({ workspaceId, projectId: missionId, status: 'paused', actor: as(owner) })
        )
      )

      expect((yield* run(runRow(pm.runId)))?.pausedAt).not.toBeNull()
    })
  )
})
