import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { agent, defineLoop, step, testLoop, verify, type ResourceClass } from './index'

const worker = agent('worker')

const Output = Schema.Struct({ done: Schema.Boolean })

const work = (name: string, resourceClass?: ResourceClass) =>
  worker(name, { prompt: name, output: Output, ...(resourceClass === undefined ? undefined : { resourceClass }) })

/** Its Steps run as `compute`, except one that asks for its own class. */
const built = step('built', {
  payload: {},
  success: Schema.Void,
  resourceClass: 'compute',
  run: () =>
    Effect.gen(function* () {
      yield* work('inherits')
      yield* work('own', 'exclusive')
    }).pipe(Effect.orDie)
})

const loopIn = (resourceClass?: ResourceClass) =>
  defineLoop({
    id: 'classes',
    title: 'Classes',
    input: Schema.Struct({}),
    output: Schema.Void,
    agents: { worker: 'worker' },
    checkout: 'read',
    capabilities: ['agent_work', 'verify'],
    ...(resourceClass === undefined ? undefined : { resourceClass }),
    run: () =>
      Effect.gen(function* () {
        yield* work('plan')
        yield* built({})
        yield* verify('checks', { revision: 'head' })
        yield* verify('alone', { revision: 'head', isolated: true })
        yield* verify('light', { revision: 'head', resourceClass: 'io' })
      }).pipe(Effect.orDie)
  })

const passed = { revision: 'head', tree: 'tree', passed: true, checks: [] }

const classesOf = (resourceClass?: ResourceClass) =>
  Effect.map(
    testLoop(loopIn(resourceClass), {
      input: {},
      outputs: { plan: { done: true }, 'built/inherits': { done: true }, 'built/own': { done: true } },
      verifications: { checks: passed, alone: passed, light: passed }
    }),
    run =>
      Object.fromEntries(
        [...run.agentLaunches, ...run.verifyLaunches].map(launch => [launch.step, launch.resourceClass ?? 'default'])
      )
  )

describe('the resource class of a Step', () => {
  it.effect("is its own, else that of the defined Step it runs in, else Kitman's default", () =>
    Effect.gen(function* () {
      expect(yield* classesOf()).toEqual({
        plan: 'default',
        'built/inherits': 'compute',
        'built/own': 'exclusive',
        checks: 'default',
        alone: 'exclusive',
        light: 'io'
      })
    })
  )

  it.effect("is its Loop's when neither it nor a defined Step around it says", () =>
    Effect.gen(function* () {
      expect(yield* classesOf('exclusive')).toEqual({
        plan: 'exclusive',
        'built/inherits': 'compute',
        'built/own': 'exclusive',
        checks: 'exclusive',
        alone: 'exclusive',
        light: 'io'
      })
    })
  )
})
