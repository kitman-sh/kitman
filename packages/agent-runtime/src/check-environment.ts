import { environmentNetworkHosts, missingDirectoryOutput, sha256Hex } from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { isKeepableCheckFile } from './check-files'
import type { CheckEnvironments } from './check-environments'
import type { StallBound } from './check-stall'
import { type Git, gitAlone, gitAt, gitIn, lfsObjectsOf, packCommits } from './checkout-git'
import { preparing } from './checks-under-way'
import { CommandFailed, observeCommand, type OutputSink, type ProcessResult, timedOut } from './command'
import {
  type Command,
  CommandEvent,
  type CommandSpec,
  type EngineError,
  EngineUnavailable,
  type EngineValue,
  type EnvironmentImage,
  GiB
} from './environment/engine'
import type { EngineFiles } from './environment/engine-files'
import { defaultEnvironmentImage } from './environment/environment-image'
import { type HelperScript, helperScriptPath } from './helper-scripts'
import { forcedInstall, type SetupStep } from './repository-conventions'
import { verificationBudget, type VerificationBudget } from './resource-budget'
import { workUnitVariable } from './step-processes'
import { tempDirectoryScoped } from './temp-directory'

/** The Environment a Verification's checks run in could not start, or ended before they did: its Runner's failure. */
export class CheckEnvironmentLost extends Data.TaggedError('CheckEnvironmentLost')<{
  readonly reason: string
  /** The Engine is away, so the Environment may still run its checks. */
  readonly engineAway?: true
}> {
  override get message() {
    return `The checks lost their Environment: ${this.reason}`
  }
}

const lost = Effect.mapError(
  (error: { readonly message: string }) =>
    new CheckEnvironmentLost({
      reason: error.message,
      ...(error instanceof EngineUnavailable ? { engineAway: true } : undefined)
    })
)

/** Where the checks of one Verification are made an Environment, and what it may use. */
export type CheckEnvironmentSpec = {
  readonly engine: EngineValue
  readonly runnerId: string
  readonly environments: CheckEnvironments
  /** By digest, or an archive in the Engine's `images` directory; Kitman's own image by default. */
  readonly image?: EnvironmentImage | undefined
  readonly files: EngineFiles
  readonly work: { readonly id: string; readonly runId: string; readonly repoBindingId: string }
  /** What the checks may connect to. */
  readonly network: Parameters<typeof environmentNetworkHosts>[0]
  readonly budget?: VerificationBudget | undefined
  readonly repository: CheckRepository
  readonly revisions: CheckRevisions
  /** Carries on in the Environment an earlier attempt left, instead of one of its own. */
  readonly left?: LeftChecks | undefined
}

/** The commits a Verification checks, which stay the same however often it is taken up again. */
const CheckRevisions = Schema.Struct({
  head: Schema.String,
  baseline: Schema.String,
  /** What the checks that read the target branch compare with. */
  targetHead: Schema.optionalKey(Schema.String)
})

export type CheckRevisions = typeof CheckRevisions.Type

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
  /** The part of `env` that belongs to the script. The rest is its Runner's and may differ in another attempt. */
  readonly inputs: Readonly<Record<string, string>>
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

/** What a checkout or script of the checks is noted as in its Environment. */
const StepNote = Schema.Struct({
  /** Says what it does: an attempt that would do the same takes it as its own. */
  step: Schema.String,
  /** Of its directory, and never used twice. */
  number: Schema.Int,
  /** The number of the checkout a script runs in; a checkout's own. */
  checkout: Schema.Int,
  processesId: Schema.optionalKey(Schema.String),
  reaped: Schema.optionalKey(Schema.Boolean)
})

const Note = Schema.Union([
  StepNote,
  /** The Environment has all the checks need. */
  Schema.Struct({ opened: CheckRevisions, made: Schema.String }),
  /** The step of this number ran for as long as it may. */
  Schema.Struct({ timedOut: Schema.Int })
])

const encodeNote = (note: typeof Note.Type) => encodeUnknownJsonStringSync(note)

const decodeNote = Schema.decodeUnknownOption(Schema.fromJsonString(Note))

type LeftStep = typeof StepNote.Type & {
  readonly command: Command
  readonly ranMillis: number
  readonly ended: boolean
  readonly timedOut: boolean
}

/** What an earlier attempt at a Verification did in the Environment it left. */
export type LeftChecks = {
  readonly environment: string
  readonly revisions: CheckRevisions
  /** In the order they started. */
  readonly steps: readonly LeftStep[]
}

const digestOf = (...parts: readonly unknown[]) => sha256Hex(encodeUnknownJsonStringSync(parts))

const checkoutPath = (number: number) => `${root}/checkout-${number}`

const scratchPath = (number: number) => `${root}/run-${number}` as const

const gibibyte = 1024 ** 3

/** Each check has the whole of what one Verification may use; smolvm takes whole processors and whole GiB. */
const environmentSize = (budget: VerificationBudget = verificationBudget({ computeConcurrency: 1 })) => ({
  cpus: Math.ceil(budget.cpuCores),
  memory: GiB.make(Math.min(1024, Math.max(2, Math.ceil(budget.memoryMaxBytes / gibibyte))))
})

/** What an Environment for these checks is made of. */
const makingOf = (spec: Pick<CheckEnvironmentSpec, 'image' | 'files' | 'network' | 'budget'>) =>
  Effect.gen(function* () {
    const making = {
      image: spec.image ?? (yield* defaultEnvironmentImage(spec.files)),
      ...environmentSize(spec.budget),
      hosts: environmentNetworkHosts(spec.network)
    }

    return {
      making,
      digest: digestOf(making.image, making.cpus, making.memory, making.hosts.toSorted())
    }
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

/** Adds up the CPU ticks of what `$1` started and of every container in the Environment's Docker. */
const cpuTicks = `${markedProcesses}
{ marked "$1"; grep -l '::/docker/' /proc/[0-9]*/cgroup 2>/dev/null | cut -d/ -f3; } | sort -u | while read -r pid; do
  sed 's/^.*) //' "/proc/$pid/stat" 2>/dev/null
done | awk '{ used += $12 + $13 + $14 + $15 } END { print used + 0 }'`

/** Lists the files a script left; one that removed or closed the directory, or filled the disk, left none. */
const listFiles = `rm -rf "$1/listed"
find "$1/files" -mindepth 1 -maxdepth 1 -type f -readable -printf '%s %f\\0' 2>/dev/null >"$1/listed" || :`

/** A file a check leaves is read whole into memory, so a larger one stays behind. */
const largestFile = 256 * 1024 * 1024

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
  ) => Effect.Effect<EnvironmentResult, CheckEnvironmentLost | HostError, HostServices>
}

export type EnvironmentResult = ProcessResult & {
  /** How long it ran in all, when an earlier attempt started it. */
  readonly ranMillis?: number
}

type HostError = Effect.Error<ReturnType<typeof gitAlone>>

type HostServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner

/**
 * What was done in an Environment that is ready for the checks; undefined for one they cannot carry on in. A check can
 * write among the notes, so one the Runner did not sign, or steps that are not all there in order, leave none to trust.
 */
const leftIn = (
  { engine, environments }: Pick<CheckEnvironmentSpec, 'engine' | 'environments'>,
  environment: string,
  made: string
) =>
  Effect.gen(function* () {
    let revisions: CheckRevisions | undefined
    const steps: LeftStep[] = []

    for (const { command, note, ranMillis, exit } of yield* engine.noted(environment)) {
      const read = Option.getOrUndefined(decodeNote(environments.signed(environment, note)))

      if (read === undefined) return undefined

      if ('opened' in read) {
        if (exit?.exitCode !== 0 || read.made !== made) return undefined
        revisions = read.opened
      } else if ('timedOut' in read) {
        const at = steps.findIndex(({ number }) => number === read.timedOut)
        const step = steps[at]

        if (step !== undefined) steps[at] = { ...step, timedOut: true }
      } else {
        if (read.number !== steps.length + 1) return undefined
        steps.push({ ...read, command, ranMillis, ended: exit !== undefined, timedOut: false })
      }
    }

    return revisions === undefined ? undefined : { environment, revisions, steps }
  }).pipe(
    Effect.catchTags({
      EngineRefused: () => Effect.undefined,
      EnvironmentLost: () => Effect.undefined
    })
  )

/**
 * Takes up, for the scope, the Environment an earlier attempt at a Verification left running on this machine, and
 * deletes any its checks cannot carry on in.
 */
export const takeLeftChecks = (
  spec: Pick<CheckEnvironmentSpec, 'engine' | 'environments' | 'image' | 'files' | 'network' | 'budget'> & {
    readonly workUnitId: string
  }
) =>
  Effect.gen(function* () {
    const found = yield* spec.environments.leftBy(spec.workUnitId)

    if (found.length === 0) return undefined
    const { digest } = yield* makingOf(spec)
    let taken: LeftChecks | undefined

    for (const { id, state } of found) {
      const left = taken === undefined && state === 'running' ? yield* leftIn(spec, id, digest) : undefined

      if (left === undefined) yield* spec.environments.remove(id)
      else taken = left
    }

    return taken
  }).pipe(lost)

/**
 * An Environment for one Verification's checks, made once the first checkout is asked for and deleted with the scope.
 * Whatever ends it before that is a `CheckEnvironmentLost`. In one an earlier attempt left, what that attempt started is
 * followed from the start of its output, for as long as this one asks for the same in the same order.
 */
export const checkEnvironment = (spec: CheckEnvironmentSpec) =>
  Effect.gen(function* () {
    const { engine, environments } = spec
    const scope = yield* Effect.scope
    const checkouts = new Map<string, number>()
    let left = spec.left?.steps ?? []
    let made = Math.max(0, ...left.map(({ number }) => number))

    /** Follows a command of the Environment from the start of its output to its end. */
    const observed = (
      command: Effect.Effect<Command, EngineError>,
      options: Parameters<typeof observeCommand>[1] & { readonly name?: string | undefined } = {}
    ) =>
      observeCommand(options.name ?? 'sh', options, drain =>
        Effect.gen(function* () {
          let exitCode = 1

          yield* drain(
            engine.follow(yield* command).pipe(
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

    /** What one of Kitman's own commands prints; one that fails leaves the checks without an Environment they can use. */
    const succeeding = (command: Effect.Effect<Command, EngineError>) =>
      observed(command).pipe(
        Effect.timeoutOrElse({ duration: transferTimeout, orElse: () => Effect.succeed(timedOut) }),
        Effect.filterOrFail(
          ({ exitCode }) => exitCode === 0,
          ({ output }) => new CheckEnvironmentLost({ reason: output.trim().slice(-400) })
        ),
        Effect.map(({ output }) => output)
      )

    const signedNote = (environment: string, note: typeof Note.Type) => environments.sign(environment, encodeNote(note))

    const own = (environment: string, script: string, ...args: readonly string[]) =>
      succeeding(engine.run(environment, { command: ['sh', '-c', script, 'sh', ...args] }))

    /** Takes up a step the earlier attempt started, or starts it when that attempt did something else. */
    const begun = (
      environment: string,
      step: string,
      noted: Partial<typeof StepNote.Type>,
      spec: (at: { readonly number: number; readonly checkout: number }) => CommandSpec
    ) =>
      Effect.gen(function* () {
        const at = left.findIndex(started => started.step === step)
        const found = left[at]

        if (found !== undefined) {
          left = left.slice(at + 1)

          return found
        }

        const last = left.at(-1)
        left = []

        if (last?.processesId !== undefined && (!last.ended || last.reaped === true))
          yield* own(environment, reap, last.processesId)

        made += 1
        const place = { number: made, checkout: noted.checkout ?? made }
        const note = { ...noted, ...place, step }
        const command = yield* lost(engine.run(environment, { ...spec(place), note: signedNote(environment, note) }))

        return { ...note, command, ranMillis: undefined, ended: false, timedOut: false }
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
      if (spec.left !== undefined) return spec.left.environment
      const { making, digest } = yield* lost(makingOf(spec))
      const { id: workUnitId, ...work } = spec.work

      const id = yield* environments.using(
        workUnitId,
        lost(
          engine.create({
            runnerId: spec.runnerId,
            work: { kind: 'check', workUnitId, ...work },
            ...making
          })
        ).pipe(Effect.map(environment => environment.id))
      )

      yield* lost(engine.start(id))
      yield* bringLinkProbe(id)
      yield* bringRepository(id)

      yield* succeeding(
        engine.run(id, {
          command: ['true'],
          note: signedNote(id, { opened: spec.revisions, made: digest })
        })
      )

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

    const checks: CheckEnvironment = {
      checkOut: worktree =>
        Effect.gen(function* () {
          const environment = yield* opened
          const revision = (yield* gitAt(worktree)('rev-parse', 'HEAD')).trim()

          const { command, number } = yield* begun(environment, digestOf('checkout', revision), {}, place => ({
            command: ['sh', '-c', checkOut, 'sh', `${root}/git`, checkoutPath(place.checkout), revision]
          }))

          yield* succeeding(Effect.succeed(command))
          checkouts.set(worktree, number)
        }).pipe(preparing),
      // `preparing`: a run has no process on this machine for the Runner to find.
      run: (worktree, call) =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const environment = yield* opened
          const checkout = checkouts.get(worktree)

          if (checkout === undefined) return yield* Effect.die(`${worktree} has no checkout in the Environment`)
          const directory = path.relative(worktree, call.cwd)

          const started = yield* begun(
            environment,
            digestOf(
              'run',
              call.name,
              call.command,
              directory,
              Object.entries(call.inputs).toSorted(([a], [b]) => a.localeCompare(b))
            ),
            { checkout, processesId: call.processesId, reaped: call.reaped },
            place => ({
              command: [
                'sh',
                '-c',
                runScript,
                'sh',
                call.command,
                path.join(checkoutPath(place.checkout), directory),
                scratchPath(place.number),
                missingDirectoryOutput(directory)
              ],
              ...(call.name === undefined ? undefined : { name: call.name }),
              env: {
                ...call.env,
                KITMAN_RUN_FILES_DIR: `${scratchPath(place.number)}/files`,
                TMPDIR: `${scratchPath(place.number)}/tmp`
              }
            })
          )

          checkouts.set(worktree, started.checkout)
          const { number, processesId = call.processesId, ranMillis } = started
          const scratch = scratchPath(number)
          const command = Effect.succeed(started.command)
          const takenUpAt = yield* Clock.currentTimeMillis

          const limitMillis = Duration.toMillis(Duration.fromInputUnsafe(call.timeout))
          // How long it ran decides, not how long ago it started: it may have ended while no Runner followed it.
          const ranTooLong = started.timedOut || (started.ended && (ranMillis ?? 0) > limitMillis)
          const timeout = started.ended ? limitMillis : Math.max(0, limitMillis - (ranMillis ?? 0))

          const followed = observed(command, {
            name: call.name,
            onOutput: call.onOutput,
            stall:
              call.stall === undefined
                ? undefined
                : {
                    after: call.stall.after,
                    ...(call.stall.every === undefined ? undefined : { every: call.stall.every }),
                    cpuTime: own(environment, cpuTicks, processesId).pipe(
                      Effect.map(Number),
                      Effect.orElseSucceed(() => undefined)
                    )
                  }
          }).pipe(
            Effect.timeoutOrElse({
              duration: timeout,
              orElse: () =>
                Effect.as(
                  lost(
                    engine.run(environment, { command: ['true'], note: signedNote(environment, { timedOut: number }) })
                  ),
                  timedOut
                )
            })
          )

          const stoppedBefore = Effect.gen(function* () {
            yield* own(environment, reap, processesId)
            yield* observed(command, { onOutput: call.onOutput }).pipe(Effect.timeoutOption(transferTimeout))

            return timedOut
          })

          const ran = yield* ranTooLong ? stoppedBefore : followed

          const ranFor =
            ranMillis === undefined
              ? undefined
              : { ranMillis: ranMillis + (started.ended ? 0 : (yield* Clock.currentTimeMillis) - takenUpAt) }

          if (call.reaped) {
            yield* own(environment, reap, processesId)
            yield* copyFiles(environment, scratch, call.filesDir)
            // Its files stay for another attempt to copy, should this one end first.
            yield* own(environment, 'rm -rf "$1/tmp" "$1/listed" 2>/dev/null || :', scratch)
          }

          return { ...ran, ...ranFor }
        }).pipe(preparing)
    }

    return checks
  })
