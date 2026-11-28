import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { AgentBindings } from '../auth/agent-actor'
import { BetterAuthService } from '../auth/auth'
import { resolveActor } from './actor'

const runWithAuth = <AuthType>(auth: AuthType, headers: Headers) =>
  // SAFETY: test double; only the members this test exercises are provided.
  Effect.runPromise(
    resolveActor(headers).pipe(
      Effect.provideService(BetterAuthService, { auth } as never),
      Effect.provideService(
        AgentBindings,
        AgentBindings.of({
          holdsRunner: () => Effect.succeed(true),
          find: () => Effect.die('no autonomous agent here')
        })
      )
    )
  )

describe('resolveActor', () => {
  it.effect('prefers explicit agent bearer credentials over ambient human sessions', () =>
    Effect.gen(function* () {
      const actor = yield* Effect.promise(() =>
        runWithAuth(
          {
            api: {
              getAgentSession: () =>
                Promise.resolve({
                  user: { id: 'user-1' },
                  agent: {
                    id: 'agent-1',
                    name: 'OpenCode',
                    mode: 'delegated',
                    capabilityGrants: [{ capability: 'kitman_api', status: 'active' }]
                  }
                }),
              getSession: () =>
                Promise.resolve({
                  user: { id: 'human-1' },
                  session: { activeOrganizationId: 'workspace-1' }
                })
            }
          },
          new Headers({ authorization: 'Bearer agent-token' })
        )
      )

      expect(actor).toEqual({
        actorType: 'delegated_agent',
        actorId: 'agent-1',
        delegatedByUserId: 'user-1',
        toolName: 'OpenCode',
        credentialType: 'agent_auth'
      })
    })
  )

  it.effect('resolves human OAuth bearer tokens after agent credentials miss', () =>
    Effect.gen(function* () {
      let userInfoHeaders: Headers | undefined

      const actor = yield* Effect.promise(() =>
        runWithAuth(
          {
            api: {
              getAgentSession: () => Promise.resolve(null),
              oauth2UserInfo: ({ headers }: { headers: Headers }) => {
                userInfoHeaders = headers

                return Promise.resolve({ sub: 'human-1' })
              },
              getSession: () => Promise.resolve(null)
            }
          },
          new Headers({ authorization: 'Bearer oauth-token' })
        )
      )

      expect(actor).toEqual({
        actorType: 'human',
        actorId: 'human-1',
        userId: 'human-1',
        credentialType: 'human_oauth'
      })
      expect(userInfoHeaders?.get('authorization')).toBe('Bearer oauth-token')
    })
  )

  it.effect('resolves human sessions when no bearer credential is present', () =>
    Effect.gen(function* () {
      const actor = yield* Effect.promise(() =>
        runWithAuth(
          {
            api: {
              getAgentSession: () => Promise.resolve(null),
              getSession: () =>
                Promise.resolve({
                  user: { id: 'human-1' },
                  session: { activeOrganizationId: 'workspace-1' }
                })
            }
          },
          new Headers()
        )
      )

      expect(actor).toEqual({
        actorType: 'human',
        actorId: 'human-1',
        userId: 'human-1',
        workspaceId: 'workspace-1',
        activeWorkspaceId: 'workspace-1',
        credentialType: 'human_session'
      })
    })
  )
})
