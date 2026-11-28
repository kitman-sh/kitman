import { encodeJsonStringSync } from '@kitman/core/json'
import type { KitmanFetch } from '@kitman-sh/sdk/effect'
import * as Effect from 'effect/Effect'
import { identity } from 'effect/Function'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { KitmanAgentCapabilityName } from '@kitman/core'
import { KitmanAgentCapabilityNames } from '@kitman/core/agent-capabilities'
import {
  agentCredentialForApi,
  readAuthStore,
  storeAgentCredential,
  type StoredAgentCredential,
  type StoredJwk,
  type StoredSession
} from './auth'
import { ClientProtocolHeaders } from './client'
import { CliError } from './errors'

type AgentCredentialSetupResponse = {
  readonly delegatedToolCredential: {
    readonly credentialId: string
    readonly hostId: string
    readonly status: 'active'
    readonly capabilityNames: readonly KitmanAgentCapabilityName[]
  }
}

type AgentKeyPair = {
  readonly privateKeyJwk: StoredJwk
  readonly publicKeyJwk: StoredJwk
}

type SetupMcpAgentCredentialInput = {
  readonly apiUrl: string
  readonly authPath?: string
  readonly fetch?: KitmanFetch
  readonly session: StoredSession
  readonly toolName: string
  readonly generateKeyPair?: Effect.Effect<AgentKeyPair, CliError>
  readonly requestTimeoutMs?: number
}

const DefaultSetupRequestTimeoutMs = 15_000

export function setupMcpAgentCredential(input: SetupMcpAgentCredentialInput) {
  return Effect.gen(function* () {
    const fetchImpl = input.fetch ?? (yield* FetchHttpClient.Fetch)
    const existing = agentCredentialForApi(yield* readAuthStore(input.authPath), input.apiUrl, input.toolName)

    const keyPair = existing
      ? { privateKeyJwk: existing.privateKeyJwk, publicKeyJwk: existing.publicKeyJwk }
      : yield* input.generateKeyPair ?? generateAgentKeyPair

    const timeoutMs = input.requestTimeoutMs ?? DefaultSetupRequestTimeoutMs

    const response = yield* Effect.tryPromise({
      try: signal =>
        fetchImpl(new URL('/v1/delegated-tool-credentials', input.apiUrl), {
          method: 'POST',
          headers: {
            authorization: `Bearer ${input.session.accessToken}`,
            'content-type': 'application/json',
            ...ClientProtocolHeaders
          },
          body: encodeJsonStringSync({
            toolName: input.toolName,
            publicKey: keyPair.publicKeyJwk,
            capabilityNames: [...KitmanAgentCapabilityNames]
          }),
          signal
        }),
      catch: toCliError
    }).pipe(
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Effect.timeoutOrElse({
            duration: timeoutMs,
            orElse: () => Effect.fail(new CliError({ message: 'MCP AgentCredential setup timed out' }))
          })
        : identity
    )

    if (!response.ok)
      return yield* new CliError({ message: `MCP AgentCredential setup failed with ${response.status}` })

    const body = yield* Effect.tryPromise({ try: () => response.json(), catch: toCliError })
    const setup = yield* Effect.try({ try: () => parseSetupResponse(body), catch: toCliError })

    const credential: StoredAgentCredential = {
      agentId: setup.delegatedToolCredential.credentialId,
      hostId: setup.delegatedToolCredential.hostId,
      privateKeyJwk: keyPair.privateKeyJwk,
      publicKeyJwk: keyPair.publicKeyJwk
    }

    yield* storeAgentCredential(input.apiUrl, input.toolName, credential, input.authPath)

    return credential
  })
}

/** A fresh Ed25519 key pair as JWKs. */
export const generateAgentKeyPair = Effect.gen(function* () {
  const keyPair = yield* Effect.tryPromise({
    try: () => crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']),
    catch: toCliError
  })

  if (!isCryptoKeyPair(keyPair))
    return yield* new CliError({ message: 'Ed25519 key generation did not return a key pair' })

  const exportJwk = (key: CryptoKey) =>
    Effect.tryPromise({ try: () => crypto.subtle.exportKey('jwk', key), catch: toCliError }).pipe(
      Effect.flatMap(jwk => Effect.try({ try: () => toStoredJwk(jwk), catch: toCliError }))
    )

  return {
    privateKeyJwk: yield* exportJwk(keyPair.privateKey),
    publicKeyJwk: yield* exportJwk(keyPair.publicKey)
  }
})

function toCliError<ErrorType>(error: ErrorType) {
  return error instanceof CliError
    ? error
    : new CliError({ message: error instanceof Error ? error.message : String(error) })
}

function parseSetupResponse<ValueType>(value: ValueType): AgentCredentialSetupResponse {
  const response = recordValue(value)
  const delegatedToolCredential = recordValue(response?.delegatedToolCredential)
  const credentialId = stringValue(delegatedToolCredential?.credentialId)
  const hostId = stringValue(delegatedToolCredential?.hostId)
  const status = stringValue(delegatedToolCredential?.status)
  const capabilityNames = stringArrayValue(delegatedToolCredential?.capabilityNames).map(requireKnownCapability)

  if (!credentialId || !hostId || status !== 'active' || capabilityNames.length === 0) {
    throw new Error('MCP AgentCredential setup returned an invalid response')
  }

  return { delegatedToolCredential: { credentialId, hostId, status, capabilityNames } }
}

function toStoredJwk(value: JsonWebKey): StoredJwk {
  const result: Record<string, string | boolean | readonly string[]> = {}

  for (const [key, item] of Object.entries(value)) {
    if (RuntimeType.isString(item) || RuntimeType.isBoolean(item) || isStringArray(item)) result[key] = item
  }

  if (!isStoredJwk(result)) throw new Error('Generated Agent Auth key material is invalid')

  return result
}

function requireKnownCapability(value: string): KitmanAgentCapabilityName {
  if (!RuntimeType.isOneOf(KitmanAgentCapabilityNames, value))
    throw new Error(`MCP AgentCredential setup returned unknown capability: ${value}`)

  return value
}

function isCryptoKeyPair(value: CryptoKey | CryptoKeyPair): value is CryptoKeyPair {
  return 'privateKey' in value && 'publicKey' in value
}

function isStoredJwk<ValueType>(value: ValueType): value is ValueType & StoredJwk {
  const record = recordValue(value)

  if (!record || !stringValue(record.kty)) return false

  return Object.values(record).every(
    item => RuntimeType.isString(item) || RuntimeType.isBoolean(item) || isStringArray(item)
  )
}

type McpAuthRecord = { readonly [field: string]: JsonValue }

type MutableMcpAuthRecord = { [field: string]: JsonValue }

function recordValue<ValueType>(value: ValueType): McpAuthRecord | undefined {
  if (!RuntimeType.isObject(value) || value === null) return undefined

  const record: MutableMcpAuthRecord = {}

  for (const key of Object.keys(value)) {
    record[key] = Object.getOwnPropertyDescriptor(value, key)?.value
  }

  return record
}

function stringValue<ValueType>(value: ValueType) {
  return RuntimeType.isString(value) && value.length > 0 ? value : undefined
}

function stringArrayValue<ValueType>(value: ValueType) {
  return Array.isArray(value) ? value.filter(item => RuntimeType.isString(item)) : []
}

function isStringArray<ValueType>(value: ValueType): value is ValueType & readonly string[] {
  return Array.isArray(value) && value.every(item => RuntimeType.isString(item))
}
