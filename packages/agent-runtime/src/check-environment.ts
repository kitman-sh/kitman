import { type BlockedNetworkHost, environmentNetworkHosts, missingDirectoryOutput } from '@kitman/core'
import { networkHostsOverlap } from '@kitman/core/network-host'
import * as Data from 'effect/Data'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schedule from 'effect/Schedule'
import * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { isKeepableCheckFile } from './check-files'
import {
  type CheckPostgres,
  checkPostgresContainer,
  CheckPostgresImage,
  CheckPostgresUnavailable
} from './check-postgres-container'
import type { StallBound } from './check-stall'
import { type Git, gitAlone, gitAt, gitIn, lfsObjectsOf, packCommits } from './checkout-git'
import { preparing } from './checks-under-way'
import { CommandFailed, observeCommand, type OutputSink, type runProcess, timedOut } from './command'
import { CommandEvent, type CommandSpec, type EngineValue, type EnvironmentImage, GiB } from './environment/engine'
import type { EngineFiles } from './environment/engine-files'
import { defaultEnvironmentImage } from './environment/environment-image'
import { type HelperScript, helperScriptPath } from './helper-scripts'
import { forcedInstall, type SetupStep } from './repository-conventions'
import { verificationBudget, type VerificationBudget } from './resource-budget'
import { workUnitVariable } from './step-processes'
import { tempDirectoryScoped } from './temp-directory'

/** The Environment a Verification's checks run in could not start, or ended before they did: its Runner's failure. */
export class CheckEnvironmentLost extends Data.TaggedError('CheckEnvironmentLost')<{ readonly reason: string }> {
  override get message() {
    return `The checks lost their Environment: ${this.reason}`
  }
}

const lost = Effect.mapError(
  ({ message }: { readonly message: string }) => new CheckEnvironmentLost({ reason: message })
)

/** Where the checks of one Verification are made an Environment, and what it may use. */
export type CheckEnvironmentSpec = {
  readonly engine: EngineValue
  readonly runnerId: string
  /** By digest, or an archive in the Engine's `images` directory; Kitman's own image by default. */
  readonly image?: EnvironmentImage | undefined
  readonly files: EngineFiles
  readonly work: { readonly id: string; readonly runId: string; readonly repoBindingId: string }
  /** What the checks may connect to. */
  readonly network: Omit<Parameters<typeof environmentNetworkHosts>[0], 'blocked'> & {
    readonly blocked: readonly BlockedNetworkHost[]
  }
  readonly budget?: VerificationBudget | undefined
  /** How long the Environment's Docker may take to answer; 60 seconds by default. */
  readonly dockerReadyWithin?: Duration.Input | undefined
  readonly repository: CheckRepository
}

/** What of a repository its checks need: the commits its `worktrees` are at, and `branches` of its origin. */
export type CheckRepository = {
  /** The Runner's clone, which may hold other Runs' work too. */
  readonly clone: string
  readonly worktrees: readonly string[]
  /** The first is the origin's default branch. */
  readonly branches: readonly [string, ...string[]]
}

/** One script of a Verification, run in a checkout as the Runner's other sandboxes run it. */
export type EnvironmentCall = {
  readonly command: string
  /** A directory of the Runner's worktree, which stands for the same one in the Environment's checkout. */
  readonly cwd: string
  /** Its size is measured under this. */
  readonly name?: string | undefined
  readonly env: Readonly<Record<string, string>>
  /** Waits for the Environment's Docker first, and removes what the script leaves in it. */
  readonly usesDocker: boolean
  /** Marks the script's processes; with `reaped`, what is left of them is stopped once it ends. */
  readonly processesId: string
  readonly reaped: boolean
  /** The directory on this machine that gets the files it leaves in `KITMAN_RUN_FILES_DIR`. */
  readonly filesDir: string
  readonly timeout: Duration.Input
  readonly onOutput?: OutputSink | undefined
  readonly stall?: StallBound | undefined
}

const root = '/var/tmp/kitman-checks'

const gibibyte = 1024 ** 3

/** Each check has the whole of what one Verification may use; smolvm takes whole processors and whole GiB. */
const environmentSize = (budget: VerificationBudget = verificationBudget({ computeConcurrency: 1 })) => ({
  cpus: Math.ceil(budget.cpuCores),
  memory: GiB.make(Math.min(1024, Math.max(2, Math.ceil(budget.memoryMaxBytes / gibibyte))))
})

/** The Engine refuses a file over 1 GiB, and holds each whole in memory. */
const partBytes = 64 * 1024 * 1024

/** For what one step of bringing a repository in may take, however large it is. */
const transferTimeout = '30 minutes'

/**
 * A bare repository in `directory` with nothing but what the checks need of `clone`: no tag, stash or branch that may be
 * another Run's.
 */
const packRepository = ({ clone, worktrees, branches }: CheckRepository, directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const inClone = (...args: Parameters<Git>) => Effect.map(gitIn(clone)(...args), said => said.trim())
    const git = gitAlone.with({ env: { GIT_DIR: directory } })
    const format = yield* inClone('rev-parse', '--show-object-format')

    const heads = yield* Effect.forEach(worktrees, worktree =>
      Effect.map(gitAt(worktree)('rev-parse', 'HEAD'), said => said.trim())
    )

    const refs = yield* Effect.forEach([...new Set(branches)], branch =>
      inClone('rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`).pipe(
        Effect.map(commit => [{ name: `refs/remotes/origin/${branch}`, commit }]),
        Effect.orElseSucceed(() => [])
      )
    ).pipe(Effect.map(found => found.flat()))

    yield* gitAlone('init', '--quiet', '--bare', '--template=', `--object-format=${format}`, directory)

    yield* packCommits(
      clone,
      [...heads, ...refs.map(({ commit }) => commit)],
      `${directory}/objects/pack/pack`,
      transferTimeout
    )

    for (const { name, commit } of refs) yield* git('update-ref', name, commit)

    yield* git('symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${branches[0]}`)
    yield* git('config', 'core.bare', 'false')
    // The stored URL: `remote get-url` applies the host's `insteadOf` rewrites, which may hold a credential.
    yield* git('config', 'remote.origin.url', yield* inClone('config', '--get', 'remote.origin.url'))
    yield* git('config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')

    // Without Git LFS on this machine the worktrees hold its pointers too.
    const lfsObjects = yield* Effect.forEach(heads, head => lfsObjectsOf(clone, head))

    const store = path.resolve(clone, yield* inClone('rev-parse', '--git-common-dir'), 'lfs', 'objects')

    for (const [oid] of new Set(lfsObjects.flat()).entries()) {
      const object = path.join(oid.slice(0, 2), oid.slice(2, 4), oid)

      if (!(yield* fs.exists(path.join(store, object)))) continue
      const at = path.join(directory, 'lfs', 'objects', object)
      yield* fs.makeDirectory(path.dirname(at), { recursive: true })
      yield* fs.symlink(path.join(store, object), at)
    }
  })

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
mkdir git
for part in parts/*; do cat "$part"; rm -f "$part"; done | tar -x -C git
rmdir parts`

/**
 * Makes the checkout $2 of the commit $3 with a repository of its own, whose objects are links to those of $1: git
 * replaces an object's file and never writes in it.
 */
const checkOut = `set -e
mkdir -p "$2/.git"
for entry in "$1"/*; do
  case "\${entry##*/}" in
    objects | lfs) cp -al "$entry" "$2/.git/" ;;
    *) cp -a "$entry" "$2/.git/" ;;
  esac
done
cd "$2"
git update-ref --no-deref HEAD "$3"
GIT_LFS_SKIP_SMUDGE=1 git reset --quiet --hard
if [ -d .git/lfs ]; then git lfs checkout >/dev/null; fi`

/** Runs the script $1 in $2, with directories of its own in $3; $4 is what to say when the checkout has no $2. */
const runScript = `mkdir -p "$3/files" "$3/tmp" || exit 1
cd -- "$2" 2>/dev/null || { printf %s "$4"; exit 127; }
exec sh -c "$1"`

/** Prints the numbers of the processes that `$1`, a Work Unit's or check's id, started. */
const markedProcesses = `marked() {
  grep -lzE "^${workUnitVariable}=(.*:)?$1(:.*)?$" /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3
}`

/** Stops what `$1` left running: with SIGTERM, then after 10 seconds with SIGKILL. */
const reap = `${markedProcesses}
i=0
while left=$(marked "$1") && [ -n "$left" ]; do
  if [ $i -eq 0 ]; then kill -TERM $left 2>/dev/null; fi
  if [ $i -ge 100 ]; then kill -KILL $left 2>/dev/null; fi
  [ $i -lt 120 ] || break
  i=$((i + 1))
  sleep 0.1
done`

/** Adds up the CPU ticks of what `$1` started and of every container in the Environment's Docker but `$2`. */
const cpuTicks = `${markedProcesses}
{ marked "$1"; grep '::/docker/' /proc/[0-9]*/cgroup 2>/dev/null | grep -vF "/docker/$2" | cut -d/ -f3; } | sort -u | while read -r pid; do
  sed 's/^.*) //' "/proc/$pid/stat" 2>/dev/null
done | awk '{ used += $12 + $13 + $14 + $15 } END { print used + 0 }'`

/** Lists the files a script left; one that removed or closed the directory, or filled the disk, left none. */
const listFiles = `rm -rf "$1/listed"
find "$1/files" -mindepth 1 -maxdepth 1 -type f -readable -printf '%s %f\\0' 2>/dev/null >"$1/listed" || :`

/** A file a check leaves is read whole into memory, so a larger one stays behind. */
const largestFile = 256 * 1024 * 1024

/** What a script can leave in Docker, how it is listed, and how it is removed; a container holds what comes after it. */
const dockerKinds = [
  { list: 'docker ps --all --quiet --no-trunc', remove: ['rm', '--force', '--volumes'] },
  { list: 'docker network ls --quiet --no-trunc', remove: ['network', 'rm'] },
  { list: 'docker volume ls --quiet', remove: ['volume', 'rm'] },
  {
    list: "docker image ls --format '{{.Repository}}:{{.Tag}}' | grep -v '<none>' || :",
    remove: ['image', 'rm', '--force']
  }
] as const

const dockerTimeout = '2 minutes'

/** Go's words for a connection that Egress closed, by the host it was for. */
const refusedConnection = /"https?:\/\/([^/"\s:]+)[^"\s]*": (?:read tcp \S+: read: connection reset by peer|EOF)/gu

/** Names the registries Docker could not pull from because they are not among `hosts`; `undefined` without any. */
export const refusedPull = (output: string, hosts: readonly string[]) => {
  const refused = [...new Set([...output.matchAll(refusedConnection)].flatMap(([, host]) => host ?? []))].filter(
    host => !hosts.some(listed => networkHostsOverlap(listed, host))
  )

  return refused.length === 0
    ? undefined
    : `Docker was refused ${refused.join(', ')}: the checks may not connect there. Add what the image's registry needs to \`network\` in kitman.config.ts.`
}

const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`

/** Installs the tools that version files name in each of $@; one that names none is left alone. */
const installTools = `install_tools() {
  command -v mise >/dev/null || return 0
  for directory in "$@"; do
    [ -d "$directory" ] || continue
    named=$(cd -- "$directory" && mise ls --current --no-header 2>/dev/null) && [ -z "$named" ] && continue
    (cd -- "$directory" && mise install --yes) || return 1
  done
}`

const scripts = `${root}/scripts`

/** What finds the dependencies an install left unlinked, for the checkout's own Bun to run. */
const linkProbe: readonly HelperScript[] = ['unresolved-dependencies.ts', 'jsonc.ts']

/** Prints what does not resolve in the checkout, with the Bun of the directory $1 but none of its configuration. */
const findUnresolved = `checkout=$PWD
unresolved_in() {
  (cd -- "$1" && exec bun --config=/dev/null ${scripts}/unresolved-dependencies.ts "$checkout")
}`

/** What failed when `bun.lock` cannot be read for the dependencies it names. */
export const readingLockfile = 'reading bun.lock'

/**
 * One script that prepares a checkout: the tools that version files name for `directories` and for its own, then
 * `steps`. A Bun install that left a dependency unlinked is forced once, and fails when that leaves it so. `failed`
 * gives the command an exit code of the script is of, and `commands` is how many it may run.
 */
export const setupScript = (steps: readonly SetupStep[], directories: readonly string[]) => {
  const all = ['.', ...steps.map(step => step.workingDirectory ?? '.'), ...directories]

  const endings: string[] = []

  /** `script`, which ends the whole when it fails, with an exit code that stands for `command`. */
  const orFail = (command: string, script: string) => `${script} || exit ${endings.push(command)}`

  const install = ({ command, workingDirectory = '.' }: SetupStep) => {
    const directory = quoted(workingDirectory)
    const running = (it: string) => orFail(it, `(cd -- ${directory} && exec sh -c ${quoted(it)})`)
    const forced = forcedInstall(command)

    if (forced === undefined) return running(command)

    const find = () =>
      orFail(readingLockfile, `unresolved=$(unresolved_in ${directory}) || { printf '\\n%s' "$unresolved"; false; }`)

    return [
      running(command),
      find(),
      'if [ -n "$unresolved" ]; then',
      running(forced),
      find(),
      orFail(forced, `[ -z "$unresolved" ] || { printf '\\n%s' "$unresolved"; false; }`),
      'fi'
    ].join('\n')
  }

  const command = [
    installTools,
    findUnresolved,
    orFail('mise install', `install_tools ${[...new Set(all)].map(quoted).join(' ')}`),
    ...steps.map(install)
  ].join('\n')

  return {
    command,
    commands: 1 + steps.length + steps.filter(step => forcedInstall(step.command) !== undefined).length,
    failed: (exitCode: number | undefined) =>
      endings[(exitCode ?? 0) - 1] ?? ['mise install', ...steps.map(step => step.command)].join(' && ')
  }
}

/** The Environment of a Verification's checks. */
export type CheckEnvironment = {
  /** Checks out anew, in the Environment, the commit a `worktree` of the Runner is at. */
  readonly checkOut: (worktree: string) => Effect.Effect<void, CheckEnvironmentLost | HostError, HostServices>
  /** Runs a script in the checkout last made of `worktree`. */
  readonly run: (
    worktree: string,
    call: EnvironmentCall
  ) => Effect.Effect<Effect.Success<ReturnType<typeof runProcess>>, CheckEnvironmentLost | HostError, HostServices>
  /** A Postgres of its own for the checkout `id`, in the Environment's Docker until the scope closes. */
  readonly postgres: (
    id: string
  ) => Effect.Effect<
    CheckPostgres,
    CheckPostgresUnavailable | CheckEnvironmentLost | HostError,
    HostServices | Scope.Scope
  >
}

type HostError = Effect.Error<ReturnType<typeof gitAlone>>

type HostServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner

/** Deletes the Environments that checks of Runner `runnerId` left when it last ended without deleting them. */
export const removeLeftCheckEnvironments = (engine: EngineValue, runnerId: string) =>
  Effect.gen(function* () {
    const left = yield* engine.list({ runnerId, kind: 'check' })
    yield* Effect.forEach(left, ({ id }) => engine.remove(id), { concurrency: 'unbounded', discard: true })
  }).pipe(
    Effect.timeoutOrElse({
      duration: '10 seconds',
      orElse: () => new CheckEnvironmentLost({ reason: 'the Engine took too long' })
    }),
    Effect.catch(({ message }) => Effect.logWarning('check_environments_left', message))
  )

/**
 * An Environment for one Verification's checks, made once the first checkout is asked for and deleted with the scope.
 * Whatever ends it before that is a `CheckEnvironmentLost`.
 */
export const checkEnvironment = (spec: CheckEnvironmentSpec) =>
  Effect.gen(function* () {
    const { engine } = spec
    const { blocked } = spec.network
    const scope = yield* Effect.scope
    const checkouts = new Map<string, string>()
    const hosts = environmentNetworkHosts({ ...spec.network, blocked: blocked.map(({ host }) => host) })
    let made = 0
    let postgresId: string | undefined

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

    /** What one of Kitman's own scripts prints; one that fails leaves the checks without an Environment they can use. */
    const own = (environment: string, script: string, ...args: readonly string[]) =>
      observed(environment, { command: ['sh', '-c', script, 'sh', ...args] }).pipe(
        Effect.timeoutOrElse({ duration: transferTimeout, orElse: () => Effect.succeed(timedOut) }),
        Effect.filterOrFail(
          ({ exitCode }) => exitCode === 0,
          ({ output }) => new CheckEnvironmentLost({ reason: output.trim().slice(-400) })
        ),
        Effect.map(({ output }) => output)
      )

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
          : yield* new CheckEnvironmentLost({ reason: 'its Egress stopped while they ran, and one of them failed' })
      })

    const bringLinkProbe = (environment: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        yield* own(environment, 'mkdir -p "$1"', scripts)

        for (const name of linkProbe)
          yield* lost(
            engine.writeFile(environment, `${scripts}/${name}`, yield* fs.readFile(yield* helperScriptPath(name)))
          )
      })

    const bringRepository = (environment: string) =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

        // Beside the worktrees, where the Runner has its room for repositories.
        const directory = yield* tempDirectoryScoped(yield* FileSystem.FileSystem, {
          directory: path.dirname(spec.repository.worktrees[0] ?? spec.repository.clone),
          prefix: 'kitman-check-git-'
        })

        const git = path.join(directory, 'git')
        yield* packRepository(spec.repository, git)
        yield* own(environment, 'mkdir -p "$1/parts"', root)

        // Git LFS's objects are links.
        const tar = yield* spawner.spawn(
          ChildProcess.make('tar', ['-C', git, '-chf', '-', '.'], { stdin: 'ignore', stderr: 'ignore' })
        )

        let sent = 0

        yield* inParts(tar.stdout, part => {
          sent += 1

          return lost(engine.writeFile(environment, `${root}/parts/${String(sent).padStart(6, '0')}`, part))
        })

        const exitCode = Number(yield* tar.exitCode)

        if (exitCode !== 0) return yield* new CommandFailed({ command: 'tar', reason: `exit code ${exitCode}` })
        yield* own(environment, unpack, root)
      }).pipe(Effect.scoped)

    const opened = yield* Effect.gen(function* () {
      const image = spec.image ?? (yield* lost(defaultEnvironmentImage(spec.files)))
      const { id: workUnitId, ...work } = spec.work

      const { id } = yield* Effect.acquireRelease(
        lost(
          engine.create({
            runnerId: spec.runnerId,
            work: { kind: 'check', workUnitId, ...work },
            image,
            ...environmentSize(spec.budget),
            network: { allowed: hosts, blocked }
          })
        ),
        environment =>
          engine
            .remove(environment.id)
            .pipe(
              Effect.catch(({ message }) =>
                Effect.logWarning('check_environment_not_removed', { environment: environment.id, reason: message })
              )
            )
      )

      yield* lost(engine.start(id))
      yield* bringLinkProbe(id)
      yield* bringRepository(id)

      return id
    }).pipe(Scope.provide(scope), Effect.cached)

    const readIfThere = (environment: string, path: `/${string}`) =>
      engine.readFile(environment, path).pipe(
        Effect.catchTag('EnvironmentFileMissing', () => Effect.undefined),
        lost
      )

    /** Copies the files a script left to `to`, on this machine; links and directories stay behind. */
    const copyFiles = (environment: string, scratch: `/${string}`, to: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* own(environment, listFiles, scratch)
        const listed = new TextDecoder().decode(yield* readIfThere(environment, `${scratch}/listed`))

        for (const entry of listed.split('\0')) {
          const [, size, name] = /^(\d+) ([^/]+)$/su.exec(entry) ?? []

          if (name === undefined || name === '.' || name === '..' || !isKeepableCheckFile(name)) continue

          if (Number(size) > largestFile) {
            yield* Effect.logWarning('check_run_file_not_kept', `${name}: it is larger than 256 MiB`)
            continue
          }

          // The check's processes are gone, but what else runs there may have taken the file since.
          const bytes = yield* readIfThere(environment, `${scratch}/files/${name}`)

          if (bytes !== undefined) yield* fs.writeFile(path.join(to, name), bytes)
        }
      })

    const docker = (environment: string, args: readonly string[], timeout: Duration.Input = dockerTimeout) =>
      observed(environment, { command: ['docker', ...args] }).pipe(
        Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.succeed(timedOut) })
      )

    /** Waits until the Environment's Docker answers: a check may have ended it, and an image may start it late. */
    const dockerReady = (environment: string) =>
      Effect.suspend(() => {
        const within = Duration.fromInputUnsafe(spec.dockerReadyWithin ?? '60 seconds')
        let refused = ''

        return docker(environment, ['info', '--format', '{{.ServerVersion}}']).pipe(
          Effect.tap(({ output }) => Effect.sync(() => (refused = output.trim().slice(-400)))),
          Effect.repeat({ until: ({ exitCode }) => exitCode === 0, schedule: Schedule.spaced('200 millis') }),
          Effect.timeoutOrElse({
            duration: within,
            orElse: () =>
              new CheckEnvironmentLost({
                reason: `its Docker did not answer within ${Duration.format(within)}${refused === '' ? '' : `: ${refused}`}`
              })
          }),
          Effect.asVoid
        )
      })

    /** What Docker holds of each of `dockerKinds`; `undefined` for a kind it does not list. */
    const heldByDocker = (environment: string) =>
      Effect.forEach(dockerKinds, ({ list }) =>
        observed(environment, { command: ['sh', '-c', list] }).pipe(
          Effect.timeoutOrElse({ duration: dockerTimeout, orElse: () => Effect.succeed(timedOut) }),
          Effect.map(({ exitCode, output }) => (exitCode === 0 ? output.split('\n').filter(Boolean) : undefined))
        )
      )

    /** Removes what Docker did not hold `before`, so the head's containers never meet the baseline's checks. */
    const emptyDocker = (environment: string, before: Effect.Success<ReturnType<typeof heldByDocker>>) =>
      Effect.gen(function* () {
        const after = yield* heldByDocker(environment)

        for (const [index, { remove }] of dockerKinds.entries()) {
          const had = before[index]
          const left = had === undefined ? [] : (after[index] ?? []).filter(id => !had.includes(id))

          if (left.length > 0) yield* docker(environment, [...remove, ...left])
        }
      })

    const checks: CheckEnvironment = {
      postgres: id =>
        Effect.gen(function* () {
          const environment = yield* opened
          yield* dockerReady(environment)

          const inside = (args: readonly string[], timeout: Duration.Input) =>
            docker(environment, args, timeout).pipe(
              unlessEgressStopped,
              Effect.filterOrFail(
                ({ exitCode }) => exitCode === 0,
                ({ exitCode, output }) =>
                  new CheckPostgresUnavailable({
                    reason: [
                      `docker ${args[0]} failed${exitCode === undefined ? '' : ` with exit code ${exitCode}`}: ${output.trim().slice(-500)}`,
                      refusedPull(output, hosts)
                    ]
                      .filter(Boolean)
                      .join('\n')
                  })
              ),
              Effect.map(({ output }) => output)
            )

          // On its own, as a container's start cannot be interrupted.
          if ((yield* docker(environment, ['image', 'inspect', CheckPostgresImage])).exitCode !== 0)
            yield* inside(['pull', '--quiet', CheckPostgresImage], '30 minutes')

          const postgres = yield* checkPostgresContainer({ docker: inside, id })

          yield* Effect.acquireRelease(
            Effect.map(
              inside(['inspect', '--format', '{{.Id}}', postgres.container], dockerTimeout),
              found => (postgresId = found.trim())
            ),
            () => Effect.sync(() => (postgresId = undefined))
          )

          return postgres
        }).pipe(preparing),
      checkOut: worktree =>
        Effect.gen(function* () {
          const environment = yield* opened
          const revision = (yield* gitAt(worktree)('rev-parse', 'HEAD')).trim()
          made += 1
          const checkout = `${root}/checkout-${made}`
          yield* own(environment, checkOut, `${root}/git`, checkout, revision)
          checkouts.set(worktree, checkout)
        }).pipe(preparing),
      // `preparing`: a run has no process on this machine for the Runner to find.
      run: (worktree, call) =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const environment = yield* opened
          const checkout = checkouts.get(worktree)

          if (checkout === undefined) return yield* Effect.die(`${worktree} has no checkout in the Environment`)
          made += 1
          const scratch = `${root}/run-${made}` as const
          const directory = path.relative(worktree, call.cwd)

          if (call.usesDocker) yield* dockerReady(environment)
          const held = call.usesDocker ? yield* heldByDocker(environment) : undefined

          const ended = yield* observed(
            environment,
            {
              command: [
                'sh',
                '-c',
                runScript,
                'sh',
                call.command,
                path.join(checkout, directory),
                scratch,
                missingDirectoryOutput(directory)
              ],
              ...(call.name === undefined ? undefined : { name: call.name }),
              env: { ...call.env, KITMAN_RUN_FILES_DIR: `${scratch}/files`, TMPDIR: `${scratch}/tmp` }
            },
            {
              onOutput: call.onOutput,
              stall:
                call.stall === undefined
                  ? undefined
                  : {
                      after: call.stall.after,
                      ...(call.stall.every === undefined ? undefined : { every: call.stall.every }),
                      cpuTime: Effect.suspend(() =>
                        own(environment, cpuTicks, call.processesId, postgresId ?? 'none')
                      ).pipe(
                        Effect.map(Number),
                        Effect.orElseSucceed(() => undefined)
                      )
                    }
            }
          ).pipe(
            Effect.timeoutOrElse({ duration: call.timeout, orElse: () => Effect.succeed(timedOut) }),
            unlessEgressStopped
          )

          const refused = ended.exitCode === 0 ? undefined : refusedPull(ended.output, hosts)
          const ran = refused === undefined ? ended : { ...ended, output: `${ended.output.trimEnd()}\n${refused}\n` }

          if (refused !== undefined) yield* call.onOutput?.(new TextEncoder().encode(`\n${refused}\n`)) ?? Effect.void

          if (call.reaped) {
            yield* own(environment, reap, call.processesId)
            yield* copyFiles(environment, scratch, call.filesDir)
            yield* own(environment, 'rm -rf "$1" 2>/dev/null || :', scratch)
          }

          if (held !== undefined) yield* emptyDocker(environment, held)

          return ran
        }).pipe(preparing)
    }

    return checks
  })
