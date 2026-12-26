import * as Effect from 'effect/Effect'
import { describe, expect, it, test } from '@effect/vitest'
import * as Fiber from 'effect/Fiber'
import * as TestClock from 'effect/testing/TestClock'
import {
  buildAuthorizeUrl,
  createPkcePair,
  parseCallbackUrl,
  refreshToken,
  retryAfterMs,
  startLoopbackServer
} from './oauth'
import { fakeFetch } from './test-support'

describe('CLI OAuth flow', () => {
  test('builds a PKCE authorize URL for the first-party cli client', () => {
    const pkce = createPkcePair('fixed-verifier')

    const url = new URL(
      buildAuthorizeUrl({
        apiUrl: 'https://api.kitman.test',
        clientId: 'kitman-cli',
        redirectUri: 'http://127.0.0.1:49152/auth/callback',
        state: 'state-1',
        codeChallenge: pkce.codeChallenge
      })
    )

    expect(url.toString()).toContain('https://api.kitman.test')
    expect(url.searchParams.get('client_id')).toBe('kitman-cli')
    expect(url.searchParams.get('response_type')).toBe('code')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('scope')).toBe('openid profile email offline_access kitman:cli')
  })

  test('reads the wait a limited response asks for, in seconds or as a date', () => {
    const now = Date.parse('2026-12-13T19:31:00Z')
    const waitFor = (headers: Record<string, string>) => retryAfterMs(new Headers(headers), now)

    expect(waitFor({ 'retry-after': '2' })).toBe(2000)
    expect(waitFor({ 'x-retry-after': '5' })).toBe(5000)
    expect(waitFor({ 'retry-after': 'Sun, 13 Dec 2026 19:31:03 GMT' })).toBe(3000)
    expect(waitFor({ 'retry-after': 'soon' })).toBeUndefined()
    expect(waitFor({})).toBeUndefined()
  })

  it.effect('rejects callback URLs with mismatched state', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        parseCallbackUrl('http://127.0.0.1:49152/auth/callback?code=abc&state=wrong', 'expected')
      )

      expect(error.message).toBe('OAuth state mismatch')
    })
  )

  it.live("waits on for Kitman's answer when another request reaches its callback", () =>
    Effect.gen(function* () {
      const server = yield* startLoopbackServer({ state: 'expected' })

      const answered = (query: string) =>
        // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- a request to the test's own loopback server
        Effect.promise(() => fetch(`${server.redirectUri}${query}`)).pipe(Effect.map(response => response.status))

      expect(yield* answered('?code=other&state=wrong')).toBe(400)
      expect(yield* answered('?error=access_denied')).toBe(400)
      expect(yield* answered('?code=abc&state=expected')).toBe(200)
      expect(yield* server.waitForCode).toBe('abc')
    }).pipe(Effect.scoped)
  )

  it.effect('gives up on a token request Kitman never answers, aborting it', () =>
    Effect.gen(function* () {
      const signals: (AbortSignal | null | undefined)[] = []

      const fetch = fakeFetch((_url, init) => {
        signals.push(init?.signal)

        return Promise.withResolvers<Response>().promise
      })

      const refreshing = yield* Effect.forkChild(
        refreshToken({ apiUrl: 'https://api.kitman.test', clientId: 'kitman-cli', refreshToken: 'refresh', fetch })
      )

      yield* TestClock.adjust('30 seconds')
      const error = yield* Effect.flip(Fiber.join(refreshing))

      expect(error.message).toBe('Kitman did not answer /v1/auth/oauth2/token in 30 seconds')
      expect(signals[0]?.aborted).toBe(true)
    })
  )
})
