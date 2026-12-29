import { describe, expect, it } from '@effect/vitest'
import { Engine, EnvironmentImage, GiB } from '@kitman/agent-runtime/environment/engine'
import { type PausableEngine, pausableEngine } from '@kitman/agent-runtime/environment/engine-pause'
import { makeInMemoryEngine } from '@kitman/agent-runtime/environment/in-memory-engine.test-support'
import { programEngine } from '@kitman/agent-runtime/program-environments.test-support'
import { unixSocketsAllowed } from '@kitman/agent-runtime/unix-sockets.test-support'
import { RunnerProblemReport } from '@kitman/core'
import { TestFailure } from '@kitman/core/test-failure'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import * as Schedule from 'effect/Schedule'
import * as TestClock from 'effect/testing/TestClock'
import { machine } from './fake-engine-release.test-support'
import type { ServiceUpdate } from './service-switch'
import { joinedUpdateFailures, servicesUpdater } from './services-update'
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

        expect(yield* control.version).toEqual({ control: 2, swapsSecrets: true, bindsToRepositories: true })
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

        expect(yield* control.version).toEqual({ control: 2, swapsSecrets: true, bindsToRepositories: true })
        expect(yield* egressProblem).toBeUndefined()
        expect(updater.claiming()).toBe(true)
      })
    )
  )
})

describe('an update of the services that waits', () => {
  const spec = {
    runnerId,
    work: { kind: 'check', runId: 'run-1', workUnitId: 'unit-1', repoBindingId: undefined },
    image: EnvironmentImage.make(`registry.test/environment@sha256:${'0'.repeat(64)}`),
    cpus: 1,
    memory: GiB.make(1)
  } as const

  const waiting = (home: string) =>
    Effect.gen(function* () {
      const memory = makeInMemoryEngine()
      const engine = pausableEngine(Context.get(yield* Layer.build(memory.layer), Engine))
      const taken: string[] = []
      let downloads: 'fail' | 'work' = 'work'
      let vmsRun = true

      const update: ServiceUpdate = {
        service: 'Engine',
        version: '2.0.0',
        cutOff: false,
        unusable: false,
        prepare: Effect.suspend(() =>
          downloads === 'work' ? Effect.void : Effect.fail(new TestFailure({ message: 'no network' }))
        ),
        take: Effect.sync(() => void taken.push('Engine'))
      }

      return {
        engine: engine.engine,
        memory,
        taken,
        update,
        setDownloads: (next: typeof downloads) => void (downloads = next),
        endVms: () => void (vmsRun = false),
        updater: (maySwitch?: () => boolean) =>
          servicesUpdater({
            runnerId,
            engine,
            vmsRun: Effect.sync(() => vmsRun),
            waitFile: `${home}/waits`,
            ...(maySwitch === undefined ? undefined : { maySwitch })
          })
      }
    })

  /** Has the test clock move, and what waited for it go on, files and all. */
  const pass = (duration: Parameters<typeof TestClock.adjust>[0]) =>
    Effect.gen(function* () {
      yield* TestClock.withLive(Effect.sleep('30 millis'))
      yield* TestClock.adjust(duration)
      yield* TestClock.withLive(Effect.sleep('30 millis'))
    })

  it.effect(
    'has the Runner claim as before for 24 hours, then nothing that needs an Environment until it is made',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const { engine, taken, update, updater: open } = yield* waiting(home)
          const { id } = yield* engine.create(spec)
          const first = open()
          const updating = yield* Effect.forkChild(first.update([update], Effect.void))
          yield* pass('23 hours')

          expect(first.claiming()).toBe(true)
          expect(first.report()).toEqual({
            engine: '2.0.0',
            since: '1970-01-01T00:00:00.000Z',
            claimsUntil: '1970-01-02T00:00:00.000Z',
            runIds: ['run-1']
          })

          // A restart of the Runner does not make it wait anew.
          yield* Fiber.interrupt(updating)
          const second = open()
          let claimingWhenSwitched: boolean | undefined

          const again = yield* Effect.forkChild(
            second.update(
              [update],
              Effect.sync(() => void (claimingWhenSwitched = second.claiming()))
            )
          )

          yield* pass('59 minutes')
          expect(second.claiming()).toBe(true)
          yield* pass('2 minutes')
          expect(second.claiming()).toBe(false)
          yield* pass('100 hours')
          expect(second.claiming()).toBe(false)
          expect(taken).toEqual([])

          yield* engine.remove(id)
          yield* pass('1 second')
          yield* Fiber.join(again)

          expect(taken).toEqual(['Engine'])
          expect(second.claiming()).toBe(true)
          expect(claimingWhenSwitched).toBe(true)
        })
      )
  )

  it.effect('leaves the Runner its spare while other Environments run, until it stops claiming to switch', () =>
    cliTest(home =>
      Effect.gen(function* () {
        let pausable: PausableEngine | undefined

        const { engine, process } = yield* programEngine({
          directory: `${home}/engine`,
          on: real => (pausable = pausableEngine(real)).engine
        })

        const { programs } = yield* process

        if (pausable === undefined) return yield* Effect.die('no Engine')
        const { update } = yield* waiting(home)
        const kinds = Effect.map(engine.list({}), found => found.map(({ work }) => work.kind))
        const whenTaken: (readonly string[])[] = []

        /** Moves the clock until the Engine lists `expected`. */
        const lists = (...expected: readonly string[]) =>
          Effect.gen(function* () {
            for (let seconds = 0; seconds < 200; seconds += 1) {
              if ((yield* kinds).toSorted().join() === expected.join()) return
              yield* pass('1 second')
            }

            return yield* Effect.die(`the Engine never listed ${expected.join()}`)
          })

        const updater = servicesUpdater({
          runnerId,
          engine: pausable,
          vmsRun: Effect.succeed(true),
          waitFile: `${home}/waits`,
          withheldSpare: programs.withheld
        })

        yield* Effect.forkScoped(programs.keepSpare({ isWanted: () => updater.claiming(), fits: Effect.succeed(true) }))
        yield* lists('spare')

        const { id } = yield* engine.create(spec)

        const updating = yield* Effect.forkChild(
          updater.update(
            [
              {
                ...update,
                take: Effect.flatMap(Effect.orDie(kinds), found => Effect.sync(() => void whenTaken.push(found)))
              }
            ],
            Effect.void
          )
        )

        while (updater.report() === undefined) yield* pass('1 second')
        yield* pass('23 hours')
        expect((yield* kinds).toSorted()).toEqual(['check', 'spare'])
        yield* pass('2 hours')
        yield* lists('check')

        yield* engine.remove(id)
        yield* lists('spare')
        yield* Fiber.join(updating)
        expect(whenTaken).toEqual([[]])
      })
    )
  )

  it.effect.each([false, true])('waits for another worker of its Runner to finish, cut off: %s', cutOff =>
    cliTest(home =>
      Effect.gen(function* () {
        const { taken, update, updater: open } = yield* waiting(home)
        let alone = false
        const updating = yield* Effect.forkChild(open(() => alone).update([{ ...update, cutOff }], Effect.void))
        yield* pass('1 minute')

        expect(taken).toEqual([])

        alone = true
        yield* pass('1 minute')
        yield* Fiber.join(updating)

        expect(taken).toEqual(['Engine'])
      })
    )
  )

  it.effect('is made without an answer of the Engine once no VM runs', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { memory, taken, update, endVms, updater: open } = yield* waiting(home)
        yield* memory.stopService
        const updating = yield* Effect.forkChild(open().update([update], Effect.void))
        yield* pass('5 minutes')
        expect(taken).toEqual([])

        endVms()
        yield* pass('2 minutes')
        yield* Fiber.join(updating)
        expect(taken).toEqual(['Engine'])
      })
    )
  )

  it.effect('tries a failed download again while another update waits, and then makes both at once', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { engine, taken, update, setDownloads, updater: open } = yield* waiting(home)
        const updater = open()
        const { id } = yield* engine.create(spec)

        const egress: ServiceUpdate = {
          ...update,
          service: 'Egress',
          version: '0.2.0',
          prepare: Effect.void,
          take: Effect.sync(() => void taken.push('Egress'))
        }

        let switched = 0
        setDownloads('fail')

        const updating = yield* Effect.forkChild(
          updater.update(
            [egress, update],
            Effect.sync(() => void (switched += 1))
          )
        )

        yield* pass('1 minute')

        expect(updater.report()).toMatchObject({ egress: '0.2.0' })
        expect(updater.report()).not.toHaveProperty('engine')
        expect(updater.problems()).toHaveLength(1)

        setDownloads('work')
        yield* pass('10 minutes')

        expect(updater.report()).toMatchObject({
          egress: '0.2.0',
          engine: '2.0.0',
          since: '1970-01-01T00:00:00.000Z',
          runIds: ['run-1']
        })
        expect(updater.problems()).toEqual([])
        expect(taken).toEqual([])

        yield* engine.remove(id)
        yield* pass('2 seconds')
        yield* Fiber.join(updating)

        expect(taken).toEqual(['Egress', 'Engine'])
        expect(switched).toBe(1)
      })
    )
  )

  it.effect('waits on while the Engine does not say whether an Environment runs', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { memory, taken, update, updater: open } = yield* waiting(home)
        yield* memory.stopService
        const updating = yield* Effect.forkChild(open().update([update], Effect.void))
        yield* pass('5 minutes')
        expect(taken).toEqual([])

        yield* memory.startService
        yield* pass('1 minute')
        yield* Fiber.join(updating)
        expect(taken).toEqual(['Engine'])
      })
    )
  )

  it.effect('reports a download that fails, goes on without it, and tries it again', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { taken, update, setDownloads, updater: open } = yield* waiting(home)
        const updater = open()
        setDownloads('fail')

        const egress: ServiceUpdate = {
          ...update,
          service: 'Egress',
          version: '0.2.0',
          prepare: Effect.void,
          take: Effect.sync(() => void taken.push('Egress'))
        }

        const updating = yield* Effect.forkChild(updater.update([egress, update], Effect.void))
        yield* pass('1 minute')

        expect(taken).toEqual(['Egress'])
        expect(updater.claiming()).toBe(true)
        expect(updater.problems()).toMatchObject([
          { code: 'update_failed', message: 'Updating the Engine to 2.0.0 failed at the download step: no network' }
        ])

        setDownloads('work')
        yield* pass('10 minutes')
        yield* Fiber.join(updating)

        expect(taken).toEqual(['Egress', 'Engine'])
        expect(updater.problems()).toEqual([])
      })
    )
  )

  it('is one update_failed with what else failed to update, since Kitman keeps one of each code', () => {
    const failed = (message: string, fix: string) => ({ code: 'update_failed', message, fix }) as const
    const other = { code: 'disk_low', message: 'The disk is low.', fix: 'Free space.' } as const

    expect(joinedUpdateFailures([failed('A failed.', 'Fix A.'), other, failed('B failed.', 'Fix B.')])).toEqual([
      failed('A failed. B failed.', 'Fix A. Fix B.'),
      other
    ])

    const [long] = joinedUpdateFailures([failed('a'.repeat(500), 'Fix.'), failed('b'.repeat(500), 'Fix.')])
    expect(Schema.is(RunnerProblemReport)(long)).toBe(true)
    expect(long?.message).toContain('b')
  })
})
