import { decodeJsonStringOption, encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Random from 'effect/Random'
import * as Schema from 'effect/Schema'
import * as Semaphore from 'effect/Semaphore'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import { runCommand } from './command'
import { tempDirectoryScoped } from './temp-directory'

/** The Runner could not renew a provider's OpenCode login on the host. */
export class OpenCodeLoginNotRenewed extends Data.TaggedError('OpenCodeLoginNotRenewed')<{
  readonly provider: string
  readonly reason: string
}> {
  override get message() {
    return `OpenCode's ${this.provider} login was not renewed: ${this.reason}`
  }
}

/** One credential as OpenCode 2.x's `auth export` prints it and `auth import` reads it. */
const StoredCredential = Schema.Struct({
  id: Schema.String,
  integrationID: Schema.String,
  label: Schema.optionalKey(Schema.NullOr(Schema.String)),
  value: Schema.Record(Schema.String, Schema.Json),
  active: Schema.optionalKey(Schema.Boolean)
})

type StoredCredential = typeof StoredCredential.Type

const decodeExport = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Json)))

const decodeStored = Schema.decodeUnknownOption(StoredCredential)

/** An OAuth login the Runner renews: an expiring access token, and the refresh token that renews it. */
const RenewableLogin = Schema.Struct({
  type: Schema.Literal('oauth'),
  access: Schema.String,
  refresh: Schema.NonEmptyString,
  expires: Schema.Finite.check(Schema.isGreaterThan(0))
})

type RenewableLogin = typeof RenewableLogin.Type

const decodeRenewable = Schema.decodeUnknownOption(RenewableLogin)

/** An OAuth token endpoint's answer to a refresh. */
const TokenAnswer = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optionalKey(Schema.String),
  expires_in: Schema.Finite
})

/** xAI's answer to a refresh, which may leave out its lifetime and rotation. */
const XaiAnswer = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optionalKey(Schema.String),
  expires_in: Schema.optionalKey(Schema.Finite)
})

const JwtExpiry = Schema.fromJsonString(Schema.Struct({ exp: Schema.Finite }))

const decodeJwtExpiry = Schema.decodeUnknownOption(JwtExpiry)

/** Copilot's answer to exchanging a GitHub token. */
const CopilotAnswer = Schema.Struct({ token: Schema.String, expires_at: Schema.Finite })

/**
 * The operator's OpenCode login by provider, in the shape of its `auth.json`, which a Step's OpenCode imports. 2.x keeps
 * it in its database, read through `auth export`; 1.x in `auth.json` itself.
 */
export type OpenCodeLogin = {
  readonly credentials: JsonObject
  /** 2.x's stored credential for each provider; none for 1.x. */
  readonly stored?: Readonly<Record<string, StoredCredential>>
}

/**
 * A 2.x credential's value as 1.x's `auth.json`, which 2.x imports, holds it, with its `metadata`'s strings, which 2.x
 * imports only on a key.
 */
const legacyCredential = (value: JsonObject): JsonObject | undefined => {
  const metadata = RuntimeType.isJsonObject(value.metadata) ? value.metadata : {}
  const strings = Object.fromEntries(Object.entries(metadata).filter(([, entry]) => RuntimeType.isString(entry)))
  const carried = Object.keys(strings).length > 0 ? { metadata: strings } : undefined

  if (value.type === 'oauth')
    return Object.assign(
      { type: 'oauth', refresh: value.refresh ?? '', access: value.access ?? '', expires: value.expires ?? 0 },
      RuntimeType.isString(metadata.accountID) ? { accountId: metadata.accountID } : undefined,
      RuntimeType.isString(metadata.enterpriseUrl) ? { enterpriseUrl: metadata.enterpriseUrl } : undefined,
      carried
    )

  return value.type === 'key' && RuntimeType.isString(value.key)
    ? Object.assign({ type: 'api', key: value.key }, carried)
    : undefined
}

/** Each provider's active credential, or its first where none is active. */
const activeCredentials = (entries: readonly StoredCredential[]) => {
  const chosen: Record<string, StoredCredential> = {}

  for (const entry of entries)
    if (
      chosen[entry.integrationID] === undefined ||
      (entry.active === true && chosen[entry.integrationID]?.active !== true)
    )
      chosen[entry.integrationID] = entry

  return chosen
}

const fileCredentials = (source: string) =>
  Effect.gen(function* () {
    const text = yield* (yield* FileSystem.FileSystem).readFileString(source).pipe(Effect.orElseSucceed(() => ''))
    const credentials = Option.getOrUndefined(decodeJsonStringOption(text))

    return RuntimeType.isJsonObject(credentials) ? credentials : undefined
  })

type Store = { readonly env: Readonly<Record<string, string>> }

/** 2.x's store, beside the `auth.json` it imported, or undefined for 1.x, which keeps the login in `auth.json`. */
const openCodeStore = (source: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const store = path.join(path.dirname(source), 'opencode.db')
    const exists = yield* (yield* FileSystem.FileSystem).exists(store).pipe(Effect.orElseSucceed(() => false))

    // The store's data directory, so the commands read the store found here.
    return exists ? ({ env: { XDG_DATA_HOME: path.dirname(path.dirname(source)) } } satisfies Store) : undefined
  })

/** Runs `binary` against 2.x's store with its own server, so the Runner neither needs nor starts the operator's. */
const runOpenCode = (binary: string, store: Store, args: readonly string[]) =>
  runCommand(binary, [...args, '--standalone'], { env: store.env, timeout: '30 seconds' })

/** The operator's login: 2.x's from `auth export`, or 1.x's `auth.json` at `source`. */
export const readOpenCodeLogin = (binary: string, source: string) =>
  Effect.gen(function* () {
    const store = yield* openCodeStore(source)

    const exported =
      store === undefined
        ? Option.none<readonly JsonValue[]>()
        : yield* runOpenCode(binary, store, ['auth', 'export']).pipe(
            Effect.map(decodeExport),
            Effect.orElseSucceed(() => Option.none<readonly JsonValue[]>())
          )

    if (Option.isNone(exported)) {
      const credentials = yield* fileCredentials(source)

      return credentials === undefined ? undefined : ({ credentials } satisfies OpenCodeLogin)
    }

    const stored = activeCredentials(exported.value.flatMap(entry => Option.toArray(decodeStored(entry))))

    const credentials = Object.fromEntries(
      Object.entries(stored).flatMap(([provider, entry]) => {
        const legacy = legacyCredential(entry.value)

        return legacy === undefined ? [] : [[provider, legacy]]
      })
    )

    return { credentials, stored } satisfies OpenCodeLogin
  })

/** A provider's renewed tokens; `refresh` is absent where the provider keeps it. */
type Renewed = { readonly access: string; readonly refresh?: string; readonly expires: number }

type Renewer = (
  login: RenewableLogin,
  now: number,
  metadata: JsonObject
) => Effect.Effect<Renewed, OpenCodeLoginNotRenewed, HttpClient.HttpClient>

const answer = <A>(provider: string, schema: Schema.Decoder<A>, request: HttpClientRequest.HttpClientRequest) =>
  Effect.gen(function* () {
    const response = yield* (yield* HttpClient.HttpClient).execute(request)
    const ok = yield* HttpClientResponse.filterStatusOk(response)

    return yield* HttpClientResponse.schemaBodyJson(schema)(ok)
  }).pipe(Effect.mapError(error => new OpenCodeLoginNotRenewed({ provider, reason: error.message })))

const refreshed = (now: number) => (answered: typeof TokenAnswer.Type) => ({
  access: answered.access_token,
  ...(answered.refresh_token === undefined ? undefined : { refresh: answered.refresh_token }),
  expires: now + answered.expires_in * 1000
})

/** As OpenCode reckons an xAI token's expiry: its lifetime, else its JWT's `exp`, else an hour. */
const xaiExpiry = (answered: typeof XaiAnswer.Type, now: number) => {
  if (answered.expires_in !== undefined && answered.expires_in > 0) return now + answered.expires_in * 1000
  const payload = answered.access_token.split('.')[1]
  const exp = payload === undefined ? Option.none() : decodeJwtExpiry(Buffer.from(payload, 'base64url').toString())

  return Option.match(exp, { onNone: () => now + 3_600_000, onSome: ({ exp }) => exp * 1000 })
}

const openCodeConsole = 'https://opencode.ai/console'

/** The OpenCode Console server a login was made on, as OpenCode finds it. */
const consoleServer = (metadata: JsonObject) =>
  (RuntimeType.isString(metadata.server) ? metadata.server : openCodeConsole).replace(
    /^https:\/\/console\.opencode\.ai(?=\/|$)/,
    openCodeConsole
  )

const consoleMetadata = (credential: JsonValue | undefined) =>
  RuntimeType.isJsonObject(credential) && RuntimeType.isJsonObject(credential.metadata) ? credential.metadata : {}

/**
 * Where a Step's OpenCode sends its Console login, besides its inference on opencode.ai: the Console server it was
 * made on, over HTTPS.
 */
export const openCodeConsoleHosts = (credentials: JsonObject | undefined) => {
  if (credentials?.opencode === undefined) return []
  const server = Option.liftThrowable(() => new URL(consoleServer(consoleMetadata(credentials.opencode))))()

  return Option.match(
    Option.filter(server, url => url.protocol === 'https:'),
    {
      onNone: () => [],
      onSome: url => [url.host]
    }
  )
}

/**
 * The Console login as a Step holds it: a key with the login's metadata, since 2.x imports 1.x's OAuth login without
 * the server and organization it sends to. The Runner renews the login, so the Step never needs its refresh token.
 */
export const openCodeConsoleKey = (credential: JsonObject): JsonObject =>
  Object.assign(
    { type: 'api', key: credential.access ?? '' },
    RuntimeType.isJsonObject(credential.metadata) ? { metadata: credential.metadata } : undefined
  )

/**
 * How the Runner renews a provider's OAuth login outside the sandbox, by OpenCode's provider id, as OpenCode 2.2.7
 * itself does. GitHub Copilot's `refresh` is its GitHub token, which Copilot exchanges for a short-lived `access`.
 */
const renewers = {
  anthropic: (login, now) =>
    answer(
      'anthropic',
      TokenAnswer,
      HttpClientRequest.post('https://platform.claude.com/v1/oauth/token').pipe(
        HttpClientRequest.bodyJsonUnsafe({
          grant_type: 'refresh_token',
          refresh_token: login.refresh,
          client_id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e'
        })
      )
    ).pipe(Effect.map(refreshed(now))),
  openai: (login, now) =>
    answer(
      'openai',
      TokenAnswer,
      HttpClientRequest.post('https://auth.openai.com/oauth/token').pipe(
        HttpClientRequest.bodyUrlParams({
          grant_type: 'refresh_token',
          refresh_token: login.refresh,
          client_id: 'app_EMoamEEZ73f0CkXaXp7hrann'
        })
      )
    ).pipe(Effect.map(refreshed(now))),
  xai: (login, now) =>
    answer(
      'xai',
      XaiAnswer,
      HttpClientRequest.post('https://auth.x.ai/oauth2/token').pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.bodyUrlParams({
          grant_type: 'refresh_token',
          refresh_token: login.refresh,
          client_id: 'b1a00492-073a-47ea-816f-4c329264a828'
        })
      )
    ).pipe(
      Effect.map(answered => ({
        access: answered.access_token,
        ...(answered.refresh_token === undefined ? undefined : { refresh: answered.refresh_token }),
        expires: xaiExpiry(answered, now)
      }))
    ),
  opencode: (login, now, metadata) =>
    answer(
      'opencode',
      TokenAnswer,
      HttpClientRequest.post(`${consoleServer(metadata)}/auth/device/token`).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.bodyJsonUnsafe({
          grant_type: 'refresh_token',
          refresh_token: login.refresh,
          client_id: 'opencode-cli'
        })
      )
    ).pipe(Effect.map(refreshed(now))),
  'github-copilot': login =>
    answer(
      'github-copilot',
      CopilotAnswer,
      HttpClientRequest.get('https://api.github.com/copilot_internal/v2/token').pipe(
        HttpClientRequest.setHeaders({ authorization: `Bearer ${login.refresh}`, accept: 'application/json' })
      )
    ).pipe(Effect.map(answered => ({ access: answered.token, expires: answered.expires_at * 1000 })))
} satisfies Record<string, Renewer>

const renewerFor = (provider: string): Renewer | undefined =>
  RuntimeType.isKeyOf(renewers, provider) ? renewers[provider] : undefined

/**
 * `provider`'s login where the Runner renews it: an OAuth login that expires, of a provider it renews. 2.x's Copilot
 * login sends its GitHub token itself and never expires.
 */
const renewableLogin = (provider: string, credential: JsonValue | undefined) =>
  Option.getOrUndefined(
    Option.filter(
      decodeRenewable(credential),
      login => renewerFor(provider) !== undefined && (provider !== 'github-copilot' || login.access !== login.refresh)
    )
  )

/** Whether the Runner renews `provider`'s credential, so a Step's copy of it never needs to. */
export const renewsOpenCodeCredential = (provider: string, credential: JsonValue | undefined) =>
  renewableLogin(provider, credential) !== undefined

/** When `provider`'s login expires, where the Runner renews it. */
export const openCodeExpiry = (credentials: JsonObject | undefined, provider: string) =>
  renewableLogin(provider, credentials?.[provider])?.expires

/**
 * Replaces 2.x's stored credential with its renewed value: `auth import` skips an id it has, so under a new id. The
 * import file sits beside `source`, in the data directory every Step is denied reading.
 */
const replaceStored = (binary: string, source: string, store: Store, stored: StoredCredential, value: JsonObject) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const directory = yield* tempDirectoryScoped(fs, {
      directory: path.dirname(source),
      prefix: 'kitman-opencode-renewal-'
    })

    const file = path.join(directory, 'credentials.json')
    const id = `cred_kitman${(yield* Clock.currentTimeMillis).toString(36)}${Math.abs(yield* Random.nextInt).toString(36)}`

    yield* fs.writeFileString(
      file,
      encodeUnknownJsonStringSync([
        { id, integrationID: stored.integrationID, label: stored.label ?? '', value, active: true }
      ]),
      { mode: 0o600 }
    )
    yield* runOpenCode(binary, store, ['auth', 'import', file])
    yield* runOpenCode(binary, store, ['api', 'credential.activate', '--param', `credentialID=${id}`])
    yield* runOpenCode(binary, store, ['api', 'credential.remove', '--param', `credentialID=${stored.id}`])
  }).pipe(Effect.scoped)

/** Writes 1.x's `auth.json` whole, as OpenCode does. */
const replaceInFile = (source: string, provider: string, credential: JsonObject) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const current = (yield* fileCredentials(source)) ?? {}
    const next = `${source}.${Math.abs(yield* Random.nextInt)}.kitman-next`

    yield* fs.writeFileString(
      next,
      encodeUnknownJsonStringSync(Object.assign({}, current, { [provider]: credential })),
      { mode: 0o600 }
    )
    yield* fs.rename(next, source)
  })

const renewalPermits = new Map<string, Semaphore.Semaphore>()

/** One renewal at a time of a login: a replica runs several Steps, and each would spend the same refresh token. */
const oneRenewalAt =
  (source: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) => {
    const permit = renewalPermits.get(source) ?? Semaphore.makeUnsafe(1)

    renewalPermits.set(source, permit)

    return permit.withPermits(1)(effect)
  }

/**
 * Renews `provider`'s OpenCode login on the host, with the provider's own token endpoint, and saves it where the
 * operator's OpenCode reads it, keeping a rotated refresh token. With `seenExpiry`, a login that another Step renewed
 * since its caller read that expiry is left as it is.
 */
export const renewOpenCodeLogin = (binary: string, source: string, provider: string, seenExpiry?: number) =>
  Effect.gen(function* () {
    const login = yield* readOpenCodeLogin(binary, source)
    const credential = login?.credentials[provider]
    const renewable = renewableLogin(provider, credential)
    const renew = renewerFor(provider)

    if (login === undefined || renewable === undefined || renew === undefined || !RuntimeType.isJsonObject(credential))
      return yield* new OpenCodeLoginNotRenewed({ provider, reason: 'it holds no OAuth login the Runner renews' })

    if (seenExpiry !== undefined && renewable.expires > seenExpiry) return

    const stored = login.stored?.[provider]
    const metadata = RuntimeType.isJsonObject(stored?.value.metadata) ? stored.value.metadata : {}
    const renewed = yield* renew(renewable, yield* Clock.currentTimeMillis, metadata)
    const tokens = { access: renewed.access, refresh: renewed.refresh ?? renewable.refresh, expires: renewed.expires }
    const store = yield* openCodeStore(source)

    yield* (
      stored === undefined || store === undefined
        ? replaceInFile(source, provider, Object.assign({}, credential, tokens))
        : replaceStored(binary, source, store, stored, Object.assign({}, stored.value, tokens))
    ).pipe(Effect.mapError(error => new OpenCodeLoginNotRenewed({ provider, reason: error.message })))
  }).pipe(oneRenewalAt(source))
