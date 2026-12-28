import { describe, expect, it } from '@effect/vitest'
import { decodeJsonString } from '@kitman/core/json'
import { agentSessionHeader } from '@kitman/core/persons-decision'
import * as RuntimeType from '@kitman/core/runtime-type'
import { TestFailure } from '@kitman/core/test-failure'
import * as Effect from 'effect/Effect'
import type { AgentAuthClientCredential } from './agent-auth-client'
import { createAgentAuthSignedFetch } from './sdk-auth-fetch'

describe('Agent Auth signed SDK fetch', () => {
  it.effect('signs Kitman API requests with a broad API capability claim, naming the session', () =>
    Effect.gen(function* () {
      const credential = yield* testCredential
      const requests: Request[] = []

      const fetchImpl = Object.assign(
        (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          requests.push(new Request(input, init))

          return Promise.resolve(Response.json({ ok: true }))
        },
        { preconnect: () => undefined }
      )

      const signedFetch = createAgentAuthSignedFetch({
        apiUrl: 'https://api.kitman.test',
        credential,
        sessionId: 'session-1',
        fetch: fetchImpl
      })

      yield* Effect.promise(() => signedFetch('https://api.kitman.test/v1/me'))

      const authorization = requests[0]?.headers.get('authorization')
      expect(authorization).toMatch(/^Bearer /)
      expect(requests[0]?.headers.get(agentSessionHeader)).toBe('session-1')
      const payload = yield* decodeJwtPayload(authorization?.replace(/^Bearer /, '') ?? '')
      expect(payload.aud).toBe('https://api.kitman.test')
      expect(payload.capabilities).toEqual(['kitman_api'])
    })
  )

  it.effect('refuses to sign non-Kitman API origins', () =>
    Effect.gen(function* () {
      const signedFetch = createAgentAuthSignedFetch({
        apiUrl: 'https://api.kitman.test',
        credential: yield* testCredential,
        fetch: Object.assign(() => Promise.resolve(Response.json({})), { preconnect: () => undefined })
      })

      const error = yield* Effect.flip(
        Effect.tryPromise({
          try: () => signedFetch('https://evil.test/v1/me'),
          catch: cause => new TestFailure({ message: cause instanceof Error ? cause.message : 'unknown' })
        })
      )

      expect(error.message).toContain('configured Kitman API origin')
    })
  )
})

const testCredential = Effect.gen(function* () {
  const keyPair = yield* Effect.promise(() => crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']))

  if (!('privateKey' in keyPair)) return yield* new TestFailure({ message: 'Expected key pair' })

  return {
    agentId: 'agent-1',
    hostId: 'host-1',
    privateKeyJwk: yield* Effect.promise(() => crypto.subtle.exportKey('jwk', keyPair.privateKey)),
    publicKeyJwk: yield* Effect.promise(() => crypto.subtle.exportKey('jwk', keyPair.publicKey))
  } satisfies AgentAuthClientCredential
})

const decodeJwtPayload = Effect.fnUntraced(function* (jwt: string) {
  const payload = jwt.split('.')[1]

  if (payload === undefined) return yield* new TestFailure({ message: 'Invalid JWT' })

  const decoded = yield* decodeJsonString(Buffer.from(payload, 'base64url').toString('utf8'))

  if (!RuntimeType.isJsonObject(decoded))
    return yield* new TestFailure({ message: 'JWT payload must be a JSON object' })

  return decoded
})
