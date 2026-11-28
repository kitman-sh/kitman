import { encodeJsonStringSync } from '@kitman/core/json'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import type { AppConfigValue } from '../infra/config'
import { DeliveryOperationService } from '../services/delivery-operation.service'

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

function createTestApp(calls: string[]) {
  const context = Context.empty().pipe(
    Context.add(
      DeliveryOperationService,
      DeliveryOperationService.of({
        list: (_actor, taskId) =>
          Effect.sync(() => {
            calls.push(`list:${taskId}`)

            return {
              items: [
                {
                  deliveryAttemptId: 'attempt-1',
                  operation: 'publish_check',
                  available: true,
                  reasons: [],
                  changeRequestId: 'change-request-1',
                  expectedBodyDigest: 'a'.repeat(64),
                  draft: false,
                  changeRequestState: 'open'
                }
              ]
            }
          }),
        execute: (_actor, request) =>
          Effect.sync(() => {
            calls.push(`execute:${request.deliveryAttemptId}:${request.operation}`)

            return {
              deliveryAttemptId: request.deliveryAttemptId,
              operation: request.operation,
              externalEffectId: 'effect-1',
              disposition: 'applied',
              state: 'confirmed_applied',
              observedAt: '2026-08-14T12:00:00.000Z'
            }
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
        getSession: () => Promise.resolve({ user: { id: 'user-1' }, session: { activeOrganizationId: 'ws-1' } }),
        getAgentSession: () => Promise.resolve(null)
      }
    } as never
  })
}

describe('DeliveryOperation routes', () => {
  it.effect('lists Task operations and executes one normalized request', () =>
    Effect.gen(function* () {
      const calls: string[] = []
      const app = yield* createTestApp(calls)

      const listed = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/tasks/task-1/delivery-operations'))
      )

      const executed = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/delivery-operations', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({
              deliveryAttemptId: 'attempt-1',
              idempotencyKey: 'KIT-128:check:1',
              operation: 'publish_check',
              name: 'Kitman verification',
              status: 'completed',
              conclusion: 'success',
              title: 'Passed',
              summary: 'All commands passed.'
            })
          })
        )
      )

      expect(listed.status).toBe(200)
      expect(yield* Effect.promise(() => listed.json())).toMatchObject({
        items: [
          {
            operation: 'publish_check',
            available: true,
            changeRequestId: 'change-request-1',
            expectedBodyDigest: 'a'.repeat(64),
            draft: false,
            changeRequestState: 'open'
          }
        ]
      })
      expect(executed.status).toBe(200)
      expect(yield* Effect.promise(() => executed.json())).toMatchObject({
        externalEffectId: 'effect-1',
        disposition: 'applied'
      })
      expect(calls).toEqual(['list:task-1', 'execute:attempt-1:publish_check'])
    })
  )
})
