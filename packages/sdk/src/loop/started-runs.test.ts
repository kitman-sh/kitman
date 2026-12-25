import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { defineLoop, nextEvents, runResult, runSettledEvent, startRun, testLoop, type LoopServices } from './index'

const plan = defineLoop({
  id: 'plan',
  title: 'Plan',
  agents: {},
  checkout: 'none',
  capabilities: [],
  input: Schema.Struct({ missionId: Schema.String }),
  output: Schema.Struct({ tasks: Schema.Finite }),
  run: () => Effect.succeed({ tasks: 3 })
})

const pm = <A, E>(run: () => Effect.Effect<A, E, LoopServices>) =>
  defineLoop({
    id: 'pm',
    title: 'PM',
    agents: {},
    checkout: 'none',
    capabilities: ['call'],
    input: Schema.Struct({}),
    output: Schema.Unknown,
    run
  })

describe('startRun', () => {
  it.effect('starts a top-level Run and reads its run.settled with its Output by startedByRunId', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(
        pm(() =>
          Effect.gen(function* () {
            const started = yield* startRun('plan-m1', plan, { missionId: 'm1' }, { idempotencyKey: 'plan:m1' })
            const unsettled = yield* runResult('before', started.runId)

            const settled = yield* nextEvents('settled', {
              types: [runSettledEvent],
              correlate: { startedByRunId: started.startedByRunId ?? '' },
              after: 0
            })

            const byRun = yield* nextEvents('by-run', {
              types: [runSettledEvent],
              correlate: { runId: started.runId },
              after: 0
            })

            return {
              started,
              unsettled: unsettled.status,
              settled: settled.events.map(event => ({ correlation: event.correlation, data: event.data })),
              byRun: byRun.events.length,
              result: yield* runResult('after', started.runId)
            }
          })
        ),
        { input: {}, childSettlements: { 'plan-m1': { status: 'completed', output: { tasks: 3 } } } }
      )

      const runId = 'test-started/plan/key:plan%3Am1'

      expect(ran.result).toEqual(
        Exit.succeed({
          started: { runId, status: 'running', startedByRunId: 'test-run' },
          unsettled: 'running',
          settled: [
            {
              correlation: { runId, startedByRunId: 'test-run' },
              data: { runId, startedByRunId: 'test-run', loop: 'plan', status: 'completed', output: { tasks: 3 } }
            }
          ],
          byRun: 1,
          result: { runId, loop: 'plan', status: 'completed', startedByRunId: 'test-run', output: { tasks: 3 } }
        })
      )
    })
  )

  it.effect('replayed after a keyed startRun, reads the Loop of the Run it started', () =>
    Effect.gen(function* () {
      const started = yield* testLoop(
        pm(() => startRun('plan-m1', plan, { missionId: 'm1' }, { idempotencyKey: 'plan/m1' })),
        { input: {} }
      )

      const replayed = yield* testLoop(
        pm(() =>
          Effect.gen(function* () {
            const run = yield* startRun('plan-m1', plan, { missionId: 'm1' }, { idempotencyKey: 'plan/m1' })

            return yield* runResult('result', run.runId)
          })
        ),
        { input: {}, journal: started.journal }
      )

      expect(replayed.result).toEqual(
        Exit.succeed({
          runId: 'test-started/plan/key:plan%2Fm1',
          loop: 'plan',
          status: 'running',
          startedByRunId: 'test-run'
        })
      )
      expect(replayed.activities).toEqual(['run_result/result'])
    })
  )

  it.effect('reports a Run a test scripted startRun to find, with its status, also replayed from the journal', () =>
    Effect.gen(function* () {
      const loop = pm(() => startRun('plan-m1', plan, { missionId: 'm1' }, { idempotencyKey: 'plan:m1' }))
      const found = { runId: 'plan-run-1', status: 'completed', startedByRunId: 'earlier-pm' }

      const ran = yield* testLoop(loop, { input: {}, hostSteps: { 'plan-m1': found } })
      const replayed = yield* testLoop(loop, { input: {}, journal: ran.journal })

      expect(ran.startedRuns).toEqual([
        {
          runId: 'plan-run-1',
          loop: 'plan',
          step: 'plan-m1',
          status: 'completed',
          request: { loop: 'plan', input: { missionId: 'm1' }, idempotencyKey: 'plan:m1' }
        }
      ])
      expect(replayed.startedRuns.map(started => started.status)).toEqual(['completed'])
    })
  )
})
