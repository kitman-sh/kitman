import { describe, expect, it } from '@effect/vitest'
import { egressControl } from '@kitman/agent-runtime/egress/control'
import { Engine, EnvironmentImage, GiB } from '@kitman/agent-runtime/environment/engine'
import { askEngine } from '@kitman/agent-runtime/environment/engine-health'
import { pausableEngine } from '@kitman/agent-runtime/environment/engine-pause'
import { EngineRelease, type EngineReleaseValue } from '@kitman/agent-runtime/environment/engine-release'
import { KitmanProgram } from '@kitman/agent-runtime/environment/harnesses'
import { makeInMemoryEngine } from '@kitman/agent-runtime/environment/in-memory-engine.test-support'
import { unixSocketsAllowed } from '@kitman/agent-runtime/unix-sockets.test-support'
import { RunnerProblemReport } from '@kitman/core'
import { TestFailure } from '@kitman/core/test-failure'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as TestClock from 'effect/testing/TestClock'
import { archiveOf, archiveServer, machine, sha256, writeMachines } from './fake-engine-release.test-support'
import { ServiceManager } from './init'
import { makeProcessServiceManager } from './process-service-manager.test-support'
import { RunnerEgressProblem } from './runner-egress'
import {
  engineVmsRun,
  OpenRunnerEngine,
  ProcessDirectory,
  runnerEngineCommand,
  serviceUpdates,
  servicesWaitFile
} from './runner-engine'
import { RunningKitmanVersion } from './running-kitman-version'
import type { ServiceUpdate } from './service-switch'
import { joinedUpdateFailures, servicesUpdater } from './services-update'
import { cliTest, exists, logged, makeDir, readText, withFetch, writeText } from './test-support'

/** New in each run: a service's port comes from its Runner's id, and other runs of these tests share this machine's ports. */
const runnerId = `u${SecureRandom.uuidV4Unsafe().slice(0, 7)}`

const engineUnit = `kitman-engine-${runnerId}.service`

const egressUnit = `kitman-egress-${runnerId}.service`

const program = (command: string) => `#!/bin/sh\nexec '${process.execPath}' ${command}\n`

/** `kitman egress serve` of this checkout, which stands in for a compiled `kitman`. */
const ownKitman = program(`'${import.meta.dirname}/index.ts' "$@"`)

const otherEgress = (version: string) => program(`'${import.meta.dirname}/other-egress.fixture.ts' ${version} "$@"`)

const neverAnswers = 'setInterval(() => {}, 1000)\n'

/** This machine with a Runner whose Engine 1.0.0 and Egress 0.1.0 run, and a `kitman` 0.2.0 that brings Engine 2.0.0. */
const setup = (home: string, options: { readonly newEngine?: string; readonly oldEgress?: string } = {}) =>
  Effect.gen(function* () {
    const services = yield* makeProcessServiceManager(home)
    const data = `${home}/.kitman/runner/data`
    const engine = `${data}/engines/${runnerId}`
    const egress = `${data}/egress/${runnerId}`
    const processes = `${home}/proc`

    /** Has this machine list one process of the Engine's unit in each of `cgroups` below it, and one of no unit. */
    const setProcesses = (...cgroups: readonly string[]) =>
      Effect.gen(function* () {
        yield* (yield* FileSystem.FileSystem).remove(processes, { recursive: true, force: true })
        yield* makeDir(`${processes}/1`, { recursive: true })
        yield* writeText(`${processes}/1/cgroup`, '0::/init.scope\n')

        for (const [index, cgroup] of cgroups.entries()) {
          yield* makeDir(`${processes}/${index + 2}`)
          yield* writeText(
            `${processes}/${index + 2}/cgroup`,
            `0::/user.slice/kitman-runner.slice/${engineUnit}/${cgroup}\n`
          )
        }
      })

    yield* setProcesses('supervisor')

    const releaseOf = (version: string, engineProgram?: string) =>
      Effect.gen(function* () {
        const archive = yield* archiveOf(`${home}/release-${version}`, version, engineProgram)
        const server = yield* archiveServer(archive)
        const pinned = { url: server.url, sha256: sha256(archive) }
        const release: EngineReleaseValue = { version, archives: { x64: pinned, arm64: pinned } }

        return { release, server }
      })

    /** Runs `effect` as a `kitman` of `version` that pins `release` and is the program `text`. */
    const asKitman =
      (version: string, release: EngineReleaseValue, text: string) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          const compiled = `${home}/bin/kitman-${version}`
          yield* makeDir(`${home}/bin`, { recursive: true })
          yield* writeText(compiled, text, { mode: 0o755 })

          return yield* effect.pipe(
            withFetch(globalThis.fetch),
            Effect.provideService(ServiceManager, services.manager),
            Effect.provideService(EngineRelease, release),
            Effect.provideService(ProcessDirectory, processes),
            Effect.provideService(KitmanProgram, compiled),
            Effect.provideService(RunningKitmanVersion, version)
          )
        })

    const before = yield* releaseOf('1.0.0')
    const now = yield* releaseOf('2.0.0', options.newEngine)
    const install = runnerEngineCommand('install', runnerId)

    yield* install.pipe(asKitman('0.1.0', before.release, options.oldEgress ?? ownKitman))

    const updated = asKitman('0.2.0', now.release, ownKitman)

    const updater = servicesUpdater({
      runnerId,
      engine: pausableEngine(
        (yield* (yield* OpenRunnerEngine)(runnerId)) ?? (yield* Effect.die('no Engine is installed'))
      ),
      vmsRun: Effect.provideService(engineVmsRun(runnerId), ProcessDirectory, processes),
      waitFile: yield* servicesWaitFile(runnerId)
    })

    let switched = 0

    return {
      services,
      updater,
      switched: () => switched,
      /** What the Runner of the new `kitman` does with its services once it has started. */
      update: serviceUpdates(runnerId).pipe(
        Effect.flatMap(updates =>
          updater.update(
            updates,
            Effect.sync(() => void (switched += 1))
          )
        ),
        updated
      ),
      outdated: Effect.map(updated(serviceUpdates(runnerId)), updates => updates.map(({ service }) => service)),
      install: updated(install),
      setProcesses,
      setMachines: (machines: Parameters<typeof writeMachines>[1]) => writeMachines(engine, machines),
      /** Breaks the Engine that is installed: it runs `program` from here on. */
      installOver: (engineProgram: string) =>
        Effect.gen(function* () {
          const [version = ''] = yield* (yield* FileSystem.FileSystem).readDirectory(`${engine}/versions`)
          yield* writeText(`${engine}/versions/${version}/engine.mjs`, engineProgram)
          yield* services.manager.run('systemctl', ['--user', 'restart', engineUnit])
        }),
      engineVersion: Effect.map(askEngine(`${engine}/engine.sock`), health => health?.version),
      control: egressControl(`${egress}/control.sock`),
      egressProblem: Effect.flatMap(RunnerEgressProblem, look => look(runnerId, '10 seconds')),
      versions: Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem

        return {
          engine: yield* fs.readDirectory(`${engine}/versions`),
          egress: yield* fs.readDirectory(`${egress}/versions`)
        }
      }),
      unitOf: (unit: string) => readText(`${home}/.config/systemd/user/${unit}`),
      beforeSwitch: `${engine}/before-switch.service`,
      waitFile: `${engine}/update-waits-since`
    }
  })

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

describe.skipIf(!unixSocketsAllowed)('the services beside a Runner that updated itself', () => {
  it.live('take their new versions at once when no Environment runs', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* setup(home)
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

  it.live('keep their old versions while an Environment runs or is paused, and take the new ones after it ends', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, setMachines, updater, update, engineVersion, versions, switched } = yield* setup(home)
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
        const { services, setMachines, install, engineVersion } = yield* setup(home)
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

  it.live(
    'are repaired by a person who installs an Engine that does not answer again, unless VMs of it run',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const { services, install, setProcesses, engineVersion, installOver } = yield* setup(home)
          yield* installOver(neverAnswers)
          yield* setProcesses('supervisor', 'vm-3')

          expect(yield* Effect.flip(install)).toMatchObject({
            message: expect.stringContaining(`systemctl --user kill --signal=SIGKILL ${engineUnit}`)
          })
          expect(services.calls).not.toContain(`systemctl --user kill --signal=SIGKILL ${engineUnit}`)

          yield* setProcesses('supervisor')
          yield* install
          expect(yield* engineVersion).toBe('2.0.0')
        })
      ),
    60_000
  )

  it.effect(
    'replace an Engine that does not answer once no VM of it runs, and report update_failed until then',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const { updater, update, setProcesses, engineVersion, installOver } = yield* TestClock.withLive(setup(home))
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
            setup(home, { newEngine: neverAnswers })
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
          const machine = yield* TestClock.withLive(setup(home, { newEngine: neverAnswers }))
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
        const { services, setMachines, updater, update, control, egressProblem } = yield* setup(home, {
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

        expect(yield* control.version).toEqual({ control: 2 })
      })
    )
  )

  it.live('include an Egress of an unknown control version, which runs on but gets no new Environment', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, setMachines, updater, update, install, control, egressProblem } = yield* setup(home, {
          oldEgress: otherEgress('3')
        })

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

        expect(yield* control.version).toEqual({ control: 2 })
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
