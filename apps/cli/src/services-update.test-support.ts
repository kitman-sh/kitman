import { egressControl } from '@kitman/agent-runtime/egress/control'
import { askEngine } from '@kitman/agent-runtime/environment/engine-health'
import { pausableEngine } from '@kitman/agent-runtime/environment/engine-pause'
import { EngineRelease, type EngineReleaseValue } from '@kitman/agent-runtime/environment/engine-release'
import { KitmanProgram } from '@kitman/agent-runtime/environment/harnesses'
import * as Effect from 'effect/Effect'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import * as TestClock from 'effect/testing/TestClock'
import { archiveOf, archiveServer, sha256, writeMachines } from './fake-engine-release.test-support'
import { ServiceManager } from './init'
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- test harness moved from services-update.test.ts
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
import { servicesUpdater } from './services-update'
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- test harness moved from services-update.test.ts
import { makeDir, readText, withFetch, writeText } from './test-support'

/** New in each file: a service's port comes from its Runner's id, and parallel files share this machine's ports. */
export const makeRunnerId = () => `u${SecureRandom.uuidV4Unsafe().slice(0, 7)}`

export const engineUnitOf = (runnerId: string) => `kitman-engine-${runnerId}.service`

export const egressUnitOf = (runnerId: string) => `kitman-egress-${runnerId}.service`

const program = (command: string) => `#!/bin/sh\nexec '${process.execPath}' ${command}\n`

/** `kitman egress serve` of this checkout, which stands in for a compiled `kitman`. */
const ownKitman = program(`'${import.meta.dirname}/index.ts' "$@"`)

export const otherEgress = (version: string) =>
  program(`'${import.meta.dirname}/other-egress.fixture.ts' ${version} "$@"`)

export const neverAnswers = 'setInterval(() => {}, 1000)\n'

/** This machine with a Runner whose Engine 1.0.0 and Egress 0.1.0 run, and a `kitman` 0.2.0 that brings Engine 2.0.0. */
export const setup = (
  home: string,
  runnerId: string,
  options: { readonly newEngine?: string; readonly oldEgress?: string } = {}
) =>
  Effect.gen(function* () {
    const engineUnit = engineUnitOf(runnerId)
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

export const until = (check: () => boolean) =>
  Effect.sync(check).pipe(
    Effect.repeat({ until: held => held, schedule: Schedule.spaced('20 millis') }),
    Effect.timeout('20 seconds')
  )

/** Has the test clock move until `fiber` ends, slowly enough for services to start; how many seconds that took. */
export const finished = <A, E>(fiber: Fiber.Fiber<A, E>) =>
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
