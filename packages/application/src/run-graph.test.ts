import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { runJournalActivities, type runs } from '@kitman/db'
import type { PgTable } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import {
  blockedMillisDuring,
  healthLimitMillis,
  journalRows,
  journalSize,
  kitOutlines,
  missionPmJournal,
  recordedAt,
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
