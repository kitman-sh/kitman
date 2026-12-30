import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as TestClock from 'effect/testing/TestClock'
import { noVmForImageBuild, type VmHold } from './image-build-vm'

const egressDown: VmHold = { reason: 'Egress does not answer', passes: true }

describe('a `build` that needs a VM', () => {
  it.effect('waits for what passes by itself, then runs', () =>
    Effect.gen(function* () {
      let hold: VmHold | undefined = egressDown
      const waiting = yield* Effect.forkChild(noVmForImageBuild(Effect.sync(() => hold)))

      yield* TestClock.adjust('1 minute')
      expect(waiting.pollUnsafe()).toBeUndefined()

      hold = undefined
      yield* TestClock.adjust('5 seconds')
      expect(yield* Fiber.join(waiting)).toBeUndefined()
    })
  )

  it.effect('gives the reason at once for what does not pass by itself', () =>
    Effect.gen(function* () {
      expect(yield* noVmForImageBuild(Effect.succeed({ reason: 'no KVM', passes: false }))).toBe('no KVM')
    })
  )

  it.effect('gives the reason when it waited too long', () =>
    Effect.gen(function* () {
      const waiting = yield* Effect.forkChild(noVmForImageBuild(Effect.succeed(egressDown)))
      yield* TestClock.adjust('31 minutes')
      expect(yield* Fiber.join(waiting)).toBe('Egress does not answer')
    })
  )
})
