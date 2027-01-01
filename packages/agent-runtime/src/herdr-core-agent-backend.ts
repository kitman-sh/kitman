import { redactSecretValues, type RunnerExecutionBackend } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { redactCredentials, redactCredentialText } from '@kitman/core/redaction'
import { resourcePool } from '@kitman/core/resource-class'
import { availableParallelism, homedir, loadavg } from 'node:os'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as Result from 'effect/Result'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'
import * as SubscriptionRef from 'effect/SubscriptionRef'
import { ChildProcessSpawner } from 'effect/process'
import { trustClaudeWorkspace } from './claude-workspace-trust'

import {
  AgentBackend,
  herdrSandboxBackends,
  refuseAgentRequest,
  type AgentBackendOutcome,
  type AgentBackendRequest
} from './agent-backend'
import type { AgentForgeAccess } from './agent-forge'
import {
  AgentStepFailure,
  failed,
  firstMessage,
  harnessConfigUnwritable,
  herdrAttemptLeased,
  carriedLoginHosts,
  carriedProviderHosts,
  kitMcpHosts,
  prepareHarness,
  requireKitCommands,
  runsOnHost,
  stepSandboxPolicy,
  attemptTempDirectory,
  writeHarnessFiles
} from './agent-step-attempt'
import type { EnvironmentSecretRefusal } from './egress/secret-refusals'
import { claudeKeyVariable, claudeSubscriptionVariable, optionalEnv } from './env'
import { type HarnessAdapter, providerKeyHosts, referencedLoginSecrets, sandboxedLaunch } from './harness-adapters'
import { prepareDockerHome } from './docker-home'
import { lacksHarnessKey, loginOnlyProvidersIn, vmKeyVariables, withoutSubscriptionToken } from './harness-keys'
import { dockerSecretProxySocket, startDockerSecretProxy } from './docker-secret-proxy'
import {
  dockerExecArgv,
  dockerHome,
  dockerVerificationQueueSocket,
  dockerVerificationQueueSocketName,
  removeRunnerContainers,
  RunnerLabel,
  startDockerSandbox,
  type DockerSandbox
} from './docker-sandbox'
import {
  HerdrCore,
  HerdrCoreConnectionLost,
  type HerdrCoreConnectError,
  type HerdrCoreConnection,
  type HerdrCoreEvent,
  type HerdrCoreRequestError,
  type HerdrCoreTerminal,
  type HerdrCoreValue
} from './herdr-core-connection'
import {
  harnessesUnsupportedInDocker,
  harnessesUnsupportedInSrt,
  inheritedEnvironment,
  pinnedSrtCommand,
  pinnedSrtStepCommand,
  srtArgv,
  srtStepArgv,
  srtCacheEnvironment,
  srtInheritedEnv,
  withOnlyEnvironment,
  writeSrtSettings,
  type SrtCommand
} from './srt-sandbox'
import { worktreeSessionDirectory } from './harness-sessions'
import {
  verifyQueueProxiedVariable,
  verifyQueueSocketVariable,
  verifyQueueTokenVariable,
  verifyQueueUrlVariable,
  type VerificationQueueAccess
} from './local-verification-queue'
import type { EndedForMemory } from './environment/memory-watch'
import { environmentLostOutcome, openStepEnvironment, type StepEnvironments } from './environment/step-environment'
import { tempDirectoryScoped } from './temp-directory'
import { parseSecretRefusals, type SecretRefusal, secretRefusalLog, type SecretRegistry } from './secret-proxy'
import {
  carriesLogin,
  environmentSecretRegistry,
  requireSecretHosts,
  requireSecretsInHeaders,
  stepSecretDirectory,
  runnerSecretOwner,
  secretReferences,
  stepSecretRegistry,
  type StepSecretRegistry
} from './step-secrets'
import { secretReference } from '@kitman/core/secret'
import { withStepHerdrCore } from './step-herdr-core'
import { StepProcesses, stepProcessEnvironment, type StepMemoryWatch, type StepProcessesValue } from './step-processes'
import { reservedSecretRefusal } from './reserved-secrets'
import { threadBudgetEnvironment } from './thread-budget'

const launchTimeout = '120 seconds'

/** How long a blocked status at launch lasts before it is the agent's own, not its startup's. */
const startupBlockedMs = 5_000

const briefTries = 3

/** How long a starting pane's output has to settle before its brief goes in, on a host with a core free for each task. */
const paneSettleBaseMs = 120_000

/** Two panes' settle windows and launches stay well within the 20 minutes a Step may show no progress. */
const paneSettleMaxMs = 360_000

const paneSettlePoll = '500 millis'

/** The time a starting pane has to settle: panes start slower the more runnable tasks each core has. */
export const paneSettleMs = (load1m: number, cores: number) =>
  Math.min(paneSettleMaxMs, Math.round(paneSettleBaseMs * Math.max(1, load1m / Math.max(1, cores))))

/** herdr-core refuses a send this way while the terminal is still starting and its output has not settled. */
const paneStarting = (error: HerdrCoreConnectError) =>
  Predicate.isTagged(error, 'HerdrCoreRpcError') && error.kind === 'unavailable'

const reconnectWindowMs = 30_000

const reconnectDelay = '250 millis'

/** How much of a blocked agent's screen its failure summary quotes. */
const blockedScreenChars = 600

/** The end of a screen's text, without its frame. Redacted before it is cut, as part of a Secret is not recognized. */
const screenEnd = (screen: string, secrets: Readonly<Record<string, string>>) => {
  const rows = redactCredentialText(redactSecretValues(Object.entries(secrets))(screen))
    .split('\n')
    .map(row => row.trimEnd().replaceAll(/\s{3,}/g, '  '))
    .filter(row => !/^[\s─━═│┃║╭╮╰╯┌┐└┘├┤┬┴┼\-_=|]*$/.test(row))

  const kept: string[] = []
  let room = blockedScreenChars

  for (const row of rows.toReversed()) {
    if (row.length > room) {
      if (room > 1) kept.unshift(`${row.slice(0, room - 1)}…`)
      break
    }

    kept.unshift(row)
    room -= row.length + 1
  }

  return kept.join('\n')
}

/** How many times an agent idle with no Output is told to submit before its Step fails; waking by itself restores them. */
const idleReminders = 2

const idleReminder =
  'Your turn ended without an Output, so this Step is not finished. If your work is done, submit your Output now with the Kitman MCP tool submit_output. If you are waiting for a background command, wait for it within this turn, then submit. The Step fails if you stay idle without submitting.'

const memoryNote = (limitBytes: number) =>
  `The operating system ended at least one command you started, for lack of memory: such a command ends with exit code 137 or "Killed". What a Step runs may take ${(limitBytes / 1024 ** 3).toFixed(1)} GiB together on this machine. Your Step goes on. Run it so that it needs less memory, or say in your Output what could not be run.`

/** What the attempt has seen of its terminal; `end` stays once set. */
type Seen = {
  readonly status: string | null
  readonly turn: number
  readonly end: 'lost' | 'finished' | 'unreachable' | undefined
}

const StatusData = Schema.Struct({ status: Schema.NullOr(Schema.Struct({ state: Schema.String })) })

const TurnData = Schema.Struct({ turn: Schema.Finite })

const observe = (seen: Seen, address: string, event: HerdrCoreEvent): Seen => {
  if (event.type === 'snapshot') {
    const terminal = event.terminals.find(candidate => candidate.address === address)

    if (terminal === undefined || terminal.state !== 'live') return { ...seen, end: seen.end ?? 'finished' }

    const status = terminal.status?.state ?? null
    // A live program's status turns null only once it has gone and herdr-app's `keep` put a shell in its place.
    const lost = status === null && seen.status !== null

    return { status, turn: terminal.turn ?? seen.turn, end: seen.end ?? (lost ? 'lost' : undefined) }
  }

  if (event.terminal !== address) return seen

  switch (event.kind) {
    case 'status':
      return Option.match(Schema.decodeUnknownOption(StatusData)(event.data), {
        onNone: () => seen,
        onSome: data => ({ ...seen, status: data.status?.state ?? null })
      })
    case 'turn':
      return Option.match(Schema.decodeUnknownOption(TurnData)(event.data), {
        onNone: () => seen,
        onSome: data => ({ ...seen, turn: data.turn })
      })
    case 'lost':
      return { ...seen, end: seen.end ?? 'lost' }
    case 'finished':
    case 'removed':
      return { ...seen, end: seen.end ?? 'finished' }
    default:
      return seen
  }
}

/** Follows the attempt's terminal, resubscribing after a core restart; unreachable once no subscription comes back in time. */
const follow = (
  core: HerdrCoreValue,
  attemptId: string,
  address: string,
  seen: SubscriptionRef.SubscriptionRef<Seen>
) =>
  Effect.gen(function* () {
    let lostSince: number | undefined

    for (;;) {
      const subscription = core.events({ labels: { 'kitman.attempt': attemptId } }).pipe(
        Stream.runForEach(event =>
          Effect.andThen(
            Effect.sync(() => (lostSince = undefined)),
            SubscriptionRef.update(seen, current => observe(current, address, event))
          )
        ),
        Effect.ignore
      )

      const since = lostSince

      yield* since === undefined
        ? subscription
        : Effect.raceFirst(
            subscription,
            Effect.flatMap(Clock.currentTimeMillis, now =>
              Effect.sleep(Math.max(0, since + reconnectWindowMs - now)).pipe(
                Effect.andThen(Effect.suspend(() => (lostSince === undefined ? Effect.never : Effect.void)))
              )
            )
          )

      const now = yield* Clock.currentTimeMillis

      lostSince ??= now

      if (now - lostSince >= reconnectWindowMs)
        return yield* SubscriptionRef.update(seen, current => ({ ...current, end: current.end ?? 'unreachable' }))

      yield* Effect.sleep(reconnectDelay)
    }
  })

type Request<A> = (connection: HerdrCoreConnection) => Effect.Effect<A, HerdrCoreRequestError>

/**
 * Sends each request on one connection, reopened within the reconnect window once a core restart loses it. The lost
 * request may have taken effect, so `onLost` runs on the new connection in its place, or `'fail'` gives up.
 */
const requester = (core: HerdrCoreValue, scope: Scope.Scope) => {
  let current: HerdrCoreConnection | undefined

  const open = core.connect.pipe(
    Effect.retry({
      while: error => Predicate.isTagged(error, 'HerdrCoreConnectionLost'),
      schedule: Schedule.spaced(reconnectDelay)
    }),
    Effect.timeoutOrElse({
      duration: reconnectWindowMs,
      orElse: () => Effect.fail(new HerdrCoreConnectionLost({ method: 'connect' }))
    }),
    Effect.tap(connection => Effect.sync(() => (current = connection))),
    Scope.provide(scope)
  )

  return <A>(request: Request<A>, onLost: Request<A> | 'fail' = request) =>
    Effect.suspend(() => (current === undefined ? open : Effect.succeed(current))).pipe(
      Effect.flatMap(connection =>
        request(connection).pipe(
          Effect.catchTag('HerdrCoreConnectionLost', error => {
            current = undefined

            return onLost === 'fail' ? Effect.fail(error) : Effect.flatMap(open, onLost)
          })
        )
      )
    )
}

type Call = <A>(request: Request<A>, onLost?: Request<A> | 'fail') => Effect.Effect<A, HerdrCoreConnectError>

/** The stop key, a kill if the terminal is still live after `teardownDelayMs`, then rm; a gone terminal is no error. */
const stopTerminal = (call: Call, address: string, teardownDelayMs: number) =>
  Effect.gen(function* () {
    yield* Effect.ignore(call(connection => connection.interrupt(address)))

    if (teardownDelayMs > 0) yield* Effect.sleep(teardownDelayMs)

    const after = yield* Effect.option(call(connection => connection.get(address)))

    if (Option.isSome(after) && after.value.state === 'live')
      yield* Effect.ignore(call(connection => connection.kill(address)))

    yield* Effect.ignore(call(connection => connection.rm(address)))
  })

const removeLabelledTerminals = (
  connection: HerdrCoreConnection,
  labels: Readonly<Record<string, string>>,
  teardownDelayMs: number
) =>
  Effect.flatMap(connection.list({ labels, all: true }), leftovers =>
    Effect.forEach(leftovers, ({ address }) => stopTerminal(request => request(connection), address, teardownDelayMs), {
      concurrency: 'unbounded',
      discard: true
    })
  )

/** Stops and removes every terminal labelled for `runnerId`: what a crash, or a connection that never came back, left. */
export const removeRunnerTerminals = (connection: HerdrCoreConnection, runnerId: string, teardownDelayMs = 250) =>
  removeLabelledTerminals(connection, { 'kitman.runner': runnerId }, teardownDelayMs)

/** Stops and removes the terminals of one attempt, which the process that ran it left as it crashed. */
export const removeAttemptTerminals = (connection: HerdrCoreConnection, attemptId: string, teardownDelayMs = 250) =>
  removeLabelledTerminals(connection, { 'kitman.attempt': attemptId }, teardownDelayMs)

/** Whether an agent that was given its brief is still in `terminal`. */
export const isAtWork = ({ state, status, turn = 0 }: Pick<HerdrCoreTerminal, 'state' | 'status' | 'turn'>) =>
  state === 'live' &&
  status !== null &&
  status !== undefined &&
  (turn > 0 || status.state === 'working' || status.state === 'blocked')

const until = (seen: SubscriptionRef.SubscriptionRef<Seen>, done: (seen: Seen) => boolean) =>
  SubscriptionRef.changes(seen).pipe(
    Stream.filter(done),
    Stream.runHead,
    Effect.flatMap(head => Option.match(head, { onNone: () => Effect.never, onSome: Effect.succeed }))
  )

/** Any sign from the Harness since `turn`: the terminal ended, the agent is busy, or another turn went by. */
const stirredSince = (turn: number) => (last: Seen) =>
  last.end !== undefined || last.status === 'working' || last.status === 'blocked' || last.turn > turn

/** A status the agent stays in for `graceMs`: a `blocked` or `error` it leaves by itself is no reason to fail its Step. */
const lastingStatus = (seen: SubscriptionRef.SubscriptionRef<Seen>, status: string, graceMs: number) =>
  Effect.gen(function* () {
    while (true) {
      const entered = yield* until(seen, last => last.status === status)
      const left = yield* until(seen, last => last.status !== status).pipe(Effect.timeoutOption(graceMs))

      if (Option.isNone(left)) return entered
    }
  })

type StopSignal = 'terminal_ended' | 'turn_ended' | 'blocked' | 'error' | 'output_submitted' | 'idle'

type EndSignal =
  | StopSignal
  | 'canceled'
  | 'step_timeout'
  | 'launch_timeout'
  | 'setup_prompt'
  | 'connection_lost'
  | 'prompt_failed'
  | 'pane_unsettled'

type Stop = { readonly seen: Seen; readonly signal: StopSignal }

const signalled =
  (signal: StopSignal) =>
  (seen: Seen): Stop => ({ seen, signal })

/** Waits for the Output to be accepted, then lets the agent finish its last message for `graceMs`. */
const submittedAndGraced = (input: {
  readonly outputSubmitted: Effect.Effect<boolean>
  readonly outputPollMs: number
  readonly graceMs: number
  readonly latest: Effect.Effect<Seen>
}) =>
  Effect.gen(function* () {
    while (!(yield* input.outputSubmitted)) yield* Effect.sleep(input.outputPollMs)

    yield* Effect.sleep(input.graceMs)

    return signalled('output_submitted')(yield* input.latest)
  })

/**
 * The agent's stop that ends its Step: its terminal ended, it stayed blocked or in its error state, it stayed idle
 * past every reminder, or its Output was accepted and the grace after it ran out. A turn ending is no such stop:
 * Harnesses wake an agent by themselves, as for a background command that exits.
 */
const lastingStop = (input: {
  readonly seen: SubscriptionRef.SubscriptionRef<Seen>
  readonly promptTurn: number
  readonly blockedGraceMs: number
  readonly idleGraceMs: number
  readonly outputSubmitted: Effect.Effect<boolean>
  readonly outputPollMs: number
  /** What the core says now, as `seen` goes stale while the core restarts. */
  readonly latest: Effect.Effect<Seen>
  /** The turn the reminder went in at, if it was sent. */
  readonly remind: Effect.Effect<number | undefined>
}) =>
  Effect.gen(function* () {
    let reminders = idleReminders
    // Working up to this turn is the reply to a reminder, not the agent waking by itself.
    let remindedTurn = -1

    const watch = Effect.gen(function* () {
      while (true) {
        const stopped = yield* Effect.raceAllFirst([
          // Going blocked or into an error ends a turn too, so a turn counts only once the agent has really stopped.
          Effect.map(
            until(
              input.seen,
              last =>
                last.end !== undefined ||
                (last.turn > input.promptTurn && !['blocked', 'working', 'error'].includes(last.status ?? ''))
            ),
            seen => signalled(seen.end === undefined ? 'turn_ended' : 'terminal_ended')(seen)
          ),
          Effect.map(lastingStatus(input.seen, 'blocked', input.blockedGraceMs), signalled('blocked')),
          // A Harness idle in its error state, as Pi after its provider refused it, wakes on nothing a reminder can fix.
          Effect.map(lastingStatus(input.seen, 'error', input.idleGraceMs), signalled('error'))
        ])

        if (stopped.signal !== 'turn_ended' || (yield* input.outputSubmitted)) return stopped

        const stirred = stirredSince(stopped.seen.turn)
        const waited = yield* until(input.seen, stirred).pipe(Effect.timeoutOption(input.idleGraceMs))
        const last = Option.isSome(waited) ? waited.value : yield* input.latest

        if (stirred(last)) continue

        // `turn` goes up each time the status leaves `working`, so this holds for a wake no event showed.
        const lastWorkedTurn = last.turn - 1

        if (lastWorkedTurn > remindedTurn) reminders = idleReminders

        if (yield* input.outputSubmitted) return stopped

        if (reminders === 0) return signalled('idle')(stopped.seen)

        reminders -= 1
        remindedTurn = (yield* input.remind) ?? Math.max(remindedTurn, lastWorkedTurn)
      }
    })

    // herdr can miss the turn ending, so an accepted Output ends the Step by itself.
    const accepted = submittedAndGraced({
      outputSubmitted: input.outputSubmitted,
      outputPollMs: input.outputPollMs,
      graceMs: input.idleGraceMs,
      latest: input.latest
    })

    return yield* Effect.raceFirst(watch, accepted)
  })

const aborted = (signal: AbortSignal | undefined) =>
  signal === undefined
    ? Effect.never
    : Effect.callback<void>(resume => {
        const abort = () => resume(Effect.void)

        if (signal.aborted) return abort()
        signal.addEventListener('abort', abort, { once: true })

        return Effect.sync(() => signal.removeEventListener('abort', abort))
      })

const canceled = { status: 'canceled', reason: 'canceled' } as const

/** Claude Code's or Codex's error when the API refuses its login or refresh token, shown in its terminal. */
const loginRefusedError =
  /(OAuth token revoked|OAuth access token is invalid|Login expired)\W{0,12}Please run \/login|Your access token could not be refreshed because your refresh token (?:was already used|was revoked|has expired)\.?/i

const setupPromptPoll = '1 second'

const screenTail = (screen: string) => screen.split('\n').slice(-12)

const loginRefused = (screen: string) => loginRefusedError.test(screenTail(screen).join(' '))

/**
 * The menus of Claude Code's folder trust and Code Mode prompts, which the Runner answers in `.claude.json` before
 * launch, so a new attempt gets past them. Both options must stand as menu lines, so quoting one does not count.
 */
const setupPrompts = [
  {
    name: 'folder trust prompt',
    confirm: /^Yes, I trust this folder$/,
    cancel: /^No, (exit|continue without these permissions)$/
  },
  { name: 'Code Mode prompt', confirm: /^Yes, turn on Code Mode$/, cancel: /^No, start without it$/ }
]

const menuOption = (line: string) => line.replace(/^[\s❯›>]*(\d+\.\s*)?/, '').trim()

/**
 * Claude Code's dialog for a directory it is given with --add-dir: its title on a line of its own, then the path,
 * a body that wraps to the terminal, and its two options as adjacent menu lines, so it is read as one dialog over a
 * taller tail than a bare menu.
 */
const addedDirectoryDialog = {
  name: 'trust prompt for an added directory',
  lines: 30,
  title: /^Adding a new directory:\s*([~/].*)?$/,
  path: /^[~/]/,
  confirm: /^Yes, add it$/,
  cancel: /^No, (exit|leave it out)$/
}

const atAddedDirectoryDialog = (screen: string) => {
  const { lines, title, path, confirm, cancel } = addedDirectoryDialog

  const rows = screen
    .trimEnd()
    .split('\n')
    .slice(-lines)
    .map(row => menuOption(row.replace(/^[─│╭|]+/, '')))

  const menu = rows.findLastIndex(
    (row, index) =>
      (confirm.test(row) && cancel.test(rows[index + 1] ?? '')) ||
      (cancel.test(row) && confirm.test(rows[index + 1] ?? ''))
  )

  const heading = rows.findLastIndex((row, index) => index < menu && title.test(row))

  if (menu < 0 || heading < 0) return false

  const directory = title.exec(rows[heading] ?? '')?.[1] ?? rows.slice(heading + 1, menu).find(row => row !== '')

  return directory !== undefined && path.test(directory)
}

const setupPromptOn = (screen: string, harness: string) => {
  if (harness === 'claude' && atAddedDirectoryDialog(screen)) return addedDirectoryDialog.name

  const options = screenTail(screen).map(menuOption)

  return setupPrompts.find(
    ({ confirm, cancel }) => options.some(option => confirm.test(option)) && options.some(option => cancel.test(option))
  )?.name
}

/**
 * Runs `argv` with the workspace added to the paths mise trusts where it runs. MISE_TRUSTED_CONFIG_PATHS replaces
 * mise's `trusted_config_paths` setting, so it starts from that setting's value there, read through the Harness's
 * mise shim when mise itself is not on PATH. mise cannot read a path with a colon in that list, so a value with one
 * is left as it is. The lookup runs from `/`, as mise and its shims fail in the untrusted workspace.
 */
export const withMiseTrust = (workspace: string, argv: readonly string[]) => [
  'sh',
  '-c',
  `w=$1; shift
if t=$(cd / &&
  { m=$(command -v mise) || { m=$(command -v "$1") && m=$(readlink -f "$m") && [ "\${m##*/}" = mise ]; }; } &&
  "$m" settings get trusted_config_paths 2>/dev/null); then
  case $t in
    *\\\\*|*:*) ;;
    *) t=$(cd / && printf '%s' "$t" | sed 's/^\\[//; s/\\]$//; s/^"//; s/"$//; s/", "/:/g'); export MISE_TRUSTED_CONFIG_PATHS="\${t:+$t:}$w" ;;
  esac
else
  export MISE_TRUSTED_CONFIG_PATHS="\${MISE_TRUSTED_CONFIG_PATHS:+$MISE_TRUSTED_CONFIG_PATHS:}$w"
fi
exec "$@"`,
  'sh',
  workspace,
  ...argv
]

const promptTail = 24

const sentenceEnd = /[.…!,;]$/

const shortChoice = (choice: string) => choice !== '' && !/\d/.test(choice) && choice.split(/\s+/).length <= 3

const asks = (line: string) =>
  /[?:]\s*(\[[^\]]*\]|\([^)]*\))?\s*:?$/.test(line) ||
  /^\?\s/.test(line) ||
  /[[(](y\/n|yes\/no)[\])]|\b(y\/n|yes\/no)\s*:?$/i.test(line) ||
  /\bpress (enter|return|any key)\b/i.test(line)

/** The text of a menu option behind a cursor, radio button, checkbox or number; bullets and ticks are left to logs. */
const optionText = (line: string) => {
  const text = /^([❯›>●○◯◉◆◇□■☐☑]|\d+[.)]\s|\[[ x✓]?\]|\([ x•]?\))\s*(.*)$/i.exec(line)?.[2]

  return text !== undefined && !sentenceEnd.test(line) && text.split(/\s+/).length <= 8 ? text : undefined
}

const markedOption = (line: string) => optionText(line) !== undefined

const cursorOn = (line: string) => /^[❯›>]/.test(line)

const keyHelp = (line: string) =>
  /\b(enter|return|esc|tab|space)\b|[←→↑↓]|\b[yn](\/[a-z])+\b/i.test(line) &&
  /\b(select|confirm|navigate|submit|cancel|toggle|choose|move)\b/i.test(line)

const inlineChoices = (line: string) => {
  const choices = line.split(/\s{2,}|\s*[|/·•]\s*/)

  return !sentenceEnd.test(line) && choices.length >= 2 && choices.every(shortChoice)
}

/** A short line with no mark, which is an option only beside a marked one, as a cursor marks one option of a menu. */
const plainOption = (line: string) => !sentenceEnd.test(line) && shortChoice(line) && !inlineChoices(line)

const answerRow = (line: string) => markedOption(line) || keyHelp(line) || inlineChoices(line) || plainOption(line)

const indent = (line: string) => line.search(/\S/)

/**
 * The heading of the menu that `lines` end at, from `after` on: the line above its options, which line up with the
 * text of its first marked option, or the paragraph above them. A menu shows a cursor on one option or key help, which
 * a log's list lacks.
 */
const menuHeading = (raw: readonly string[], lines: readonly string[], after: number) => {
  const first = lines.findIndex((line, at) => at > after && markedOption(line))

  if (first === -1) return -1

  const column = indent(raw[first] ?? '') + (lines[first] ?? '').length - (optionText(lines[first] ?? '') ?? '').length

  const listedAbove = (at: number) =>
    lines[at] !== '' && plainOption(lines[at] ?? '') && indent(raw[at] ?? '') >= column

  let heading = first - 1

  while (heading >= 0 && listedAbove(heading)) heading--

  while (heading >= 0 && lines[heading] === '') heading--

  const below = lines.slice(heading + 1)

  const options = below.filter(
    (line, at) => markedOption(line) || (plainOption(line) && indent(raw[heading + 1 + at] ?? '') >= column)
  ).length

  const title = lines[heading] ?? ''
  const selecting = below.filter(cursorOn).length === 1 || below.some(keyHelp)

  return heading >= after && options >= 2 && selecting && !markedOption(title) && !sentenceEnd.test(title)
    ? heading
    : -1
}

/** The prompt a screen ends at, as one line, or `undefined` when its last words ask for nothing. */
export const promptAsked = (screen: string) => {
  const raw = screen.trimEnd().split('\n').slice(-promptTail)
  const lines = raw.map(line => line.trim())

  const last = lines.findLastIndex(line => line !== '' && (asks(line) || !answerRow(line)))
  const rows = lines.slice(last + 1).filter(line => line !== '')

  if (rows.some(plainOption) && !rows.some(markedOption)) return undefined

  const question = asks(lines[last] ?? '') ? last : menuHeading(raw, lines, last)

  if (question === -1) return undefined

  const paragraphStart = lines.slice(0, question).findLastIndex(line => line === '') + 1

  return lines
    .slice(paragraphStart)
    .filter(line => line !== '')
    .join(' ')
}

const addsDirectory = (args: ReadonlyArray<string>, directory: string) =>
  args.some((arg, index) => arg === directory && args[index - 1] === '--add-dir')

type AttemptOptions = {
  readonly core: HerdrCoreValue
  readonly teardownDelayMs: number
  readonly briefAckMs: number
  /** How long a starting pane may take to settle before its brief goes in, read as each pane starts. */
  readonly paneSettleMs: Effect.Effect<number>
  readonly blockedGraceMs: number
  readonly idleGraceMs: number
  readonly outputPollMs: number
  readonly memoryPollMs: number
  readonly memoryBurstMs: number
  /** The Harness's home, where Claude Code keeps its folder trust and Pi the login a Step copies. */
  readonly home: string
  readonly srtCommand?: SrtCommand
  /** What runs srt around an agent whose Step holds Secret references, swapping them for values. */
  readonly srtStepCommand?: SrtCommand
  /** How often Kitman is asked which of the Step's Secrets were revoked. */
  readonly secretRevocationMs: number
  /** Each Harness's binary that starts in srt, from `harnessesInSrt`. */
  readonly srtBinaries?: Readonly<Record<string, string>>
  readonly docker?: DockerSandbox
  readonly environments?: StepEnvironments
  readonly stepProcesses: StepProcessesValue
  readonly threadBudget: Effect.Effect<number | undefined>
  readonly verificationQueue: Effect.Effect<VerificationQueueAccess | undefined>
}

/**
 * Records each request that was refused because of a Secret, without a value and once for each reference, host and
 * reason, and revokes the Step's Secrets that Kitman says were deleted or replaced, while the attempt's scope lasts.
 * What was refused is read once more as the scope closes.
 */
const watchSecrets = <R>(
  refusals: Effect.Effect<readonly SecretRefusal[], never, R>,
  { revoke }: { readonly revoke: (names: readonly string[]) => Effect.Effect<readonly string[], Error> },
  request: AgentBackendRequest,
  revocationMs: number
) =>
  Effect.gen(function* () {
    const recorded = new Set<string>()

    const record = Effect.gen(function* () {
      for (const refusal of yield* refusals) {
        const key = `${refusal.reference ?? ''}\n${refusal.host}\n${refusal.reason}`

        if (recorded.has(key)) continue
        recorded.add(key)
        yield* Effect.logWarning(
          'secret_reference_refused',
          refusal.reference ?? 'tunnel',
          refusal.host,
          refusal.reason
        )

        if (request.recordRefusal !== undefined) yield* request.recordRefusal(refusal)
      }
    })

    yield* Effect.addFinalizer(() => record)
    yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep('1 second'), record)))

    if (request.revokedSecrets === undefined) return
    const revokedSecrets = request.revokedSecrets

    yield* Effect.forkScoped(
      Effect.forever(
        Effect.sleep(revocationMs).pipe(
          Effect.andThen(revokedSecrets),
          Effect.flatMap(revoke),
          Effect.tap(revoked =>
            revoked.length === 0 ? Effect.void : Effect.logWarning('secret_references_revoked', revoked.join(', '))
          ),
          Effect.catch(error => Effect.logWarning('secret_revocation_unchecked', error.message))
        )
      )
    )
  })

/** The refusals the Step's own proxy logs, each read once, before the registry's directory goes. */
const loggedRefusals = (registry: StepSecretRegistry) =>
  Effect.map(FileSystem.FileSystem, fs => {
    const log = secretRefusalLog(registry.file)
    let read = 0

    const unread = Effect.gen(function* () {
      const size = Number((yield* fs.stat(log)).size)

      if (size <= read) return Option.none<Uint8Array>()

      return yield* Effect.scoped(
        Effect.flatMap(fs.open(log), file =>
          Effect.andThen(file.seek(BigInt(read), 'start'), file.readAlloc(size - read))
        )
      )
    }).pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()))

    return Effect.gen(function* () {
      const bytes = yield* unread

      if (Option.isNone(bytes)) return []
      // A line cut short by a write still under way is read next time.
      const complete = bytes.value.lastIndexOf(0x0a) + 1

      read += complete

      return parseSecretRefusals(new TextDecoder().decode(bytes.value.subarray(0, complete)))
    })
  })

const refusedByEgress = ({ reference, host, port, detail }: EnvironmentSecretRefusal): SecretRefusal => ({
  reference,
  host: host === undefined ? `an unnamed host at port ${port}` : port === 443 ? host : `${host}:${port}`,
  reason: detail
})

/**
 * What signs `adapter` in from the Runner's environment: its provider `keys`, and its owner's subscription token where
 * neither those nor the Step's `secrets` hold a key, unless subscription logins are blocked for the Step.
 */
const runnerLogin = (
  adapter: HarnessAdapter,
  { secrets = {}, policies }: Pick<AgentBackendRequest['launch'], 'secrets' | 'policies'>
) =>
  Effect.gen(function* () {
    const names = referencedLoginSecrets(adapter)
    const keys = yield* inheritedEnvironment(names)

    const accepted =
      policies?.subscriptions !== undefined || names.some(name => name in keys || name in secrets)
        ? undefined
        : adapter.subscription

    const token = accepted === undefined ? undefined : yield* optionalEnv(accepted.variable)

    return {
      keys,
      takesSubscription: accepted !== undefined,
      subscription: accepted === undefined || token === undefined ? undefined : { ...accepted, token }
    }
  })

/**
 * What Egress swaps for a Step in an Environment: its own Secrets, the token of its forge, and the Runner's key unless
 * one of the Secrets is a key or the Step uses the owner's subscription login (whose hosts Egress does not decrypt).
 */
const environmentSecrets = (
  harness: string,
  secrets: Readonly<Record<string, string>>,
  { references, registry }: ReturnType<typeof secretReferences>,
  forge: AgentForgeAccess | undefined,
  usesSubscription: boolean
) =>
  Effect.gen(function* () {
    const extraRegistry: Record<string, { readonly value: string; readonly hosts: readonly string[] }> = {}
    const variables = new Map(Object.entries(forge?.env ?? {}))

    if (!usesSubscription)
      for (const keyVariable of vmKeyVariables(harness)) {
        if (keyVariable in secrets) continue
        const key = yield* optionalEnv(keyVariable)

        if (key === undefined) continue
        const reference = secretReference(runnerSecretOwner, keyVariable)
        extraRegistry[reference] = { value: key, hosts: providerKeyHosts.get(keyVariable) ?? [] }
        variables.set(keyVariable, reference)
      }

    const held = yield* environmentSecretRegistry(
      {
        ...registry,
        ...(forge === undefined ? undefined : { [forge.reference]: forge.entry }),
        ...extraRegistry
      },
      references
    )

    return { ...held, variables: Object.fromEntries(variables) }
  })

const openedEnvironment = (
  request: AgentBackendRequest,
  environments: StepEnvironments | undefined,
  referenced: ReturnType<typeof secretReferences>
) =>
  Effect.gen(function* () {
    if (environments === undefined)
      return yield* new AgentStepFailure({ reason: 'sandbox_unavailable', summary: '`vm` is not available.' })

    const { attempt } = request.attempt
    const { policy } = request.sandbox

    const hostConfigDir =
      request.launch.session?.configDir ??
      (yield* tempDirectoryScoped(yield* FileSystem.FileSystem, { prefix: 'kitman-harness-' }).pipe(Effect.orDie))

    const forge = request.launch.session?.forge
    const usesSubscription = request.launch.wayIn === 'subscription'

    const secrets = yield* environmentSecrets(
      request.launch.brief.harness,
      request.launch.secrets ?? {},
      referenced,
      forge,
      usesSubscription
    )

    const openedAt = yield* Clock.currentTimeMillis

    const environment = yield* openStepEnvironment(environments, {
      runnerId: request.runnerId,
      attemptId: attempt.id,
      runId: attempt.runId,
      workspaceId: attempt.workspaceId,
      repoBindingId: request.workspace.repoBindingId,
      ...(request.workspace.expectsPostgres === true ? { expectsPostgres: true } : undefined),
      worktree: request.workspace.path,
      configDir: hostConfigDir,
      policy,
      secrets: secrets.held,
      expectedMemoryMib: request.expectedMemoryMib,
      launch: { ...request.launch, secrets: referenced.references }
    })

    if (forge !== undefined) yield* Effect.forkScoped(forge.renewing(secrets.hold))

    return {
      ...environment,
      hostConfigDir,
      /** The Runner's key for Claude Code, and how its forge is reached, each with the reference it is swapped for. */
      references: secrets.variables,
      registry: secrets,
      /**
       * One that was parked had its earlier refusals recorded by the attempt that they were of; an agent at work may have
       * more since then.
       */
      refusals: environment.secretRefusals.pipe(
        Effect.map(refusals =>
          refusals.filter(({ lastAt }) => environment.isWorking || lastAt >= openedAt).map(refusedByEgress)
        ),
        Effect.orElseSucceed(() => [])
      )
    }
  })

/** Reads a setup token straight from its read-only mount into `CLAUDE_CODE_OAUTH_TOKEN`, with no copy elsewhere. */
const withSetupTokenFromMount = (file: string, argv: readonly string[]): readonly [string, ...string[]] => [
  'sh',
  '-c',
  `f=$1; shift
t=$(sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$f") && [ -n "$t" ] || { echo "No setup token in $f" >&2; exit 1; }
${claudeSubscriptionVariable}=$t exec "$@"`,
  'sh',
  file,
  ...argv
]

/** The request without a subscription token among its Secrets, while subscription logins are blocked for the Step. */
const withoutBlockedLogin = (request: AgentBackendRequest): AgentBackendRequest => {
  const { policies, secrets, secretDestinations } = request.launch

  if (policies?.subscriptions === undefined || secrets === undefined) return request

  return {
    ...request,
    launch: {
      ...request.launch,
      secrets: withoutSubscriptionToken(secrets),
      ...(secretDestinations === undefined
        ? undefined
        : { secretDestinations: withoutSubscriptionToken(secretDestinations) })
    }
  }
}

/** Why the Step may not start, as subscription logins are blocked for it and nothing else signs its Harness in here. */
const missingKey = ({ launch, attempt, sandbox }: AgentBackendRequest, home: string) => {
  const blocked = launch.policies?.subscriptions

  if (blocked === undefined) return Effect.undefined
  const model = launch.brief.model ?? attempt.attempt.execution.metadata.model

  return lacksHarnessKey({
    level: blocked.level,
    harness: launch.brief.harness,
    model: RuntimeType.isString(model) ? model : undefined,
    backend: sandbox.backend,
    home,
    secrets: launch.secrets ?? {}
  })
}

const runAttempt = (request: AgentBackendRequest, options: AttemptOptions) =>
  Effect.gen(function* () {
    if (!herdrAttemptLeased(request.runnerId, request.attempt))
      return failed('lease_invalid', 'Parent LoopStep lease or runtime was invalid.')

    if (request.signal?.aborted === true) return canceled

    const keyless = yield* missingKey(request, options.home)

    if (keyless !== undefined) return failed('subscriptions_blocked', keyless)

    const { attempt } = request.attempt
    const secrets = request.launch.secrets ?? {}

    const bound = yield* Effect.result(requireSecretHosts(request.launch.secrets, request.launch.secretDestinations))

    if (Result.isFailure(bound)) return failed(bound.failure.reason, bound.failure.summary)

    const reservedSecrets = reservedSecretRefusal(Object.keys(secrets), {
      claudeSubscription: request.sandbox.backend === 'docker'
    })

    if (reservedSecrets !== undefined) return failed('secret_name_reserved', reservedSecrets)

    if (request.sandbox.backend !== 'host') {
      const inHeaders = yield* Effect.result(requireSecretsInHeaders(secrets, request.launch.secretDestinations))

      if (Result.isFailure(inHeaders)) return failed(inHeaders.failure.reason, inHeaders.failure.summary)
    }

    // In a sandbox the agent holds references, which its proxy swaps for values on the way out.
    const referenced =
      request.sandbox.backend === 'host'
        ? undefined
        : secretReferences(secrets, request.launch.secretDestinations ?? {})

    const holdSecrets = (initial: SecretRegistry) =>
      stepSecretRegistry(stepSecretDirectory(options.home, attempt.id), initial, referenced?.references ?? {}).pipe(
        Effect.mapError(
          () =>
            new AgentStepFailure({
              reason: 'secret_registry_unwritable',
              summary: "The Step's Secret references could not be written."
            })
        )
      )

    const opened =
      request.sandbox.backend === 'vm' && referenced !== undefined
        ? yield* Effect.result(openedEnvironment(request, options.environments, referenced))
        : Result.succeed(undefined)

    if (Result.isFailure(opened))
      return Predicate.isTagged(opened.failure, 'CheckEnvironmentLost')
        ? yield* opened.failure
        : failed(opened.failure.reason, opened.failure.summary)

    const environment = opened.success

    /** The process of the Harness, once its terminal runs. */
    let harnessPid: number | null | undefined

    // The kernel keeps 15 characters of a program's name.
    const isHarness = ({ pid, name }: EndedForMemory) =>
      Predicate.isNumber(harnessPid) && pid !== undefined
        ? pid === harnessPid
        : name === environment?.harness.split('/').at(-1)?.slice(0, 15)

    /** `outcome`, unless the Environment was lost, which is the likelier cause of any failure in it. */
    const unlessLost = (outcome: AgentBackendOutcome) =>
      Effect.as(environment?.requireRunning(isHarness) ?? Effect.void, outcome)

    const workspace = environment?.workspace ?? request.workspace.path
    const core = environment?.core ?? options.core

    const agent =
      environment !== undefined
        ? environment.launch
        : referenced === undefined || request.launch.secrets === undefined
          ? request.launch
          : { ...request.launch, secrets: referenced.references }

    const pool = resourcePool(request.resourceClass ?? 'io')
    const call = requester(core, yield* Effect.scope)

    const foundTerminals = yield* Effect.result(
      environment?.isWorking === true
        ? call(connection => connection.list({ labels: { 'kitman.attempt': attempt.id }, all: true }))
        : Effect.succeed([])
    )

    if (Result.isFailure(foundTerminals)) {
      yield* Effect.logWarning('agent_not_found_again', { attempt: attempt.id, error: foundTerminals.failure.message })

      return yield* unlessLost({ status: 'unreported', reason: 'herdr_unavailable' })
    }

    const terminalAtWork = foundTerminals.success.find(isAtWork)

    const prepared = yield* Effect.result(
      prepareHarness({
        attempt: request.attempt,
        // One that is at work has reached Kitman already.
        agent: terminalAtWork === undefined ? agent : { ...agent, preflight: () => Effect.void },
        workspace,
        sandbox: request.sandbox.backend,
        ...(request.workspace.pathPrefix === undefined ? undefined : { pathPrefix: request.workspace.pathPrefix }),
        home: options.home,
        ...(environment === undefined
          ? undefined
          : { checkout: request.workspace.path, configDir: environment.configDir, binary: environment.harness }),
        ...(request.sandbox.backend === 'srt' && options.srtBinaries?.[request.launch.brief.harness] !== undefined
          ? { binary: options.srtBinaries[request.launch.brief.harness] }
          : undefined)
      })
    )

    if (Result.isFailure(prepared)) return yield* unlessLost(failed(prepared.failure.reason, prepared.failure.summary))

    const { adapter, mcp, configDir, kitSetup } = prepared.success

    const launch =
      request.sandbox.backend === 'host'
        ? prepared.success.launch
        : sandboxedLaunch(prepared.success.launch, request.sandbox.backend, {
            ...(request.launch.wayIn === undefined ? undefined : { wayIn: request.launch.wayIn })
          })

    const policy = stepSandboxPolicy({
      policy: request.sandbox.policy,
      adapter,
      workspace,
      configDir,
      environment: { ...environment?.references, ...agent.secrets, ...launch.env, ...mcp.env },
      hosts:
        request.launch.brief.toolless === true
          ? [...(yield* carriedProviderHosts(launch))]
          : [...kitMcpHosts(kitSetup), ...(yield* carriedProviderHosts(launch)), ...(yield* carriedLoginHosts(launch))],
      launch,
      ...(request.launch.brief.toolless === true ? { toolless: true } : undefined)
    })

    const harnessArgv = withMiseTrust(workspace, [launch.binary, ...launch.args])

    const attemptEnvironment = {
      ...stepProcessEnvironment(request.runnerId, attempt.id),
      ...threadBudgetEnvironment(yield* options.threadBudget)
    }

    const attemptTemp = attemptTempDirectory(configDir)

    const grantedQueue = Effect.gen(function* () {
      const queue = yield* options.verificationQueue

      if (queue === undefined) return undefined

      const token = yield* queue.grant({
        attemptId: attempt.id,
        workspace,
        ...(request.sandbox.backend === 'host' ? { sandboxed: false } : { sandboxed: true, hosts: request.checkHosts }),
        blockedHosts: policy.blockedHosts,
        ...(request.projectPlatform === undefined ? undefined : { projectPlatform: request.projectPlatform })
      })

      return { queue, token }
    })

    // A container cannot reach the Runner's loopback, so it reaches the queue by a socket mounted into it.
    const dockerVerificationQueue = Effect.gen(function* () {
      const granted = yield* grantedQueue

      if (granted === undefined) return undefined
      const fs = yield* FileSystem.FileSystem
      const socketDir = yield* tempDirectoryScoped(fs, { prefix: 'kitman-vq-' })

      yield* fs.chmod(socketDir, 0o755)
      yield* granted.queue.serveSocket(`${socketDir}/${dockerVerificationQueueSocketName}`)

      return { token: granted.token, socketDir }
    }).pipe(
      Effect.catch(error =>
        Effect.as(Effect.logWarning('verification_queue_socket_unavailable', error.message), undefined)
      )
    )

    const makeAttemptTemp = Effect.gen(function* () {
      yield* (yield* FileSystem.FileSystem).makeDirectory(attemptTemp, { recursive: true })
    }).pipe(Effect.mapError(harnessConfigUnwritable))

    const sandboxed = Effect.gen(function* () {
      switch (request.sandbox.backend) {
        case 'srt': {
          if (harnessesUnsupportedInSrt.includes(adapter.id))
            return yield* new AgentStepFailure({
              reason: 'harness_unsupported_in_sandbox',
              summary:
                adapter.id === 'codex'
                  ? 'Codex cannot run in srt yet, because it writes to ~/.codex. Run this Step with another Harness, or set the sandbox of a personal Runner to host in its settings.'
                  : `${adapter.id} cannot run in srt yet, because its login is in the OS keyring. Run this Step with another Harness, or set the sandbox of a personal Runner to host in its settings.`
            })

          const sessions =
            request.launch.brief.toolless === true
              ? undefined
              : worktreeSessionDirectory(adapter, options.home, workspace)

          const { keys, subscription } = yield* runnerLogin(adapter, request.launch)

          const loginReferences = Object.fromEntries(
            Object.keys(keys).map(name => [name, secretReference(runnerSecretOwner, name)])
          )

          const initial: SecretRegistry = {
            ...referenced?.registry,
            ...Object.fromEntries(
              Object.entries(keys).map(([name, value]) => [
                secretReference(runnerSecretOwner, name),
                { value, hosts: providerKeyHosts.get(name) ?? [] }
              ])
            )
          }

          // Decided by what the launch may carry, not what exists now: a login made as the Step starts is held too.
          const holdsLogin = carriesLogin(launch)

          const registry = Object.keys(initial).length === 0 && !holdsLogin ? undefined : yield* holdSecrets(initial)

          const verifyQueue = yield* grantedQueue

          const withQueue =
            verifyQueue === undefined || policy.network === 'open'
              ? policy
              : { ...policy, network: { hosts: [...policy.network.hosts, `127.0.0.1:${verifyQueue.queue.port}`] } }

          const withSessions =
            sessions === undefined
              ? withQueue
              : {
                  ...withQueue,
                  writablePaths: [...withQueue.writablePaths, sessions],
                  readAllowedPaths: [...withQueue.readAllowedPaths, sessions]
                }

          const { settingsFile } = yield* writeSrtSettings(
            registry === undefined
              ? withSessions
              : { ...withSessions, readDeniedPaths: [...withSessions.readDeniedPaths, registry.directory] }
          ).pipe(
            Effect.mapError(
              () =>
                new AgentStepFailure({
                  reason: 'sandbox_settings_unwritable',
                  summary: 'srt settings could not be written.'
                })
            )
          )

          yield* requireKitCommands(kitSetup, runsOnHost)

          yield* makeAttemptTemp

          // herdr-core gives the terminal its own environment, so the agent keeps only these names of it.
          const env = {
            ...(yield* inheritedEnvironment(srtInheritedEnv)),
            // What srt sets as the agent's TMPDIR, so files its Step MCP saves there go with the attempt.
            CLAUDE_CODE_TMPDIR: attemptTemp,
            ...loginReferences,
            ...(subscription === undefined ? undefined : { [subscription.variable]: subscription.token }),
            ...srtCacheEnvironment(`${configDir}/cache`),
            ...policy.environment,
            ...attemptEnvironment,
            ...(verifyQueue === undefined
              ? undefined
              : {
                  [verifyQueueUrlVariable]: verifyQueue.queue.url,
                  [verifyQueueTokenVariable]: verifyQueue.token,
                  [verifyQueueProxiedVariable]: '1'
                })
          }

          return {
            argv: withOnlyEnvironment(
              [...Object.keys(env), 'TERM', 'COLORTERM', 'MISE_TRUSTED_CONFIG_PATHS'],
              registry === undefined
                ? srtArgv(options.srtCommand ?? pinnedSrtCommand(), settingsFile, harnessArgv)
                : srtStepArgv(
                    options.srtStepCommand ?? pinnedSrtStepCommand(),
                    settingsFile,
                    registry.file,
                    harnessArgv,
                    subscription?.hosts
                  )
            ),
            env,
            registry,
            // The proxy cannot swap a stored key in TLS it does not open, so the Step gets the subscription alone.
            holdsStoredLogins: subscription === undefined
          }
        }

        case 'docker': {
          if (harnessesUnsupportedInDocker.includes(adapter.id))
            return yield* new AgentStepFailure({
              reason: 'harness_unsupported_in_sandbox',
              summary: `${adapter.id} cannot run in docker yet, because its login is in the OS keyring. Run this Step with another Harness, or set the sandbox of a personal Runner to host in its settings.`
            })

          if (options.docker === undefined)
            return yield* new AgentStepFailure({ reason: 'sandbox_unavailable', summary: '`docker` is not available.' })

          const registry =
            referenced === undefined || Object.keys(referenced.registry).length === 0
              ? undefined
              : yield* holdSecrets(referenced.registry)

          const secretProxy =
            registry === undefined
              ? undefined
              : yield* startDockerSecretProxy({
                  registryFile: registry.file,
                  socket: dockerSecretProxySocket(registry.directory),
                  network: policy.network,
                  blockedHosts: policy.blockedHosts
                }).pipe(
                  Effect.tapError(error => Effect.logWarning('secret_proxy_unavailable', error.cause)),
                  Effect.mapError(
                    () =>
                      new AgentStepFailure({
                        reason: 'secret_proxy_unavailable',
                        summary: "The proxy that swaps the Step's Secret references could not be started."
                      })
                  )
                )

          const verifyQueue = yield* dockerVerificationQueue

          const { container } = yield* startDockerSandbox({
            docker: options.docker,
            runnerId: request.runnerId,
            attemptId: attempt.id,
            policy,
            pool,
            workspace,
            configDir,
            ...(secretProxy === undefined ? undefined : { secretProxy }),
            ...(verifyQueue === undefined ? undefined : { verificationQueueSocketDir: verifyQueue.socketDir })
          }).pipe(
            Effect.tapError(error =>
              Predicate.isTagged(error, 'SecretProxyUnreachable')
                ? Effect.logWarning('secret_proxy_unavailable', error.output)
                : Effect.void
            ),
            Effect.mapError(error =>
              Predicate.isTagged(error, 'SecretProxyUnreachable')
                ? new AgentStepFailure({
                    reason: 'secret_proxy_unavailable',
                    summary: "The egress container could not reach the proxy that swaps the Step's Secret references."
                  })
                : new AgentStepFailure({
                    reason: 'sandbox_container_unavailable',
                    summary: "The attempt's container could not be started."
                  })
            )
          )

          const unavailable = new AgentStepFailure({
            reason: 'sandbox_container_unavailable',
            summary: "The attempt's container could not be started."
          })

          yield* prepareDockerHome({
            adapter,
            home: dockerHome(configDir),
            workspace,
            configDir,
            environment: policy.environment
          }).pipe(
            Effect.tapError(error => Effect.logWarning('docker_home_unwritable', error.message)),
            Effect.mapError(harnessConfigUnwritable)
          )

          yield* requireKitCommands(kitSetup, command =>
            options.docker === undefined
              ? Effect.fail(unavailable)
              : options.docker.containers
                  .exec({
                    container,
                    workdir: workspace,
                    env: {},
                    command: ['sh', '-c', 'p=$(command -v -- "$1") && [ -f "$p" ] && [ -x "$p" ]', 'sh', command],
                    timeout: '30 seconds'
                  })
                  .pipe(
                    Effect.map(result => result.exitCode === 0),
                    Effect.mapError(() => unavailable)
                  )
          )

          const env = {
            ...policy.environment,
            ...attemptEnvironment,
            ...(verifyQueue === undefined
              ? undefined
              : {
                  [verifyQueueUrlVariable]: 'http://localhost',
                  [verifyQueueTokenVariable]: verifyQueue.token,
                  [verifyQueueSocketVariable]: dockerVerificationQueueSocket
                })
          }

          return { argv: dockerExecArgv({ container, workspace, env, argv: harnessArgv }), env, registry }
        }

        case 'vm': {
          if (environment === undefined)
            return yield* new AgentStepFailure({ reason: 'sandbox_unavailable', summary: '`vm` is not available.' })

          yield* environment.setHosts(policy.network === 'open' ? [] : policy.network.hosts)
          yield* requireKitCommands(kitSetup, environment.runs)

          if (adapter.id === 'pi' || adapter.id === 'opencode') {
            const opencodeBinary =
              adapter.id === 'opencode' ? (options.srtBinaries?.opencode ?? adapter.binary) : undefined

            const leftOut = yield* loginOnlyProvidersIn(adapter.id, options.home, secrets, opencodeBinary)

            if (leftOut.length > 0 && request.launch.session?.loginOnlyProviders !== undefined)
              yield* request.launch.session.loginOnlyProviders(leftOut)
          }

          const home = dockerHome(environment.hostConfigDir)

          yield* Effect.andThen(
            (yield* FileSystem.FileSystem).makeDirectory(home, { recursive: true }),
            prepareDockerHome({ adapter, home, workspace, configDir, environment: policy.environment, sandbox: 'vm' })
          ).pipe(Effect.mapError(harnessConfigUnwritable))

          return {
            argv:
              environment.subscription?.kind === 'setup_token'
                ? withSetupTokenFromMount(environment.subscription.file, harnessArgv)
                : harnessArgv,
            env: environment.variables({ ...policy.environment, ...attemptEnvironment }),
            registry: undefined
          }
        }

        default: {
          yield* requireKitCommands(kitSetup, runsOnHost)

          yield* makeAttemptTemp

          const verifyQueue = yield* grantedQueue

          const { keys, subscription, takesSubscription } = yield* runnerLogin(adapter, request.launch)

          // herdr-core gives the terminal the environment `herdr-core serve` started with, which may lack the Runner's
          // agent and login, and may hold a subscription token this Step may not have.
          const env = {
            ...(yield* inheritedEnvironment(['SSH_AUTH_SOCK'])),
            ...(adapter.subscription === undefined ? undefined : keys),
            ...(takesSubscription ? undefined : { [claudeSubscriptionVariable]: '' }),
            ...(subscription === undefined ? undefined : { [subscription.variable]: subscription.token }),
            TMPDIR: attemptTemp,
            ...policy.environment,
            ...(yield* options.stepProcesses.dockerEnvironment(request.runnerId, attempt.id)),
            ...attemptEnvironment,
            ...(verifyQueue === undefined
              ? undefined
              : { [verifyQueueUrlVariable]: verifyQueue.queue.url, [verifyQueueTokenVariable]: verifyQueue.token })
          }

          return { argv: harnessArgv, env, registry: undefined }
        }
      }
    })

    const command = yield* Effect.result(
      Effect.tap(sandboxed, ({ registry, holdsStoredLogins }) =>
        Effect.andThen(
          writeHarnessFiles({
            launch: environment?.hosted(launch) ?? launch,
            configDir: environment?.hostConfigDir ?? configDir,
            carryOperatorFiles: request.sandbox.backend !== 'docker' && environment === undefined,
            ...(registry === undefined || holdsStoredLogins === false
              ? undefined
              : {
                  loginReference: {
                    reference: name => secretReference(runnerSecretOwner, name),
                    hold: tokens =>
                      Effect.forEach(Object.entries(tokens), ([reference, entry]) => registry.hold(reference, entry), {
                        discard: true
                      })
                  }
                })
          }),
          environment !== undefined
            ? watchSecrets(environment.refusals, environment.registry, request, options.secretRevocationMs)
            : registry === undefined
              ? Effect.void
              : Effect.flatMap(loggedRefusals(registry), refusals =>
                  watchSecrets(refusals, registry, request, options.secretRevocationMs)
                )
        ).pipe(
          Effect.andThen(
            (terminalAtWork === undefined ? environment?.bringConfig : environment?.followSessions) ?? Effect.void
          )
        )
      )
    )

    if (Result.isFailure(command))
      return Predicate.isTagged(command.failure, 'AgentStepFailure')
        ? yield* unlessLost(failed(command.failure.reason, command.failure.summary))
        : yield* command.failure

    if (adapter.id === 'claude' && request.sandbox.backend !== 'docker' && environment === undefined) {
      const home =
        launch.globalConfig === undefined ? options.home : (yield* Path.Path).dirname(launch.globalConfig.path)

      // Claude Code asks to trust a directory it is given with --add-dir as it does the workspace.
      const directories = addsDirectory(launch.args, configDir) ? [workspace, configDir] : [workspace]

      const ownKey =
        request.sandbox.backend === 'host' && request.launch.policies?.subscriptions !== undefined
          ? secrets[claudeKeyVariable]
          : undefined

      const trusted = yield* Effect.result(
        Effect.forEach(directories, directory => trustClaudeWorkspace(home, directory, ownKey), { discard: true })
      )

      if (Result.isFailure(trusted)) {
        yield* Effect.logWarning('claude_trust_failed', trusted.failure)

        return failed(
          'harness_launch_failed',
          `Kitman could not record the workspace's trust, so Claude Code would wait on its folder trust prompt: ${trusted.failure.message}`
        )
      }
    }

    const run =
      (argv: readonly string[]): Request<HerdrCoreTerminal> =>
      connection =>
        connection.run({
          ...command.success,
          argv,
          cwd: workspace,
          noParent: true,
          labels: {
            [RunnerLabel]: request.runnerId,
            'kitman.run': attempt.runId,
            'kitman.attempt': attempt.id,
            ...(request.sharedRunner
              ? undefined
              : // herdr-app finds a tab by its id alone: one that two Runs share leaves an empty space behind when it closes.
                { 'herdr.space': `kitman-${attempt.runId}`, 'herdr.tab': `${attempt.stepKey}-${attempt.id}` })
          }
        })

    const stepArgv = withStepHerdrCore(request.runnerId, attempt.id, command.success.argv)

    // Each launch takes a scope of its own: a systemd scope's name cannot be used again while it is still collected.
    const launchTerminal = Effect.flatMap(
      // An Environment holds nothing but its Step, and ends with it.
      environment === undefined
        ? options.stepProcesses.contain(request.runnerId, attempt.id, stepArgv, pool)
        : Effect.succeed(stepArgv),
      argv =>
        call(run(argv), connection =>
          Effect.flatMap(connection.list({ labels: { 'kitman.attempt': attempt.id }, all: true }), ([started]) =>
            started === undefined ? run(argv)(connection) : Effect.succeed(started)
          )
        )
    )

    const launchFailed = (error: HerdrCoreConnectError, refused: (message: string) => AgentBackendOutcome) =>
      Effect.as(
        Effect.logWarning('agent_launch_failed', { attempt: attempt.id, error: error.message }),
        Predicate.isTagged(error, 'HerdrCoreRpcError')
          ? refused(error.message)
          : ({ status: 'unreported', reason: 'herdr_unavailable' } as const)
      )

    // A launch whose answer was lost may have left a Harness in the Environment that the Step was parked in.
    const removeLeftTerminals =
      request.launch.session?.parkedIn === undefined
        ? Effect.void
        : call(connection => removeAttemptTerminals(connection, attempt.id, options.teardownDelayMs))

    // Once seen, acceptance holds: a later failing check must not lose it.
    let accepted = false

    const outputSubmitted = Effect.suspend(() =>
      accepted
        ? Effect.succeed(true)
        : request.settled.pipe(
            Effect.orElseSucceed(() => false),
            Effect.tap(settled => Effect.sync(() => (accepted ||= settled)))
          )
    )

    /** `outcome`, once what the agent did is on this machine. */
    const finished = (outcome: AgentBackendOutcome, waitForMemory = true) =>
      Effect.gen(function* () {
        if (environment === undefined || outcome.status === 'canceled') return outcome

        if (outcome.status === 'settled') {
          if (waitForMemory) yield* environment.endedForMemoryHandedOn
        } else yield* environment.requireRunning(isHarness)

        return yield* (outcome.status === 'failed' ? environment.discardAfterFinish : Effect.void).pipe(
          Effect.andThen(environment.finish),
          Effect.as(outcome),
          Effect.catchTag('ChangeNotBroughtBack', error =>
            outcome.status === 'settled'
              ? Effect.succeed(failed('change_not_brought_back', error.message))
              : Effect.succeed(outcome)
          )
        )
      })

    // It submitted its Output and ended while no Runner was there.
    if (environment?.isWorking === true && terminalAtWork === undefined && (yield* outputSubmitted)) {
      yield* Effect.ignore(removeLeftTerminals)

      return yield* finished({ status: 'settled' }, false)
    }

    const terminal = yield* Effect.result(
      terminalAtWork === undefined
        ? Effect.andThen(removeLeftTerminals, launchTerminal)
        : Effect.succeed(terminalAtWork)
    )

    if (Result.isFailure(terminal))
      return yield* Effect.flatMap(
        launchFailed(terminal.failure, message =>
          failed('harness_launch_failed', `herdr-core refused to start the Harness: ${message}`)
        ),
        unlessLost
      )

    const unseen: Seen = { status: null, turn: 0, end: undefined }
    let address = terminal.success.address
    harnessPid = terminal.success.pid

    const seen = yield* SubscriptionRef.make<Seen>(
      terminalAtWork === undefined
        ? unseen
        : { status: terminalAtWork.status?.state ?? null, turn: terminalAtWork.turn ?? 0, end: undefined }
    )

    let following = yield* Effect.forkScoped(follow(core, attempt.id, address, seen))

    // False between a removed pane and its replacement, so the removed one is not stopped twice.
    let live = true

    const stop = Effect.gen(function* () {
      if (!live || (yield* SubscriptionRef.get(seen)).end === 'unreachable') return

      yield* stopTerminal(call, address, options.teardownDelayMs)
    })

    // A pane whose output never settles is removed and the Harness started again in a fresh one.
    const repane = Effect.gen(function* () {
      yield* Fiber.interrupt(following)
      yield* stop
      live = false
      yield* SubscriptionRef.set(seen, unseen)
      const started = yield* launchTerminal
      address = started.address
      harnessPid = started.pid
      live = true
      following = yield* Effect.forkScoped(follow(core, attempt.id, address, seen))
    })

    const recordEnded = Effect.gen(function* () {
      if (environment === undefined) return
      const { memoryMib } = environment
      let lastEndedAt = Number.NEGATIVE_INFINITY

      return yield* environment.followEndedForMemory(ended =>
        Effect.gen(function* () {
          if (isHarness(ended)) return
          const command = redactCredentials(ended.command)
          yield* Effect.logWarning('agent_command_out_of_memory', { attempt: attempt.id, command, memoryMib })
          const now = yield* Clock.currentTimeMillis
          const goesOn = now - lastEndedAt < options.memoryBurstMs
          lastEndedAt = now

          // One entry for the many that a command with many processes can lose.
          if (!goesOn && request.recordOutOfMemory !== undefined)
            yield* request.recordOutOfMemory({ command, memoryMib })
        })
      )
    })

    yield* Effect.forkScoped(recordEnded)

    // The terminal goes with the Step, so this is the only chance to see what stopped it.
    const readScreen = Effect.map(Effect.option(call(connection => connection.read(address))), screen =>
      Option.isSome(screen) ? redactCredentials(screen.value).trim() : ''
    )

    // A setup dialog may report no status and nobody answers it, so it is read off the screen.
    const setupPromptShown =
      adapter.id === 'claude'
        ? readScreen.pipe(
            Effect.repeat({
              until: shown => setupPromptOn(shown, adapter.id) !== undefined,
              schedule: Schedule.spaced(setupPromptPoll)
            })
          )
        : Effect.never

    const setupPromptFailure = (shown: string, prompt: string) =>
      failed(
        'harness_setup_prompt',
        `The agent stopped at its ${prompt}, which Kitman answers before launch. Its screen ended: ${shown.slice(-blockedScreenChars)}`
      )

    const judge = (last: Seen) =>
      Effect.gen(function* () {
        if (yield* outputSubmitted) return { status: 'settled' } as const

        switch (last.end) {
          case 'unreachable':
            return failed(
              'herdr_core_connection_lost',
              'The connection to herdr-core was lost for 30 s, so the agent could no longer be followed.'
            )
          case 'lost':
            return failed('terminal_lost', "The agent's terminal was lost before it submitted its Output.")
          case 'finished':
            return failed('output_missing', 'The agent finished without submitting its Output.')
          case undefined: {
            if (last.status !== 'blocked' && last.status !== 'error')
              return failed('output_missing', 'The agent finished without submitting its Output.')
            const shown = yield* readScreen

            if (last.status === 'error') {
              yield* Effect.logWarning('agent_errored', { attempt: attempt.id, address, screen: shown })

              if (loginRefused(shown))
                return failed(
                  'harness_login_lost',
                  `The Harness's login was refused before it submitted its Output. Its screen ended: ${shown.slice(-blockedScreenChars)}`
                )

              const said = screenEnd(shown, secrets)

              return failed(
                'harness_error',
                `The Harness stopped in its error state before it submitted its Output.${
                  said === '' ? '' : ` Its screen ended: ${said}`
                }`
              )
            }

            yield* Effect.logWarning('agent_blocked', { attempt: attempt.id, address, screen: shown })

            if (loginRefused(shown))
              return failed(
                'harness_login_lost',
                `The Harness's login was refused before it submitted its Output. Its screen ended: ${shown.slice(-blockedScreenChars)}`
              )

            const prompt = setupPromptOn(shown, adapter.id)

            if (prompt !== undefined) return setupPromptFailure(shown, prompt)

            return {
              status: 'blocked',
              summary: `The agent stopped for input before submitting its Output.${
                shown === '' ? '' : ` Its screen ended: ${shown.slice(-blockedScreenChars)}`
              }`
            } as const
          }
        }
      })

    const ended = (signal: EndSignal) => (outcome: AgentBackendOutcome) => ({ signal, outcome })

    const firstStatus = Effect.gen(function* () {
      // Antigravity shows "Sign in required" for under a second while it reads its login, so a blocked status counts
      // as the agent's first only once it lasts.
      const started = Effect.raceFirst(
        until(
          seen,
          last => last.end !== undefined || (last.status !== null && !['working', 'blocked'].includes(last.status))
        ),
        lastingStatus(seen, 'blocked', Math.min(options.blockedGraceMs, startupBlockedMs))
      )

      const launchedOrPrompted = yield* Effect.raceFirst(
        Effect.map(started, Result.succeed),
        Effect.map(setupPromptShown, Result.fail)
      ).pipe(Effect.timeoutOption(launchTimeout))

      if (Option.isSome(launchedOrPrompted) && Result.isFailure(launchedOrPrompted.value)) {
        const shown = launchedOrPrompted.value.failure

        yield* Effect.logWarning('agent_setup_prompt', { attempt: attempt.id, address, screen: shown })

        return Result.fail(
          ended('setup_prompt')(setupPromptFailure(shown, setupPromptOn(shown, adapter.id) ?? 'setup prompt'))
        )
      }

      const ready = Option.flatMap(launchedOrPrompted, Result.getSuccess)

      if (Option.isNone(ready)) {
        const shown = yield* readScreen

        yield* Effect.logWarning('agent_launch_timeout', { attempt: attempt.id, address, screen: shown })

        const prompt = setupPromptOn(shown, adapter.id)

        if (prompt !== undefined) return Result.fail(ended('launch_timeout')(setupPromptFailure(shown, prompt)))

        const asked = promptAsked(shown)

        // A fresh start meets the same prompt, so the Run shows it rather than starting the Step again (KIT-487).
        if (asked !== undefined)
          return Result.fail(
            ended('launch_timeout')(
              failed(
                'harness_interactive_prompt',
                `The Harness stopped at a prompt before it started: ${asked.slice(-blockedScreenChars)} Kitman does not answer it, so set up the Runner's machine so that it is not asked.`
              )
            )
          )

        return Result.fail(
          ended('launch_timeout')(
            failed(
              'harness_launch_timeout',
              `The Harness reported no status within 120 s of its launch.${
                shown === '' ? ' Its screen was empty.' : ` Its screen ended: ${shown.slice(-blockedScreenChars)}`
              }`
            )
          )
        )
      }

      if (ready.value.end !== undefined) return Result.fail(ended('terminal_ended')(yield* judge(ready.value)))

      return Result.succeed(ready.value)
    })

    const started = Effect.andThen(environment?.started ?? Effect.void, request.launched ?? Effect.void)

    /** Goes on with the agent that works in the terminal, and gives the turn whose end is the next to count. */
    const takenAgain = Effect.gen(function* () {
      yield* started
      yield* Effect.logInfo('agent_taken_again', { attempt: attempt.id, address })
      const { turn } = yield* SubscriptionRef.get(seen)
      // A turn that ended while no Runner was there counts too.
      let promptTurn = turn - 1

      for (const steer of request.launch.session?.steers ?? [])
        yield* call(connection => connection.send(address, steer), 'fail').pipe(
          Effect.retry({ times: 30, schedule: Schedule.spaced('1 second') }),
          Effect.matchEffect({
            onSuccess: reply => Effect.sync(() => void (promptTurn = reply.turn)),
            onFailure: error =>
              Effect.logWarning('agent_steer_undelivered', { attempt: attempt.id, address, error: error.message })
          })
        )

      return Result.succeed(promptTurn)
    })

    // Stays undefined for an agent taken again: it runs in an Environment, outside this machine's scopes.
    let memory: StepMemoryWatch | undefined

    /** Launches the agent and gives it its brief, in the turn it returns; how the attempt ended where that failed. */
    const briefed = Effect.gen(function* () {
      const first = yield* firstStatus

      if (Result.isFailure(first)) return Result.fail(first.failure)

      // The Harness's first status, not its terminal, shows it started.
      yield* started

      const launchForBrief =
        environment?.environmentNotice === undefined || request.launch.session === undefined
          ? request.launch
          : {
              ...request.launch,
              session: {
                ...request.launch.session,
                notes: [...(request.launch.session.notes ?? []), environment.environmentNotice]
              }
            }

      const brief = firstMessage(launchForBrief, workspace, launch.systemBrief === true)

      // A pane still starting refuses the brief until its output settles, which takes longer on a loaded host.
      const sendSettled = (readyTurn: number, settleMs: number) =>
        call(
          connection => Effect.map(connection.send(address, brief), reply => ({ turn: reply.turn, lost: false })),
          () => Effect.succeed({ turn: readyTurn, lost: true })
        ).pipe(
          Effect.retry({
            while: paneStarting,
            schedule: Schedule.spaced(paneSettlePoll).pipe(Schedule.upTo({ duration: settleMs }))
          })
        )

      // A Harness can report idle while still drawing its startup screen and drop a paste made then, so a brief
      // the Harness shows no sign of taking is sent again. A lost reply may hide a brief that went in, so it is
      // taken as sent, never pasted twice.
      const deliver = (
        tries: number,
        readyTurn: number,
        settleMs: number
      ): Effect.Effect<Result.Result<{ readonly turn: number }, HerdrCoreConnectError>> =>
        Effect.gen(function* () {
          const sent = yield* Effect.result(sendSettled(readyTurn, settleMs))

          if (Result.isFailure(sent) || sent.success.lost || tries <= 1) return sent

          const taken = yield* until(seen, stirredSince(sent.success.turn)).pipe(
            Effect.timeoutOption(options.briefAckMs)
          )

          if (Option.isSome(taken)) return sent

          yield* Effect.logWarning('agent_brief_resent', { attempt: attempt.id, address })

          return yield* deliver(tries - 1, readyTurn, settleMs)
        })

      const watchMemory = options.stepProcesses.watchMemory(request.runnerId, attempt.id)
      // Before the brief, so that what runs by then is the Harness.
      memory = yield* watchMemory

      const firstSettleMs = yield* options.paneSettleMs
      const sentFirst = yield* deliver(briefTries, first.success.turn, firstSettleMs)

      const unsettled = (result: Result.Result<{ readonly turn: number }, HerdrCoreConnectError>) =>
        Result.isFailure(result) && paneStarting(result.failure)

      let sent = sentFirst

      if (unsettled(sentFirst)) {
        yield* Effect.logWarning('agent_pane_unsettled', { attempt: attempt.id, address, settleMs: firstSettleMs })

        const repaned = yield* Effect.result(repane)

        if (Result.isFailure(repaned))
          return Result.fail(
            ended('pane_unsettled')(
              yield* launchFailed(repaned.failure, message =>
                failed(
                  'terminal_unsettled',
                  `The brief could not be sent: the Harness's pane never settled within ${Math.round(firstSettleMs / 1000)} s, and herdr-core refused to start it in a fresh one (${message}). This was a failure of the Runner's infrastructure, not of the Step's work, so starting it again may well pass.`
                )
              )
            )
          )
        else {
          const again = yield* firstStatus

          if (Result.isFailure(again)) return Result.fail(again.failure)

          memory = yield* watchMemory

          const settleMs = yield* options.paneSettleMs

          sent = yield* deliver(briefTries, again.success.turn, settleMs)

          if (Result.isFailure(sent) && unsettled(sent))
            return Result.fail(
              ended('pane_unsettled')(
                failed(
                  'terminal_unsettled',
                  `The brief could not be sent: the Harness's pane never settled, in the first pane within ${Math.round(firstSettleMs / 1000)} s nor in a fresh one within ${Math.round(settleMs / 1000)} s (${sent.failure.message}). This was a failure of the Runner's infrastructure, not of the Step's work, so starting it again may well pass.`
                )
              )
            )
        }
      }

      if (Result.isFailure(sent)) {
        const last = yield* SubscriptionRef.get(seen)

        if (Predicate.isTagged(sent.failure, 'HerdrCoreConnectionLost'))
          return Result.fail(ended('connection_lost')(yield* judge({ ...last, end: 'unreachable' })))

        if (Predicate.isTagged(sent.failure, 'HerdrCoreRpcError') && sent.failure.kind === 'blocked')
          return Result.fail(ended('blocked')(yield* judge({ ...last, status: 'blocked' })))

        return Result.fail(
          ended('prompt_failed')(
            failed('harness_prompt_failed', `The brief could not be sent: ${sent.failure.message}`)
          )
        )
      }

      return Result.succeed(sent.success.turn)
    })

    const ending = Effect.gen(function* () {
      const begun = yield* terminalAtWork === undefined ? briefed : takenAgain

      if (Result.isFailure(begun)) return begun.failure

      const steering = request.steering

      const deliveries =
        steering === undefined
          ? undefined
          : yield* Effect.forkScoped(
              Effect.forever(
                Effect.flatMap(steering.next, note =>
                  call(connection => connection.send(address, note.text), 'fail').pipe(
                    Effect.matchEffect({
                      onSuccess: () => steering.report(note, true),
                      onFailure: () => steering.report(note, false)
                    })
                  )
                )
              )
            )

      const watched = memory

      if (watched !== undefined)
        yield* Effect.forkScoped(
          Effect.gen(function* () {
            let lastEndedAt = Number.NEGATIVE_INFINITY

            while (true) {
              yield* Effect.sleep(options.memoryPollMs)
              const ended = yield* watched.ended

              if (ended === 0) continue
              yield* Effect.logWarning('agent_command_out_of_memory', {
                attempt: attempt.id,
                ended,
                limitBytes: watched.limitBytes
              })
              const now = yield* Clock.currentTimeMillis
              const goesOn = now - lastEndedAt < options.memoryBurstMs
              lastEndedAt = now

              // One note for the many that a command with many processes can lose, and none once the work is done.
              if (goesOn || (yield* outputSubmitted)) continue
              yield* Effect.ignore(call(connection => connection.send(address, memoryNote(watched.limitBytes)), 'fail'))
            }
          })
        )

      // A reminder that cannot be sent spends its turn: the next idle grace, or the terminal's end, decides.
      const remind = call(connection => connection.send(address, idleReminder), 'fail').pipe(
        Effect.matchEffect({
          onSuccess: reply =>
            Effect.as(Effect.logWarning('agent_idle_reminded', { attempt: attempt.id, address }), reply.turn),
          onFailure: error =>
            Effect.as(
              Effect.logWarning('agent_idle_reminder_failed', { attempt: attempt.id, address, error: error.message }),
              undefined
            )
        })
      )

      const latest = call(connection => connection.get(address)).pipe(
        Effect.flatMap(terminal =>
          SubscriptionRef.update(seen, current =>
            observe(current, address, { type: 'snapshot', terminals: [terminal] })
          )
        ),
        Effect.timeoutOption(reconnectWindowMs),
        Effect.ignore,
        Effect.andThen(SubscriptionRef.get(seen))
      )

      const stop = lastingStop({
        seen,
        promptTurn: begun.success,
        blockedGraceMs: options.blockedGraceMs,
        idleGraceMs: options.idleGraceMs,
        outputSubmitted,
        outputPollMs: options.outputPollMs,
        latest,
        remind
      })

      const timeRunsOut = (withinMs: number) =>
        Effect.gen(function* () {
          yield* Effect.sleep(withinMs)

          // Asking that fails says nothing of the clock, so the agent goes on.
          while (request.outOfTime !== undefined && !(yield* Effect.orElseSucceed(request.outOfTime, () => false)))
            yield* Effect.sleep(options.outputPollMs)
        })

      // Elapsed time ends a Step only if its Loop says so: a working agent runs until it finishes or stops progressing.
      const stopped = yield* Effect.raceFirst(
        request.executionTimeoutMs === undefined
          ? Effect.asSome(stop)
          : Effect.raceFirst(Effect.asSome(stop), Effect.as(timeRunsOut(request.executionTimeoutMs), Option.none())),
        Effect.as(aborted(request.signal), undefined)
      )

      if (steering !== undefined && deliveries !== undefined) {
        yield* Fiber.interrupt(deliveries)
        yield* Effect.forEach(yield* steering.undelivered, note => steering.report(note, false), { discard: true })
      }

      if (stopped === undefined) return ended('canceled')(canceled)

      if (Option.isNone(stopped))
        return ended('step_timeout')(
          (yield* outputSubmitted)
            ? { status: 'settled' }
            : failed('timeout', 'The agent did not submit its Output before the Step timed out.')
        )

      return ended(stopped.value.signal)(yield* judge(stopped.value.seen))
    })

    const drive = Effect.gen(function* () {
      const { signal, outcome } = yield* ending

      yield* Effect.logInfo('agent_step_ended', {
        attempt: attempt.id,
        address: live ? address : undefined,
        signal,
        status: outcome.status
      })

      return outcome
    })

    return yield* finished(
      yield* Effect.onExit(drive, exit => (environment?.isLeft(exit) === true ? Effect.void : stop))
    )
  }).pipe(
    Effect.ensuring(Effect.asVoid(options.stepProcesses.reapAttempt(request.runnerId, request.attempt.attempt.id))),
    Effect.scoped,
    // Outside the scope, whose end notes that the Environment was lost.
    Effect.catchTag('CheckEnvironmentLost', error =>
      Effect.as(
        Effect.logWarning('agent_environment_lost', { attempt: request.attempt.attempt.id, reason: error.message }),
        environmentLostOutcome(error)
      )
    ),
    Effect.ensuring(request.workspace.cleanup === undefined ? Effect.void : Effect.ignore(request.workspace.cleanup))
  )

/** Runs each agent StepAttempt's Harness in one herdr-core terminal, labelled for its Runner, Run and attempt. */
export const herdrCoreAgentBackendLayer = (options: {
  /** The grace delay between the stop key and a kill (default 250ms). */
  readonly teardownDelayMs?: number
  /** How long a Harness has to show it took its brief before it is sent again (default 30s). */
  readonly briefAckMs?: number
  /** How long a starting pane may take to settle before its brief goes in (default 2 minutes, longer under load). */
  readonly paneSettleMs?: number
  /**
   * How long an agent may stay blocked before its Step fails (default 3 minutes). Claude Code refuses a prompt nobody
   * answers after about two, and its agent carries on; failing the Step sooner would lose the Run to one prompt.
   */
  readonly blockedGraceMs?: number
  /** How long an agent may stay idle with no Output before it is reminded, or its Step fails (default 60s). */
  readonly idleGraceMs?: number
  /** How often the control plane is asked whether the Step's Output was accepted (default 10s). */
  readonly outputPollMs?: number
  /** How often what the kernel ended of a Step for memory is looked for (default 2s). */
  readonly memoryPollMs?: number
  /** How soon after the last another process ended for memory is no news to the agent (default 10s). */
  readonly memoryBurstMs?: number
  /** The Harness's home (default the Runner's). */
  readonly home?: string
  /** What this host enforces, from `probeSandboxHost`. */
  readonly sandboxBackends?: readonly RunnerExecutionBackend[]
  readonly srtCommand?: SrtCommand
  readonly srtStepCommand?: SrtCommand
  readonly secretRevocationMs?: number
  /** Each Harness's binary that starts in srt, from `harnessesInSrt`. */
  readonly srtBinaries?: Readonly<Record<string, string>>
  /** Runs agents in containers; this Runner's leftovers are removed when the layer starts. */
  readonly docker?: DockerSandbox & { readonly runnerId: string }
  /** Runs agents in Environments, one for each attempt. */
  readonly environments?: StepEnvironments
  /** The threads an attempt may use, read as it starts; this host's budget at concurrency 1 by default. */
  readonly threadBudget?: Effect.Effect<number | undefined>
  /** The Runner's local verification queue, which Step-invoked `kitman verify` submits its checks to. */
  readonly verificationQueue?: Effect.Effect<VerificationQueueAccess | undefined>
}): Layer.Layer<
  AgentBackend,
  never,
  HerdrCore | StepProcesses | FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> =>
  Layer.effect(
    AgentBackend,
    Effect.gen(function* () {
      const core = yield* HerdrCore
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path

      const sandboxBackends = (options.sandboxBackends ?? herdrSandboxBackends).filter(
        backend =>
          (backend !== 'docker' || options.docker !== undefined) &&
          (backend !== 'vm' || options.environments !== undefined)
      )

      if (options.docker !== undefined)
        yield* removeRunnerContainers(options.docker.containers, options.docker.runnerId)

      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

      const attemptOptions: AttemptOptions = {
        core,
        teardownDelayMs: options.teardownDelayMs ?? 250,
        briefAckMs: options.briefAckMs ?? 30_000,
        paneSettleMs:
          options.paneSettleMs === undefined
            ? Effect.sync(() => paneSettleMs(loadavg()[0] ?? 0, availableParallelism()))
            : Effect.succeed(options.paneSettleMs),
        // Past the 60 s after which Claude Code refuses a prompt by itself and its agent carries on.
        blockedGraceMs: options.blockedGraceMs ?? 180_000,
        idleGraceMs: options.idleGraceMs ?? 60_000,
        outputPollMs: options.outputPollMs ?? 10_000,
        memoryPollMs: options.memoryPollMs ?? 2_000,
        memoryBurstMs: options.memoryBurstMs ?? 10_000,
        home: options.home ?? homedir(),
        ...(options.srtCommand === undefined ? undefined : { srtCommand: options.srtCommand }),
        ...(options.srtStepCommand === undefined ? undefined : { srtStepCommand: options.srtStepCommand }),
        secretRevocationMs: options.secretRevocationMs ?? 30_000,
        ...(options.srtBinaries === undefined ? undefined : { srtBinaries: options.srtBinaries }),
        ...(options.docker === undefined ? undefined : { docker: options.docker }),
        ...(options.environments === undefined ? undefined : { environments: options.environments }),
        stepProcesses: yield* StepProcesses,
        threadBudget: options.threadBudget ?? Effect.undefined,
        verificationQueue: options.verificationQueue ?? Effect.undefined
      }

      return AgentBackend.of({
        sandboxBackends,
        execute: request => {
          const refused = refuseAgentRequest(request, sandboxBackends)

          if (refused !== undefined) return Effect.fail(refused)

          return runAttempt(withoutBlockedLogin(request), attemptOptions).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
          ) satisfies Effect.Effect<AgentBackendOutcome>
        }
      })
    })
  )
