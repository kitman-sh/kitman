import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type * as Path from 'effect/Path'
import type { ChildProcessSpawner } from 'effect/process'
import { optionalEnv } from '@kitman/agent-runtime/env'
import { herdrCoreSession, OpenHerdrCore } from './runner-startup'

type RunnerWorkServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner

/** What Runner `runnerId`'s Steps and checks run on the machine itself, outside its Environments. */
type RunnerWorkValue = {
  /** How many processes of theirs run. */
  readonly running: (runnerId: string) => Effect.Effect<number, never, RunnerWorkServices>
  /** Ends them, with the herdr-core sessions and Docker containers they had; how many processes still run. */
  readonly end: (runnerId: string) => Effect.Effect<number, never, RunnerWorkServices>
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

    if (session === undefined || !(yield* fs.exists(directory))) return
    yield* (yield* (yield* OpenHerdrCore)({ session })).stopServer.pipe(Effect.timeout('10 seconds'))
    yield* fs.remove(directory, { recursive: true, force: true })
  }).pipe(Effect.ignore)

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
    yield* endHerdrCore(runnerId)
    yield* runtime.removeCheckDocker(runnerId, nobody)
    yield* runtime.removeCheckPostgres(runnerId, nobody)
    yield* Effect.ignore(
      runtime.runCommand('docker', ['volume', 'rm', '--force', runtime.checkRegistryCacheVolume(runnerId)], {
        timeout: '30 seconds'
      })
    )

    return left.length
  })

export const systemRunnerWork: RunnerWorkValue = { running, end }

/** Tests substitute one: the processes are found by the Runner's id alone, among all of the machine's. */
export const RunnerWork = Context.Reference<RunnerWorkValue>('kitman/cli/RunnerWork', {
  defaultValue: () => systemRunnerWork
})
