import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type * as Path from 'effect/Path'
import type { ChildProcessSpawner } from 'effect/process'
import { optionalEnv } from '@kitman/agent-runtime/env'
import { herdrCoreSession, OpenHerdrCore } from './runner-startup'

type RunnerWorkServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner

/** Something a removal could not end or delete, and the reason. */
export type LeftOver = { readonly what: string; readonly why: string }

/** What Runner `runnerId`'s Steps and checks run on the machine itself, outside its Environments. */
type RunnerWorkValue = {
  /** How many processes of theirs run. */
  readonly running: (runnerId: string) => Effect.Effect<number, never, RunnerWorkServices>
  /** Ends them, with the herdr-core sessions, Docker containers and volumes they had; what it could not end or delete. */
  readonly end: (runnerId: string) => Effect.Effect<readonly LeftOver[], never, RunnerWorkServices>
}

const agentRuntime = Effect.promise(() => import('@kitman/agent-runtime'))

const running = (runnerId: string) =>
  Effect.gen(function* () {
    const { stepRunnerVariable, systemdScopes, systemProcessTable } = yield* agentRuntime
    const scopes = yield* systemdScopes
    const marked = yield* (yield* systemProcessTable).marked({ name: stepRunnerVariable, value: runnerId })
    const scoped = scopes === undefined ? [] : yield* scopes.processes(runnerId)

    return new Set([...marked, ...scoped].map(({ pid }) => pid)).size
  })

/** Stops the herdr-core of a shared Runner that could not do so itself; one that never ran is not started. */
const endHerdrCore = (runnerId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const session = herdrCoreSession(runnerId, false)
    const home = yield* optionalEnv('HOME')
    const state = (yield* optionalEnv('XDG_STATE_HOME')) ?? `${home ?? ''}/.local/state`
    const directory = `${state}/herdr-core/${session}`

    if (session === undefined || !(yield* fs.exists(directory))) return []

    const { herdrCoreServerShutdown, stopUnreferencedShutdownMarkers } = yield* agentRuntime
    const shutdown = yield* herdrCoreServerShutdown({ HC_SESSION: session, HC_SOCKET: '' }, session)

    return yield* (yield* (yield* OpenHerdrCore)({ session })).stopServer.pipe(
      Effect.timeout('10 seconds'),
      Effect.catchTags({
        // Without the program there is no server to stop.
        HerdrCoreMissing: () => Effect.void,
        // The server can go before its answer comes.
        HerdrCoreConnectionLost: error => (error.method === 'server.stop' ? Effect.void : error)
      }),
      Effect.ensuring(
        shutdown === undefined
          ? Effect.void
          : stopUnreferencedShutdownMarkers(shutdown.markers, { waitForServeUnit: shutdown.serveUnit })
      ),
      Effect.andThen(fs.remove(directory, { recursive: true, force: true })),
      Effect.as<readonly LeftOver[]>([]),
      Effect.catch(({ message }) => Effect.succeed([{ what: `its herdr-core session ${directory}`, why: message }]))
    )
  }).pipe(Effect.orElseSucceed((): readonly LeftOver[] => []))

/** Deletes the images the Runner's checks pulled; a machine without Docker, or without the volume, has none. */
const deleteRegistryCache = (volume: string) =>
  Effect.gen(function* () {
    const { runCommand } = yield* agentRuntime
    const docker = (...args: readonly string[]) => runCommand('docker', ['volume', ...args], { timeout: '30 seconds' })

    const isThere = yield* docker('inspect', volume).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    )

    if (!isThere) return []

    return yield* docker('rm', '--force', volume).pipe(
      Effect.as<readonly LeftOver[]>([]),
      Effect.catch(({ message }) => Effect.succeed([{ what: `the Docker volume ${volume}`, why: message }]))
    )
  })

const end = (runnerId: string) =>
  Effect.gen(function* () {
    const runtime = yield* agentRuntime
    const nobody = new Set<string>()

    const processes = runtime.makeStepProcesses(yield* runtime.systemProcessTable, {
      scopes: yield* runtime.systemdScopes,
      containers: yield* runtime.dockerStepContainers(),
      herdrCores: yield* runtime.stepHerdrCores
    })

    const left = yield* processes.reapRunner(runnerId)
    const core = yield* endHerdrCore(runnerId)
    yield* runtime.removeCheckDocker(runnerId, nobody)
    yield* runtime.removeCheckPostgres(runnerId, nobody)
    const cache = yield* deleteRegistryCache(runtime.checkRegistryCacheVolume(runnerId))

    const pids = left.map(({ pid }) => pid).join(', ')

    return [
      ...(pids === '' ? [] : [{ what: `processes ${pids} of its Steps`, why: 'they did not end when killed' }]),
      ...core,
      ...cache
    ]
  })

export const systemRunnerWork: RunnerWorkValue = { running, end }

/** Tests substitute one: the processes are found by the Runner's id alone, among all of the machine's. */
export const RunnerWork = Context.Reference<RunnerWorkValue>('kitman/cli/RunnerWork', {
  defaultValue: () => systemRunnerWork
})
