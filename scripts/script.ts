import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

export class ScriptError extends Data.TaggedError('ScriptError')<{ readonly message: string }> {}

export function runScript<A, E>(program: Effect.Effect<A, E, BunServices.BunServices>) {
  BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)))
}

/** Runs a command, streams its stderr through, and returns trimmed stdout; a non-zero exit fails. */
export const runCommand = (command: string, args: readonly string[]) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const handle = yield* spawner.spawn(ChildProcess.make(command, [...args], { stderr: 'inherit' }))

    const [output, exitCode] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode], {
      concurrency: 2
    })

    if (exitCode !== 0) return yield* new ScriptError({ message: `${command} exited with ${exitCode}` })

    return output.trim()
  }).pipe(Effect.scoped)
