import { digestSha256, randomBase64Url } from '@kitman/core/crypto'
import * as RuntimeType from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import type { KitmanFetch } from '@kitman-sh/sdk/effect'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import type { StoredSession } from './auth'
import { CliError } from './errors'

const Scope = 'openid profile email offline_access kitman:cli'

const CallbackPath = '/auth/callback'

/** No OAuth callback reached the loopback server in time. */
export class OAuthCallbackTimeout extends Data.TaggedError('OAuthCallbackTimeout')<{}> {
  override get message() {
    return 'OAuth callback timed out'
  }
}

export type TokenResponse = {
  readonly access_token: string
  readonly refresh_token?: string
  readonly expires_in?: number
}

export function createState() {
  return randomBase64Url(32)
}

export function createPkcePair(verifier = randomBase64Url(32)) {
  return { codeVerifier: verifier, codeChallenge: digestSha256(verifier, 'base64url') }
}

export function buildAuthorizeUrl(input: {
  apiUrl: string
  clientId: string
  redirectUri: string
  state: string
  codeChallenge: string
}) {
  const url = new URL('/v1/auth/oauth2/authorize', input.apiUrl)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', input.clientId)
  url.searchParams.set('redirect_uri', input.redirectUri)
  url.searchParams.set('scope', Scope)
  url.searchParams.set('code_challenge', input.codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('state', input.state)

  return url.toString()
}

/** The authorization code from a callback URL whose state matches. */
export function parseCallbackUrl(callbackUrl: string, expectedState: string) {
  return Effect.gen(function* () {
    const url = yield* Effect.try({
      try: () => new URL(callbackUrl),
      catch: () => new CliError({ message: 'OAuth callback URL is invalid' })
    })

    if (url.searchParams.get('state') !== expectedState) return yield* new CliError({ message: 'OAuth state mismatch' })

    const code = url.searchParams.get('code')

    if (!code) return yield* new CliError({ message: 'OAuth callback missing code' })

    return code
  })
}

export function exchangeCode(input: {
  apiUrl: string
  clientId: string
  redirectUri: string
  code: string
  codeVerifier: string
  fetch?: KitmanFetch
}) {
  return postForm({
    apiUrl: input.apiUrl,
    path: '/v1/auth/oauth2/token',
    fetch: input.fetch,
    body: {
      grant_type: 'authorization_code',
      client_id: input.clientId,
      redirect_uri: input.redirectUri,
      code: input.code,
      code_verifier: input.codeVerifier
    }
  }).pipe(Effect.flatMap(response => tokenResponse(response, 'OAuth token exchange failed')))
}

export type RefreshLimited = { readonly retryAfterMs: number }

export const isRefreshLimited = <Refreshed extends object>(
  result: Refreshed | RefreshLimited
): result is RefreshLimited => 'retryAfterMs' in result

export const refreshLimitedMessage = 'OAuth token refresh failed with 429'

export function refreshToken(input: { apiUrl: string; clientId: string; refreshToken: string; fetch?: KitmanFetch }) {
  return Effect.gen(function* () {
    const response = yield* postForm({
      apiUrl: input.apiUrl,
      path: '/v1/auth/oauth2/token',
      fetch: input.fetch,
      body: { grant_type: 'refresh_token', client_id: input.clientId, refresh_token: input.refreshToken }
    })

    const wait = response.status === 429 ? retryAfterMs(response.headers, yield* Clock.currentTimeMillis) : undefined

    if (wait !== undefined) return { retryAfterMs: wait } satisfies RefreshLimited

    return yield* tokenResponse(response, 'OAuth token refresh failed')
  })
}

/** The wait a limited response asks for: Retry-After, or the X-Retry-After seconds Better Auth sends. */
export function retryAfterMs(headers: Headers, now: number) {
  const value = (headers.get('retry-after') ?? headers.get('x-retry-after'))?.trim()

  if (!value) return undefined

  if (/^\d+$/u.test(value)) return Number(value) * 1000

  const at = Date.parse(value)

  return Number.isNaN(at) ? undefined : Math.max(0, at - now)
}

export function revokeToken(input: { apiUrl: string; clientId: string; token: string; fetch?: KitmanFetch }) {
  return postForm({
    apiUrl: input.apiUrl,
    path: '/v1/auth/oauth2/revoke',
    fetch: input.fetch,
    body: { client_id: input.clientId, token: input.token }
  }).pipe(
    Effect.flatMap(response =>
      response.ok || response.status === 404
        ? Effect.void
        : Effect.fail(new CliError({ message: `OAuth token revocation failed with ${response.status}` }))
    )
  )
}

export function toStoredSession(token: TokenResponse, existingRefreshToken?: string): StoredSession {
  const refreshTokenValue = token.refresh_token ?? existingRefreshToken

  return {
    accessToken: token.access_token,
    ...(refreshTokenValue ? { refreshToken: refreshTokenValue } : undefined),
    ...(token.expires_in ? { expiresAt: toDate(wallClockMillis() + token.expires_in * 1000).toISOString() } : undefined)
  }
}

/** A loopback server that receives one OAuth callback; it stops when the scope closes. */
export function startLoopbackServer(input: { state: string; timeout?: `${number} minutes` | `${number} millis` }) {
  return Effect.gen(function* () {
    const code = yield* Deferred.make<string, CliError>()
    const context = yield* Effect.context()
    const runSyncExit = Effect.runSyncExitWith(context)

    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: '127.0.0.1',
          port: 0,
          fetch(request) {
            const url = new URL(request.url)

            if (url.pathname !== CallbackPath) return new Response('Not found', { status: 404 })

            const exit = runSyncExit(parseCallbackUrl(url.toString(), input.state))

            // Any page can send a request here; only Kitman's answer to this login knows its state.
            if (url.searchParams.get('state') === input.state) Deferred.doneUnsafe(code, exit)

            return Exit.isSuccess(exit)
              ? new Response('Kitman CLI login complete. You can close this window.')
              : new Response('Kitman CLI login failed.', { status: 400 })
          }
        })
      ),
      server => Effect.promise(() => server.stop(true))
    )

    return {
      redirectUri: `http://127.0.0.1:${server.port}${CallbackPath}`,
      waitForCode: Deferred.await(code).pipe(
        Effect.timeoutOrElse({
          duration: input.timeout ?? '10 minutes',
          orElse: () => Effect.fail(new OAuthCallbackTimeout())
        })
      )
    }
  })
}

/**
 * The PKCE browser login: `onUrl` presents the authorize URL, and `onTimeout`, when given, recovers the code
 * after the loopback callback times out.
 */
export function browserLogin<Requirements = never>(input: {
  apiUrl: string
  clientId: string
  onUrl: (url: string) => Effect.Effect<void, never, Requirements>
  onTimeout?: (state: string) => Effect.Effect<string, CliError, Requirements>
}) {
  return Effect.scoped(
    Effect.gen(function* () {
      const state = createState()
      const pkce = createPkcePair()
      const server = yield* startLoopbackServer({ state })

      yield* input.onUrl(
        buildAuthorizeUrl({
          apiUrl: input.apiUrl,
          clientId: input.clientId,
          redirectUri: server.redirectUri,
          state,
          codeChallenge: pkce.codeChallenge
        })
      )

      const onTimeout = input.onTimeout

      const code = yield* onTimeout
        ? Effect.catchTag(server.waitForCode, 'OAuthCallbackTimeout', () => onTimeout(state))
        : server.waitForCode

      return yield* exchangeCode({
        apiUrl: input.apiUrl,
        clientId: input.clientId,
        redirectUri: server.redirectUri,
        code,
        codeVerifier: pkce.codeVerifier
      })
    })
  )
}

export function openBrowser(url: string) {
  return Effect.sync(() => {
    if (process.platform === 'linux') Bun.spawn(['xdg-open', url], { stdout: 'ignore', stderr: 'ignore' })
  })
}

// Bun's fetch never gives up on a connection that died quietly; a token request answers in well under a second.
const formTimeout = '30 seconds'

function postForm(input: {
  apiUrl: string
  path: string
  body: Record<string, string>
  fetch: KitmanFetch | undefined
}) {
  return Effect.gen(function* () {
    const fetchImpl = input.fetch ?? (yield* FetchHttpClient.Fetch)

    return yield* Effect.tryPromise({
      try: signal =>
        fetchImpl(new URL(input.path, input.apiUrl), {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams(input.body),
          signal
        }),
      catch: error => new CliError({ message: error instanceof Error ? error.message : String(error) })
    }).pipe(
      Effect.timeoutOrElse({
        duration: formTimeout,
        orElse: () => Effect.fail(new CliError({ message: `Kitman did not answer ${input.path} in ${formTimeout}` }))
      })
    )
  })
}

function tokenResponse(response: Response, failure: string) {
  return Effect.gen(function* () {
    if (!response.ok)
      return yield* new CliError({ message: `${failure} with ${response.status}`, status: response.status })

    const body = yield* Effect.tryPromise({
      try: () => response.json(),
      catch: () => new CliError({ message: `${failure}: invalid JSON` })
    })

    if (!RuntimeType.isObject(body) || body === null)
      return yield* new CliError({ message: `${failure}: invalid body` })

    const field = (key: string) => Object.getOwnPropertyDescriptor(body, key)?.value
    const accessToken = field('access_token')
    const refreshTokenValue = field('refresh_token')
    const expiresIn = field('expires_in')

    if (!RuntimeType.isString(accessToken)) return yield* new CliError({ message: `${failure}: missing access_token` })

    return {
      access_token: accessToken,
      ...(RuntimeType.isString(refreshTokenValue) ? { refresh_token: refreshTokenValue } : undefined),
      ...(RuntimeType.isNumber(expiresIn) ? { expires_in: expiresIn } : undefined)
    } satisfies TokenResponse
  })
}
