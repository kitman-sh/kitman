import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { environmentObstacle } from '@kitman/agent-runtime/environment/environment-obstacle.test-support'
import * as Effect from 'effect/Effect'
import { allOf, leftAfterAMinute, realVmTestProcess, stillThere } from './real-vm-test-process.test-support'

const obstacle = await Effect.runPromise(environmentObstacle().pipe(Effect.provide(BunServices.layer)))

describe.skipIf(obstacle !== undefined)('the Engine and Egress of a real-VM test', () => {
  it.live(
    'keep running with their VM and folders when another test process starts beside them and is killed',
    () =>
      Effect.gen(function* () {
        const { started: kept } = yield* realVmTestProcess()
        const killed = yield* realVmTestProcess()

        expect(yield* stillThere(kept)).toEqual(allOf(kept))

        yield* killed.handle.kill({ killSignal: 'SIGKILL' })

        expect(yield* leftAfterAMinute(killed.started)).toEqual([])
        expect(yield* stillThere(kept)).toEqual(allOf(kept))
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    300_000
  )
})
