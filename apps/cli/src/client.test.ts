import { toDate, toIso } from '@kitman/core/time'
import { describe, expect, it, test } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import type * as FileSystem from 'effect/FileSystem'
import type * as Path from 'effect/Path'
import * as TestClock from 'effect/testing/TestClock'
import { readAuthStore, writeAuthStore, type StoredSession } from './auth'
import { withAuthLock } from './auth-lock'
import { createSdkClient, refreshSession, shouldRefresh } from './client'
import { cliTest, fakeFetch, join } from './test-support'

type RecordedRequest = { readonly url: string; readonly authorization: string | null; readonly body?: string }

const record = (requests: RecordedRequest[], url: string, init: RequestInit | undefined) =>
  requests.push({
    url,
    authorization: new Headers(init?.headers).get('authorization'),
    ...(init?.body instanceof URLSearchParams ? { body: init.body.toString() } : undefined)
  })

// Lets the SDK's Promise callbacks run.
const settle = TestClock.withLive(Effect.sleep('20 millis'))

const me = { actorType: 'human', actorId: 'user-1', userId: 'user-1' }

const apiUrl = 'https://api.kitman.test'

const storedAs = (session: StoredSession, authPath: string) =>
  writeAuthStore({ sessions: { [apiUrl]: session } }, authPath)

describe('authenticated cli client', () => {
  test('refreshes tokens near expiry', () => {
    expect(shouldRefresh(toDate('2026-05-14T12:00:00Z'), '2026-05-14T12:04:00.000Z')).toBe(true)
    expect(shouldRefresh(toDate('2026-05-14T12:00:00Z'), '2026-05-14T12:20:00.000Z')).toBe(false)
  })

  it.live('refreshes near-expiry sessions before SDK requests and persists rotated tokens', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'auth.json')
        const requests: RecordedRequest[] = []

        const fetch = fakeFetch((url, init) => {
          record(requests, url, init)

          if (url.endsWith('/v1/auth/oauth2/token'))
            return Response.json({ access_token: 'new-token', refresh_token: 'rotated-refresh', expires_in: 3600 })

          return Response.json(me)
        })

        const session = { accessToken: 'old-token', refreshToken: 'old-refresh', expiresAt: toIso(0) }

        yield* storedAs(session, authPath)

        const client = yield* createSdkClient({ apiUrl, session, fetch, authPath })

        yield* client.whoami()

        expect(requests).toHaveLength(2)
        expect(requests[0]?.url).toBe('https://api.kitman.test/v1/auth/oauth2/token')
        expect(requests[0]?.body).toContain('grant_type=refresh_token')
        expect(requests[0]?.body).toContain('refresh_token=old-refresh')
        expect(requests[1]?.url).toBe('https://api.kitman.test/v1/me')
        expect(requests[1]?.authorization).toBe('Bearer new-token')
        expect((yield* readAuthStore(authPath)).sessions['https://api.kitman.test']).toMatchObject({
          accessToken: 'new-token',
          refreshToken: 'rotated-refresh'
        })
      })
    )
  )

  it.live('refreshes and retries once after a 401 response', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'auth.json')
        const requests: RecordedRequest[] = []
        let protectedCalls = 0

        const fetch = fakeFetch((url, init) => {
          record(requests, url, init)

          if (url.endsWith('/v1/auth/oauth2/token'))
            return Response.json({ access_token: 'retry-token', refresh_token: 'retry-refresh', expires_in: 3600 })

          protectedCalls += 1

          return protectedCalls === 1 ? new Response(null, { status: 401 }) : Response.json(me)
        })

        const session = { accessToken: 'old-token', refreshToken: 'old-refresh', expiresAt: '2099-01-01T00:00:00.000Z' }

        yield* storedAs(session, authPath)

        const client = yield* createSdkClient({ apiUrl, session, fetch, authPath })

        expect(yield* client.whoami()).toEqual(me)
        expect(requests.map(request => request.url)).toEqual([
          'https://api.kitman.test/v1/me',
          'https://api.kitman.test/v1/auth/oauth2/token',
          'https://api.kitman.test/v1/me'
        ])
        expect(requests[0]?.authorization).toBe('Bearer old-token')
        expect(requests[2]?.authorization).toBe('Bearer retry-token')
        expect((yield* readAuthStore(authPath)).sessions['https://api.kitman.test']).toMatchObject({
          accessToken: 'retry-token',
          refreshToken: 'retry-refresh'
        })
      })
    )
  )

  it.live('fails at once, as unauthorized, when the session cannot be refreshed', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const requests: RecordedRequest[] = []

        const fetch = fakeFetch((url, init) => {
          record(requests, url, init)

          return url.endsWith('/v1/auth/oauth2/token')
            ? Response.json({ error: 'invalid_grant' }, { status: 400 })
            : new Response(null, { status: 401 })
        })

        const authPath = join(root, 'auth.json')
        const session = { accessToken: 'old-token', refreshToken: 'revoked', expiresAt: '2099-01-01T00:00:00.000Z' }

        yield* storedAs(session, authPath)

        const client = yield* createSdkClient({ apiUrl, session, fetch, authPath })

        const refused = yield* Effect.flip(client.whoami())

        expect(refused.status).toBe(401)
        expect(refused.message).toBe('The kitman login on this machine has expired. Run `kitman login`.')
        // Not asked again as if the API had not answered.
        expect(requests.map(request => request.url)).toEqual([
          'https://api.kitman.test/v1/me',
          'https://api.kitman.test/v1/auth/oauth2/token'
        ])
      })
    )
  )

  it.live('says the login has expired wherever a refresh is refused, not only for an SDK request', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'auth.json')
        const session = { accessToken: 'old-token', refreshToken: 'revoked', expiresAt: toIso(0) }
        yield* storedAs(session, authPath)

        const refusal = (status: number) =>
          Effect.flip(
            refreshSession({ apiUrl, session, authPath, fetch: fakeFetch(() => new Response(null, { status })) })
          )

        for (const status of [400, 401, 403])
          expect((yield* refusal(status)).message).toBe(
            'The kitman login on this machine has expired. Run `kitman login`.'
          )

        expect((yield* refusal(429)).message).toBe('OAuth token refresh failed with 429')
      })
    )
  )

  it.live('says Kitman is limiting refreshes, rather than that the login has expired', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const requests: RecordedRequest[] = []

        const fetch = fakeFetch((url, init) => {
          record(requests, url, init)

          return new Response(null, { status: 429 })
        })

        const authPath = join(root, 'auth.json')
        const session = { accessToken: 'old-token', refreshToken: 'refresh', expiresAt: toIso(0) }

        yield* storedAs(session, authPath)

        const client = yield* createSdkClient({ apiUrl, session, fetch, authPath })
        const limited = yield* Effect.flip(client.whoami())

        expect([limited.status, limited.message]).toEqual([429, 'OAuth token refresh failed with 429'])
        expect(requests).toHaveLength(1)
      })
    )
  )

  it.effect('retries a refresh Kitman limited after its minute-long Retry-After, and stays signed in', () =>
    cliTest(root =>
      Effect.gen(function* () {
        let tokenRequests = 0

        const fetch = fakeFetch(() => {
          tokenRequests += 1

          return tokenRequests === 1
            ? new Response(null, { status: 429, headers: { 'x-retry-after': '60' } })
            : Response.json({ access_token: 'new-token', refresh_token: 'new-refresh', expires_in: 3600 })
        })

        const authPath = join(root, 'auth.json')
        const session = { accessToken: 'old-token', refreshToken: 'refresh', expiresAt: toIso(0) }

        yield* storedAs(session, authPath)

        const refreshing = yield* Effect.forkChild(refreshSession({ apiUrl, session, fetch, authPath }))

        yield* settle
        yield* TestClock.adjust('59 seconds')
        yield* settle
        expect(tokenRequests).toBe(1)

        yield* TestClock.adjust('1 second')
        yield* settle

        expect(yield* Fiber.join(refreshing)).toMatchObject({ accessToken: 'new-token', refreshToken: 'new-refresh' })
        expect(tokenRequests).toBe(2)
        expect((yield* readAuthStore(authPath)).sessions[apiUrl]).toMatchObject({
          accessToken: 'new-token',
          refreshToken: 'new-refresh'
        })
      })
    )
  )

  const limitedFor = (seconds: number) =>
    new Response(null, { status: 429, headers: { 'x-retry-after': String(seconds) } })

  /** Moves the clock second by second, letting files and the SDK's Promises settle between. */
  const passSeconds = (seconds: number) =>
    Effect.forEach(
      Array.from({ length: seconds }),
      () => Effect.andThen(TestClock.adjust('1 second'), TestClock.withLive(Effect.sleep('2 millis'))),
      { discard: true }
    )

  /**
   * Moves the clock until `asking` has ended, and only while nothing holds the lock its refreshes run under: on a slow
   * machine the clock would else run on under a refresh, past the round it belongs to.
   */
  const passUntilEnded = <A, E>(asking: Fiber.Fiber<A, E>, authPath: string) =>
    Effect.gen(function* () {
      while (asking.pollUnsafe() === undefined) {
        yield* TestClock.withLive(withAuthLock(authPath, Effect.void))
        yield* passSeconds(1)
      }

      return yield* Fiber.join(asking)
    })

  /** A client whose session is near expiry, and the requests it sends; `answerToken` answers its nth token request. */
  const expiringClient = (root: string, answerToken: (nth: number) => Response | Promise<Response>) =>
    Effect.gen(function* () {
      const requests: string[] = []
      const authPath = join(root, 'auth.json')
      const session = { accessToken: 'old-token', refreshToken: 'refresh', expiresAt: toIso(0) }

      const fetch = fakeFetch(url => {
        const path = new URL(url).pathname
        requests.push(path)

        return path === '/v1/auth/oauth2/token'
          ? answerToken(requests.filter(sent => sent === path).length)
          : Response.json(me)
      })

      yield* storedAs(session, authPath)

      return { client: yield* createSdkClient({ apiUrl, session, fetch, authPath }), requests, authPath }
    })

  const tokenPath = '/v1/auth/oauth2/token'
  const newToken = () => Response.json({ access_token: 'new-token', refresh_token: 'new-refresh', expires_in: 3600 })

  it.effect('answers a GET whose refresh waits out a minute, though the SDK gives up on a GET after one', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const { client, requests, authPath } = yield* expiringClient(root, nth =>
          nth === 1 ? limitedFor(60) : newToken()
        )

        const asking = yield* Effect.forkChild(client.whoami())

        expect(yield* passUntilEnded(asking, authPath)).toEqual(me)
        expect(requests).toEqual([tokenPath, tokenPath, '/v1/me'])
      })
    )
  )

  for (const seconds of [35, 60])
    it.effect(`fails GETs with 429 after three refreshes in all when each is limited for ${seconds} seconds`, () =>
      cliTest(root =>
        Effect.gen(function* () {
          const { client, requests, authPath } = yield* expiringClient(root, () => limitedFor(seconds))

          const asking = yield* Effect.forkChild(
            Effect.all([Effect.flip(client.whoami()), Effect.flip(client.whoami())], { concurrency: 'unbounded' })
          )

          expect((yield* passUntilEnded(asking, authPath)).map(error => [error.status, error.message])).toEqual([
            [429, 'OAuth token refresh failed with 429'],
            [429, 'OAuth token refresh failed with 429']
          ])
          expect(requests).toEqual([tokenPath, tokenPath, tokenPath])

          yield* passSeconds(70)
          expect(requests).toHaveLength(3)
        })
      )
    )

  it.effect('stops waiting to refresh once its request is given up', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const { client, requests } = yield* expiringClient(root, nth => (nth === 1 ? limitedFor(30) : newToken()))
        const asking = yield* Effect.forkChild(client.whoami())

        yield* settle
        yield* Fiber.interrupt(asking)
        yield* passSeconds(40)
        expect(requests).toEqual([tokenPath])

        expect(yield* client.whoami()).toEqual(me)
        expect(requests).toEqual([tokenPath, tokenPath, '/v1/me'])
      })
    )
  )

  it.live('stores the token of a refresh under way when its request is given up', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const answer = Promise.withResolvers<Response>()
        const { client, requests, authPath } = yield* expiringClient(root, () => answer.promise)
        const asking = yield* Effect.forkChild(client.whoami())

        while (requests.length === 0) yield* Effect.sleep('5 millis')
        yield* Fiber.interrupt(asking)
        answer.resolve(newToken())

        expect(yield* client.whoami()).toEqual(me)
        expect(requests).toEqual([tokenPath, '/v1/me'])
        expect((yield* readAuthStore(authPath)).sessions[apiUrl]).toMatchObject({ refreshToken: 'new-refresh' })
      })
    )
  )

  it.live('refreshes a session another process stored when Kitman refuses it', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'auth.json')
        const requests: RecordedRequest[] = []

        const fetch = fakeFetch((url, init) => {
          record(requests, url, init)

          if (url.endsWith(tokenPath)) return newToken()

          return requests.at(-1)?.authorization === 'Bearer new-token'
            ? Response.json(me)
            : new Response(null, { status: 401 })
        })

        yield* storedAs(
          { accessToken: 'other-token', refreshToken: 'other-refresh', expiresAt: '2099-01-01T00:00:00.000Z' },
          authPath
        )

        const session = { accessToken: 'old-token', refreshToken: 'refresh', expiresAt: toIso(0) }
        const client = yield* createSdkClient({ apiUrl, session, fetch, authPath })

        expect(yield* client.whoami()).toEqual(me)
        expect(requests.map(request => request.authorization)).toEqual(['Bearer other-token', null, 'Bearer new-token'])
      })
    )
  )

  it.effect('lets another process sign in while it waits out a limited refresh, then uses that session', () =>
    cliTest(root =>
      Effect.gen(function* () {
        let tokenRequests = 0

        const fetch = fakeFetch(() => {
          tokenRequests += 1

          return new Response(null, { status: 429, headers: { 'retry-after': '30' } })
        })

        const authPath = join(root, 'auth.json')
        const session = { accessToken: 'old-token', refreshToken: 'refresh', expiresAt: toIso(0) }

        const other = {
          accessToken: 'other-token',
          refreshToken: 'other-refresh',
          expiresAt: '2099-01-01T00:00:00.000Z'
        }

        yield* storedAs(session, authPath)

        const refreshing = yield* Effect.forkChild(refreshSession({ apiUrl, session, fetch, authPath }))

        yield* settle
        // Waits on the auth lock if the waiting refresh still held it.
        yield* withAuthLock(authPath, storedAs(other, authPath))
        yield* TestClock.adjust('30 seconds')
        yield* settle

        expect(yield* Fiber.join(refreshing)).toEqual(other)
        expect(tokenRequests).toBe(1)
      })
    )
  )

  it.live('reports a limited refresh at once when its Retry-After is longer than the CLI waits', () =>
    cliTest(root =>
      Effect.gen(function* () {
        let tokenRequests = 0

        const fetch = fakeFetch(() => {
          tokenRequests += 1

          return new Response(null, { status: 429, headers: { 'x-retry-after': '600' } })
        })

        const authPath = join(root, 'auth.json')
        const session = { accessToken: 'old-token', refreshToken: 'refresh', expiresAt: toIso(0) }

        yield* storedAs(session, authPath)

        const limited = yield* Effect.flip(refreshSession({ apiUrl, session, fetch, authPath }))

        expect(limited.message).toBe('OAuth token refresh failed with 429')
        expect(tokenRequests).toBe(1)
      })
    )
  )

  it.live('says to run kitman login when Kitman refuses the token a refresh just gave', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const fetch = fakeFetch(url =>
          url.endsWith('/v1/auth/oauth2/token')
            ? Response.json({ access_token: 'new-token', refresh_token: 'new-refresh', expires_in: 3600 })
            : new Response(null, { status: 401 })
        )

        const authPath = join(root, 'auth.json')
        const session = { accessToken: 'old-token', refreshToken: 'refresh', expiresAt: '2099-01-01T00:00:00.000Z' }

        yield* storedAs(session, authPath)

        const client = yield* createSdkClient({ apiUrl, session, fetch, authPath })
        const refused = yield* Effect.flip(client.whoami())

        expect([refused.status, refused.message]).toEqual([
          401,
          'The kitman login on this machine has expired. Run `kitman login`.'
        ])
      })
    )
  )

  it.live('says to run kitman login, without a second refresh, when Kitman refuses a token it just refreshed', () =>
    cliTest(root =>
      Effect.gen(function* () {
        let tokenRequests = 0

        const fetch = fakeFetch(url => {
          if (!url.endsWith('/v1/auth/oauth2/token')) return new Response(null, { status: 401 })

          tokenRequests += 1

          return Response.json({ access_token: `token-${tokenRequests}`, refresh_token: 'next', expires_in: 3600 })
        })

        const authPath = join(root, 'auth.json')
        const session = { accessToken: 'old-token', refreshToken: 'refresh', expiresAt: toIso(0) }

        yield* storedAs(session, authPath)

        const client = yield* createSdkClient({ apiUrl, session, fetch, authPath })
        const refused = yield* Effect.flip(client.whoami())

        expect([refused.status, refused.message]).toEqual([
          401,
          'The kitman login on this machine has expired. Run `kitman login`.'
        ])
        expect(tokenRequests).toBe(1)
      })
    )
  )

  it.live('says to run kitman login when the stored session has no refresh token', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'auth.json')
        const session = { accessToken: 'old-token', expiresAt: toIso(0) }

        yield* storedAs(session, authPath)

        const error = yield* Effect.flip(
          refreshSession({ apiUrl, session, authPath, fetch: fakeFetch(() => Response.json({})) })
        )

        expect(error.message).toBe('The kitman login on this machine has expired. Run `kitman login`.')
      })
    )
  )

  it.effect('fails a request whose refresh Kitman never answers, instead of waiting for it', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const asked = Promise.withResolvers<void>()

        // The token endpoint accepts the refresh and never answers.
        const fetch = fakeFetch(() => {
          asked.resolve()

          return Promise.withResolvers<Response>().promise
        })

        const authPath = join(root, 'auth.json')
        const session = { accessToken: 'old', refreshToken: 'refresh', expiresAt: toIso(0) }

        yield* storedAs(session, authPath)

        const client = yield* createSdkClient({ apiUrl, session, fetch, authPath })

        const asking = yield* Effect.forkChild(Effect.flip(client.whoami()))

        // The 30 seconds run from the request, which waits on the auth lock first.
        yield* Effect.promise(() => asked.promise)
        yield* settle
        yield* TestClock.adjust('30 seconds')
        yield* settle

        const error = yield* Fiber.join(asking)

        expect([error.status, error.message]).toEqual([
          503,
          'Kitman did not answer /v1/auth/oauth2/token in 30 seconds'
        ])
      })
    )
  )

  it.live('sends a write again when the API refused the connection, as while it restarts', () =>
    cliTest(root =>
      Effect.gen(function* () {
        let calls = 0

        const fetch = fakeFetch(() => {
          calls += 1

          return calls <= 2
            ? Promise.reject(Object.assign(new TypeError('Unable to connect'), { code: 'ECONNREFUSED' }))
            : Response.json({ id: 'command-1' })
        })

        const client = yield* createSdkClient({
          apiUrl: 'https://api.kitman.test',
          session: { accessToken: 'token', expiresAt: '2099-01-01T00:00:00.000Z' },
          fetch,
          authPath: join(root, 'auth.json')
        })

        expect(yield* client.stopRun('run-1', 'stop-1')).toEqual({ id: 'command-1' })
        expect(calls).toBe(3)
      })
    )
  )

  it.live('deduplicates concurrent refreshes for near-expiry sessions', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'auth.json')
        const requests: RecordedRequest[] = []
        let refreshCalls = 0

        const fetch = fakeFetch((url, init) => {
          record(requests, url, init)

          if (!url.endsWith('/v1/auth/oauth2/token')) return Response.json(me)

          refreshCalls += 1

          return Response.json({ access_token: 'shared-token', refresh_token: 'shared-refresh', expires_in: 3600 })
        })

        const session = { accessToken: 'old-token', refreshToken: 'old-refresh', expiresAt: toIso(0) }

        yield* storedAs(session, authPath)

        const client = yield* createSdkClient({ apiUrl, session, fetch, authPath })

        yield* Effect.all(
          Array.from({ length: 5 }, () => client.whoami()),
          { concurrency: 'unbounded' }
        )

        expect(refreshCalls).toBe(1)
        expect(requests.flatMap(request => (request.url.endsWith('/v1/me') ? [request.authorization] : []))).toEqual(
          Array.from({ length: 5 }, () => 'Bearer shared-token')
        )
        expect((yield* readAuthStore(authPath)).sessions['https://api.kitman.test']).toMatchObject({
          accessToken: 'shared-token',
          refreshToken: 'shared-refresh'
        })
      })
    )
  )

  it.live('uses the session another process stored, without a token request', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'auth.json')
        const requests: RecordedRequest[] = []

        const fetch = fakeFetch((url, init) => {
          record(requests, url, init)

          return Response.json(me)
        })

        yield* storedAs(
          { accessToken: 'other-token', refreshToken: 'other-refresh', expiresAt: '2099-01-01T00:00:00.000Z' },
          authPath
        )

        const client = yield* createSdkClient({
          apiUrl,
          session: { accessToken: 'old-token', refreshToken: 'old-refresh', expiresAt: toIso(0) },
          fetch,
          authPath
        })

        expect(yield* client.whoami()).toEqual(me)
        expect(requests.map(request => request.url)).toEqual(['https://api.kitman.test/v1/me'])
        expect(requests[0]?.authorization).toBe('Bearer other-token')
      })
    )
  )

  it.live('refreshes from the stored token when the stored session is expiring too, never its own', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'auth.json')
        const requests: RecordedRequest[] = []

        const fetch = fakeFetch((url, init) => {
          record(requests, url, init)

          return Response.json({ access_token: 'new-token', refresh_token: 'new-refresh', expires_in: 3600 })
        })

        yield* storedAs({ accessToken: 'stored-token', refreshToken: 'stored-refresh', expiresAt: toIso(0) }, authPath)

        const session = yield* refreshSession({
          apiUrl,
          session: { accessToken: 'remembered-token', refreshToken: 'remembered-refresh', expiresAt: toIso(0) },
          fetch,
          authPath
        })

        expect(session.accessToken).toBe('new-token')
        expect(requests).toHaveLength(1)
        expect(requests[0]?.body).toContain('refresh_token=stored-refresh')
        expect((yield* readAuthStore(authPath)).sessions[apiUrl]?.refreshToken).toBe('new-refresh')
      })
    )
  )

  it.live('refreshes a session a 401 refused, though it is the stored one and has not expired', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'auth.json')
        const session = { accessToken: 'token', refreshToken: 'refresh', expiresAt: '2099-01-01T00:00:00.000Z' }
        const fetch = fakeFetch(() => Response.json({ access_token: 'new-token', expires_in: 3600 }))

        yield* storedAs(session, authPath)

        const refreshed = yield* refreshSession({ apiUrl, session, fetch, authPath })

        expect(refreshed).toMatchObject({ accessToken: 'new-token', refreshToken: 'refresh' })
      })
    )
  )

  it.live('does not write a spent token over a session that moved on during the refresh', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'auth.json')
        const runPromise = Effect.runPromiseWith(yield* Effect.context<FileSystem.FileSystem | Path.Path>())
        const session = { accessToken: 'old-token', refreshToken: 'old-refresh', expiresAt: toIso(0) }
        const moved = { accessToken: 'moved-token', refreshToken: 'moved-refresh', expiresAt: toIso(0) }

        const fetch = fakeFetch(() =>
          runPromise(storedAs(moved, authPath)).then(() =>
            Response.json({ access_token: 'late-token', refresh_token: 'late-refresh', expires_in: 3600 })
          )
        )

        yield* storedAs(session, authPath)

        expect(yield* refreshSession({ apiUrl, session, fetch, authPath })).toEqual(moved)
        expect((yield* readAuthStore(authPath)).sessions[apiUrl]).toEqual(moved)
      })
    )
  )

  it.live('uses a newer stored session when something that ignored the lock spent the token first', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'auth.json')
        const old = { accessToken: 'old-token', refreshToken: 'old-refresh', expiresAt: toIso(0) }
        const newer = { accessToken: 'newer-token', refreshToken: 'newer-refresh' }

        const runPromise = Effect.runPromiseWith(yield* Effect.context<FileSystem.FileSystem | Path.Path>())

        yield* storedAs(old, authPath)

        const refreshed = yield* refreshSession({
          apiUrl,
          session: old,
          authPath,
          fetch: fakeFetch(() =>
            runPromise(storedAs(newer, authPath)).then(() => Response.json({ error: 'invalid_grant' }, { status: 400 }))
          )
        })

        expect(refreshed.accessToken).toBe('newer-token')
      })
    )
  )

  it.live('fails a refused refresh when the store still holds the spent token', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'auth.json')
        const old = { accessToken: 'old-token', refreshToken: 'old-refresh', expiresAt: toIso(0) }

        yield* storedAs(old, authPath)

        const refused = yield* Effect.flip(
          refreshSession({
            apiUrl,
            session: old,
            authPath,
            fetch: fakeFetch(() => Promise.resolve(Response.json({ error: 'invalid_grant' }, { status: 400 })))
          })
        )

        expect(refused.message).toBe('The kitman login on this machine has expired. Run `kitman login`.')
      })
    )
  )

  it.live('fails as logged out when no session is stored, and spends no remembered token', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const requests: RecordedRequest[] = []

        const fetch = fakeFetch((url, init) => {
          record(requests, url, init)

          return Response.json({ access_token: 'new-token' })
        })

        const error = yield* Effect.flip(
          refreshSession({
            apiUrl,
            session: { accessToken: 'old-token', refreshToken: 'old-refresh', expiresAt: toIso(0) },
            fetch,
            authPath: join(root, 'auth.json')
          })
        )

        expect(error.message).toBe('Not logged in to https://api.kitman.test. Run kitman login.')
        expect(requests).toEqual([])
      })
    )
  )
})
