import * as RuntimeType from '@kitman/core/runtime-type'
import * as Cause from 'effect/Cause'
import * as Predicate from 'effect/Predicate'

const maxDepth = 8

/** Failures that pass with time, as the driver tags them: Postgres was out of reach, or lost a contest for a row. */
const passingReasons: ReadonlySet<unknown> = new Set([
  'ConnectionError',
  'AuthenticationError',
  'DeadlockError',
  'SerializationError',
  'LockTimeoutError',
  'StatementTimeoutError'
])

/** The auth pool runs on `pg`, whose failures to reach Postgres have no SQLSTATE: a socket's code, or only a message. */
const socketCodes: ReadonlySet<unknown> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH'
])

const lostConnection =
  /^(Connection terminated|timeout exceeded when trying to connect|timeout expired|Client has encountered a connection error|Client was closed)/

const isLostConnection = <Failure>(failure: Failure) =>
  failure instanceof Error &&
  ((Predicate.hasProperty(failure, 'code') && socketCodes.has(failure.code)) || lostConnection.test(failure.message))

export const isPostgresError = <Failure>(error: Failure): error is Failure & Error & { readonly code: string } =>
  error instanceof Error &&
  Predicate.hasProperty(error, 'severity') &&
  Predicate.hasProperty(error, 'code') &&
  RuntimeType.isString(error.code)

/** SQLSTATE class 22 is the value's fault. Classes 08, 53 and 57P are a lost connection, or Postgres short of resources or shutting down. */
const sqlStateKind = (code: string) =>
  code.startsWith('22')
    ? 'refused_data'
    : code.startsWith('08') || code.startsWith('53') || code.startsWith('57P')
      ? 'unavailable'
      : undefined

/** What a failure, however wrapped, says of the database: `unavailable` passes with time, `refused_data` never will. */
export const databaseFailureKind = <Failure>(
  failure: Failure,
  depth = 0
): 'unavailable' | 'refused_data' | undefined => {
  if (depth > maxDepth || !Predicate.isObject(failure)) return undefined

  if (Cause.isCause(failure))
    return failure.reasons
      .map(reason =>
        databaseFailureKind(
          Cause.isFailReason(reason) ? reason.error : Cause.isDieReason(reason) ? reason.defect : undefined,
          depth + 1
        )
      )
      .find(kind => kind !== undefined)

  if (Predicate.hasProperty(failure, '_tag') && passingReasons.has(failure._tag)) return 'unavailable'

  if (isPostgresError(failure)) return sqlStateKind(failure.code)

  if (isLostConnection(failure)) return 'unavailable'

  return (
    (Predicate.hasProperty(failure, 'reason') ? databaseFailureKind(failure.reason, depth + 1) : undefined) ??
    (Predicate.hasProperty(failure, 'cause') ? databaseFailureKind(failure.cause, depth + 1) : undefined)
  )
}
