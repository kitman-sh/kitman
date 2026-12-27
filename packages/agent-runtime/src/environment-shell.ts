import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { CommandFailed, observeCommand, timedOut } from './command'
import { CommandEvent, type CommandSpec, type EngineValue } from './environment/engine'

/** The Environment that work runs in could not start, or ended before the work did: its Runner's failure. */
export class CheckEnvironmentLost extends Data.TaggedError('CheckEnvironmentLost')<{ readonly reason: string }> {
  override get message() {
    return `The work lost its Environment: ${this.reason}`
  }
}

export const endedBy = ({ message }: { readonly message: string }) => new CheckEnvironmentLost({ reason: message })

export const lost = Effect.mapError(endedBy)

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
  /** Follows a command of the Environment to its end. */
  const observed = (environment: string, command: CommandSpec, options: Parameters<typeof observeCommand>[1] = {}) =>
    observeCommand(command.name ?? 'sh', options, drain =>
      Effect.gen(function* () {
        const started = yield* engine.run(environment, command)
        let exitCode = 1

        yield* drain(
          engine.follow(started).pipe(
            Stream.map(event => {
              if (CommandEvent.$is('Output')(event)) return [event.bytes]
              exitCode = event.exit.exitCode

              return []
            }),
            Stream.flattenIterable
          )
        )

        return exitCode
      }).pipe(lost)
    )

  /** What one of Kitman's own scripts prints; `failed` says what it is when one fails. */
  const ownOr =
    <E>(failed: (reason: string) => E) =>
    (environment: string, script: string, ...args: readonly string[]) =>
      observed(environment, { command: ['sh', '-c', script, 'sh', ...args] }).pipe(
        Effect.timeoutOrElse({ duration: transferTimeout, orElse: () => Effect.succeed(timedOut) }),
        Effect.filterOrFail(
          ({ exitCode }) => exitCode === 0,
          ({ output }) => failed(output.trim().slice(-400))
        ),
        Effect.map(({ output }) => output)
      )

  /** A failure loses the Environment. */
  const own = ownOr(reason => new CheckEnvironmentLost({ reason }))

  /** What `running` gives, unless it failed with its connections cut or refused because Egress stopped meanwhile. */
  const unlessEgressStopped = <A extends { readonly exitCode: number | undefined }, E, R>(
    running: Effect.Effect<A, E, R>
  ) =>
    Effect.gen(function* () {
      const start = yield* Effect.option(engine.egressStart)
      const ran = yield* running

      if (ran.exitCode === 0) return ran
      const now = yield* Effect.option(engine.egressStart)

      return Option.isSome(start) && Option.isSome(now) && start.value === now.value
        ? ran
        : yield* new CheckEnvironmentLost({ reason: 'its Egress stopped while it ran, and it failed' })
    })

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

  return { observed, own, ownOr, unlessEgressStopped, bringDirectory }
}

export type EnvironmentShell = ReturnType<typeof environmentShell>
