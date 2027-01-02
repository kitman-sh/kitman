import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { EngineUnderTest } from '@kitman/agent-runtime/environment/engine-suite.test-support'
import * as Effect from 'effect/Effect'
import { agentRunnerOn, expectFinishedOnce, threeLines } from './agent-runner.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'

realEngineTests(it => {
  it.effect(
    'finishes a Step whose Engine restarts while its agent works',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { restart } = yield* EngineUnderTest

        const ran = yield* agentRunnerOn(threeLines, call => (call === 1 ? restart : Effect.void))

        yield* expectFinishedOnce(ran)
        expect(ran.claims).toBe(1)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'finishes a Step whose Egress stops for 30 seconds while its agent works',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        let hasStopped = false

        const ran = yield* agentRunnerOn(threeLines, (call, { egress }) => {
          if (call !== 1 || hasStopped) return Effect.void
          hasStopped = true

          return Effect.andThen(egress.stop, Effect.asVoid(Effect.forkDetach(Effect.delay(egress.start, '30 seconds'))))
        })

        yield* expectFinishedOnce(ran)
        expect(hasStopped).toBe(true)
        expect(ran.claims).toBe(1)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
