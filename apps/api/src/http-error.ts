import { ApplicationError } from '@kitman/application'
import * as Data from 'effect/Data'
import { withoutParams } from './logged-failure'

export class HttpError extends Data.Error<{
  readonly status: number
  readonly code: string
  readonly message: string
}> {
  constructor(status: number, code: string, message: string) {
    super({ status, code, message })
  }
}

/** An unexpected failure; `cause` keeps the original error so the HTTP layer can still classify it. */
export class InternalError extends Data.TaggedError('InternalError')<{
  readonly message: string
  readonly cause?: unknown
}> {}

/** Keeps HTTP, application and internal errors; wraps anything else in an InternalError, whose message has no query values. */
export function toApiError<Cause>(cause: Cause): HttpError | ApplicationError | InternalError {
  if (cause instanceof HttpError || cause instanceof ApplicationError || cause instanceof InternalError) return cause

  return new InternalError({ message: withoutParams(cause instanceof Error ? cause.message : String(cause)), cause })
}

type OperationalErrorDetails = {
  readonly capability?: string
}

export class OperationalHttpError extends HttpError {
  readonly contractVersion = 'run.v1' as const
  readonly retryable: boolean
  readonly details: OperationalErrorDetails | undefined

  constructor(
    status: number,
    code: string,
    message: string,
    options: { readonly retryable?: boolean; readonly details?: OperationalErrorDetails } = {}
  ) {
    super(status, code, message)
    this.retryable = options.retryable ?? false
    this.details = options.details
  }
}

export class NotFoundError extends HttpError {
  constructor(message = 'Not found') {
    super(404, 'not_found', message)
  }
}

export class ForbiddenError extends HttpError {
  constructor(message = 'Forbidden') {
    super(403, 'forbidden', message)
  }
}

export class BadRequestError extends HttpError {
  constructor(message = 'Bad request') {
    super(400, 'bad_request', message)
  }
}

export class ConflictError extends HttpError {
  constructor(message = 'Conflict') {
    super(409, 'conflict', message)
  }
}

export function isHttpError<ErrorType>(error: ErrorType): error is ErrorType & HttpError {
  return error instanceof HttpError
}
