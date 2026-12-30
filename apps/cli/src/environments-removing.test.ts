import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { runCommand } from '@kitman/agent-runtime/command'
import { GiB } from '@kitman/agent-runtime/environment/engine'
import { runnerSliceName } from '@kitman/agent-runtime/runner-slice'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { bareEnv, bareMachine } from './bare-machine.test-support'
import { keptEngineArchive } from './engine-downloads.test-support'
import { images, obstacle } from './environments.test-support'
import { OpenRunnerEngine } from './runner-engine'
import { RunnerWork, systemRunnerWork } from './runner-work'
import { makeRuntimeServiceManager } from './runtime-service-manager.test-support'
import { cliTest, logged } from './test-support'

/**
 * What this machine has of `home` and of Runner `runnerId`: files, services with their slices and scopes, processes and
 * mounts. Other tests and Runners work on the machine too, so what names neither is left out.
 */
const machineHas = (home: string, runnerId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const names = (text: string) => [home, runnerId, runnerSliceName(runnerId)].some(name => text.includes(name))

    const linesOf = (command: string, args: readonly string[]) =>
      Effect.map(runCommand(command, args), text => text.split('\n').filter(names))

    const read = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))
    const pids = (yield* fs.readDirectory('/proc')).filter(name => /^\d+$/u.test(name) && Number(name) !== process.pid)
    const runtime = `/run/user/${process.getuid?.() ?? ''}`

    const processes = yield* Effect.forEach(
      pids,
      pid =>
        Effect.gen(function* () {
          const command = (yield* read(`/proc/${pid}/cmdline`)).replaceAll('\0', ' ')

          return names(command) || names(yield* read(`/proc/${pid}/cgroup`)) ? [command] : []
        }),
      { concurrency: 16 }
    )

    return {
      files: [
        ...(yield* fs.readDirectory(home, { recursive: true })),
        ...(yield* linesOf('/usr/bin/find', [
          `${runtime}/systemd`,
          '/tmp',
          '-maxdepth',
          '4',
          '-name',
          `*${runnerId}*`
        ]).pipe(Effect.orElseSucceed(() => [])))
      ].toSorted(),
      services: yield* linesOf('/usr/bin/systemctl', ['--user', 'list-units', '--all', '--plain', '--no-legend']),
      processes: processes.flat(),
      mounts: (yield* read('/proc/self/mountinfo')).split('\n').filter(names),
      sockets: yield* linesOf('/usr/bin/ss', ['--unix', '--listening', '--no-header'])
    }
  })

const archive = await Effect.runPromise(keptEngineArchive.pipe(Effect.provide(BunServices.layer)))

describe.skipIf(obstacle !== undefined)('kitman runner remove on a machine that runs VMs', () => {
  it.live(
    'leaves no file, service, process or mount that was not there before it joined',
    () =>
      cliTest(
        home =>
          Effect.gen(function* () {
            const services = yield* makeRuntimeServiceManager(home)
            const { api, kitman, runnerId } = yield* bareMachine(home, services, archive)
            const before = yield* machineHas(home, runnerId)

            yield* kitman(['pair', 'kp_vm', '--vm'])

            const engine = yield* (yield* OpenRunnerEngine)(runnerId)

            if (engine === undefined) return yield* Effect.die('it has no Engine')

            const { id } = yield* engine.create({
              runnerId,
              work: { kind: 'other' },
              image: images.git,
              cpus: 1,
              memory: GiB.make(1)
            })

            yield* engine.start(id)

            const during = yield* machineHas(home, runnerId)
            expect(during.services.length).toBeGreaterThanOrEqual(4)
            expect(during.processes.length).toBeGreaterThanOrEqual(4)

            yield* kitman(['runner', 'remove', '--force'])

            expect(yield* machineHas(home, runnerId)).toEqual(before)
            expect(api.runners).toEqual([])
            expect(yield* logged).toContain(`Removed Runner ${runnerId} from Kitman and this machine.`)
          }).pipe(Effect.provideService(RunnerWork, systemRunnerWork)),
        // The stand-in for the Runner's program needs `sleep`.
        { ...bareEnv, PATH: '/usr/bin' }
      ),
    600_000
  )
})
