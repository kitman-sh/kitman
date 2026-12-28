import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { processAlive, stopProcess } from '@kitman/agent-runtime/detached-process.test-support'
import { environmentObstacle } from '@kitman/agent-runtime/environment/environment-obstacle.test-support'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { systemctl } from './engine-service.test-support'

const Started = Schema.fromJsonString(
  Schema.Struct({ runnerId: Schema.String, vm: Schema.Int, directories: Schema.Array(Schema.String) })
)

const obstacle = await Effect.runPromise(environmentObstacle().pipe(Effect.provide(BunServices.layer)))

const unitsOf = (runnerId: string) => [`kitman-engine-${runnerId}.service`, `kitman-egress-${runnerId}.service`]

/** Stops what a killed test process left, so that this test leaves nothing itself. */
const removeLeftovers = Effect.fnUntraced(function* ({ runnerId, vm, directories }: typeof Started.Type) {
  const fs = yield* FileSystem.FileSystem
  const units = `${yield* Config.String('XDG_RUNTIME_DIR')}/systemd/user`

  for (const unit of unitsOf(runnerId)) {
    yield* Effect.ignore(systemctl('stop', unit))
    yield* Effect.ignore(systemctl('kill', '--signal=SIGKILL', unit))
    yield* Effect.ignore(fs.remove(`${units}/${unit}`, { force: true }))
  }

  if (processAlive(vm)) stopProcess(vm)
  yield* Effect.ignore(systemctl('daemon-reload'))
  yield* Effect.forEach(directories, directory => Effect.ignore(fs.remove(directory, { recursive: true, force: true })))
})

/** A process that runs a VM on an Engine and Egress of its own, as a real-VM test does. */
const realVmTestProcess = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  const handle = yield* spawner.spawn(
    ChildProcess.make(process.execPath, [`${import.meta.dirname}/engine-service.fixture.ts`], {
      extendEnv: true,
      stderr: 'inherit'
    })
  )

  const line = yield* Stream.decodeText(handle.stdout).pipe(
    Stream.splitLines,
    Stream.runHead,
    Effect.flatMap(Effect.fromOption)
  )

  const started = yield* Schema.decodeEffect(Started)(line)

  yield* Effect.addFinalizer(() => Effect.ignore(removeLeftovers(started)))

  return { handle, started }
})

/** Which of the units and the VM still run. */
const stillRunning = Effect.fnUntraced(function* ({ runnerId, vm }: typeof Started.Type) {
  const units = yield* Effect.filter(unitsOf(runnerId), unit =>
    Effect.map(
      systemctl('show', unit, '--property=ActiveState', '--value'),
      state => !['inactive', 'failed'].includes(state.trim())
    )
  )

  return [...units, ...(processAlive(vm) ? ['VM'] : [])]
})

describe.skipIf(obstacle !== undefined)('the Engine and Egress of a real-VM test', () => {
  it.live(
    'are gone with their VM within 60 seconds of the test process being killed',
    () =>
      Effect.gen(function* () {
        const { handle, started } = yield* realVmTestProcess

        expect(yield* stillRunning(started)).toEqual([...unitsOf(started.runnerId), 'VM'])

        yield* handle.kill({ killSignal: 'SIGKILL' })

        const left = yield* stillRunning(started).pipe(
          Effect.repeat({ schedule: Schedule.spaced('1 second'), times: 60, until: running => running.length === 0 })
        )

        expect(left).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    300_000
  )
})
