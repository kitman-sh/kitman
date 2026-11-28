import { encodeJsonStringSync } from '@kitman/core/json'
import type { ContextRelevanceFeedbackCreateResult } from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import type { AppConfigValue } from '../infra/config'
import { ContextFeedbackService } from '../services/context-feedback.service'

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

const feedbackResult: ContextRelevanceFeedbackCreateResult = {
  feedback: {
    id: 'context-feedback-1',
    workspaceId: 'ws_1',
    teamId: 'team-1',
    taskId: 'task-1',
    contextPackId: 'context-pack-1',
    kind: 'missing_context',
    content: 'Missing migration convention.',
    createdByActorType: 'human',
    createdByActorId: 'user_1',
    createdAt: '2026-01-01T00:00:00.000Z'
  }
}

function createTestApp<R>(context: Context.Context<R>) {
  return createApp({
    context,
    config: testConfig,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: () => Promise.resolve({ user: { id: 'user_1' }, session: { activeOrganizationId: 'ws_1' } }),
        getAgentSession: () => Promise.resolve(null)
      }
    } as never
  })
}

describe('Context feedback routes', () => {
  it.effect('records Context relevance feedback through the shared service contract', () =>
    Effect.gen(function* () {
      const calls: unknown[] = []

      const context = Context.empty().pipe(
        Context.add(
          ContextFeedbackService,
          ContextFeedbackService.of({
            record: (_actor, input) =>
              Effect.sync(() => {
                calls.push(input)

                return feedbackResult
              })
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/context-feedback', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({
              contextPackId: 'context-pack-1',
              kind: 'missing_context',
              content: 'Missing migration convention.'
            })
          })
        )
      )

      expect(response.status).toBe(200)
      expect(calls).toEqual([
        { contextPackId: 'context-pack-1', kind: 'missing_context', content: 'Missing migration convention.' }
      ])
      yield* Effect.promise(() => expect(response.json()).resolves.toEqual(feedbackResult))
    })
  )
})
