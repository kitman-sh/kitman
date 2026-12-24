// Must run on Bun, as the API does: there Elysia parses a JSON body before the handler and locks the stream a webhook
// route reads raw. Under Node the stream stays readable, so a test there cannot see the difference.
import { encodeJsonStringSync } from '@kitman/core/json'
import type { ChangeRequestProviderWebhookReceipt } from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import type { AppConfigValue } from '../infra/config'
import {
  ChangeRequestProviderService,
  type ChangeRequestProviderWebhookInput
} from '../services/change-request-provider.service'
import { RepoBindingService } from '../services/repo-binding.service'
import { NotFoundError } from '../http-error'

const testConfig: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

function createTestApp(
  calls: ChangeRequestProviderWebhookInput[],
  binding?: Effect.Success<ReturnType<typeof RepoBindingService.Service.webhook>>
) {
  const context = Context.empty().pipe(
    // SAFETY: test double; only the members this test exercises are provided.
    Context.add(RepoBindingService, {
      webhook: () =>
        binding === undefined
          ? Effect.fail(new NotFoundError('RepoBinding webhook not found'))
          : Effect.succeed(binding)
    } as never),
    Context.add(
      ChangeRequestProviderService,
      ChangeRequestProviderService.of({
        receiveWebhook: input =>
          Effect.sync(() => {
            calls.push(input)

            return {
              provider: input.provider,
              eventName: input.headers.eventName ?? 'unknown',
              ...(input.headers.deliveryId === undefined ? undefined : { deliveryId: input.headers.deliveryId }),
              normalizedEvent: 'change_request_opened',
              changeRequestCount: 1,
              admittedLoopDispatchCount: 1
            } satisfies ChangeRequestProviderWebhookReceipt
          })
      })
    )
  )

  return createApp({
    context,
    config: testConfig,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: () => Promise.resolve(null),
        getAgentSession: () => Promise.resolve(null)
      }
    } as never
  })
}

describe('provider webhook routes', () => {
  const MaxProviderWebhookBodyBytes = 1024 * 1024

  it.effect('receives GitLab webhook payloads before Better Auth and returns only safe receipt metadata', () =>
    Effect.gen(function* () {
      const calls: ChangeRequestProviderWebhookInput[] = []
      const app = yield* createTestApp(calls)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws-1/connections/gitlab/events?host=gitlab.com', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'X-Gitlab-Event': 'Merge Request Hook',
              'X-Gitlab-Webhook-UUID': 'delivery-1',
              'X-Gitlab-Token': 'gitlab-webhook-secret'
            },
            body: encodeJsonStringSync({ object_kind: 'merge_request', object_attributes: { iid: 7 } })
          })
        )
      )

      expect(response.status).toBe(200)
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({
        workspaceId: 'ws-1',
        provider: 'gitlab',
        host: 'gitlab.com',
        headers: { eventName: 'Merge Request Hook', deliveryId: 'delivery-1' }
      })
      expect(calls[0]?.payload).toMatchObject({ object_kind: 'merge_request' })
      const body = yield* Effect.promise(() => response.json())
      expect(body).toEqual({
        provider: 'gitlab',
        eventName: 'Merge Request Hook',
        deliveryId: 'delivery-1',
        normalizedEvent: 'change_request_opened',
        changeRequestCount: 1,
        admittedLoopDispatchCount: 1
      })
      expect(encodeJsonStringSync(body)).not.toContain('gitlab-webhook-secret')
      expect(encodeJsonStringSync(body)).not.toContain('object_attributes')
    })
  )

  it.effect('rejects malformed provider webhook JSON before dispatching to the service', () =>
    Effect.gen(function* () {
      const calls: ChangeRequestProviderWebhookInput[] = []
      const app = yield* createTestApp(calls)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws-1/connections/github/events', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'X-GitHub-Event': 'pull_request' },
            body: '{not-json'
          })
        )
      )

      expect(response.status).toBe(400)
      expect(calls).toEqual([])
    })
  )

  it.effect('rejects malformed Content-Length before dispatching to the service', () =>
    Effect.gen(function* () {
      const calls: ChangeRequestProviderWebhookInput[] = []
      const app = yield* createTestApp(calls)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws-1/connections/github/events', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': 'not-a-number',
              'X-GitHub-Event': 'pull_request'
            },
            body: encodeJsonStringSync({ action: 'opened' })
          })
        )
      )

      expect(response.status).toBe(400)
      expect(calls).toEqual([])
    })
  )

  it.effect('rejects oversized streaming payloads before materializing the full body', () =>
    Effect.gen(function* () {
      const calls: ChangeRequestProviderWebhookInput[] = []
      const app = yield* createTestApp(calls)

      const body = new ReadableStream<Uint8Array>({
        start: controller => {
          controller.enqueue(new Uint8Array(MaxProviderWebhookBodyBytes + 1))
        },
        pull: () => {
          throw new Error('provider webhook body reader continued after size limit')
        }
      })

      const init: RequestInit & { duplex: 'half' } = {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-GitHub-Event': 'pull_request' },
        body,
        duplex: 'half'
      }

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/ws-1/connections/github/events', init))
      )

      expect(response.status).toBe(400)
      expect(calls).toEqual([])
    })
  )

  const gitlabBinding = {
    workspaceId: 'ws-1',
    provider: 'gitlab' as const,
    host: 'gitlab.com',
    connectionId: 'c-1',
    secret: 's'
  }

  it.effect.each(['/repo-bindings/b-1/gitlab-events', '/workspaces/ws-1/connections/gitlab/events'])(
    '%s reads a JSON delivery that Elysia would otherwise have parsed first',
    path =>
      Effect.gen(function* () {
        const app = yield* createTestApp([], gitlabBinding)

        const response = yield* Effect.promise(() =>
          app.handle(
            new Request(`http://localhost/v1${path}`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-gitlab-event': 'Push Hook' },
              body: '{"object_kind":"push"}'
            })
          )
        )

        expect(response.status).toBe(200)
      })
  )

  const forgejoBinding = {
    workspaceId: 'ws-1',
    provider: 'forgejo' as const,
    host: 'codeberg.org',
    connectionId: 'connection-1',
    secret: 'binding-secret'
  }

  it.effect(
    "hands a delivery on a Forgejo binding's webhook to the service with its secret and the forge's own headers",
    () =>
      Effect.gen(function* () {
        const calls: ChangeRequestProviderWebhookInput[] = []
        const app = yield* createTestApp(calls, forgejoBinding)

        const response = yield* Effect.promise(() =>
          app.handle(
            new Request('http://localhost/v1/repo-bindings/repo-1/forge-events', {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'X-Forgejo-Event': 'pull_request',
                'X-Forgejo-Delivery': 'delivery-9',
                'X-Forgejo-Signature': 'abc123'
              },
              body: encodeJsonStringSync({ action: 'closed', number: 92 })
            })
          )
        )

        expect(response.status).toBe(200)
        expect(calls[0]).toMatchObject({
          workspaceId: 'ws-1',
          connectionId: 'connection-1',
          bindingWebhookSecret: 'binding-secret',
          provider: 'forgejo',
          host: 'codeberg.org',
          headers: {
            eventName: 'pull_request',
            deliveryId: 'delivery-9',
            native: { 'x-forgejo-event': 'pull_request', 'x-forgejo-signature': 'abc123' }
          }
        })
      })
  )

  it.effect("keeps a Forgejo binding's deliveries off the GitLab route", () =>
    Effect.gen(function* () {
      const calls: ChangeRequestProviderWebhookInput[] = []
      const app = yield* createTestApp(calls, forgejoBinding)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/repo-bindings/repo-1/gitlab-events', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'X-Gitlab-Event': 'Merge Request Hook' },
            body: encodeJsonStringSync({ object_kind: 'merge_request' })
          })
        )
      )

      expect(response.status).toBe(404)
      expect(calls).toEqual([])
    })
  )
})
