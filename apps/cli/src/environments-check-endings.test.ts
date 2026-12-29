import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { CheckStalled, makeCheckHistory } from '@kitman/agent-runtime/check-stall'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Schedule from 'effect/Schedule'
import { checkedWork, usesPostgres, verifications } from './environment-checks.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'

realEngineTests(it => {
  it.effect(
    'leaves no Environment after a Verification that is cancelled, or whose check times out',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, left, sizes } = yield* verifications

        const work = checkedWork(yield* checkedOrigin({ main: {}, feature: {} }), [
          { name: 'slow', command: 'sleep 600' },
          { name: 'next', command: '! grep -lzx "60[0]" /proc/[0-9]*/cmdline' }
        ])

        const timedOut = yield* verify(work, { checkTimeout: '3 seconds' })

        expect(timedOut.evidence?.head.checks).toMatchObject([
          { name: 'slow', status: 'failed', outputTail: 'Timed out' },
          { name: 'next', status: 'passed' }
        ])
        expect(yield* left).toEqual([])

        const cancelled = { ...work, id: `${work.id}-cancelled` }
        const running = yield* Effect.forkChild(verify(cancelled))

        // The setup's size is finished once the check starts.
        yield* Effect.sync(() => sizes.some(size => size.workUnitId === cancelled.id)).pipe(
          Effect.repeat({ until: measured => measured, schedule: Schedule.spaced('100 millis') }),
          Effect.timeout('60 seconds')
        )
        expect(yield* left).toHaveLength(1)
        yield* Fiber.interrupt(running)
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )

  it.effect(
    'ends a check in an Environment that makes no progress, however busy its Postgres is',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify } = yield* verifications

        const busy =
          'docker exec --detach "$(docker ps --quiet)" sh -c "while :; do :; done" && exec sleep 600 >/dev/null'

        const stalled = yield* Effect.flip(
          verify(checkedWork(yield* checkedOrigin(usesPostgres), []), {
            checkHistory: makeCheckHistory({ floor: '20 seconds' }),
            resolveChecks: () => Effect.succeed({ checks: [{ name: 'database', command: busy }] })
          })
        )

        expect(stalled).toBeInstanceOf(CheckStalled)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )
})
