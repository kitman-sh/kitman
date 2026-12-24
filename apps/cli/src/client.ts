import { currentDate, parseDate } from '@kitman/core/time'
import { RunnerHeaders, RunnerRpcProtocolVersion } from '@kitman/live/rpc/runner'
import { KitmanClientError, KitmanEffectClient, type KitmanFetch } from '@kitman-sh/sdk/effect'
import * as Effect from 'effect/Effect'
import type * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import type * as Path from 'effect/Path'
import * as Semaphore from 'effect/Semaphore'
import { readAuthStore, sessionForApi, writeSession, type StoredSession } from './auth'
import { withAuthLock } from './auth-lock'
import { isRefreshLimited, refreshLimitedMessage, refreshToken, toStoredSession } from './oauth'
import { stepCredentialFromEnv } from './config'
import { CliError } from './errors'

const RefreshSkewMs = 5 * 60 * 1000

const ClientId = 'kitman-cli'

const StepCredentialHeader = 'x-kitman-step-credential'

/** The client protocol the CLI speaks, sent on every Kitman call. */
export const ClientProtocolHeaders = { [RunnerHeaders.protocolVersion]: String(RunnerRpcProtocolVersion) }

export function shouldRefresh(now: Date, expiresAt?: string) {
  if (!expiresAt) return false

  return (parseDate(expiresAt)?.getTime() ?? Number.NaN) - now.getTime() <= RefreshSkewMs
}

/** An SDK client that refreshes and persists the session; it keeps the caller's services for its callbacks. */
export function createSdkClient(input: {
  apiUrl: string
  session: StoredSession
  fetch?: KitmanFetch
  clientId?: string
  authPath?: string
}) {
  return Effect.gen(function* () {
    // The SDK calls back through Promises, so requests and refreshes run with the services captured here.
    const runPromise = Effect.runPromiseWith(yield* Effect.context<FileSystem.FileSystem | Path.Path>())
    // In a Run, Kitman records on the agent's StepAttempt what it refuses the agent, so its next Question is human-only.
    const stepCredential = yield* stepCredentialFromEnv
    const fetchImpl = input.fetch ?? (yield* FetchHttpClient.Fetch)
    let session = input.session
    const refreshPermit = Semaphore.makeUnsafe(1)

    // One refresh at a time; a request that waited reuses the session another request already refreshed. A refresh
    // that fails has a status, so the SDK does not take it for a request unanswered and send it again.
    const refreshFrom = (stale: StoredSession) =>
      refreshPermit
        .withPermits(1)(
          Effect.suspend(() =>
            session === stale
              ? Effect.tap(refreshSession({ ...input, fetch: fetchImpl, session: stale }), next =>
                  Effect.sync(() => (session = next))
                )
              : Effect.succeed(session)
          )
        )
        .pipe(Effect.mapError(refreshFailure))

    const authorizedFetch: KitmanFetch = (resource, init) =>
      runPromise(
        Effect.gen(function* () {
          const refreshedFirst = Boolean(session.refreshToken) && shouldRefresh(yield* currentDate, session.expiresAt)

          if (refreshedFirst) yield* refreshFrom(session)

          const used = session
          const response = yield* fetchEffect(fetchImpl, resource, withAuthorization(init, used.accessToken))

          if (response.status !== 401 || !used.refreshToken) return response

          if (refreshedFirst) return yield* refreshFailure(new CliError({ message: sessionExpired, status: 401 }))

          const refreshed = yield* refreshFrom(used)
          const retried = yield* fetchEffect(fetchImpl, resource, withAuthorization(init, refreshed.accessToken))

          if (retried.status === 401)
            return yield* refreshFailure(new CliError({ message: sessionExpired, status: 401 }))

          return retried
        })
      )

    return new KitmanEffectClient({
      baseUrl: input.apiUrl,
      fetch: authorizedFetch,
      headers: {
        authorization: `Bearer ${input.session.accessToken}`,
        ...ClientProtocolHeaders,
        ...(stepCredential === undefined ? undefined : { [StepCredentialHeader]: stepCredential })
      }
    })
  })
}

const sessionExpired = 'The kitman login on this machine has expired. Run `kitman login`.'

const refusedRefresh = new Set([400, 401, 403])

/** Only a refresh Kitman refused, not one it limited or never answered, means the login is over. */
const expiredIfRefused = <E>(error: E) =>
  error instanceof CliError && error.status !== undefined && refusedRefresh.has(error.status)
    ? new CliError({ message: sessionExpired, status: 401 })
    : error

const refreshFailure = (error: Error) =>
  new KitmanClientError({
    operation: 'refreshSession',
    message: error.message,
    status: (error instanceof CliError ? error.status : undefined) ?? 503
  })

const RefreshAttempts = 3

// Better Auth limits the token endpoint per 60-second window.
const LongestRetryAfterMs = 60_000

/**
 * The session to use after `input.session` went stale. Refresh tokens are single-use and spending a rotated one revokes
 * the whole login, so under the auth lock this takes what another process stored, or refreshes from the stored token.
 */
export function refreshSession(input: {
  apiUrl: string
  session: StoredSession
  fetch?: KitmanFetch
  clientId?: string
  authPath?: string
}) {
  const storedSession = readAuthStore(input.authPath).pipe(Effect.map(auth => sessionForApi(auth, input.apiUrl)))

  const refreshUnderLock = withAuthLock(
    input.authPath,
    Effect.gen(function* () {
      const stored = yield* storedSession

      if (!stored) return yield* new CliError({ message: `Not logged in to ${input.apiUrl}. Run kitman login.` })

      if (stored.accessToken !== input.session.accessToken && !shouldRefresh(yield* currentDate, stored.expiresAt))
        return stored

      const spentToken = stored.refreshToken

      if (!spentToken) return yield* new CliError({ message: sessionExpired, status: 401 })

      const refreshing = refreshToken({
        apiUrl: input.apiUrl,
        clientId: input.clientId ?? ClientId,
        refreshToken: spentToken,
        ...(input.fetch ? { fetch: input.fetch } : undefined)
      }).pipe(Effect.map(token => (isRefreshLimited(token) ? token : toStoredSession(token, spentToken))))

      // Inside the reuse interval a refusal leaves the login alive, and what ignored the lock may have stored it.
      const session = yield* refreshing.pipe(
        Effect.catch(error =>
          storedSession.pipe(
            Effect.filterOrFail(
              (current): current is StoredSession => current !== undefined && current.refreshToken !== spentToken,
              () => error
            )
          )
        ),
        Effect.mapError(expiredIfRefused)
      )

      if (isRefreshLimited(session)) return session

      const current = yield* storedSession

      // Something that ignores the lock moved the store on; writing over it would bring a spent token back.
      if (current?.refreshToken !== spentToken) return current ?? session

      yield* writeSession(input.apiUrl, session, input.authPath)

      return session
    })
  )

  // The wait runs outside the auth lock, which is held 45 seconds at most; each attempt reads the store again.
  return Effect.gen(function* () {
    for (let attempt = 1; ; attempt += 1) {
      const result = yield* refreshUnderLock

      if (!isRefreshLimited(result)) return result

      if (attempt === RefreshAttempts || result.retryAfterMs > LongestRetryAfterMs)
        return yield* new CliError({ message: refreshLimitedMessage, status: 429 })

      yield* Effect.sleep(result.retryAfterMs)
    }
  })
}

function fetchEffect(fetchImpl: KitmanFetch, resource: Parameters<KitmanFetch>[0], init: Parameters<KitmanFetch>[1]) {
  return Effect.tryPromise({
    try: () => fetchImpl(resource, init),
    // The cause goes on to the SDK: its code says whether the API ever saw the request.
    catch: error => new CliError({ message: error instanceof Error ? error.message : String(error), cause: error })
  })
}

function withAuthorization(init: RequestInit | undefined, accessToken: string): RequestInit {
  const headers = new Headers(init?.headers)
  headers.set('authorization', `Bearer ${accessToken}`)

  return { ...init, headers }
}
