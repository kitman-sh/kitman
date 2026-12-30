import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { runJournalActivities, type runs } from '@kitman/db'
import type { PgTable } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import {
  heldUpDuring,
  heldUpLimit,
  journalRows,
  journalSize,
  kitOutlines,
  missionPmJournal,
  movedMissionPmJournal,
  processorMillis,
  recordedAt,
  referenceMillis,
  visionPmJournal
} from './pm-runs.test-support'
import { runGraphsOf } from './run-graph'

/** A database that holds one PM Run's journal, and nothing else. */
const databaseOf = (runId: string, journal: readonly string[]) => {
  const activities = journalRows(runId, journal, { type: 'vision', id: 'vision' })
  const rowsOf = (table: PgTable) => (table === runJournalActivities ? activities : [])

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

/**
 * The most processor time the graph of `movedMissionPmJournal` may take, all its turns added up, in `referenceMillis`: a
 * ninth of the 507 to 553 it took in KIT-1729, as 2 seconds are of the 18 that showing the Run took.
 */
const movedGraphLimit = 60

describe('the graph of a long-lived PM Run', () => {
  it.live(
    "leaves the API able to answer its health check while a Vision's PM and its Missions' PMs are read, seven at a time",
    () =>
      Effect.gen(function* () {
        const outlines = yield* kitOutlines

        const graphOf = (loopId: string, journal: readonly string[], runId: string) =>
          runGraphsOf(
            databaseOf(runId, journal),
            // SAFETY: a test double; the Run has no Child Run whose waits the store would be asked for.
            { waitingOf: () => Effect.succeed(new Map()) } as never,
            // SAFETY: what a Run's own graph reads of its row.
            [{ id: runId, loopId, status: 'running', outputJson: null } as typeof runs.$inferSelect],
            recordedAt(journalSize),
            () => outlines.get(loopId)
          ).pipe(Effect.map(drawn => drawn(runId)))

        const { result: graphs, heldUp } = yield* heldUpDuring(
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
        expect(heldUp).toBeLessThan(heldUpLimit)
      }).pipe(Effect.provide(BunServices.layer)),
    120_000
  )

  it.live(
    'takes little computing in all for a PM that moved from Kit to Kit, also in turns',
    () =>
      Effect.gen(function* () {
        const outlines = yield* kitOutlines
        const runId = 'moved-mission-pm'
        const before = referenceMillis()
        const start = processorMillis()

        const graphOf = yield* runGraphsOf(
          databaseOf(runId, movedMissionPmJournal),
          // SAFETY: a test double; the Run has no Child Run whose waits the store would be asked for.
          { waitingOf: () => Effect.succeed(new Map()) } as never,
          // SAFETY: what a Run's own graph reads of its row.
          [{ id: runId, loopId: 'pm-mission', status: 'running', outputJson: null } as typeof runs.$inferSelect],
          recordedAt(movedMissionPmJournal.length),
          () => outlines.get('pm-mission')
        )

        const used = processorMillis() - start
        const graph = graphOf(runId)

        expect(graph.columns.flat()).toHaveLength(movedMissionPmJournal.length)
        expect(graph.outline).toBeDefined()
        expect((2 * used) / (before + referenceMillis())).toBeLessThan(movedGraphLimit)
      }).pipe(Effect.provide(BunServices.layer)),
    300_000
  )
})
