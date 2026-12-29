import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { environmentObstacle } from '@kitman/agent-runtime/environment/environment-obstacle.test-support'
import { makeStepProcesses, systemdScopes, systemProcessTable } from '@kitman/agent-runtime/step-processes'
import * as Effect from 'effect/Effect'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { fixture, leftAfterAMinute, realVmTestProcess, stillThere, allOf } from './real-vm-test-process.test-support'

const obstacle = await Effect.runPromise(environmentObstacle().pipe(Effect.provide(BunServices.layer)))

describe.skipIf(obstacle !== undefined)('the Engine and Egress of a real-VM test', () => {
  it.live(
    'are gone with their VM and folders within 60 seconds of the test process being killed',
    () =>
      Effect.gen(function* () {
        const { handle, started } = yield* realVmTestProcess()

        expect(yield* stillThere(started)).toEqual(allOf(started))

        yield* handle.kill({ killSignal: 'SIGKILL' })

        expect(yield* leftAfterAMinute(started)).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    300_000
  )

  it.live(
    'are gone with their VM and folders within 60 seconds of a Runner ending the Step or check that runs the test',
    () =>
      Effect.gen(function* () {
        const runner = makeStepProcesses(yield* systemProcessTable, { scopes: yield* systemdScopes })
        const [runnerId, attemptId] = [SecureRandom.uuidV4Unsafe(), SecureRandom.uuidV4Unsafe()]
        const { started } = yield* realVmTestProcess(yield* runner.contain(runnerId, attemptId, fixture, 'compute'))

        expect(yield* stillThere(started)).toEqual(allOf(started))

        expect(yield* runner.reapAttempt(runnerId, attemptId)).toEqual([])

        expect(yield* leftAfterAMinute(started)).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    300_000
  )
})
