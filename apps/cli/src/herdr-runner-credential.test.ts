import { decodeJsonStringSync } from '@kitman/core/json'
import type { Runner } from '@kitman/core'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { agentCredentialForApi, readAuthStore } from './auth'
import { createHerdrRunnerClient, provisionHerdrRunnerCredential } from './herdr-runner-credential'
import { generateAgentKeyPair } from './mcp-auth'
import { cliTest, fakeFetch, join } from './test-support'

function payload(token: string) {
  return decodeJsonStringSync(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'))
}

describe('Herdr runner credential control plane', () => {
  it.live('provisions a new key with the human session only and stores it under the identity the server answers', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const apiUrl = 'https://api.kitman.test'
        const authPath = join(root, 'auth.json')
        const requests: Request[] = []

        // SAFETY: the credential code reads only the Runner's id.
        const runner = { id: 'runner-1' } as Runner

        const fetch = fakeFetch((url, init) => {
          requests.push(new Request(url, init))

          return Response.json({ id: 'runner-1', agentIdentityId: 'agent-2', credentialHostId: 'host-2' })
        })

        const credential = yield* provisionHerdrRunnerCredential({
          apiUrl,
          accessToken: 'human-session-token',
          runner,
          fetch,
          authPath
        })

        expect(requests).toHaveLength(1)
        expect(requests[0]?.url).toBe(`${apiUrl}/v1/runners/runner-1/credential`)
        expect(requests[0]?.method).toBe('POST')
        expect(requests[0]?.headers.get('authorization')).toBe('Bearer human-session-token')
        expect(yield* Effect.promise(() => requests[0]?.json() ?? Promise.resolve())).toEqual({
          publicKey: credential.publicKeyJwk
        })
        expect(agentCredentialForApi(yield* readAuthStore(authPath), apiUrl, 'herdr-runner:runner-1')).toEqual({
          ...credential,
          agentId: 'agent-2',
          hostId: 'host-2'
        })
      })
    )
  )

  it.live('uses an Runner Agent Auth bearer naming its Runner for runner operations, never the human session', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const keyPair = yield* generateAgentKeyPair
        const requests: Request[] = []

        const fetch = fakeFetch((url, init) => {
          requests.push(new Request(url, init))

          return Response.json({})
        })

        const runnerClient = yield* createHerdrRunnerClient({
          apiUrl: 'https://api.kitman.test',
          runnerId: 'runner-1',
          credential: {
            agentId: 'agent-1',
            hostId: 'host-1',
            privateKeyJwk: keyPair.privateKeyJwk,
            publicKeyJwk: keyPair.publicKeyJwk
          },
          fetch
        })

        yield* runnerClient.client.requestJson('runner-heartbeat', '/runners/runner-1/heartbeat', {
          method: 'POST',
          body: {}
        })

        const authorization = requests[0]?.headers.get('authorization')

        expect(authorization).toMatch(/^Bearer /)
        expect(requests[0]?.headers.get('x-kitman-runner-id')).toBe('runner-1')

        const token = authorization?.slice('Bearer '.length) ?? ''

        expect(payload(token)).toMatchObject({ sub: 'agent-1', iss: 'host-1', capabilities: ['kitman_api'] })
        expect(token).not.toBe('human-session-token')

        const rpcToken = yield* runnerClient.rpcBearer

        expect(payload(rpcToken)).toMatchObject({
          sub: 'agent-1',
          iss: 'host-1',
          aud: 'https://api.kitman.test'
        })
      })
    )
  )
})
