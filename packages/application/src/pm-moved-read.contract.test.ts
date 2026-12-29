import { afterAll, beforeAll, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { blockedMillisDuring, healthLimitMillis, movedMissionPmJournal } from './pm-runs.test-support'
import { RunOperations } from './run-operations'
import { contract, seedVisionPm, pmReadsRuntime } from './pm-reads.test-support'

contract('reading a PM that moved from Kit to Kit, against Postgres', () => {
  const runtime = pmReadsRuntime()

  let movedRunId: string

  beforeAll(
    () =>
      runtime.runPromise(
        Effect.gen(function* () {
          const { missionPm } = yield* seedVisionPm
          movedRunId = yield* missionPm('moved', movedMissionPmJournal)
        })
      ),
    120_000
  )

  afterAll(() => runtime.dispose())

  it.live(
    'leaves the API able to answer its health check while a PM that moved from Kit to Kit is shown',
    () =>
      Effect.gen(function* () {
        const { result, blocked } = yield* Effect.promise(() =>
          runtime.runPromise(
            blockedMillisDuring(Effect.flatMap(RunOperations, operations => operations.show(movedRunId)))
          )
        )

        expect(result.activities).toHaveLength(movedMissionPmJournal.length)
        expect(result.graph.outline).toBeDefined()
        expect(blocked).toBeLessThan(healthLimitMillis)
      }),
    300_000
  )
})
