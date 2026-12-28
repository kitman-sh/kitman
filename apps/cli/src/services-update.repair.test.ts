import { describe, expect, it } from '@effect/vitest'
import { unixSocketsAllowed } from '@kitman/agent-runtime/unix-sockets.test-support'
import * as Effect from 'effect/Effect'
import { EngineListTimeout } from './runner-engine'
import { engineUnitOf, makeRunnerId, neverAnswers, setup } from './services-update.test-support'
import { cliTest } from './test-support'

const runnerId = makeRunnerId()

const engineUnit = engineUnitOf(runnerId)

describe.skipIf(!unixSocketsAllowed)('the services beside a Runner that updated itself', () => {
  it.live(
    'are repaired by a person who installs an Engine that does not answer again, unless VMs of it run',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const { services, install, setProcesses, engineVersion, installOver } = yield* setup(home, runnerId)
          yield* installOver(neverAnswers)
          yield* setProcesses('supervisor', 'vm-3')

          expect(yield* Effect.flip(install)).toMatchObject({
            message: expect.stringContaining(`systemctl --user kill --signal=SIGKILL ${engineUnit}`)
          })
          expect(services.calls).not.toContain(`systemctl --user kill --signal=SIGKILL ${engineUnit}`)

          yield* setProcesses('supervisor')
          yield* install
          expect(yield* engineVersion).toBe('2.0.0')
        }).pipe(Effect.provideService(EngineListTimeout, '500 millis'))
      ),
    60_000
  )
})
