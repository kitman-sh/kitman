import {
  claudeSubscriptionVariable,
  withoutBlockedHosts,
  type AgentSandboxPolicy,
  type BlockedPolicies,
  type HarnessWayIn,
  type RunnerExecutionBackend,
  type RunnerStepAttempt,
  type StepBrief
} from '@kitman/core'
import { decodeJsonStringOption, encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import * as Semaphore from 'effect/Semaphore'
import * as Stream from 'effect/Stream'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import { kitMcpSecretNames, SetupArchive } from '@kitman/core/kit-setup'
import { secretPlaceholder } from '@kitman/core/secret'
import type { SecretDestination } from '@kitman/core/work-unit'

import type { StepSession } from './agent-step-executor'
import { runCommand } from './command'
import {
  type GlobalConfigCopy,
  type HarnessAdapter,
  HarnessAdapters,
  type HarnessLaunch,
  type LoginFormat,
  type RenewedLogin,
  harnessAdapter,
  resolveHarnessLaunch
} from './harness-adapters'
import { operatorConfigHome, optionalEnv } from './env'
import { keyCredentials } from './harness-keys'
import { isKitHarness, materializeKitSetup, type MaterializedKitSetup } from './kit-setup-materializer'
import {
  openCodeConsoleHosts,
  openCodeConsoleKey,
  openCodeExpiry,
  readOpenCodeLogin,
  renewOpenCodeLogin,
  renewsOpenCodeCredential
} from './opencode-login'
import type { SecretRegistry } from './secret-proxy'
import { fitsLine, fittingSkills } from './skill-fits'
import { kitmanSkillEntry } from './platform-skill'
import { isPathWithin } from './skill-materializer'
import { tempDirectoryScoped } from './temp-directory'

/** A person's note for the agent while its Session is live. */
export type SteerNote = { readonly messageId: string; readonly text: string }

export type StepSteering = {
  /** Waits for the next note pushed for this Session. */
  readonly next: Effect.Effect<SteerNote>
  /** Notes pushed but not yet typed in, taken when the Session ends. */
  readonly undelivered: Effect.Effect<readonly SteerNote[]>
  readonly report: (note: SteerNote, delivered: boolean) => Effect.Effect<void>
}

/** The Kitman MCP stdio server a harness connects to, and the environment it needs. */
export type KitmanMcpLaunch = {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
}

/** What the Runner received with the claim: the brief and the agent's StepAttempt credential. */
export type AgentStepLaunch = {
  readonly brief: StepBrief
  readonly stepCredential: string
  readonly apiUrl: string
  readonly kitmanMcp: { readonly command: string; readonly args: readonly string[] }
  /** Fails when Kitman MCP cannot be reached with the harness's MCP command and environment. */
  readonly preflight: (mcp: KitmanMcpLaunch) => Effect.Effect<void, Error>
  /** The session to start or resume; without it the harness starts one of its own. */
  readonly session?: StepSession
  /** The values of the Secrets the Step names, for its sandbox's environment. */
  readonly secrets?: Readonly<Record<string, string>>
  /** For each of `secrets`, whose it is and the hosts its reference may be swapped for its value at. */
  readonly secretDestinations?: Readonly<Record<string, SecretDestination>>
  /** Where the Harness's machine has the subscription login it runs on, which `kitman mcp` keeps out of what it sends. */
  readonly loginFile?: string
  /** How the Harness signs in to `vm`: a subscription login is mounted rather than replaced by the Runner's key. */
  readonly wayIn?: HarnessWayIn
  /** What is blocked for the Step, which its launch takes away from the Harness. */
  readonly policies?: BlockedPolicies
  /** A setup archive the brief's `kits` names, by digest, as Kitman stores it. */
  readonly setupArchive?: (digest: string) => Effect.Effect<string, Error>
}

/** What the agent is told first: its brief, or, in a resumed session, to carry on. */
/** `systemBrief`: the Harness has the brief in its system prompt, so the message only starts the work. */
export const firstMessage = (agent: AgentStepLaunch, worktree: string, systemBrief = false) => {
  const reply = agent.session?.questionReply

  if (reply !== undefined) {
    const draftNote =
      reply.acceptsDrafts === true
        ? ' You may include a `draft` option ({ label, consequence, preview? }) if the reply calls for a new choice.'
        : ''

    return `A person replied to your open Question (“${reply.prompt}”):\n\n${reply.words}\n\nAnswer this reply by calling the \`reply_to_question\` tool with your response.${draftNote} This ends your turn; Kitman will park this Step again until the Question settles or another reply arrives. Do not call \`submit_output\`.`
  }

  const notes = (agent.session?.notes ?? []).map(note => `\n\n${note}`).join('')

  if (agent.session?.parkedIn?.isWorking === true)
    return `Your last session stopped while Kitman's Runner restarted. Your conversation, your workspace and its machine are as you left them; only the programs of your last turn were stopped. Continue where you left off; read the brief again with step_brief if you need it.${notes}`

  if (agent.session?.parkedIn !== undefined)
    return `Kitman paused this Step while it waited for an answer from a person. Your conversation, your workspace and its machine are as you left them; only the programs of your last turn were stopped. Continue where you left off; read the brief again with step_brief if you need it.${notes}`

  if (agent.session?.transcript !== undefined)
    return `Kitman moved this Step to another machine after the last one stopped. Your conversation and your workspace are restored to the last checkpoint, and the workspace is now ${worktree}. Continue where you left off; read the brief again with step_brief if you need it.${notes}`

  const brief = systemBrief
    ? 'Your Kitman Step brief is in your system prompt. Start the work it describes.'
    : agent.brief.prompt

  if (agent.session?.workspaceRestored === true)
    return `${brief}\n\nAn earlier attempt of this Step stopped; your workspace holds its work up to its last checkpoint.${notes}`

  return `${brief}${notes}`
}

/** The StepAttempt's prepared workspace; `cleanup` runs once the attempt ends. */
export type AgentWorkspace = {
  readonly path: string
  /** The RepoBinding's path prefix in the checkout; skills fit what is under it. */
  readonly pathPrefix?: string
  /** The repository it is a checkout of; none for a Step without one. */
  readonly repoBindingId?: string
  readonly cleanup?: Effect.Effect<void>
}

export type HerdrLoopStepExecutionResult =
  | { readonly status: 'settled' }
  | { readonly status: 'blocked'; readonly summary: string }
  | { readonly status: 'failed'; readonly summary: string; readonly reason?: string }
  | { readonly status: 'canceled'; readonly reason: string }
  /** `outOfMemoryMib` is the memory its Environment had, when it was lost for want of more. */
  | { readonly status: 'unreported'; readonly reason: string; readonly outOfMemoryMib?: number }

export const failed = (reason: string, summary: string) => ({ status: 'failed', reason, summary }) as const

/** Why an attempt ends as failed before its Harness runs. */
export class AgentStepFailure extends Data.TaggedError('AgentStepFailure')<{
  readonly reason: string
  readonly summary: string
}> {}

export const harnessConfigUnwritable = () =>
  new AgentStepFailure({
    reason: 'harness_config_unwritable',
    summary: 'The Harness config could not be written.'
  })

/** Whether `attempt` is an agent StepAttempt for herdr that `runnerId` holds the lease of. */
export const herdrAttemptLeased = (runnerId: string, attempt: RunnerStepAttempt) => {
  const lease = attempt.attempt.lease

  return (
    lease !== undefined &&
    attempt.step.implementation.kind === 'agent' &&
    // Portable steps reach herdr once their backend was resolved to this runner upstream.
    (attempt.step.implementation.runtimeKind === 'herdr' || attempt.step.implementation.runtimeKind === undefined) &&
    (attempt.attempt.status === 'waiting' || attempt.attempt.status === 'running') &&
    lease.ownerId === runnerId
  )
}

/** The Runner's policy plus what this attempt's Harness needs: its workspace, config directory, login and environment. */
export const stepSandboxPolicy = (input: {
  /** The launch whose copy of the global config the Step reads in place of the operator's. */
  readonly launch?: Pick<HarnessLaunch, 'globalConfig'>
  readonly policy: AgentSandboxPolicy
  readonly adapter: HarnessAdapter
  readonly workspace: string
  readonly configDir: string
  readonly environment: Readonly<Record<string, string>>
  /** Hosts the Step's Kits' remote MCP servers live on. */
  readonly hosts?: readonly string[]
  /** When true, the workspace is omitted from `readAllowedPaths` and `writablePaths`, and `network: 'open'` is refused. */
  readonly toolless?: boolean
}): AgentSandboxPolicy => ({
  ...input.policy,
  network:
    input.policy.network === 'open' && input.toolless !== true
      ? 'open'
      : {
          hosts: withoutBlockedHosts(
            [
              ...new Set([
                ...(input.policy.network === 'open' ? [] : input.policy.network.hosts),
                ...(input.hosts ?? [])
              ])
            ],
            input.policy.blockedHosts
          )
        },
  writablePaths:
    input.toolless === true
      ? [...input.policy.writablePaths, input.configDir]
      : [...input.policy.writablePaths, input.workspace, input.configDir],
  readDeniedPaths: [
    ...input.policy.readDeniedPaths,
    ...HarnessAdapters.filter(other => other.id !== input.adapter.id).flatMap(other => other.auth),
    // The Step has its copies; the originals hold the tokens.
    ...(input.adapter.agentDir === undefined
      ? []
      : [
          input.adapter.agentDir.login.file,
          ...(input.adapter.agentDir.providers === undefined ? [] : [input.adapter.agentDir.providers])
        ].map(file => `~/${input.adapter.agentDir?.operatorDir}/${file}`)),
    ...(input.adapter.deniedLoginFiles ?? []),
    // Beside its `auth.json`, OpenCode 2.x's database holds the login.
    ...(input.adapter.sandboxHome === undefined
      ? []
      : [`~/${input.adapter.sandboxHome.login.source.replace(/\/[^/]+$/, '')}`]),
    ...(input.launch?.globalConfig === undefined ? [] : [input.launch.globalConfig.source])
  ],
  readAllowedPaths: [
    ...input.policy.readAllowedPaths,
    ...(input.launch?.globalConfig === undefined ? (input.adapter.loginFiles ?? []) : []),
    ...(input.toolless === true ? [] : [input.workspace]),
    input.configDir
  ],
  environment: {
    GIT_TERMINAL_PROMPT: '0',
    SSH_ASKPASS_REQUIRE: 'force',
    SSH_ASKPASS: 'false',
    ...input.policy.environment,
    ...input.environment
  }
})

/** The StepAttempt's own temp directory, in its config directory so it goes with the attempt. */
export const attemptTempDirectory = (configDir: string) => `${configDir}/tmp`

/** Filename inside the Step's config directory for the Claude Code status line helper script. */
export const claudeStatusLineScriptName = '.kitman-statusline.sh'

/** Filename inside the Step's config directory where the status line helper keeps the latest input JSON. */
export const claudeRateLimitsFileName = '.kitman-rate-limits.json'

/** POSIX shell command keeping the latest Claude Code status line JSON in the Step's own config directory. */
export const claudeStatusLineScript = [
  'umask 077',
  `out="$(dirname "$0")/${claudeRateLimitsFileName}"`,
  'tmp="${out}.$$"',
  'cat > "$tmp" && mv "$tmp" "$out"',
  ''
].join('\n')

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

/** Whether a Claude Code Step runs on a subscription (where Claude Code sends `rate_limits` to its status line). */
export const usesClaudeSubscription = (agent: Pick<AgentStepLaunch, 'wayIn' | 'secrets'>): boolean =>
  agent.wayIn === 'subscription' || (agent.secrets !== undefined && claudeSubscriptionVariable in agent.secrets)

export const withClaudeStatusLine = (launch: HarnessLaunch, configDir: string): HarnessLaunch => {
  const scriptPath = `${configDir}/${claudeStatusLineScriptName}`
  const statusLine = { type: 'command', command: `sh ${shellQuote(scriptPath)}` }
  const args = [...launch.args]
  const settingsIndex = args.indexOf('--settings')

  if (settingsIndex >= 0 && settingsIndex + 1 < args.length) {
    const existing = Option.getOrUndefined(decodeJsonStringOption(args[settingsIndex + 1] ?? ''))

    if (!RuntimeType.isJsonObject(existing)) return launch

    args[settingsIndex + 1] = encodeUnknownJsonStringSync(
      Object.fromEntries([...Object.entries(existing), ['statusLine', statusLine]])
    )
  } else {
    args.push('--settings', encodeUnknownJsonStringSync({ statusLine }))
  }

  return {
    ...launch,
    args,
    files: [...launch.files, { path: scriptPath, content: claudeStatusLineScript }]
  }
}

export type PreparedHarness = {
  readonly adapter: HarnessAdapter
  readonly launch: HarnessLaunch
  readonly mcp: KitmanMcpLaunch
  /** The Harness's own config directory, removed with the scope. */
  readonly configDir: string
  /** The brief's Kits rendered for the Harness; absent when it names none or runs tool-less. */
  readonly kitSetup?: MaterializedKitSetup
}

/** The brief's Harness launch from its adapter row, once Kitman MCP is reachable with it. */
export const prepareHarness = (input: {
  readonly attempt: RunnerStepAttempt
  readonly agent: AgentStepLaunch
  /** Where the Harness finds its workspace. */
  readonly workspace: string
  /** The workspace on this machine, where that is another path. */
  readonly checkout?: string
  readonly pathPrefix?: string
  /** Where the Harness finds its config directory; the session's by default, or a new one. */
  readonly configDir?: string
  /** The operator's home directory. */
  readonly home: string
  /** The Harness's binary in place of its adapter's, such as the install that starts in srt. */
  readonly binary?: string
  readonly sandbox: RunnerExecutionBackend
}) =>
  Effect.gen(function* () {
    const adapter = harnessAdapter(input.agent.brief.harness)

    if (adapter === undefined)
      return yield* new AgentStepFailure({
        reason: 'harness_unsupported',
        summary: `This Runner has no adapter for the ${input.agent.brief.harness} harness.`
      })

    const toolless = input.agent.brief.toolless === true

    if (toolless && adapter.toolless === undefined)
      return yield* new AgentStepFailure({
        reason: 'harness_not_toolless',
        summary: `The ${adapter.id} harness cannot run an agent without its own tools, so this tool-less Step was not started.`
      })

    const kitSetup = toolless ? undefined : yield* stepKitSetup(input.agent, adapter.id)

    if (kitSetup !== undefined && 'refused' in kitSetup) return yield* new AgentStepFailure(kitSetup.refused)

    for (const line of kitSetup?.unsupported ?? []) yield* Effect.logWarning('kit_setup_unsupported', line)

    const fs = yield* FileSystem.FileSystem
    const model = input.agent.brief.model ?? input.attempt.attempt.execution.metadata.model
    const effort = input.agent.brief.effort

    const configDir =
      input.configDir ??
      input.agent.session?.configDir ??
      (yield* tempDirectoryScoped(fs, { prefix: 'kitman-harness-' }).pipe(Effect.orDie))

    const fitting =
      kitSetup === undefined
        ? []
        : yield* fittingSkills(input.checkout ?? input.workspace, kitSetup.fitRules, input.pathPrefix)

    const mcp: KitmanMcpLaunch = {
      ...input.agent.kitmanMcp,
      env: {
        KITMAN_STEP_CREDENTIAL: input.agent.stepCredential,
        KITMAN_API_URL: input.agent.apiUrl,
        KITMAN_STEP_WORKSPACE: input.workspace,
        ...(input.agent.loginFile === undefined ? undefined : { KITMAN_STEP_LOGIN_FILE: input.agent.loginFile }),
        ...(input.agent.session?.questionReply === undefined
          ? undefined
          : {
              KITMAN_STEP_QUESTION_ID: input.agent.session.questionReply.questionId,
              KITMAN_STEP_REPLY_MESSAGE_ID: input.agent.session.questionReply.messageId
            }),
        ...(toolless
          ? { KITMAN_STEP_TOOLS: 'output' }
          : { KITMAN_STEP_SANDBOX: input.sandbox, KITMAN_STEP_LOG_DIR: attemptTempDirectory(configDir) }),
        ...(kitSetup === undefined || kitSetup.loadableSkills.length === 0
          ? undefined
          : { KITMAN_STEP_SKILLS_DIR: `${configDir}/${kitSetup.loadableRoot}` }),
        ...(fitting.length === 0 ? undefined : { KITMAN_STEP_FITTING_SKILLS: fitting.join(',') })
      }
    }

    const launch = resolveHarnessLaunch({
      adapter: input.binary === undefined ? adapter : { ...adapter, binary: input.binary },
      ...(RuntimeType.isString(model) ? { model } : undefined),
      ...(effort === undefined ? undefined : { effort }),
      mcp: { ...mcp, environment: Object.keys(mcp.env) },
      configDir,
      ...(kitSetup === undefined ? undefined : { kitSetup }),
      toolless,
      ...(input.agent.brief.tools === undefined ? undefined : { tools: input.agent.brief.tools }),
      webSearchOff: input.agent.policies?.webSearch !== undefined,
      keysOnly: input.agent.policies?.subscriptions !== undefined,
      brief: [input.agent.brief.prompt, fitsLine(fitting)].filter(part => part !== undefined).join('\n\n'),
      home: input.home,
      configHome: yield* operatorConfigHome(input.home),
      workspace: input.workspace,
      ...(input.agent.session === undefined
        ? undefined
        : {
            session: {
              id: input.agent.session.id,
              ...(input.agent.session.transcript === undefined
                ? undefined
                : { transcript: input.agent.session.transcript })
            }
          })
    })

    const configuredLaunch =
      adapter.id === 'claude' && usesClaudeSubscription(input.agent) ? withClaudeStatusLine(launch, configDir) : launch

    const reachable = yield* Effect.exit(input.agent.preflight(mcp))

    if (Exit.isFailure(reachable))
      return yield* new AgentStepFailure({
        reason: 'kitman_mcp_unreachable',
        summary: 'Kitman MCP was not reachable from the harness; the agent was not started.'
      })

    return {
      adapter,
      launch: configuredLaunch,
      mcp,
      configDir,
      ...(kitSetup === undefined ? undefined : { kitSetup })
    } satisfies PreparedHarness
  })

/** The operator's settings reduced to `keys`; unreadable settings carry nothing. */
const carriedSettings = (source: string, keys: readonly string[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(source).pipe(Effect.orElseSucceed(() => ''))
    const settings = Option.getOrUndefined(decodeJsonStringOption(text))

    return RuntimeType.isJsonObject(settings)
      ? Object.fromEntries(Object.entries(settings).filter(([key]) => keys.includes(key)))
      : {}
  })

const loginRenewalMillis = 60_000

/** How often a Step's login is copied again from the operator's, besides when it changes. */
const loginCopyMillis = 5_000

const longestExpiredLoginWait = 60 * loginRenewalMillis

const credentialsIn = (source: string) =>
  Effect.gen(function* () {
    const text = yield* (yield* FileSystem.FileSystem).readFileString(source).pipe(Effect.orElseSucceed(() => ''))
    const credentials = Option.getOrUndefined(decodeJsonStringOption(text))

    return RuntimeType.isJsonObject(credentials) ? credentials : undefined
  })

const isOAuth = (credential: JsonValue | undefined): credential is JsonObject =>
  RuntimeType.isJsonObject(credential) && credential.type === 'oauth'

/** `credentials` without a Claude subscription, which only Claude Code may use; an Anthropic API key stays. */
const withoutClaudeSubscription = (credentials: JsonObject): JsonObject =>
  Object.fromEntries(
    Object.entries(credentials).filter(([provider, credential]) => provider !== 'anthropic' || !isOAuth(credential))
  )

/** The operator's login a Step may have, as its Harness keeps it: OpenCode's through its `binary`, Pi's in `source`. */
const loginCredentials = (login: Pick<RenewedLogin, 'source' | 'format' | 'binary' | 'keysOnly'>) =>
  Effect.map(
    login.format === 'opencode'
      ? Effect.map(readOpenCodeLogin(login.binary, login.source), read => read?.credentials)
      : credentialsIn(login.source),
    credentials => {
      if (credentials === undefined) return undefined

      return login.keysOnly === true ? keyCredentials(credentials) : withoutClaudeSubscription(credentials)
    }
  )

/** Later than any Step runs, so a Harness never renews a login the Runner renews for it. */
const neverExpires = 253_402_300_799_000

const piVariable = /\$(?:([$!])|\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))?/g

/**
 * The value pi sends for a key or header written in its files, its `$NAME` and `${NAME}` variables taken from `env` and
 * its `$$` and `$!` escapes read; undefined for a `!command` or a variable `env` does not hold, which pi works out itself.
 */
const isPiCommand = (value: string) => value.startsWith('!')

const piResolved = (value: string, env: Readonly<Record<string, JsonValue>> = {}) => {
  if (isPiCommand(value)) return undefined
  let resolved = true

  const text = value.replace(piVariable, (dollar, escaped?: string, braced?: string, bare?: string) => {
    const name = braced ?? bare

    if (name === undefined) return escaped ?? dollar
    const found = env[name]

    if (RuntimeType.isString(found) && found !== '') return found
    resolved = false

    return dollar
  })

  return resolved ? text : undefined
}

const piNames = (value: string) =>
  isPiCommand(value) ? [] : [...value.matchAll(piVariable)].flatMap(match => match[2] ?? match[3] ?? [])

/** The variables in a pi credential's `env` that configure its provider rather than sign in to it. */
const piConfiguringEnv = new Set([
  'AWS_BEDROCK_FORCE_CACHE',
  'AWS_DEFAULT_REGION',
  'AWS_REGION',
  'AZURE_OPENAI_API_VERSION',
  'AZURE_OPENAI_BASE_URL',
  'AZURE_OPENAI_DEPLOYMENT_NAME_MAP',
  'AZURE_OPENAI_RESOURCE_NAME',
  'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_GATEWAY_ID',
  'GCLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_PROJECT',
  'PI_CACHE_RETENTION'
])

/** A credential's key, as its Harness sends it; undefined for one the Harness works out itself. */
type KeyValue = (key: string, credential: JsonObject) => string | undefined

/** pi's key, with variables taken from the credential's own `env`. */
const piKey: KeyValue = (key, credential) =>
  piResolved(key, RuntimeType.isJsonObject(credential.env) ? credential.env : {})

/** `credential` with only the `env` entries that configure its provider, and none its key names. */
const withConfiguringEnv = (credential: JsonObject, field: string) => {
  if (!RuntimeType.isJsonObject(credential.env)) return credential
  const named = RuntimeType.isString(credential[field]) ? piNames(credential[field]) : []

  return Object.assign({}, credential, {
    env: Object.fromEntries(
      Object.entries(credential.env).filter(([name]) => piConfiguringEnv.has(name) && !named.includes(name))
    )
  })
}

/** Names a reference to a token the Runner holds. */
type ReferenceName = (name: string) => string

/** A login with its tokens as placeholders, and what the proxy swaps each placeholder's reference for. */
type HeldLogin = { readonly held: JsonObject; readonly tokens: SecretRegistry }

const referenceNamePattern = /^[A-Za-z0-9_.-]+$/

/**
 * Each provider's credential in a pi or OpenCode login, its token replaced with a placeholder for that provider's hosts
 * and its refresh token blanked, or held too where the Harness sends it. A provider with no hosts, a credential of a
 * kind with no token field, or a key the Harness gets by running a command, is left out; one whose hosts are none, such
 * as on loopback, keeps a placeholder held nowhere.
 */
const perProviderPlaceholders =
  (
    tokenFields: Readonly<Record<string, string>>,
    keyValue: KeyValue = key => key,
    isCommand: (key: string) => boolean = () => false
  ) =>
  (credentials: JsonObject, login: RenewedLogin, reference: ReferenceName): HeldLogin => {
    const kept: [string, JsonValue][] = []
    const tokens: Record<string, SecretRegistry[string]> = {}

    const held = (name: string, token: string, hosts: readonly string[]) => {
      if (hosts.length > 0) tokens[name] = { value: token, hosts }

      return secretPlaceholder(token, name)
    }

    const placed = Object.entries(credentials).flatMap(([provider, credential]) => {
      const hosts = login.hosts[provider]
      const refreshHosts = login.refreshTokenHosts?.[provider]

      const field =
        RuntimeType.isJsonObject(credential) && RuntimeType.isString(credential.type)
          ? tokenFields[credential.type]
          : undefined

      if (
        (hosts === undefined && refreshHosts === undefined) ||
        field === undefined ||
        !RuntimeType.isJsonObject(credential) ||
        !RuntimeType.isString(credential[field]) ||
        !referenceNamePattern.test(provider)
      )
        return []

      const token = credential.type === 'oauth' ? credential[field] : keyValue(credential[field], credential)

      // A command would run inside the sandbox and may embed the key, so its provider is left out.
      if (credential.type !== 'oauth' && isCommand(credential[field])) return []

      // The Harness reads the variable itself, so the file holds no key.
      if (token === undefined) {
        kept.push([provider, withConfiguringEnv(credential, field)])

        return []
      }

      const name = reference(`${login.referenceName}-${provider}`)
      const refresh = isOAuth(credential) ? credential.refresh : undefined
      const tokenHosts = [...new Set([...(hosts ?? []), ...(refreshHosts ?? [])])]

      const heldRefresh = !isOAuth(credential)
        ? undefined
        : {
            refresh:
              refreshHosts !== undefined && RuntimeType.isString(refresh) && refresh !== ''
                ? held(reference(`${login.referenceName}-${provider}-refresh`), refresh, refreshHosts)
                : ''
          }

      return [
        [
          provider,
          Object.assign(
            {},
            withConfiguringEnv(credential, field),
            { [field]: token === '' ? '' : held(name, token, tokenHosts) },
            heldRefresh
          )
        ] as const
      ]
    })

    return { held: Object.fromEntries([...kept, ...placed]), tokens }
  }

/** How to read, blank and hold by reference each format's tokens. */
const loginFormats: Record<
  LoginFormat,
  {
    readonly expiry: (credentials: JsonObject | undefined, provider: string) => number | undefined
    /** The login a Step needs with its refresh tokens blanked, which fails at the provider without spending the operator's. */
    readonly withoutRefresh: (credentials: JsonObject) => JsonObject
    /** The login with placeholders for its tokens, which the proxy swaps back only toward each token's hosts. */
    readonly byReference: (credentials: JsonObject, login: RenewedLogin, reference: ReferenceName) => HeldLogin
    /** Whether a renewal that succeeds is enough, or only a later expiry shows it renewed. */
    readonly exitMeansRenewed: boolean
  }
> = {
  pi: {
    expiry: (credentials, provider) => {
      const credential = credentials?.[provider]

      return isOAuth(credential) && RuntimeType.isNumber(credential.expires) ? credential.expires : undefined
    },
    withoutRefresh: credentials =>
      Object.fromEntries(
        Object.entries(credentials).map(([provider, credential]) => [
          provider,
          isOAuth(credential) ? Object.assign({}, credential, { refresh: '' }) : credential
        ])
      ),
    byReference: perProviderPlaceholders({ oauth: 'access', api_key: 'key' }, piKey, isPiCommand),
    exitMeansRenewed: true
  },
  // The Runner renews OpenCode's OAuth logins itself, on the host, and the Step's copy never expires.
  opencode: {
    expiry: openCodeExpiry,
    withoutRefresh: credentials =>
      Object.fromEntries(
        Object.entries(credentials).map(([provider, credential]) => [
          provider,
          isOAuth(credential) ? Object.assign({}, credential, { refresh: '' }) : credential
        ])
      ),
    byReference: (credentials, login, reference) => {
      const consoleHosts = [...new Set([...(login.hosts.opencode ?? []), ...openCodeConsoleHosts(credentials)])]
      const withConsole = { ...login, hosts: { ...login.hosts, opencode: consoleHosts } }
      const placeholders = perProviderPlaceholders({ oauth: 'access', api: 'key' })
      const { held, tokens } = placeholders(credentials, withConsole, reference)

      return {
        held: Object.fromEntries(
          Object.entries(held).map(([provider, credential]) => [
            provider,
            !isOAuth(credential)
              ? credential
              : provider === 'opencode'
                ? openCodeConsoleKey(credential)
                : renewsOpenCodeCredential(provider, credentials[provider])
                  ? Object.assign({}, credential, { expires: neverExpires })
                  : credential
          ])
        ),
        tokens
      }
    },
    exitMeansRenewed: false
  }
}

/** When to try again each login that expired and would not renew, such as one the operator no longer uses. */
type ExpiredLogins = Map<string, { readonly retryAt: number; readonly wait: number }>

/**
 * Refreshes the operator's OAuth tokens that are near expiry. A failed refresh is tried again at the next renewal while
 * the token is valid, and then less and less often.
 */
const refreshOperatorLogin = (login: RenewedLogin, expired: ExpiredLogins, http: HttpClient.HttpClient | undefined) =>
  Effect.gen(function* () {
    const format = loginFormats[login.format]
    const now = yield* Clock.currentTimeMillis
    const expiringBefore = now + Duration.toMillis(login.refresh.within)
    const credentials = yield* loginCredentials(login)

    const due = Object.keys(credentials ?? {}).flatMap(provider => {
      const expires = format.expiry(credentials, provider)
      const waiting = (expired.get(provider)?.retryAt ?? 0) > now

      return expires === undefined || expires >= expiringBefore || (expires <= now && waiting)
        ? []
        : [{ provider, expires }]
    })

    for (const { provider, expires } of due) {
      // Killed between the provider rotating the refresh token and the harness saving it, the file keeps a spent token.
      const renewal =
        login.format === 'opencode'
          ? renewOpenCodeLogin(login.binary, login.source, provider, expires).pipe(
              Effect.provide(http === undefined ? FetchHttpClient.layer : Layer.succeed(HttpClient.HttpClient, http)),
              Effect.as(true),
              Effect.orElseSucceed(() => false)
            )
          : runCommand(
              login.binary,
              login.refresh.args.map(arg => arg.replace('{provider}', provider)),
              {
                env: login.refresh.env,
                timeout: '30 seconds'
              }
            ).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false)
            )

      const ran = yield* renewal.pipe(Effect.uninterruptible)

      // pi exits non-zero, after saving, when a new token lasts less than the expiry it was asked for.
      if (
        (ran && format.exitMeansRenewed) ||
        (format.expiry(yield* loginCredentials(login), provider) ?? expires) > expires
      ) {
        expired.delete(provider)
        continue
      }

      yield* Effect.logWarning('harness_login_near_expiry', provider)

      if (expires <= now) {
        const wait = Math.min((expired.get(provider)?.wait ?? loginRenewalMillis) * 2, longestExpiredLoginWait)

        expired.set(provider, { retryAt: now + wait, wait })
      }
    }
  })

/**
 * The operator's login as a Step may hold it. With `reference`, its tokens are placeholders, and come back beside it
 * for the proxy to swap in.
 */
const stepLogin = (login: RenewedLogin, reference?: ReferenceName) =>
  Effect.map(loginCredentials(login), credentials => {
    if (credentials === undefined) return undefined
    const format = loginFormats[login.format]

    if (reference === undefined)
      return { content: encodeUnknownJsonStringSync(format.withoutRefresh(credentials)), tokens: {} }

    const { held, tokens } = format.byReference(credentials, login, reference)

    return { content: encodeUnknownJsonStringSync(held), tokens }
  })

/** A Step that holds its logins by reference: `reference` names each token, and `hold` gives the proxy the tokens. */
export type LoginReference = {
  readonly reference: ReferenceName
  readonly hold: (tokens: SecretRegistry) => Effect.Effect<void, Error>
}

/**
 * The Step's login in a directory of its own, outside every path the agent may write, so the Runner can renew it while
 * the Step runs. `publish` replaces the file whole, since the Harness reads it without the Runner's lock, and refreshes
 * the operator's login first when `refresh` is set. A refresh never holds up a copy, which a revoked token waits on.
 */
const renewableStepLogin = (
  login: RenewedLogin,
  referenced: LoginReference | undefined,
  http: HttpClient.HttpClient | undefined
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* tempDirectoryScoped(fs, { prefix: 'kitman-login-' })
    const file = path.join(directory, path.basename(login.source))
    const expired: ExpiredLogins = new Map()
    let published: string | undefined
    let heldTokens: string | undefined

    const writing = Semaphore.makeUnsafe(1)
    const refreshing = Semaphore.makeUnsafe(1)

    const copy = Effect.gen(function* () {
      const copied = yield* stepLogin(login, referenced?.reference)

      if (copied === undefined) return

      const tokens = encodeUnknownJsonStringSync(copied.tokens)

      if (referenced !== undefined && tokens !== heldTokens) {
        yield* referenced.hold(copied.tokens)
        heldTokens = tokens
      }

      if (copied.content === published) return
      yield* fs.writeFileString(`${file}.next`, copied.content, { mode: 0o600 })
      yield* fs.rename(`${file}.next`, file)
      published = copied.content
    }).pipe(saving => writing.withPermit(saving))

    const publish = (refresh: boolean) =>
      refresh ? refreshing.withPermit(refreshOperatorLogin(login, expired, http)).pipe(Effect.andThen(copy)) : copy

    return { directory, file, publish, isPublished: () => published !== undefined }
  })

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Where a custom provider's or model's keys may go: its `baseUrl`'s host over HTTPS, or `fallback` without one. One on
 * loopback over HTTP gets placeholders held nowhere, since the proxy cannot swap them in the clear.
 */
const keyDestination = (baseUrl: JsonValue | undefined, fallback: readonly string[] | undefined) => {
  if (!RuntimeType.isString(baseUrl)) return { hosts: fallback }

  const url = Option.getOrUndefined(Option.liftThrowable(() => new URL(baseUrl))())

  if (url?.protocol === 'https:') return { hosts: [url.host] }

  return { hosts: undefined, local: url?.protocol === 'http:' && loopbackHosts.has(url.hostname) }
}

type KeyDestination = ReturnType<typeof keyDestination>

const readProviders = (source: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(source).pipe(Effect.orElseSucceed(() => undefined))
    const config = text === undefined ? undefined : Option.getOrUndefined(decodeJsonStringOption(text))

    return { text, config: RuntimeType.isJsonObject(config) ? config : undefined }
  })

const objectEntries = (value: JsonValue | undefined) => (RuntimeType.isJsonObject(value) ? Object.entries(value) : [])

/** Where a provider's own key and headers may go: its endpoint and its models', which inherit them. */
const inheritedDestination = (destinations: readonly KeyDestination[]): KeyDestination => {
  const hosts = [...new Set(destinations.flatMap(({ hosts }) => hosts ?? []))]

  return hosts.length > 0 ? { hosts } : { hosts: undefined, local: destinations.some(({ local }) => local === true) }
}

/**
 * Each provider's destination, a built-in provider's hosts where it only overrides its key, with its models' own, and
 * where the keys the provider itself holds may go.
 */
const providerDestinations = (config: JsonObject | undefined, hosts: Readonly<Record<string, readonly string[]>>) =>
  objectEntries(config?.providers).flatMap(([name, provider]) => {
    if (!RuntimeType.isJsonObject(provider)) return []
    const destination = keyDestination(provider.baseUrl, hosts[name])

    const models = (Array.isArray(provider.models) ? provider.models : []).map(model =>
      RuntimeType.isJsonObject(model) && RuntimeType.isString(model.baseUrl)
        ? keyDestination(model.baseUrl, destination.hosts)
        : destination
    )

    return [{ name, provider, destination, models, inherited: inheritedDestination([destination, ...models]) }]
  })

/**
 * The operator's login, each provider's stored token going to its built-in hosts, or to the endpoints the operator's
 * providers file gives it and its models instead; to none for one only on loopback.
 */
const loginHostsWithProviders = (operatorFiles: NonNullable<HarnessLaunch['operatorFiles']>) =>
  Effect.gen(function* () {
    const { login, providers } = operatorFiles

    if (providers === undefined) return login
    const { config } = yield* readProviders(providers.source)

    const hosts = {
      ...login.hosts,
      ...Object.fromEntries(
        providerDestinations(config, providers.hosts).flatMap(({ name, inherited }) =>
          inherited.hosts !== undefined ? [[name, inherited.hosts]] : inherited.local === true ? [[name, []]] : []
        )
      )
    }

    return { ...login, hosts }
  })

/** The hosts a sandboxed Step's network allows for its login beyond its Harness's own: OpenCode's Console server. */
export const carriedLoginHosts = (launch: Pick<HarnessLaunch, 'renewedLogin'>) =>
  launch.renewedLogin?.format === 'opencode'
    ? Effect.map(loginCredentials(launch.renewedLogin), openCodeConsoleHosts)
    : Effect.succeed([])

/** The hosts the operator's custom providers and models are on, which a sandboxed Step's network allows. */
export const carriedProviderHosts = (launch: Pick<HarnessLaunch, 'operatorFiles'>) =>
  Effect.gen(function* () {
    const providers = launch.operatorFiles?.providers

    if (providers === undefined) return []
    const { config } = yield* readProviders(providers.source)

    return [
      ...new Set(
        providerDestinations(config, providers.hosts).flatMap(({ destination, models }) =>
          [destination, ...models].flatMap(({ hosts }) => hosts ?? [])
        )
      )
    ]
  })

/**
 * The operator's custom providers for the Step. Held by reference, each key and header value the file holds, on a
 * provider, a model or a model override, becomes a placeholder for its hosts; a command, or one with nowhere it may go, is left out.
 */
const carriedProviders = (
  providers: NonNullable<NonNullable<HarnessLaunch['operatorFiles']>['providers']>,
  referenced: LoginReference | undefined
) =>
  Effect.gen(function* () {
    const { text, config } = yield* readProviders(providers.source)

    if (text === undefined) return []

    if (referenced === undefined) return [{ path: providers.path, content: text }]

    if (config === undefined || !RuntimeType.isJsonObject(config.providers))
      return [{ path: providers.path, content: '{}' }]

    const tokens: Record<string, SecretRegistry[string]> = {}

    const placeholder = (field: string, value: JsonValue | undefined, destination: KeyDestination) => {
      if (!RuntimeType.isString(value)) return value

      if (isPiCommand(value)) return undefined
      const literal = piResolved(value)

      if (literal === undefined) return value

      if (destination.hosts === undefined && destination.local !== true) return undefined

      // The count keeps names apart that differ only in the characters replaced.
      const reference = referenced.reference(
        `${providers.referenceName}-${Object.keys(tokens).length}-${field}`.replace(/[^A-Za-z0-9_.-]/g, '-')
      )

      if (destination.hosts !== undefined) tokens[reference] = { value: literal, hosts: destination.hosts }

      return secretPlaceholder(literal, reference)
    }

    /** `entry` with its `apiKey` and `headers` as placeholders; a value with nowhere to go is left out. */
    const heldEntry = (entry: JsonObject, field: string, destination: KeyDestination): JsonObject => {
      const { apiKey, headers, ...rest } = entry

      const heldHeaders = RuntimeType.isJsonObject(headers)
        ? Object.fromEntries(
            Object.entries(headers).flatMap(([header, value]) => {
              const kept = placeholder(`${field}-header-${header}`, value, destination)

              return kept === undefined ? [] : [[header, kept]]
            })
          )
        : undefined

      const key = placeholder(`${field}-key`, apiKey, destination)

      return {
        ...rest,
        ...(key === undefined ? undefined : { apiKey: key }),
        ...(heldHeaders === undefined ? undefined : { headers: heldHeaders })
      }
    }

    const held = Object.fromEntries(
      providerDestinations(config, providers.hosts).map(({ name, provider, destination, models, inherited }) => {
        const entry = heldEntry(provider, name, inherited)

        const heldModels = Array.isArray(provider.models)
          ? provider.models.map((model, index) =>
              RuntimeType.isJsonObject(model)
                ? heldEntry(model, `${name}-model-${index}`, models[index] ?? destination)
                : model
            )
          : undefined

        const overrides = RuntimeType.isJsonObject(provider.modelOverrides)
          ? Object.fromEntries(
              Object.entries(provider.modelOverrides).map(([id, override]) => [
                id,
                RuntimeType.isJsonObject(override)
                  ? heldEntry(override, `${name}-override-${id}`, destination)
                  : override
              ])
            )
          : undefined

        return [
          name,
          {
            ...entry,
            ...(heldModels === undefined ? undefined : { models: heldModels }),
            ...(overrides === undefined ? undefined : { modelOverrides: overrides })
          }
        ]
      })
    )

    yield* referenced.hold(tokens)

    return [
      { path: providers.path, content: encodeUnknownJsonStringSync(Object.assign({}, config, { providers: held })) }
    ]
  })

/** `config` without the operator's MCP servers, whose headers and env hold their logins; a Step runs its Kit's. */
const withoutMcpServers = (config: JsonObject): JsonObject => {
  const { mcpServers: _servers, projects, ...rest } = config

  if (!RuntimeType.isJsonObject(projects)) return projects === undefined ? rest : { ...rest, projects }

  return {
    ...rest,
    projects: Object.fromEntries(
      Object.entries(projects).map(([directory, project]) => {
        if (!RuntimeType.isJsonObject(project)) return [directory, project]
        const { mcpServers: _projectServers, ...kept } = project

        return [directory, kept]
      })
    )
  }
}

/**
 * The operator's global config for the Step, without their MCP servers, its key a placeholder for the key's hosts, or
 * left out unheld.
 */
const carriedGlobalConfig = (config: GlobalConfigCopy, referenced: LoginReference | undefined) =>
  Effect.gen(function* () {
    const operator = yield* credentialsIn(config.source)

    if (operator === undefined) return []
    const { [config.keyField]: key, ...rest } = withoutMcpServers(operator)

    if (!RuntimeType.isString(key) || referenced === undefined)
      return [{ path: config.path, content: encodeUnknownJsonStringSync(rest) }]

    const reference = referenced.reference(config.referenceName)

    yield* referenced.hold({ [reference]: { value: key, hosts: config.hosts } })

    return [
      {
        path: config.path,
        content: encodeUnknownJsonStringSync({ ...rest, [config.keyField]: secretPlaceholder(key, reference) })
      }
    ]
  })

/**
 * Writes the launch's config files, each only inside the config directory, makes its `homeDirectory`, which is outside
 * it, and keeps the Step's login renewed.
 */
export const writeHarnessFiles = (input: {
  readonly launch: HarnessLaunch
  readonly configDir: string
  /** The Harness runs on the operator's filesystem, with their login. */
  readonly carryOperatorFiles: boolean
  /** The Step holds its logins' tokens by reference, as placeholders the proxy swaps. */
  readonly loginReference?: LoginReference
  /** What the Runner renews a login with over HTTP, such as OpenCode's; `fetch` where not given. */
  readonly loginHttp?: HttpClient.HttpClient
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const unwritable = harnessConfigUnwritable()

    const carried = input.carryOperatorFiles ? input.launch.operatorFiles : undefined

    const renewed = !input.carryOperatorFiles
      ? undefined
      : carried === undefined
        ? input.launch.renewedLogin
        : yield* loginHostsWithProviders(carried)

    const login =
      renewed === undefined
        ? undefined
        : yield* renewableStepLogin(renewed, input.loginReference, input.loginHttp).pipe(Effect.orDie)

    if (login !== undefined) yield* login.publish(true).pipe(Effect.mapError(() => unwritable))

    const settings =
      carried === undefined
        ? []
        : [
            {
              path: carried.settings.path,
              content: encodeUnknownJsonStringSync(
                yield* carriedSettings(carried.settings.source, carried.settings.keys)
              )
            }
          ]

    const providers =
      carried?.providers === undefined
        ? []
        : yield* carriedProviders(carried.providers, input.loginReference).pipe(Effect.mapError(() => unwritable))

    const globalConfig = input.carryOperatorFiles ? input.launch.globalConfig : undefined

    const globalConfigFiles =
      globalConfig === undefined
        ? []
        : yield* carriedGlobalConfig(globalConfig, input.loginReference).pipe(Effect.mapError(() => unwritable))

    const files = [...input.launch.files, ...settings, ...providers, ...globalConfigFiles]
    const ownHome = input.carryOperatorFiles ? input.launch.ownHome : undefined
    const copies = [...(carried?.copies ?? []), ...(ownHome?.copies ?? [])]
    const links = renewed === undefined ? [] : [renewed]
    const globalConfigLinks = globalConfig?.links ?? []

    if (
      [...files, ...copies, ...links, ...globalConfigLinks].some(
        file => !isPathWithin(path, input.configDir, file.path)
      )
    )
      return yield* unwritable

    for (const file of files) {
      const { path } = file

      yield* fs.makeDirectory(path.slice(0, path.lastIndexOf('/')), { recursive: true }).pipe(
        Effect.andThen(
          Predicate.isUint8Array(file.content)
            ? fs.writeFile(path, file.content)
            : fs.writeFileString(path, file.content)
        ),
        Effect.mapError(() => unwritable)
      )
    }

    for (const copy of copies) {
      if (yield* fs.exists(copy.source).pipe(Effect.orElseSucceed(() => false)))
        yield* fs.makeDirectory(path.dirname(copy.path), { recursive: true }).pipe(
          Effect.andThen(fs.copyFile(copy.source, copy.path)),
          Effect.mapError(() => unwritable)
        )
    }

    for (const link of globalConfigLinks)
      yield* fs.makeDirectory(link.target, { recursive: true }).pipe(
        Effect.andThen(fs.makeDirectory(path.dirname(link.path), { recursive: true })),
        Effect.andThen(fs.symlink(link.target, link.path)),
        Effect.mapError(() => unwritable)
      )

    // After its own files, so an entry of the operator's that the harness keeps of its own is never linked in.
    if (ownHome !== undefined) {
      if (!isPathWithin(path, input.configDir, ownHome.path)) return yield* unwritable

      for (const directory of ownHome.directories ?? []) {
        if (!isPathWithin(path, input.configDir, directory)) return yield* unwritable
        yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.mapError(() => unwritable))
      }

      for (const entry of yield* fs.readDirectory(ownHome.source).pipe(Effect.mapError(() => unwritable))) {
        const link = path.join(ownHome.path, entry)

        if (ownHome.own.includes(entry) || (yield* fs.exists(link).pipe(Effect.orElseSucceed(() => true)))) continue
        yield* fs.symlink(path.join(ownHome.source, entry), link).pipe(Effect.mapError(() => unwritable))
      }
    }

    if (input.carryOperatorFiles && input.launch.homeDirectory !== undefined)
      yield* fs.makeDirectory(input.launch.homeDirectory, { recursive: true }).pipe(Effect.mapError(() => unwritable))

    if (renewed === undefined || login === undefined || !login.isPublished()) return
    yield* fs.makeDirectory(path.dirname(renewed.path), { recursive: true }).pipe(
      Effect.andThen(fs.symlink(login.file, renewed.path)),
      Effect.mapError(() => unwritable)
    )

    // The operator's own sessions refresh their login at any time; only the renewal refreshes it on the host.
    const every = (millis: number, refresh: boolean) =>
      Effect.forkScoped(
        Effect.forever(
          Effect.sleep(millis).pipe(
            Effect.andThen(login.publish(refresh)),
            Effect.catch(error => Effect.logWarning('harness_login_not_renewed', error))
          )
        )
      )

    yield* every(loginRenewalMillis, true)

    // OpenCode's login is read by running it, too slow to repeat that often; the Runner renews it itself.
    if (renewed.format !== 'opencode') yield* every(loginCopyMillis, false)

    // A revoked token leaves the Harness about two retries to reread its login, so a refresh is copied as it lands.
    const watching = Deferred.makeUnsafe<void>()

    yield* Effect.forkScoped(
      fs.watch(path.dirname(renewed.source), { onReady: () => Deferred.doneUnsafe(watching, Effect.void) }).pipe(
        Stream.filter(event => path.basename(event.path) === path.basename(renewed.source)),
        Stream.runForEach(() => login.publish(false)),
        Effect.catch(error => Effect.logWarning('harness_login_not_watched', error)),
        Effect.ensuring(Deferred.succeed(watching, undefined))
      )
    )
    yield* Deferred.await(watching)
  })

/** The hosts the Kit setup's remote MCP servers live on, for the sandbox's network allowlist. */
export const kitMcpHosts = (setup: MaterializedKitSetup | undefined) =>
  (setup?.mcpServers ?? []).flatMap(server =>
    server.transport.kind === 'streamable_http' ? [new URL(server.transport.url).hostname] : []
  )

const decodeSetupArchive = Schema.decodeEffect(Schema.fromJsonString(SetupArchive))

/** Whether `command` runs from the Runner's PATH, or is a path to an executable file. */
export const runsOnHost = (command: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const executable = (file: string) =>
      fs.stat(file).pipe(
        Effect.map(info => info.type === 'File' && (info.mode & 0o111) !== 0),
        Effect.orElseSucceed(() => false)
      )

    if (command.includes('/')) return yield* executable(command)

    for (const directory of ((yield* optionalEnv('PATH')) ?? '').split(':'))
      if (directory !== '' && (yield* executable(path.join(directory, command)))) return true

    return false
  })

/** Fails for the first Kit stdio MCP server whose command does not run where the Harness will. */
export const requireKitCommands = <E, R>(
  setup: MaterializedKitSetup | undefined,
  runs: (command: string) => Effect.Effect<boolean, E, R>
) =>
  Effect.gen(function* () {
    for (const server of setup?.mcpServers ?? [])
      if (server.transport.kind === 'stdio' && !(yield* runs(server.transport.command)))
        return yield* new AgentStepFailure({
          reason: 'kit_mcp_command_missing',
          summary: `Kit ${server.kit} MCP server ${server.name} runs ${server.transport.command}, which is not on the sandbox's PATH`
        })
  })

/**
 * The brief's Kits rendered for the Harness, or the refusal that fails the Step before it starts: a setup archive that
 * does not load, or a Secret with no value.
 */
export const stepKitSetup = (agent: Pick<AgentStepLaunch, 'brief' | 'secrets' | 'setupArchive'>, harness: string) =>
  Effect.gen(function* () {
    const kits = agent.brief.kits ?? []

    const unavailable = (reason: string) => ({
      refused: failed('kit_setup_unavailable', `Kitman could not load the Run's Kit setup: ${reason}`)
    })

    if (!isKitHarness(harness))
      return kits.length === 0 ? undefined : unavailable(`no Kit setup renders for the ${harness} harness`)

    // The platform's own skill comes last, so a Kit's skill of the same name wins.
    if (kits.length === 0) return materializeKitSetup(harness, [kitmanSkillEntry], agent.brief.listedSkills ?? [])
    const fetch = agent.setupArchive

    if (fetch === undefined) return unavailable('this Runner fetches no setup archives')

    const setups = yield* Effect.forEach(kits, kit =>
      fetch(kit.setupDigest).pipe(
        Effect.flatMap(decodeSetupArchive),
        Effect.map(archive => ({ name: kit.name, version: kit.version, archive }))
      )
    ).pipe(Effect.result)

    if (Result.isFailure(setups)) return unavailable(setups.failure.message)

    const setup: MaterializedKitSetup = materializeKitSetup(
      harness,
      [...setups.success, kitmanSkillEntry],
      agent.brief.listedSkills ?? []
    )

    for (const server of setup.mcpServers) {
      const missing = kitMcpSecretNames(server.transport).find(name => agent.secrets?.[name] === undefined)

      if (missing !== undefined)
        return {
          refused: failed(
            'kit_secret_missing',
            `Kit ${server.kit} MCP server ${server.name} needs the Secret ${missing}, which has no value in this Team or its Workspace; set it with kitman secret set ${missing}`
          )
        }
    }

    return setup
  })
