import {
  choiceLack,
  claudeSubscriptionVariable,
  harnessesThatCanRun,
  HarnessKeyVariables,
  PiKeyProviders,
  policyLevelNames,
  type HarnessProviders,
  type PolicyLevel,
  type RunnerExecutionBackend
} from '@kitman/core'
import { decodeJsonStringOption } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import { claudeKeyVariable, codexKeyVariable, opencodeKeyVariables, optionalEnv, piKeyVariables } from './env'
import { readOpenCodeLogin } from './opencode-login'

type JsonObject = RuntimeType.JsonObject

/** Claude Code remembers its owner's answer about an `ANTHROPIC_API_KEY` by the key's end. */
export const rememberedKeyEnd = -20

/** The most providers a Runner reports for one Harness. */
const mostProviders = 100

const isSet = (value: unknown): value is string => RuntimeType.isString(value) && value.trim() !== ''

const readObject = (file: string) =>
  Effect.gen(function* () {
    const text = yield* (yield* FileSystem.FileSystem).readFileString(file).pipe(Effect.orElseSucceed(() => ''))
    const read = Option.getOrUndefined(decodeJsonStringOption(text))

    return RuntimeType.isJsonObject(read) ? read : undefined
  })

/** `credentials` without the logins of a person's account, which are the `oauth` ones in pi's and OpenCode's files. */
export const keyCredentials = (credentials: JsonObject): JsonObject =>
  Object.fromEntries(
    Object.entries(credentials).filter(
      ([, credential]) => !RuntimeType.isJsonObject(credential) || credential.type !== 'oauth'
    )
  )

/** The API keys in a login file of pi's. */
export const storedKeysIn = (file: string) => Effect.map(readObject(file), stored => keyCredentials(stored ?? {}))

/**
 * What Claude Code's owner answered when it asked whether to use `key`, by its `.claude.json`. Until they approve it,
 * it takes a stored subscription instead, or waits on that question.
 */
export const claudeKeyAnswer = (config: JsonObject | undefined, key: string) => {
  const answers = config?.customApiKeyResponses

  if (!RuntimeType.isJsonObject(answers)) return undefined
  const end = key.slice(rememberedKeyEnd)

  return (['rejected', 'approved'] as const).find(answer => {
    const keys = answers[answer]

    return Array.isArray(keys) && keys.includes(end)
  })
}

const claudeIsKeyed = (home: string, backend: 'host' | 'srt') =>
  Effect.gen(function* () {
    if ((yield* optionalEnv('ANTHROPIC_AUTH_TOKEN')) !== undefined) return true
    const config = yield* readObject(`${home}/.claude.json`)
    const key = yield* optionalEnv(claudeKeyVariable)

    if (key !== undefined) return backend === 'srt' || claudeKeyAnswer(config, key) === 'approved'

    // Off macOS a Console API key of `/login` is here, and a subscription in a file srt never gives a Step.
    if (process.platform !== 'linux' || !isSet(config?.primaryApiKey)) return false

    return (
      backend === 'srt' ||
      !(yield* (yield* FileSystem.FileSystem)
        .exists(`${home}/.claude/.credentials.json`)
        .pipe(Effect.orElseSucceed(() => true)))
    )
  })

/** Codex goes by its stored login, and by a key in its environment only without one. */
const codexIsKeyed = (home: string) =>
  Effect.gen(function* () {
    const file = (yield* Path.Path).join((yield* optionalEnv('CODEX_HOME')) ?? `${home}/.codex`, 'auth.json')

    if (!(yield* (yield* FileSystem.FileSystem).exists(file).pipe(Effect.orElseSucceed(() => true))))
      return (yield* optionalEnv('OPENAI_API_KEY')) !== undefined

    const login = yield* readObject(file)

    return isSet(login?.OPENAI_API_KEY) && login.auth_mode !== 'chatgpt' && !RuntimeType.isJsonObject(login.tokens)
  })

const piKeyProviders = (home: string) =>
  Effect.gen(function* () {
    const inEnvironment = yield* Effect.filter(HarnessKeyVariables.get('pi') ?? [], name =>
      Effect.map(optionalEnv(name), key => key !== undefined)
    )

    const stored = yield* storedKeysIn(`${home}/.pi/agent/auth.json`)
    const providers = (yield* readObject(`${home}/.pi/agent/models.json`))?.providers

    return [
      ...new Set([
        ...inEnvironment.flatMap(name => PiKeyProviders.get(name) ?? []),
        ...Object.keys(stored),
        ...Object.entries(RuntimeType.isJsonObject(providers) ? providers : {}).flatMap(([name, provider]) =>
          RuntimeType.isJsonObject(provider) && isSet(provider.apiKey) ? [name] : []
        )
      ])
    ].slice(0, mostProviders)
  })

/**
 * The Harnesses an API key of this machine signs in where a Step runs in `backend`, as `RunnerCapabilities.harnessKeys`
 * has them. Docker gives a Step its own Secrets alone, and an Environment's ways in are `harnessWaysInVm`. Antigravity
 * takes no key, and OpenCode keeps some plans as keys, so neither is ever here.
 */
export const harnessKeysIn = (backend: RunnerExecutionBackend, home: string) =>
  Effect.gen(function* () {
    if (backend !== 'host' && backend !== 'srt') return {} satisfies HarnessProviders
    const pi = yield* piKeyProviders(home)

    return {
      ...((yield* claudeIsKeyed(home, backend)) ? { claude: [] } : undefined),
      ...((yield* codexIsKeyed(home)) ? { codex: [] } : undefined),
      ...(pi.length === 0 ? undefined : { pi })
    } satisfies HarnessProviders
  })

/** The Step's own key takes the place of the machine's, and this machine's owner refused it to Claude Code. */
const refusesOwnKey = (step: {
  readonly harness: string
  readonly backend: RunnerExecutionBackend
  readonly home: string
  readonly secrets: Readonly<Record<string, string>>
}) =>
  Effect.gen(function* () {
    const key = step.secrets[claudeKeyVariable]

    if (step.harness !== 'claude' || step.backend !== 'host' || key === undefined) return false

    if ('ANTHROPIC_AUTH_TOKEN' in step.secrets || (yield* optionalEnv('ANTHROPIC_AUTH_TOKEN')) !== undefined)
      return false

    return claudeKeyAnswer(yield* readObject(`${step.home}/.claude.json`), key) === 'rejected'
  })

/** The Runner environment key variables accepted in `vm` for `harness`. */
export const vmKeyVariables = (harness: string): readonly string[] => {
  switch (harness) {
    case 'claude':
      return [claudeKeyVariable]
    case 'codex':
      return [codexKeyVariable]
    case 'pi':
      return piKeyVariables
    case 'opencode':
      return opencodeKeyVariables
    default:
      return []
  }
}

const providerKeyVariables = new Map(
  [...PiKeyProviders.entries()].map(([variable, provider]) => [provider, variable] as const)
)

const hasAnyKey = (variables: readonly string[]) =>
  Effect.map(
    Effect.filter(variables, name => Effect.map(optionalEnv(name), value => value !== undefined)),
    found => found.length > 0
  )

/**
 * Providers in the operator's Pi or OpenCode login on this machine that hold only an OAuth login and have no API key
 * available in the Runner's environment or the Step's `secrets`. No login ever enters an Environment.
 */
export const loginOnlyProvidersIn = (
  harness: string,
  home: string,
  secrets: Readonly<Record<string, string>>,
  opencodeBinary = 'opencode'
) =>
  Effect.gen(function* () {
    let credentials: JsonObject | undefined

    if (harness === 'pi') credentials = yield* readObject(`${home}/.pi/agent/auth.json`)
    else if (harness === 'opencode')
      credentials = (yield* readOpenCodeLogin(opencodeBinary, `${home}/.local/share/opencode/auth.json`).pipe(
        Effect.orElseSucceed(() => undefined)
      ))?.credentials

    if (credentials === undefined) return []

    const oauthProviders = Object.entries(credentials)
      .filter(([, credential]) => RuntimeType.isJsonObject(credential) && credential.type === 'oauth')
      .map(([provider]) => provider)

    const leftOut: string[] = []

    for (const provider of oauthProviders) {
      const keyVariable = providerKeyVariables.get(provider)
      const hasSecretKey = keyVariable !== undefined && keyVariable in secrets && isSet(secrets[keyVariable])
      const hasEnvKey = keyVariable !== undefined && (yield* optionalEnv(keyVariable)) !== undefined

      if (!hasSecretKey && !hasEnvKey) leftOut.push(provider)
    }

    return [...new Set(leftOut)].sort()
  })

/** Why a Step may not start on `harness` while `level` blocks subscription logins: none of its keys sign it in there. */
export const lacksHarnessKey = (step: {
  readonly level: PolicyLevel
  readonly harness: string
  readonly model?: string | undefined
  readonly backend: RunnerExecutionBackend
  /** The operator's home directory. */
  readonly home: string
  /** The Step's own Secrets. */
  readonly secrets: Readonly<Record<string, string>>
}) =>
  Effect.gen(function* () {
    const { level, harness, model, backend } = step

    const vmLogins =
      backend === 'vm'
        ? {
            waysIn: {
              ...((yield* optionalEnv(claudeKeyVariable)) === undefined ? undefined : { claude: ['api_key' as const] }),
              ...((yield* optionalEnv(codexKeyVariable)) === undefined ? undefined : { codex: ['api_key' as const] }),
              ...((yield* hasAnyKey(piKeyVariables)) ? { pi: ['api_key' as const] } : undefined),
              ...((yield* hasAnyKey(opencodeKeyVariables)) ? { opencode: ['api_key' as const] } : undefined)
            },
            recorded: []
          }
        : undefined

    const { harnessKeys, secrets } = (yield* refusesOwnKey(step))
      ? { harnessKeys: {}, secrets: [] }
      : { harnessKeys: yield* harnessKeysIn(backend, step.home), secrets: Object.keys(step.secrets) }

    const lack = choiceLack(
      harnessesThatCanRun(
        { harnesses: [harness], harnessKeys, vmLogins },
        { keyOnly: { level, secrets, inDocker: backend === 'docker' } }
      ),
      { harness, ...(model === undefined ? undefined : { model }) }
    )

    if (lack?.kind !== 'api_key') return undefined

    const key = lack.provider === undefined ? harness : `${lack.provider} on ${harness}`

    return `Subscription logins are blocked by ${policyLevelNames[level]} (policy "subscriptions"), and there is no API key for ${key} here, so the agent was not started.`
  })

/** `secrets` without a Claude subscription's token. */
export const withoutSubscriptionToken = <V>(secrets: Readonly<Record<string, V>>) =>
  Object.fromEntries(Object.entries(secrets).filter(([name]) => name !== claudeSubscriptionVariable))
