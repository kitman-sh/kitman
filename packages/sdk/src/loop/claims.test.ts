import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import {
  claim,
  defineLoop,
  letGo,
  step,
  StepFailed,
  testLoop,
  type ClaimResult,
  type LoopCapability,
  type LoopServices,
  type StepError
} from './index'

const deployer = (capabilities: readonly LoopCapability[], takeOverOwnLoop?: boolean) =>
  defineLoop({
    id: 'deployer',
    input: Schema.Struct({}),
    output: Schema.String,
    title: 'Sample',
    agents: {},
    checkout: 'none',
    capabilities,
    run: () =>
      Effect.gen(function* () {
        const held = yield* claim('stage', {
          resource: 'stage',
          ...(takeOverOwnLoop === undefined ? undefined : { takeOverOwnLoop })
        })

        yield* letGo('let-go', held)

        return held.takenOverFrom === undefined ? 'claimed' : `took over from ${held.takenOverFrom.runId}`
      })
  })

const holder = (sameLoop: boolean) =>
  ({ runId: 'run-0', loopId: 'deployer', status: 'failed', reason: 'Smoke test failed', sameLoop }) as const

const kept = (sameLoop: boolean): ClaimResult => ({ status: 'kept', resource: 'stage', holder: holder(sameLoop) })

const stepsOf = (run: { readonly steps: readonly { readonly name: string; readonly kind: string }[] }) =>
  run.steps.map(step => [step.name, step.kind])

describe('claim', () => {
  it.effect('holds a free resource and lets it go', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(deployer(['claim']), { input: {} })

      expect(run.result).toEqual(Exit.succeed('claimed'))
      expect(stepsOf(run)).toEqual([
        ['stage', 'claim'],
        ['let-go', 'let_go']
      ])
    })
  )

  it.effect('offers a resource kept by a failed Run, taking it over by default when it is the same Loop', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(deployer(['claim', 'ask']), {
        input: {},
        claims: {
          stage: kept(true),
          'stage-take-over': { status: 'granted', resource: 'stage', takenOverFrom: holder(true) }
        }
      })

      expect(run.result).toEqual(Exit.succeed('took over from run-0'))
      expect(stepsOf(run)).toEqual([
        ['stage', 'claim'],
        ['stage-offer', 'ask'],
        ['stage-take-over', 'claim'],
        ['let-go', 'let_go']
      ])
    })
  )

  it.effect('leaves a resource another Loop kept unless a person says to take it over', () =>
    Effect.gen(function* () {
      const left = yield* testLoop(deployer(['claim', 'ask']), { input: {}, claims: { stage: kept(false) } })

      expect(Exit.isFailure(left.result)).toBe(true)
      expect(String(left.result)).toContain('stage was left to Run run-0')

      const taken = yield* testLoop(deployer(['claim', 'ask']), {
        input: {},
        claims: { stage: kept(false) },
        answers: { 'stage-offer': 'Take it over' }
      })

      expect(taken.result).toEqual(Exit.succeed('claimed'))
    })
  )

  it.effect('without the ask capability takes the default without asking', () =>
    Effect.gen(function* () {
      const same = yield* testLoop(deployer(['claim']), { input: {}, claims: { stage: kept(true) } })

      expect(stepsOf(same)).toEqual([
        ['stage', 'claim'],
        ['stage-take-over', 'claim'],
        ['let-go', 'let_go']
      ])

      const other = yield* testLoop(deployer(['claim']), { input: {}, claims: { stage: kept(false) } })

      expect(Exit.isFailure(other.result)).toBe(true)
    })
  )

  it.effect('with takeOverOwnLoop takes over from its own Loop without asking, and still asks about another', () =>
    Effect.gen(function* () {
      const own = yield* testLoop(deployer(['claim', 'ask'], true), {
        input: {},
        claims: {
          stage: kept(true),
          'stage-take-over': { status: 'granted', resource: 'stage', takenOverFrom: holder(true) }
        }
      })

      expect(own.result).toEqual(Exit.succeed('took over from run-0'))
      expect(stepsOf(own)).toEqual([
        ['stage', 'claim'],
        ['stage-take-over', 'claim'],
        ['let-go', 'let_go']
      ])

      const other = yield* testLoop(deployer(['claim', 'ask'], true), {
        input: {},
        claims: { stage: kept(false) },
        answers: { 'stage-offer': 'Take it over' }
      })

      expect(stepsOf(other)).toContainEqual(['stage-offer', 'ask'])
    })
  )
})

const scoping = (run: () => Effect.Effect<unknown, StepError, LoopServices>) =>
  defineLoop({
    id: 'scoping',
    input: Schema.Struct({}),
    output: Schema.Void,
    title: 'Sample',
    agents: {},
    checkout: 'none',
    capabilities: ['claim'],
    run: () => Effect.orDie(run())
  })

/** Runs the Loop, giving each claim and let-go it sent, with the claims a let-go ends. */
const requested = (loop: ReturnType<typeof scoping>) =>
  Effect.gen(function* () {
    const sent: string[] = []

    const run = yield* testLoop(loop, {
      input: {},
      claimed: request =>
        Effect.sync(() => {
          sent.push(
            `${request.action} ${request.step}${request.claims === undefined ? '' : ` [${request.claims.join(', ')}]`}`
          )

          return undefined
        })
    })

    expect(Exit.isSuccess(run.result)).toBe(true)

    return sent
  })

const holdingIn = (name: string, end: Effect.Effect<void, StepFailed> = Effect.void) =>
  step(name, { payload: {}, run: () => Effect.andThen(claim('hold', { resource: 'stage' }), end) })

describe('a claim taken in a defined Step', () => {
  it.effect('is let go when the Step ends with an outcome or a failure', () =>
    Effect.gen(function* () {
      const failing = holdingIn(
        'failing',
        Effect.fail(new StepFailed({ step: 'failing', reason: 'Smoke test failed' }))
      )

      expect(
        yield* requested(scoping(() => Effect.andThen(holdingIn('deploying')({}), Effect.exit(failing({})))))
      ).toEqual([
        'claim deploying/hold',
        'let_go deploying/hold [deploying/hold]',
        'claim failing/hold',
        'let_go failing/hold [failing/hold]'
      ])
    })
  )

  it.effect('with `keep: "run"`, or outside any defined Step, is held until the Run ends', () =>
    Effect.gen(function* () {
      const deploying = step('deploying', {
        payload: {},
        run: () => Effect.asVoid(claim('deploy', { resource: 'prod', keep: 'run' }))
      })

      expect(
        yield* requested(scoping(() => Effect.andThen(deploying({}), claim('turn', { resource: 'merge' }))))
      ).toEqual(['claim deploying/deploy', 'claim turn'])
    })
  )

  it.effect('with `keep: "caller"`, is let go when the Step that called its Step ends', () =>
    Effect.gen(function* () {
      const claiming = step('claiming', {
        payload: {},
        run: () => Effect.asVoid(claim('hold', { resource: 'stage', keep: 'caller' }))
      })

      const deploying = step('deploying', {
        payload: {},
        run: () => Effect.andThen(claiming({}), claim('after', { resource: 'merge' }))
      })

      expect(yield* requested(scoping(() => deploying({})))).toEqual([
        'claim deploying/claiming/hold',
        'claim deploying/after',
        'let_go deploying/claiming/hold [deploying/claiming/hold]',
        'let_go deploying/after [deploying/after]'
      ])
    })
  )

  it.effect('let go early is not let go again when its Step ends, and its let-go ends only that claim', () =>
    Effect.gen(function* () {
      const early = step('early', {
        payload: {},
        run: () =>
          Effect.gen(function* () {
            const held = yield* claim('hold', { resource: 'stage' })

            yield* claim('other', { resource: 'stage' })
            yield* letGo('let-go', held)
          })
      })

      expect(yield* requested(scoping(() => early({})))).toEqual([
        'claim early/hold',
        'claim early/other',
        'let_go early/let-go [early/hold]',
        'let_go early/other [early/other]'
      ])
    })
  )

  it.live('is let go with the Step it was taken in when taken in a Step called in it that a timeout stopped', () =>
    Effect.gen(function* () {
      const around = step('around', {
        payload: {},
        run: () => Effect.asVoid(Effect.timeoutOption(holdingIn('lost', Effect.never)({}), '20 millis'))
      })

      expect(yield* requested(scoping(() => around({})))).toEqual([
        'claim around/lost/hold',
        'let_go around/lost/hold [around/lost/hold]'
      ])
    })
  )
})
