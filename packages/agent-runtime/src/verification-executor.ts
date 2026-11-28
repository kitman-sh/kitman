import {
  checkTests,
  failedTestOfLine,
  failedTestsOf,
  outputTailWithParallelFailures,
  parallelCommandOutput,
  parallelFailureOfLine,
  printedNotReported,
  testDigest,
  testOutcomes,
  isTestReportName,
  verificationNetworkAllowlist,
  redactCredentials,
  redactedOutputTail,
  type AgentSandboxPolicy,
  type CheckEvidence,
  type CheckTests,
  MeasureSample,
  type ParallelFailure,
  type ParallelFailureOutput,
  type MeasureSpec,
  type VerificationWorkUnit,
  type WorkUnitOutcome
} from '@kitman/core'
import { checkServices, checkServicesFile, installCommand, serviceChecks } from '@kitman/core/check-scripts'
import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Stream from 'effect/Stream'
import * as HttpClient from 'effect/http/HttpClient'
import type { RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import { repositoryClone, runCheckouts, type GitCredentials } from './agent-step-executor'
import { deployTag } from './deploy-script'
import {
  checkDockerAlias,
  checkDockerClientConfig,
  checkDockerPort,
  type CheckDocker,
  type StartCheckDocker
} from './check-docker'
import {
  checkPostgresAlias,
  checkPostgresSandboxPort,
  checkPostgresSocketUrl,
  checkPostgresUrl,
  postgresSocketForwarder,
  srtPostgresTunnel,
  type CheckPostgres,
  type StartCheckPostgres
} from './check-postgres'
import { startHalfCloseDecoder } from './half-close-relay'
import { helperScriptPath } from './helper-scripts'
import { loopbackSocketForwarder, srtLoopbackTunnel } from './loopback-tunnel'
import { runCommand, runShell, withoutPreloads, type OutputSink, type ProcessResult } from './command'
import type { DockerSandbox } from './docker-sandbox'
import { runnerStateSandboxPolicy, type RunnerStatePaths } from './herdr-executor'
import { runSandboxCommand, type SandboxCommand } from './sandbox-command'
import { decodeJsonStringOption, encodeUnknownJsonStringSync } from '@kitman/core/json'
import { isJsonObject, type JsonValue } from '@kitman/core/runtime-type'
import { inheritedEnvironment, srtCacheEnvironment, srtInheritedEnv, type SrtCommand } from './srt-sandbox'
import { programLease, rpcRunFiles, uploadRunFile } from '@kitman-sh/sdk/program'
import { tempDirectoryScoped } from './temp-directory'

/** Evidence Kitman already holds for a tree; that check is not run again. */
export type KnownEvidence = {
  readonly tree: string
  readonly name: string
  readonly command: string
  /** A failure no fresh service has judged, so a check that uses one runs again at the head. */
  readonly unjudgedFailure?: boolean
}

/** A Runner's SandboxBackend for checks, chosen as for its agent Steps; `undefined` when it offers neither. */
export type VerificationSandbox = {
  readonly apiUrl: string
  readonly runner: RunnerStatePaths
  /** Hosts beyond Kitman, the registries and the git host that the Runner's owner lets checks reach. */
  readonly hosts?: readonly string[]
} & (
  | {
      readonly backend: 'srt'
      readonly srtCommand?: SrtCommand
      /** The Runner's platform: srt on macOS shares the host's loopback, where on Linux it has its own. */
      readonly platform?: NodeJS.Platform
    }
  | { readonly backend: 'docker'; readonly docker: DockerSandbox; readonly runnerId: string }
  | { readonly backend: undefined }
)

const checkTimeout = '30 minutes'

/** The capability procedures a check's files are kept through, under its verification's lease. */
export type CheckRunFiles = Pick<RunnerRpcClient, 'createRunFile' | 'runFileParts' | 'completeRunFile'>

/** How many files a verification's checks leave in `KITMAN_RUN_FILES_DIR` are kept, their logs aside. */
const checkFilesPerVerification = 50

/** A checkout's Postgres; on macOS srt its checks reach it through the Runner's socket in `socketDir`. */
type CheckDatabase = CheckPostgres & { readonly socketDir?: string }

/**
 * A pipeline check's own Docker daemon, `clientDir`, where its Docker CLI config and gitlab-ci-local home are, and
 * `route`, how the check reaches the daemon: as on the host or in Docker, through the Runner's socket in `dir` on macOS
 * srt, or through the Runner's half-close relay on `port`, which the check reaches with `encoder`, on Linux srt.
 */
type CheckDaemon = CheckDocker & {
  readonly clientDir: string
  readonly route:
    | { readonly kind: 'direct' }
    | { readonly kind: 'socket'; readonly dir: string }
    | { readonly kind: 'relay'; readonly port: number; readonly encoder: readonly string[] }
}

/**
 * One check script's run: `filesDir` is its `KITMAN_RUN_FILES_DIR`, `postgres` what its `POSTGRES_URL` reaches, and
 * `docker` what a pipeline check's `DOCKER_HOST` does.
 */
type CheckCall = {
  readonly command: string
  readonly cwd: string
  readonly filesDir: string
  readonly onOutput?: OutputSink
  readonly postgres?: CheckDatabase
  readonly docker?: CheckDaemon
}

/**
 * The half-close encoder on `listenPort`, through `$HTTP_PROXY` to the Runner's decoder on `relayPort`. `encoder` is
 * the Runner's own Bun and the relay script, which `BUN_BE_BUN` makes a compiled Runner run.
 */
export const halfCloseListener = (encoder: readonly string[], listenPort: number, relayPort: number) =>
  `BUN_BE_BUN=1 ${encoder.map(quoted).join(' ')} ${listenPort} "$HTTP_PROXY" ${relayPort}`

/** The tunnel to a pipeline check's daemon in srt, through the half-close relay, once its API answers `_ping`. */
const srtDockerTunnel = (relayPort: number, encoder: readonly string[]) =>
  srtLoopbackTunnel({
    service: 'Docker daemon',
    hostPort: relayPort,
    listenPort: checkDockerPort,
    listener: halfCloseListener(encoder, checkDockerPort, relayPort),
    probe: String.raw`printf 'GET /_ping HTTP/1.0\r\n\r\n'`,
    read: 'tail -c 2',
    answers: 'OK'
  })

/**
 * The environment a pipeline check's Docker CLI and gitlab-ci-local read: the check's daemon, and a config and home of
 * its own, so neither the Runner user's registry logins nor its `~/.gitlab-ci-local/variables.yml` reach the daemon.
 */
const pipelineEnvironment = (docker: CheckDaemon, dockerHost: string) => ({
  DOCKER_HOST: dockerHost,
  DOCKER_CONFIG: `${docker.clientDir}/docker`,
  GCL_HOME: `${docker.clientDir}/gitlab-ci-local-home`
})

/** How a check in its SandboxBackend reaches a pipeline check's daemon, and what its policy allows for that alone. */
const dockerRoute = (backend: 'srt' | 'docker', docker: CheckDaemon | undefined) => {
  if (docker === undefined) return { env: {}, hosts: [], unixSockets: [], services: [], tunnel: undefined }

  if (backend === 'docker')
    return {
      env: {
        ...pipelineEnvironment(docker, `tcp://${checkDockerAlias}:${checkDockerPort}`),
        // The check's container sends HTTP through its egress proxy, which would refuse the daemon.
        NO_PROXY: `localhost,127.0.0.1,${checkDockerAlias}`,
        no_proxy: `localhost,127.0.0.1,${checkDockerAlias}`
      },
      hosts: [],
      unixSockets: [],
      services: [{ container: docker.container, alias: checkDockerAlias }],
      tunnel: undefined
    }

  switch (docker.route.kind) {
    case 'socket':
      return {
        env: pipelineEnvironment(docker, `unix://${docker.route.dir}/docker.sock`),
        hosts: [],
        unixSockets: [docker.route.dir],
        services: [],
        tunnel: undefined
      }
    case 'relay':
      return {
        env: pipelineEnvironment(docker, `tcp://127.0.0.1:${checkDockerPort}`),
        hosts: [`127.0.0.1:${docker.route.port}`],
        unixSockets: [],
        services: [],
        tunnel: srtDockerTunnel(docker.route.port, docker.route.encoder)
      }
    case 'direct':
      throw new Error('A pipeline check in srt reaches its daemon through a socket or the relay, never directly.')
  }
}

/** What a check on the Runner's host keeps of its environment; a pipeline check's daemon is its only Docker. */
const hostCheckEnvironment = (docker: CheckDaemon | undefined) => {
  // A Runner's own POSTGRES_URL may be a database the suite drops tables in; a check reaches only its own.
  const { POSTGRES_URL: _runnerDatabase, ...runner } = withoutPreloads()

  if (docker === undefined) return runner

  // gitlab-ci-local mounts SSH_AUTH_SOCK into a job and reads GCL_ variables, so a pipeline check gets neither.
  return {
    ...Object.fromEntries(
      Object.entries(runner).filter(
        ([name]) => !name.startsWith('DOCKER_') && !name.startsWith('GCL_') && name !== 'SSH_AUTH_SOCK'
      )
    ),
    ...pipelineEnvironment(docker, `tcp://127.0.0.1:${docker.hostPort}`)
  }
}

/** How a check in its SandboxBackend reaches its checkout's Postgres, and what its policy allows for that alone. */
const postgresRoute = (backend: 'srt' | 'docker', postgres: CheckDatabase | undefined) => {
  if (postgres === undefined) return { url: undefined, hosts: [], unixSockets: [], services: [], tunnel: undefined }

  if (backend === 'docker')
    return {
      url: checkPostgresUrl(postgres, checkPostgresAlias, checkPostgresSandboxPort),
      hosts: [],
      unixSockets: [],
      services: [{ container: postgres.container, alias: checkPostgresAlias }],
      tunnel: undefined
    }

  if (postgres.socketDir !== undefined)
    return {
      url: checkPostgresSocketUrl(postgres, postgres.socketDir),
      hosts: [],
      unixSockets: [postgres.socketDir],
      services: [],
      tunnel: undefined
    }

  return {
    url: checkPostgresUrl(postgres, '127.0.0.1', checkPostgresSandboxPort),
    hosts: [`127.0.0.1:${postgres.hostPort}`],
    unixSockets: [],
    services: [],
    tunnel: srtPostgresTunnel(postgres.hostPort)
  }
}

/** A check's policy: its Run's agent read rules, its checkout writable, and Kitman, registries and the git host. */
const checkSandboxPolicy = (
  work: VerificationWorkUnit,
  sandbox: VerificationSandbox,
  checkout: string,
  cache: string,
  filesDir: string,
  postgresHosts: readonly string[],
  docker?: CheckDaemon
): AgentSandboxPolicy => ({
  ...runnerStateSandboxPolicy(sandbox.runner, [
    repositoryClone(sandbox.runner.workRoot, work.repoBinding.id),
    checkout,
    ...(docker === undefined ? [] : [docker.clientDir]),
    ...(docker?.route.kind === 'relay' ? docker.route.encoder : [])
  ]),
  writablePaths: [checkout, cache, filesDir, ...(docker === undefined ? [] : [docker.clientDir])],
  network: verificationNetworkAllowlist({
    apiUrl: sandbox.apiUrl,
    storageOrigin: work.storageOrigin,
    repoBindingHost: work.repoBinding.host,
    hosts: [...(sandbox.hosts ?? []), ...(work.hosts ?? []), ...postgresHosts]
  }),
  environment: srtCacheEnvironment(cache)
})

/**
 * A check answers for the repository, not for the Runner user's dotfiles: an operator's `url.<ssh>.insteadOf https://…`
 * would send a check's public fetch over SSH, which a Runner has no agent for. Git never prompts: it has no terminal.
 */
const checkGitEnvironment = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }

const checkRunner =
  (
    work: VerificationWorkUnit,
    sandbox: VerificationSandbox | undefined,
    cache: string,
    inherited: Readonly<Record<string, string>>
  ) =>
  (checkout: string) =>
  ({ command, cwd, filesDir, onOutput, postgres, docker }: CheckCall) => {
    const env = { ...checkGitEnvironment, KITMAN_RUN_FILES_DIR: filesDir }
    const output = onOutput === undefined ? undefined : { onOutput }

    if (sandbox === undefined || sandbox.backend === undefined) {
      return runShell(command, {
        cwd,
        extendEnv: false,
        env: {
          ...hostCheckEnvironment(docker),
          ...env,
          ...(postgres === undefined
            ? undefined
            : { POSTGRES_URL: checkPostgresUrl(postgres, '127.0.0.1', postgres.hostPort) })
        },
        timeout: checkTimeout,
        ...output
      })
    }

    const route = postgresRoute(sandbox.backend, postgres)
    const daemon = dockerRoute(sandbox.backend, docker)

    const policy = checkSandboxPolicy(
      work,
      sandbox,
      checkout,
      cache,
      filesDir,
      [...route.hosts, ...daemon.hosts],
      docker
    )

    const [tunnel, ...innerTunnels] = [route.tunnel, daemon.tunnel].filter(script => script !== undefined)

    // Each tunnel runs the next, the check inside the last.
    const tunnelled = innerTunnels.reduceRight(
      (inner, script) => `sh -c ${quoted(script)} sh ${quoted(inner)}`,
      command
    )

    const sandboxCommand: SandboxCommand = {
      argv: tunnel === undefined ? ['sh', '-c', command] : ['sh', '-c', tunnel, 'sh', tunnelled],
      cwd,
      env: {
        ...env,
        KITMAN_CHECK_SANDBOX: sandbox.backend,
        ...(route.url === undefined ? undefined : { POSTGRES_URL: route.url }),
        ...daemon.env
      },
      timeout: checkTimeout,
      ...output
    }

    return sandbox.backend === 'srt'
      ? runSandboxCommand({
          backend: 'srt',
          policy,
          command: { ...sandboxCommand, env: { ...inherited, ...sandboxCommand.env }, extendEnv: false },
          unixSockets: [...route.unixSockets, ...daemon.unixSockets],
          ...(sandbox.srtCommand === undefined ? undefined : { srtCommand: sandbox.srtCommand })
        })
      : runSandboxCommand({
          backend: 'docker',
          docker: sandbox.docker,
          runnerId: sandbox.runnerId,
          id: work.id,
          // The checkout is a worktree of the clone, so git needs the clone's objects and refs.
          readOnlyPaths: [repositoryClone(sandbox.runner.workRoot, work.repoBinding.id)],
          policy,
          command: sandboxCommand,
          services: [...route.services, ...daemon.services]
        })
  }

/** The regular files directly in `dir`, in name order; links and subdirectories are left out. */
const regularFiles = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const real = yield* fs.realPath(dir)

    return yield* Effect.filter((yield* fs.readDirectory(dir)).sort(), name =>
      Effect.gen(function* () {
        const entry = path.join(real, name)

        return (yield* fs.realPath(entry)) === entry && (yield* fs.stat(entry)).type === 'File'
      }).pipe(Effect.orElseSucceed(() => false))
    )
  })

const redactedCopy = (from: string, to: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    yield* fs.stream(from).pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.map(line => `${redactCredentials(line)}\n`),
      Stream.encodeText,
      Stream.run(fs.sink(to))
    )
  })

/**
 * Keeps, as Run Files under the verification's lease, each check's redacted output as `<check>.log` and what it left
 * in its `KITMAN_RUN_FILES_DIR`, the baseline's names prefixed so they don't take the head's. A file Kitman does not
 * keep leaves the check's result as it is.
 */
const checkFileKeeper = (work: VerificationWorkUnit, runFiles: CheckRunFiles, storage: HttpClient.HttpClient) => {
  const files = rpcRunFiles(runFiles, programLease(work))
  let left = checkFilesPerVerification

  const keep = (name: string, path: string) =>
    uploadRunFile(files, { step: work.stepKey, name, path }).pipe(
      Effect.provideService(HttpClient.HttpClient, storage),
      Effect.map(file => (file.status === 'available' ? [file.id] : [])),
      Effect.catch(error => Effect.as(Effect.logWarning('check_run_file_not_kept', `${name}: ${error.message}`), []))
    )

  return (input: {
    readonly check: string
    readonly prefix: string
    readonly output: string
    readonly filesDir: string
  }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const log = `${input.output}.log`
      const taken = (yield* regularFiles(input.filesDir)).slice(0, left)

      left -= taken.length
      yield* redactedCopy(input.output, log)

      const kept = yield* Effect.forEach(
        [[`${input.check}.log`, log] as const, ...taken.map(name => [name, path.join(input.filesDir, name)] as const)],
        ([name, from]) => keep(`${input.prefix}${name}`, from)
      )

      return kept.flat()
    }).pipe(
      Effect.catch(error =>
        Effect.as(Effect.logWarning('check_run_files_not_kept', `${input.check}: ${error.message}`), [])
      )
    )
}

type CheckFileKeeper = ReturnType<typeof checkFileKeeper>

/**
 * A check's tests, by the JUnit reports it left in `filesDir` and the failed ones it `printed`, and each reported test's
 * status by its full id; an unreadable report counts as none.
 */
const checkedTests = (filesDir: string, printed: readonly string[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const names = (yield* regularFiles(filesDir)).filter(isTestReportName)

    const reports = yield* Effect.forEach(names, name =>
      fs.readFileString(path.join(filesDir, name)).pipe(
        Effect.map(text => [text]),
        Effect.orElseSucceed(() => [])
      )
    )

    return { tests: checkTests(reports.flat(), printed), statuses: testOutcomes(reports.flat()) }
  }).pipe(Effect.orElseSucceed(() => ({ tests: checkTests([], printed), statuses: testOutcomes([]) })))

/** Fails the verification: the checks cannot run as the repository declares them. */
class ServicesUnavailable extends Data.TaggedError('ServicesUnavailable')<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}

/**
 * The Postgres a checkout's checks share when its `checkServicesFile` asks for one, started by the Runner outside the
 * sandbox; a fresh one per checkout, so the head's schema never meets the baseline's.
 */
const checkoutPostgres = (worktree: string, services: CheckServices) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(worktree, checkServicesFile)
    const declared = checkServices((yield* fs.exists(file)) ? yield* fs.readFileString(file) : undefined)

    if (declared === undefined)
      return yield* new ServicesUnavailable({
        reason: `${checkServicesFile} must be {"services": [...]}, naming only "postgres".`
      })

    if (!declared.includes('postgres')) return undefined

    if (services.postgres === undefined)
      return yield* new ServicesUnavailable({
        reason: `${checkServicesFile} asks for a Postgres, and this Runner cannot start one.`
      })

    return yield* services
      .postgres(services.id)
      .pipe(Effect.mapError(error => new ServicesUnavailable({ reason: error.message })))
  })

type CheckServices = {
  readonly id: string
  readonly backend: VerificationSandbox['backend'] | undefined
  readonly platform: NodeJS.Platform
  readonly postgres: StartCheckPostgres | undefined
  readonly docker: StartCheckDocker | undefined
  /** Where a pipeline check's daemon lets its containers connect: the check's own allowlist. */
  readonly network: 'open' | { readonly hosts: readonly string[] }
}

const decodeListeningPort = Schema.decodeUnknownEffect(Schema.Struct({ port: Schema.Finite }))

/**
 * A pipeline check's own Docker daemon, started by the Runner outside the sandbox and removed once the check has run.
 * Its Docker CLI config sends the containers it creates through the daemon's egress proxy.
 */
export const pipelineDaemon = (services: CheckServices, check: string) =>
  Effect.gen(function* () {
    if (services.docker === undefined)
      return yield* new ServicesUnavailable({
        reason: `The pipeline check ${check} runs with a Docker daemon of its own, and this Runner cannot start one: set its checkDockerImage setting to a docker:*-dind-rootless image and its checkRegistryImage setting to a registry:3 image, each pinned by digest, then restart it.`
      })

    const fs = yield* FileSystem.FileSystem

    const started = yield* services
      .docker({ id: services.id, network: services.network })
      .pipe(Effect.mapError(error => new ServicesUnavailable({ reason: error.message })))

    const clientDir = yield* tempDirectoryScoped(fs, { prefix: 'kitman-check-docker-' })

    yield* fs.makeDirectory(`${clientDir}/docker`)
    yield* fs.makeDirectory(`${clientDir}/gitlab-ci-local-home`)
    yield* fs.writeFileString(
      `${clientDir}/docker/config.json`,
      encodeUnknownJsonStringSync(checkDockerClientConfig(started.proxy))
    )

    if (services.backend !== 'srt') return { ...started, clientDir, route: { kind: 'direct' } } as const

    if (services.platform !== 'darwin') {
      const relay = yield* Effect.acquireRelease(
        Effect.promise(() => startHalfCloseDecoder({ port: 0, targetPort: started.hostPort })),
        server => Effect.sync(() => server.close())
      )

      const { port } = yield* decodeListeningPort(relay.address()).pipe(
        Effect.mapError(
          () =>
            new ServicesUnavailable({
              reason: `The pipeline check ${check} cannot reach its Docker daemon: its relay has no port`
            })
        )
      )

      const encoder = [process.execPath, yield* helperScriptPath('half-close-relay.ts')]

      return { ...started, clientDir, route: { kind: 'relay', port, encoder } } as const
    }

    return {
      ...started,
      clientDir,
      route: {
        kind: 'socket',
        dir: yield* loopbackSocketForwarder(started.hostPort, 'docker.sock').pipe(
          Effect.mapError(
            error =>
              new ServicesUnavailable({
                reason: `The pipeline check ${check} cannot reach its Docker daemon: ${error.reason}`
              })
          )
        )
      }
    } as const
  })

/**
 * Makes sure the checks can reach `postgres` before any runs, so a route that does not work fails the verification
 * once, saying why, rather than failing each check as though the change broke it.
 */
const reachCheckPostgres = <E, R>(
  postgres: CheckPostgres,
  services: CheckServices,
  worktree: string,
  run: (call: CheckCall) => Effect.Effect<ProcessResult, E, R>
) =>
  Effect.gen(function* () {
    if (services.backend !== 'srt') return postgres

    if (services.platform === 'darwin')
      return {
        ...postgres,
        socketDir: yield* postgresSocketForwarder(postgres.hostPort).pipe(
          Effect.mapError(error => new ServicesUnavailable({ reason: error.message }))
        )
      }
    const fs = yield* FileSystem.FileSystem
    const filesDir = yield* tempDirectoryScoped(fs, { prefix: 'kitman-check-files-' })
    const reached = yield* run({ command: ':', cwd: worktree, filesDir, postgres })

    if (reached.exitCode !== 0)
      return yield* new ServicesUnavailable({
        reason: `The checks could not reach the Postgres ${checkServicesFile} asks for:\n${redactedOutputTail(reached.output, 2_000)}`
      })

    return postgres
  })

/** Fails the verification, not a check: a check failing the same way at the baseline would read as pre-existing. */
class InstallFailed extends Data.TaggedError('InstallFailed')<{ readonly command: string; readonly output: string }> {
  override get message() {
    return `\`${this.command}\` failed, so nothing could run in the checkout: ${this.output}`
  }
}

const closing = /(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*[}\]]/y

const closesNext = (text: string, at: number) => {
  closing.lastIndex = at

  return closing.test(text)
}

/** JSON from Bun's lockfile syntax, JSONC: drops comments and trailing commas outside strings. */
const jsonFromJsonc = (text: string) => {
  let json = ''

  for (let at = 0; at < text.length; at++) {
    const char = text[at]

    if (char === '"') {
      const from = at

      for (at++; at < text.length && text[at] !== '"'; at++) if (text[at] === '\\') at++
      json += text.slice(from, at + 1)
    } else if (char === '/' && text[at + 1] === '/') {
      while (at < text.length && text[at] !== '\n') at++
    } else if (char === '/' && text[at + 1] === '*') {
      at = text.indexOf('*/', at + 2)

      if (at === -1) return json
      at++
    } else if (char !== ',' || !closesNext(text, at + 1)) json += char
  }

  return json
}

const declaredNames = (manifest: JsonValue | undefined, fields: readonly string[]) => {
  if (!isJsonObject(manifest)) return []
  const optional = isJsonObject(manifest.optionalDependencies) ? Object.keys(manifest.optionalDependencies) : []

  return fields.flatMap(field => {
    const declared = manifest[field]

    return isJsonObject(declared) ? Object.keys(declared).filter(name => !optional.includes(name)) : []
  })
}

/**
 * What does not resolve, from each workspace `bun.lock` names through every installed package's own dependencies, as
 * `<workspace dir or package> cannot resolve <name>`. Each package resolves from its real path, as Node does, so a link
 * missing inside Bun's isolated store (`node_modules/.bun`) is found too.
 */
const unresolvedDependencies = (worktree: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const lockfile = path.join(worktree, 'bun.lock')

    if (!(yield* fs.exists(lockfile))) return []
    const parsed = Option.getOrUndefined(decodeJsonStringOption(jsonFromJsonc(yield* fs.readFileString(lockfile))))

    if (!isJsonObject(parsed))
      return yield* new InstallFailed({ command: 'reading bun.lock', output: 'bun.lock is not valid JSONC' })

    const workspaces = isJsonObject(parsed.workspaces) ? parsed.workspaces : {}
    const store = path.join(worktree, 'node_modules', '.bun')
    const within = (root: string, dir: string) => !path.relative(root, dir).startsWith('..')

    // A clean install links a stored package's dependencies beside it, so Bun's hoisted fallback above doesn't count.
    const linkedWithin = (dir: string) =>
      within(store, dir) ? path.join(store, path.relative(store, dir).split(path.sep)[0] ?? '') : worktree

    const located = (dir: string, name: string, root: string): Effect.Effect<string | undefined> =>
      Effect.gen(function* () {
        const candidate = path.join(dir, 'node_modules', name)

        if (yield* fs.exists(path.join(candidate, 'package.json'))) return yield* fs.realPath(candidate)
        const parent = path.dirname(dir)

        return dir === root || parent === dir || !within(root, parent) ? undefined : yield* located(parent, name, root)
      }).pipe(Effect.orElseSucceed(() => undefined))

    const manifestAt = (dir: string) =>
      fs.readFileString(path.join(dir, 'package.json')).pipe(
        Effect.map(text => Option.getOrUndefined(decodeJsonStringOption(text))),
        Effect.orElseSucceed(() => undefined)
      )

    const unresolved: string[] = []
    const visited = new Set<string>()
    let due: { readonly from: string; readonly label: string; readonly names: readonly string[] }[] = []

    for (const [dir, workspace] of Object.entries(workspaces))
      due.push({
        from: path.join(worktree, dir),
        label: dir === '' ? '.' : dir,
        names: declaredNames(workspace, ['dependencies', 'devDependencies'])
      })

    while (due.length > 0) {
      const next: typeof due = []

      yield* Effect.forEach(
        due,
        ({ from, label, names }) =>
          Effect.forEach(
            names,
            name =>
              Effect.gen(function* () {
                const found = yield* located(from, name, linkedWithin(from))

                if (found === undefined) return unresolved.push(`${label} cannot resolve ${name}`)

                if (visited.has(found)) return

                visited.add(found)
                next.push({
                  from: found,
                  label: name,
                  names: declaredNames(yield* manifestAt(found), ['dependencies'])
                })
              }),
            { discard: true }
          ),
        { concurrency: 16, discard: true }
      )
      due = next
    }

    return unresolved.toSorted()
  })

/**
 * What the root lockfile names: a checkout starts with none of it. A Bun install that left a workspace's dependency
 * unlinked, though its store holds it, is forced once, so the checks see what a clean install gives.
 */
const installIn = <E, R>(worktree: string, run: (call: CheckCall) => Effect.Effect<ProcessResult, E, R>) =>
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem
    const install = installCommand(yield* files.readDirectory(worktree))

    if (install === undefined) return
    const filesDir = yield* tempDirectoryScoped(files, { prefix: 'kitman-check-files-' })

    const installWith = (command: string) =>
      Effect.gen(function* () {
        const installed = yield* run({ command, cwd: worktree, filesDir })

        if (installed.exitCode !== 0)
          return yield* new InstallFailed({ command, output: redactedOutputTail(installed.output, 2_000) })

        return yield* unresolvedDependencies(worktree)
      })

    if ((yield* installWith(install)).length === 0 || !install.startsWith('bun install')) return
    const forced = `${install} --force`
    const unresolved = yield* installWith(forced)

    if (unresolved.length > 0) return yield* new InstallFailed({ command: forced, output: unresolved.join('; ') })
  })

/** At most this many failing lines of a check's output are read for the tests they name. */
const failingLinesRead = 1_000

/** The failed tests the whole output at `output` names. */
const printedFailures = (output: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return yield* fs.stream(output).pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.map(failedTestOfLine),
      Stream.filter(name => name !== undefined),
      Stream.take(failingLinesRead),
      Stream.runCollect
    )
  }).pipe(Effect.orElseSucceed(() => []))

const maxParallelFailures = 10

/** Far more lines than the tail keeps, so a secret printed over several lines is redacted whole. */
const parallelLinesKept = 200

/** The parallel commands a failed check's whole `output` says failed, with the last lines each printed. */
const parallelFailures = (output: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const lines = () => fs.stream(output).pipe(Stream.decodeText, Stream.splitLines)

    const ended = yield* lines().pipe(
      Stream.map(parallelFailureOfLine),
      Stream.filter(failure => failure !== undefined),
      Stream.runFold(
        (): readonly ParallelFailure[] => [],
        (found, failure) =>
          found.length >= maxParallelFailures || found.some(known => known.command === failure.command)
            ? found
            : [...found, failure]
      )
    )

    if (ended.length === 0) return []

    return yield* lines().pipe(
      Stream.runFold(
        (): readonly ParallelFailureOutput[] => ended.map(failure => ({ ...failure, lines: [] })),
        (kept, line) =>
          kept.map(failure => {
            const text = parallelCommandOutput(line, failure.command)

            return text === undefined
              ? failure
              : { ...failure, lines: [...failure.lines, text].slice(-parallelLinesKept) }
          })
      )
    )
  }).pipe(Effect.orElseSucceed((): readonly ParallelFailureOutput[] => []))

type TestStatuses = ReturnType<typeof testOutcomes>

/** A check this Runner ran, with each test's outcome before any limit or redaction, so another run can be compared. */
type RanCheck = {
  readonly evidence: CheckEvidence & { readonly tests: CheckTests }
  readonly statuses: TestStatuses
  readonly printed: readonly string[]
  readonly onPostgres: boolean
}

/** The Postgres a checkout's checks share, started and reachable; `undefined` when it declares none. */
const startedCheckPostgres = <E, R>(
  worktree: string,
  services: CheckServices,
  run: (call: CheckCall) => Effect.Effect<ProcessResult, E, R>
) =>
  Effect.gen(function* () {
    const started = yield* checkoutPostgres(worktree, services)

    return started === undefined ? undefined : yield* reachCheckPostgres(started, services, worktree, run)
  })

/** The checks a checkout's `checkServicesFile` names as using its services, read before any check could change it. */
const checksOnServices = (worktree: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(worktree, checkServicesFile)

    return serviceChecks((yield* fs.exists(file)) ? yield* fs.readFileString(file) : undefined)
  }).pipe(Effect.orElseSucceed((): readonly string[] => []))

const runCheck = <E, R>(
  worktree: string,
  check: VerificationWorkUnit['checks'][number],
  run: (call: CheckCall) => Effect.Effect<ProcessResult, E, R>,
  keeper: { readonly keep: CheckFileKeeper; readonly prefix: string } | undefined,
  services: CheckServices,
  postgres: CheckDatabase | undefined
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const startedAt = yield* Clock.currentTimeMillis
    const filesDir = yield* tempDirectoryScoped(fs, { prefix: 'kitman-check-files-' })
    const output = path.join(yield* tempDirectoryScoped(fs, { prefix: 'kitman-check-output-' }), 'output')
    const sink = yield* fs.open(output, { flag: 'w' })
    const docker = check.pipeline === true ? yield* pipelineDaemon(services, check.name) : undefined

    const ran = yield* run({
      command: check.command,
      cwd: path.join(worktree, check.workingDirectory ?? '.'),
      filesDir,
      ...(postgres === undefined ? undefined : { postgres }),
      ...(docker === undefined ? undefined : { docker }),
      onOutput: chunk => sink.writeAll(chunk)
    })

    const durationMs = (yield* Clock.currentTimeMillis) - startedAt
    const printed = ran.exitCode === 0 ? [] : yield* printedFailures(output)
    const failedInParallel = ran.exitCode === 0 ? [] : yield* parallelFailures(output)
    const { tests: checked, statuses } = yield* checkedTests(filesDir, printed)
    const { failedTests, ...tests } = checked

    const fileIds =
      keeper === undefined
        ? undefined
        : yield* keeper.keep({ check: check.name, prefix: keeper.prefix, output, filesDir })

    return {
      evidence: {
        name: check.name,
        command: check.command,
        status: ran.exitCode === 0 ? 'passed' : 'failed',
        ...(ran.exitCode === undefined ? undefined : { exitCode: ran.exitCode }),
        durationMs,
        outputTail: outputTailWithParallelFailures(failedInParallel, ran.output),
        ...(fileIds === undefined ? undefined : { fileIds }),
        tests: { ...tests, ...(ran.exitCode === 0 || failedTests === undefined ? undefined : { failedTests }) }
      },
      statuses,
      printed,
      onPostgres: postgres !== undefined
    } satisfies RanCheck
  }).pipe(Effect.scoped)

const runChecks = <E, R>(
  worktree: string,
  checks: VerificationWorkUnit['checks'],
  tree: string,
  known: readonly KnownEvidence[],
  run: (call: CheckCall) => Effect.Effect<ProcessResult, E, R>,
  keeper: { readonly keep: CheckFileKeeper; readonly prefix: string } | undefined,
  services: CheckServices
) =>
  Effect.gen(function* () {
    const due = checks.filter(
      check => !known.some(entry => entry.tree === tree && entry.name === check.name && entry.command === check.command)
    )

    if (due.length === 0) return []
    yield* installIn(worktree, run)
    const postgres = yield* startedCheckPostgres(worktree, services, run)

    return yield* Effect.forEach(due, check => runCheck(worktree, check, run, keeper, services, postgres))
  })

const maxCheckFileIds = 51

const maxRanDigests = 100_000

/** A run's failed tests: by their reports' ids, and those only its output names. */
type Failures = { readonly reported: readonly string[]; readonly printed: readonly string[] }

const withStatus = (statuses: TestStatuses, status: 'passed' | 'failed' | 'skipped') =>
  [...statuses].flatMap(([id, is]) => (is === status ? [id] : []))

const failuresOf = (ran: RanCheck): Failures => {
  const reported = withStatus(ran.statuses, 'failed')

  return { reported, printed: printedNotReported(reported, ran.printed) }
}

const hasNone = (failures: Failures) => failures.reported.length === 0 && failures.printed.length === 0

const without = (failures: Failures, taken: Failures): Failures => {
  const reported = new Set(taken.reported)
  const printed = new Set(taken.printed)

  return {
    reported: failures.reported.filter(id => !reported.has(id)),
    printed: failures.printed.filter(name => !printed.has(name))
  }
}

/**
 * Those of `failures` that `ran` shows passed. A test's report must say so; a test only output named also passes in a
 * passing run that left no report. A test `ran` skipped, or did not run, did not pass.
 */
const passedIn = (ran: RanCheck, failures: Failures): Failures => {
  const passed = withStatus(ran.statuses, 'passed')
  const unmatched = new Set(printedNotReported(passed, failures.printed))
  const passedUnreported = ran.statuses.size === 0 && ran.evidence.status === 'passed'

  return {
    reported: failures.reported.filter(id => ran.statuses.get(id) === 'passed'),
    printed: failures.printed.filter(name => passedUnreported || !unmatched.has(name))
  }
}

/** Whether a check's head run's failed tests each passed at the baseline; when it names none, whether the baseline passed. */
const passedAtBaseline = (head: RanCheck, baseline: RanCheck) => {
  const failures = failuresOf(head)

  return hasNone(failures)
    ? baseline.evidence.status === 'passed'
    : hasNone(without(failures, passedIn(baseline, failures)))
}

/** The tests `again` failed that `first` did not, by report id or by a name of first's output. */
const failedOnlyIn = (again: RanCheck, first: Failures): Failures => {
  const failed = failuresOf(again)
  const printedFirst = (id: string) => printedNotReported([id], first.printed).length < first.printed.length

  return without(
    {
      reported: failed.reported.filter(id => !printedFirst(id)),
      printed: printedNotReported(first.reported, failed.printed)
    },
    first
  )
}

const named = (failures: Failures) => failedTestsOf(failures.reported, failures.printed)

const bothFileIds = (shown: CheckEvidence, other: CheckEvidence) => {
  const fileIds = [...(shown.fileIds ?? []), ...(other.fileIds ?? [])].slice(0, maxCheckFileIds)

  return fileIds.length === 0 ? undefined : { fileIds }
}

const judged = (evidence: RanCheck['evidence']): RanCheck['evidence'] => ({
  ...evidence,
  tests: { ...evidence.tests, environmentJudged: true }
})

/**
 * A check that failed at the head, judged by its run `again` on a fresh service, on the first run's failed tests: those
 * `again` shows passed were the environment's. Once all were, it passes, unless `again` failed tests the first run did
 * not show passing, which never ran before. A failure that named no test needs `again` to pass. The run shown, and its
 * log first, is `again` whenever any failed test cleared, else the first.
 */
export const afterFreshService = (first: RanCheck, again: RanCheck): RanCheck['evidence'] => {
  const failures = failuresOf(first)
  const cleared = passedIn(again, failures)
  const remaining = without(failures, cleared)
  const newlyFailed = failedOnlyIn(again, failures)
  const passedBefore = passedIn(first, newlyFailed)
  const charged = without(newlyFailed, passedBefore)
  const againPassed = again.evidence.status === 'passed'

  const recovered =
    hasNone(remaining) && hasNone(charged) && (againPassed || (!hasNone(failures) && !hasNone(newlyFailed)))

  if (!recovered && hasNone(cleared))
    return { ...judged(first.evidence), ...bothFileIds(first.evidence, again.evidence) }

  const ranFirst = new Set(first.evidence.tests.ranDigests)
  const skippedTests = again.evidence.tests.skippedTests.filter(id => !ranFirst.has(testDigest(id)))
  const { failedTests: _failedAgain, ...againTests } = again.evidence.tests

  const failedTests = recovered
    ? []
    : named({
        reported: [...remaining.reported, ...charged.reported],
        printed: [...remaining.printed, ...charged.printed]
      })

  const clearedNames = named(cleared)
  const retryFailedTests = named(passedBefore)
  const { exitCode: _exitCode, ...againEvidence } = again.evidence

  return {
    ...againEvidence,
    status: recovered ? 'passed' : 'failed',
    ...(again.evidence.exitCode === undefined || (recovered && !againPassed)
      ? undefined
      : { exitCode: again.evidence.exitCode }),
    durationMs: first.evidence.durationMs + again.evidence.durationMs,
    ...bothFileIds(again.evidence, first.evidence),
    tests: {
      ...againTests,
      skipped: againTests.skipped - (againTests.skippedTests.length - skippedTests.length),
      skippedTests,
      ranDigests: [...new Set([...againTests.ranDigests, ...first.evidence.tests.ranDigests])]
        .sort()
        .slice(0, maxRanDigests),
      ...(failedTests.length === 0 ? undefined : { failedTests }),
      environmentFailure: {
        ...(clearedNames.length === 0 ? undefined : { failedTests: clearedNames }),
        ...(first.evidence.exitCode === undefined ? undefined : { exitCode: first.evidence.exitCode }),
        outputTail: first.evidence.outputTail,
        ...(retryFailedTests.length === 0 ? undefined : { retryFailedTests })
      },
      environmentJudged: true
    }
  }
}

const timesMarker = '__kitman_times__'

const rssMarker = '__kitman_peak_rss_kb__'

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

/**
 * One sample: the command, then the shell's `times`, whose second line is its children's CPU time. Where the Runner
 * has a `time` program (GNU's or busybox's), the command runs under it and its peak resident memory follows.
 */
const sampleCommand = (command: string) =>
  [
    `rss=$(mktemp)`,
    // A shell keyword (bash's) is no path, so a shell without the program runs the command as it is.
    't=$(command -v time)',
    `if [ -x "$t" ]; then "$t" -f '%M' -o "$rss" sh -c ${quoted(command)}; else (\n${command}\n); fi`,
    'status=$?',
    `printf '\\n${timesMarker}\\n'`,
    'times',
    `if [ -s "$rss" ]; then printf '${rssMarker} '; tail -n 1 "$rss"; fi`,
    'rm -f "$rss"',
    'exit $status'
  ].join('\n')

const seconds = (text: string) =>
  [...text.matchAll(/(\d+)m([\d.]+)s/g)].reduce(
    (sum, [, minutes, rest]) => sum + Number(minutes) * 60 + Number(rest),
    0
  )

/**
 * A sample's numbers: its CPU time from `times`, its peak memory where a `time` program gave it, and those of a JSON
 * object its last output line prints.
 */
export const sampleMetrics = (output: string): typeof MeasureSample.Type => {
  const marker = output.lastIndexOf(timesMarker)
  const printed = (marker === -1 ? output : output.slice(0, marker)).trimEnd().split('\n').at(-1) ?? ''
  const after = marker === -1 ? undefined : output.slice(marker + timesMarker.length).trim()
  const children = after?.split('\n')[1]
  const peak = after?.match(new RegExp(`${rssMarker} (\\d+)`))?.[1]

  const decoded = Option.getOrUndefined(Schema.decodeOption(Schema.fromJsonString(MeasureSample))(printed.trim()))

  // The host measures these itself; a benchmark that prints them never replaces them.
  const { wall_ms: _wall, cpu_ms: _cpu, peak_rss_kb: _peak, ...printedMetrics } = decoded ?? {}

  return {
    ...printedMetrics,
    ...(children === undefined ? undefined : { cpu_ms: Math.round(seconds(children) * 1000) }),
    ...(peak === undefined ? undefined : { peak_rss_kb: Number(peak) })
  }
}

/**
 * Benchmarks the verification's revision against the measure's base: the install and the prepare command once in each
 * checkout, then warmup and samples alternating which side goes first, with the base measured against itself too when
 * calibrating. Every sample reports `wall_ms` and `cpu_ms`; a sample that exits non-zero fails the measurement.
 */
const measureRevisions = <E, R>(
  work: VerificationWorkUnit,
  measure: MeasureSpec,
  checkouts: ReturnType<typeof runCheckouts>,
  runIn: (checkout: string) => (call: CheckCall) => Effect.Effect<ProcessResult, E, R>
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const filesDir = yield* tempDirectoryScoped(fs, { prefix: 'kitman-measure-files-' })

    const head = yield* checkouts.checkout(
      { runId: work.runId, id: work.id, baseRevision: work.revision },
      work.repoBinding
    )

    const base = yield* checkouts.checkout(
      { runId: work.runId, id: `${work.id}-base`, baseRevision: measure.base },
      work.repoBinding
    )

    const call = (checkout: string, command: string) =>
      runIn(checkout)({ command, cwd: path.join(checkout, measure.plan.workingDirectory ?? '.'), filesDir })

    for (const checkout of [base, head]) {
      yield* installIn(checkout, runIn(checkout))

      if (measure.plan.prepare === undefined) continue
      const prepared = yield* call(checkout, measure.plan.prepare)

      if (prepared.exitCode !== 0)
        return { failed: `The prepare command failed: ${redactedOutputTail(prepared.output, 2_000)}` } as const
    }

    const taken = {
      base: Array.of<typeof MeasureSample.Type>(),
      head: Array.of<typeof MeasureSample.Type>(),
      baseAgain: Array.of<typeof MeasureSample.Type>()
    }

    const warmup = measure.plan.warmup ?? 0

    for (let round = 0; round < warmup + measure.samples; round++) {
      const sides = [
        ...(round % 2 === 0 ? (['base', 'head'] as const) : (['head', 'base'] as const)),
        ...(measure.calibrate ? (['baseAgain'] as const) : [])
      ]

      for (const side of sides) {
        const startedAt = yield* Clock.currentTimeMillis
        const ran = yield* call(side === 'head' ? head : base, sampleCommand(measure.plan.command))
        const wall = (yield* Clock.currentTimeMillis) - startedAt

        if (ran.exitCode !== 0)
          return {
            failed: `A ${side === 'head' ? 'head' : 'base'} sample failed: ${redactedOutputTail(ran.output, 2_000)}`
          } as const

        if (round >= warmup) taken[side].push({ ...sampleMetrics(ran.output), wall_ms: wall })
      }
    }

    return {
      measured: {
        head: { revision: work.revision, tree: yield* treeOf(head), checks: [] },
        measurement: {
          base: taken.base,
          head: taken.head,
          ...(measure.calibrate ? { baseAgain: taken.baseAgain } : undefined)
        }
      }
    } as const
  })

/**
 * Makes `worktree` a repository of its own, at its revision, with `origin/HEAD` on `targetBranch`: gitlab-ci-local
 * copies a checkout's `.git` into each job's container, where a worktree's link to the Runner's clone leads nowhere.
 * It copies the clone's objects rather than linking them, as the check may write to its checkout.
 */
const ownRepository = (worktree: string, clone: string, targetBranch: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    // Beside the worktree, as a rename cannot cross filesystems.
    const scratch = yield* tempDirectoryScoped(fs, {
      directory: path.dirname(worktree),
      prefix: 'kitman-check-git-'
    })

    const gitDir = path.join(scratch, 'git')
    const git = (...args: readonly string[]) => runCommand('git', ['--git-dir', gitDir, ...args])
    const revision = (yield* runCommand('git', ['-C', worktree, 'rev-parse', 'HEAD'])).trim()
    // The stored URL: `remote get-url` applies the host's `insteadOf` rewrites, which may hold a credential.
    const originUrl = (yield* runCommand('git', ['-C', clone, 'config', '--get', 'remote.origin.url'])).trim()

    yield* runCommand('git', ['clone', '--quiet', '--bare', '--no-hardlinks', clone, gitDir])
    yield* git('fetch', '--quiet', clone, '+refs/remotes/origin/*:refs/remotes/origin/*')
    yield* git('config', 'core.bare', 'false')
    yield* git('remote', 'set-url', 'origin', originUrl)
    yield* git('symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${targetBranch}`)
    yield* git('update-ref', '--no-deref', 'HEAD', revision)
    yield* fs.remove(path.join(worktree, '.git'))
    yield* fs.rename(gitDir, path.join(worktree, '.git'))
    yield* runCommand('git', ['-C', worktree, 'reset', '--quiet'])
  }).pipe(Effect.scoped)

/** The commit each revision names in a checkout of the verification's revision, or the first that names none. */
const resolveRevisions = (
  work: VerificationWorkUnit,
  revisions: readonly string[],
  checkouts: ReturnType<typeof runCheckouts>
) =>
  Effect.gen(function* () {
    const checkout = yield* checkouts.checkout(
      { runId: work.runId, id: work.id, baseRevision: work.revision },
      work.repoBinding
    )

    const commits: string[] = []

    for (const revision of revisions) {
      const commit = yield* Effect.exit(
        runCommand('git', [
          '-C',
          checkout,
          'rev-parse',
          '--verify',
          '--quiet',
          '--end-of-options',
          `${revision}^{commit}`
        ])
      )

      if (Exit.isFailure(commit)) {
        const unresolved: WorkUnitOutcome = {
          status: 'failed',
          failureSummary: `\`${revision}\` names no commit in ${work.repoBinding.id}'s clone`
        }

        return unresolved
      }

      commits.push(commit.value.trim())
    }

    const resolved: WorkUnitOutcome = {
      status: 'completed',
      evidence: {
        head: {
          revision: (yield* runCommand('git', ['-C', checkout, 'rev-parse', 'HEAD'])).trim(),
          tree: yield* treeOf(checkout),
          checks: []
        },
        resolved: { commits }
      }
    }

    return resolved
  })

const treeOf = (worktree: string) =>
  Effect.map(runCommand('git', ['-C', worktree, 'rev-parse', 'HEAD^{tree}']), tree => tree.trim())

/**
 * Runs a verification: the approved checks at the revision, and at the baseline's head, which marks failures
 * pre-existing. Evidence holds per tree, so checks a tree already has evidence for are skipped. Without
 * `sandbox`, as on a personal Runner, checks run on the host. With `runFiles`, each check's log and what it records are
 * kept as Run Files.
 */
export const verificationExecutor =
  (input: {
    readonly rootDir: string
    readonly known: (
      work: VerificationWorkUnit,
      trees: readonly string[]
    ) => Effect.Effect<readonly KnownEvidence[], Error>
    readonly sandbox?: VerificationSandbox
    readonly runFiles?: { readonly client: CheckRunFiles; readonly storage: HttpClient.HttpClient }
    readonly gitCredentials?: GitCredentials
    /** Starts the Postgres a repository's checks may declare they need. */
    readonly postgres?: StartCheckPostgres
    /** Starts a pipeline check's own Docker daemon. */
    readonly docker?: StartCheckDocker
    /** Runs a repository's deploy script with this process's environment when the deploy says it `runsScript`. */
    readonly runsDeployScripts?: boolean
    /** How long a deploy script may run; `deployTimeout` by default. */
    readonly deployTimeout?: Duration.Input
  }) =>
  (work: VerificationWorkUnit) =>
    Effect.gen(function* () {
      if (input.sandbox !== undefined && input.sandbox.backend === undefined)
        return {
          status: 'failed',
          failureSummary: 'A shared Runner runs verifications only in `srt` or `docker`.'
        } satisfies WorkUnitOutcome

      const cache = yield* tempDirectoryScoped(yield* FileSystem.FileSystem, { prefix: 'kitman-verify-cache-' })
      const runIn = checkRunner(work, input.sandbox, cache, yield* inheritedEnvironment(srtInheritedEnv))
      const checkouts = runCheckouts(input.rootDir, input.gitCredentials)

      if (work.resolve !== undefined) return yield* resolveRevisions(work, work.resolve.revisions, checkouts)

      if (work.deploy !== undefined) {
        const ran = yield* deployTag(
          work,
          work.deploy,
          checkouts,
          input.runsDeployScripts === true && work.deploy.runsScript === true,
          input.deployTimeout
        )

        if ('failed' in ran) return { status: 'failed', failureSummary: ran.failed } satisfies WorkUnitOutcome

        return {
          status: 'completed',
          evidence:
            'found' in ran ? { head: ran.ranAt, deployScriptFound: true } : { head: ran.ranAt, deployed: ran.deployed }
        } satisfies WorkUnitOutcome
      }

      if (work.measure !== undefined) {
        const measured = yield* measureRevisions(work, work.measure, checkouts, runIn)

        const outcome: WorkUnitOutcome =
          'failed' in measured
            ? { status: 'failed', failureSummary: measured.failed }
            : { status: 'completed', evidence: measured.measured }

        return outcome
      }

      const keep =
        input.runFiles === undefined ? undefined : checkFileKeeper(work, input.runFiles.client, input.runFiles.storage)

      const keeper = (prefix: string) => (keep === undefined ? undefined : { keep, prefix })

      const head = yield* checkouts.checkout(
        { runId: work.runId, id: work.id, baseRevision: work.revision },
        work.repoBinding
      )

      const baselineAt = (baseRevision?: string) =>
        checkouts.checkout(
          {
            runId: work.runId,
            id: `${work.id}-baseline`,
            ...(baseRevision === undefined ? undefined : { baseRevision })
          },
          work.repoBinding
        )

      // A pipeline reports its head alone; the agent that fixes a failure compares it with the target itself.
      const pipelineOnly = work.checks.every(check => check.pipeline === true)

      // A branch merged and deleted since the Run began leaves the default branch to compare with.
      const baseline = pipelineOnly ? head : yield* baselineAt(work.baseline).pipe(Effect.catch(() => baselineAt()))

      if (work.checks.some(check => check.pipeline === true))
        yield* ownRepository(
          head,
          repositoryClone(input.rootDir, work.repoBinding.id),
          work.repoBinding.defaultTargetBranch
        )

      const headTree = yield* treeOf(head)
      const baselineTree = yield* treeOf(baseline)
      const trees = headTree === baselineTree ? [headTree] : [headTree, baselineTree]
      const known = yield* input.known(work, trees)

      const sandbox = input.sandbox

      const checkNetwork =
        sandbox === undefined || sandbox.backend === undefined
          ? 'open'
          : checkSandboxPolicy(work, sandbox, head, cache, cache, []).network

      const daemonNetwork = checkNetwork === 'open' ? 'open' : { hosts: checkNetwork.hosts }

      const services = (id: string): CheckServices => ({
        id,
        backend: input.sandbox?.backend,
        platform: (input.sandbox?.backend === 'srt' ? input.sandbox.platform : undefined) ?? process.platform,
        postgres: input.postgres,
        docker: input.docker,
        network: daemonNetwork
      })

      const onServices = yield* checksOnServices(head)

      const usesServices = (check: { readonly name: string; readonly command: string }) =>
        work.checks.some(
          entry =>
            entry.name === check.name &&
            entry.command === check.command &&
            entry.pipeline !== true &&
            onServices.includes(entry.name)
        )

      const comparable = headTree !== baselineTree

      // A failure stored before a fresh service could judge it, as a baseline's is, runs again at the head.
      const headKnown = known.filter(
        entry => !(comparable && entry.tree === headTree && entry.unjudgedFailure === true && usesServices(entry))
      )

      const firstHead = yield* runChecks(
        head,
        work.checks,
        headTree,
        headKnown,
        runIn(head),
        keeper(''),
        services(work.id)
      ).pipe(Effect.scoped)

      const failedOnPostgres = firstHead.filter(
        ran => ran.evidence.status === 'failed' && ran.onPostgres && usesServices(ran.evidence)
      )

      const sameCheck = (a: { readonly name: string; readonly command: string }) => (b: typeof a) =>
        a.name === b.name && a.command === b.command

      // The baseline's evidence of such a failure is run again, for the outcome of each of its tests.
      const rejudged = (entry: KnownEvidence) =>
        entry.tree === baselineTree && failedOnPostgres.some(ran => sameCheck(ran.evidence)(entry))

      const baselineRan = comparable
        ? yield* runChecks(
            baseline,
            work.checks.filter(check => check.pipeline !== true),
            baselineTree,
            known.filter(entry => !rejudged(entry)),
            runIn(baseline),
            keeper('baseline-'),
            services(`${work.id}-baseline`)
          ).pipe(Effect.scoped)
        : []

      const headRevision = (yield* runCommand('git', ['-C', head, 'rev-parse', 'HEAD'])).trim()

      /** The check run once more at the head's revision, in a clean checkout with a fresh install and service. */
      const onFreshService = (check: VerificationWorkUnit['checks'][number], attempt: number) =>
        Effect.gen(function* () {
          const worktree = yield* checkouts.checkout(
            { runId: work.runId, id: `${work.id}-rerun`, baseRevision: headRevision },
            work.repoBinding
          )

          const run = runIn(worktree)
          const fresh = services(`${work.id}-rerun-${attempt}`)

          yield* installIn(worktree, run)
          const postgres = yield* startedCheckPostgres(worktree, fresh, run)

          return postgres === undefined
            ? undefined
            : yield* runCheck(worktree, check, run, keeper('rerun-'), fresh, postgres)
        }).pipe(Effect.scoped)

      const headChecks = yield* Effect.forEach(firstHead, (ran, index) =>
        Effect.gen(function* () {
          const check = work.checks.find(sameCheck(ran.evidence))
          const atBaseline = baselineRan.find(other => sameCheck(other.evidence)(ran.evidence))

          if (check === undefined || atBaseline === undefined || !failedOnPostgres.includes(ran)) return ran.evidence

          // Left unjudged, so a later verify against a baseline where its tests pass still runs it again.
          if (!passedAtBaseline(ran, atBaseline)) return ran.evidence

          const again = yield* onFreshService(check, index + 1)

          return again === undefined ? ran.evidence : afterFreshService(ran, again)
        })
      )

      const baselineChecks = baselineRan
        .filter(ran => !known.some(entry => entry.tree === baselineTree && sameCheck(ran.evidence)(entry)))
        .map(ran => ran.evidence)

      return {
        status: 'completed',
        evidence: {
          // The commit checked, which a branch name asked for would no longer name once the branch moves.
          head: {
            revision: headRevision,
            tree: headTree,
            checks: headChecks
          },
          ...(headTree === baselineTree
            ? undefined
            : {
                baseline: {
                  revision: (yield* runCommand('git', ['-C', baseline, 'rev-parse', 'HEAD'])).trim(),
                  tree: baselineTree,
                  checks: baselineChecks
                }
              })
        }
      } satisfies WorkUnitOutcome
    }).pipe(
      Effect.catchTags({
        InstallFailed: error => Effect.succeed<WorkUnitOutcome>({ status: 'failed', failureSummary: error.message }),
        ServicesUnavailable: error =>
          Effect.succeed<WorkUnitOutcome>({ status: 'failed', failureSummary: error.message })
      }),
      Effect.scoped
    )

/** Asks Kitman over the Runner RPC channel, under the verification's lease. */
export const rpcKnownEvidence = (rpc: RunnerRpcClient) => (work: VerificationWorkUnit, trees: readonly string[]) =>
  rpc.knownEvidence({ lease: programLease(work), trees: [...trees] })
