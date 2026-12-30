import { describe, expect, it } from '@effect/vitest'
import { unixSocketsAllowed } from '@kitman/agent-runtime/unix-sockets.test-support'
import { RunnerProblemReport } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Schema from 'effect/Schema'
import * as Schedule from 'effect/Schedule'
import * as TestClock from 'effect/testing/TestClock'
import { machine } from './fake-engine-release.test-support'
import { engineUnitOf, makeRunnerId, neverAnswers, setup } from './services-update.test-support'
import { cliTest, exists, logged, readText } from './test-support'

const egressUnitOf = (runnerId: string) => `kitman-egress-${runnerId}.service`

const otherEgress = (version: string) =>
  `#!/bin/sh\nexec '${process.execPath}' '${import.meta.dirname}/other-egress.fixture.ts' ${version} "$@"\n`

const until = (check: () => boolean) =>
  Effect.sync(check).pipe(
    Effect.repeat({ until: held => held, schedule: Schedule.spaced('20 millis') }),
    Effect.timeout('20 seconds')
  )

/** Has the test clock move until `fiber` ends, slowly enough for services to start; how many seconds that took. */
const finished = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Effect.gen(function* () {
    let seconds = 0

    while (fiber.pollUnsafe() === undefined && seconds < 400) {
      yield* TestClock.withLive(Effect.sleep('50 millis'))
      yield* TestClock.adjust('1 second')
      seconds += 1
    }

    yield* Fiber.join(fiber)

    return seconds
  })

const runnerId = makeRunnerId()

const engineUnit = engineUnitOf(runnerId)

const egressUnit = egressUnitOf(runnerId)

describe.skipIf(!unixSocketsAllowed)('the services beside a Runner that updated itself', () => {
  it.live('take their new versions at once when no Environment runs', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* setup(home, runnerId)
        const token = yield* machine.control.binding

        expect(yield* machine.outdated).toEqual(['Egress', 'Engine'])

        yield* machine.update.pipe(Effect.timeout('20 seconds'))

        expect(yield* machine.engineVersion).toBe('2.0.0')
        expect(yield* machine.unitOf(egressUnit)).toContain('/versions/0.2.0/kitman egress serve')
        // Running VMs would hold both.
        expect(yield* machine.control.binding).toEqual(token)
        expect(yield* machine.versions).toEqual({ engine: ['2.0.0'], egress: ['0.2.0'] })
        expect(yield* machine.outdated).toEqual([])
        expect(machine.updater.problems()).toEqual([])
        expect(machine.updater.report()).toBeUndefined()
        expect(machine.switched()).toBe(1)
        expect(yield* exists(machine.beforeSwitch)).toBe(false)
        expect(yield* exists(machine.waitFile)).toBe(false)
      })
    )
  )

  it.live('take their new versions when only the spare is left, which is deleted first and made again after', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { keepSpare, spares, update, updater, engineVersion } = yield* setup(home, runnerId)
        yield* keepSpare
        yield* update.pipe(Effect.timeout('20 seconds'))

        expect(yield* engineVersion).toBe('2.0.0')
        expect(spares).toEqual(['1.0.0', '2.0.0'])
        expect(updater.problems()).toEqual([])
      })
    )
  )

  it.live('keep their old versions while an Environment runs or is paused, and take the new ones after it ends', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, setMachines, updater, update, engineVersion, versions, switched } = yield* setup(
          home,
          runnerId
        )

        yield* setMachines([machine('run-1'), machine('run-2', 'paused')])
        const pids = [services.pid(engineUnit), services.pid(egressUnit)]
        const updating = yield* Effect.forkChild(update)

        yield* until(() => updater.report()?.runIds.length === 2)

        expect(updater.report()).toMatchObject({ engine: '2.0.0', egress: '0.2.0', runIds: ['run-1', 'run-2'] })
        expect(updater.claiming()).toBe(true)
        expect(yield* versions).toEqual({
          engine: expect.arrayContaining(['1.0.0', '2.0.0']),
          egress: expect.arrayContaining(['0.1.0', '0.2.0'])
        })

        yield* setMachines([machine('run-2', 'paused')])
        yield* until(() => updater.report()?.runIds.length === 1)
        yield* Effect.sleep('1500 millis')

        expect(yield* engineVersion).toBe('1.0.0')
        expect([services.pid(engineUnit), services.pid(egressUnit)]).toEqual(pids)
        expect(switched()).toBe(0)

        yield* setMachines([])
        yield* Fiber.join(updating).pipe(Effect.timeout('20 seconds'))

        expect(yield* engineVersion).toBe('2.0.0')
        expect(services.pid(egressUnit)).not.toBe(pids[1])
      })
    )
  )

  it.live('stay as they are when a person installs the Engine again while an Environment runs', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, setMachines, install, engineVersion } = yield* setup(home, runnerId)
        yield* setMachines([machine('run-1')])
        const pid = services.pid(engineUnit)

        yield* install

        expect(yield* logged).toContain('stays at smolvm 1.0.0 while Environments run on it')
        expect(yield* engineVersion).toBe('1.0.0')
        expect(services.pid(engineUnit)).toBe(pid)

        yield* setMachines([])
        yield* install

        expect(yield* engineVersion).toBe('2.0.0')
      })
    )
  )

  it.live('take their new versions when a person installs the Engine again and only the spare is there', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { keepSpare, install, engineVersion } = yield* setup(home, runnerId)
        yield* keepSpare
        yield* install

        expect(yield* engineVersion).toBe('2.0.0')
      })
    )
  )

  it.effect(
    'replace an Engine that does not answer once no VM of it runs, and report update_failed until then',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const { updater, update, setProcesses, engineVersion, installOver } = yield* TestClock.withLive(
            setup(home, runnerId)
          )

          yield* TestClock.withLive(installOver(neverAnswers))
          yield* setProcesses('supervisor', 'vm-3')
          const updating = yield* Effect.forkChild(update)

          while (updater.problems().length === 0) {
            yield* TestClock.withLive(Effect.sleep('20 millis'))
            yield* TestClock.adjust('1 second')
          }

          const [problem] = updater.problems()
          expect(problem).toMatchObject({
            code: 'update_failed',
            message: expect.stringContaining('the Engine does not say when they end'),
            fix: expect.stringContaining(`kitman runner engine install --runner ${runnerId}`)
          })
          expect(Schema.is(RunnerProblemReport)(problem)).toBe(true)
          expect(updating.pollUnsafe()).toBeUndefined()

          yield* setProcesses('supervisor')
          yield* finished(updating)

          expect(yield* TestClock.withLive(engineVersion)).toBe('2.0.0')
          expect(updater.problems()).toEqual([])
        })
      ),
    60_000
  )

  it.effect(
    'get their old version back when the new one does not answer within 60 seconds, reported as update_failed',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const { updater, update, engineVersion, unitOf, switched, beforeSwitch } = yield* TestClock.withLive(
            setup(home, runnerId, { newEngine: neverAnswers })
          )

          const unit = yield* unitOf(engineUnit)
          const updating = yield* Effect.forkChild(update)
          const seconds = yield* finished(updating)

          expect(seconds).toBeGreaterThanOrEqual(60)
          expect(yield* TestClock.withLive(engineVersion)).toBe('1.0.0')
          expect(yield* unitOf(engineUnit)).toBe(unit)
          // The other service is none the worse for it.
          expect(yield* unitOf(egressUnit)).toContain('/versions/0.2.0/kitman')
          expect(updater.claiming()).toBe(true)
          expect(switched()).toBe(1)
          expect(yield* exists(beforeSwitch)).toBe(false)

          const [problem, ...others] = updater.problems()

          expect(others).toEqual([])
          expect(problem).toMatchObject({
            code: 'update_failed',
            message: expect.stringContaining('Updating the Engine to 2.0.0 failed at the switch step'),
            fix: expect.stringContaining(`kitman runner restart ${runnerId}`)
          })
          expect(problem?.message).toContain('The version before runs again.')
          expect(Schema.is(RunnerProblemReport)(problem)).toBe(true)
        })
      ),
    60_000
  )

  it.effect(
    'get their old version back from the next Runner when the one that switched them was cut off',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const machine = yield* TestClock.withLive(setup(home, runnerId, { newEngine: neverAnswers }))
          const unit = yield* machine.unitOf(engineUnit)
          const cutOff = yield* Effect.forkChild(machine.update)

          while ((yield* machine.unitOf(engineUnit)) === unit) {
            yield* TestClock.withLive(Effect.sleep('50 millis'))
            yield* TestClock.adjust('100 millis')
          }

          yield* Fiber.interrupt(cutOff)

          expect(yield* readText(machine.beforeSwitch)).toBe(unit)

          // The Engine cannot say that no Environment runs, and none can have started.
          yield* TestClock.withLive(machine.services.manager.run('systemctl', ['--user', 'stop', engineUnit]))
          expect(yield* machine.outdated).toEqual(['Engine'])
          yield* finished(yield* Effect.forkChild(machine.update))

          expect(yield* TestClock.withLive(machine.engineVersion)).toBe('1.0.0')
          expect(yield* machine.unitOf(engineUnit)).toBe(unit)
          expect(yield* exists(machine.beforeSwitch)).toBe(false)
          expect(machine.updater.problems()).toMatchObject([{ code: 'update_failed' }])
        })
      ),
    60_000
  )

  it.live('include an Egress from before its control socket named a version, which the new Runner uses meanwhile', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, setMachines, updater, update, control, egressProblem } = yield* setup(home, runnerId, {
          oldEgress: otherEgress('before')
        })

        yield* setMachines([machine('run-1')])
        const pid = services.pid(egressUnit)

        expect(yield* control.version).toEqual({ control: 1 })
        expect(yield* egressProblem).toBeUndefined()

        const updating = yield* Effect.forkChild(update)
        yield* until(() => updater.report()?.runIds.length === 1)

        expect(updater.claiming()).toBe(true)
        expect(services.pid(egressUnit)).toBe(pid)

        yield* setMachines([])
        yield* Fiber.join(updating).pipe(Effect.timeout('20 seconds'))

        expect(yield* control.version).toEqual({
          control: 2,
          swapsSecrets: true,
          bindsToRepositories: true,
          holdsToUse: true
        })
      })
    )
  )

  it.live('include an Egress of an unknown control version, which runs on but gets no new Environment', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, setMachines, updater, update, install, control, egressProblem } = yield* setup(
          home,
          runnerId,
          {
            oldEgress: otherEgress('3')
          }
        )

        yield* setMachines([machine('run-1')])
        const pid = services.pid(egressUnit)

        expect(yield* egressProblem).toMatchObject({
          code: 'egress_down',
          message: expect.stringContaining('a version this Runner cannot use')
        })

        yield* install
        const updating = yield* Effect.forkChild(update)
        yield* until(() => updater.report()?.runIds.length === 1)

        // It claims no work that needs one, without waiting 24 hours.
        expect(updater.claiming()).toBe(false)
        expect(services.pid(egressUnit)).toBe(pid)

        yield* setMachines([])
        yield* Fiber.join(updating).pipe(Effect.timeout('20 seconds'))

        expect(yield* control.version).toEqual({
          control: 2,
          swapsSecrets: true,
          bindsToRepositories: true,
          holdsToUse: true
        })
        expect(yield* egressProblem).toBeUndefined()
        expect(updater.claiming()).toBe(true)
      })
    )
  )
})
