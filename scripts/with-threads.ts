// Runs a command with --threads from the Runner's GOMAXPROCS budget, for tools that ignore the variable itself.
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runScript, ScriptError } from './script'
import { threadBudget, withThreads } from './thread-budget'

const [command, ...args] = process.argv.slice(2)

runScript(
  Effect.gen(function* () {
    if (command === undefined)
      return yield* new ScriptError({ message: 'usage: bun scripts/with-threads.ts <command> [args...]' })

    const budget = threadBudget(yield* Config.String('GOMAXPROCS').pipe(Config.withDefault('')))
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const child = yield* spawner.spawn(
      ChildProcess.make(command, withThreads(args, budget), {
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
        detached: false
      })
    )

    const exitCode = yield* child.exitCode

    yield* Effect.sync(() => (process.exitCode = exitCode))
  }).pipe(Effect.scoped)
)
