import {
  environmentNetworkHosts,
  missingDirectoryOutput,
  type PushedImage,
  sha256Hex,
  type SizedWork
} from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { networkHostsOverlap } from '@kitman/core/network-host'
import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Equal from 'effect/Equal'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'
import * as SubscriptionRef from 'effect/SubscriptionRef'
import type { ChildProcessSpawner } from 'effect/process'
import { isKeepableCheckFile } from './check-files'
import { certificateVariables } from './certificate-trust'
import type { CheckEnvironments } from './check-environments'
import type { EnvironmentReports } from './environment-reports'
import {
  type CheckPostgres,
  checkPostgresContainer,
  CheckPostgresImage,
  checkPostgresReady,
  CheckPostgresUnavailable
} from './check-postgres-container'
import type { StallBound } from './check-stall'
import { applyPatch, type Git, gitAlone, gitAt, gitIn, lfsObjectsOf, packCommits } from './checkout-git'
import { preparing } from './checks-under-way'
import { type OutputSink, type ProcessResult, timedOut, timedOutAfter, withNotes } from './command'
import { refusedHostLine, refusedHostsSummary } from './egress/refusal'
import {
  CheckEnvironmentLost,
  CheckRanOutOfMemory,
  endedBy,
  environmentRoot,
  environmentShell,
  lost,
  type ObservedCommand,
  transferTimeout
} from './environment-shell'
import {
  type Command,
  type CommandSpec,
  type EngineValue,
  type Environment,
  type EnvironmentImage,
  type EnvironmentKind,
  type EnvironmentNetwork,
  type EnvironmentSpec,
  type EnvironmentWork,
  GiB
} from './environment/engine'
import type { EnvironmentSecrets } from './egress/policy'
import { type EnvironmentSecretRefusal, secretsNotInHeader, secretsPerhapsNotInHeader } from './egress/secret-refusals'
import type { EngineFiles } from './environment/engine-files'
import { defaultEnvironmentImage } from './environment/environment-image'
import { certificateSecret } from './environment/environment-builds'
import { environmentBundle } from './environment/environment-trust'
import { followSecrets, policyRetries } from './environment/follow-secrets'
import { setupCommandName, sizedWork } from './environment/reported-size'
import { RunningPostgres, type Snapshot, type SnapshotContent, snapshotIdentity } from './environment-snapshots'
import { type HelperScript, helperScriptPath } from './helper-scripts'
import type { ListedHosts } from './network-host-watch'
import {
  awaitDocker,
  type DockerNeed,
  imageFailure,
  type ProjectImage,
  projectImage,
  projectImageName,
  type ProjectImageRefused,
  refuseWithoutDocker
} from './project-image'
import { forcedInstall, type SetupStep } from './repository-conventions'
import { verificationBudget, type VerificationBudget } from './resource-budget'
import { workUnitVariable } from './step-processes'
import { tempDirectoryScoped } from './temp-directory'

export { CheckEnvironmentLost, CheckRanOutOfMemory }

/** What a command changed in its Environment is not in the Runner's worktree, which is as it was. */
export class ChangeNotBroughtBack extends Data.TaggedError('ChangeNotBroughtBack')<{ readonly reason: string }> {
  override get message() {
    return `What the command changed did not come back from its Environment: ${this.reason}`
  }
}

/** The checkout could not be made ready for a command to change, which did not run. */
export class ChangeNotStarted extends Data.TaggedError('ChangeNotStarted')<{ readonly reason: string }> {
  override get message() {
    return `The checkout could not be put back as its commit has it before the command: ${this.reason}`
  }
}

/** What the Environments made here are for. */
export const checkEnvironmentKinds = [
  'check',
  'measure',
  'command',
  'after_merge',
  'preparation'
] as const satisfies readonly EnvironmentKind[]

export type CheckEnvironmentKind = (typeof checkEnvironmentKinds)[number]

export type CheckEnvironmentWork =
  | {
      readonly kind: CheckEnvironmentKind
      readonly id: string
      readonly runId: string
      readonly repoBindingId: string
    }
  | {
      /** For a snapshot, which is for no one Work Unit. */
      readonly kind: 'preparation'
      readonly id?: undefined
      readonly repoBindingId: string
    }

const environmentWork = (work: CheckEnvironmentWork): EnvironmentWork => {
  const { id: workUnitId, ...rest } = work

  return workUnitId === undefined ? { ...rest, kind: 'preparation' } : { ...rest, workUnitId }
}

/** The snapshots an Environment may start from, instead of from its image. */
export type OfferedSnapshots = {
  /** One for an Environment like this, if there is one now. */
  readonly find: (like: EnvironmentLike) => Effect.Effect<Snapshot | undefined, never, HostServices>
  /** Has one replaced that no Environment starts from. */
  readonly refused: (
    snapshot: Snapshot,
    like: EnvironmentLike,
    reason: string
  ) => Effect.Effect<void, never, HostServices>
  /** Notes that an Environment started from one and made its first checkout there. */
  readonly used: (snapshot: Snapshot) => Effect.Effect<void>
  /** Notes that an Environment started from one and got no first checkout; one it keeps happening to is replaced. */
  readonly unusable: (
    snapshot: Snapshot,
    like: EnvironmentLike,
    reason: string
  ) => Effect.Effect<void, never, HostServices>
  /** Whether the first checkout is made of the snapshot's, with what `setup` left there. Each is a new one otherwise. */
  readonly withCheckout: boolean
}

export type EnvironmentLike = Pick<EnvironmentSpec, 'image' | 'cpus' | 'memory'>

/** Read as each Environment is made, for it may have been renewed since. */
export type RunnerCertificate = Effect.Effect<string, Error, FileSystem.FileSystem>

/** Where one Work Unit's checks or commands are made an Environment, and what it may use. */
export type CheckEnvironmentSpec = {
  readonly engine: EngineValue
  readonly runnerId: string
  readonly environments: CheckEnvironments
  /** Tells Kitman of the Environment a `project`'s image is built in. */
  readonly reports?: EnvironmentReports | undefined
  /** Called with each Environment that started. */
  readonly onStarted?: ((environment: string) => Effect.Effect<void>) | undefined
  /**
   * By digest, or an archive in the Engine's `images` directory; Kitman's own image by default. A `project`'s
   * Dockerfile is built in it.
   */
  readonly image?: EnvironmentImage | undefined
  readonly files: EngineFiles
  readonly work: CheckEnvironmentWork
  /** The certificate of the Runner's authority, in PEM, which every Environment but one for `preparation` trusts. */
  readonly certificate: RunnerCertificate
  /** What they may connect to whatever Kitman lists, and may not once it blocks it. */
  readonly network: Omit<Parameters<typeof environmentNetworkHosts>[0], 'blocked' | 'providerHosts'> & {
    /** Those that may have a private address. */
    readonly privateHosts?: readonly string[]
  }
  /** What Kitman lets them connect to besides, and what it blocks: a change applies from the next connection. */
  readonly listed: SubscriptionRef.SubscriptionRef<ListedHosts>
  readonly budget?: VerificationBudget | undefined
  /** How long the Environment's Docker may take to answer; 60 seconds by default. */
  readonly dockerReadyWithin?: Duration.Input | undefined
  readonly repository: CheckRepository
  /** The project's own image, which its checks run in instead of `image`. */
  readonly project?: ProjectImage | undefined
  /** None for an Environment that has to start from its image. */
  readonly startsFrom?: OfferedSnapshots | undefined
  /** For a later attempt to carry on with them; none for work that starts over. */
  readonly revisions?: CheckRevisions | undefined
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

/** What of a repository its checks need: `commits`, and `branches` of its origin. */
export type CheckRepository = {
  /** The Runner's clone, which may hold other Runs' work too. */
  readonly clone: string
  readonly commits: readonly string[]
  /** The directory on this machine to pack it in, which has room for repositories. */
  readonly directory: string
  /** The first is the origin's default branch. */
  readonly branches: readonly [string, ...string[]]
}

/** What the checks need of `clone` to check the commits `worktrees` are at now, which may be removed after this. */
export const checkRepository = ({
  clone,
  worktrees,
  branches
}: Pick<CheckRepository, 'clone' | 'branches'> & { readonly worktrees: readonly [string, ...string[]] }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path

    const commits = yield* Effect.forEach(worktrees, worktree =>
      Effect.map(gitAt(worktree)('rev-parse', 'HEAD'), said => said.trim())
    )

    return { clone, commits, directory: path.dirname(worktrees[0]), branches } satisfies CheckRepository
  })

/** One script of a Work Unit, run in a checkout as the Runner's other sandboxes run it. */
export type EnvironmentCall = {
  readonly command: string
  /** A directory of the Runner's worktree, which stands for the same one in the Environment's checkout. */
  readonly cwd: string
  /** Its size is measured under this. */
  readonly name?: string | undefined
  readonly env: Readonly<Record<string, string>>
  /** The part of `env` that belongs to the script. The rest is its Runner's and may differ in another attempt. */
  readonly inputs: Readonly<Record<string, string>>
  /** Waits for the Environment's Docker first, and removes what the script leaves in it. */
  readonly usesDocker: boolean
  /** Marks the script's processes; with `reaped`, what is left of them is stopped once it ends. */
  readonly processesId: string
  readonly reaped: boolean
  /** The directory on this machine that gets the files it leaves in `KITMAN_RUN_FILES_DIR`. */
  readonly filesDir: string
  /** Names of files there, each by the variable that has its path. */
  readonly fileVariables?: Readonly<Record<string, string>> | undefined
  /** Files to place in the Environment before the script runs, by file name. */
  readonly inputFiles?: Readonly<Record<string, string>> | undefined
  readonly timeout: Duration.Input
  readonly onOutput?: OutputSink | undefined
  readonly stall?: StallBound | undefined
  /** The Secrets whose references `env` holds, which Egress swaps while the script runs, as each change has them. */
  readonly secrets?: SubscriptionRef.SubscriptionRef<EnvironmentSecrets> | undefined
  /** The files of a Docker configuration directory that this script alone uses, by their path in it. */
  readonly dockerConfig?: Readonly<Record<string, string>> | undefined
}

/** What tells a script where it leaves its files, with a path of its own for each of `names`. */
export const runFileVariables = (directory: string, names: Readonly<Record<string, string>> = {}) => ({
  ...Object.fromEntries(Object.entries(names).map(([variable, name]) => [variable, `${directory}/${name}`])),
  KITMAN_RUN_FILES_DIR: directory
})

const root = environmentRoot

/** The ids Docker lists of each of `dockerKinds`; `null` for a kind it did not list. */
const DockerHeld = Schema.Array(Schema.NullOr(Schema.Array(Schema.String)))

/** What a checkout, Postgres or script of the checks is noted as in its Environment. */
const StepNote = Schema.Struct({
  /** Says what it does: an attempt that would do the same takes it as its own. */
  step: Schema.String,
  /** Of its directory, and never used twice. */
  number: Schema.Int,
  /** The number of the checkout a script runs in; the step's own for any other. */
  checkout: Schema.Int,
  processesId: Schema.optionalKey(Schema.String),
  reaped: Schema.optionalKey(Schema.Boolean),
  /** When a script began, in milliseconds since the epoch. */
  startedAt: Schema.optionalKey(Schema.Finite),
  /** The run of Egress a script began under; none when no Egress answered. */
  egressStart: Schema.optionalKey(Schema.String),
  /** What the Environment's Docker held as a script that uses it began. */
  dockerHeld: Schema.optionalKey(DockerHeld),
  /** The Postgres the step started. */
  postgres: Schema.optionalKey(RunningPostgres)
})

/** What the snapshot an Environment started from had ready for its checks. */
const Prepared = Schema.Struct({ postgres: Schema.optionalKey(RunningPostgres) })

const Note = Schema.Union([
  StepNote,
  /** The Environment has all the checks need. */
  Schema.Struct({ opened: CheckRevisions, made: Schema.String, prepared: Schema.optionalKey(Prepared) }),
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
  readonly prepared?: typeof Prepared.Type | undefined
  /** In the order they started. */
  readonly steps: readonly LeftStep[]
}

/** How often Egress is asked whether a script sent a Secret where it cannot be swapped. */
const refusalsEvery = '1 second'

/** Whether `refusal` was surely of a connection to its Secret's own host, which stops and fails the work. */
const isNotInHeader = ({ reason, host }: EnvironmentSecretRefusal) =>
  reason === 'secret_not_in_header' && host !== undefined

const digestOf = (...parts: readonly unknown[]) => sha256Hex(encodeUnknownJsonStringSync(parts))

const checkoutPath = (number: number) => `${root}/checkout-${number}` as const

const scratchPath = (number: number) => `${root}/run-${number}` as const

const gibibyte = 1024 ** 3

/** Each check has the whole of what one Verification may use; smolvm takes whole processors and whole GiB. */
const environmentSize = (budget: VerificationBudget = verificationBudget({ computeConcurrency: 1 })) => ({
  cpus: Math.ceil(budget.cpuCores),
  memory: GiB.make(Math.min(1024, Math.max(2, Math.ceil(budget.memoryMaxBytes / gibibyte))))
})

/** The memory an Environment made with `budget` has. */
export const environmentMemoryMibOf = (budget: VerificationBudget) => environmentSize(budget).memory * 1024

/** What an Environment for `spec` may connect to by Kitman's newest list. */
const networkNow = ({ network, listed }: Pick<CheckEnvironmentSpec, 'network' | 'listed'>) =>
  Effect.map(SubscriptionRef.get(listed), ({ allowed, blocked }): EnvironmentNetwork => {
    const { privateHosts = [], ...reached } = network

    return {
      allowed: environmentNetworkHosts({
        ...reached,
        providerHosts: [],
        hosts: [...(reached.hosts ?? []), ...allowed],
        blocked: blocked.map(({ host }) => host)
      }),
      ...(privateHosts.length === 0 ? undefined : { privateHosts }),
      blocked
    }
  })

/** What an Environment for these checks is made of; `digest` names it without a build of the project's image. */
const makingOf = (
  spec: Pick<CheckEnvironmentSpec, 'image' | 'files' | 'budget' | 'project'>,
  network: EnvironmentNetwork
) =>
  Effect.gen(function* () {
    const { allowed, privateHosts = [], blocked } = network
    const size = environmentSize(spec.budget)

    const defaultImage = yield* Effect.cached(
      spec.image === undefined ? defaultEnvironmentImage(spec.files) : Effect.succeed(spec.image)
    )

    return {
      defaultImage: lost(defaultImage),
      size,
      digest: digestOf(
        spec.project === undefined ? yield* defaultImage : projectImageName(spec.project),
        size.cpus,
        size.memory,
        // The commands' variables name it, so none may carry on in an Environment without it.
        environmentBundle,
        // Its Docker builds are offered it from the start, or not at all.
        certificateSecret,
        allowed.toSorted(),
        privateHosts.toSorted(),
        blocked.map(({ host, level }) => `${host} ${level}`).toSorted()
      )
    }
  })

const commonDirOf = (clone: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path

    return path.resolve(clone, (yield* gitIn(clone)('rev-parse', '--git-common-dir')).trim())
  })

/** The Git LFS objects of the commits the checks are at that the Runner's clone holds, and where it has them. */
export const lfsObjectsHeld = ({ clone, commits }: CheckRepository) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const store = path.join(yield* commonDirOf(clone), 'lfs', 'objects')

    // Without Git LFS on this machine the worktrees hold its pointers too.
    const named = yield* Effect.forEach(commits, commit => lfsObjectsOf(clone, commit))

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
export const packRepository = (
  { clone, commits, branches }: CheckRepository,
  lfsObjects: LfsObjects,
  directory: string,
  /** A commit whose history is there already. */
  from: string | undefined
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const inClone = (...args: Parameters<Git>) => Effect.map(gitIn(clone)(...args), said => said.trim())

    const git = gitAlone.with({
      env: {
        GIT_DIR: directory,
        // A ref may name a commit that is only where the rest of the history is.
        GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(yield* commonDirOf(clone), 'objects')
      }
    })

    const format = yield* inClone('rev-parse', '--show-object-format')

    const refs = yield* Effect.forEach([...new Set(branches)], branch =>
      inClone('rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`).pipe(
        Effect.map(commit => [{ name: `refs/remotes/origin/${branch}`, commit }]),
        Effect.orElseSucceed(() => [])
      )
    ).pipe(Effect.map(found => found.flat()))

    yield* gitAlone('init', '--quiet', '--bare', '--template=', `--object-format=${format}`, directory)

    const known =
      from !== undefined &&
      Option.isSome(yield* Effect.option(inClone('rev-parse', '--verify', '--quiet', `${from}^{commit}`)))

    yield* packCommits(
      clone,
      [...commits, ...refs.map(({ commit }) => commit), ...(known ? [`^${from}`] : [])],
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

/** Puts the files git tracks back as the commit $revision has them. */
const resetHard = `GIT_LFS_SKIP_SMUDGE=1 git reset --quiet --hard "$revision"
if [ -d .git/lfs ]; then git lfs checkout >/dev/null; fi`

/** Adds what the repository $1 has to $2, which gets its refs. */
export const addRepository = `set -e
cp -alf "$1/objects/." "$2/objects/"
if [ -d "$1/lfs" ]; then
  mkdir -p "$2/lfs"
  cp -alf "$1/lfs/." "$2/lfs/"
fi
rm -rf "$1/objects" "$1/lfs"
find "$2" -mindepth 1 -maxdepth 1 ! -name objects ! -name lfs -exec rm -rf {} +
mv "$1"/* "$2/"
rmdir "$1"`

/** Puts the checkout $1 back as the commit $2 has it, but for what git ignores there. */
const cleanCheckout = `set -e
revision=$2
cd "$1"
${resetHard}
git clean -ffdq`

/**
 * Makes the checkout $2 of the commit $3 with a repository of its own, whose objects are links to those of $1: git
 * replaces an object's file and never writes in it. One a snapshot has is moved to that commit, and keeps what git
 * ignores there; its index saves reading each file that stays the same.
 */
export const checkOut = `set -e
revision=$3 prepared=
if [ -d "$2/.git" ]; then
  prepared=yes
  mv "$2/.git/index" "$2.index"
  rm -rf "$2/.git"
fi
mkdir -p "$2/.git"
for entry in "$1"/*; do
  case "\${entry##*/}" in
    objects | lfs) cp -al "$entry" "$2/.git/" ;;
    *) cp -a "$entry" "$2/.git/" ;;
  esac
done
cd "$2"
git update-ref --no-deref HEAD "$revision"
if [ -n "$prepared" ]; then mv "$2.index" .git/index; fi
${resetHard}
if [ -n "$prepared" ]; then git clean -ffdq; fi`

/** The most of a change that is brought back. */
export const largestPatch = 100 * 1024 * 1024

/**
 * Git over the files of the checkout $1 with the repository $3 and an index in $4, which nothing a command does to its
 * own repository changes.
 */
const changeGit = `checkout=$1 revision=$2 repository=$3 change=$4
cd "$checkout"
change_git() { GIT_DIR=$repository GIT_WORK_TREE=$checkout GIT_INDEX_FILE=$change/index git "$@"; }
untracked() { change_git ls-files -z --others --exclude-standard >"$change/untracked"; LC_ALL=C sort -z "$change/untracked"; }`

/** Puts back what git tracks and notes what else is there. */
const startChange = `set -e
${changeGit}
${resetHard}
mkdir "$change"
cp -p .git/index "$change/index"
change_git ls-files -z --stage >"$change/entries"
untracked >"$change/before"`

/**
 * Writes what changed since as a patch to $4/patch, and prints its size. Without what was there before, what git
 * ignores, and repositories nested in the checkout, whose names end in a slash. A submodule is at the commit the
 * command staged for it, if any, and is gone when its directory is. `git add` would move one to the commit checked out
 * in it. A file is gone when something git holds nothing of, such as a FIFO, is in its place, as `git add` refuses it.
 */
export const writeChange = `set -e
${changeGit}
GIT_DIR=$checkout/.git git ls-files -z --stage >"$change/staged" 2>/dev/null || cp "$change/entries" "$change/staged"
submodules() { LC_ALL=C grep -az '^160000 [0-9a-f]* 0' || :; }
submodules_as_staged() {
  {
    change_git ls-files -z --stage | submodules | LC_ALL=C sed -z 's/^160000/0/'
    submodules <"$change/staged" | xargs -0r sh -c '
      for entry; do
        path=\${entry#*"$0"}
        if [ -d "$path" ] && [ "$(realpath -- "$path")" = "$(pwd -P)/$path" ]; then printf "%s\\0" "$entry"; fi
      done' "$(printf '\\t')"
  } >"$change/submodules"
  change_git update-index -z --index-info <"$change/submodules"
}
submodules_as_staged
change_git ls-files -z | xargs -0r sh -c '
  for path; do
    if [ -e "$path" ] && ! [ -L "$path" ] && ! [ -f "$path" ] && ! [ -d "$path" ]; then printf "%s\\0" "$path"; fi
  done' sh | change_git update-index -z --force-remove --stdin
untracked >"$change/after"
{
  printf '.\\0'
  { LC_ALL=C comm -z -12 "$change/before" "$change/after"; LC_ALL=C grep -az '/$' "$change/after" || :; } |
    LC_ALL=C sed -z 's|^|:(top,exclude,literal)|'
} >"$change/paths"
change_git add --all --pathspec-from-file="$change/paths" --pathspec-file-nul
submodules_as_staged
tree=$(change_git write-tree)
change_git diff-tree -r -p --binary --full-index --no-renames --no-ext-diff --no-textconv --submodule=short \\
  --ignore-submodules=none \\
  "$revision" "$tree" >"$change/patch"
stat -c %s "$change/patch"`

/** Runs the script $1 in $2, with directories of its own in $3; $4 is what to say when the checkout has no $2. */
const runScript = `mkdir -p "$3/files" "$3/tmp" || exit 1
cd -- "$2" 2>/dev/null || { printf %s "$4"; exit 127; }
exec sh -c "$1"`

/** Where the script that is given one has its Docker configuration. */
const dockerConfigPath = `${environmentRoot}/docker-config`

/** Where files given to a script before it runs are placed. */
const inputFilesPath = `${environmentRoot}/input-files`

/** Makes the directory $1 of the files that follow, each as its path and what it holds. */
const writeFiles = `set -e
umask 077
directory=$1
shift
rm -rf "$directory"
while [ $# -gt 0 ]; do
  mkdir -p "$(dirname -- "$directory/$1")"
  printf %s "$2" >"$directory/$1"
  shift 2
done`

/** Prints the numbers of the processes that `$1`, a Work Unit's or check's id, started. */
const markedProcesses = `marked() {
  grep -lzE "^${workUnitVariable}=(.*:)?$1(:.*)?$" /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3
}`

/**
 * Looks in `/proc` at the processes `$2`: prints `left <pid>` for one that `$1` started, and `hidden <pid>` for one that
 * showed no environment though it may have one, as while it starts a program or ends. What marks a process and whether
 * it showed anything come from one read of its environment, as it may start another program before a second.
 * One that wrote its title over its environment, as Postgres does, shows empty lines and is not hidden.
 * In its `stat`, `start_code` ($24) is 0 until its environment, from $48 to $49, is in place; 0x200000 in $7 is a kernel
 * thread. Each entry becomes one line, as a process's name and its variables may hold newlines, and `uniq` leaves one
 * of the thousands of empty lines a title can make.
 */
const lookAtProcesses = `look() {
  LC_ALL=C grep -azH '' $(printf '%s/environ ' $2) $(printf '%s/stat ' $2) 2>/dev/null | tr '\\0\\n' '\\n ' | LC_ALL=C uniq |
    LC_ALL=C awk -v mark="^[0-9]+/environ:${workUnitVariable}=(.*:)?$1(:.*)?$" '
    { pid = $0 + 0 }
    /^[0-9]+[/]environ:/ {
      shown[pid] = 1
      if ($0 ~ mark) print "left", pid
      next
    }
    {
      sub(/^.*[)] /, "")
      ended = $1 ~ /[ZX]/
      kernel = int($7 / 2097152) % 2
      bare = $24 != 0 && $48 == $49
      if (!(pid in shown) && !ended && !kernel && !bare) print "hidden", pid
    }'
}`

/**
 * Stops what `$1` left running: with SIGTERM, then after 10 seconds with SIGKILL. Only what ran at the first look gets
 * SIGTERM, as what starts later may be the cleanup of a process that got it.
 */
const reap = `${lookAtProcesses}
cd /proc || exit 1
i=0
while :; do
  seen=$(look "$1" "$(echo [0-9]*)")
  left=$(echo "$seen" | sed -n 's/^left //p')
  hidden=$(echo "$seen" | sed -n 's/^hidden //p')
  [ -n "$left$hidden" ] || break
  [ $i -gt 0 ] || unasked=" $(echo $left $hidden) "
  for pid in $left; do
    case $unasked in *" $pid "*) ;; *) continue ;; esac
    kill -TERM "$pid" 2>/dev/null
    unasked="\${unasked%% $pid *} \${unasked#* $pid }"
  done
  if [ $i -ge 100 ] && [ -n "$left" ]; then kill -KILL $left 2>/dev/null; fi
  [ $i -lt 120 ] || break
  i=$((i + 1))
  sleep 0.1
done`

/** Leaves Docker nothing but its images, wherever there is one. */
const keepOnlyImages = `{
  held=$(docker ps --all --quiet --no-trunc)
  [ -z "$held" ] || docker rm --force --volumes $held
  docker network prune --force
  docker volume prune --all --force
} >/dev/null 2>&1 || :`

/** Adds up the CPU ticks of what `$1` started and of every container in the Environment's Docker but those of `$2`. */
const cpuTicks = `${markedProcesses}
{ marked "$1"; grep '::/docker/' /proc/[0-9]*/cgroup 2>/dev/null | grep -vF "$2" | cut -d/ -f3; } | sort -u | while read -r pid; do
  sed 's/^.*) //' "/proc/$pid/stat" 2>/dev/null
done | awk '{ used += $12 + $13 + $14 + $15 } END { print used + 0 }'`

/** What `cpuTicks` leaves out: the lines of cgroups that name one of `ids`. */
const containersOf = (...ids: readonly (string | undefined)[]) => ids.map(id => `/docker/${id ?? 'none'}`).join('\n')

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

/** How long a command may take to say how it ended once it was stopped. */
const stoppedCommandTime = '10 seconds'

/** Past the end of any output, so that only how a command ended is read. */
const pastOutput = 2 ** 40

/** How long a snapshot's Postgres may take to answer before a new one is started instead. */
const sparePostgresTime = '10 seconds'

/** Go's words for a connection that Egress closed, by the host it was for. */
const refusedConnection = /"https?:\/\/([^/"\s:]+)[^"\s]*": (?:read tcp \S+: read: connection reset by peer|EOF)/gu

/** Docker's words around the answer Egress gave it in a registry's place. */
const answeredRefusal =
  /(?:denied: |403 response body.*)Kitman refused the connection to ([^\s:]+): |unexpected status from [A-Z]+ request to https?:\/\/([^/"\s:]+)\S*: 403 Forbidden/gu

/** Names the registries Docker could not pull from because they are not among `hosts`; `undefined` without any. */
export const refusedPull = (output: string, hosts: readonly string[]) => {
  const named = [...output.matchAll(refusedConnection), ...output.matchAll(answeredRefusal)].flatMap(
    ([, host, requested]) => host ?? requested ?? []
  )

  const refused = [...new Set(named)].filter(host => !hosts.some(listed => networkHostsOverlap(listed, host)))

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

/** The Environment of one Work Unit's checks or commands. */
export type CheckEnvironment = {
  /**
   * Checks out anew, in the Environment, the commit a `worktree` of the Runner is at. When the first checkout fails in
   * one that started from a snapshot, it is made in one that starts from the image instead.
   */
  readonly checkOut: (worktree: string) => Effect.Effect<void, CheckEnvironmentFailure, HostServices>
  /**
   * Leaves an Environment that started from a snapshot for one made from the image, which has no checkout yet. False,
   * and nothing changes, when it started from none.
   */
  readonly leaveSnapshot: Effect.Effect<boolean, CheckEnvironmentFailure, HostServices>
  /** Saves the Environment to a `file` for others to start from, once `setup` ran in its only checkout. */
  readonly save: (
    file: string,
    services: { readonly postgres: boolean }
  ) => Effect.Effect<SnapshotContent, CheckPostgresUnavailable | CheckEnvironmentFailure, HostServices>
  /** Refuses a check that needs Docker before any starts, in a project's own image without one. */
  readonly refuseWithoutDocker: (
    checks: readonly DockerNeed[]
  ) => Effect.Effect<void, CheckEnvironmentFailure, HostServices>
  /** Runs a script in the checkout last made of `worktree`. */
  readonly run: (
    worktree: string,
    call: EnvironmentCall
  ) => Effect.Effect<EnvironmentResult, CheckEnvironmentFailure, HostServices>
  /**
   * Puts the files git tracks in the checkout last made of `worktree` back as its commit has them. What is there now
   * and git does not track is no part of the change `bringChange` brings.
   */
  readonly startChange: (
    worktree: string
  ) => Effect.Effect<void, CheckEnvironmentFailure | ChangeNotStarted, HostServices>
  /**
   * Gives `worktree`, which has to be as its HEAD has it, what has changed in its checkout since `startChange`, without
   * what git ignores.
   */
  readonly bringChange: (
    worktree: string
  ) => Effect.Effect<void, CheckEnvironmentFailure | ChangeNotBroughtBack, HostServices>
  /** A Postgres of its own for the checkout `id`, in the Environment's Docker until the scope closes. */
  readonly postgres: (
    id: string
  ) => Effect.Effect<CheckPostgres, CheckPostgresUnavailable | CheckEnvironmentFailure, HostServices | Scope.Scope>
}

export type EnvironmentResult = ProcessResult & {
  /** How long it ran in all, when an earlier attempt started it. */
  readonly ranMillis?: number
  /** What a script with a `dockerConfig` pushed, as Egress saw it. */
  readonly pushedImages?: readonly PushedImage[]
}

type HostError = Effect.Error<ReturnType<typeof gitAlone>>

type CheckEnvironmentFailure = CheckEnvironmentLost | CheckRanOutOfMemory | ProjectImageRefused | HostError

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
    let prepared: typeof Prepared.Type | undefined
    const steps: LeftStep[] = []

    for (const { command, note, ranMillis, exit } of yield* engine.noted(environment)) {
      const read = Option.getOrUndefined(decodeNote(environments.signed(environment, note)))

      if (read === undefined) return undefined

      if ('opened' in read) {
        if (exit?.exitCode !== 0 || read.made !== made) return undefined
        revisions = read.opened
        prepared = read.prepared
      } else if ('timedOut' in read) {
        const at = steps.findIndex(({ number }) => number === read.timedOut)
        const step = steps[at]

        if (step !== undefined) steps[at] = { ...step, timedOut: true }
      } else {
        if (read.number !== steps.length + 1) return undefined
        steps.push({ ...read, command, ranMillis, ended: exit !== undefined, timedOut: false })
      }
    }

    return revisions === undefined ? undefined : { environment, revisions, prepared, steps }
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
  spec: Pick<
    CheckEnvironmentSpec,
    'engine' | 'environments' | 'image' | 'files' | 'network' | 'listed' | 'budget' | 'project'
  > & {
    readonly workUnitId: string
  }
) =>
  Effect.gen(function* () {
    const found = yield* spec.environments.leftBy(spec.workUnitId)

    if (found.length === 0) return undefined
    const { digest } = yield* makingOf(spec, yield* networkNow(spec))
    let taken: LeftChecks | undefined

    for (const { id, state } of found) {
      const left = taken === undefined && state === 'running' ? yield* leftIn(spec, id, digest) : undefined

      if (left === undefined) yield* spec.environments.remove(id)
      else taken = left
    }

    return taken
  }).pipe(lost)

/**
 * An Environment for one Work Unit's checks or commands, made for its first checkout and deleted with the scope.
 * Whatever ends it before that is a `CheckEnvironmentLost`, but for a fault of the project's own image.
 * In one an earlier attempt at a Verification left, what that attempt started is followed from the start of its output,
 * for as long as this one asks for the same in the same order.
 */
export const checkEnvironment = (spec: CheckEnvironmentSpec) =>
  Effect.gen(function* () {
    const { engine, environments, project } = spec
    const scope = yield* Effect.scope
    const checkouts = new Map<string, { readonly number: number; readonly revision: string }>()
    const shell = environmentShell(engine)

    const {
      observed,
      executed,
      succeeding,
      own,
      ownOr,
      egressStart,
      unlessEgressStopped,
      unlessEgressStoppedSince,
      bringDirectory
    } = shell

    const network = networkNow(spec)
    // What is prepared holds no Secret, and a snapshot would keep the certificate past its renewal.
    const isTrusting = spec.work.kind !== 'preparation'
    const dockerReadyWithin = spec.dockerReadyWithin ?? '60 seconds'
    let left = spec.left?.steps ?? []
    let made = Math.max(0, ...left.map(({ number }) => number))
    let prepared = spec.left?.prepared

    /** The snapshot's Postgres, until a checkout takes it. */
    let sparePostgres = left.some(step => step.postgres !== undefined && step.postgres.id === prepared?.postgres?.id)
      ? undefined
      : prepared?.postgres

    /** The snapshot it started from, until the first checkout there is made. */
    let untried:
      | {
          readonly used: Effect.Effect<void>
          readonly unusable: (reason: string) => Effect.Effect<void, never, HostServices>
        }
      | undefined

    /** The names of the Git LFS objects its repository has. */
    let lfsObjectNames: readonly string[] = []
    /** The image and size the Environment was created with, persisted in a snapshot's `about.json`. */
    let savedLike: EnvironmentLike | undefined
    /** Marks of scripts whose processes were let run on. */
    const unreaped = new Set<string>()
    let postgresId: string | undefined
    /** The Environment last made or taken up. */
    let latest = spec.left?.environment
    /** One an earlier attempt started, which may be gone. */
    let takenPostgres: string | undefined
    /** Whether Egress may still swap what an earlier attempt's script held. */
    let mayHoldSecrets = spec.left !== undefined

    /** What runs as `name`, when it is run again with more memory once it runs out of that. */
    const runAgainWithMore = (name: string | undefined): SizedWork | undefined => {
      switch (spec.work.kind) {
        case 'preparation':
          return undefined
        case 'after_merge':
          return { kind: 'after_merge' }
        default:
          return sizedWork({ work: spec.work, name }) ?? { kind: 'setup' }
      }
    }

    const setupWork = runAgainWithMore(setupCommandName)

    const ranOutOfMemory = (work: SizedWork, images: readonly PushedImage[] = []) =>
      new CheckRanOutOfMemory({
        work,
        memoryMib: environmentSize(spec.budget).memory * 1024,
        ...(images.length === 0 ? undefined : { images })
      })

    const vmRanOutOfMemory = Effect.suspend(() =>
      latest === undefined
        ? Effect.succeed(false)
        : Effect.map(environments.vmLoss(latest), loss => loss === 'out_of_memory')
    )

    /** Has a VM that the machine ended for memory while `running` be that, and no lost Environment. */
    const unlessVmRanOutOfMemory =
      (work: SizedWork | undefined, pushed: Effect.Effect<readonly PushedImage[]> = Effect.succeed([])) =>
      <A, E, R>(running: Effect.Effect<A, E, R>) =>
        Effect.tapError(running, error =>
          Effect.gen(function* () {
            if (!(error instanceof CheckEnvironmentLost) || error.engineAway === true) return

            if (work !== undefined && (yield* vmRanOutOfMemory)) return yield* ranOutOfMemory(work, yield* pushed)
          })
        )

    /** The images what ran with `dockerConfig` pushed, as Egress saw it. */
    const imagesPushed = (dockerConfig: EnvironmentCall['dockerConfig']): Effect.Effect<readonly PushedImage[]> =>
      Effect.suspend(() =>
        dockerConfig === undefined || latest === undefined
          ? Effect.succeed([])
          : engine.pushedImages(latest).pipe(
              // The images are pushed whether or not Kitman learns of them.
              Effect.tapError(({ message }) =>
                Effect.logWarning('pushed_images_not_read', { environment: latest, reason: message })
              ),
              Effect.orElseSucceed(() => [])
            )
      )

    const refusedPullNow = (output: string) =>
      Effect.map(network, ({ allowed, privateHosts = [] }) => refusedPull(output, [...allowed, ...privateHosts]))

    /** The hosts the Environment was refused since `startedAt`. */
    const refusedHostsSince = (environment: string, startedAt: number) =>
      engine.refusedHosts(environment).pipe(
        Effect.map(refused => refused.filter(({ at }) => at >= startedAt)),
        Effect.catch(({ message }) =>
          Effect.as(Effect.logWarning('refused_hosts_unread', { environment, reason: message }), [])
        )
      )

    /** Holds the Environment, which has `applied`, to each new list, trying the newest again until it is taken. */
    const followNetwork = (environment: string, applied: EnvironmentNetwork) => {
      let held = applied

      const applyNewest = Effect.gen(function* () {
        const newest = yield* network

        if (Equal.equals(newest, held)) return
        yield* engine.setNetwork(environment, newest)
        held = newest
      })

      return Stream.runForEach(SubscriptionRef.changes(spec.listed), () =>
        applyNewest.pipe(
          Effect.tapError(({ message }) =>
            Effect.logWarning('check_environment_network_not_changed', { environment, reason: message })
          ),
          Effect.retry({ while: ({ _tag }) => _tag !== 'EnvironmentLost', schedule: policyRetries })
        )
      ).pipe(Effect.ignore)
    }

    const giveSecrets = (environment: string, secrets: EnvironmentSecrets) =>
      Effect.suspend(() => {
        const isHolding = Object.keys(secrets).length > 0

        if (!isHolding && !mayHoldSecrets) return Effect.void

        return lost(engine.setSecrets(environment, secrets)).pipe(
          Effect.tap(() => Effect.sync(() => (mayHoldSecrets = isHolding)))
        )
      })

    /** What Egress refused of a script that began at `since` because of a Secret, by `until` if that is over. */
    const refusedSince = (environment: string, since: number, until = Infinity) =>
      engine.secretRefusals(environment).pipe(
        Effect.map(refusals => refusals.filter(({ firstAt, lastAt }) => lastAt >= since && firstAt <= until)),
        Effect.orElseSucceed(() => [])
      )

    const signedNote = (environment: string, note: typeof Note.Type) => environments.sign(environment, encodeNote(note))

    /**
     * Takes up a step the earlier attempt started, or starts it when that attempt did something else, once `prepared`
     * gives what to note of it.
     */
    const begun = <E, R>(
      environment: string,
      step: string,
      prepared: Effect.Effect<Partial<typeof StepNote.Type>, E, R>,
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

        if (last?.dockerHeld !== undefined) yield* emptyDocker(environment, last.dockerHeld)

        const noted = yield* prepared
        made += 1
        const place = { number: made, checkout: noted.checkout ?? made }
        const note: typeof StepNote.Type = { ...noted, ...place, step }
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

    /** Brings what the checks need of the repository, but for what a snapshot has of it already. */
    const bringRepository = (environment: string, lfsObjects: LfsObjects, snapshot?: Snapshot) =>
      Effect.gen(function* () {
        const path = yield* Path.Path

        const directory = yield* tempDirectoryScoped(yield* FileSystem.FileSystem, {
          directory: spec.repository.directory,
          prefix: 'kitman-check-git-'
        })

        const git = path.join(directory, 'git')
        const lacked = lfsObjects.filter(({ name }) => snapshot?.lfsObjects.includes(name) !== true)
        yield* packRepository(spec.repository, lacked, git, snapshot?.revision)
        const broughtAs = snapshot === undefined ? 'git' : 'newer'
        // Git LFS's objects are links.
        yield* bringDirectory(environment, git, broughtAs, ['--dereference'])

        if (snapshot !== undefined) yield* own(environment, addRepository, `${root}/newer`, `${root}/git`)
      }).pipe(Effect.scoped)

    const carriedOn = (environment: string) =>
      Effect.gen(function* () {
        const newest = yield* network
        // The list may have changed while no Runner followed it.
        yield* lost(engine.setNetwork(environment, newest))
        yield* environments.carryOn(environment)
        yield* Effect.forkScoped(followNetwork(environment, newest))

        return environment
      })

    /** Whether what ended an Environment says nothing of the snapshot it started from. */
    const isNotTheSnapshots = (error: CheckEnvironmentLost) =>
      Effect.gen(function* () {
        if (error.engineAway === true || (yield* egressStart) === undefined) return true

        return setupWork !== undefined && (yield* vmRanOutOfMemory)
      })

    /** Makes one, from a snapshot when `startsFrom` has one for it. */
    const newlyMade = (startsFrom: OfferedSnapshots | undefined) =>
      Effect.gen(function* () {
        const newest = yield* network
        const { defaultImage, size, digest } = yield* lost(makingOf(spec, newest))
        const { runnerId } = spec
        const work = environmentWork(spec.work)
        const lfsObjects = yield* lfsObjectsHeld(spec.repository)
        lfsObjectNames = lfsObjects.map(({ name }) => name)
        const certificate = isTrusting ? yield* lost(spec.certificate) : undefined

        const { image, check } =
          project === undefined || spec.work.id === undefined
            ? { image: yield* defaultImage, check: () => Effect.void }
            : yield* projectImage({
                engine,
                environments,
                reports: spec.reports,
                shell,
                files: spec.files,
                project,
                needsGitLfs: lfsObjects.length > 0,
                builder: Effect.map(defaultImage, builder => ({ runnerId, image: builder, ...size })),
                network: newest,
                followNetwork,
                work: spec.work
              })

        const like = { image, ...size }
        savedLike = like
        const { onStarted = () => Effect.void } = spec

        const using = <E, R>(made: Effect.Effect<Environment, E, R>) =>
          environments
            .using(
              { workUnitId: spec.work.id, kind: spec.work.kind },
              Effect.map(made, environment => environment.id)
            )
            .pipe(
              Effect.tap(environment => {
                latest = environment

                return Effect.forkScoped(followNetwork(environment, newest))
              })
            )

        const readied = (environment: string, from?: Snapshot) =>
          Effect.gen(function* () {
            yield* check(environment)

            if (certificate !== undefined) yield* lost(engine.trust(environment, certificate))
            yield* bringLinkProbe(environment)
            yield* bringRepository(environment, lfsObjects, from)

            return environment
          })

        /** Undefined for a snapshot the checks cannot start from; one the Engine refuses is replaced. */
        const fromSnapshot = (snapshot: Snapshot, offered: OfferedSnapshots) => {
          let restored: string | undefined
          let isStarted = false

          return Effect.gen(function* () {
            restored = yield* using(lost(engine.restore(snapshot.file, { runnerId, work, network: newest })))
            yield* lost(engine.start(restored))
            yield* onStarted(restored)
            isStarted = true
            yield* readied(restored, snapshot)

            prepared = snapshot.postgres === undefined ? {} : { postgres: snapshot.postgres }
            sparePostgres = snapshot.postgres

            // The snapshot's checkout has the first number.
            if (!offered.withCheckout) made = 1
            untried = {
              used: offered.used(snapshot),
              unusable: reason => offered.unusable(snapshot, like, reason)
            }

            return restored
          }).pipe(
            Effect.catchTag('CheckEnvironmentLost', error =>
              Effect.gen(function* () {
                if (yield* isNotTheSnapshots(error)) return yield* error

                if (restored !== undefined) yield* environments.discard(restored)

                yield* (isStarted ? offered.unusable : offered.refused)(snapshot, like, error.reason)

                return undefined
              })
            )
          )
        }

        const fromImage = Effect.gen(function* () {
          const created = yield* using(
            engine.create({ runnerId, work, ...like, network: newest }).pipe(imageFailure(project))
          )

          yield* engine.start(created).pipe(imageFailure(project))
          yield* onStarted(created)

          return yield* readied(created)
        })

        const snapshot = yield* startsFrom?.find(like) ?? Effect.undefined

        const restored =
          snapshot === undefined || startsFrom === undefined ? undefined : yield* fromSnapshot(snapshot, startsFrom)

        const id = restored ?? (yield* fromImage)

        if (spec.revisions !== undefined)
          yield* succeeding(
            engine.run(id, {
              command: ['true'],
              note: signedNote(id, {
                opened: spec.revisions,
                made: digest,
                ...(prepared === undefined ? undefined : { prepared })
              })
            })
          )

        return id
      })

    const openedBy = <E, R>(open: Effect.Effect<string, E, R>) => open.pipe(Scope.provide(scope), Effect.cached)

    let current = yield* openedBy(
      spec.left === undefined ? newlyMade(spec.startsFrom) : carriedOn(spec.left.environment)
    )

    const opened = Effect.suspend(() => current)

    /** Has one made from the image take the place of this one, which `remove` deletes. */
    const startOver = (remove: (environment: string) => Effect.Effect<void>) =>
      Effect.gen(function* () {
        yield* remove(yield* opened)
        left = []
        made = 0
        prepared = undefined
        sparePostgres = undefined
        untried = undefined
        checkouts.clear()
        unreaped.clear()
        current = yield* openedBy(newlyMade(undefined))
      })

    const leaveSnapshot = Effect.suspend(() =>
      prepared === undefined ? Effect.succeed(false) : Effect.as(startOver(environments.remove), true)
    )

    const checkedOut = (worktree: string) =>
      Effect.gen(function* () {
        const environment = yield* opened
        const revision = (yield* gitAt(worktree)('rev-parse', 'HEAD')).trim()

        const { command, number } = yield* begun(
          environment,
          digestOf('checkout', revision),
          Effect.succeed({}),
          place => ({
            command: ['sh', '-c', checkOut, 'sh', `${root}/git`, checkoutPath(place.checkout), revision]
          })
        )

        yield* succeeding(Effect.succeed(command))
        checkouts.set(worktree, { number, revision })
      })

    const readIfThere = <E>(
      environment: string,
      path: `/${string}`,
      limit: number,
      tooLarge: Effect.Effect<undefined, E>
    ) =>
      engine.readFile(environment, path, limit).pipe(
        Effect.catchTags({
          EngineUnavailable: endedBy,
          EngineRefused: endedBy,
          EnvironmentLost: endedBy,
          EgressUnavailable: endedBy,
          EnvironmentFileMissing: () => Effect.undefined,
          EnvironmentFileTooLarge: () => tooLarge
        })
      )

    /** Copies the files a script left to `to`, on this machine; links and directories stay behind. */
    const copyFiles = (environment: string, scratch: `/${string}`, to: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* own(environment, listFiles, scratch)

        const notKept = (name: string) =>
          Effect.as(Effect.logWarning('check_run_file_not_kept', `${name}: it is larger than 256 MiB`), undefined)

        const listed = new TextDecoder().decode(
          yield* readIfThere(environment, `${scratch}/listed`, largestFile, notKept('the list of files'))
        )

        for (const entry of listed.split('\0')) {
          const [, size, name] = /^(\d+) ([^/]+)$/su.exec(entry) ?? []

          if (name === undefined || name === '.' || name === '..' || !isKeepableCheckFile(name)) continue

          if (Number(size) > largestFile) {
            yield* notKept(name)
            continue
          }

          // The check's processes are gone, but what else runs there may have changed or taken the file since.
          const bytes = yield* readIfThere(environment, `${scratch}/files/${name}`, largestFile, notKept(name))

          if (bytes !== undefined) yield* fs.writeFile(path.join(to, name), bytes)
        }
      })

    const dockerAnswers = yield* Effect.cached(
      Effect.gen(function* () {
        const waited = yield* executed(yield* opened, { command: ['sh', '-c', awaitDocker] }).pipe(
          Effect.timeoutOrElse({
            duration: dockerReadyWithin,
            orElse: () => Effect.succeed(timedOut)
          })
        )

        return waited.exitCode === 0
      })
    )

    const checkoutOf = (worktree: string) =>
      Effect.suspend(() => {
        const checkout = checkouts.get(worktree)

        return checkout === undefined
          ? Effect.die(`${worktree} has no checkout in the Environment`)
          : Effect.succeed(checkout)
      })

    const onChange = <E>(worktree: string, script: string, failed: (reason: string) => E) =>
      Effect.gen(function* () {
        const environment = yield* opened
        const { number, revision } = yield* checkoutOf(worktree)
        const directory = checkoutPath(number)
        const change = `${directory}.change` as const
        const said = yield* ownOr(failed)(environment, script, directory, revision, `${root}/git`, change)

        return { environment, patch: `${change}/patch` as const, said }
      })

    const patchTooLarge = (size: string) =>
      new ChangeNotBroughtBack({ reason: `its patch is ${size}, and Kitman takes at most 100 MiB` })

    const docker = (environment: string, args: readonly string[], timeout: Duration.Input = dockerTimeout) =>
      executed(environment, { command: ['docker', ...args] }).pipe(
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

    /** What Docker holds of each of `dockerKinds`. */
    const heldByDocker = (environment: string) =>
      Effect.forEach(dockerKinds, ({ list }) =>
        executed(environment, { command: ['sh', '-c', list] }).pipe(
          Effect.timeoutOrElse({ duration: dockerTimeout, orElse: () => Effect.succeed(timedOut) }),
          Effect.map(({ exitCode, output }) => (exitCode === 0 ? output.split('\n').filter(Boolean) : null))
        )
      )

    /** Removes what Docker did not hold `before`, so the head's containers never meet the baseline's checks. */
    const emptyDocker = (environment: string, before: typeof DockerHeld.Type) =>
      Effect.gen(function* () {
        const after = yield* heldByDocker(environment)

        for (const [index, { remove }] of dockerKinds.entries()) {
          const had = before[index] ?? undefined
          const added = had === undefined ? [] : (after[index] ?? []).filter(id => !had.includes(id))

          if (added.length > 0) yield* docker(environment, [...remove, ...added])
        }
      })

    const runningPostgres = (id: string) =>
      Effect.gen(function* () {
        const environment = yield* opened

        // It serves the checks that are left running, and goes with their Environment.
        const kept = yield* Effect.acquireRelease(Scope.make(), (scope, exit) =>
          environments.isLeft(spec.work.id, exit) ? Effect.void : Scope.close(scope, exit)
        )

        const inside = (args: readonly string[], timeout: Duration.Input) =>
          Effect.gen(function* () {
            const startedAt = yield* Clock.currentTimeMillis
            const { exitCode, output } = yield* docker(environment, args, timeout).pipe(unlessEgressStopped)

            if (exitCode === 0) return output

            return yield* new CheckPostgresUnavailable({
              reason: [
                `docker ${args[0]} failed${exitCode === undefined ? '' : ` with exit code ${exitCode}`}: ${output.trim().slice(-500)}`,
                yield* refusedPullNow(output),
                ...refusedHostsSummary(yield* refusedHostsSince(environment, startedAt))
              ]
                .filter(Boolean)
                .join('\n')
            })
          })

        const startedNow = Effect.gen(function* () {
          yield* dockerReady(environment)

          // On its own, as a container's start cannot be interrupted.
          if ((yield* docker(environment, ['image', 'inspect', CheckPostgresImage])).exitCode !== 0)
            yield* inside(['pull', '--quiet', CheckPostgresImage], '30 minutes')

          const spare = sparePostgres
          sparePostgres = undefined

          if (spare !== undefined) {
            const answers = yield* docker(environment, checkPostgresReady(spare.container)).pipe(
              Effect.repeat({ until: ({ exitCode }) => exitCode === 0, schedule: Schedule.spaced('250 millis') }),
              Effect.timeoutOption(sparePostgresTime)
            )

            if (Option.isSome(answers)) return { postgres: spare }
            yield* docker(environment, ['rm', '--force', '--volumes', spare.container])
          }

          const postgres = yield* checkPostgresContainer({ docker: inside, id }).pipe(Scope.provide(kept))
          const found = yield* inside(['inspect', '--format', '{{.Id}}', postgres.container], dockerTimeout)

          return { postgres: { ...postgres, id: found.trim() } }
        })

        const startedBefore = made

        const { number, postgres } = yield* begun(environment, digestOf('postgres', id), startedNow, () => ({
          command: ['true']
        }))

        if (postgres === undefined) return yield* Effect.die('a Postgres was noted without what it is')

        const isTaken = number <= startedBefore

        if (isTaken || postgres.id === prepared?.postgres?.id)
          yield* Effect.addFinalizer(() =>
            Effect.ignore(docker(environment, ['rm', '--force', '--volumes', postgres.container]))
          ).pipe(Scope.provide(kept))

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            postgresId = postgres.id
            takenPostgres = isTaken ? postgres.id : undefined
          }),
          () =>
            Effect.sync(() => {
              postgresId = undefined
              takenPostgres = undefined
            })
        )

        return postgres
      }).pipe(preparing)

    const checks: CheckEnvironment = {
      refuseWithoutDocker: needing =>
        project === undefined
          ? Effect.void
          : refuseWithoutDocker(project, needing, dockerAnswers).pipe(unlessVmRanOutOfMemory(setupWork), preparing),
      startChange: worktree =>
        onChange(worktree, startChange, reason => new ChangeNotStarted({ reason })).pipe(
          Effect.asVoid,
          unlessVmRanOutOfMemory(setupWork),
          preparing
        ),
      bringChange: worktree =>
        Effect.gen(function* () {
          const { environment, patch, said } = yield* onChange(
            worktree,
            writeChange,
            reason => new ChangeNotBroughtBack({ reason })
          )

          const size = Number(said.trim().split('\n').at(-1))

          if (size === 0) return

          if (size > largestPatch) return yield* patchTooLarge(`${Math.ceil(size / 1024 ** 2)} MiB`)

          // What the command left running may have changed the patch since.
          const bytes = yield* readIfThere(environment, patch, largestPatch, Effect.fail(patchTooLarge('over 100 MiB')))

          if (bytes === undefined) return yield* new ChangeNotBroughtBack({ reason: 'its patch is gone' })

          yield* applyPatch(worktree, bytes).pipe(
            Effect.mapError(
              ({ message }) => new ChangeNotBroughtBack({ reason: `its patch does not apply: ${message}` })
            )
          )
        }).pipe(unlessVmRanOutOfMemory(runAgainWithMore(undefined)), preparing),
      postgres: id => unlessVmRanOutOfMemory(setupWork)(runningPostgres(id)),
      checkOut: worktree =>
        checkedOut(worktree).pipe(
          Effect.catchTag('CheckEnvironmentLost', error =>
            Effect.gen(function* () {
              if (untried === undefined || (yield* isNotTheSnapshots(error))) return yield* error
              yield* untried.unusable(error.reason)
              yield* startOver(environments.discard)
              yield* checkedOut(worktree)
            })
          ),
          Effect.andThen(
            Effect.suspend(() => {
              const used = untried?.used ?? Effect.void
              untried = undefined

              return used
            })
          ),
          unlessVmRanOutOfMemory(setupWork),
          preparing
        ),
      leaveSnapshot: preparing(leaveSnapshot),
      save: (file, services) =>
        Effect.gen(function* () {
          const environment = yield* opened
          const [checkout] = checkouts.values()

          if (checkout === undefined) return yield* Effect.die('an Environment was saved before its checkout was made')

          // `setup` runs again in what starts from it, and would meet what it started before.
          for (const processesId of unreaped) yield* own(environment, reap, processesId)
          yield* own(environment, keepOnlyImages)
          // What starts from it does the same first, and could not work if `setup` left what git cannot delete.
          yield* own(environment, cleanCheckout, checkoutPath(checkout.number), checkout.revision)

          const postgres = services.postgres ? yield* runningPostgres('snapshot') : undefined

          const identity =
            savedLike === undefined
              ? undefined
              : yield* snapshotIdentity({
                  engine,
                  image: savedLike.image,
                  size: { cpus: savedLike.cpus, memory: savedLike.memory }
                }).pipe(Effect.mapError(error => new CheckEnvironmentLost({ reason: error.message })))

          yield* own(environment, 'rm -rf "$1"/run-*', root)
          yield* lost(engine.save(environment, file))

          return {
            revision: checkout.revision,
            lfsObjects: lfsObjectNames,
            ...(postgres === undefined ? undefined : { postgres }),
            ...identity
          }
        }).pipe(Effect.scoped, preparing),
      // `preparing`: a run has no process on this machine for the Runner to find.
      run: (worktree, call) =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const environment = yield* opened
          const work = runAgainWithMore(call.name)
          const checkout = yield* checkoutOf(worktree)
          const directory = path.relative(worktree, call.cwd)

          if (!call.reaped) unreaped.add(call.processesId)

          const prepared = Effect.gen(function* () {
            if (takenPostgres !== undefined && (yield* docker(environment, ['inspect', takenPostgres])).exitCode !== 0)
              return yield* new CheckEnvironmentLost({ reason: 'the Postgres of its checks is gone' })

            const noted = { checkout: checkout.number, processesId: call.processesId, reaped: call.reaped }

            if (call.dockerConfig !== undefined)
              yield* own(environment, writeFiles, dockerConfigPath, ...Object.entries(call.dockerConfig).flat())

            if (call.inputFiles !== undefined && Object.keys(call.inputFiles).length > 0) {
              yield* own(environment, 'rm -rf "$1" && mkdir -p "$1"', inputFilesPath)

              for (const [name, content] of Object.entries(call.inputFiles))
                yield* lost(
                  engine.writeFile(environment, `${inputFilesPath}/${name}`, new TextEncoder().encode(content))
                )
            }

            if (!call.usesDocker) return noted
            yield* dockerReady(environment)

            return { ...noted, dockerHeld: yield* heldByDocker(environment) }
          })

          const { secrets } = call
          let given: EnvironmentSecrets = {}

          const giveNewest = Effect.gen(function* () {
            given = secrets === undefined ? {} : yield* SubscriptionRef.get(secrets)
            yield* giveSecrets(environment, given)
          })

          const startedBefore = made

          const started = yield* begun(
            environment,
            digestOf(
              'run',
              call.name,
              call.command,
              directory,
              call.usesDocker,
              Object.entries(call.inputs).toSorted(([a], [b]) => a.localeCompare(b)),
              ...(call.inputFiles === undefined
                ? []
                : [Object.entries(call.inputFiles).toSorted(([a], [b]) => a.localeCompare(b))])
            ),
            Effect.gen(function* () {
              const noted = yield* prepared
              const start = yield* egressStart
              yield* giveNewest

              return {
                ...noted,
                startedAt: yield* Clock.currentTimeMillis,
                ...(start === undefined ? undefined : { egressStart: start })
              }
            }),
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
                ...(isTrusting ? certificateVariables(environmentBundle) : undefined),
                ...call.env,
                ...(call.dockerConfig === undefined ? undefined : { DOCKER_CONFIG: dockerConfigPath }),
                ...runFileVariables(`${scratchPath(place.number)}/files`, call.fileVariables),
                ...Object.fromEntries(
                  Object.entries(call.fileVariables ?? {})
                    .filter(([, name]) => call.inputFiles !== undefined && Object.hasOwn(call.inputFiles, name))
                    .map(([variable, name]) => [variable, `${inputFilesPath}/${name}`])
                ),
                TMPDIR: `${scratchPath(place.number)}/tmp`
              }
            })
          )

          checkouts.set(worktree, { ...checkout, number: started.checkout })
          const { number, processesId = call.processesId, ranMillis, startedAt } = started
          // An earlier attempt went on to a later step, which may hold Secrets of its own.
          const isLast = left.length === 0

          // The values it began with may have been replaced since.
          if (isLast && started.number <= startedBefore && !started.ended) yield* giveNewest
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
                    cpuTime: Effect.suspend(() =>
                      own(environment, cpuTicks, processesId, containersOf(postgresId, sparePostgres?.id))
                    ).pipe(
                      Effect.map(Number),
                      Effect.orElseSucceed(() => undefined)
                    )
                  },
            timeout
          }).pipe(
            Effect.tap(ran =>
              ran.exitCode === undefined && !('stalled' in ran)
                ? lost(
                    engine.run(environment, { command: ['true'], note: signedNote(environment, { timedOut: number }) })
                  )
                : Effect.void
            )
          )

          const stoppedBefore = Effect.gen(function* () {
            yield* own(environment, reap, processesId)
            const printed = yield* observed(command, { onOutput: call.onOutput, timeout: transferTimeout })

            return printed.exitCode === undefined ? printed : timedOutAfter(printed.output)
          })

          const stopOnceNotInHeader = (since: number) =>
            refusedSince(environment, since).pipe(
              Effect.map(refusals => refusals.some(isNotInHeader)),
              Effect.repeat({ until: Boolean, schedule: Schedule.spaced(refusalsEvery) }),
              Effect.andThen(own(environment, reap, processesId)),
              Effect.ignore
            )

          const followedWithSecrets =
            secrets === undefined || startedAt === undefined || started.ended
              ? followed
              : Effect.gen(function* () {
                  yield* Effect.forkScoped(followSecrets(engine, environment, { secrets, applied: given }))
                  yield* Effect.forkScoped(stopOnceNotInHeader(startedAt))

                  return yield* followed
                }).pipe(Effect.scoped)

          const over = yield* ranTooLong ? stoppedBefore : followedWithSecrets

          if (work !== undefined && over.exitCode !== 0) {
            // What waits for a process the kernel ended may never end by itself.
            if (over.exitCode === undefined) yield* own(environment, reap, processesId)

            const { outOfMemory } =
              over.exitCode === undefined
                ? yield* observed(command, { from: pastOutput }).pipe(
                    Effect.timeoutOrElse({
                      duration: stoppedCommandTime,
                      orElse: (): Effect.Effect<ObservedCommand> => Effect.succeed(timedOut)
                    })
                  )
                : over

            if (outOfMemory === true) return yield* ranOutOfMemory(work, yield* imagesPushed(call.dockerConfig))
          }

          // An earlier attempt did so already before it went on to a later step.
          const exited = isLast ? yield* unlessEgressStoppedSince(started.egressStart, over) : over

          const secretRefusals =
            secrets === undefined || startedAt === undefined
              ? []
              : yield* refusedSince(environment, startedAt, isLast ? undefined : startedAt + (ranMillis ?? 0))

          const notInHeader = secretRefusals.filter(isNotInHeader).map(({ reference }) => reference)

          const perhapsNotInHeader = secretRefusals.filter(
            ({ reason, host }) => reason === 'secret_not_in_header' && host === undefined
          )

          const ended =
            notInHeader.length === 0
              ? exited
              : { exitCode: exited.exitCode === undefined ? 1 : exited.exitCode || 1, output: exited.output }

          const ranFor =
            ranMillis === undefined
              ? undefined
              : { ranMillis: ranMillis + (started.ended ? 0 : (yield* Clock.currentTimeMillis) - takenUpAt) }

          const secretLines =
            ended.exitCode === 0
              ? []
              : [
                  ...secretRefusals.flatMap(({ reason, reference, host, detail }) =>
                    reason === 'secret_refused' ? [`secret_refused: ${reference} to ${host}: ${detail}`] : []
                  ),
                  ...(perhapsNotInHeader.length === 0 ? [] : [secretsPerhapsNotInHeader(perhapsNotInHeader)]),
                  ...(notInHeader.length === 0 ? [] : [secretsNotInHeader(notInHeader)])
                ]

          const refusedPulls = ended.exitCode === 0 ? undefined : yield* refusedPullNow(ended.output)

          // What a measure or command that ended well prints is its result.
          const refusedHosts =
            startedAt === undefined || (spec.work.kind !== 'check' && ended.exitCode === 0)
              ? []
              : yield* refusedHostsSince(environment, startedAt)

          const withRefusals = (hostLines: readonly string[]) =>
            [...(refusedPulls === undefined ? [] : [refusedPulls]), ...hostLines, ...secretLines].join('\n')

          const summary = withRefusals(refusedHostsSummary(refusedHosts))
          const ran = summary === '' ? ended : withNotes(ended, summary)

          // The whole output is kept beside its tail, so it has room for every host.
          if (summary !== '')
            yield* (
              call.onOutput?.(new TextEncoder().encode(`\n${withRefusals(refusedHosts.map(refusedHostLine))}\n`)) ??
                Effect.void
            )

          const pushedImages = yield* imagesPushed(call.dockerConfig)

          if (call.reaped) {
            yield* own(environment, reap, processesId)
            yield* copyFiles(environment, scratch, call.filesDir)
            // Its files stay for another attempt to copy, should this one end first.
            yield* own(environment, 'rm -rf "$1/tmp" "$1/listed" 2>/dev/null || :', scratch)
          }

          if (isLast) yield* giveSecrets(environment, {})

          // An earlier attempt did so already before it went on to a later step.
          if (started.dockerHeld !== undefined && isLast) yield* emptyDocker(environment, started.dockerHeld)

          return { ...ran, ...ranFor, ...(pushedImages.length === 0 ? undefined : { pushedImages }) }
        }).pipe(unlessVmRanOutOfMemory(runAgainWithMore(call.name), imagesPushed(call.dockerConfig)), preparing)
    }

    return checks
  })
