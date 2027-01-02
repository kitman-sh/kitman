import type * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Option from 'effect/Option'
import type { PlatformError } from 'effect/PlatformError'
import * as Queue from 'effect/Queue'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { claudeSubscriptionVariable } from './env'

/** A local command exited unsuccessfully or did not finish in time. */
export class CommandFailed extends Data.TaggedError('CommandFailed')<{
  readonly command: string
  readonly reason: string
}> {
  override get message() {
    return `${this.command} failed: ${this.reason}`
  }
}

const commandFailed = (command: string, exitCode: number, stderr: string) =>
  new CommandFailed({
    command,
    reason: `exit code ${exitCode}${stderr.trim() === '' ? '' : `: ${stderr.trim().slice(-500)}`}`
  })

/** Runs a local command to completion and succeeds with its stdout. */
export const runCommand = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string
    readonly timeout?: Duration.Input
    readonly forceKillAfter?: Duration.Input
    readonly env?: Readonly<Record<string, string>>
    /** What its stdin gets, one character a byte; its stdout then comes back the same way, whatever it holds. */
    readonly bytes?: string
  } = {}
) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const handle = yield* spawner.spawn(
      ChildProcess.make(command, args, {
        stdin: options.bytes === undefined ? 'ignore' : Stream.make(Buffer.from(options.bytes, 'latin1')),
        ...(options.cwd === undefined ? undefined : { cwd: options.cwd }),
        ...(options.forceKillAfter === undefined ? undefined : { forceKillAfter: options.forceKillAfter }),
        ...(options.env === undefined ? undefined : { extendEnv: true, env: options.env })
      })
    )

    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        options.bytes === undefined
          ? Stream.mkString(Stream.decodeText(handle.stdout))
          : Effect.map(Stream.runCollect(handle.stdout), chunks => Buffer.concat([...chunks]).toString('latin1')),
        Stream.mkString(Stream.decodeText(handle.stderr)),
        handle.exitCode
      ],
      { concurrency: 3 }
    )

    if (exitCode !== 0) return yield* commandFailed(command, exitCode, stderr)

    return stdout
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: options.timeout ?? '2 minutes',
      orElse: () => Effect.fail(new CommandFailed({ command, reason: 'timed out' }))
    })
  )

/**
 * Runs a local command until the scope closes, and succeeds at its first output. Its stdin stays open until then, or
 * until this process ends in any way.
 */
export const holdCommand = (command: string, args: readonly string[], options: { readonly timeout: Duration.Input }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make(command, args, { stdin: 'pipe', killSignal: 'SIGKILL' }))
    const said = yield* Deferred.make<void>()
    const errors = outputTail()

    const stdout = yield* Stream.runForEach(handle.stdout, () => Deferred.succeed(said, undefined)).pipe(
      Effect.forkScoped
    )

    const stderr = yield* Stream.runForEach(Stream.decodeText(handle.stderr), text =>
      Effect.sync(() => errors.add(text))
    ).pipe(Effect.forkScoped)

    const ended = Effect.gen(function* () {
      yield* Fiber.join(stdout)
      yield* Fiber.join(stderr)
      const exitCode = yield* handle.exitCode

      return yield* commandFailed(command, exitCode, errors.text())
    })

    yield* Effect.raceFirst(Deferred.await(said), ended).pipe(
      Effect.timeoutOrElse({
        duration: options.timeout,
        orElse: () => Effect.fail(new CommandFailed({ command, reason: 'timed out' }))
      })
    )
  })

const withheldVariables = new Set(['LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', claudeSubscriptionVariable])

/** What a check or command gets of this process's environment. */
export const commandEnvironment = () =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !withheldVariables.has(name)))

/** Takes every byte of a command's output, as it arrives. */
export type OutputSink = (chunk: Uint8Array) => Effect.Effect<void, PlatformError>

/** How much of a shell command's output is kept: its end, which is what a failing check prints last. */
export const shellOutputTailChars = 64 * 1024

/** The bytes of output an `OutputSink` may fall behind by before what arrives next is discarded. */
const outputBacklogBytes = 32 * 1024 * 1024

/** How long an `OutputSink` may take to catch up once its process has exited. */
const outputFlushGrace = Duration.seconds(5)

/** How long a stopped process's group has after SIGTERM before SIGKILL. */
const processStopGrace = Duration.seconds(10)

/** The CPU time some processes have used so far, in any unit that only grows; `undefined` when it cannot be read. */
export type CpuTime = Effect.Effect<number | undefined>

/** The CPU time of several readings together, `undefined` unless each can be read. */
export const totalCpuTime = (readings: readonly CpuTime[]): CpuTime =>
  Effect.map(Effect.all(readings), used =>
    used.some(each => each === undefined) ? undefined : used.reduce<number>((total, each) => total + (each ?? 0), 0)
  )

/**
 * Ends a process that makes no progress: neither output nor CPU time for `after`. `cpuTime` reads the CPU time the
 * process and its descendants have used; a process whose CPU time it cannot read is never ended.
 */
export type StallWatch = {
  readonly after: Duration.Input
  readonly cpuTime: (pid: number) => CpuTime
  /** How often progress is read; a quarter of `after`, at most 30 seconds, by default. */
  readonly every?: Duration.Input
}

/** A `StallWatch` of one command, whose CPU time `cpuTime` reads. */
export type ProgressWatch = Omit<StallWatch, 'cpuTime'> & { readonly cpuTime: CpuTime }

/** `chunks` as one, so a sink writes all that is waiting at once. */
const joined = (chunks: readonly Uint8Array[]) => {
  if (chunks.length === 1 && chunks[0] !== undefined) return chunks[0]

  const whole = new Uint8Array(chunks.reduce((bytes, chunk) => bytes + chunk.byteLength, 0))
  let at = 0

  for (const chunk of chunks) {
    whole.set(chunk, at)
    at += chunk.byteLength
  }

  return whole
}

/**
 * Feeds `sink` from a backlog, so a sink that stalls or fails never holds up reading the process's output: once it
 * falls `outputBacklogBytes` behind, what arrives is discarded, and a failed sink is given nothing more.
 */
const outputLog = (sink: OutputSink, command: string) =>
  Effect.gen(function* () {
    const backlog = yield* Queue.unbounded<Uint8Array, Cause.Done>()
    let backlogBytes = 0
    let discardedBytes = 0

    const writer = yield* Effect.acquireRelease(
      Stream.fromQueue(backlog).pipe(
        Stream.runForEachArray(chunks => {
          const whole = joined(chunks)
          backlogBytes -= whole.byteLength

          return sink(whole)
        }),
        Effect.catch(error => Effect.logWarning('command_output_not_kept', `${command}: ${error.message}`)),
        Effect.ensuring(Queue.shutdown(backlog)),
        Effect.forkDetach({ startImmediately: true })
      ),
      // A sink stuck in a write that cannot be interrupted must not hold up the process's end.
      fiber => Effect.asVoid(Effect.forkDetach(Fiber.interrupt(fiber)))
    )

    return {
      offer: (chunk: Uint8Array) => {
        if (backlogBytes + chunk.byteLength <= outputBacklogBytes && Queue.offerUnsafe(backlog, chunk))
          backlogBytes += chunk.byteLength
        else discardedBytes += chunk.byteLength
      },
      /** Waits a while for the sink to take what is left. */
      flush: Effect.gen(function* () {
        yield* Queue.end(backlog)
        const flushed = yield* Fiber.await(writer).pipe(Effect.timeoutOption(outputFlushGrace))

        if (Option.isNone(flushed))
          yield* Effect.logWarning('command_output_not_kept', `${command}: its output log stopped taking output`)

        if (discardedBytes > 0)
          yield* Effect.logWarning(
            'command_output_not_kept',
            `${command}: ${discardedBytes} bytes of output its log could not take were discarded`
          )
      })
    }
  })

/** The end of a process's output, stdout and stderr interleaved as they arrive. */
const outputTail = () => {
  let kept = ''

  return {
    add: (text: string) => {
      kept =
        kept.length + text.length <= shellOutputTailChars ? kept + text : (kept + text).slice(-shellOutputTailChars)
    },
    text: () => kept
  }
}

/** Waits until a process has neither printed nor used CPU time for `watch.after`, and succeeds with that bound. */
const stalled = (watch: ProgressWatch, lastOutputAt: () => number) =>
  Effect.gen(function* () {
    const after = Duration.fromInputUnsafe(watch.after)
    const afterMillis = Duration.toMillis(after)

    const every = Duration.fromInputUnsafe(
      watch.every ?? Duration.millis(Math.min(Math.max(afterMillis / 4, 1), 30_000))
    )

    let cpu = yield* watch.cpuTime
    let cpuMovedAt = yield* Clock.currentTimeMillis

    while (true) {
      yield* Effect.sleep(every)
      const now = yield* Clock.currentTimeMillis
      const used = yield* watch.cpuTime

      if (used === undefined || used !== cpu) {
        cpu = used
        cpuMovedAt = now
      }

      if (now - Math.max(cpuMovedAt, lastOutputAt()) >= afterMillis) return after
    }
  })

/** The note a stalled process's output ends with. */
export const stalledNote = (after: Duration.Duration) =>
  `No output and no CPU time for ${Duration.format(after)}: the Runner ended it as an infrastructure failure.`

/** How a command that ran out of time reads. */
export const timedOut = { exitCode: undefined, output: 'Timed out' }

/** How one reads that printed `output` first. */
export const timedOutAfter = (output: string) => {
  const printed = output.trimEnd()

  return printed === '' ? timedOut : { exitCode: undefined, output: `${printed}\n${timedOut.output}` }
}

/**
 * Reports how the command that `run` follows exited, with the last `shellOutputTailChars` of the output it drains.
 * With `stall`, a command that makes no progress is left, and its result says `stalled`; with `timeout`, one that runs
 * longer is, and its output ends as `timedOut` reads.
 */
export const observeCommand = <E, R>(
  command: string,
  options: {
    readonly onOutput?: OutputSink | undefined
    readonly stall?: ProgressWatch | undefined
    readonly timeout?: Duration.Input | undefined
  },
  run: (
    drain: <E, R>(output: Stream.Stream<Uint8Array, E, R>) => Effect.Effect<void, E, R>
  ) => Effect.Effect<number, E, R>
) =>
  Effect.gen(function* () {
    const tail = outputTail()
    const log = options.onOutput === undefined ? undefined : yield* outputLog(options.onOutput, command)
    let lastOutputAt = yield* Clock.currentTimeMillis

    const drain = <E, R>(output: Stream.Stream<Uint8Array, E, R>) => {
      const decoder = new TextDecoder()

      return Stream.runForEach(output, chunk =>
        Effect.map(Clock.currentTimeMillis, now => {
          lastOutputAt = now
          tail.add(decoder.decode(chunk, { stream: true }))
          log?.offer(chunk)
        })
      ).pipe(Effect.andThen(Effect.sync(() => tail.add(decoder.decode()))))
    }

    const exited = Effect.map(run(drain), exitCode => ({ exitCode }))
    const { stall } = options

    const watched: Effect.Effect<
      { readonly exitCode: number | undefined; readonly stalled?: Duration.Duration },
      E,
      R
    > =
      stall === undefined
        ? exited
        : Effect.raceFirst(
            exited,
            Effect.map(
              stalled(stall, () => lastOutputAt),
              after => ({ exitCode: undefined, stalled: after })
            )
          )

    const outcome = yield* options.timeout === undefined
      ? watched
      : Effect.timeoutOrElse(watched, {
          duration: options.timeout,
          orElse: () => Effect.succeed({ exitCode: undefined })
        })

    if (log !== undefined) yield* log.flush

    if ('stalled' in outcome && outcome.stalled !== undefined)
      return {
        exitCode: undefined,
        output: `${tail.text()}\n${stalledNote(outcome.stalled)}\n`,
        stalled: outcome.stalled
      }

    return outcome.exitCode === undefined
      ? timedOutAfter(tail.text())
      : { exitCode: outcome.exitCode, output: tail.text() }
  }).pipe(Effect.scoped)

/**
 * Runs `argv` and reports how it exited, with the last `shellOutputTailChars` of stdout and stderr interleaved as one
 * output. Both are read to their end whatever `onOutput` does, so the process never blocks on a full pipe. `env` adds
 * to `commandEnvironment`, or with `extendEnv: false` is the whole
 * environment. A process that runs longer than `timeout` is ended and has no exit code, and its output says so last. With
 * `stall`, a process that makes no progress is ended, and its result says `stalled`.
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
    readonly stall?: StallWatch
  }
) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const [command, ...args] = argv

    const handle = yield* spawner.spawn(
      ChildProcess.make(command, args, {
        stdin: options.stdin === undefined ? 'ignore' : Stream.make(new TextEncoder().encode(options.stdin)),
        ...(options.cwd === undefined ? undefined : { cwd: options.cwd }),
        env: options.extendEnv === false ? { ...options.env } : { ...commandEnvironment(), ...options.env },
        forceKillAfter: processStopGrace
      })
    )

    const { stall } = options

    return yield* observeCommand(
      command,
      {
        onOutput: options.onOutput,
        stall: stall === undefined ? undefined : { ...stall, cpuTime: stall.cpuTime(handle.pid) },
        timeout: options.timeout
      },
      drain =>
        Effect.map(
          Effect.all([drain(handle.stdout), drain(handle.stderr), handle.exitCode], { concurrency: 'unbounded' }),
          ([, , exitCode]) => Number(exitCode)
        )
    )
  }).pipe(Effect.scoped)

export type ProcessResult = Effect.Success<ReturnType<typeof runProcess>> & {
  /** What the program itself printed, when `output` ends with Kitman's notes. */
  readonly printed?: string
}

/** `ran`, with Kitman's `notes` on it as the end of its output. */
export const withNotes = <Ran extends ProcessResult>(ran: Ran, notes: string): Ran => ({
  ...ran,
  printed: ran.printed ?? ran.output,
  output: `${ran.output.trimEnd()}\n${notes}\n`
})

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
    readonly stall?: StallWatch
  }
) => runProcess(['sh', '-c', command], options)
