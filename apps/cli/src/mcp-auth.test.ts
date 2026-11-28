import { KitmanAgentCapabilityNames } from '@kitman/core'
import type { JsonObject } from '@kitman/core/runtime-type'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { agentCredentialForApi, readAuthStore, storeAgentCredential } from './auth'
import { setupMcpAgentCredential } from './mcp-auth'
import { cliTest, fakeFetch, failureMessage, join, jsonBody } from './test-support'

const privateKeyJwk = { kty: 'OKP', crv: 'Ed25519', x: 'public-key', d: 'private-key' }

const publicKeyJwk = { kty: 'OKP', crv: 'Ed25519', x: 'public-key' }

const fixedKeyPair = Effect.succeed({ privateKeyJwk, publicKeyJwk })

const issued = (credentialId: string, hostId: string) =>
  Response.json({
    delegatedToolCredential: {
      credentialId,
      hostId,
      status: 'active',
      capabilityNames: [...KitmanAgentCapabilityNames]
    }
  })

describe('MCP Agent Auth setup helper', () => {
  it.live('creates a human-scoped delegated tool credential and stores private key material locally', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'kitman', 'auth.json')
        const requests: Array<{ url: string; authorization?: string; body?: JsonObject }> = []

        const fetch = fakeFetch((url, init) => {
          const authorization = new Headers(init?.headers).get('authorization')
          const body = jsonBody(init)
          requests.push({
            url,
            ...(authorization ? { authorization } : undefined),
            ...(body === undefined ? undefined : { body })
          })

          return issued('credential-1', 'host-1')
        })

        const credential = yield* setupMcpAgentCredential({
          apiUrl: 'https://api.kitman.test/',
          authPath,
          fetch,
          session: { accessToken: 'human-token' },
          toolName: 'OpenCode',
          generateKeyPair: fixedKeyPair
        })

        expect(requests).toEqual([
          {
            url: 'https://api.kitman.test/v1/delegated-tool-credentials',
            authorization: 'Bearer human-token',
            body: {
              toolName: 'OpenCode',
              publicKey: publicKeyJwk,
              capabilityNames: [...KitmanAgentCapabilityNames]
            }
          }
        ])
        expect(credential).toMatchObject({ agentId: 'credential-1', hostId: 'host-1', privateKeyJwk, publicKeyJwk })
        expect(
          agentCredentialForApi(yield* readAuthStore(authPath), 'https://api.kitman.test', 'OpenCode')
        ).toMatchObject({ agentId: 'credential-1', privateKeyJwk, publicKeyJwk })
      })
    )
  )

  it.live('reuses an existing local key when refreshing server-side grants', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'kitman', 'auth.json')
        const requestBodies: Array<JsonObject | undefined> = []
        let generated = false

        const fetch = fakeFetch((_url, init) => {
          requestBodies.push(jsonBody(init))

          return issued('agent-existing', 'host-existing')
        })

        yield* storeAgentCredential(
          'https://api.kitman.test',
          'OpenCode',
          {
            agentId: 'agent-existing',
            hostId: 'host-existing',
            privateKeyJwk,
            publicKeyJwk,
            workspaceId: 'legacy-ws',
            teamId: 'legacy-team'
          },
          authPath
        )

        yield* setupMcpAgentCredential({
          apiUrl: 'https://api.kitman.test',
          authPath,
          fetch,
          session: { accessToken: 'human-token' },
          toolName: 'OpenCode',
          generateKeyPair: Effect.sync(() => {
            generated = true

            return {
              privateKeyJwk: { ...privateKeyJwk, d: 'new-private-key' },
              publicKeyJwk: { ...publicKeyJwk, x: 'new-public-key' }
            }
          })
        })

        expect(generated).toBe(false)
        expect(requestBodies).toEqual([
          { toolName: 'OpenCode', publicKey: publicKeyJwk, capabilityNames: [...KitmanAgentCapabilityNames] }
        ])
        expect(
          agentCredentialForApi(yield* readAuthStore(authPath), 'https://api.kitman.test', 'OpenCode')
        ).toMatchObject({ agentId: 'agent-existing', privateKeyJwk, publicKeyJwk })
      })
    )
  )

  it.live('does not store credentials when bootstrap fails', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'kitman', 'auth.json')

        const failure = yield* failureMessage(
          setupMcpAgentCredential({
            apiUrl: 'https://api.kitman.test',
            authPath,
            fetch: fakeFetch(() => new Response(null, { status: 403 })),
            session: { accessToken: 'human-token' },
            toolName: 'OpenCode',
            generateKeyPair: fixedKeyPair
          })
        )

        expect(failure).toBe('MCP AgentCredential setup failed with 403')
        expect(
          agentCredentialForApi(yield* readAuthStore(authPath), 'https://api.kitman.test', 'OpenCode')
        ).toBeUndefined()
      })
    )
  )
})
