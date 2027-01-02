import { dockerCheckPostgres } from '@kitman/agent-runtime/check-postgres'
import {
  approvedProfileVariable,
  readApprovedSurface,
  readLocalSurface
} from '@kitman/agent-runtime/repository-profile'
import {
  bringUpSurface,
  captureSurface,
  surfaceEnvironment,
  whileUp,
  type RunningSurface
} from '@kitman/agent-runtime/surface'
import { setUpLocalCheckout } from '@kitman/agent-runtime/verification-executor'
import { refusals } from '@kitman-sh/sdk/repository/evaluate'
import { SurfaceCaptureTargets } from '@kitman-sh/sdk/surface'
import * as Console from 'effect/Console'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import type { PlatformError } from 'effect/PlatformError'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import * as Stdio from 'effect/Stdio'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { constants } from 'node:os'
import { CliError, CommandExited } from './errors'
import { printJson } from './output'
import { environmentSecrets, workingCheckout } from './verify'

const usage = {
  up: 'kitman surface up <name>',
  run: 'kitman surface run <name> -- <command>',
  capture: 'kitman surface capture <name> --targets <json> [--variant <name>]... --out <dir>'
} as const

const cliErrorOf = (error: { readonly message: string }) => new CliError({ message: error.message })

/** What a hook or `setup` prints goes to stderr, as stdout is the command's own answer. */
const toStderr = (chunk: Uint8Array) => Effect.sync(() => void process.stderr.write(chunk))

/**
 * A closed terminal ends Kitman without its finalizers, and `up` runs outside the terminal's process group, so the
 * hangup stops Kitman as a SIGTERM does.
 */
const stopOnHangup = Effect.acquireRelease(
  Effect.sync(() => {
    const stop = () => process.kill(process.pid, 'SIGTERM')

    // A closing terminal sends SIGHUP twice, and one without a listener would end Kitman during teardown.
    process.on('SIGHUP', stop)

    return stop
  }),
  stop => Effect.sync(() => process.removeListener('SIGHUP', stop))
)

/** Runs `use` against the Surface `name` of the working checkout, brought up for it and torn down after it. */
const withSurface = <A, E extends { readonly message: string }, R>(
  name: string,
  options: { readonly showOutput: boolean },
  use: (running: RunningSurface) => Effect.Effect<A, E, R>
) =>
  Effect.gen(function* () {
    const { checkout, prefix } = yield* workingCheckout

    // Read directly from process.env so an empty KITMAN_APPROVED_PROFILE='' fails closed instead of reading checkout.
    const approvedProfile = yield* Effect.sync(() =>
      Object.hasOwn(process.env, approvedProfileVariable)
        ? // oxlint-disable-next-line effecttsgo/process-env-in-effect -- Config.option treats an empty string as unset
          Option.some(process.env[approvedProfileVariable] ?? '')
        : Option.none<string>()
    )

    const found = yield* (
      Option.isSome(approvedProfile)
        ? readApprovedSurface(approvedProfile.value, name)
        : readLocalSurface(checkout, prefix, name)
    ).pipe(Effect.mapError(cliErrorOf))

    if (Option.isNone(found.surface))
      return yield* new CliError({
        message: `This repository declares no surface ${name}; it declares ${found.declared.join(', ') || 'none'}`
      })

    const surface = found.surface.value
    const secrets = yield* environmentSecrets(surface.secrets)

    yield* stopOnHangup
    yield* setUpLocalCheckout({ checkout, setup: found.setup, onOutput: toStderr }).pipe(Effect.mapError(cliErrorOf))

    const running = yield* bringUpSurface({
      surface,
      checkout,
      secrets,
      postgres: dockerCheckPostgres('kitman-surface', SecureRandom.uuidV4Unsafe()),
      ...(options.showOutput ? { onUpOutput: toStderr } : undefined)
    }).pipe(Effect.mapError(cliErrorOf))

    return yield* use(running)
  }).pipe(Effect.scoped)

const parsed = (args: readonly string[], action: keyof typeof usage, valued: readonly string[] = []) =>
  Effect.gen(function* () {
    const names: string[] = []
    const values: (readonly [option: string, value: string])[] = []
    let json = false

    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index] ?? ''

      if (arg === '--json') json = true
      else if (valued.includes(arg)) {
        const value = args[++index]

        if (value === undefined) return yield* new CliError({ message: `${arg} requires a value` })

        values.push([arg, value])
      } else if (arg.startsWith('-'))
        return yield* new CliError({ message: `Unknown option for surface ${action}: ${arg}` })
      else names.push(arg)
    }

    const [name] = names

    if (name === undefined || names.length > 1)
      return yield* new CliError({ message: `Name one surface: ${usage[action]}` })

    return {
      name,
      json,
      all: (option: string) => values.flatMap(([given, value]) => (given === option ? [value] : []))
    }
  })

const upCommand = (args: readonly string[]) =>
  Effect.gen(function* () {
    const { name, json } = yield* parsed(args, 'up')

    return yield* withSurface(name, { showOutput: true }, running =>
      Effect.gen(function* () {
        const { address, stateDir, ports } = running

        if (json) yield* printJson({ surface: name, address, stateDir, ports })
        else {
          yield* Console.log(`Surface ${name} is up at ${address}`)
          yield* Console.log(`State directory: ${stateDir}`)
          yield* Console.log('Press Ctrl-C to stop it')
        }

        return yield* running.lost
      })
    )
  })

/** What a shell exits with for a command a signal ended; the spawner names the signal only in its error's cause. */
const signalExitCode = ({ cause }: PlatformError) => {
  const ended = cause instanceof Error ? cause.message : ''
  const signal = Object.entries(constants.signals).find(([name]) => ended.endsWith(`'${name}'`))

  return Option.map(Option.fromUndefinedOr(signal), ([, number]) => 128 + number)
}

const runCommand = (args: readonly string[]) =>
  Effect.gen(function* () {
    const separator = args.indexOf('--')
    const [command, ...rest] = separator === -1 ? [] : args.slice(separator + 1)

    if (command === undefined) return yield* new CliError({ message: `Give a command after --: ${usage.run}` })

    const { name } = yield* parsed(args.slice(0, separator), 'run')
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    // Only a process in the terminal's own group may read from it; elsewhere the command's whole group is stopped.
    const interactive = yield* (yield* Stdio.Stdio).stdinIsTerminal

    const code = yield* withSurface(name, { showOutput: false }, running =>
      whileUp(
        running,
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make(command, rest, {
              stdin: 'inherit',
              stdout: 'inherit',
              stderr: 'inherit',
              detached: !interactive,
              extendEnv: false,
              env: surfaceEnvironment(running),
              forceKillAfter: '5 seconds'
            })
          )

          return yield* handle.exitCode.pipe(
            Effect.map(Number),
            Effect.catch(error => Effect.fromOption(signalExitCode(error)).pipe(Effect.mapError(() => error)))
          )
        }).pipe(
          Effect.scoped,
          Effect.mapError(error => new CliError({ message: `${command} did not run to its end: ${error.message}` }))
        )
      )
    )

    if (code !== 0) return yield* new CommandExited({ code })
  })

const decodeTargets = Schema.decodeEffect(Schema.fromJsonString(SurfaceCaptureTargets))

const captureCommand = (args: readonly string[]) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const given = yield* parsed(args, 'capture', ['--targets', '--variant', '--out'])
    const [targetsJson] = given.all('--targets')
    const [out] = given.all('--out')

    if (targetsJson === undefined || out === undefined)
      return yield* new CliError({ message: `Give --targets and --out: ${usage.capture}` })

    const targets = yield* decodeTargets(targetsJson, { errors: 'all' }).pipe(
      Effect.mapError(
        error =>
          new CliError({
            message: `--targets must be a JSON array of { "id", "locator" }, each id once: ${refusals(error).join('; ')}`
          })
      )
    )

    const result = yield* withSurface(given.name, { showOutput: false }, running =>
      captureSurface(running, { targets, variants: given.all('--variant'), outDir: path.resolve(out) })
    )

    yield* printJson(result)
  })

/** `kitman surface up|run|capture <name>`: brings a Surface this checkout declares up on the host, and tears it down. */
export const surfaceCommand = (args: readonly string[]) => {
  const [action, ...rest] = args

  if (action === 'up') return Effect.mapError(upCommand(rest), cliErrorOf)

  if (action === 'run')
    return Effect.mapError(runCommand(rest), error =>
      Predicate.isTagged(error, 'CommandExited') ? error : cliErrorOf(error)
    )

  if (action === 'capture') return Effect.mapError(captureCommand(rest), cliErrorOf)

  return Effect.fail(new CliError({ message: `Unknown surface command. Use ${Object.values(usage).join(', or ')}` }))
}
