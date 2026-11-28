import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import type { AppConfigValue } from '../infra/config'
import { DataLifecycleService } from '../services/data-lifecycle.service'

const config: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  webAppUrl: 'http://localhost:3010',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

const authenticatedAuth = {
  handler: () => new Response('auth'),
  api: {
    getSession: () =>
      Promise.resolve({ user: { id: 'user-1' }, session: { activeOrganizationId: 'workspace-1' } } as const),
    getAgentSession: () => Promise.resolve(null)
  }
}

describe('data lifecycle HTTP contract', () => {
  it.effect('rejects an empty lifecycle list cursor at the route boundary', () =>
    Effect.gen(function* () {
      const context = Context.empty().pipe(
        Context.add(
          DataLifecycleService,
          // SAFETY: test double; only the members this test exercises are provided.
          DataLifecycleService.of({
            list: () => Effect.succeed({ items: [] })
          } as never)
        )
      )

      // SAFETY: test double; only the members this test exercises are provided.
      const app = yield* createApp({ context, config, auth: authenticatedAuth as never })

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/workspace-1/lifecycle-cases?cursor='))
      )

      expect(response.status).toBe(400)
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toMatchObject({
          error: { code: 'validation' }
        })
      )
    })
  )
})
