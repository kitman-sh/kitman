import { ForgeConflictError, ForgeLostResponseError, ForgeProviderError } from '@kitman/application'
import { ForgeKinds, ForgeLabels } from '@kitman/core'
import { redactCredentialText } from '@kitman/core/redaction'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as Stream from 'effect/Stream'
import {
  BranchMovedError,
  ForgeApiError,
  ForgeNetworkError,
  ForgeTimeoutError,
  InsufficientScopeError,
  MergeBlockedError,
  MergeConflictError,
  RateLimitedError,
  UnsupportedOperationError,
  type ForgeProvider,
  type ForgeVerb
} from 'forges'
import { BadRequestError, ForbiddenError, HttpError } from '../http-error'

export type ForgeCallError = ForgeProviderError | ForbiddenError | BadRequestError

export function forgeLabel(forge: string) {
  return RuntimeType.isOneOf(ForgeKinds, forge) ? ForgeLabels[forge] : forge
}

/** A forge answer Kitman cannot read: an unknown effect for a write, a malformed response for a read. */
export function unreadable(forge: string, operation: string, write: boolean) {
  const label = forgeLabel(forge)

  return write
    ? new ForgeLostResponseError(label, operation)
    : new ForgeProviderError('MALFORMED_PROVIDER_RESPONSE', `${label} response was not safe JSON`)
}

/** The refusal an operation the forge does not fully support gets: the kind a missing grant gets. */
export function refusal(forge: string, operation: string) {
  return new ForbiddenError(`${forgeLabel(forge)} does not support ${operation}`)
}

/** Whether `forges` reports `verb` natively supported for ChangeRequests and repositories, not emulated. */
export function fullySupported(provider: ForgeProvider, verb: ForgeVerb) {
  return provider.support(verb, verb.startsWith('threads.') ? 'pull_request' : undefined) === true
}

/** Fails closed unless `verb` is fully supported. */
export function requireVerb(provider: ForgeProvider, verb: ForgeVerb, operation: string) {
  return fullySupported(provider, verb) ? Effect.void : Effect.fail(refusal(provider.forge, operation))
}

/**
 * What the forge says the connection lacks for a call it refused, if anything. GitHub lists the permissions a call
 * takes on other refusals too, so only its own wording says that one is missing.
 */
function missingGrant(cause: ForgeApiError) {
  if (!(cause instanceof InsufficientScopeError)) return undefined
  const { acceptedPermissionsRaw, acceptedScopes = [], grantedScopes = [] } = cause

  if (acceptedPermissionsRaw !== undefined && /not accessible by/iu.test(cause.body))
    return `the permission ${acceptedPermissionsRaw}`

  return acceptedScopes.length > 0 && !acceptedScopes.some(scope => grantedScopes.includes(scope))
    ? `the scope ${acceptedScopes.join(' or ')}`
    : undefined
}

/** GitHub refuses to run a CI run again, with a 403, until the run has ended. */
const runInProgress = (cause: ForgeApiError) => cause.status === 403 && /already running/iu.test(cause.body)

/** GitHub refuses a GraphQL operation with status 200 and an `errors` list, whose messages `forges` joins in its own. */
const refusedInWords = (cause: ForgeApiError) =>
  cause.status === 200
    ? `: ${redactCredentialText(cause.message.replace(/^GraphQL \S+ failed: /u, '')).slice(0, 400)}`
    : ''

function translate(forge: string, operation: string, write: boolean, cause: unknown): ForgeCallError {
  const label = forgeLabel(forge)

  if (cause instanceof UnsupportedOperationError) return refusal(forge, operation)

  if (cause instanceof ForgeNetworkError && cause.cause instanceof BadRequestError) return cause.cause

  if (cause instanceof ForgeNetworkError || cause instanceof ForgeTimeoutError)
    return write
      ? new ForgeLostResponseError(label, operation)
      : new ForgeProviderError('PROVIDER_UNAVAILABLE', `${label} provider is unavailable`)

  if (cause instanceof MergeConflictError || cause instanceof BranchMovedError || cause instanceof MergeBlockedError)
    return new ForgeConflictError(label, operation)

  if (cause instanceof ForgeApiError) {
    if (cause.status === 409) return new ForgeConflictError(label, operation)

    if (write && cause.status >= 500) return new ForgeLostResponseError(label, operation)

    if (runInProgress(cause))
      return new ForgeProviderError(`${forge.toUpperCase()}_RUN_IN_PROGRESS`, `${label}'s CI run is still running`)

    // GitHub answers a rate limit with 403 or 200 too, which would read as a refusal.
    const status = cause instanceof RateLimitedError ? 429 : cause.status
    const missing = missingGrant(cause)
    const why = missing === undefined ? refusedInWords(cause) : `: Kitman's connection lacks ${missing}`

    return new ForgeProviderError(
      `${forge.toUpperCase()}_HTTP_${status}`,
      `${label} rejected the delivery operation (${status})${why}`
    )
  }

  return unreadable(forge, operation, write)
}

/** A forge that is down or busy fails as unavailable, not as a refusal, so a Runner may still use its own git auth. */
export const tokenRequestFailure = (request: string, status: number) => {
  const message = `${request} failed with status ${status}`

  return status === 429 || status >= 500
    ? new HttpError(503, 'forge_unavailable', message)
    : new BadRequestError(message)
}

/** Runs one `forges` call; a write whose answer never arrived is an unknown effect. */
export function forgeCall<A>(
  provider: ForgeProvider,
  operation: string,
  write: boolean,
  call: () => Promise<A>
): Effect.Effect<A, ForgeCallError> {
  return Effect.tryPromise({ try: call, catch: cause => translate(provider.forge, operation, write, cause) })
}

/** A `forges` listing, read lazily, its failures in Kitman's terms. */
export function forgeListing<A>(
  provider: ForgeProvider,
  operation: string,
  listing: AsyncIterable<A>
): Stream.Stream<A, ForgeCallError> {
  return Stream.fromAsyncIterable(listing, cause => translate(provider.forge, operation, false, cause))
}

/** As `forgeCall`, with an absent object read as `null`. */
export function forgeRead<A>(
  provider: ForgeProvider,
  operation: string,
  call: () => Promise<A>
): Effect.Effect<A | null, ForgeCallError> {
  return forgeCall(provider, operation, false, () =>
    call().catch((cause: unknown) =>
      cause instanceof ForgeApiError && cause.status === 404 ? null : Promise.reject(cause)
    )
  )
}
