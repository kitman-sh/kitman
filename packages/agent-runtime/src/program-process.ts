import { programNetworkHosts, type AgentSandboxPolicy, type OrchestrationWorkUnit } from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { programHostsEnv, undeclaredHostsEnv } from '@kitman-sh/sdk/program'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { EgressProxyImage, type DockerSandbox } from './docker-sandbox'
import { optionalEnv } from './env'
import { runnerStateSandboxPolicy, type RunnerStatePaths } from './herdr-executor'
import type { KitmanBundles } from './loop-bundles'
import { runSandboxCommand } from './sandbox-command'
import type { SrtCommand } from './srt-sandbox'
import { tempDirectoryScoped } from './temp-directory'

/** What a Bun program needs from the Runner's environment; nothing else of it, credentials least of all, reaches a Loop. */
const inheritedEnv = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ'] as const

/** What a container keeps of `inheritedEnv`: its own `PATH` and `HOME` find its Bun. */
const containerEnv = new Set<string>(['LANG', 'LC_ALL', 'TZ'])

export type KitWorkUnit = OrchestrationWorkUnit & {
  readonly program: NonNullable<OrchestrationWorkUnit['program']>
}

/** A shared Runner's SandboxBackend for programs, chosen as for its agent Steps; `undefined` when it offers neither. */
export type ProgramSandbox = { readonly runner: RunnerStatePaths } & (
  | { readonly backend: 'srt'; readonly srtCommand?: SrtCommand }
  | { readonly backend: 'docker'; readonly docker: DockerSandbox; readonly runnerId: string }
  | { readonly backend: undefined }
)

const failed = (failureSummary: string) => ({ status: 'failed' as const, failureSummary })

/**
 * Runs a Kit Run's program as its own `bun` process from the Kit's bundle. The Work Unit goes on stdin; the
 * Loop id, API URL, program credential and allowed hosts go in its environment, never its command line. With
 * `sandbox`, as on a shared Runner, the process runs in that SandboxBackend: it reads its bundle and none of the
 * Runner's state, writes only its own `TMPDIR`, and reaches Kitman and its Loop's hosts. The Runner keeps the lease:
 * closing the scope kills the process, and a process that exits without settling leaves the lease to be released.
 */
export const programProcessExecutor =
  (input: {
    readonly bundles: Pick<KitmanBundles, 'file'>
    readonly apiUrl: string
    readonly bun?: string
    readonly sandbox?: ProgramSandbox
  }) =>
  (work: KitWorkUnit) =>
    Effect.gen(function* () {
      const { sandbox } = input

      if (sandbox !== undefined && sandbox.backend === undefined)
        return failed('A shared Runner runs programs only in `srt` or `docker`.')

      if (sandbox?.backend === 'srt' && work.network === 'open')
        return failed('The Loop opens the network, which `srt` cannot do; it needs `docker`.')

      const file = yield* input.bundles.file(work.loopDigest)
      const { program, ...unit } = work
      const stdin = encodeUnknownJsonStringSync(unit)

      const hosts = programNetworkHosts({
        apiUrl: input.apiUrl,
        storageOrigin: work.storageOrigin,
        network: work.network
      })

      const inherited = (yield* Effect.forEach(inheritedEnv, name =>
        Effect.map(optionalEnv(name), value => (value === undefined ? [] : [[name, value] as const]))
      )).flat()

      const programEnv = {
        // A compiled Runner's execPath is the kitman CLI; this makes it run the bundle as Bun does.
        BUN_BE_BUN: '1',
        KITMAN_LOOP_ID: program.loopId,
        KITMAN_API_URL: input.apiUrl,
        KITMAN_PROGRAM_CREDENTIAL: program.credential,
        ...(hosts === undefined ? undefined : { [programHostsEnv]: hosts.join(',') }),
        [undeclaredHostsEnv]: sandbox === undefined ? 'warn' : 'fail'
      }

      const exitCode =
        sandbox === undefined
          ? yield* Effect.gen(function* () {
              const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

              const handle = yield* spawner.spawn(
                ChildProcess.make(input.bun ?? process.execPath, [file], {
                  stdin: Stream.make(new TextEncoder().encode(stdin)),
                  stdout: 'inherit',
                  stderr: 'inherit',
                  extendEnv: false,
                  env: { ...Object.fromEntries(inherited), ...programEnv },
                  forceKillAfter: '5 seconds'
                })
              )

              return yield* handle.exitCode
            })
          : yield* Effect.gen(function* () {
              const tmp = yield* tempDirectoryScoped(yield* FileSystem.FileSystem, { prefix: 'kitman-program-' })

              const policy: AgentSandboxPolicy = {
                ...runnerStateSandboxPolicy(sandbox.runner, [file]),
                writablePaths: [tmp],
                network: hosts === undefined ? 'open' : { hosts },
                environment: {}
              }

              const command = (argv: readonly [string, ...string[]], env: Readonly<Record<string, string>>) => ({
                argv,
                cwd: tmp,
                env: { ...env, ...programEnv },
                extendEnv: false,
                stdin,
                timeout: Duration.infinity
              })

              const ran =
                sandbox.backend === 'srt'
                  ? yield* runSandboxCommand({
                      backend: 'srt',
                      policy,
                      // srt keeps its sockets in its own TMPDIR and sets the sandbox's, so the program's is set inside.
                      // Its proxy is the only way out, so NO_PROXY's private ranges would cut off a private Kitman.
                      command: command(
                        [
                          'env',
                          '-u',
                          'NO_PROXY',
                          '-u',
                          'no_proxy',
                          `TMPDIR=${tmp}`,
                          input.bun ?? process.execPath,
                          file
                        ],
                        Object.fromEntries(inherited)
                      ),
                      ...(sandbox.srtCommand === undefined ? undefined : { srtCommand: sandbox.srtCommand })
                    })
                  : yield* runSandboxCommand({
                      backend: 'docker',
                      docker: { ...sandbox.docker, image: sandbox.docker.proxyImage ?? EgressProxyImage },
                      runnerId: sandbox.runnerId,
                      id: work.id,
                      readOnlyPaths: [file],
                      policy,
                      command: command(['bun', file], {
                        ...Object.fromEntries(inherited.filter(([name]) => containerEnv.has(name))),
                        TMPDIR: tmp
                      })
                    })

              if (ran.exitCode !== 0) yield* Effect.logWarning('runner_program_output', ran.output)

              return ran.exitCode
            })

      if (exitCode === 0) return { status: 'settled' as const }
      yield* Effect.logWarning('runner_program_exited_unsettled', { workUnitId: work.id, exitCode })

      return { status: 'deferred' as const, crashed: `it exited with code ${exitCode}` }
    }).pipe(
      Effect.scoped,
      Effect.catch(error =>
        Effect.as(Effect.logWarning('runner_program_not_started', error.message), {
          status: 'deferred' as const,
          crashed: `it did not start: ${error.message}`.slice(0, 500)
        })
      )
    )
