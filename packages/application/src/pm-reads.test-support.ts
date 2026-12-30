import * as BunServices from '@effect/platform-bun/BunServices'
import { describe } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { kitVersions, members, missions, organizations, runJournalActivities, runs, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { VisionCommands } from '@kitman/tasks/application'
import { MissionId, UserId } from '@kitman/tasks/domain'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { journalRows, kitOutlines, visionPmJournal } from './pm-runs.test-support'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { RunOperationsLive } from './run-operations'

export const contract = testPostgresUrl === undefined ? describe.skip : describe

const database = Layer.merge(KitmanDbLive, TasksLive).pipe(
  Layer.provide(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') }))
)

/** Deploys the shipped PM Loop `loopId` with its outline to a Workspace, and gives the Kit version. */
const deployed = (workspaceId: string, loopId: string) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const outline = (yield* kitOutlines).get(loopId)
    const digest = digestSha256(`${workspaceId}:${loopId}`, 'hex')

    if (outline === undefined) return yield* Effect.die(`No outline of ${loopId}`)

    yield* deployedLoop({
      workspaceId,
      digest,
      loopSlug: loopId,
      manifest: {
        id: loopId,
        capabilities: ['call'],
        checkout: 'none',
        input: { type: 'object', properties: { visionId: { type: 'string' }, missionId: { type: 'string' } } },
        outline: decodeJsonStringSync(encodeJsonStringSync(outline))
      },
      bundle: loopId
    })

    const [version] = yield* db.select().from(kitVersions).where(eq(kitVersions.bundleDigest, digest)).limit(1)

    return version ?? (yield* Effect.die(`${loopId} was not deployed`))
  })

const journal = (...read: Parameters<typeof journalRows>) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    yield* db.insert(runJournalActivities).values(journalRows(...read))
  })

/**
 * A Workspace of its own, as test files share a process: a Vision there with a PM Run that has a long journal, and what
 * gives a Mission a PM Run of its own with `activities`.
 */
export const seedVisionPm = Effect.gen(function* () {
  const db = yield* KitmanDb
  const store = yield* ProgramRunStore
  const now = toDate(wallClockMillis())
  const id = `pm-reads-${createId()}`
  const workspaceId = `${id}-workspace`
  const owner = UserId.make(`${id}-owner`)

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: owner, name: owner, email: `${owner}@example.com` })
  yield* db
    .insert(members)
    .values({ id: `${owner}-member`, organizationId: workspaceId, userId: owner, role: 'member', createdAt: now })

  const pmLoop = yield* deployed(workspaceId, 'pm')
  const missionLoop = yield* deployed(workspaceId, 'pm-mission')

  const vision = yield* Effect.flatMap(VisionCommands, visions =>
    visions.create({ workspaceId, name: id, status: 'active', ownerId: owner, actor: { type: 'human', id: owner } })
  )

  const subject = { kind: 'vision', id: vision.id } as const
  const { runId } = yield* store.startPm({ workspaceId, subject, personId: owner, idempotencyKey: createId() })
  const [visionPm] = yield* db.select().from(runs).where(eq(runs.id, runId)).limit(1)

  if (visionPm === undefined) return yield* Effect.die('No PM Run')

  yield* journal(runId, visionPmJournal, { type: 'vision', id: vision.id })

  const missionPm = (name: string, activities: readonly string[], under?: { visionId: string; parentRunId: string }) =>
    Effect.gen(function* () {
      const missionId = MissionId.make(`${id}-mission-${name}`)
      const childId = createId()

      yield* db.insert(missions).values({
        id: missionId,
        workspaceId,
        name: missionId,
        status: 'active',
        leadId: owner,
        visibility: 'workspace',
        visionId: under?.visionId
      })
      yield* db.insert(runs).values({
        ...visionPm,
        id: childId,
        ...(under === undefined
          ? undefined
          : { parentRunId: under.parentRunId, parentDeferredName: `start_child/mission:${name}` }),
        loopId: 'pm-mission',
        kitVersionId: missionLoop.id,
        kitBundleDigest: missionLoop.bundleDigest,
        inputJson: { missionId },
        startKey: null,
        status: 'running'
      })
      yield* journal(childId, activities, { type: 'mission', id: missionId })

      return childId
    })

  return { workspaceId, pmLoop, subject, runId, visionId: vision.id, missionPm }
})

/** What the reads run in, against the same Postgres. */
export const pmReadsRuntime = () =>
  ManagedRuntime.make(
    Layer.provideMerge(
      RunOperationsLive,
      Layer.provideMerge(ProgramRunStoreLive, Layer.provideMerge(database, BunServices.layer))
    )
  )
