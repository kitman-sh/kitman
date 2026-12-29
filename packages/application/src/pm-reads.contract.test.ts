import { afterAll, beforeAll, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import { kitVersions, runs } from '@kitman/db'
import { eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { KitmanDb } from './db'
import {
  blockedMillisDuring,
  healthLimitMillis,
  journalSize,
  kitOutlines,
  missionPmJournal,
  visionPmJournal
} from './pm-runs.test-support'
import { ProgramRunStore } from './program-run.store'
import { RunOperations } from './run-operations'
import { contract, id, workspaceId, seedVisionPm, pmReadsRuntime } from './pm-reads.test-support'

/** The Vision's PM Run drives six Missions, each with a PM Run of its own, all with long journals. */
const seed = Effect.gen(function* () {
  const { subject, runId, visionId, missionPm } = yield* seedVisionPm

  const missionPms = yield* Effect.forEach(Array.from({ length: 6 }), (_, index) =>
    missionPm(String(index), missionPmJournal, { visionId, parentRunId: runId })
  )

  return { subject, runIds: [runId, ...missionPms] }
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
  const runtime = pmReadsRuntime()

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
