import * as BunServices from '@effect/platform-bun/BunServices'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Schedule from 'effect/Schedule'
import * as Scope from 'effect/Scope'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import * as Stream from 'effect/Stream'

const oneFile = 'KITMAN_TEST_ENVIRONMENTS=required bun run test:vitest apps/cli/src/environments-<name>.test.ts'

/**
 * Waits until no other test run with real VMs has the turn of `lock`, and has it until the scope closes or this process
 * ends, however it ends: `cat` has the lock from the kernel and stops once nothing holds its stdin open. `run` says to
 * those that wait what they wait for. It says so at once, and again each minute.
 */
export const takeTurn = Effect.fnUntraced(
  function* ({
    lock,
    run,
    say
  }: {
    readonly lock: string
    readonly run: string
    readonly say: (line: string) => Effect.Effect<void>
  }) {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const taken = yield* Deferred.make<void>()

    const holder = yield* spawner.spawn(
      ChildProcess.make(
        'flock',
        ['--no-fork', lock, 'sh', '-c', 'printf %s "$2" >"$1" && echo taken && exec cat >/dev/null', 'sh', lock, run],
        { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' }
      )
    )

    yield* holder.stdout.pipe(
      Stream.runForEach(() => Deferred.succeed(taken, undefined)),
      Effect.ignore,
      Effect.forkScoped
    )

    const waiting = Effect.gen(function* () {
      const other = yield* Effect.orElseSucceed(fs.readFileString(lock), () => '')

      yield* say(
        `Waiting for a turn: one test run with real VMs at a time on this machine, and now it is ${other === '' ? 'another' : other}. This run goes on by itself after it. If your command may not last that long, run only the file you change, and leave the others to GitHub's CI: ${oneFile}`
      )
    })

    const ended = Effect.flatMap(holder.exitCode, code =>
      say(`Running the real-VM tests without a turn: \`flock ${lock}\` ended with ${code}.`)
    )

    const turn = Effect.raceFirst(Deferred.await(taken), ended)

    // Its turn comes at once when nothing else has it.
    yield* Effect.timeoutOrElse(turn, {
      duration: '1 second',
      orElse: () => Effect.raceFirst(turn, Effect.repeat(waiting, Schedule.spaced('1 minute')))
    })
  },
  (turn, { say }) =>
    // A Mac, for one, has no `flock`.
    Effect.catchTag(turn, 'PlatformError', error => say(`Running the real-VM tests without a turn: ${error.message}`))
)

/** Has this test run wait for its turn before its first test starts, so no test's own time limit counts the wait. */
export const setup = () =>
  Effect.gen(function* () {
    // The tests start their Engine with the user's systemd, so all that can run them share its directory. They need not
    // share a temporary directory: each Step of a Runner has one of its own.
    const runtime = yield* Config.option(Config.String('XDG_RUNTIME_DIR'))

    if (Option.isNone(runtime) || runtime.value === '') return undefined
    const scope = yield* Scope.make()
    const runPromise = Effect.runPromiseWith(yield* Effect.context())
    const command = ['vitest', ...process.argv.slice(2).filter(argument => argument !== 'run')].join(' ')

    yield* takeTurn({
      lock: `${runtime.value}/kitman-real-vm-tests.lock`,
      run: `\`${command}\` in ${process.cwd()} (process ${process.pid})`,
      say: Console.error
    }).pipe(Scope.provide(scope))

    return () => runPromise(Scope.close(scope, Exit.void))
  }).pipe(Effect.provide(BunServices.layer), Effect.runPromise)
