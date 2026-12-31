import { describe, expect, it } from '@effect/vitest'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { createApp } from '../app'
import { HttpError } from '../http-error'
import type { AppConfigValue } from '../infra/config'
import { KitmanFeedbackService } from '../services/kitman-feedback.service'

const testConfig: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'https://api.kitman.test',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

const anonymous = {
  handler: () => new Response('auth'),
  api: { getSession: () => Promise.resolve(null), getAgentSession: () => Promise.resolve(null) }
}

const notUsed = () => Effect.die('not used')

const testApp = (overrides: Partial<KitmanFeedbackService['Service']>) =>
  createApp({
    context: Context.make(
      KitmanFeedbackService,
      KitmanFeedbackService.of({
        preview: notUsed,
        send: notUsed,
        sendBug: notUsed,
        draftIdea: notUsed,
        drafts: notUsed,
        editDraft: notUsed,
        discardDraft: notUsed,
        prepareBug: notUsed,
        confirmQuestion: notUsed,
        confirmedFiler: { configured: false, hosting: 'cloud', kitmanVersion: undefined, file: notUsed },
        list: notUsed,
        get: notUsed,
        resolve: notUsed,
        taskFeedback: notUsed,
        block: notUsed,
        intake: notUsed,
        intakeStatus: notUsed,
        ...overrides
      })
    ),
    config: testConfig,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: anonymous as never
  })

describe('Kitman Feedback intake routes', () => {
  it.effect('takes an intake without signing in, passing its body and the source address the proxy added', () =>
    Effect.gen(function* () {
      const seen: unknown[] = []

      const app = yield* testApp({
        intake: (body, source) =>
          Effect.sync(() => (seen.push({ body, source }), { receiptId: 'r1', statusToken: 't1' }))
      })

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/feedback/intake', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.1, 203.0.113.5' },
            body: encodeJsonStringSync({ senderKey: 'k' })
          })
        )
      )

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toEqual({ receiptId: 'r1', statusToken: 't1' })
      expect(seen).toEqual([{ body: { senderKey: 'k' }, source: '203.0.113.5' }])
    })
  )

  it.effect('answers a refused intake with its status and message', () =>
    Effect.gen(function* () {
      const app = yield* testApp({
        intake: () => Effect.fail(new HttpError(422, 'invalid_feedback_intake', 'Field extra is not part of it'))
      })

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/feedback/intake', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}'
          })
        )
      )

      expect(response.status).toBe(422)
      expect(yield* Effect.promise(() => response.text())).toContain('Field extra is not part of it')
    })
  )

  it.effect("reads a receipt's status with its bearer token and the after it waits past", () =>
    Effect.gen(function* () {
      const asked: unknown[] = []

      const app = yield* testApp({
        intakeStatus: (receiptId, token, after) =>
          Effect.sync(() => (asked.push({ receiptId, token, after }), { status: 'received', statusVersion: 'v2' }))
      })

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/feedback/intake/r1?after=v1', { headers: { authorization: 'Bearer t1' } })
        )
      )

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toEqual({ status: 'received', statusVersion: 'v2' })
      expect(asked).toEqual([{ receiptId: 'r1', token: 't1', after: 'v1' }])
    })
  )
})
