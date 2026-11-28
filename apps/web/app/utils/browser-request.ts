import * as RuntimeType from '@kitman/core/runtime-type'
import { KitmanClientError } from '@kitman-sh/sdk/effect'
import * as Effect from 'effect/Effect'

export type BrowserRequestResult<T> = {
  readonly data: T | null
  readonly error: unknown
}

export type BrowserRequestErrorKind =
  | 'aborted'
  | 'network'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'http'
  | 'invalid_response'

export class BrowserRequestError extends Error {
  readonly kind: BrowserRequestErrorKind
  readonly operation: string
  readonly status?: number

  constructor(
    operation: string,
    kind: BrowserRequestErrorKind,
    options: { readonly cause?: unknown; readonly status?: number } = {}
  ) {
    super(requestErrorMessage(kind, options.status, options.cause), { cause: options.cause })
    this.name = 'BrowserRequestError'
    this.kind = kind
    this.operation = operation

    if (options.status !== undefined) this.status = options.status
  }
}

const kindMessages = {
  aborted: 'The request was cancelled.',
  network: 'Couldn’t reach Kitman. Check your connection and try again.',
  unauthorized: 'Your session has ended. Sign in again.',
  forbidden: 'You don’t have access to do that.',
  not_found: 'That couldn’t be found. It may have been moved or deleted.',
  http: 'Something went wrong. Try again.',
  invalid_response: 'Kitman sent an unexpected response. Try again.'
} as const satisfies Record<BrowserRequestErrorKind, string>

export function requestErrorKind(status: number | undefined): BrowserRequestErrorKind {
  if (status === undefined) return 'network'

  if (status === 401) return 'unauthorized'

  if (status === 403) return 'forbidden'

  if (status === 404) return 'not_found'

  return 'http'
}

/** A sentence a person can act on: the API's own 4xx message when it sent one, otherwise a plain default. */
export function requestErrorMessage(kind: BrowserRequestErrorKind, status?: number, cause?: unknown) {
  const serverMessage = status !== undefined && status < 500 ? apiErrorMessage(cause) : undefined

  if (serverMessage) return serverMessage

  if (status === 409) return 'This changed since you loaded it. Refresh and try again.'

  if (status !== undefined && status >= 500) return 'Kitman is having trouble right now. Try again in a moment.'

  return kindMessages[kind]
}

function apiErrorMessage(cause: unknown): string | undefined {
  if (cause instanceof KitmanClientError) return cause.responseMessage?.trim() || undefined

  if (!RuntimeType.isObject(cause) || cause === null) return undefined

  for (const body of [RuntimeType.jsonProperty(cause, 'value'), RuntimeType.jsonProperty(cause, 'data')]) {
    const error = RuntimeType.isObject(body) && body !== null ? RuntimeType.jsonProperty(body, 'error') : undefined

    const message =
      RuntimeType.isObject(error) && error !== null ? RuntimeType.jsonProperty(error, 'message') : undefined

    if (RuntimeType.isString(message) && message.trim().length > 0) return message
  }

  return undefined
}

export type BrowserRequestOptions = {
  readonly optionalStatuses?: readonly number[]
}

export async function browserRequest<T>(
  operation: string,
  request: Promise<BrowserRequestResult<T>> | (() => Promise<BrowserRequestResult<T>>),
  options: BrowserRequestOptions & { readonly optionalStatuses: readonly number[] }
): Promise<T | null>
export async function browserRequest<T>(
  operation: string,
  request: Promise<BrowserRequestResult<T>> | (() => Promise<BrowserRequestResult<T>>),
  options?: BrowserRequestOptions
): Promise<T>
export async function browserRequest<T>(
  operation: string,
  request: Promise<BrowserRequestResult<T>> | (() => Promise<BrowserRequestResult<T>>),
  options: BrowserRequestOptions = {}
): Promise<T | null> {
  try {
    const result = await (RuntimeType.isFunction(request) ? request() : request)

    return options.optionalStatuses === undefined
      ? browserRequestData(operation, result)
      : browserRequestData(operation, result, { optionalStatuses: options.optionalStatuses })
  } catch (error) {
    if (error instanceof BrowserRequestError) throw error
    throw normalizedRequestError(operation, error, errorStatus(error))
  }
}

export function browserRequestData<T>(operation: string, result: BrowserRequestResult<T>): T
export function browserRequestData<T>(
  operation: string,
  result: BrowserRequestResult<T>,
  options: BrowserRequestOptions & { readonly optionalStatuses: readonly number[] }
): T | null
export function browserRequestData<T>(
  operation: string,
  result: BrowserRequestResult<T>,
  options: BrowserRequestOptions = {}
): T | null {
  if (result.error !== null && result.error !== undefined) {
    const status = errorStatus(result.error)

    if (status !== undefined && options.optionalStatuses?.includes(status) === true) return null
    throw normalizedRequestError(operation, result.error, status)
  }

  if (result.data === null) throw new BrowserRequestError(operation, 'invalid_response')

  return result.data
}

/** Whether the API refused because a Task's blockers are open, which a person may start past. */
export const refusedForBlockers = <Failure>(error: Failure) => {
  const cause = error instanceof BrowserRequestError ? error.cause : undefined
  const data = RuntimeType.isObject(cause) && cause !== null ? RuntimeType.jsonProperty(cause, 'data') : undefined
  const body = RuntimeType.isJsonObject(data) ? data.error : undefined

  return RuntimeType.isJsonObject(body) && body.code === 'task_blocked'
}

export async function browserFetchJson<T>(
  operation: string,
  input: RequestInfo | URL,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch
): Promise<T> {
  return await browserRequest(operation, async () => {
    const response = await fetchImpl(input, init)

    if (!response.ok)
      return { data: null, error: { status: response.status, data: await response.json().catch(() => undefined) } }

    // SAFETY: callers name the response type their endpoint's contract returns.
    return { data: (await response.json()) as T, error: null }
  })
}

export async function optionalBrowserRequest<T>(
  operation: string,
  request: Promise<BrowserRequestResult<T>> | (() => Promise<BrowserRequestResult<T>>),
  fallback: T,
  onUnavailable?: (error: BrowserRequestError) => void
): Promise<T> {
  try {
    return await browserRequest(operation, request)
  } catch (error) {
    const normalized =
      error instanceof BrowserRequestError ? error : normalizedRequestError(operation, error, errorStatus(error))

    onUnavailable?.(normalized)

    return fallback
  }
}

export function errorStatus<ErrorType>(error: ErrorType): number | undefined {
  if (!error || !RuntimeType.isObject(error)) return undefined

  return (
    statusOf(error) ??
    ('value' in error ? statusOf(error.value) : undefined) ??
    ('response' in error ? statusOf(error.response) : undefined)
  )
}

function statusOf<Value>(value: Value): number | undefined {
  return RuntimeType.isObject(value) && value !== null && 'status' in value && RuntimeType.isNumber(value.status)
    ? value.status
    : undefined
}

function normalizedRequestError<ErrorType>(operation: string, error: ErrorType, status: number | undefined) {
  if (isAbortError(error)) return new BrowserRequestError(operation, 'aborted', { cause: error })

  return new BrowserRequestError(operation, requestErrorKind(status), {
    cause: error,
    ...(status === undefined ? undefined : { status })
  })
}

function isAbortError<ErrorType>(error: ErrorType) {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  )
}

/**
 * Runs an SDK call for a query or a mutation; `signal` interrupts it, which aborts its fetch. It fails as a
 * BrowserRequestError carrying the API's own message for a 4xx, as `browserRequestData` does.
 */
export function kitmanRequest<A>(operation: string, call: Effect.Effect<A, KitmanClientError>, signal?: AbortSignal) {
  const failed = Effect.mapError(
    call,
    error =>
      new BrowserRequestError(operation, requestErrorKind(error.status), {
        cause: error,
        ...(error.status === undefined ? undefined : { status: error.status })
      })
  )

  return Effect.runPromise(failed, signal === undefined ? undefined : { signal }).catch(<Failure>(error: Failure) => {
    if (error instanceof BrowserRequestError) throw error
    throw new BrowserRequestError(operation, signal?.aborted === true ? 'aborted' : 'network', { cause: error })
  })
}

/** `$fetch` whose errors read as sentences instead of `[GET] "url": 404 Not Found`; status and data stay intact. */
// SAFETY: the wrapper forwards every argument to $fetch and returns its result, so it keeps $fetch's signature.
export const apiFetch = ((request, options) =>
  $fetch(request, options).catch((error: Error & { readonly statusCode?: number }) => {
    if (error.name === 'FetchError') {
      error.message = requestErrorMessage(requestErrorKind(error.statusCode), error.statusCode, error)
    }

    throw error
  })) as typeof $fetch
