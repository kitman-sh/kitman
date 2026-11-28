import { McpPlatformLive } from './platform'
import { TestFailure } from '@kitman/core/test-failure'
import * as Effect from 'effect/Effect'
import * as TestClock from 'effect/testing/TestClock'
import { decodeJsonString } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { describe, expect, it } from '@effect/vitest'
import {
  createAgentAuthBearerToken,
  executeAgentCapability,
  AgentAuthClientError,
  type AgentAuthClientCredential
} from './agent-auth-client'

describe('MCP Agent Auth execution client', () => {
  it.effect('executes capabilities through Better Auth Agent Auth with a fresh Agent JWT', () =>
    Effect.gen(function* () {
      const keyPair = yield* generateTestKeyPair
      const requests: Array<{ url: string; authorization?: string; body?: JsonValue }> = []

      const fetchImpl = createFetch((input, init) =>
        Effect.gen(function* () {
          const request = new Request(input, init)
          const authorization = request.headers.get('authorization')
          const body = yield* Effect.promise(() => request.text())
          requests.push({
            url: request.url,
            ...(authorization ? { authorization } : undefined),
            ...(body ? { body: yield* decodeJsonString(body).pipe(Effect.orDie) } : undefined)
          })

          return Response.json({ data: { ok: true, taskId: 'task-1' } })
        })
      )

      const credential: AgentAuthClientCredential = {
        agentId: 'agent-1',
        hostId: 'host-1',
        privateKeyJwk: keyPair.privateKeyJwk,
        publicKeyJwk: keyPair.publicKeyJwk
      }

      const first = yield* executeAgentCapability({
        apiUrl: 'https://api.kitman.test',
        credential,
        capability: 'kitman_get_task',
        arguments: { taskId: 'task-1' },
        fetch: fetchImpl
      })

      yield* executeAgentCapability({
        apiUrl: 'https://api.kitman.test/',
        credential,
        capability: 'kitman_get_task',
        arguments: { taskId: 'task-2' },
        fetch: fetchImpl
      })

      expect(first).toEqual({ ok: true, taskId: 'task-1' })
      expect(requests.map(request => request.url)).toEqual([
        'https://api.kitman.test/v1/auth/capability/execute',
        'https://api.kitman.test/v1/auth/capability/execute'
      ])
      expect(requests[0]?.body).toEqual({ capability: 'kitman_get_task', arguments: { taskId: 'task-1' } })
      expect(requests[1]?.body).toEqual({ capability: 'kitman_get_task', arguments: { taskId: 'task-2' } })

      const firstJwt = bearerToken(requests[0]?.authorization)
      const secondJwt = bearerToken(requests[1]?.authorization)
      expect(firstJwt).not.toEqual(secondJwt)
      expect(yield* verifyJwt(firstJwt, keyPair.publicKey)).toMatchObject({
        sub: 'agent-1',
        iss: 'host-1',
        aud: 'https://api.kitman.test/v1/auth/capability/execute',
        capabilities: ['kitman_get_task']
      })
      const firstPayload = yield* verifyJwt(firstJwt, keyPair.publicKey)
      const secondPayload = yield* verifyJwt(secondJwt, keyPair.publicKey)
      expect(firstPayload.jti).toBeDefined()
      expect(firstPayload.jti).not.toEqual(secondPayload.jti)
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('maps Agent Auth error responses without leaking stack traces', () =>
    Effect.gen(function* () {
      const keyPair = yield* generateTestKeyPair

      expect(
        yield* Effect.flip(
          executeAgentCapability({
            apiUrl: 'https://api.kitman.test',
            credential: {
              agentId: 'agent-1',
              privateKeyJwk: keyPair.privateKeyJwk,
              publicKeyJwk: keyPair.publicKeyJwk
            },
            capability: 'kitman_get_task',
            arguments: { taskId: 'task-1' },
            fetch: createFetch(() =>
              Effect.sync(() =>
                Response.json(
                  { error: 'capability_not_granted', message: 'Not granted', stack: 'secret stack' },
                  { status: 403 }
                )
              )
            )
          })
        )
      ).toMatchObject({
        code: 'capability_not_granted',
        status: 403,
        message: 'Not granted'
      })
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('creates reusable Agent Auth bearer tokens for live sessions', () =>
    Effect.gen(function* () {
      const keyPair = yield* generateTestKeyPair

      const jwt = yield* createAgentAuthBearerToken({
        audience: 'https://api.kitman.test/v1/live',
        credential: {
          agentId: 'agent-1',
          hostId: 'host-1',
          privateKeyJwk: keyPair.privateKeyJwk,
          publicKeyJwk: keyPair.publicKeyJwk
        },
        capabilities: ['kitman_get_task', 'kitman_update_task_status']
      })

      expect(yield* verifyJwt(jwt, keyPair.publicKey)).toMatchObject({
        sub: 'agent-1',
        iss: 'host-1',
        aud: 'https://api.kitman.test/v1/live',
        capabilities: ['kitman_get_task', 'kitman_update_task_status']
      })
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('signs tokens Agent Auth still accepts when this machine runs up to 30 s ahead of the API', () =>
    Effect.gen(function* () {
      const keyPair = yield* generateTestKeyPair
      const apiNow = 1_793_524_939
      const clientAhead = 30

      yield* TestClock.setTime((apiNow + clientAhead) * 1000)

      const jwt = yield* createAgentAuthBearerToken({
        audience: 'https://api.kitman.test',
        credential: {
          agentId: 'agent-1',
          hostId: 'host-1',
          privateKeyJwk: keyPair.privateKeyJwk,
          publicKeyJwk: keyPair.publicKeyJwk
        },
        capabilities: ['kitman_api']
      })

      const { iat, exp } = yield* verifyJwt(jwt, keyPair.publicKey)

      // Agent Auth 0.6.2 verifies with jose `maxTokenAge: '60s'` and no clock tolerance.
      expect(iat).toBeTypeOf('number')
      expect(exp).toBeTypeOf('number')
      expect(Number(iat)).toBeLessThanOrEqual(apiNow)
      expect(apiNow - Number(iat)).toBeLessThanOrEqual(60)
      expect(Number(exp)).toBeGreaterThan(apiNow)
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('rejects asynchronous Agent Auth execution responses', () =>
    Effect.gen(function* () {
      const keyPair = yield* generateTestKeyPair

      expect(
        yield* Effect.flip(
          executeAgentCapability({
            apiUrl: 'https://api.kitman.test',
            credential: {
              agentId: 'agent-1',
              privateKeyJwk: keyPair.privateKeyJwk,
              publicKeyJwk: keyPair.publicKeyJwk
            },
            capability: 'kitman_get_task',
            arguments: { taskId: 'task-1' },
            fetch: createFetch(() =>
              Effect.sync(() =>
                Response.json({ status: 'pending', status_url: 'https://api.kitman.test/jobs/1' }, { status: 202 })
              )
            )
          })
        )
      ).toMatchObject({
        code: 'agent_auth_async_not_supported',
        status: 202
      })
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.live('times out stalled Agent Auth requests with an MCP-safe error', () =>
    Effect.gen(function* () {
      const keyPair = yield* generateTestKeyPair

      expect(
        yield* Effect.flip(
          executeAgentCapability({
            apiUrl: 'https://api.kitman.test',
            credential: {
              agentId: 'agent-1',
              privateKeyJwk: keyPair.privateKeyJwk,
              publicKeyJwk: keyPair.publicKeyJwk
            },
            capability: 'kitman_get_task',
            arguments: { taskId: 'task-1' },
            requestTimeoutMs: 1,
            fetch: createFetch((_input, init) =>
              Effect.gen(function* () {
                const signal = init?.signal

                if (!(signal instanceof AbortSignal))
                  return yield* new TestFailure({ message: 'Missing timeout signal' })

                return yield* Effect.never
              })
            )
          })
        )
      ).toMatchObject({
        code: 'agent_auth_request_timeout',
        status: 0,
        message: 'Agent Auth capability execution timed out.'
      })
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('fails closed for malformed AgentCredential key material', () =>
    Effect.gen(function* () {
      expect(
        yield* Effect.flip(
          executeAgentCapability({
            apiUrl: 'https://api.kitman.test',
            credential: {
              agentId: 'agent-1',
              privateKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'public-key' },
              publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'public-key' }
            },
            capability: 'kitman_get_task',
            arguments: { taskId: 'task-1' },
            fetch: createFetch(() => Effect.sync(() => Response.json({ ok: true })))
          })
        )
      ).toBeInstanceOf(AgentAuthClientError)
    }).pipe(Effect.provide(McpPlatformLive))
  )
})

const generateTestKeyPair = Effect.gen(function* () {
  const keyPair = yield* Effect.promise(() => crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']))

  if (!('privateKey' in keyPair)) return yield* new TestFailure({ message: 'Expected key pair' })

  return {
    privateKey: keyPair.privateKey,
    publicKey: keyPair.publicKey,
    privateKeyJwk: yield* Effect.promise(() => crypto.subtle.exportKey('jwk', keyPair.privateKey)),
    publicKeyJwk: yield* Effect.promise(() => crypto.subtle.exportKey('jwk', keyPair.publicKey))
  }
})

function bearerToken(header: string | undefined) {
  if (!header?.startsWith('Bearer ')) throw new Error('Missing bearer token')

  return header.slice('Bearer '.length)
}

const verifyJwt = Effect.fnUntraced(function* (jwt: string, key: CryptoKey) {
  const [encodedHeader, encodedPayload, encodedSignature] = jwt.split('.')

  if (!encodedHeader || !encodedPayload || !encodedSignature) return yield* new TestFailure({ message: 'Invalid JWT' })
  const header = yield* decodeJsonString(Buffer.from(encodedHeader, 'base64url').toString('utf8'))

  if (!RuntimeType.isJsonObject(header) || header.alg !== 'EdDSA' || header.typ !== 'agent+jwt')
    return yield* new TestFailure({ message: 'Unexpected JWT header' })

  const data = new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`)
  const signature = Buffer.from(encodedSignature, 'base64url')

  if (!(yield* Effect.promise(() => crypto.subtle.verify('Ed25519', key, signature, data))))
    return yield* new TestFailure({ message: 'JWT signature does not verify' })

  const payload = yield* decodeJsonString(Buffer.from(encodedPayload, 'base64url').toString('utf8'))

  return RuntimeType.isJsonObject(payload) ? payload : {}
})

const createFetch = (
  handler: (
    input: Parameters<typeof fetch>[0],
    init: Parameters<typeof fetch>[1]
  ) => Effect.Effect<Response, TestFailure>
): typeof fetch =>
  Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Effect.runPromise(handler(input, init)),
    {
      preconnect: () => {}
    }
  )
