import {
  harnessRunsInVm,
  NetworkHost,
  PinnedHarnessIds,
  type AgentSandboxPolicy,
  type PinnedHarnessId
} from '@kitman/core'
import { redactCredentials } from '@kitman/core/redaction'
import { inGib } from '@kitman/core/run-queue'
import { secretPlaceholder, secretReference } from '@kitman/core/secret'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import type * as Path from 'effect/Path'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as Semaphore from 'effect/Semaphore'
import * as SubscriptionRef from 'effect/SubscriptionRef'
import type { ChildProcessSpawner } from 'effect/process'
import {
  type AgentStepLaunch,
  AgentStepFailure,
  attemptTempDirectory,
  claudeRateLimitsFileName
} from '../agent-step-attempt'
import type { CheckpointTree } from '../agent-step-executor'
import { certificateVariables } from '../certificate-trust'
import type { OfferedSnapshots, RunnerCertificate } from '../check-environment'
import type { CheckEnvironments } from '../check-environments'
import { checkPostgresReady, checkPostgresUrl } from '../check-postgres-container'
import { forgetCheckouts } from '../checkout-git'
import { dockerHome } from '../docker-sandbox'
import { EgressUnavailable } from '../egress/control'
import type { EnvironmentSecrets } from '../egress/policy'
import { CheckEnvironmentLost, endedBy, environmentRoot, environmentShell, lost } from '../environment-shell'
import { RunningPostgres, type EnvironmentSnapshots, type Snapshot, type SnapshotOwner } from '../environment-snapshots'
import { harnessAdapter, type HarnessLaunch } from '../harness-adapters'
import { herdrCoreThrough } from '../herdr-core-connection'
import type { ContainerResourceBudget } from '../resource-budget'
import { claudeLoginKind, readClaudeLogin, readCodexLogin } from '../runner-logins'
import { runnerSecretOwner } from '../step-secrets'
import {
  type EngineError,
  type EngineValue,
  type EnvironmentImage,
  type EnvironmentNetwork,
  type EnvironmentWork,
  GiB,
  noNetwork
} from './engine'
import { readCommandScript } from './engine-commands'
import type { EngineFiles } from './engine-files'
import { environmentExec } from './environment-exec'
import { defaultEnvironmentImage } from './environment-image'
import { environmentBundle } from './environment-trust'
import { followSecrets, policyRetries } from './follow-secrets'
import { type EnvironmentHarnesses, HarnessArchiveChanged, HarnessUnavailable } from './harnesses'
import { herdrCoreProgram } from './herdr-core-program'
import { type EndedForMemory, memoryWatch } from './memory-watch'
import { noteForParking, type ParkedStep } from './parked-step'
import { stepCheckout, stepCheckoutIn } from './step-checkout'
import { followSessions, sessions } from './step-sessions'

type HostServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner

/** What a Runner has to run agents in Environments of its own. */
export type StepEnvironments = {
  readonly engine: EngineValue
  readonly files: EngineFiles
  readonly environments: CheckEnvironments
  readonly certificate: RunnerCertificate
  /** `forEnvironment` of the Runner's Harnesses. */
  readonly harnesses: (
    harnesses: readonly PinnedHarnessId[]
  ) => Effect.Effect<EnvironmentHarnesses, Error, HostServices>
  /** What one agent Step may use that is expected to need `expectedMemoryMib`, from `stepEnvironmentBudget`. */
  readonly budget: (
    expectedMemoryMib: number | undefined
  ) => Effect.Effect<Pick<ContainerResourceBudget, 'nanoCpus' | 'memoryBytes'>>
  /** Kitman's own by default. */
  readonly image?: EnvironmentImage
  /** The snapshots of a repository that a Step may start from; none are made for it. */
  readonly snapshots?: (owner: SnapshotOwner) => OfferedSnapshots | undefined
  /**
   * The Runner's Claude subscription login: `file` in `directory`. A setup token is mounted read-only; a normal login
   * is mounted writable so Claude Code itself can renew it. Kitman never copies, swaps or renews either.
   */
  readonly login?: { readonly directory: string; readonly file: string }
  /**
   * The Runner's Codex ChatGPT login: `file` in `directory` (isolated from Claude's login). The whole directory is
   * mounted writable so Codex can write a sibling temp file and rename it when renewing. Steps using it run strictly
   * one at a time. Kitman never copies, swaps or renews it.
   */
  readonly codexLogin?: { readonly directory: string; readonly file: string }
  /** Called when a Codex Step on the shared login must wait for the previous Step to finish. */
  readonly onCodexLoginWait?: (attemptId: string) => Effect.Effect<void>
}

/** Adapts kept snapshots for agent Steps: owner-scoped reuse across sizes, preserving warm dependencies, zero builds. */
export const stepOfferedSnapshots = (
  snapshots: Pick<EnvironmentSnapshots, 'findExistingForStep' | 'refuse' | 'unusable' | 'used'>,
  owner: SnapshotOwner
): OfferedSnapshots => ({
  find: like => snapshots.findExistingForStep(owner, like),
  withCheckout: true,
  refused: (snapshot, _like, reason) => snapshots.refuse(snapshot, reason),
  unusable: (snapshot, _like, reason) => Effect.asVoid(snapshots.unusable(snapshot, reason)),
  used: snapshots.used
})

const postgresReadyTime = '10 seconds'

const postgresReadyPoll = '250 millis'

const postgresReadyNotice =
  'Postgres is running and ready in this Environment. Connect with the POSTGRES_URL environment variable.'

const postgresDegradedNotice =
  'This repository declares a Postgres service, but no healthy Postgres is available in this Environment, so POSTGRES_URL is not set.'

const nanoCpus = 1e9

const gibibyte = 1024 ** 3

/** The Engine takes whole processors and whole GiB. */
export const stepEnvironmentSize = (budget: Pick<ContainerResourceBudget, 'nanoCpus' | 'memoryBytes'>) => ({
  cpus: Math.max(1, Math.ceil(budget.nanoCpus / nanoCpus)),
  memory: GiB.make(Math.min(1024, Math.max(2, Math.ceil(budget.memoryBytes / gibibyte))))
})

const isNetworkHost = Schema.is(NetworkHost)

/** Egress takes no host that is none, such as a name without a dot, and refuses what is blocked by itself. */
const environmentNetwork = (
  hosts: readonly string[],
  { privateHosts = [], blockedHosts }: Pick<AgentSandboxPolicy, 'privateHosts' | 'blockedHosts'>
): EnvironmentNetwork => ({
  allowed: hosts.filter(isNetworkHost),
  ...(privateHosts.length === 0 ? undefined : { privateHosts }),
  blocked: blockedHosts.flatMap(host => (isNetworkHost(host) ? [{ host, level: 'workspace' as const }] : []))
})

/** Where the Step's config directory is in the Environment. */
const guestConfigDir = `${environmentRoot}/step`

const guestPrograms = `${environmentRoot}/bin`

const guestHarnesses = 'harnesses'

/** Outside the checkout, the config directory and the home, which are what is copied out of an Environment. */
const guestLogin = '/opt/kitman-login' as const

/** Signed note left inside a Run's idle Environment between Steps. */
const runNoteFile = `${environmentRoot}/run` as const

const runNoteMax = 64 * 1024

const RunNote = Schema.Struct({
  runId: Schema.String,
  repoBindingId: Schema.optionalKey(Schema.String),
  hasLogin: Schema.Boolean,
  harnessId: Schema.optionalKey(Schema.String),
  harness: Schema.String,
  kitman: Schema.String,
  env: Schema.Record(Schema.String, Schema.String),
  postgres: Schema.optionalKey(RunningPostgres)
})

const RunNoteJson = Schema.fromJsonString(RunNote)

/**
 * Ends every process left behind by the previous Step in the Environment except system daemons, this script's own
 * ancestors, and processes inside Docker/containerd cgroups (the project's services).
 */
const endStepProcesses = `set -u
if [ -x "$1" ]; then "$1" server stop >/dev/null 2>&1 || :; fi
read_script=\${2-}
sep=$(printf '\\037')
self_uid=$(id -u)
ancestors=" "
p=$$
while [ -n "$p" ] && [ "$p" -gt 1 ] 2>/dev/null; do
  ancestors="$ancestors$p "
  p=$(sed 's/^.*) //' "/proc/$p/stat" 2>/dev/null | cut -d' ' -f2 || echo 1)
done
is_engine_read() {
  [ -n "$read_script" ] || return 1
  d=$1
  uid=
  if [ -r "$d/status" ]; then
    while read -r k v _; do
      if [ "$k" = "Uid:" ]; then uid=$v; break; fi
    done <"$d/status" 2>/dev/null || :
  fi
  [ "$uid" = "$self_uid" ] || return 1
  cmd=$(tr '\\0' '\\037' <"$d/cmdline" 2>/dev/null || :)
  case "$cmd" in *"$sep") ;; *) return 1 ;; esac
  a0=\${cmd%%"$sep"*}; r=\${cmd#*"$sep"}
  [ "$a0" = "sh" ] || [ "$a0" = "/bin/sh" ] || return 1
  case "$r" in *"$sep"*) ;; *) return 1 ;; esac
  a1=\${r%%"$sep"*}; r=\${r#*"$sep"}
  [ "$a1" = "-c" ] || return 1
  case "$r" in *"$sep"*) ;; *) return 1 ;; esac
  a2=\${r%%"$sep"*}; r=\${r#*"$sep"}
  [ "$a2" = "$read_script" ] || return 1
  case "$r" in *"$sep"*) ;; *) return 1 ;; esac
  a3=\${r%%"$sep"*}; r=\${r#*"$sep"}
  [ "$a3" = "kitman" ] || return 1
  case "$r" in *"$sep"*) ;; *) return 1 ;; esac
  a4=\${r%%"$sep"*}; r=\${r#*"$sep"}
  case "$a4" in
    /var/tmp/kitman-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;;
    *) return 1 ;;
  esac
  case "$r" in *"$sep"*) ;; *) return 1 ;; esac
  a5=\${r%%"$sep"*}; r=\${r#*"$sep"}
  [ -z "$r" ] || return 1
  case "$a5" in
    ""|*[!0-9]*) return 1 ;;
  esac
  return 0
}
targets() {
  for d in /proc/[0-9]*; do
    pid=\${d#/proc/}
    [ "$pid" -gt 1 ] 2>/dev/null || continue
    case "$ancestors" in *" $pid "*) continue ;; esac
    cmd=$(tr '\\0' ' ' <"$d/cmdline" 2>/dev/null || :)
    [ -n "$cmd" ] || continue
    is_engine_read "$d" && continue
    ppid=$(sed 's/^.*) //' "$d/stat" 2>/dev/null | cut -d' ' -f2 || echo 0)
    if [ "$ppid" -gt 1 ] 2>/dev/null && is_engine_read "/proc/$ppid"; then
      continue
    fi
    cgroup=$(cat "$d/cgroup" 2>/dev/null || :)
    case "$cgroup" in */docker/*|*/containerd/*|*docker-*) continue ;; esac
    comm=$(cat "$d/comm" 2>/dev/null || :)
    case "$comm" in
      dockerd|containerd|containerd-shim*|docker-proxy|dnsmasq|runc|smolvm*) continue ;;
      sudo)
        case "$cmd" in *kitman-environment*) continue ;; esac
        ;;
    esac
    echo "$pid"
  done
}
for pid in $(targets); do kill -TERM "$pid" 2>/dev/null || :; done
i=0
while [ "$i" -lt 10 ]; do
  rem=$(targets)
  [ -z "$rem" ] && exit 0
  sleep 0.05
  i=$((i + 1))
done
for pid in $(targets); do kill -KILL "$pid" 2>/dev/null || :; done`

/** Removes the previous Step's checkout, config, and session files while keeping installed packages and shared harnesses. */
const cleanStepFiles = `rm -rf "$1/checkout-1" "$1/checkout-1.change" "$1/checkout-1.checkpoint-"* "$1/git" "$1/newer" "$1/checkout-state" "$1/step" "$1/step-next" "$1/parts" "$1/parked"
if [ -n "\${2-}" ]; then
  case "\${3-}" in
    ""|/*|*/|.|..|./*|../*|*/.|*/..|*/./*|*/../*|*//*) ;;
    *) rm -rf "$2/$3" ;;
  esac
fi`

const lossPrefix = 'environment_lost: '

const unopenedPrefix = 'environment_not_opened: '

/** How the backend reports an attempt that got no Environment or lost it, which says nothing about the Step. */
export const environmentLostOutcome = ({ reason, opened, outOfMemoryMib }: CheckEnvironmentLost) =>
  ({
    status: 'unreported',
    reason: `${opened === true ? lossPrefix : unopenedPrefix}${reason}`,
    ...(outOfMemoryMib === undefined ? undefined : { outOfMemoryMib })
  }) as const

/** The loss that `environmentLostOutcome` reported, for the Runner to give the Step back. */
export const environmentLostIn = ({
  status,
  reason,
  outOfMemoryMib
}: {
  readonly status: string
  readonly reason?: string
  readonly outOfMemoryMib?: number
}) => {
  if (status !== 'unreported' || reason === undefined) return undefined
  const ranOut = outOfMemoryMib === undefined ? undefined : { outOfMemoryMib }

  if (reason.startsWith(lossPrefix))
    return new CheckEnvironmentLost({ reason: reason.slice(lossPrefix.length), opened: true, ...ranOut })

  return reason.startsWith(unopenedPrefix)
    ? new CheckEnvironmentLost({ reason: reason.slice(unopenedPrefix.length), ...ranOut })
    : undefined
}

/** What cannot run in an Environment yet, by name. */
const refusal = ({ brief, apiUrl }: AgentStepLaunch) => {
  if (!harnessRunsInVm(brief.harness))
    return new AgentStepFailure({
      reason: 'harness_unsupported_in_sandbox',
      summary: `${brief.harness} cannot run in vm yet; only Claude Code, Codex, Pi and OpenCode can. Run this Step with one of those, or in another sandbox.`
    })

  if (!apiUrl.startsWith('https://'))
    return new AgentStepFailure({
      reason: 'sandbox_unavailable',
      summary:
        "A Step in vm reaches Kitman with a reference to its credential, which is swapped only over HTTPS, and this Runner's Kitman is not served over HTTPS."
    })

  return undefined
}

/** Prints the home directory and PATH that commands of the Environment have, and makes the directories Kitman adds. */
const prepare = `mkdir -p "$1/bin" && printf '%s\\n%s\\n' "$HOME" "$PATH"`

/** Puts the home directory that came with the config directory $1 in the place of the user's own. */
const settle = `set -e
mkdir -p "$2" "$1/home"
cp -a "$1/home/." "$HOME/"
rm -rf "$1/home"`

/** Gives the config directory $1 the files of $3, and keeps the agent's temporary files in $2, which its session names. */
const replaceConfig = `set -e
mkdir -p "$1"
find "$1" -mindepth 1 -maxdepth 1 ! -path "$2" -exec rm -rf {} +
cp -a "$3/." "$1/"
rm -rf "$3"`

/** Bind-mounts the Runner's normal login $2 onto $1/.claude/.credentials.json, once, without following symlinks. */
const mountLogin = `set -e
if [ -L "$1/.claude" ]; then
  echo "refusing symlink at $1/.claude" >&2
  exit 1
fi
if [ ! -L "$1/.claude/.credentials.json" ] && mountpoint -q "$1/.claude/.credentials.json" 2>/dev/null; then
  exit 0
fi
mkdir -p "$1/.claude"
if [ -L "$1/.claude/.credentials.json" ]; then
  rm -f "$1/.claude/.credentials.json"
fi
if [ ! -e "$1/.claude/.credentials.json" ]; then
  : >"$1/.claude/.credentials.json"
  chown -h "$(stat -c %u:%g "$1")" "$1/.claude/.credentials.json"
fi
chown -h "$(stat -c %u:%g "$1")" "$1/.claude"
mount --bind "$2" "$1/.claude/.credentials.json"`

/** Symlinks the Runner's Codex login $2 into $1/.codex/auth.json so Codex writes its sibling temp file in the mount. */
const linkCodexLogin = `set -e
if [ -L "$1/.codex" ]; then
  echo "refusing symlink at $1/.codex" >&2
  exit 1
fi
mkdir -p "$1/.codex"
rm -f "$1/.codex/auth.json"
ln -sfn "$2" "$1/.codex/auth.json"
chown -h "$(stat -c %u:%g "$1")" "$1/.codex" "$1/.codex/auth.json"`

type LoginTurn = { readonly semaphore: Semaphore.Semaphore; waiting: number; active: boolean }

const codexLoginTurns = new Map<string, LoginTurn>()

const codexLoginTurnFor = (directory: string) => {
  let turn = codexLoginTurns.get(directory)

  if (turn === undefined) {
    turn = { semaphore: Semaphore.makeUnsafe(1), waiting: 0, active: false }
    codexLoginTurns.set(directory, turn)
  }

  return turn
}

const codexLoginPoll = '1 second'

const otherVmHoldsCodexLogin = (
  engine: EngineValue,
  runnerId: string,
  directory: string,
  excludeEnvironment: string | undefined
) =>
  lost(engine.list({ runnerId, kind: 'agent' })).pipe(
    Effect.map(listed =>
      listed.some(
        environment =>
          environment.id !== excludeEnvironment &&
          environment.state !== 'stopped' &&
          environment.mounts?.some(mount => mount.source === directory) === true
      )
    )
  )

/**
 * Serializes Codex Steps sharing one login directory strictly one at a time, and says so when a Step must wait.
 * Registered before `environments.using`, so Effect's LIFO scope releases the permit only after the VM stops.
 * Also waits if another live or unremoved VM still mounts the same login directory (e.g. after a Runner restart or
 * failed `engine.remove`).
 */
const acquireCodexLoginTurn = (
  directory: string,
  attemptId: string,
  otherVmHoldsLogin: Effect.Effect<boolean, CheckEnvironmentLost>,
  onWait?: (attemptId: string) => Effect.Effect<void>
) =>
  Effect.gen(function* () {
    const turn = codexLoginTurnFor(directory)
    let notified = false

    const announceWait = (message: string) =>
      Effect.logInfo('codex_login_waiting_turn', { attemptId, message }).pipe(
        Effect.andThen(
          notified || onWait === undefined
            ? Effect.void
            : Effect.suspend(() => {
                notified = true

                return onWait(attemptId)
              })
        )
      )

    yield* Effect.acquireRelease(
      Effect.uninterruptibleMask(restore =>
        Effect.gen(function* () {
          if (turn.active || turn.waiting > 0) {
            turn.waiting += 1

            yield* restore(
              announceWait(
                'Waiting for the previous Codex Step to finish: this Runner shares one ChatGPT login and runs Codex Steps on it strictly one at a time.'
              ).pipe(Effect.andThen(turn.semaphore.take(1)))
            ).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  turn.waiting -= 1
                })
              )
            )
          } else {
            yield* restore(turn.semaphore.take(1))
          }

          turn.active = true
        })
      ),
      () =>
        Effect.sync(() => {
          turn.active = false
        }).pipe(Effect.andThen(turn.semaphore.release(1)))
    )

    let loggedVmWait = false

    while (yield* otherVmHoldsLogin) {
      if (!loggedVmWait) {
        loggedVmWait = true
        yield* announceWait(
          'Waiting for a previous Environment that still mounts this Codex ChatGPT login to stop before starting this Step.'
        )
      }

      yield* Effect.sleep(codexLoginPoll)
    }
  })

const isCommand = 'p=$(command -v -- "$1") && [ -f "$p" ] && [ -x "$p" ]'

/** A failure of this machine's own, such as of git, loses no Environment, and would recur each time the Step is given back. */
const attemptFailure = (error: Error) =>
  error instanceof CheckEnvironmentLost || error instanceof AgentStepFailure
    ? error
    : new AgentStepFailure({
        reason: 'sandbox_unavailable',
        summary: redactCredentials(`The Step's Environment could not be made ready on its Runner: ${error.message}`)
      })

const underAny = (directories: readonly string[], value: string) =>
  directories.some(directory => value === directory || value.startsWith(`${directory}/`))

/**
 * An Environment of its own for one agent Step, with its workspace, Claude Code, `kitman` and a herdr-core that runs the
 * Harness's terminal. It ends with the scope, and what the agent changed is in the workspace by then, however the
 * attempt ends, unless the Step is parked: then it is kept, paused, for the attempt that carries on in it. When the
 * Engine cannot start it, or it ends, that is a `CheckEnvironmentLost`.
 */
export const openStepEnvironment = (
  {
    engine,
    files,
    environments,
    certificate,
    harnesses,
    budget,
    image,
    snapshots,
    login,
    codexLogin,
    onCodexLoginWait
  }: StepEnvironments,
  step: {
    readonly runnerId: string
    readonly attemptId: string
    readonly runId: string
    readonly workspaceId?: string
    readonly repoBindingId: string | undefined
    readonly expectsPostgres?: boolean
    readonly worktree: string
    /** The Step's config directory on this machine, whose home directory the Transcript is read from. */
    readonly configDir: string
    /** Its `writablePaths` are directories the Runner's other sandboxes share with the Step; an Environment has none. */
    readonly policy: Pick<AgentSandboxPolicy, 'network' | 'privateHosts' | 'blockedHosts' | 'writablePaths'>
    /** What Egress swaps in the Step's requests, by reference, which `launch` holds in the place of each value. */
    readonly secrets: SubscriptionRef.SubscriptionRef<EnvironmentSecrets>
    /** What Kitman expects the Step to need. One that was parked keeps the memory it has. */
    readonly expectedMemoryMib?: number | undefined
    readonly launch: AgentStepLaunch
  }
) =>
  Effect.gen(function* () {
    const refused = refusal(step.launch)

    if (refused !== undefined) return yield* refused

    const fs = yield* FileSystem.FileSystem

    const harnessId: PinnedHarnessId = PinnedHarnessIds.find(id => id === step.launch.brief.harness) ?? 'claude'

    const adapter = harnessAdapter(harnessId)
    const sessionLocation = adapter?.session?.location
    const sessionsInConfigDir = sessionLocation?.inConfigDir === true
    const sessionsRoot = sessionLocation?.root ?? sessions
    const sessionDatabase = adapter?.sandboxHome?.sessionDatabase

    const subscription = yield* Effect.gen(function* () {
      if (step.launch.wayIn !== 'subscription') return undefined

      if (harnessId === 'codex') {
        if (codexLogin === undefined)
          return yield* new AgentStepFailure({
            reason: 'harness_launch_failed',
            summary: 'This Runner has no Codex ChatGPT login to mount for this Step.'
          })

        // Acquire before reading and before creating/resuming the VM so turns never overlap across a renewal.
        yield* acquireCodexLoginTurn(
          codexLogin.directory,
          step.attemptId,
          otherVmHoldsCodexLogin(
            engine,
            step.runnerId,
            codexLogin.directory,
            step.launch.session?.parkedIn?.environment
          ),
          onCodexLoginWait
        )

        yield* readCodexLogin(`${codexLogin.directory}/${codexLogin.file}`).pipe(
          Effect.mapError(error => new AgentStepFailure({ reason: 'harness_launch_failed', summary: error.message }))
        )

        return {
          harness: 'codex' as const,
          directory: codexLogin.directory,
          file: codexLogin.file,
          kind: 'normal' as const
        }
      }

      if (login === undefined)
        return yield* new AgentStepFailure({
          reason: 'harness_launch_failed',
          summary: 'This Runner has no Claude subscription login to mount for this Step.'
        })

      return {
        harness: 'claude' as const,
        directory: login.directory,
        file: login.file,
        kind: yield* readClaudeLogin(`${login.directory}/${login.file}`).pipe(
          Effect.map(claudeLoginKind),
          Effect.mapError(error => new AgentStepFailure({ reason: 'harness_launch_failed', summary: error.message }))
        )
      }
    })

    const shell = environmentShell(engine)
    const { own, bringDirectory, executed, egressStart, unlessEgressStoppedSince } = shell
    const egressAtStart = yield* egressStart
    const hosts = step.policy.network === 'open' ? [] : step.policy.network.hosts
    const network = environmentNetwork(hosts, step.policy)

    const credential = secretReference(runnerSecretOwner, `step-${step.attemptId}`)
    const kitmanHost = new URL(step.launch.apiUrl)

    const withCredential = (secrets: EnvironmentSecrets): EnvironmentSecrets => ({
      ...secrets,
      [credential]: { value: step.launch.stepCredential, hosts: [kitmanHost.host] }
    })

    const applied = yield* SubscriptionRef.get(step.secrets)
    const giveSecrets = (environment: string) => lost(engine.setSecrets(environment, withCredential(applied)))

    const herdrCore = `${guestPrograms}/herdr-core` as const

    const made = Effect.gen(function* () {
      const given = yield* harnesses([harnessId]).pipe(
        Effect.mapError(error =>
          error instanceof HarnessUnavailable || error instanceof HarnessArchiveChanged
            ? new AgentStepFailure({ reason: 'harness_launch_failed', summary: error.message })
            : endedBy(error)
        )
      )

      const mountedHarness = given.harnesses[harnessId]
      const [mounted] = given.mounts

      if (mountedHarness === undefined || mounted === undefined)
        return yield* Effect.die(`the Harnesses of an Environment lack ${harnessId}`)

      const { runnerId } = step

      const work: EnvironmentWork = {
        kind: 'agent',
        runId: step.runId,
        workUnitId: step.attemptId,
        repoBindingId: step.repoBindingId
      }

      const like = {
        image: image ?? (yield* lost(defaultEnvironmentImage(files))),
        ...stepEnvironmentSize(yield* budget(step.expectedMemoryMib))
      }

      const using = <E, R>(made: Effect.Effect<{ readonly id: string }, E, R>) =>
        environments.using(
          { workUnitId: step.attemptId, kind: 'agent' },
          Effect.map(made, ({ id }) => id)
        )

      /** Readies a started Environment, which has the Harnesses in `harnessRoot` then. */
      const readied = (environment: string, from?: Snapshot, keepsCheckout = false) =>
        Effect.gen(function* () {
          yield* lost(engine.trust(environment, yield* lost(certificate)))

          if (!keepsCheckout) yield* own(environment, 'rm -rf "$1"', stepCheckout)

          const checkout = yield* stepCheckoutIn(engine, shell, environment, step.worktree).bring(from)

          // The Engine adds no mount to what it restores.
          if (from !== undefined) yield* bringDirectory(environment, mounted.source, guestHarnesses)

          const harnessRoot = from === undefined ? mounted.target : `${environmentRoot}/${guestHarnesses}`
          const inHarnesses = (program: string) => `${harnessRoot}${program.slice(mounted.target.length)}`
          const kitman = inHarnesses(given.kitman)
          yield* own(environment, 'mkdir -p "$2" && ln -sfn "$1" "$2/kitman"', kitman, guestPrograms)
          yield* lost(engine.writeFile(environment, herdrCore, yield* fs.readFile(yield* herdrCoreProgram)))
          yield* own(environment, 'chmod 755 "$1"', herdrCore)

          return {
            environment,
            checkout,
            harness: inHarnesses(mountedHarness.program),
            kitman,
            env: given.env,
            postgres: from?.postgres
          }
        })

      const fromImage = Effect.gen(function* () {
        const mounts = [
          ...given.mounts,
          ...(subscription === undefined
            ? []
            : [
                subscription.kind === 'normal'
                  ? { source: subscription.directory, target: guestLogin, writable: true as const }
                  : { source: subscription.directory, target: guestLogin }
              ])
        ]

        const environment = yield* using(
          lost(engine.create({ runnerId, work, ...like, mounts, env: given.env, network }))
        )

        yield* lost(engine.start(environment))

        return yield* readied(environment)
      })

      /** Undefined for a snapshot that the Step cannot start from. */
      const fromSnapshot = (snapshot: Snapshot, offered: OfferedSnapshots) => {
        let restored: string | undefined
        let isStarted = false

        return Effect.gen(function* () {
          restored = yield* using(lost(engine.restore(snapshot.file, { runnerId, work, network })))
          yield* lost(engine.start(restored))
          isStarted = true
          const ready = yield* readied(restored, snapshot, offered.withCheckout)
          yield* offered.used(snapshot)

          return ready
        }).pipe(
          Effect.catchTag('CheckEnvironmentLost', error =>
            Effect.gen(function* () {
              if (error.engineAway === true || (yield* shell.egressStart) === undefined) return yield* error

              if (restored !== undefined) yield* environments.discard(restored)
              yield* (isStarted ? offered.unusable : offered.refused)(snapshot, like, error.reason)

              return undefined
            })
          )
        )
      }

      // The Engine adds no mount to what it restores, and the login may not be copied in.
      const offered =
        step.repoBindingId === undefined || step.workspaceId === undefined || subscription !== undefined
          ? undefined
          : snapshots?.({ workspaceId: step.workspaceId, repoBindingId: step.repoBindingId })

      const snapshot = yield* offered?.find(like) ?? Effect.undefined

      return (
        (snapshot === undefined || offered === undefined ? undefined : yield* fromSnapshot(snapshot, offered)) ??
        (yield* fromImage)
      )
    })

    /** An agent at work waits out an Egress that is away. */
    const onceEgressTakes = <A, R>(asked: Effect.Effect<A, EngineError, R>) =>
      lost(
        Effect.retry(asked, {
          while: error => isWorking && error instanceof EgressUnavailable,
          schedule: policyRetries
        })
      )

    /**
     * The Environment an earlier attempt was left in, with the hosts this one may reach. That of an agent at work keeps
     * its own until `setHosts`, so that none it uses is cut off meanwhile.
     */
    const keptIn = (parked: ParkedStep) =>
      Effect.gen(function* () {
        yield* environments.takeUp(step.attemptId, parked.environment)
        // Before it reaches any host again: a Secret of the earlier attempt may have been revoked.
        yield* onceEgressTakes(engine.setSecrets(parked.environment, withCredential(applied)))

        if (!parked.isWorking) yield* lost(engine.setNetwork(parked.environment, network))

        return {
          ...parked,
          checkout: stepCheckoutIn(engine, shell, parked.environment, step.worktree).changedFrom(parked.checkout?.tree)
        }
      })

    const { session } = step.launch
    const parkedIn = session?.parkedIn
    const isWorking = parkedIn?.isWorking === true
    let isRunEnvironment = false
    // A Codex subscription VM mounts the shared writable auth.json directory, so it must stop on finish rather than
    // stay idle (otherwise otherVmHoldsCodexLogin would block subsequent Codex Steps until sweep removes it).
    let keepAfterFinish = subscription?.harness !== 'codex'

    const readRunNote = (environment: string) =>
      engine.readFile(environment, runNoteFile, runNoteMax).pipe(
        Effect.map(bytes => environments.signed(environment, new TextDecoder().decode(bytes))),
        Effect.catchTags({
          EnvironmentFileMissing: () => Effect.undefined,
          EnvironmentFileTooLarge: () => Effect.undefined
        }),
        Effect.mapError(endedBy),
        Effect.flatMap(text =>
          text === undefined
            ? Effect.undefined
            : Schema.decodeEffect(RunNoteJson)(text).pipe(Effect.orElseSucceed(() => undefined))
        )
      )

    const reusedForRun = Effect.gen(function* () {
      if (subscription?.harness === 'codex') return undefined

      const taken = yield* environments.takeForRun({
        runId: step.runId,
        workUnitId: step.attemptId,
        repoBindingId: step.repoBindingId,
        hasLogin: subscription !== undefined
      })

      if (taken === undefined) return undefined
      const { id } = taken
      const note = yield* readRunNote(id)

      if (
        note === undefined ||
        note.runId !== step.runId ||
        note.repoBindingId !== step.repoBindingId ||
        note.hasLogin !== (subscription !== undefined) ||
        note.harnessId !== harnessId
      ) {
        yield* environments.discard(id)

        return undefined
      }

      isRunEnvironment = true
      yield* lost(engine.setNetwork(id, network))
      yield* giveSecrets(id)
      yield* own(
        id,
        'rm -rf "$1/checkout-1" "$1/checkout-1.change" "$1/checkout-1.checkpoint-"* "$1/git" "$1/newer" "$1/checkout-state" "$1/step" "$1/step-next" "$1/parts" "$1/parked"',
        environmentRoot
      )
      const checkout = yield* stepCheckoutIn(engine, shell, id, step.worktree).bring()

      return {
        environment: id,
        checkout,
        harness: note.harness,
        kitman: note.kitman,
        env: note.env,
        postgres: note.postgres
      }
    })

    const claimMade = Effect.tap(made, ({ environment }) =>
      Effect.gen(function* () {
        yield* giveSecrets(environment)
        isRunEnvironment = yield* environments.tryClaimForRun(step.runId, environment)
      })
    )

    const claimParked = (parked: ParkedStep) =>
      Effect.tap(keptIn(parked), ({ environment }) =>
        Effect.map(environments.tryClaimForRun(step.runId, environment), claimed => {
          isRunEnvironment = claimed
        })
      )

    const { environment, checkout, harness, kitman, env, postgres } =
      parkedIn !== undefined ? yield* claimParked(parkedIn) : ((yield* reusedForRun) ?? (yield* claimMade))

    const memoryMib =
      (yield* lost(engine.list({ runnerId: step.runnerId, kind: 'agent', workUnitId: step.attemptId }))).find(
        ({ id }) => id === environment
      )?.memoryMib ?? stepEnvironmentSize(yield* budget(step.expectedMemoryMib)).memory * 1024

    /** For what is done once it is open. One still kept for the Step, whose agent did not start in it, is not lost. */
    const onceOpened = <A, E, R>(done: Effect.Effect<A, E, R>) =>
      Effect.tapError(done, error =>
        Effect.gen(function* () {
          if (!(error instanceof CheckEnvironmentLost)) return

          const isVmOutOfMemory =
            error.engineAway !== true && (yield* environments.vmLoss(environment)) === 'out_of_memory'

          const outOfMemoryMib = isVmOutOfMemory ? memoryMib : error.outOfMemoryMib

          return yield* new CheckEnvironmentLost({
            reason: error.reason,
            ...(error.engineAway === undefined ? undefined : { engineAway: error.engineAway }),
            ...(error.engineRefused === undefined ? undefined : { engineRefused: error.engineRefused }),
            ...(outOfMemoryMib === undefined ? undefined : { outOfMemoryMib }),
            ...(environments.isKept(environment) ? undefined : { opened: true })
          })
        })
      )

    const [guestHome = '', guestPath = ''] = (yield* own(environment, prepare, environmentRoot)).split('\n')

    const expectsPostgres = step.expectsPostgres === true

    const isPostgresReady = (candidate: RunningPostgres) =>
      onceOpened(
        executed(environment, { command: ['docker', ...checkPostgresReady(candidate.container)] }).pipe(
          Effect.repeat({ until: ({ exitCode }) => exitCode === 0, schedule: Schedule.spaced(postgresReadyPoll) }),
          Effect.timeoutOption(postgresReadyTime),
          Effect.map(Option.isSome)
        )
      )

    const healthyPostgres =
      expectsPostgres && postgres !== undefined && (yield* isPostgresReady(postgres)) ? postgres : undefined

    const postgresUrl =
      healthyPostgres === undefined
        ? undefined
        : checkPostgresUrl(healthyPostgres, '127.0.0.1', healthyPostgres.hostPort)

    const environmentNotice = !expectsPostgres
      ? undefined
      : postgresUrl === undefined
        ? postgresDegradedNotice
        : postgresReadyNotice

    const parkedPostgres = expectsPostgres ? healthyPostgres : postgres

    const parks = subscription?.harness === 'codex' ? undefined : session?.parks

    if (session !== undefined && parks !== undefined && parkedIn === undefined)
      yield* noteForParking({ engine, environments }, environment, {
        sessionId: session.id,
        ...(session.revision === undefined || checkout.tree === undefined
          ? undefined
          : {
              checkout: {
                revision: session.revision,
                tree: checkout.tree,
                ...(session.merged === undefined ? undefined : { merged: session.merged })
              }
            }),
        home: guestHome,
        harness,
        kitman,
        env,
        ...(sessionsRoot === sessions ? undefined : { sessionsRoot }),
        ...(sessionsInConfigDir ? { sessionsInConfigDir: true } : undefined),
        ...(sessionDatabase === undefined ? undefined : { sessionDatabase }),
        ...(parkedPostgres === undefined ? undefined : { postgres: parkedPostgres })
      })

    const watch = yield* memoryWatch(shell, environment)

    // The core has to outlive each connection to it, so none of them may be what starts it.
    yield* own(environment, '"$1" ls --json >/dev/null 2>&1', herdrCore)

    const secretsFiber = yield* Effect.forkScoped(
      followSecrets(engine, environment, { secrets: step.secrets, applied, given: withCredential })
    )

    /** What every program of the Step needs in an Environment, over what the Step sets. */
    const ownVariables = {
      ...env,
      ...certificateVariables(environmentBundle),
      PATH: `${guestPath}:${guestPrograms}`,
      ...(postgresUrl === undefined ? undefined : { POSTGRES_URL: postgresUrl })
    }

    const throughExec = (argv: readonly string[]) => environmentExec(files, environment, argv)

    /** `path` of the Step's config directory in the Environment, on this machine. */
    const here = (path: string) =>
      underAny([guestConfigDir], path) ? `${step.configDir}${path.slice(guestConfigDir.length)}` : path

    const homeHere = dockerHome(step.configDir)
    const transcript = session?.transcript

    const launch: AgentStepLaunch = {
      ...step.launch,
      stepCredential: secretPlaceholder(step.launch.stepCredential, credential),
      kitmanMcp: { command: kitman, args: ['mcp', 'run'] },
      ...(subscription === undefined ? undefined : { loginFile: `${guestLogin}/${subscription.file}` }),
      preflight: mcp => {
        const variables = Object.entries({ ...ownVariables, ...mcp.env }).map(([name, value]) => `${name}=${value}`)
        const [command, args] = throughExec(['env', ...variables, mcp.command, ...mcp.args])

        return step.launch.preflight({ command, args, env: {} })
      },
      ...(session === undefined
        ? undefined
        : {
            session: {
              ...session,
              ...(transcript === undefined
                ? undefined
                : underAny([homeHere], transcript)
                  ? { transcript: `${guestHome}${transcript.slice(homeHere.length)}` }
                  : underAny([step.configDir], transcript)
                    ? { transcript: `${guestConfigDir}${transcript.slice(step.configDir.length)}` }
                    : undefined)
            }
          })
    }

    const connection = yield* herdrCoreThrough(...throughExec([herdrCore, 'connect']))
    let updateSessions: Effect.Effect<void, never, HostServices> = Effect.void
    const checkpointsRead = (tree: CheckpointTree | undefined) => session?.checkpointsRead?.(tree) ?? Effect.void

    const finished = yield* Effect.cached(
      Effect.andThen(
        Effect.suspend(() => updateSessions),
        Effect.andThen(checkout.bringBack, checkpointsRead(checkout.treeBroughtBack))
      )
    )

    let isFinished = false

    const isLeft = (exit: Exit.Exit<unknown, unknown>) => environments.isLeft(step.attemptId, exit)

    const bringBackOnExit = (exit: Exit.Exit<unknown, unknown>) =>
      Effect.gen(function* () {
        if (!isFinished && parks !== undefined && (yield* parks)) {
          yield* checkpointsRead(undefined)
          yield* updateSessions
          yield* environments.park(environment)

          return false
        }

        if (environments.isKept(environment) || isLeft(exit)) {
          yield* checkpointsRead(undefined)

          return false
        }

        yield* finished

        return true
      }).pipe(
        Effect.catch(error =>
          Effect.andThen(
            Effect.logWarning('environment_change_not_brought_back', {
              attempt: step.attemptId,
              reason: error.message
            }),
            // Without the change nothing may push this workspace as the Step's.
            Effect.andThen(checkpointsRead(undefined), forgetCheckouts(step.worktree))
          ).pipe(Effect.as(false))
        )
      )

    const idleRunEnvironment = Effect.gen(function* () {
      yield* Fiber.interrupt(secretsFiber)
      yield* executed(environment, {
        command: ['sh', '-c', endStepProcesses, 'sh', herdrCore, readCommandScript],
        user: '0'
      })
      yield* own(environment, cleanStepFiles, environmentRoot, guestHome, sessionsRoot)

      const note = {
        runId: step.runId,
        ...(step.repoBindingId === undefined ? undefined : { repoBindingId: step.repoBindingId }),
        hasLogin: subscription !== undefined,
        harnessId,
        harness,
        kitman,
        env,
        ...(parkedPostgres === undefined ? undefined : { postgres: parkedPostgres })
      }

      const noteText = yield* Effect.orDie(Schema.encodeEffect(RunNoteJson)(note))
      yield* lost(
        engine.writeFile(environment, runNoteFile, new TextEncoder().encode(environments.sign(environment, noteText)))
      )
      yield* lost(engine.setSecrets(environment, {}))
      yield* lost(engine.setNetwork(environment, noNetwork))
      yield* environments.idleForRun(environment, {
        runId: step.runId,
        repoBindingId: step.repoBindingId,
        hasLogin: subscription !== undefined
      })
    }).pipe(
      Effect.catch(error =>
        Effect.logWarning('run_environment_not_idled', {
          attempt: step.attemptId,
          environment,
          reason: error.message
        })
      )
    )

    // An attempt that is stopped may have its Output in, and its workspace delivered.
    yield* Effect.addFinalizer(exit =>
      Effect.gen(function* () {
        const broughtBack = yield* bringBackOnExit(exit)

        if (broughtBack && isFinished && isRunEnvironment && keepAfterFinish && Exit.isSuccess(exit))
          yield* idleRunEnvironment
      })
    )

    yield* checkpointsRead(checkout.treeNow)

    const following = Effect.map(
      followSessions({
        files,
        environment,
        guestHome: sessionsInConfigDir ? guestConfigDir : guestHome,
        home: sessionsInConfigDir ? step.configDir : homeHere,
        sessions: sessionsRoot,
        ...(sessionDatabase === undefined ? undefined : { database: sessionDatabase, backupProgram: kitman }),
        ...(subscription === undefined
          ? undefined
          : {
              rateLimits: {
                guestFile: `${guestConfigDir}/${claudeRateLimitsFileName}`,
                hostFile: `${step.configDir}/${claudeRateLimitsFileName}`
              }
            })
      }),
      ({ lastUpdate }) => void (updateSessions = lastUpdate)
    )

    return {
      workspace: stepCheckout,
      configDir: guestConfigDir,
      /** Claude Code as its maker ships it. */
      harness,
      ...(environmentNotice === undefined ? undefined : { environmentNotice }),
      ...(subscription === undefined
        ? undefined
        : {
            subscription: {
              kind: subscription.kind,
              file: `${guestLogin}/${subscription.file}` as const
            }
          }),
      launch,
      core: connection,
      /** Whether an earlier attempt left its agent at work in it. */
      isWorking,
      /** Whether an attempt that ends with `exit` leaves its agent at work in it, for the next claim of the Step. */
      isLeft,
      /**
       * Says that the agent started, which has the Environment deleted as the attempt ends unless it is parked again or
       * its agent is left at work.
       */
      started: environments.carriesOn(environment),
      setHosts: (allowed: readonly string[]) =>
        !isWorking && allowed.every(host => hosts.includes(host))
          ? Effect.void
          : onceOpened(onceEgressTakes(engine.setNetwork(environment, environmentNetwork(allowed, step.policy)))),
      /** What Egress refused of the Step because of a Secret, or its Kitman credential. */
      secretRefusals: engine.secretRefusals(environment),
      /** Whether `command` runs in the Environment. */
      runs: (command: string) =>
        executed(environment, {
          command: ['sh', '-c', isCommand, 'sh', command],
          env: { PATH: ownVariables.PATH }
        }).pipe(
          Effect.map(({ exitCode }) => exitCode === 0),
          Effect.mapError(attemptFailure),
          onceOpened
        ),
      /** `launch` with its files where this machine writes them, to be brought in with `bringConfig`. */
      hosted: (launch: HarnessLaunch): HarnessLaunch => ({
        ...launch,
        files: launch.files.map(file => ({ ...file, path: here(file.path) }))
      }),
      /** Has the Harness's sessions followed from now on. */
      followSessions: following,
      /** Brings the Step's config directory and its home in, and has the Harness's sessions followed from then on. */
      bringConfig: Effect.gen(function* () {
        const name = guestConfigDir.slice(environmentRoot.length + 1)

        if (parkedIn === undefined) yield* bringDirectory(environment, step.configDir, name)
        else {
          const [parts, next] = [`${environmentRoot}/parts`, `${guestConfigDir}-next`]
          // An attempt that could not start its agent may have left part of a transfer.
          yield* own(environment, 'rm -rf "$@"', parts, next)
          // The kept Environment has the sessions themselves, and these are copies of them.
          yield* bringDirectory(environment, step.configDir, `${name}-next`, [
            sessionsInConfigDir
              ? `--exclude=./${sessionsRoot}`
              : `--exclude=.${homeHere.slice(step.configDir.length)}/${sessionsRoot}`
          ])
          yield* own(environment, replaceConfig, guestConfigDir, attemptTempDirectory(guestConfigDir), next)
        }

        yield* own(environment, settle, guestConfigDir, attemptTempDirectory(guestConfigDir))

        if (subscription?.kind === 'normal')
          yield* executed(environment, {
            command: [
              'sh',
              '-c',
              subscription.harness === 'codex' ? linkCodexLogin : mountLogin,
              'sh',
              guestHome,
              `${guestLogin}/${subscription.file}`
            ],
            user: '0'
          }).pipe(
            Effect.filterOrFail(
              ({ exitCode }) => exitCode === 0,
              ({ output }) => new CheckEnvironmentLost({ reason: output.trim().slice(-400) || 'mount failed' })
            )
          )

        yield* following
      }).pipe(Effect.mapError(attemptFailure), onceOpened),
      /** The variables of the Harness's terminal, from those of the Step. */
      variables: (variables: Readonly<Record<string, string>>) => ({
        ...Object.fromEntries(
          Object.entries(variables).filter(
            ([name, value]) =>
              !underAny(step.policy.writablePaths, value) &&
              !(expectsPostgres && postgresUrl === undefined && name === 'POSTGRES_URL')
          )
        ),
        ...ownVariables
      }),
      /** The memory of its VM. */
      memoryMib,
      /** Hands on each process that the VM's kernel ends for memory, until it is interrupted. */
      followEndedForMemory: watch.follow,
      /** Until each process the VM's kernel ended for memory so far was handed on to `followEndedForMemory`. */
      endedForMemoryHandedOn: Effect.ignore(watch.ended),
      /**
       * For a Step that failed: fails when the kernel ended its Harness for memory, the Environment's VM has ended, or
       * Egress stopped since it was made.
       */
      requireRunning: (isHarness: (ended: EndedForMemory) => boolean) =>
        lost(engine.lossOf(environment)).pipe(
          Effect.flatMap(loss =>
            loss === undefined ? Effect.void : new CheckEnvironmentLost({ reason: `its VM ended: ${loss}` })
          ),
          Effect.andThen(watch.ended),
          Effect.flatMap(ended =>
            ended.some(isHarness)
              ? new CheckEnvironmentLost({
                  reason: `its Harness ran out of memory with ${inGib(memoryMib)}`,
                  outOfMemoryMib: memoryMib
                })
              : Effect.asVoid(unlessEgressStoppedSince(egressAtStart, { exitCode: undefined }))
          ),
          onceOpened
        ),
      /** Marks this Environment to be deleted after `finish` rather than kept idle for the Run. */
      discardAfterFinish: Effect.sync(() => {
        keepAfterFinish = false
      }),
      /** Brings what the agent wrote and changed to this machine, once; nothing of the Step may run in it any more. */
      finish: Effect.uninterruptible(
        Effect.andThen(
          Effect.sync(() => (isFinished = true)),
          finished
        )
      ).pipe(onceOpened)
    }
  }).pipe(Effect.mapError(attemptFailure))

export type StepEnvironment = Effect.Success<ReturnType<typeof openStepEnvironment>>
