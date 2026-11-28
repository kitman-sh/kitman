import { parseDate, toDate } from '@kitman/core/time'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, vi, it } from '@effect/vitest'
import { BetterAuthService } from '../auth/auth'
import type { ActorContext } from '../auth/actor-context'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { issueLiveToken } from './live-token'

const actor: ActorContext = {
  actorType: 'human',
  actorId: 'user-1',
  userId: 'user-1',
  credentialType: 'human_session'
}

const authSession = {
  id: 'auth-session-1',
  userId: 'user-1',
  updatedAt: toDate('2026-05-30T12:00:00.000Z'),
  expiresAt: toDate('2026-05-30T13:00:00.000Z')
}

type SignedLiveTokenPayload = { readonly [claim: string]: JsonValue }

describe('POST /live-token', () => {
  it.live('binds the web token to the current Better Auth session and permitted Workspace scope', () =>
    Effect.gen(function* () {
      vi.setSystemTime(toDate('2026-05-30T12:05:00.000Z'))

      yield* Effect.gen(function* () {
        let signedPayload: SignedLiveTokenPayload | undefined
        let sessionRequest: unknown

        const auth = {
          api: {
            getSession: <InputType>(input: InputType) => {
              sessionRequest = input

              return Promise.resolve({ session: authSession, user: { id: 'user-1' } })
            },
            signJWT: ({ body }: { readonly body: { readonly payload: SignedLiveTokenPayload } }) => {
              signedPayload = body.payload

              return Promise.resolve({ token: 'signed-token' })
            }
          }
        }

        const context = Context.empty().pipe(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.add(BetterAuthService, BetterAuthService.of({ auth: auth as never })),
          Context.add(
            WorkspaceAccessService,
            WorkspaceAccessService.of({
              requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member' })
            })
          )
        )

        const run = Effect.runPromiseWith(context)

        const result = yield* Effect.promise(() =>
          issueLiveToken({
            actor,
            request: new Request('http://localhost/v1/live-token', {
              headers: { cookie: 'better-auth-session=opaque' }
            }),
            body: { workspaceId: 'ws-1', clientInstanceId: 'web-client-1' },
            run
          })
        )

        expect(sessionRequest).toEqual({
          headers: expect.any(Headers),
          query: { disableCookieCache: true, disableRefresh: true }
        })
        expect(signedPayload).toMatchObject({
          sub: 'user-1',
          kitmanLiveTokenVersion: 1,
          authSessionId: 'auth-session-1',
          sessionGeneration: '2026-05-30T12:00:00.000Z',
          workspaceId: 'ws-1',
          clientKind: 'web',
          clientInstanceId: 'web-client-1',
          permittedScope: { kind: 'workspace', workspaceId: 'ws-1' },
          revocationState: 'active',
          exp: Math.floor((parseDate('2026-05-30T12:20:00.000Z')?.getTime() ?? Number.NaN) / 1000)
        })
        expect(result).toEqual({
          token: 'kitman_live_signed-token',
          workspaceId: 'ws-1',
          clientKind: 'web',
          clientInstanceId: 'web-client-1',
          expiresAt: '2026-05-30T12:20:00.000Z'
        })
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            vi.useRealTimers()
          })
        )
      )
    })
  )

  it.effect('does not mint a token from a missing or mismatched Better Auth session', () =>
    Effect.gen(function* () {
      const auth = {
        api: {
          getSession: () =>
            Promise.resolve({ session: { ...authSession, userId: 'other-user' }, user: { id: 'user-1' } }),
          signJWT: () => Promise.resolve({ token: 'must-not-be-called' })
        }
      }

      const context = Context.empty().pipe(
        // SAFETY: test double; only the members this test exercises are provided.
        Context.add(BetterAuthService, BetterAuthService.of({ auth: auth as never })),
        Context.add(
          WorkspaceAccessService,
          WorkspaceAccessService.of({
            requireWorkspaceMember: () => Effect.succeed({})
          })
        )
      )

      const run = Effect.runPromiseWith(context)

      yield* Effect.promise(() =>
        expect(
          issueLiveToken({
            actor,
            request: new Request('http://localhost/v1/live-token'),
            body: { workspaceId: 'ws-1' },
            run
          })
        ).rejects.toMatchObject({ code: 'forbidden' })
      )
    })
  )
})
