import { inGib } from '@kitman/core/run-queue'
import { type RanOutOfMemory, sizedWorkName } from '@kitman/core/runner-size'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { CommandFailed, observeCommand, timedOut } from './command'
import {
  type Command,
  CommandEvent,
  type CommandExit,
  type CommandSpec,
  type EngineError,
  EngineRefused,
  EngineUnavailable,
  type EngineValue
} from './environment/engine'

/** The Environment that work runs in could not start, or ended before the work did: its Runner's failure. */
export class CheckEnvironmentLost extends Data.TaggedError('CheckEnvironmentLost')<{
  readonly reason: string
  /** The Engine is away, so the Environment may still run the work. */
  readonly engineAway?: true
  /** The Engine answered, and would not or could not do what the work asked. */
  readonly engineRefused?: true
  /** The Environment was open for an agent, so what the agent did in it since the last checkpoint is lost too. */
  readonly opened?: true
  /** The memory it had, when the agent's Harness or its whole VM was ended for want of more. */
  readonly outOfMemoryMib?: number
}> {
  override get message() {
    return `The work lost its Environment: ${this.reason}`
  }
}

/** The Environment's VM had no memory left while `work` ran, which did not succeed: that says nothing of the work. */
export class CheckRanOutOfMemory extends Data.TaggedError('CheckRanOutOfMemory')<RanOutOfMemory> {
  override get message() {
    return `${sizedWorkName(this.work)} ran out of memory with ${inGib(this.memoryMib)}`
  }
}

export const endedBy = (error: { readonly message: string }) =>
  new CheckEnvironmentLost({
    reason: error.message,
    ...(error instanceof EngineUnavailable ? { engineAway: true } : undefined),
    ...(error instanceof EngineRefused ? { engineRefused: true } : undefined)
  })

export const lost = Effect.mapError(endedBy)

/** How a command ended; without an exit code, it did not in the time it had. */
export type ObservedCommand = {
  readonly exitCode: number | undefined
  readonly output: string
  readonly outOfMemory?: true
}

/** Where Kitman keeps what it brings into an Environment for checks. */
export const environmentRoot = '/var/tmp/kitman-checks'

/** The Engine refuses a file over 1 GiB, and holds each whole in memory. */
export const partBytes = 64 * 1024 * 1024

/** For what one step of bringing files in or out may take, however large they are. */
export const transferTimeout = '30 minutes'

/** `output` in order, as parts of `partBytes`, but for the last. */
const inParts = <E, R, E2, R2>(
  output: Stream.Stream<Uint8Array, E, R>,
  send: (part: Uint8Array) => Effect.Effect<void, E2, R2>
) =>
  Effect.gen(function* () {
    let part = new Uint8Array(partBytes)
    let filled = 0

    yield* Stream.runForEach(output, chunk =>
      Effect.gen(function* () {
        for (let at = 0; at < chunk.byteLength;) {
          const taken = chunk.subarray(at, at + partBytes - filled)
          part.set(taken, filled)
          filled += taken.byteLength
          at += taken.byteLength

          if (filled < partBytes) continue
          yield* send(part)
          part = new Uint8Array(partBytes)
          filled = 0
        }
      })
    )

    if (filled > 0) yield* send(part.subarray(0, filled))
  })

const unpack = `set -e
cd "$1"
mkdir "$2"
for part in parts/*; do cat "$part"; rm -f "$part"; done | tar -x -C "$2"
rmdir parts`

/** Kitman's own work in the Environments of `engine`. */
export const environmentShell = (engine: EngineValue) => {
  /** Follows a command of the Environment from the start of its output to its end. */
  const observed = (
    command: Effect.Effect<Command, EngineError>,
    options: Parameters<typeof observeCommand>[1] & {
      readonly name?: string | undefined
      /** The byte of its output to follow it from. */
      readonly from?: number
    } = {}
  ) => {
    let ranOut: Pick<CommandExit, 'outOfMemory'> = {}

    return observeCommand(options.name ?? 'sh', options, drain =>
      Effect.gen(function* () {
        let exitCode = 1

        yield* drain(
          engine.follow(yield* command, options.from === undefined ? undefined : { from: options.from }).pipe(
            Stream.map(event => {
              if (CommandEvent.$is('Output')(event)) return [event.bytes]
              const { outOfMemory } = event.exit
              exitCode = event.exit.exitCode
              ranOut = outOfMemory === undefined ? {} : { outOfMemory }

              return []
            }),
            Stream.flattenIterable
          )
        )

        return exitCode
      }).pipe(lost)
    ).pipe(Effect.map(result => ({ ...result, ...ranOut })))
  }

  const executed = (environment: string, command: CommandSpec) => observed(engine.run(environment, command))

  /** What one of Kitman's own commands prints; `failed` says what it is when one fails. */
  const succeedingOr =
    <E>(failed: (reason: string) => E) =>
    (command: Effect.Effect<Command, EngineError>) =>
      observed(command).pipe(
        Effect.timeoutOrElse({ duration: transferTimeout, orElse: () => Effect.succeed(timedOut) }),
        Effect.filterOrFail(
          ({ exitCode }) => exitCode === 0,
          ({ output }) => failed(output.trim().slice(-400))
        ),
        Effect.map(({ output }) => output)
      )

  const ownOr =
    <E>(failed: (reason: string) => E) =>
    (environment: string, script: string, ...args: readonly string[]) =>
      succeedingOr(failed)(engine.run(environment, { command: ['sh', '-c', script, 'sh', ...args] }))

  const losing = (reason: string) => new CheckEnvironmentLost({ reason })

  /** A failure loses the Environment, as one of `own` does. */
  const succeeding = succeedingOr(losing)

  const own = ownOr(losing)

  const egressStart = Effect.map(Effect.option(engine.egressStart), Option.getOrUndefined)

  /** Gives `ran`, unless it failed with its connections cut or refused because Egress stopped since `start`. */
  const unlessEgressStoppedSince = <A extends { readonly exitCode: number | undefined }>(
    start: string | undefined,
    ran: A
  ) =>
    Effect.gen(function* () {
      if (ran.exitCode === 0 || (start !== undefined && start === (yield* egressStart))) return ran

      return yield* new CheckEnvironmentLost({ reason: 'its Egress stopped while it ran, and it failed' })
    })

  const unlessEgressStopped = <A extends { readonly exitCode: number | undefined }, E, R>(
    running: Effect.Effect<A, E, R>
  ) => Effect.flatMap(egressStart, start => Effect.flatMap(running, ran => unlessEgressStoppedSince(start, ran)))

  /** Brings what is in `directory` of this machine into the Environment, as the directory `name` of `environmentRoot`. */
  const bringDirectory = (environment: string, directory: string, name: string, tarOptions: readonly string[] = []) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      yield* own(environment, 'mkdir -p "$1/parts"', environmentRoot)

      const tar = yield* spawner.spawn(
        ChildProcess.make('tar', ['-C', directory, ...tarOptions, '-cf', '-', '.'], {
          stdin: 'ignore',
          stderr: 'ignore'
        })
      )

      let sent = 0

      yield* inParts(tar.stdout, part => {
        sent += 1

        return lost(engine.writeFile(environment, `${environmentRoot}/parts/${String(sent).padStart(6, '0')}`, part))
      })

      const exitCode = Number(yield* tar.exitCode)

      if (exitCode !== 0) return yield* new CommandFailed({ command: 'tar', reason: `exit code ${exitCode}` })
      yield* own(environment, unpack, environmentRoot, name)
    }).pipe(Effect.scoped)

  return {
    observed,
    executed,
    succeeding,
    own,
    ownOr,
    egressStart,
    unlessEgressStopped,
    unlessEgressStoppedSince,
    bringDirectory
  }
}

export type EnvironmentShell = ReturnType<typeof environmentShell>
