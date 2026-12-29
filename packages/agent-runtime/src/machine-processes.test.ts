import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { CheckPostgresImage } from './check-postgres-container'
import { runCommand } from './command'
import { machineProcesses } from './machine-processes'

const visible = await Effect.runPromise(machineProcesses)

const dockerHere = await Effect.runPromise(
  runCommand('docker', ['image', 'inspect', CheckPostgresImage]).pipe(
    Effect.as(visible !== undefined),
    Effect.orElseSucceed(() => false),
    Effect.provide(BunServices.layer)
  )
)

describe.skipIf(visible === undefined)('machineProcesses', () => {
  it.live('finds a running process with its parent, exact arguments, program and start', () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const argv = ['sh', '-c', 'sleep 300; :', 'two words', '']
      const child = yield* spawner.spawn(ChildProcess.make('sh', argv.slice(1)))
      const processes = (yield* machineProcesses) ?? []
      const own = processes.find(({ pid }) => pid === process.pid)
      const found = processes.find(({ pid }) => pid === child.pid)

      expect(own?.executable).toBe(process.execPath)
      expect(found).toMatchObject({ parent: process.pid, argv })
      expect(found?.startedAt).toBeGreaterThan(own?.startedAt ?? Infinity)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe.skipIf(!dockerHere)('machineProcesses beside docker', () => {
  it.live("finds a container's process by the pid docker gives, in a cgroup named for it", () =>
    Effect.gen(function* () {
      const id = yield* Effect.acquireRelease(
        Effect.map(
          runCommand('docker', ['run', '--detach', '--rm', '--entrypoint', 'sleep', CheckPostgresImage, '300']),
          started => started.trim()
        ),
        started => Effect.ignore(runCommand('docker', ['rm', '--force', '--volumes', started]))
      )

      const pid = Number(yield* runCommand('docker', ['inspect', '--format', '{{.State.Pid}}', id]))

      expect((yield* machineProcesses)?.find(process => process.pid === pid)?.cgroup).toContain(id)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
