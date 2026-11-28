// Runs under `bun test`, not vitest: the API runs on Bun, where Elysia parses a JSON body before the handler and locks the
// stream a webhook route reads raw. Under Node the stream stays readable, so a vitest test cannot see the difference.
import { describe, expect, test } from 'bun:test'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { createApp } from '../app'
import type { AppConfigValue } from '../infra/config'
import { ChangeRequestProviderService } from '../services/change-request-provider.service'
import { RepoBindingService } from '../services/repo-binding.service'

const context = Context.empty().pipe(
  // SAFETY: test double; only the members this test exercises are provided.
  Context.add(RepoBindingService, {
    webhook: () =>
      Effect.succeed({ workspaceId: 'ws-1', provider: 'gitlab', host: 'gitlab.com', connectionId: 'c-1', secret: 's' })
  } as never),
  Context.add(
    ChangeRequestProviderService,
    ChangeRequestProviderService.of({
      receiveWebhook: input =>
        Effect.succeed({
          provider: input.provider,
          eventName: input.headers.eventName ?? 'unknown',
          changeRequestCount: 0,
          admittedLoopDispatchCount: 0
        })
    })
  )
)

const config: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

const app = await Effect.runPromise(
  createApp({
    context,
    config,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: { getSession: () => Promise.resolve(null), getAgentSession: () => Promise.resolve(null) }
    } as never
  })
)

const post = (path: string, headers: Record<string, string>) =>
  app.handle(
    new Request(`http://localhost/v1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: '{"object_kind":"push"}'
    })
  )

describe('provider webhook routes on Bun', () => {
  test.each([
    ['/repo-bindings/b-1/gitlab-events', { 'x-gitlab-event': 'Push Hook' }],
    ['/workspaces/ws-1/connections/gitlab/events', { 'x-gitlab-event': 'Push Hook' }]
  ])('%s reads a JSON delivery that Elysia would otherwise have parsed first', (path, headers) =>
    post(path, headers).then(response => expect(response.status).toBe(200))
  )
})
