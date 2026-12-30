import { processAlive, stopProcess } from '@kitman/agent-runtime/detached-process.test-support'
import { runnerSliceName } from '@kitman/agent-runtime/runner-slice'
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

/** The services of the Engine and the Egress of `runnerId`. */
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

  yield* Effect.ignore(systemctl('stop', runnerSliceName(runnerId)))
  yield* Effect.ignore(fs.remove(`${units}/${runnerSliceName(runnerId)}.d`, { recursive: true, force: true }))

  if (processAlive(vm)) stopProcess(vm)
  yield* Effect.forEach(directories, directory => Effect.ignore(fs.remove(directory, { recursive: true, force: true })))
})

/** Runs a VM on an Engine and an Egress of its own, and says which. */
export const fixture = [process.execPath, `${import.meta.dirname}/engine-service.fixture.ts`] as const

/** A process that runs a VM on an Engine and Egress of its own, as a real-VM test does. */
export const realVmTestProcess = Effect.fnUntraced(function* ([command, ...args]: readonly string[] = fixture) {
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

/** What a test process has for as long as it runs: its units and their slice, its VM and its directories. */
export const allOf = ({ runnerId, directories }: typeof Started.Type) => [
  ...unitsOf(runnerId),
  runnerSliceName(runnerId),
  'VM',
  ...directories
]

/** Which of the units, their slice and the VM still run, and which of the directories still exist. */
export const stillThere = Effect.fnUntraced(function* ({ runnerId, vm, directories }: typeof Started.Type) {
  const fs = yield* FileSystem.FileSystem

  const units = yield* Effect.filter([...unitsOf(runnerId), runnerSliceName(runnerId)], unit =>
    Effect.map(
      systemctl('show', unit, '--property=ActiveState', '--value'),
      state => !['inactive', 'failed'].includes(state.trim())
    )
  )

  return [...units, ...(processAlive(vm) ? ['VM'] : []), ...(yield* Effect.filter(directories, fs.exists))]
})

/** What is still there once nothing is, or after 60 seconds. */
export const leftAfterAMinute = (started: typeof Started.Type) =>
  stillThere(started).pipe(
    Effect.repeat({ schedule: Schedule.spaced('1 second'), times: 60, until: left => left.length === 0 })
  )
