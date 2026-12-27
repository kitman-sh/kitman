import { environmentNetworkHosts, missingDirectoryOutput } from '@kitman/core'
import { networkHostsOverlap } from '@kitman/core/network-host'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schedule from 'effect/Schedule'
import * as Scope from 'effect/Scope'
import type { ChildProcessSpawner } from 'effect/process'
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
import { type OutputSink, type runProcess, timedOut } from './command'
import { CheckEnvironmentLost, environmentRoot, environmentShell, lost, transferTimeout } from './environment-shell'
import { type EngineValue, type EnvironmentImage, GiB } from './environment/engine'
import type { EngineFiles } from './environment/engine-files'
import { defaultEnvironmentImage } from './environment/environment-image'
import { type HelperScript, helperScriptPath } from './helper-scripts'
import {
  awaitDocker,
  type DockerNeed,
  imageFailure,
  type ProjectImage,
  projectImage,
  type ProjectImageRefused,
  refuseWithoutDocker
} from './project-image'
import { forcedInstall, type SetupStep } from './repository-conventions'
import { verificationBudget, type VerificationBudget } from './resource-budget'
import { workUnitVariable } from './step-processes'
import { tempDirectoryScoped } from './temp-directory'

export { CheckEnvironmentLost }

/** Where the checks of one Verification are made an Environment, and what it may use. */
export type CheckEnvironmentSpec = {
  readonly engine: EngineValue
  readonly runnerId: string
  /**
   * By digest, or an archive in the Engine's `images` directory; Kitman's own image by default. A `project`'s
   * Dockerfile is built in it.
   */
  readonly image?: EnvironmentImage | undefined
  readonly files: EngineFiles
  readonly work: { readonly id: string; readonly runId: string; readonly repoBindingId: string }
  /** What the checks may connect to. */
  readonly network: Parameters<typeof environmentNetworkHosts>[0]
  readonly budget?: VerificationBudget | undefined
  /** How long the Environment's Docker may take to answer; 60 seconds by default. */
  readonly dockerReadyWithin?: Duration.Input | undefined
  readonly repository: CheckRepository
  /** The project's own image, which its checks run in instead of `image`. */
  readonly project?: ProjectImage | undefined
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

const root = environmentRoot

const gibibyte = 1024 ** 3

/** Each check has the whole of what one Verification may use; smolvm takes whole processors and whole GiB. */
const environmentSize = (budget: VerificationBudget = verificationBudget({ computeConcurrency: 1 })) => ({
  cpus: Math.ceil(budget.cpuCores),
  memory: GiB.make(Math.min(1024, Math.max(2, Math.ceil(budget.memoryMaxBytes / gibibyte))))
})

/** The Git LFS objects of the commits the checks are at that the Runner's clone holds, and where it has them. */
const lfsObjectsHeld = ({ clone, worktrees }: CheckRepository) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const commonDir = (yield* gitIn(clone)('rev-parse', '--git-common-dir')).trim()
    const store = path.resolve(clone, commonDir, 'lfs', 'objects')

    // Without Git LFS on this machine the worktrees hold its pointers too.
    const named = yield* Effect.forEach(worktrees, worktree =>
      Effect.flatMap(gitAt(worktree)('rev-parse', 'HEAD'), head => lfsObjectsOf(clone, head.trim()))
    )

    const objects = [...new Set(named.flat())].map(oid => {
      const name = path.join(oid.slice(0, 2), oid.slice(2, 4), oid)

      return { name, file: path.join(store, name) }
    })

    return yield* Effect.filter(objects, ({ file }) => fs.exists(file))
  })

type LfsObjects = Effect.Success<ReturnType<typeof lfsObjectsHeld>>

/**
 * A bare repository in `directory` with nothing but what the checks need of `clone`: no tag, stash or branch that may be
 * another Run's.
 */
const packRepository = ({ clone, worktrees, branches }: CheckRepository, lfsObjects: LfsObjects, directory: string) =>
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

    for (const { name, file } of lfsObjects) {
      const at = path.join(directory, 'lfs', 'objects', name)
      yield* fs.makeDirectory(path.dirname(at), { recursive: true })
      yield* fs.symlink(file, at)
    }
  })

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

/** Go's words for a name that is not listed, which the Engine does not look up. */
const refusedLookup = /"https?:\/\/[^"\s]+": dial tcp: lookup (\S+)(?: on \S+)?: no such host/gu

/** Names the registries Docker could not pull from because they are not among `hosts`; `undefined` without any. */
export const refusedPull = (output: string, hosts: readonly string[]) => {
  const refused = [...new Set([...output.matchAll(refusedLookup)].flatMap(([, host]) => host ?? []))].filter(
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
  readonly checkOut: (worktree: string) => Effect.Effect<void, CheckEnvironmentFailure, HostServices>
  /** Refuses a check that needs Docker before any starts, in a project's own image without one. */
  readonly refuseWithoutDocker: (
    checks: readonly DockerNeed[]
  ) => Effect.Effect<void, CheckEnvironmentFailure, HostServices>
  /** Runs a script in the checkout last made of `worktree`. */
  readonly run: (
    worktree: string,
    call: EnvironmentCall
  ) => Effect.Effect<Effect.Success<ReturnType<typeof runProcess>>, CheckEnvironmentFailure, HostServices>
  /** A Postgres of its own for the checkout `id`, in the Environment's Docker until the scope closes. */
  readonly postgres: (
    id: string
  ) => Effect.Effect<CheckPostgres, CheckPostgresUnavailable | CheckEnvironmentFailure, HostServices | Scope.Scope>
}

type HostError = Effect.Error<ReturnType<typeof gitAlone>>

type CheckEnvironmentFailure = CheckEnvironmentLost | ProjectImageRefused | HostError

type HostServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner

/** Deletes the Environments that checks of Runner `runnerId`, and builds of their image, left when it last ended. */
export const removeLeftCheckEnvironments = (engine: EngineValue, runnerId: string) =>
  Effect.gen(function* () {
    const kept = yield* engine.list({ runnerId })
    const left = kept.filter(({ work }) => work.kind === 'check' || work.kind === 'preparation')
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
 * Whatever ends it before that is a `CheckEnvironmentLost`, but for a fault of the project's own image.
 */
export const checkEnvironment = (spec: CheckEnvironmentSpec) =>
  Effect.gen(function* () {
    const { engine, project } = spec
    const scope = yield* Effect.scope
    const checkouts = new Map<string, string>()
    const shell = environmentShell(engine)
    const { observed, own, bringDirectory } = shell
    const hosts = environmentNetworkHosts(spec.network)
    const dockerReadyWithin = spec.dockerReadyWithin ?? '60 seconds'
    let made = 0
    let postgresId: string | undefined

    const bringLinkProbe = (environment: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        yield* own(environment, 'mkdir -p "$1"', scripts)

        for (const name of linkProbe)
          yield* lost(
            engine.writeFile(environment, `${scripts}/${name}`, yield* fs.readFile(yield* helperScriptPath(name)))
          )
      })

    const bringRepository = (environment: string, lfsObjects: LfsObjects) =>
      Effect.gen(function* () {
        const path = yield* Path.Path

        // Beside the worktrees, where the Runner has its room for repositories.
        const directory = yield* tempDirectoryScoped(yield* FileSystem.FileSystem, {
          directory: path.dirname(spec.repository.worktrees[0] ?? spec.repository.clone),
          prefix: 'kitman-check-git-'
        })

        const git = path.join(directory, 'git')
        yield* packRepository(spec.repository, lfsObjects, git)
        // Git LFS's objects are links.
        yield* bringDirectory(environment, git, 'git', ['--dereference'])
      }).pipe(Effect.scoped)

    const opened = yield* Effect.gen(function* () {
      const defaultImage =
        spec.image === undefined ? lost(defaultEnvironmentImage(spec.files)) : Effect.succeed(spec.image)

      const { id: workUnitId, ...work } = spec.work
      const { runnerId } = spec
      const size = environmentSize(spec.budget)
      const lfsObjects = yield* lfsObjectsHeld(spec.repository)

      const { image, check } =
        project === undefined
          ? { image: yield* defaultImage, check: () => Effect.void }
          : yield* projectImage({
              engine,
              shell,
              files: spec.files,
              project,
              needsGitLfs: lfsObjects.length > 0,
              builder: Effect.map(defaultImage, builder => ({ runnerId, image: builder, ...size })),
              hosts,
              work: spec.work
            })

      const { id } = yield* Effect.acquireRelease(
        engine
          .create({
            runnerId,
            work: { kind: 'check', workUnitId, ...work },
            image,
            ...size,
            hosts
          })
          .pipe(imageFailure(project)),
        environment =>
          engine
            .remove(environment.id)
            .pipe(
              Effect.catch(({ message }) =>
                Effect.logWarning('check_environment_not_removed', { environment: environment.id, reason: message })
              )
            )
      )

      yield* engine.start(id).pipe(imageFailure(project))
      yield* check(id)
      yield* bringLinkProbe(id)
      yield* bringRepository(id, lfsObjects)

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

    const dockerAnswers = yield* Effect.cached(
      Effect.gen(function* () {
        const waited = yield* observed(yield* opened, { command: ['sh', '-c', awaitDocker] }).pipe(
          Effect.timeoutOrElse({
            duration: dockerReadyWithin,
            orElse: () => Effect.succeed(timedOut)
          })
        )

        return waited.exitCode === 0
      })
    )

    const docker = (environment: string, args: readonly string[], timeout: Duration.Input = dockerTimeout) =>
      observed(environment, { command: ['docker', ...args] }).pipe(
        Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.succeed(timedOut) })
      )

    /** Waits until the Environment's Docker answers: a check may have ended it, and an image may start it late. */
    const dockerReady = (environment: string) =>
      Effect.suspend(() => {
        const within = Duration.fromInputUnsafe(dockerReadyWithin)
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
      refuseWithoutDocker: needing =>
        project === undefined ? Effect.void : preparing(refuseWithoutDocker(project, needing, dockerAnswers)),
      postgres: id =>
        Effect.gen(function* () {
          const environment = yield* opened
          yield* dockerReady(environment)

          const inside = (args: readonly string[], timeout: Duration.Input) =>
            docker(environment, args, timeout).pipe(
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
          ).pipe(Effect.timeoutOrElse({ duration: call.timeout, orElse: () => Effect.succeed(timedOut) }))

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
