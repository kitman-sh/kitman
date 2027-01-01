import { sha256 } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import { ChildProcessSpawner } from 'effect/process'
import { runCommand } from './command'
import { optionalEnv } from './env'

const stepSessionPrefix = 'kitman-step-'

const serveUnitPattern = /\bhc-serve-\w+\.service\b/u

const shutdownMarkerPattern = /\bhc-shutdown-\w+\.service\b/gu

const exactShutdownMarkerPattern = /^hc-shutdown-\w+\.service$/u

const ServerPid = Schema.fromJsonString(Schema.Struct({ pid: Schema.Int }))

/** Extracts herdr-core's `hc-serve-*.service` unit from a `/proc/<pid>/cgroup` file's contents. */
export const serveUnitFromCgroup = (cgroup: string) => serveUnitPattern.exec(cgroup)?.[0]

/** Extracts every `hc-shutdown-*.service` marker unit named in a systemd `After=` property. */
export const shutdownMarkersFromAfter = (after: string) => [...new Set(after.match(shutdownMarkerPattern) ?? [])]

export type HerdrCoreServerShutdown = {
  readonly serveUnit: string
  readonly markers: readonly string[]
}

const systemctlUser = (...args: readonly string[]) =>
  runCommand('systemctl', ['--user', ...args], { timeout: '10 seconds' })

/**
 * The `hc-serve-*.service` unit and `hc-shutdown-*.service` marker(s) belonging to the herdr-core server running as
 * `pid`. Returns `undefined` when unavailable (non-Linux, process exited, or no systemd user manager).
 */
export const shutdownMarkersOfPid = (pid: number) =>
  process.platform !== 'linux'
    ? Effect.undefined
    : Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const serveUnit = serveUnitFromCgroup(yield* fs.readFileString(`/proc/${pid}/cgroup`))

        if (serveUnit === undefined) return undefined
        const markers = shutdownMarkersFromAfter(yield* systemctlUser('show', serveUnit, '--property=After', '--value'))

        return markers.length === 0 ? undefined : ({ serveUnit, markers } satisfies HerdrCoreServerShutdown)
      }).pipe(Effect.orElseSucceed(() => undefined))

/**
 * Returns every `hc-shutdown-*.service` marker still referenced by any active `hc-serve-*.service` unit, or
 * `undefined` if systemd cannot be queried reliably (callers must fail safe and stop nothing).
 */
export const activeHerdrCoreShutdownMarkers =
  process.platform !== 'linux'
    ? Effect.succeed<ReadonlySet<string> | undefined>(new Set())
    : Effect.gen(function* () {
        const listed = yield* systemctlUser(
          'list-units',
          '--state=active,activating,reloading,deactivating',
          '--no-legend',
          '--plain',
          '--type=service',
          'hc-serve-*'
        )

        const serveUnits = listed
          .split('\n')
          .map(line => line.trim())
          .filter(line => line.length > 0)
          .map(line => line.split(/\s+/u)[0] ?? '')

        // Fail safe: never silently drop an unexpected line format from systemd.
        if (serveUnits.some(unit => !/^hc-serve-\w+\.service$/u.test(unit))) return undefined

        if (serveUnits.length === 0) return new Set<string>()
        const afters = yield* systemctlUser('show', ...serveUnits, '--property=After', '--value')

        return new Set(shutdownMarkersFromAfter(afters))
      }).pipe(Effect.orElseSucceed(() => undefined))

const runningServeUnitStates = new Set(['active', 'activating', 'reloading', 'deactivating'])

const serveUnitStillRunning = (serveUnit: string) =>
  systemctlUser('show', serveUnit, '--property=ActiveState', '--value').pipe(
    Effect.map(state => runningServeUnitStates.has(state.trim())),
    Effect.orElseSucceed(() => true)
  )

/**
 * Stops each `hc-shutdown-*.service` marker in `markers` once `options.waitForServeUnit` (if provided) has exited,
 * skipping any marker still referenced by an active `hc-serve-*.service` unit or when systemd cannot be queried.
 */
export const stopUnreferencedShutdownMarkers = (
  markers: readonly string[],
  options: {
    readonly waitForServeUnit?: string
    readonly referenced?: Effect.Effect<ReadonlySet<string> | undefined, never, ChildProcessSpawner.ChildProcessSpawner>
    readonly stopUnit?: (unit: string) => Effect.Effect<unknown, Error, ChildProcessSpawner.ChildProcessSpawner>
    readonly serveRunning?: (
      serveUnit: string
    ) => Effect.Effect<boolean, never, ChildProcessSpawner.ChildProcessSpawner>
  } = {}
) =>
  Effect.gen(function* () {
    if (process.platform !== 'linux' && options.referenced === undefined) return
    const candidates = [...new Set(markers.filter(marker => exactShutdownMarkerPattern.test(marker)))]

    if (candidates.length === 0) return

    if (options.waitForServeUnit !== undefined) {
      const checkRunning = options.serveRunning ?? serveUnitStillRunning

      const stillRunning = yield* checkRunning(options.waitForServeUnit).pipe(
        Effect.repeat({ schedule: Schedule.spaced('100 millis'), times: 100, until: running => !running })
      )

      if (stillRunning) return
    }

    const referenced = yield* options.referenced ?? activeHerdrCoreShutdownMarkers

    // Fail safe: never stop any marker if active herdr-core servers cannot be enumerated.
    if (referenced === undefined) return
    const stopUnit = options.stopUnit ?? ((unit: string) => systemctlUser('stop', unit))

    yield* Effect.forEach(
      candidates.filter(marker => !referenced.has(marker)),
      marker => Effect.ignore(stopUnit(marker)),
      { discard: true }
    )
  })

/**
 * Looks up the running herdr-core server's `hc-serve-*.service` and `hc-shutdown-*.service` marker(s) for `session`
 * without ever starting a stopped server: returns `undefined` unless its runtime socket file exists.
 */
export const herdrCoreServerShutdown = (env: Readonly<Record<string, string>>, session: string, socketDir?: string) =>
  process.platform !== 'linux'
    ? Effect.undefined
    : Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const runtimeHome = yield* optionalEnv('XDG_RUNTIME_DIR')
        const dir = socketDir ?? (runtimeHome === undefined ? undefined : `${runtimeHome}/herdr-core`)

        if (dir === undefined || !(yield* fs.exists(`${dir}/${session}.sock`))) return undefined

        const status = yield* runCommand('herdr-core', ['server', 'status', '--json'], { env, timeout: '10 seconds' })
        const { pid } = yield* Schema.decodeEffect(ServerPid)(status)

        return yield* shutdownMarkersOfPid(pid)
      }).pipe(Effect.orElseSucceed(() => undefined))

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
    Effect.gen(function* () {
      const env = sessionEnvironment(session)
      const shutdown = yield* herdrCoreServerShutdown(env, session, socketDir)

      yield* runCommand('herdr-core', ['server', 'stop'], { env, timeout: '10 seconds' }).pipe(
        Effect.ensuring(
          shutdown === undefined
            ? Effect.void
            : stopUnreferencedShutdownMarkers(shutdown.markers, { waitForServeUnit: shutdown.serveUnit })
        )
      )
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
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
