import * as RuntimeType from '@kitman/core/runtime-type'
import * as Cause from 'effect/Cause'
import * as Predicate from 'effect/Predicate'
import { isPostgresError } from './database-failure'

const maxDepth = 8

/** Drizzle's query errors end their message with every bound value; everything after that marker is data. */
export const withoutParams = (text: string) => text.replace(/\nparams: [\s\S]*$/, '\nparams: left out')

/** A data exception's message can quote the refused value; `detail` and `where` always may, so neither is read. */
const postgresFailure = (error: Error & { readonly code: string }) => {
  const message = error.code.startsWith('22') ? error.message.replace(/".*"/s, '"…"') : error.message

  const fields = (['table', 'column', 'constraint', 'routine'] as const).flatMap(field => {
    const value = Predicate.hasProperty(error, field) ? error[field] : undefined

    return RuntimeType.isString(value) ? [`${field}=${value}`] : []
  })

  return [`Postgres ${error.code}: ${message}`, ...fields].join(' ')
}

/** Read from after the message, which the stack repeats and whose params can look like frames. */
const frames = ({ message, stack = '' }: Error) => {
  const end = message === '' ? 0 : stack.lastIndexOf(message)

  return end < 0
    ? []
    : stack
        .slice(end + message.length)
        .split('\n')
        .filter(line => /^\s+at /.test(line))
}

/** Names the fields of a failure that is no Error, not their values. */
const unexpectedFailure = <Failure>(failure: Failure) => {
  const message =
    Predicate.hasProperty(failure, 'message') && RuntimeType.isString(failure.message) ? failure.message : undefined

  return [
    'A failure that is no Error',
    ...(Predicate.isObject(failure) ? [`with fields ${Object.keys(failure).join(', ')}`] : []),
    ...(message === undefined ? [] : [withoutParams(message)])
  ].join(' ')
}

/** `toApiError` and `SqlError` take their message from what they wrap. */
const repeatsItsCause = (error: Error) =>
  error.cause instanceof Error && withoutParams(error.cause.message) === withoutParams(error.message)

const lines = <Failure>(failure: Failure, depth: number, outermost: boolean): readonly string[] => {
  if (RuntimeType.isString(failure)) return [withoutParams(failure)]

  if (depth > maxDepth || (Predicate.isNullish(failure) && !outermost)) return []

  if (Cause.isCause(failure))
    return failure.reasons.flatMap(reason =>
      Cause.isFailReason(reason)
        ? lines(reason.error, depth + 1, outermost)
        : Cause.isDieReason(reason)
          ? lines(reason.defect, depth + 1, outermost)
          : ['Interrupted']
    )

  if (isPostgresError(failure)) return [postgresFailure(failure)]

  const below = Predicate.isObject(failure)
    ? [
        ...(Predicate.hasProperty(failure, 'reason') ? lines(failure.reason, depth + 1, false) : []),
        ...(Predicate.hasProperty(failure, 'cause') ? lines(failure.cause, depth + 1, false) : [])
      ]
    : []

  if (failure instanceof Error)
    return [
      repeatsItsCause(failure) ? failure.name : `${failure.name}: ${withoutParams(failure.message)}`,
      ...frames(failure),
      ...below
    ]

  return below.length > 0 ? below : [unexpectedFailure(failure)]
}

/**
 * A failure and everything under it for the API's own log, with no bound query values. Each line appears once: a
 * `SqlError`'s `cause` is its `reason`, and an error shares the frames of the one it wraps.
 */
export const loggedFailure = <Failure>(failure: Failure) =>
  [...new Set(lines(failure, 0, true).flatMap(line => line.split('\n')))].join('\n')
