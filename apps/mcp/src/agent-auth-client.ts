import { decodeJsonString, encodeJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Clock from 'effect/Clock'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Data from 'effect/Data'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import type { StoredJwk } from './config'

export type AgentAuthClientCredential = {
  readonly agentId: string
  readonly hostId?: string
  readonly privateKeyJwk: StoredJwk | JsonWebKey
  readonly publicKeyJwk: StoredJwk | JsonWebKey
}

type ExecuteAgentCapabilityInput = {
  readonly apiUrl: string
  readonly credential: AgentAuthClientCredential
  readonly capability: string
  readonly arguments?: JsonValue
  readonly fetch?: typeof fetch
  readonly requestTimeoutMs?: number
}

const DefaultRequestTimeoutMs = 15_000

export class AgentAuthClientError extends Data.TaggedError('AgentAuthClientError')<{
  readonly status: number
  readonly code: string
  readonly message: string
}> {}

export const executeAgentCapability = Effect.fn('executeAgentCapability')(function* (
  input: ExecuteAgentCapabilityInput
) {
  const fetchImpl = input.fetch ?? fetch
  const endpoint = executeEndpoint(input.apiUrl)

  const body = encodeJsonStringSync({
    capability: input.capability,
    ...(input.arguments === undefined ? undefined : { arguments: input.arguments })
  })

  const token = yield* createAgentAuthBearerToken({
    credential: input.credential,
    audience: endpoint.toString(),
    capabilities: [input.capability]
  })

  const response = yield* fetchWithTimeout(
    fetchImpl,
    endpoint,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json'
      },
      body
    },
    input.requestTimeoutMs ?? DefaultRequestTimeoutMs
  )

  const data = yield* responseJson(response)

  if (!response.ok) {
    const error = RuntimeType.isJsonObject(data) ? data : undefined
    const code = stringValue(error?.error) ?? stringValue(error?.code) ?? `agent_auth_${response.status}`
    const message = stringValue(error?.message) ?? `Agent Auth capability execution failed with ${response.status}`

    return yield* new AgentAuthClientError({ status: response.status, code, message })
  }

  if (response.status === 202) {
    return yield* new AgentAuthClientError({
      status: 202,
      code: 'agent_auth_async_not_supported',
      message: 'Asynchronous Agent Auth capability execution is not supported by Kitman MCP'
    })
  }

  if (RuntimeType.isJsonObject(data) && Object.hasOwn(data, 'data')) return data.data ?? null

  return yield* new AgentAuthClientError({
    status: response.status,
    code: 'agent_auth_invalid_response',
    message: 'Agent Auth capability execution returned an invalid response'
  })
})

function fetchWithTimeout(fetchImpl: typeof fetch, endpoint: URL, init: RequestInit, timeoutMs: number) {
  const request = Effect.tryPromise({
    try: signal => fetchImpl(endpoint, { ...init, signal }),
    catch: error =>
      new AgentAuthClientError({
        status: 0,
        code: 'agent_auth_request_failed',
        message: error instanceof Error ? error.message : 'Agent Auth capability request failed.'
      })
  })

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return request

  return request.pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(timeoutMs),
      orElse: () =>
        Effect.fail(
          new AgentAuthClientError({
            status: 0,
            code: 'agent_auth_request_timeout',
            message: 'Agent Auth capability execution timed out.'
          })
        )
    })
  )
}

/**
 * How far ahead of the API this machine's clock may run. Agent Auth refuses a future `iat` with no tolerance and an `iat`
 * older than 60 s, so backdating by this much keeps a token valid from 30 s fast to 30 s slow.
 */
export const ClockSkewAllowanceSeconds = 30

export const createAgentAuthBearerToken = Effect.fn('createAgentAuthBearerToken')(function* (input: {
  readonly credential: AgentAuthClientCredential
  readonly audience: string
  readonly capabilities?: readonly string[]
}) {
  const privateJwk = toJsonWebKey(input.credential.privateKeyJwk)

  if (!RuntimeType.isString(privateJwk.d) || privateJwk.d.length === 0) {
    return yield* new AgentAuthClientError({
      status: 0,
      code: 'invalid_credentials',
      message: 'Agent Auth private key material is missing'
    })
  }

  const key = yield* importPrivateKey(privateJwk)
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000)

  const jti = yield* SecureRandom.SecureRandom.pipe(
    Effect.flatMap(random => random.uuidV4()),
    Effect.provide(SecureRandom.layerWebCrypto)
  )

  const header = {
    alg: 'EdDSA',
    typ: 'agent+jwt'
  }

  const payload = {
    sub: input.credential.agentId,
    ...(input.credential.hostId === undefined ? undefined : { iss: input.credential.hostId }),
    aud: input.audience,
    iat: now - ClockSkewAllowanceSeconds,
    exp: now + 60,
    jti,
    ...(input.capabilities === undefined ? undefined : { capabilities: input.capabilities })
  }

  const encodedHeader = base64UrlJson(header)
  const encodedPayload = base64UrlJson(payload)
  const data = new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`)

  const signature = yield* Effect.tryPromise({
    try: () => crypto.subtle.sign('Ed25519', key, data),
    catch: () =>
      new AgentAuthClientError({ status: 0, code: 'invalid_credentials', message: 'Agent Auth signing failed' })
  })

  return `${encodedHeader}.${encodedPayload}.${base64UrlBytes(new Uint8Array(signature))}`
})

function importPrivateKey(jwk: JsonWebKey) {
  return Effect.tryPromise({
    try: () => crypto.subtle.importKey('jwk', jwk, 'Ed25519', false, ['sign']),
    catch: () =>
      new AgentAuthClientError({
        status: 0,
        code: 'invalid_credentials',
        message: 'Agent Auth private key material is invalid'
      })
  })
}

function executeEndpoint(apiUrl: string) {
  return new URL('/v1/auth/capability/execute', apiUrl)
}

function responseJson(response: Response) {
  return Effect.tryPromise(() => response.text()).pipe(
    Effect.flatMap(text => decodeJsonString(text)),
    Effect.orElseSucceed(() => null)
  )
}

function base64UrlJson(value: JsonValue) {
  return Buffer.from(encodeJsonStringSync(value)).toString('base64url')
}

function base64UrlBytes(value: Uint8Array) {
  return Buffer.from(value).toString('base64url')
}

function toJsonWebKey(value: StoredJwk | JsonWebKey): JsonWebKey {
  const jwk: JsonWebKey = {}

  for (const [key, item] of Object.entries(value)) {
    if (RuntimeType.isString(item) || RuntimeType.isBoolean(item) || Array.isArray(item))
      Object.assign(jwk, { [key]: item })
  }

  return jwk
}

function stringValue(value: JsonValue | undefined) {
  return RuntimeType.isString(value) && value.length > 0 ? value : undefined
}
