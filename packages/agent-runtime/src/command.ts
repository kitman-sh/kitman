import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import type { PlatformError } from 'effect/PlatformError'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/** A local command exited unsuccessfully or did not finish in time. */
export class CommandFailed extends Data.TaggedError('CommandFailed')<{
  readonly command: string
  readonly reason: string
}> {
  override get message() {
    return `${this.command} failed: ${this.reason}`
  }
}

/** Runs a local command to completion and succeeds with its stdout. */
export const runCommand = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string
    readonly timeout?: Duration.Input
    readonly env?: Readonly<Record<string, string>>
  } = {}
) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const handle = yield* spawner.spawn(
      ChildProcess.make(command, args, {
        stdin: 'ignore',
        ...(options.cwd === undefined ? undefined : { cwd: options.cwd }),
        ...(options.env === undefined ? undefined : { extendEnv: true, env: options.env })
      })
    )

    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        Stream.mkString(Stream.decodeText(handle.stdout)),
        Stream.mkString(Stream.decodeText(handle.stderr)),
        handle.exitCode
      ],
      { concurrency: 3 }
    )

    if (exitCode !== 0)
      return yield* new CommandFailed({
        command,
        reason: `exit code ${exitCode}${stderr.trim() === '' ? '' : `: ${stderr.trim().slice(-500)}`}`
      })

    return stdout
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: options.timeout ?? '2 minutes',
      orElse: () => Effect.fail(new CommandFailed({ command, reason: 'timed out' }))
    })
  )

const preloadVariables = new Set(['LD_PRELOAD', 'DYLD_INSERT_LIBRARIES'])

export const withoutPreloads = () =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !preloadVariables.has(name)))

/** Takes every byte of a command's output, as it arrives. */
export type OutputSink = (chunk: Uint8Array) => Effect.Effect<void, PlatformError>

/** How much of a shell command's output is kept: its end, which is what a failing check prints last. */
export const shellOutputTailChars = 64 * 1024

/**
 * Runs `argv` and reports how it exited, with the last `shellOutputTailChars` of stdout and stderr interleaved as one
 * output. `env` adds to this process's environment, without the libraries this process preloads, or with
 * `extendEnv: false` is the whole environment.
 */
export const runProcess = (
  argv: readonly [string, ...string[]],
  options: {
    readonly cwd?: string
    readonly env?: Readonly<Record<string, string>>
    readonly extendEnv?: boolean
    readonly stdin?: string
    readonly timeout: Duration.Input
    readonly onOutput?: OutputSink
  }
) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const [command, ...args] = argv

    const handle = yield* spawner.spawn(
      ChildProcess.make(command, args, {
        stdin: options.stdin === undefined ? 'ignore' : Stream.make(new TextEncoder().encode(options.stdin)),
        ...(options.cwd === undefined ? undefined : { cwd: options.cwd }),
        env: options.extendEnv === false ? { ...options.env } : { ...withoutPreloads(), ...options.env }
      })
    )

    const decoded = (stream: typeof handle.stdout) =>
      Stream.decodeText(options.onOutput === undefined ? stream : Stream.tap(stream, options.onOutput))

    const tail = Stream.runFold(
      Stream.merge(decoded(handle.stdout), decoded(handle.stderr)),
      () => '',
      (kept, text) =>
        kept.length + text.length <= shellOutputTailChars ? kept + text : (kept + text).slice(-shellOutputTailChars)
    )

    const [output, exitCode] = yield* Effect.all([tail, handle.exitCode], { concurrency: 2 })

    return { exitCode: Number(exitCode), output }
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: options.timeout,
      orElse: () => Effect.succeed({ exitCode: undefined, output: 'Timed out' })
    })
  )

export type ProcessResult = Effect.Success<ReturnType<typeof runProcess>>

/** Runs a program sync depends on, such as a Harness updater; tests substitute a fake. */
export const CommandRunner = Context.Reference<
  (
    argv: readonly [string, ...string[]]
  ) => Effect.Effect<ProcessResult, CommandFailed, ChildProcessSpawner.ChildProcessSpawner>
>('kitman/agent-runtime/CommandRunner', {
  defaultValue: () => argv =>
    runProcess(argv, { timeout: '10 minutes' }).pipe(
      Effect.mapError(error => new CommandFailed({ command: argv[0], reason: error.message }))
    )
})

export const runShell = (
  command: string,
  options: {
    readonly cwd: string
    readonly env?: Readonly<Record<string, string>>
    readonly extendEnv?: boolean
    readonly timeout: Duration.Input
    readonly onOutput?: OutputSink
  }
) => runProcess(['sh', '-c', command], options)
