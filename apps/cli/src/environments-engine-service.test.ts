import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { processAlive, stopProcess } from '@kitman/agent-runtime/detached-process.test-support'
import { environmentObstacle } from '@kitman/agent-runtime/environment/environment-obstacle.test-support'
import { makeStepProcesses, systemdScopes, systemProcessTable } from '@kitman/agent-runtime/step-processes'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import * as SecureRandom from 'effect/crypto/SecureRandom'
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

const fixture = [process.execPath, `${import.meta.dirname}/engine-service.fixture.ts`] as const

/** A process that runs a VM on an Engine and Egress of its own, as a real-VM test does. */
const realVmTestProcess = Effect.fnUntraced(function* ([command, ...args]: readonly string[] = fixture) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  const handle = yield* spawner.spawn(
    ChildProcess.make(yield* Effect.fromNullishOr(command), args, { extendEnv: true, stderr: 'inherit' })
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

/** What still runs once nothing does, or after 60 seconds. */
const leftAfterAMinute = (started: typeof Started.Type) =>
  stillRunning(started).pipe(
    Effect.repeat({ schedule: Schedule.spaced('1 second'), times: 60, until: running => running.length === 0 })
  )

describe.skipIf(obstacle !== undefined)('the Engine and Egress of a real-VM test', () => {
  it.live(
    'are gone with their VM within 60 seconds of the test process being killed',
    () =>
      Effect.gen(function* () {
        const { handle, started } = yield* realVmTestProcess()

        expect(yield* stillRunning(started)).toEqual([...unitsOf(started.runnerId), 'VM'])

        yield* handle.kill({ killSignal: 'SIGKILL' })

        expect(yield* leftAfterAMinute(started)).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    300_000
  )

  it.live(
    'are gone with their VM within 60 seconds of a Runner ending the Step or check that runs the test',
    () =>
      Effect.gen(function* () {
        const runner = makeStepProcesses(yield* systemProcessTable, { scopes: yield* systemdScopes })
        const [runnerId, attemptId] = [SecureRandom.uuidV4Unsafe(), SecureRandom.uuidV4Unsafe()]
        const { started } = yield* realVmTestProcess(yield* runner.contain(runnerId, attemptId, fixture, 'compute'))

        expect(yield* stillRunning(started)).toEqual([...unitsOf(started.runnerId), 'VM'])

        expect(yield* runner.reapAttempt(runnerId, attemptId)).toEqual([])

        expect(yield* leftAfterAMinute(started)).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    300_000
  )

  it.live(
    'keep running with their VM when another test process is killed',
    () =>
      Effect.gen(function* () {
        const [killed, other] = yield* Effect.all([realVmTestProcess(), realVmTestProcess()], { concurrency: 2 })

        yield* killed.handle.kill({ killSignal: 'SIGKILL' })

        expect(yield* leftAfterAMinute(killed.started)).toEqual([])
        expect(yield* stillRunning(other.started)).toEqual([...unitsOf(other.started.runnerId), 'VM'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    300_000
  )
})
