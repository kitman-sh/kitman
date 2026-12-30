import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import { withAuthLock } from './auth-lock'
import { readUserAuth, writeUserAuth } from './config'
import { CliError } from './errors'

export type StoredSession = {
  readonly accessToken: string
  readonly refreshToken?: string
  readonly expiresAt?: string
}

export type StoredJwk = Record<string, string | boolean | readonly string[]>

export type StoredAgentCredential = {
  readonly agentId: string
  readonly hostId?: string
  readonly privateKeyJwk: StoredJwk
  readonly publicKeyJwk: StoredJwk
  readonly workspaceId?: string
  readonly teamId?: string
}

type AgentCredentialStore = Record<string, Record<string, StoredAgentCredential>>

export type AuthStore = {
  readonly sessions: Record<string, StoredSession>
  readonly agentCredentials?: AgentCredentialStore
}

export function sessionForApi(auth: AuthStore, apiUrl: string) {
  return auth.sessions[normalizeApiUrl(apiUrl)]
}

/** The stored sessions and agent credentials; unreadable or malformed stores read as empty. */
export function readAuthStore(path?: string) {
  return readUserAuth(path).pipe(
    Effect.map((auth): AuthStore => (isAuthStore(auth) ? normalizeAuthStore(auth) : { sessions: {} })),
    Effect.catchTag('SchemaError', () => Effect.succeed<AuthStore>({ sessions: {} }))
  )
}

export function writeAuthStore(auth: AuthStore, path?: string) {
  return writeUserAuth(auth, path)
}

export function storeSession(apiUrl: string, session: StoredSession, path?: string) {
  return withAuthLock(path, writeSession(apiUrl, session, path))
}

/** `storeSession` for a caller that already holds the auth lock. */
export function writeSession(apiUrl: string, session: StoredSession, path?: string) {
  return Effect.gen(function* () {
    const auth = yield* readAuthStore(path)

    yield* writeAuthStore(
      {
        sessions: { ...auth.sessions, [normalizeApiUrl(apiUrl)]: session },
        ...(auth.agentCredentials === undefined ? undefined : { agentCredentials: auth.agentCredentials })
      },
      path
    )
  })
}

export function removeSession(apiUrl: string, path?: string) {
  const removing = Effect.gen(function* () {
    const auth = yield* readAuthStore(path)
    const normalizedApiUrl = normalizeApiUrl(apiUrl)
    const sessions = { ...auth.sessions }
    const agentCredentials = { ...auth.agentCredentials }
    delete sessions[normalizedApiUrl]
    delete agentCredentials[normalizedApiUrl]
    const nextAgentCredentials = Object.keys(agentCredentials).length === 0 ? undefined : agentCredentials

    yield* writeAuthStore(
      {
        sessions,
        ...(nextAgentCredentials === undefined ? undefined : { agentCredentials: nextAgentCredentials })
      },
      path
    )
  })

  return withAuthLock(path, removing)
}

/** Forgets the person signed in to `apiUrl`, and keeps the agent credentials stored for it. */
export function forgetSignIn(apiUrl: string, path?: string) {
  const forgetting = Effect.gen(function* () {
    const auth = yield* readAuthStore(path)
    const { [normalizeApiUrl(apiUrl)]: _forgotten, ...sessions } = auth.sessions

    yield* writeAuthStore({ ...auth, sessions }, path)
  })

  return withAuthLock(path, forgetting)
}

export function removeAllSessions(path?: string) {
  return withAuthLock(path, writeAuthStore({ sessions: {} }, path))
}

export function agentCredentialForApi(auth: AuthStore, apiUrl: string, name: string) {
  return auth.agentCredentials?.[normalizeApiUrl(apiUrl)]?.[name]
}

export function storeAgentCredential(apiUrl: string, name: string, credential: StoredAgentCredential, path?: string) {
  const storing = Effect.gen(function* () {
    if (!isStoredAgentCredential(credential)) return yield* new CliError({ message: 'Invalid AgentCredential' })

    const auth = yield* readAuthStore(path)
    const normalizedApiUrl = normalizeApiUrl(apiUrl)
    const agentCredentials = auth.agentCredentials ?? {}
    const apiCredentials = agentCredentials[normalizedApiUrl] ?? {}

    yield* writeAuthStore(
      {
        sessions: auth.sessions,
        agentCredentials: {
          ...agentCredentials,
          [normalizedApiUrl]: {
            ...apiCredentials,
            [name]: credential
          }
        }
      },
      path
    )
  })

  return withAuthLock(path, storing)
}

export function removeAgentCredential(apiUrl: string, name: string, path?: string) {
  const removing = Effect.gen(function* () {
    const auth = yield* readAuthStore(path)
    const normalizedApiUrl = normalizeApiUrl(apiUrl)
    const { [name]: _removed, ...apiCredentials } = auth.agentCredentials?.[normalizedApiUrl] ?? {}

    yield* writeAuthStore(
      {
        sessions: auth.sessions,
        agentCredentials: { ...auth.agentCredentials, [normalizedApiUrl]: apiCredentials }
      },
      path
    )
  })

  return withAuthLock(path, removing)
}

export function normalizeApiUrl(apiUrl: string) {
  return apiUrl.replace(/\/+$/g, '')
}

function isAuthStore<ValueType>(value: ValueType): value is ValueType & AuthStore {
  return isRecord(value) && isRecord(value.sessions)
}

function normalizeAuthStore(auth: AuthStore): AuthStore {
  const agentCredentials = sanitizeAgentCredentialStore(auth.agentCredentials)

  return {
    sessions: auth.sessions,
    ...(agentCredentials === undefined ? undefined : { agentCredentials })
  }
}

function sanitizeAgentCredentialStore<ValueType>(value: ValueType): AgentCredentialStore | undefined {
  if (!isRecord(value)) return undefined

  const result: AgentCredentialStore = {}

  for (const [apiUrl, credentialsByName] of Object.entries(value)) {
    if (!isRecord(credentialsByName)) continue

    const sanitizedCredentials: { [credentialName: string]: StoredAgentCredential } = {}

    for (const [name, credential] of Object.entries(credentialsByName)) {
      if (isStoredAgentCredential(credential)) sanitizedCredentials[name] = credential
    }

    if (Object.keys(sanitizedCredentials).length > 0) result[apiUrl] = sanitizedCredentials
  }

  return Object.keys(result).length === 0 ? undefined : result
}

export function isStoredAgentCredential<ValueType>(value: ValueType): value is ValueType & StoredAgentCredential {
  return (
    isRecord(value) &&
    isNonEmptyString(value.agentId) &&
    optionalString(value.hostId) &&
    isStoredJwk(value.privateKeyJwk) &&
    isStoredJwk(value.publicKeyJwk) &&
    optionalString(value.workspaceId) &&
    optionalString(value.teamId)
  )
}

function isStoredJwk<ValueType>(value: ValueType): value is ValueType & StoredJwk {
  if (!isRecord(value) || !isNonEmptyString(value.kty)) return false

  return Object.values(value).every(
    item => RuntimeType.isString(item) || RuntimeType.isBoolean(item) || isStringArray(item)
  )
}

type ParsedJsonObject = { readonly [field: string]: JsonValue }

function isRecord<ValueType>(value: ValueType): value is ValueType & ParsedJsonObject {
  return RuntimeType.isObject(value) && value !== null
}

function isNonEmptyString<ValueType>(value: ValueType): value is ValueType & string {
  return RuntimeType.isString(value) && value.length > 0
}

function optionalString<ValueType>(value: ValueType) {
  return value === undefined || RuntimeType.isString(value)
}

function isStringArray<ValueType>(value: ValueType): value is ValueType & readonly string[] {
  return Array.isArray(value) && value.every(item => RuntimeType.isString(item))
}
