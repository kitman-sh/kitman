import type { KitmanFetch } from '@kitman-sh/sdk/effect'
import { agentSessionHeader } from '@kitman/core/persons-decision'
import * as Effect from 'effect/Effect'
import { AgentAuthClientError, createAgentAuthBearerToken, type AgentAuthClientCredential } from './agent-auth-client'
import { runMcpEffect } from './platform'

type CreateAgentAuthSignedFetchInput = {
  readonly apiUrl: string
  readonly credential: AgentAuthClientCredential
  readonly fetch?: KitmanFetch
  readonly capabilities?: readonly string[]
  /** Names the agent's session on each request. */
  readonly sessionId?: string
}

export function createAgentAuthSignedFetch(input: CreateAgentAuthSignedFetchInput): KitmanFetch {
  const fetchImpl = input.fetch ?? fetch
  const apiOrigin = new URL(input.apiUrl).origin

  return (requestInput, init) =>
    runMcpEffect(
      Effect.gen(function* () {
        const request = new Request(requestInput, init)

        if (new URL(request.url).origin !== apiOrigin)
          return yield* new AgentAuthClientError({
            status: 0,
            code: 'agent_auth_origin_mismatch',
            message: 'Agent Auth signed SDK fetch may only call the configured Kitman API origin.'
          })

        const token = yield* createAgentAuthBearerToken({
          credential: input.credential,
          audience: apiOrigin,
          capabilities: input.capabilities ?? ['kitman_api']
        })

        const headers = new Headers(request.headers)
        headers.set('authorization', `Bearer ${token}`)

        if (input.sessionId !== undefined) headers.set(agentSessionHeader, input.sessionId)

        return yield* Effect.promise(() => fetchImpl(new Request(request, { headers })))
      })
    )
}
