import { describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { mintStepCredential } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { experimentStepPrefix } from '@kitman/db/runs-below'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import { AgentBindings } from '../auth/agent-actor'
import { BetterAuthService } from '../auth/auth'
import { HttpError } from '../http-error'
import { StepCredentialHeader } from '../routes/step-attempts'
import { actorPlugin } from './actor'

const makeApp = (deferredName: string) => {
  const fakeDb = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Effect.succeed(deferredName.startsWith(experimentStepPrefix) ? [{ id: 'side-1' }] : [])
        })
      })
    })
  }

  const run = <A, E>(effect: Effect.Effect<A, E, BetterAuthService | AgentBindings | KitmanDb>) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provideService(
          BetterAuthService,
          // SAFETY: test double providing only the auth API methods exercised by actorPlugin.
          {
            auth: {
              api: {
                getAgentSession: () =>
                  Promise.resolve({
                    user: { id: 'user-1' },
                    agent: {
                      id: 'agent-1',
                      name: 'Builder',
                      mode: 'delegated',
                      capabilityGrants: [{ capability: 'kitman_api', status: 'active' }]
                    }
                  }),
                getSession: () => Promise.resolve(null)
              }
            }
          } as never
        ),
        Effect.provideService(
          AgentBindings,
          AgentBindings.of({
            holdsRunner: () => Effect.succeed(true),
            find: () => Effect.die('unused')
          })
        ),
        // SAFETY: test double providing only the single select query executed by refuseSideAttemptWrite.
        Effect.provideService(KitmanDb, fakeDb as never)
      )
    )

  return new Elysia()
    .use(
      // SAFETY: test runner provides all services required by actorPlugin (BetterAuthService, AgentBindings, KitmanDb).
      actorPlugin(run as never, {
        cliOauthClientId: 'cli',
        betterAuthUrl: 'http://localhost:3000',
        webAppUrl: 'http://localhost:3001',
        corsOrigins: []
      })
    )
    .onError(({ error, set }) => {
      if (error instanceof HttpError) {
        set.status = error.status

        return { error: error.message }
      }

      set.status = 500

      return { error: error instanceof Error ? error.message : 'unexpected error' }
    })
    .get('/v1/workspaces/w/change-requests', () => ({ ok: true }))
    .post('/v1/workspaces/w/change-requests', () => ({ created: true }))
}

describe('actorPlugin — Experiment side attempt read-only grant (KIT-837)', () => {
  const credential = mintStepCredential('secret', {
    stepAttemptId: 'side-1',
    leaseId: 'lease-1',
    fencingToken: '1'
  })

  it.effect('refuses authenticated POST (e.g. ChangeRequest creation) with a side attempt credential', () =>
    Effect.gen(function* () {
      const app = makeApp(`${experimentStepPrefix}exp-1/side-1`)

      const postResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/w/change-requests', {
            method: 'POST',
            headers: {
              authorization: 'Bearer agent-token',
              [StepCredentialHeader]: credential,
              'content-type': 'application/json'
            },
            body: encodeJsonStringSync({ title: 'nope' })
          })
        )
      )

      expect(postResponse.status).toBe(403)
      const body = yield* Effect.promise(() => postResponse.json())
      expect(body).toEqual({
        error: 'An Experiment side attempt has a read-only Kitman grant and cannot write or open ChangeRequests'
      })

      // Read-only GET still passes.
      const getResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/w/change-requests', {
            method: 'GET',
            headers: {
              authorization: 'Bearer agent-token',
              [StepCredentialHeader]: credential
            }
          })
        )
      )

      expect(getResponse.status).toBe(200)
    })
  )

  it.effect('allows authenticated POST when the step credential is not an Experiment side attempt', () =>
    Effect.gen(function* () {
      const app = makeApp('agent_work/live-1')

      const postResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/w/change-requests', {
            method: 'POST',
            headers: {
              authorization: 'Bearer agent-token',
              [StepCredentialHeader]: credential,
              'content-type': 'application/json'
            },
            body: encodeJsonStringSync({ title: 'ok' })
          })
        )
      )

      expect(postResponse.status).toBe(200)
    })
  )
})
