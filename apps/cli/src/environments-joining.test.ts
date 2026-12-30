import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { runCommand } from '@kitman/agent-runtime/command'
import * as Effect from 'effect/Effect'
import { keptEngineArchive } from './engine-downloads.test-support'
import { obstacle } from './environments.test-support'
import { checksLeft, nothingLeft, refusedKvm, servicesOf, steps } from './pairing.test-support'
import { bareEnv as env, bareMachine } from './bare-machine.test-support'
import { makeProcessServiceManager } from './process-service-manager.test-support'
import { cliTest, exists, failureMessage, logged } from './test-support'

const archive = await Effect.runPromise(keptEngineArchive.pipe(Effect.provide(BunServices.layer)))

describe.skipIf(obstacle !== undefined)('kitman pair --vm on a machine with KVM and nothing else', () => {
  it.live(
    'joins it and passes a first check in an Environment',
    () =>
      cliTest(
        home =>
          Effect.gen(function* () {
            const { api, services, kitman, runnerId } = yield* bareMachine(
              home,
              yield* makeProcessServiceManager(home),
              archive
            )

            yield* kitman(['pair', 'kp_vm', '--vm'])

            expect(yield* logged).toMatch(/First check: passed in \d+\.\d s/u)
            expect(steps(api)).toEqual(['checking_machine', 'installing', 'first_check', 'ready'])

            for (const unit of servicesOf(runnerId)) expect(services.pid(unit)).toBeDefined()

            expect(yield* checksLeft(home)).toEqual(nothingLeft)
          }),
        env
      ),
    600_000
  )

  it.live(
    'leaves nothing of its Engine when the check of KVM fails after a VM ran, and registers nothing',
    () =>
      cliTest(
        home =>
          Effect.gen(function* () {
            const services = yield* Effect.context<BunServices.BunServices>()
            let opened = 0
            let during: Effect.Success<ReturnType<typeof checksLeft>> | undefined

            const machine = yield* bareMachine(home, yield* makeProcessServiceManager(home), archive, device =>
              Effect.suspend(() => {
                opened += 1

                if (opened <= 2) return device

                return checksLeft(home).pipe(
                  Effect.tap(found => Effect.sync(() => void (during = found))),
                  Effect.as(refusedKvm),
                  Effect.orDie,
                  Effect.provide(services)
                )
              })
            )

            const { api, kitman } = machine

            expect(yield* failureMessage(kitman(['pair', 'kp_vm', '--vm']))).toContain('no longer can')

            expect(during?.directories).toHaveLength(1)
            expect(during?.processes.length).toBeGreaterThan(0)
            expect(yield* checksLeft(home)).toEqual(nothingLeft)
            expect(yield* exists(`${home}/.kitman`)).toBe(false)
            expect(yield* exists(`${home}/.config/systemd`)).toBe(false)
            expect(yield* runCommand('/usr/bin/ss', ['--unix', '--listening', '--no-header'])).not.toContain(home)
            expect(api.runners).toEqual([])
            expect(steps(api)).toEqual(['checking_machine', 'failed'])
          }),
        env
      ),
    300_000
  )
})
