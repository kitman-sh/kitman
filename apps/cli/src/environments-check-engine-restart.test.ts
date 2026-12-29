import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { EngineUnderTest } from '@kitman/agent-runtime/environment/engine-suite.test-support'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import { counts, countingIn, wholeOutput } from './counting-check.test-support'
import { checkedWork, verifications } from './environment-checks.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'

realEngineTests(it => {
  it.effect(
    "ends a Verification's check with its whole output, run once, after its Engine restarts",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, left, runnerId } = yield* verifications

        const work = checkedWork(yield* checkedOrigin({ main: {}, feature: {} }), [{ name: 'counts', command: counts }])

        const running = yield* Effect.forkChild(verify(work))
        yield* countingIn(runnerId)
        yield* (yield* EngineUnderTest).restart

        expect((yield* Fiber.join(running)).evidence?.head.checks).toMatchObject([
          { name: 'counts', status: 'passed', outputTail: wholeOutput }
        ])
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )
})
