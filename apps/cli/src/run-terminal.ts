import { runProcess } from '@kitman/agent-runtime/command'
import { optionalEnv } from '@kitman/agent-runtime/env'
import type { EngineValue, Environment } from '@kitman/agent-runtime/environment/engine'
import { type EngineFiles, engineProgram } from '@kitman/agent-runtime/environment/engine-files'
import { pinnedEngine } from '@kitman/agent-runtime/environment/engine-release'
import { environmentExec } from '@kitman/agent-runtime/environment/environment-exec'
import { stepCheckout } from '@kitman/agent-runtime/environment/step-checkout'
import { environmentRoot } from '@kitman/agent-runtime/environment-shell'
import { herdrCoreThrough } from '@kitman/agent-runtime/herdr-core-connection'
import { herdrCoreServerShutdown, stopUnreferencedShutdownMarkers } from '@kitman/agent-runtime/step-herdr-core'
import type { RunTerminalMode } from '@kitman/core'
import type { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { CliError } from './errors'
import { engineOf, OpenRunnerEngine } from './runner-engine'

export const guestHerdrCore = `${environmentRoot}/bin/herdr-core` as const

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

export type TerminalLaunchSpec = {
  readonly binary: string
  readonly args: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly extendEnv?: boolean
}

/** Runs an interactive terminal command on this terminal and returns its exit code; tests substitute a stub. */
export const RunTerminalLauncher = Context.Reference<
  (spec: TerminalLaunchSpec) => Effect.Effect<number, CliError, ChildProcessSpawner.ChildProcessSpawner>
>('kitman/cli/RunTerminalLauncher', {
  defaultValue: () => spec =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

      const handle = yield* spawner.spawn(
        ChildProcess.make(spec.binary, [...spec.args], {
          ...(spec.env === undefined ? undefined : { env: { ...spec.env } }),
          extendEnv: spec.extendEnv ?? true,
          stdin: 'inherit',
          stdout: 'inherit',
          stderr: 'inherit'
        })
      )

      return Number(yield* handle.exitCode)
    }).pipe(
      Effect.scoped,
      Effect.mapError(
        error => new CliError({ message: `Could not open terminal with ${spec.binary}: ${String(error)}` })
      )
    )
})

const environmentRank = (environment: Environment) => {
  const idlePenalty = environment.work.kind === 'agent' && environment.work.idle === true ? 2 : 0
  const statePenalty = environment.state === 'running' ? 0 : 1

  return idlePenalty + statePenalty
}

/** Picks the Environment serving `runId` on `runnerId`, preferring an active running one over idle or paused ones. */
export const findRunEnvironment = (engine: EngineValue, runnerId: string, runId: string) =>
  engine.list({ runnerId, kind: 'agent', runId }).pipe(
    Effect.map(
      listed =>
        listed
          .filter(environment => environment.state === 'running' || environment.state === 'paused')
          .toSorted((left, right) => environmentRank(left) - environmentRank(right))[0]
    ),
    Effect.mapError(error => new CliError({ message: error.message }))
  )

/** Runs `use` against `environment`; if it was paused beforehand, resumes it and pauses it again afterward. */
export const withResumedEnvironment = <A, E, R>(
  engine: EngineValue,
  environment: Environment,
  use: (environment: Environment) => Effect.Effect<A, E, R>
) =>
  Effect.uninterruptibleMask(restore =>
    Effect.gen(function* () {
      const wasPaused = environment.state === 'paused'

      if (wasPaused)
        yield* restore(engine.resume(environment.id)).pipe(
          Effect.mapError(
            error => new CliError({ message: `Could not resume Environment ${environment.id}: ${error.message}` })
          )
        )

      return yield* restore(use(wasPaused ? { ...environment, state: 'running' } : environment)).pipe(
        Effect.ensuring(
          wasPaused
            ? engine
                .pause(environment.id)
                .pipe(
                  Effect.catch(error =>
                    Console.error(`Could not pause Environment ${environment.id} again: ${error.message}`)
                  )
                )
            : Effect.void
        )
      )
    })
  )

/** The `smolvm machine exec` command that opens a login shell as the image's user inside the Environment's checkout. */
export const environmentShellCommand = (
  files: EngineFiles,
  environmentId: string,
  options: { readonly tty: boolean }
): TerminalLaunchSpec => ({
  binary: engineProgram(files, pinnedEngine.version),
  args: [
    'machine',
    'exec',
    '--state-dir',
    files.state,
    '--name',
    environmentId,
    '-i',
    ...(options.tty ? ['-t'] : []),
    '--',
    'sh',
    '-c',
    'if [ -d "$1" ]; then cd "$1"; fi; if [ -x /bin/bash ]; then exec /bin/bash -l; fi; exec /bin/sh -l',
    'sh',
    stepCheckout
  ],
  extendEnv: true
})

/** Finds the live agent terminal inside an Environment's herdr-core for `runId` (preferring `stepAttemptId`). */
export const findAgentTerminalAddress = (
  files: EngineFiles,
  environmentId: string,
  target: { readonly runId: string; readonly stepAttemptId?: string }
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const core = yield* herdrCoreThrough(...environmentExec(files, environmentId, [guestHerdrCore, 'connect']))
      const connection = yield* core.connect
      const terminals = yield* connection.list({ all: false })
      const live = terminals.filter(terminal => terminal.state === 'live')

      const picked =
        (target.stepAttemptId === undefined
          ? undefined
          : live.find(terminal => terminal.labels['kitman.attempt'] === target.stepAttemptId)) ??
        live.find(terminal => terminal.labels['kitman.run'] === target.runId)

      if (picked === undefined)
        return yield* new CliError({
          message: `No live agent terminal is running in Environment ${environmentId} for Run ${target.runId}.`
        })

      return picked.address
    })
  ).pipe(
    Effect.mapError(error =>
      error instanceof CliError
        ? error
        : new CliError({ message: `Could not reach the Environment's agent terminal: ${error.message}` })
    )
  )

const hostHerdrEnv = (session: string) => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => !entry[0].startsWith('HC_') && entry[1] !== undefined
    )
  ),
  HC_SESSION: session,
  HC_SOCKET: ''
})

/** Builds the `--via` command that lets host `herdr-core` reach the Environment's `herdr-core`. */
export const environmentHerdrVia = (files: EngineFiles, environmentId: string) => {
  const smolvm = engineProgram(files, pinnedEngine.version)
  const guestPath = `PATH=${environmentRoot}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`

  return `${shellQuote(smolvm)} machine exec --state-dir ${shellQuote(files.state)} --name ${shellQuote(environmentId)} -e ${shellQuote(guestPath)} -i -- sh -c`
}

/**
 * Attaches this terminal to an agent's `herdr-core` terminal inside an Environment using a temporary host `herdr-core`
 * session so raw mode, `Ctrl+\` detach, and window resize work natively.
 */
export const attachEnvironmentAgent = (input: {
  readonly files: EngineFiles
  readonly environmentId: string
  readonly runId: string
  readonly stepAttemptId?: string
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const address = yield* findAgentTerminalAddress(input.files, input.environmentId, {
        runId: input.runId,
        ...(input.stepAttemptId === undefined ? undefined : { stepAttemptId: input.stepAttemptId })
      })

      const id = SecureRandom.uuidV4Unsafe().slice(0, 8)
      const session = `kitman-attach-${id}`
      const machine = `kitman-env-${id}`
      const env = hostHerdrEnv(session)
      const states = (yield* optionalEnv('XDG_STATE_HOME')) ?? `${yield* Config.String('HOME')}/.local/state`
      const stateDir = `${states}/herdr-core/${session}`

      const runHc = (...args: readonly string[]) =>
        runProcess(['herdr-core', ...args], { env, extendEnv: false, timeout: '30 seconds' }).pipe(
          Effect.filterOrFail(
            ({ exitCode }) => exitCode === 0,
            ({ exitCode, output }) =>
              new CliError({ message: `herdr-core ${args[0]} exited with ${exitCode}: ${output}` })
          )
        )

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const shutdown = yield* herdrCoreServerShutdown(env, session)

          yield* runProcess(['herdr-core', 'server', 'stop'], { env, extendEnv: false, timeout: '10 seconds' }).pipe(
            Effect.ignore,
            Effect.ensuring(
              shutdown === undefined
                ? Effect.void
                : stopUnreferencedShutdownMarkers(shutdown.markers, { waitForServeUnit: shutdown.serveUnit })
            )
          )
          yield* fs.remove(stateDir, { recursive: true, force: true }).pipe(Effect.ignore)
        })
      )

      const via = environmentHerdrVia(input.files, input.environmentId)

      yield* Effect.acquireRelease(runHc('machine', 'add', '--temp', '--name', machine, '--via', via), () =>
        Effect.ignore(
          runProcess(['herdr-core', 'machine', 'rm', machine], { env, extendEnv: false, timeout: '10 seconds' })
        )
      )

      const launcher = yield* RunTerminalLauncher

      const exitCode = yield* launcher({
        binary: 'herdr-core',
        args: ['attach', `${machine}/${address}`],
        env,
        extendEnv: false
      })

      return { address, exitCode }
    })
  )

/** Opens a shell or attaches to the agent's terminal in a Run's Environment on this machine. */
export const openRunTerminalCommand = (input: {
  readonly client: KitmanEffectClient
  readonly runId: string
  readonly mode: RunTerminalMode
  readonly runnerId?: string
}) =>
  Effect.gen(function* () {
    const opened = yield* input.client.openRunTerminal(input.runId, {
      mode: input.mode,
      ...(input.runnerId === undefined ? undefined : { runnerId: input.runnerId })
    })

    const engine = yield* (yield* OpenRunnerEngine)(opened.runnerId).pipe(
      Effect.mapError(error => new CliError({ message: error.message }))
    )

    if (engine === undefined)
      return yield* new CliError({
        message: `This machine does not run Runner ${opened.runnerId}. Run this on the machine that does.`
      })

    const environment = yield* findRunEnvironment(engine, opened.runnerId, input.runId)

    if (environment === undefined)
      return yield* new CliError({
        message: `No running or paused Environment for Run ${input.runId} was found on Runner ${opened.runnerId}.`
      })

    const { files } = yield* engineOf(opened.runnerId)

    return yield* withResumedEnvironment(engine, environment, active =>
      input.mode === 'shell'
        ? Effect.gen(function* () {
            const launcher = yield* RunTerminalLauncher
            const tty = process.stdin.isTTY === true && process.stdout.isTTY === true

            const exitCode = yield* launcher(environmentShellCommand(files, active.id, { tty }))

            return { ...opened, environmentId: active.id, exitCode }
          })
        : Effect.map(
            attachEnvironmentAgent({
              files,
              environmentId: active.id,
              runId: input.runId,
              ...(opened.stepAttemptId === undefined ? undefined : { stepAttemptId: opened.stepAttemptId })
            }),
            attached => ({ ...opened, environmentId: active.id, ...attached })
          )
    )
  })
