import { guard } from '@kitman/core/schema'
import { createId } from '@kitman/core/id'
import { decodeJsonString, encodePrettyJsonString } from '@kitman/core/json'
import { RunnerExecutionBackend, type UserAgentPreferences as UserAgentPreferencesValue } from '@kitman/core'
import { UserAgentPreferences } from '@kitman/core/agent-environment'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import { CliError } from './errors'

const UserAgentPreferencesValidator = guard(UserAgentPreferences)

export type CliConfig = {
  readonly apiUrl?: string
  readonly activeWorkspaceId?: string
  readonly activeTeamId?: string
  readonly mcpCredentialName?: string
  readonly userAgentPreferences?: UserAgentPreferencesValue
  readonly onboarding?: {
    readonly mcpSkippedTeamIds?: readonly string[]
  }
}

/** Reads the known config fields; unknown or malformed fields are ignored. */
function parseCliConfig(value: JsonValue): CliConfig | undefined {
  if (!RuntimeType.isJsonObject(value)) return undefined

  const text = (key: string) => {
    const field = value[key]

    return RuntimeType.isString(field) ? { [key]: field } : undefined
  }

  const ids = (field: JsonValue | undefined) =>
    Array.isArray(field) && field.every(RuntimeType.isString) ? field : undefined

  const onboarding = RuntimeType.isJsonObject(value.onboarding) ? value.onboarding : undefined
  const mcpSkippedTeamIds = ids(onboarding?.mcpSkippedTeamIds)

  return {
    ...text('apiUrl'),
    ...text('activeWorkspaceId'),
    ...text('activeTeamId'),
    ...text('mcpCredentialName'),
    ...(UserAgentPreferencesValidator(value.userAgentPreferences)
      ? { userAgentPreferences: value.userAgentPreferences }
      : undefined),
    ...(onboarding === undefined
      ? undefined
      : {
          onboarding: {
            ...(mcpSkippedTeamIds === undefined ? undefined : { mcpSkippedTeamIds })
          }
        })
  }
}

type ResolveConfigInput = {
  readonly flags?: { readonly apiUrl?: string; readonly workspace?: string; readonly team?: string }
  readonly apiUrlFromEnv?: string | undefined
  readonly localConfig?: CliConfig
  readonly userConfig?: CliConfig
}

export const DefaultApiUrl = 'https://api.kitman.sh'

export function resolveConfig(input: ResolveConfigInput): Required<Pick<CliConfig, 'apiUrl'>> & CliConfig {
  const activeWorkspaceId =
    input.flags?.workspace ?? input.localConfig?.activeWorkspaceId ?? input.userConfig?.activeWorkspaceId

  const activeTeamId = input.flags?.team ?? input.localConfig?.activeTeamId ?? input.userConfig?.activeTeamId

  const mcpCredentialName = input.localConfig?.mcpCredentialName ?? input.userConfig?.mcpCredentialName
  const userAgentPreferences = input.localConfig?.userAgentPreferences ?? input.userConfig?.userAgentPreferences

  return {
    apiUrl:
      input.flags?.apiUrl ??
      input.apiUrlFromEnv ??
      input.localConfig?.apiUrl ??
      input.userConfig?.apiUrl ??
      DefaultApiUrl,
    ...(activeWorkspaceId ? { activeWorkspaceId } : undefined),
    ...(activeTeamId ? { activeTeamId } : undefined),
    ...(mcpCredentialName === undefined ? undefined : { mcpCredentialName }),
    ...(userAgentPreferences === undefined ? undefined : { userAgentPreferences })
  }
}

/** KITMAN_API_URL, when set. */
export const apiUrlFromEnv = Config.String('KITMAN_API_URL').pipe(Config.option, Effect.map(Option.getOrUndefined))

/** The web app that goes with `apiUrl`: KITMAN_WEB_URL, else the hosted or local one; undefined for any other API. */
export const webUrlFor = (apiUrl: string) =>
  Config.String('KITMAN_WEB_URL').pipe(
    Config.withDefault(''),
    Effect.map(named => {
      if (named.trim() !== '') return named.trim()

      if (apiUrl === DefaultApiUrl) return 'https://kitman.sh/app'

      return URL.canParse(apiUrl) && ['localhost', '127.0.0.1'].includes(new URL(apiUrl).hostname)
        ? 'http://localhost:3010'
        : undefined
    })
  )

/** KITMAN_CONVERSE_CREDENTIAL, the credential a converse claim minted for the session it launched. */
export const converseCredentialFromEnv = Config.String('KITMAN_CONVERSE_CREDENTIAL').pipe(
  Config.option,
  Effect.map(Option.getOrUndefined)
)

/** KITMAN_CONVERSE_WORKSPACE, the Workspace of the Run whose conversation the session holds. */
export const converseWorkspaceFromEnv = Config.String('KITMAN_CONVERSE_WORKSPACE').pipe(
  Config.option,
  Effect.map(Option.getOrUndefined)
)

/** KITMAN_STEP_CREDENTIAL, set by a Runner for the agent it launched. */
export const stepCredentialFromEnv = Config.String('KITMAN_STEP_CREDENTIAL').pipe(
  Config.option,
  Effect.map(Option.getOrUndefined)
)

/** KITMAN_STEP_WORKSPACE, the workspace of the agent a Runner launched. */
export const stepWorkspaceFromEnv = Config.String('KITMAN_STEP_WORKSPACE').pipe(
  Config.option,
  Effect.map(Option.getOrUndefined)
)

/** KITMAN_STEP_LOG_DIR, the directory of the agent's StepAttempt where `check_output` saves logs. */
export const stepLogDirFromEnv = Config.String('KITMAN_STEP_LOG_DIR').pipe(
  Config.option,
  Effect.map(Option.getOrUndefined)
)

/** KITMAN_STEP_SKILLS_DIR, where the Run's Kit skills the Step does not list wait to be loaded by name. */
export const stepSkillsDirFromEnv = Config.String('KITMAN_STEP_SKILLS_DIR').pipe(
  Config.option,
  Effect.map(Option.getOrUndefined)
)

/** KITMAN_STEP_FITTING_SKILLS, the loadable skills that fit the checkout, comma-separated, which `skills` lists first. */
export const stepFittingSkillsFromEnv = Config.String('KITMAN_STEP_FITTING_SKILLS').pipe(
  Config.option,
  Effect.map(names =>
    Option.getOrElse(names, () => '')
      .split(',')
      .filter(name => name !== '')
  )
)

/** KITMAN_STEP_LOGIN_FILE, the subscription login the agent's Harness runs on. */
export const stepLoginFileFromEnv = Config.String('KITMAN_STEP_LOGIN_FILE').pipe(
  Config.option,
  Effect.map(Option.getOrUndefined)
)

/** KITMAN_STEP_QUESTION_ID, the open Question whose person reply started the current reply turn. */
export const stepQuestionIdFromEnv = Config.String('KITMAN_STEP_QUESTION_ID').pipe(
  Config.option,
  Effect.map(Option.getOrUndefined)
)

/** KITMAN_STEP_REPLY_MESSAGE_ID, the person reply message id that started the current reply turn. */
export const stepReplyMessageIdFromEnv = Config.String('KITMAN_STEP_REPLY_MESSAGE_ID').pipe(
  Config.option,
  Effect.map(Option.getOrUndefined)
)

/** Whether a Runner launched the agent tool-less: `KITMAN_STEP_TOOLS=output`. */
export const stepOutputOnlyFromEnv = Config.String('KITMAN_STEP_TOOLS').pipe(
  Config.option,
  Effect.map(tools => Option.getOrUndefined(tools) === 'output')
)

/** KITMAN_STEP_SANDBOX, what a Runner started the agent's Step in. */
export const stepSandboxFromEnv = Config.String('KITMAN_STEP_SANDBOX').pipe(
  Config.option,
  Effect.map(Option.flatMap(Schema.decodeUnknownOption(RunnerExecutionBackend))),
  Effect.map(Option.getOrUndefined)
)

/** KITMAN_MCP_CREDENTIAL_NAME, when set. */
export const mcpCredentialNameFromEnv = Config.String('KITMAN_MCP_CREDENTIAL_NAME').pipe(
  Config.option,
  Effect.map(Option.getOrUndefined)
)

/** `$XDG_CONFIG_HOME/kitman`, else `~/.config/kitman`. */
const kitmanConfigDir = Effect.gen(function* () {
  const path = yield* Path.Path
  const xdgConfigHome = yield* Config.String('XDG_CONFIG_HOME').pipe(Config.option)

  if (Option.isSome(xdgConfigHome)) return path.join(xdgConfigHome.value, 'kitman')

  return path.join(yield* Config.String('HOME'), '.config', 'kitman')
})

const configFile = (name: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path

    return path.join(yield* kitmanConfigDir, name)
  })

export const userConfigPath = configFile('config.json')

export const userAuthPath = configFile('auth.json')

export const userHarnessSyncPath = configFile('harness-sync.json')

/** Kit setup archives `kitman sync` fetched, by digest. */
export const kitSetupCacheDir = configFile('kit-setups')

/** Loop bundles a Runner fetched, by digest; kept across Kitman updates. */
export const bundleCacheDir = configFile('bundles')

/** The release channel a Runner's Workspace followed at its last heartbeat. */
export const runnerReleaseChannelPath = (runnerId: string) => configFile(`runner-release-channels/${runnerId}`)

/** The deploys this machine accepts; Kitman can only read what its Runner reports of it. */
export const acceptedDeploysPath = configFile('accepted-deploys.json')

/** What this machine noted of the Pairing Code it is joining with. */
export const joiningPath = configFile('joining.json')

/** The one Runner a pod is, with its credential. */
export const runnerPodIdentityPath = configFile('runner-pod.json')

/** Present once a pod's first check passed. */
export const runnerPodCheckedPath = configFile('runner-pod-checked.json')

/** The hashes of the pairing codes Kitman refused a pod, each with why. */
export const refusedPairingCodesPath = configFile('refused-pairing-codes.json')

/** What this machine had before its first Runner joined it. */
export const joinedPath = configFile('joined.json')

/** Notes of the Runners `kitman runner remove` has begun to remove, by id. */
export const removingRunnersDir = configFile('removing-runners')

/** What each Runner that started on this machine noted of itself, by id. */
export const startedRunnersDir = configFile('started-runners')

/** The Runners `directory` has a `<runnerId>.json` of. */
export const runnersNotedIn = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const files = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))

    return files.flatMap(file => /^([\w-]+)\.json$/u.exec(file)?.[1] ?? [])
  })

/** Present for a Runner that this machine keeps to deploys, whatever role Kitman says it has. */
export const deployOnlyRunnerPath = (runnerId: string) => configFile(`deploy-only-runners/${runnerId}`)

/** The team config in the working directory. */
export const localConfigPath = Path.Path.pipe(Effect.map(path => path.resolve('.kitman/config.json')))

export function readUserConfig(path?: string) {
  return Effect.gen(function* () {
    const filePath = path ?? (yield* userConfigPath)
    const value = yield* readJsonFile(filePath)

    return value === undefined ? undefined : parseCliConfig(value)
  })
}

export function writeUserConfig(config: CliConfig, path?: string) {
  return Effect.gen(function* () {
    yield* writeJsonFile(path ?? (yield* userConfigPath), config)
  })
}

export function readUserAuth(path?: string) {
  return Effect.gen(function* () {
    return yield* readJsonFile(path ?? (yield* userAuthPath))
  })
}

export function writeUserAuth<AuthType>(auth: AuthType, path?: string) {
  return Effect.gen(function* () {
    yield* writePrivateJsonFile(path ?? (yield* userAuthPath), auth)
  })
}

/** The file's JSON value, or undefined when the file does not exist. */
export function readJsonFile(path: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(path)

    return yield* decodeJsonString(text)
  }).pipe(Effect.catchReason('PlatformError', 'NotFound', () => Effect.undefined))
}

function writeJsonFile<ValueType>(path: string, value: ValueType) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const pathService = yield* Path.Path
    yield* fs.makeDirectory(pathService.dirname(path), { recursive: true, mode: 0o700 })
    yield* fs.writeFileString(path, `${yield* encodePrettyJsonString(RuntimeType.toJsonValue(value))}\n`)
  })
}

/** Writes a file only its user may read or change, by an atomic rename; refuses symlinked directories. */
export function writePrivateJsonFile<ValueType>(path: string, value: ValueType) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const pathService = yield* Path.Path
    const directory = pathService.dirname(path)
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })

    const isSymbolicLink = yield* fs.readLink(directory).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    )

    const info = yield* fs.stat(directory)

    if (isSymbolicLink || info.type !== 'Directory')
      return yield* new CliError({ message: `Refusing to write outside a private directory: ${directory}` })

    yield* fs.chmod(directory, 0o700)
    const tempPath = pathService.join(directory, `.auth-${createId()}.tmp`)
    const data = `${yield* encodePrettyJsonString(RuntimeType.toJsonValue(value))}\n`

    yield* Effect.gen(function* () {
      yield* fs.writeFileString(tempPath, data, { mode: 0o600, flag: 'wx' })
      yield* fs.chmod(tempPath, 0o600)
      yield* fs.rename(tempPath, path)
      yield* fs.chmod(path, 0o600)
    }).pipe(Effect.onError(() => Effect.ignore(fs.remove(tempPath, { force: true }))))
  })
}

/** User and team config merged with KITMAN_API_URL. */
export const loadConfig = Effect.gen(function* () {
  const userConfig = yield* readUserConfig()
  const localConfig = yield* readUserConfig(yield* localConfigPath)
  const envApiUrl = yield* apiUrlFromEnv

  const config = resolveConfig({
    apiUrlFromEnv: envApiUrl,
    ...(localConfig ? { localConfig } : undefined),
    ...(userConfig ? { userConfig } : undefined)
  })

  return { config, envApiUrl, localConfig, userConfig }
})
