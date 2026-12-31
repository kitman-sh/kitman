import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { agent, defineLoop, testLoop } from './index'

const worker = agent('worker')

const Tickets = Schema.Struct({
  tickets: Schema.Array(Schema.String).check(Schema.makeFilter(tickets => new Set(tickets).size === tickets.length))
})

const roundLoop = (round?: number) =>
  defineLoop({
    id: 'round-test',
    title: 'Round test',
    input: Schema.Struct({}),
    output: Schema.String,
    agents: { worker: 'worker' },
    checkout: 'read',
    capabilities: ['agent_work'],
    run: () =>
      worker('plan', {
        prompt: 'Plan it',
        output: Tickets,
        ...(round === undefined ? undefined : { round })
      }).pipe(
        Effect.as('planned'),
        Effect.catchTag('StepFailed', error => Effect.succeed(error.message))
      )
  })

describe('the Loop round of an agent Step', () => {
  it.effect('keeps round on a send-back launch while its journal name advances', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(roundLoop(2), {
        input: {},
        outputs: { plan: { tickets: ['api', 'api'] } },
        sentBack: { plan: [{ tickets: ['api'] }] }
      })

      expect(run.result).toEqual(Exit.succeed('planned'))
      expect(run.agentLaunches.map(launch => launch.round)).toEqual([2, 2])
      expect(Object.keys(run.journal.deferreds)).toEqual(['agent_work/plan', 'agent_work#2/plan'])
    })
  )

  it.effect('omits round when the Step passes none', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(roundLoop(), {
        input: {},
        outputs: { plan: { tickets: ['api'] } }
      })

      expect(run.result).toEqual(Exit.succeed('planned'))
      expect(run.agentLaunches).toHaveLength(1)
      expect(run.agentLaunches[0]).not.toHaveProperty('round')
    })
  )

  it.effect(
    'fails with StepFailed naming the Step before anything is launched when round is not a positive integer',
    () =>
      Effect.gen(function* () {
        for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
          const run = yield* testLoop(roundLoop(invalid), {
            input: {},
            outputs: { plan: { tickets: ['api'] } }
          })

          expect(run.result).toEqual(
            Exit.succeed(`Step "plan" failed: Step "plan" round must be a positive integer; got ${String(invalid)}`)
          )
          expect(run.agentLaunches).toEqual([])
        }
      })
  )
})
