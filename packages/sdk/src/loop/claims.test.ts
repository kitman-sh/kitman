import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { claim, defineLoop, letGo, testLoop, type ClaimResult, type LoopCapability } from './index'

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
