import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { journalSuccess } from '@kitman/core'
import type { LoopOutline } from '@kitman/core/loop-outline'
import { toDate } from '@kitman/core/time'
import { kitVersions, runJournalActivities, type runs } from '@kitman/db'
import { readOutlines } from '@kitman-sh/sdk/build'
import type { PgTable } from 'drizzle-orm/pg-core'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import { fileURLToPath } from 'node:url'
import { runGraphOf } from './run-graph'

/** Twice the 158 Activities and 8 MB of the largest PM Run that stopped the API (KIT-1586), as a PM Run keeps growing. */
const journalSize = 316

const eventPage = journalSuccess({ events: [{ sequence: 1, data: 'x'.repeat(120_000) }], cursor: 1 })

const done = journalSuccess({})

/** What Docker's health check waits for `/v1/health`. */
const healthLimitMillis = 3_000

const beatMillis = 10

/** A beat this late was held up by work on the main thread, not by a busy machine. */
const stalledMillis = 100

const eventReads = (round: number) => [`next_events/events:${round}`, `next_events_again/events:${round}`]

/** The Vision's PM: it starts each Mission's Child Run, then takes one more Run its Runner's host stopped each round. */
const visionPmJournal = [
  'list_missions/missions',
  ...Array.from({ length: 6 }, (_, index) => `mission:${index}`).flatMap(name => [
    `start_child/${name}`,
    `claim_mission_pm/claim:${name}`,
    `action/child_started:${name}`,
    `mission_catch_up/host_catch_up:${name}`
  ]),
  ...Array.from({ length: journalSize }, (_, index) => index + 1).flatMap(round => [
    ...eventReads(round),
    `failure_standing/host_joining:run-${round}:1`,
    `action/host_joined:run-${round}:1`
  ])
].slice(0, journalSize)

/** A Mission's PM: each round it releases what is unblocked, and reads how the Mission stands after a Task moved. */
const missionPmJournal = [
  'get_mission/mission',
  'mission_catch_up/catch_up',
  'mission_standing/standing:start',
  ...Array.from({ length: journalSize }, (_, index) => index + 1).flatMap(round => [
    `release_backlog/release:${round}`,
    ...eventReads(round),
    `get_mission/mission:${round}`,
    `mission_standing/standing:${round}:task.state_changed`
  ])
].slice(0, journalSize)

const recordedAt = (index: number) => toDate(Date.parse('2026-12-27T10:00:00Z') + index * 60_000)

type PmManifest = { readonly id: string; readonly outline: LoopOutline | undefined }

/** A database that holds one PM Run's journal and its Loop's manifest, and nothing else. */
const databaseOf = (runId: string, journal: readonly string[], manifest: PmManifest) => {
  const activities = journal.map((name, index) => ({
    runId,
    name,
    attempt: 1,
    exitJson: name.startsWith('next_events') ? eventPage : done,
    createdAt: recordedAt(index)
  }))

  const rowsOf = (table: PgTable) =>
    table === runJournalActivities ? activities : table === kitVersions ? [{ manifest }] : []

  const query = (rows: readonly object[]): object =>
    Object.assign(Effect.succeed(rows), {
      leftJoin: () => query(rows),
      innerJoin: () => query(rows),
      where: () => query(rows),
      orderBy: () => query(rows),
      limit: () => query(rows)
    })

  const select = () => ({ from: (table: PgTable) => query(rowsOf(table)) })

  // SAFETY: a test double; reading a Run's graph only selects.
  return { select, selectDistinct: select } as never
}

/** Runs `work`, and how long in all it kept the main thread from anything else, such as answering `/v1/health`. */
const blockedMillisDuring = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let blocked = 0

    const beat = Effect.gen(function* () {
      const before = yield* Clock.currentTimeMillis

      yield* Effect.sleep(beatMillis)

      const late = (yield* Clock.currentTimeMillis) - before - beatMillis

      if (late > stalledMillis) blocked += late
    })

    const beating = yield* Effect.forkChild(Effect.forever(beat))

    yield* Effect.sleep(beatMillis)
    const result = yield* work

    // The beat a stall held up is counted once it gets its turn.
    yield* Effect.sleep(beatMillis * 5)
    yield* Fiber.interrupt(beating)

    return { result, blocked }
  })

describe('the graph of a long-lived PM Run', () => {
  it.live(
    "leaves the API able to answer its health check while a Vision's PM and its Missions' PMs are read, seven at a time",
    () =>
      Effect.gen(function* () {
        const outlines = yield* readOutlines(
          fileURLToPath(new URL('../../../kits/software-engineering', import.meta.url))
        )

        const graphOf = (loopId: string, journal: readonly string[], runId: string) =>
          runGraphOf(
            databaseOf(runId, journal, { id: loopId, outline: outlines.get(loopId) }),
            // SAFETY: a test double; the Run has no Child Run whose waits the store would be asked for.
            { waitingOf: () => Effect.succeed(new Map()) } as never,
            // SAFETY: what a Run's own graph reads of its row.
            { id: runId, loopId, kitVersionId: 'kit', status: 'running', outputJson: null } as typeof runs.$inferSelect,
            recordedAt(journalSize)
          )

        const { result: graphs, blocked } = yield* blockedMillisDuring(
          Effect.all(
            [
              graphOf('pm', visionPmJournal, 'vision-pm'),
              ...Array.from({ length: 6 }, (_, index) => graphOf('pm-mission', missionPmJournal, `mission-pm-${index}`))
            ],
            { concurrency: 'unbounded' }
          )
        )

        expect(graphs.map(graph => [graph.columns.flat().length, graph.outline !== undefined])).toEqual(
          graphs.map(() => [journalSize, true])
        )
        expect(blocked).toBeLessThan(healthLimitMillis)
      }).pipe(Effect.provide(BunServices.layer)),
    120_000
  )
})
