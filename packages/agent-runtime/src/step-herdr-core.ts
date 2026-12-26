import { sha256 } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { ChildProcessSpawner } from 'effect/process'
import { runCommand } from './command'
import { optionalEnv } from './env'

const stepSessionPrefix = 'kitman-step-'

/** Names the Runner, so one that starts again after a crash finds the sessions its own attempts left. */
const runnerSessionPrefix = (runnerId: string) => `${stepSessionPrefix}${sha256(runnerId).slice(0, 8)}-`

// Short, as the session is part of a Unix socket's path.
const stepSession = (runnerId: string, id: string) => `${runnerSessionPrefix(runnerId)}${sha256(id).slice(0, 12)}`

/** Whether `session` is one a Step or check was given. */
export const isStepHerdrCoreSession = (session: string) => session.startsWith(stepSessionPrefix)

// `HC_SOCKET` is blank because it would win over `HC_SESSION`.
const sessionEnvironment = (session: string) => ({ HC_SESSION: session, HC_SOCKET: '' })

/**
 * Gives what the StepAttempt, Work Unit or check `id` starts a herdr-core server of its own, so `herdr-core server stop`
 * there never reaches the one the Runner and its owner use.
 */
export const stepHerdrCoreEnvironment = (runnerId: string, id: string) => sessionEnvironment(stepSession(runnerId, id))

/**
 * `argv` with that environment set by its own command: herdr-core gives each terminal the `HC_SESSION` of the core it
 * runs in, whatever environment the terminal is started with.
 */
export const withStepHerdrCore = (runnerId: string, id: string, argv: readonly string[]) => [
  'env',
  ...Object.entries(stepHerdrCoreEnvironment(runnerId, id)).map(([name, value]) => `${name}=${value}`),
  ...argv
]

/** The herdr-core servers of one StepAttempt, Work Unit or check of a Runner, or without its id of all of them. */
export type StepHerdrCores = {
  /** Stops each server with every program it runs; starts none, and is no error, where none runs. */
  readonly stop: (runnerId: string, id?: string) => Effect.Effect<void>
  /** Stops each server again, as something may have started it since, and removes what herdr-core kept for it. */
  readonly remove: (runnerId: string, id?: string) => Effect.Effect<void>
}

export const stepHerdrCores = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const home = yield* optionalEnv('HOME')
  const runtimeHome = yield* optionalEnv('XDG_RUNTIME_DIR')
  const stateHome = (yield* optionalEnv('XDG_STATE_HOME')) ?? (home === undefined ? undefined : `${home}/.local/state`)
  const stateDir = stateHome === undefined ? undefined : `${stateHome}/herdr-core`
  const socketDir = runtimeHome === undefined ? undefined : `${runtimeHome}/herdr-core`

  /** By their sockets too: a Harness with a state directory of its own keeps its sessions' state there. */
  const sessionsOf = (runnerId: string) =>
    Effect.map(
      Effect.forEach([stateDir, socketDir], dir =>
        dir === undefined ? Effect.succeed([]) : fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []))
      ),
      entries => [
        ...new Set(
          entries
            .flat()
            .filter(entry => entry.startsWith(runnerSessionPrefix(runnerId)))
            .map(entry => entry.split('.')[0] ?? entry)
        )
      ]
    )

  const stopServer = (session: string) =>
    runCommand('herdr-core', ['server', 'stop'], { env: sessionEnvironment(session), timeout: '10 seconds' }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
    )

  const removeServer = (session: string) =>
    stopServer(session).pipe(
      Effect.andThen(
        stateDir === undefined ? Effect.void : fs.remove(`${stateDir}/${session}`, { recursive: true, force: true })
      ),
      Effect.catchReason('PlatformError', 'NotFound', () => Effect.void),
      Effect.catch(error => Effect.logWarning('step_herdr_core_left', { session, error: error.message }))
    )

  const each =
    (use: (session: string) => Effect.Effect<void>) =>
    (runnerId: string, id?: string): Effect.Effect<void> =>
      Effect.flatMap(id === undefined ? sessionsOf(runnerId) : Effect.succeed([stepSession(runnerId, id)]), sessions =>
        Effect.forEach(sessions, use, { concurrency: 8, discard: true })
      )

  return {
    // `remove` reports a server that would not stop.
    stop: each(session => Effect.ignore(stopServer(session))),
    remove: each(removeServer)
  } satisfies StepHerdrCores
})
