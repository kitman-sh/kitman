import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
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
import { eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import {
  blockedMillisDuring,
  healthLimitMillis,
  journalRows,
  journalSize,
  kitOutlines,
  missionPmJournal,
  movedMissionPmJournal,
  visionPmJournal
} from './pm-runs.test-support'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { RunOperations, RunOperationsLive } from './run-operations'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `pm-reads-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const owner = UserId.make(`${id}-owner`)

const database = Layer.merge(KitmanDbLive, TasksLive).pipe(
  Layer.provide(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') }))
)

/** Deploys the shipped PM Loop `loopId` with its outline, and gives the Kit version. */
const deployed = (loopId: string) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const outline = (yield* kitOutlines).get(loopId)
    const digest = digestSha256(`${id}:${loopId}`, 'hex')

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

/** A Vision whose PM Run drives six Missions, each with a PM Run of its own, all with long journals. */
const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const store = yield* ProgramRunStore
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: owner, name: owner, email: `${owner}@example.com` })
  yield* db
    .insert(members)
    .values({ id: `${owner}-member`, organizationId: workspaceId, userId: owner, role: 'member', createdAt: now })

  yield* deployed('pm')
  const missionLoop = yield* deployed('pm-mission')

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

  const missionPms = yield* Effect.forEach(Array.from({ length: 6 }), (_, index) =>
    missionPm(String(index), missionPmJournal, { visionId: vision.id, parentRunId: runId })
  )

  return { subject, runIds: [runId, ...missionPms], movedRunId: yield* missionPm('moved', movedMissionPmJournal) }
})

/** 98 Runs over 66 versions of a Kit as large as Kitman's own, as a Workspace that deploys often lists them. */
const manyKitVersions = (runIds: readonly string[]) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const [likeRun] = yield* db.select().from(runs).where(inArray(runs.id, runIds)).limit(1)

    const [likeVersion] = yield* db
      .select()
      .from(kitVersions)
      .where(eq(kitVersions.bundleDigest, digestSha256(`${id}:pm`, 'hex')))

    if (likeRun === undefined || likeVersion === undefined) return yield* Effect.die('No Run to list more of')

    const loops = [...(yield* kitOutlines)].map(([loopId, outline]) => ({
      id: loopId,
      title: `Shipped ${loopId}`,
      outline
    }))

    const declarationsJson = decodeJsonStringSync(encodeJsonStringSync({ loops, agents: {} }))
    const versionIds = Array.from({ length: 66 }, () => createId())

    yield* Effect.forEach(versionIds, (versionId, index) =>
      db
        .insert(kitVersions)
        .values({ ...likeVersion, id: versionId, number: index + 100, status: 'superseded', declarationsJson })
    )
    yield* db.insert(runs).values(
      Array.from({ length: 98 }, (_, index) => ({
        ...likeRun,
        id: createId(),
        parentRunId: null,
        parentDeferredName: null,
        loopId: 'build',
        kitVersionId: versionIds[index % versionIds.length] ?? null,
        startKey: null,
        status: 'completed' as const
      }))
    )
  })

contract("reading a long-lived Vision's PM, against Postgres", () => {
  const runtime = ManagedRuntime.make(
    Layer.provideMerge(
      RunOperationsLive,
      Layer.provideMerge(ProgramRunStoreLive, Layer.provideMerge(database, BunServices.layer))
    )
  )

  let seeded: Effect.Success<typeof seed>

  beforeAll(
    () =>
      runtime.runPromise(
        Effect.map(seed, made => {
          seeded = made
        })
      ),
    120_000
  )

  afterAll(() => runtime.dispose())

  /** Every action of the Vision's PM, read page by page. */
  const actionsOf = (subject: typeof seeded.subject) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore
      let page = yield* store.showPm({ workspaceId, subject, limit: 10 })
      const items = [...page.actions.items]

      while (page.actions.nextCursor !== undefined) {
        page = yield* store.showPm({ workspaceId, subject, limit: 10, cursor: page.actions.nextCursor })
        items.push(...page.actions.items)
      }

      return items
    })

  it.live(
    'leaves the API able to answer its health check while its PM Runs are shown seven at a time beside its actions',
    () =>
      Effect.gen(function* () {
        const { result, blocked } = yield* Effect.promise(() =>
          runtime.runPromise(
            blockedMillisDuring(
              Effect.gen(function* () {
                const operations = yield* RunOperations

                return yield* Effect.all(
                  {
                    shown: Effect.forEach(seeded.runIds, operations.show, { concurrency: 'unbounded' }),
                    actions: actionsOf(seeded.subject)
                  },
                  { concurrency: 'unbounded' }
                )
              })
            )
          )
        )

        expect(result.shown.map(({ activities, graph }) => [activities.length, graph.outline !== undefined])).toEqual(
          seeded.runIds.map(() => [journalSize, true])
        )
        expect(result.actions).toHaveLength(visionPmJournal.filter(name => name.startsWith('action/')).length)
        expect(blocked).toBeLessThan(healthLimitMillis)
      }),
    120_000
  )

  it.live(
    'leaves the API able to answer its health check while a PM that moved from Kit to Kit is shown',
    () =>
      Effect.gen(function* () {
        const { result, blocked } = yield* Effect.promise(() =>
          runtime.runPromise(
            blockedMillisDuring(Effect.flatMap(RunOperations, operations => operations.show(seeded.movedRunId)))
          )
        )

        expect(result.activities).toHaveLength(movedMissionPmJournal.length)
        expect(result.graph.outline).toBeDefined()
        expect(blocked).toBeLessThan(healthLimitMillis)
      }),
    300_000
  )

  it.live(
    'leaves the API able to answer its health check while nine lists of Runs over 66 versions of a large Kit are read',
    () =>
      Effect.gen(function* () {
        const { result, blocked } = yield* Effect.promise(() =>
          runtime.runPromise(
            Effect.gen(function* () {
              yield* manyKitVersions(seeded.runIds)
              const { list } = yield* RunOperations

              return yield* blockedMillisDuring(
                Effect.forEach(Array.from({ length: 9 }), () => list({ workspaceId, limit: 100 }), {
                  concurrency: 'unbounded'
                })
              )
            })
          )
        )

        expect(result.map(({ items }) => items.filter(({ loop }) => loop.title === 'Shipped build').length)).toEqual(
          Array.from({ length: 9 }, () => 98)
        )
        expect(blocked).toBeLessThan(healthLimitMillis)
      }),
    120_000
  )
})
