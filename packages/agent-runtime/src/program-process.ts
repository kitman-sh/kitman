import {
  kitmanHostsWithPorts,
  NetworkHost,
  PrivateNetworkHost,
  programCrashOutputChars,
  openNetworkRunnerHosts,
  programNetworkHosts,
  type AgentSandboxPolicy,
  type OrchestrationWorkUnit,
  type ProgramCrash
} from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { inGib } from '@kitman/core/run-queue'
import { programHostsEnv, undeclaredHostsEnv } from '@kitman-sh/sdk/program'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { stripVTControlCharacters } from 'node:util'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { EgressProxyImage, type DockerSandbox } from './docker-sandbox'
import { shellOutputTailChars } from './command'
import { optionalEnv } from './env'
import { CommandEvent, type EnvironmentNetwork, type EnvironmentPath } from './environment/engine'
import { CheckEnvironmentLost, lost } from './environment-shell'
import { blockedHostNames, runnerStateSandboxPolicy, type RunnerStatePaths } from './herdr-executor'
import type { KitmanBundles } from './loop-bundles'
import type { ProgramEnvironments } from './program-environments'
import { hostCauseOfError, ProgramSandboxFailed } from './runner-host-cause'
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

/** A shared Runner's SandboxBackend for programs; `undefined` when it offers none. */
export type ProgramSandbox = { readonly runner: RunnerStatePaths } & (
  | { readonly backend: 'srt'; readonly srtCommand?: SrtCommand }
  | { readonly backend: 'docker'; readonly docker: DockerSandbox; readonly runnerId: string }
  | {
      readonly backend: 'vm'
      readonly environments: ProgramEnvironments
      /** What the program is expected to need, where that is more than one gets by itself. */
      readonly memoryMib?: number
    }
  | { readonly backend: undefined }
)

const failed = (failureSummary: string) => ({ status: 'failed' as const, failureSummary })

type KeptOutput = { readonly text: string; readonly cut: boolean }

const keepEnd = (kept: KeptOutput, text: string): KeptOutput =>
  kept.text.length + text.length <= programCrashOutputChars
    ? { text: kept.text + text, cut: kept.cut }
    : { text: (kept.text + text).slice(-programCrashOutputChars), cut: true }

type ProgramRan = {
  readonly ended: { readonly code: number | undefined } | { readonly stopped: string }
  readonly output: KeptOutput
  /** The memory its Environment had, when the program ended because that had no more. */
  readonly ranOutWithMib?: number | undefined
}

/** Kitman redacts `output` before it shows any of it, as only a whole Secret value or credential is recognised. */
const crash = (reason: string, output: KeptOutput): ProgramCrash => {
  const written = stripVTControlCharacters(output.text).trim()

  return written.length === 0 ? { reason } : { reason, output: written, outputCut: output.cut }
}

const isNetworkHost = Schema.is(NetworkHost)

/** Whether Egress takes a host that may have a private address. */
const isPrivateNetworkHost: (host: string) => boolean = Schema.is(PrivateNetworkHost)

/** Where an Environment has the Work Unit its program reads on stdin. */
const stdinFile: EnvironmentPath = '/var/tmp/kitman-program/work-unit.json'

const sandboxFailed = (error: Error) =>
  new ProgramSandboxFailed({ message: error.message, hostCause: hostCauseOfError(error) ?? 'sandbox' })

/** Runs a program in an Environment of its own. One that is lost under it stopped it, and still gives what it wrote. */
const ranInEnvironment = (input: {
  readonly environments: ProgramEnvironments
  readonly memoryMib: number | undefined
  readonly work: KitWorkUnit
  readonly file: string
  readonly network: EnvironmentNetwork
  readonly env: Readonly<Record<string, string>>
  readonly stdin: string
}) =>
  Effect.gen(function* () {
    const { environments, work } = input
    const { engine } = environments
    let output: KeptOutput = { text: '', cut: false }
    let hasStarted = false
    let ranOutWithMib: number | undefined

    const ended = yield* Effect.gen(function* () {
      const { id, kitman, bundle, memoryMib } = yield* environments.forProgram(
        { runId: work.runId, workUnitId: work.id },
        input.network,
        input.file,
        input.memoryMib
      )

      yield* lost(engine.writeFile(id, stdinFile, new TextEncoder().encode(input.stdin)))

      const command = yield* lost(
        engine.run(id, {
          command: ['sh', '-c', 'exec "$1" "$2" <"$3"', 'sh', kitman, bundle, stdinFile],
          env: { ...input.env, TMPDIR: '/tmp' }
        })
      )

      hasStarted = true
      const decoder = new TextDecoder()
      let code = 1

      yield* Stream.runForEach(engine.follow(command), event =>
        Effect.sync(() => {
          if (CommandEvent.$is('Output')(event)) output = keepEnd(output, decoder.decode(event.bytes, { stream: true }))
          else {
            code = event.exit.exitCode

            if (event.exit.outOfMemory === true) ranOutWithMib = memoryMib
          }
        })
      ).pipe(
        lost,
        Effect.tapError(({ engineAway }) =>
          engineAway === true
            ? Effect.void
            : Effect.map(environments.vmLoss(id), loss => {
                if (loss === 'out_of_memory') ranOutWithMib = memoryMib
              })
        )
      )

      return { code }
    }).pipe(
      Effect.scoped,
      Effect.catchIf(
        (error): error is CheckEnvironmentLost => hasStarted && error instanceof CheckEnvironmentLost,
        ({ reason }) => Effect.succeed({ stopped: `its Environment was lost: ${reason}` })
      ),
      Effect.mapError(sandboxFailed)
    )

    if (!('code' in ended) || ended.code !== 0) yield* Effect.logWarning('runner_program_output', output.text)

    return { ended, output, ranOutWithMib }
  })

/** Waits for the Runner's own output to take a chunk, so a slow sink holds the program back rather than filling memory. */
const forwardTo = (sink: NodeJS.WriteStream) => (chunk: Uint8Array) =>
  Effect.callback<void>(resume => void sink.write(chunk, () => resume(Effect.void)))

/**
 * Runs a Kit Run's program as its own `bun` process from the Kit's bundle. The Work Unit goes on stdin; the
 * Loop id, API URL, program credential and allowed hosts go in its environment, never its command line. With
 * `sandbox`, as on a shared Runner, the process runs in that SandboxBackend, in `vm` in an Environment of its own: it
 * reads its bundle and none of the Runner's state, writes nothing of the machine but its own `TMPDIR`, and reaches
 * Kitman and its Loop's hosts that are not blocked. The Runner keeps the lease: closing the scope kills the process, and
 * a process that exits without settling leaves the lease to be released.
 */
export const programProcessExecutor =
  (input: {
    readonly bundles: Pick<KitmanBundles, 'file'>
    readonly apiUrl: string
    /** Whether the Work Unit has settled, asked of Kitman under its lease; an exit code does not tell. */
    readonly isSettled: (work: KitWorkUnit) => Effect.Effect<boolean, Error>
    readonly bun?: string
    readonly sandbox?: ProgramSandbox
  }) =>
  (work: KitWorkUnit) =>
    Effect.gen(function* () {
      const { sandbox } = input

      if (sandbox !== undefined && sandbox.backend === undefined)
        return {
          ...failed('A shared Runner runs programs only in `vm`, `srt` or `docker`.'),
          hostCause: 'sandbox' as const
        }

      if (sandbox?.backend === 'srt' && work.network === 'open')
        return failed('The Loop opens the network, which `srt` cannot do; it needs `docker`.')

      if (sandbox?.backend === 'vm' && work.network === 'open')
        return failed('The Loop opens the network, which `vm` cannot do; it needs a Runner that uses `docker`.')

      const kitman = kitmanHostsWithPorts({ apiUrl: input.apiUrl, storageOrigin: work.storageOrigin })
      const unreachable = sandbox?.backend === 'vm' ? kitman.find(host => !isPrivateNetworkHost(host)) : undefined

      // Another Runner may have an address of Kitman's that its programs reach.
      if (unreachable !== undefined)
        return yield* new ProgramSandboxFailed({
          message: `programs in \`vm\` reach Kitman only by a name with a dot or an IP address, not by ${unreachable}`,
          hostCause: 'sandbox'
        })

      const file = yield* input.bundles.file(work.loopDigest)
      const { program, blockedHosts: _blocked, ...unit } = work
      const blockedHosts = blockedHostNames(work)
      const stdin = encodeUnknownJsonStringSync(unit)

      const hosts = programNetworkHosts({
        apiUrl: input.apiUrl,
        storageOrigin: work.storageOrigin,
        network: work.network,
        blocked: blockedHosts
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

      const { ended, output, ranOutWithMib }: ProgramRan =
        sandbox === undefined
          ? yield* Effect.gen(function* () {
              const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

              const handle = yield* spawner.spawn(
                ChildProcess.make(input.bun ?? process.execPath, [file], {
                  stdin: Stream.make(new TextEncoder().encode(stdin)),
                  stdout: 'pipe',
                  stderr: 'pipe',
                  extendEnv: false,
                  env: { ...Object.fromEntries(inherited), ...programEnv },
                  forceKillAfter: '5 seconds'
                })
              )

              // A program logs its errors to stdout; the Runner's own output still shows all of both.
              const output = Stream.runFold(
                Stream.merge(
                  Stream.decodeText(Stream.tap(handle.stdout, forwardTo(process.stdout))),
                  Stream.decodeText(Stream.tap(handle.stderr, forwardTo(process.stderr)))
                ),
                (): KeptOutput => ({ text: '', cut: false }),
                keepEnd
              )

              // A program killed by a signal has no exit code, and what it wrote before still says why.
              const exited = handle.exitCode.pipe(
                Effect.map(code => ({ code: Number(code) })),
                Effect.catch(error =>
                  Effect.succeed({ stopped: error.cause instanceof Error ? error.cause.message : error.message })
                )
              )

              const [written, ended] = yield* Effect.all([output, exited], { concurrency: 2 })

              return { ended, output: written }
            })
          : sandbox.backend === 'vm'
            ? yield* ranInEnvironment({
                environments: sandbox.environments,
                memoryMib: sandbox.memoryMib,
                work,
                file,
                network: {
                  allowed: (hosts ?? []).filter(isNetworkHost),
                  // Kitman itself may be on a private network, as `srt` and `docker` let it be.
                  privateHosts: kitman,
                  blocked: work.blockedHosts ?? []
                },
                env: programEnv,
                stdin
              })
            : yield* Effect.gen(function* () {
                const tmp = yield* tempDirectoryScoped(yield* FileSystem.FileSystem, { prefix: 'kitman-program-' })

                const policy: AgentSandboxPolicy = {
                  ...runnerStateSandboxPolicy(sandbox.runner, [file]),
                  writablePaths: [tmp],
                  ...(hosts === undefined
                    ? {
                        network: 'open',
                        runnerHosts: openNetworkRunnerHosts({ apiUrl: input.apiUrl, storageOrigin: work.storageOrigin })
                      }
                    : { network: { hosts } }),
                  blockedHosts,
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

                const sandboxed =
                  sandbox.backend === 'srt'
                    ? runSandboxCommand({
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
                    : runSandboxCommand({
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

                const ran = yield* sandboxed.pipe(Effect.mapError(sandboxFailed))

                if (ran.exitCode !== 0) yield* Effect.logWarning('runner_program_output', ran.output)

                const kept = ran.output.slice(-programCrashOutputChars)

                return {
                  ended: { code: ran.exitCode },
                  // runProcess keeps the end of the output alone, so output that fills it may have been cut.
                  output: {
                    text: kept,
                    cut: kept.length < ran.output.length || ran.output.length >= shellOutputTailChars
                  }
                }
              })

      // Without an answer it counts as unsettled: giving back a settled or lost lease changes nothing.
      const settled = yield* input
        .isSettled(work)
        .pipe(
          Effect.catch(error =>
            Effect.as(
              Effect.logWarning('runner_program_settlement_unread', { workUnitId: work.id }, error.message),
              false
            )
          )
        )

      if (settled) return { status: 'settled' as const }
      yield* Effect.logWarning('runner_program_exited_unsettled', { workUnitId: work.id, ...ended })

      const reason =
        ranOutWithMib !== undefined
          ? `it ran out of memory with ${inGib(ranOutWithMib)}`
          : 'code' in ended
            ? `it exited with code ${ended.code}${ended.code === 0 ? ' without settling its Work Unit' : ''}`
            : `it stopped before it exited: ${ended.stopped}`.slice(0, 500)

      const ranOut =
        ranOutWithMib === undefined
          ? undefined
          : { outOfMemory: { work: { kind: 'program' as const }, memoryMib: ranOutWithMib } }

      return { status: 'deferred' as const, crashed: { ...crash(reason, output), ...ranOut } }
    }).pipe(
      Effect.scoped,
      Effect.catch(error => {
        const hostCause = hostCauseOfError(error)

        return Effect.as(Effect.logWarning('runner_program_not_started', error.message), {
          status: 'deferred' as const,
          crashed: {
            reason: `it did not start: ${error.message}`.slice(0, 500),
            ...(hostCause === undefined ? undefined : { hostCause })
          }
        })
      })
    )
