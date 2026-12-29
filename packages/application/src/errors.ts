import type { RunClosure } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'

export class ApplicationError extends Data.TaggedError('ApplicationError')<{
  readonly code: string
  readonly message: string
}> {
  constructor(code: string, message: string) {
    super({ code, message })
  }
}

export class ApplicationNotFoundError extends ApplicationError {
  constructor(message = 'Not found') {
    super('not_found', message)
  }
}

/** A merge, tag or deploy in a Mission that nobody approved and no live delivery grant covers. */
export class DeliveryGrantRequired extends Data.TaggedError('DeliveryGrantRequired')<{
  readonly message: string
  /** An earlier attempt of the same Step acted, or may have: look before recording that this one did not. */
  readonly acted: boolean
}> {
  readonly code = 'DeliveryGrantRequired'
}

/** A closed Run takes no more resumes, answers or steers; a new Run does the work instead. */
export class RunClosedError extends ApplicationError {
  readonly closure: RunClosure

  constructor(closure: RunClosure) {
    super(
      'run_closed',
      `The Run was closed as ${closure.kind} by ${closure.closedByUserId} at ${closure.closedAt}${closure.reason === undefined ? '' : `: ${closure.reason}`}`
    )
    this.closure = closure
  }
}

export const refuseClosed = (run: { readonly latestClosureJson: RunClosure | null }) =>
  run.latestClosureJson === null ? Effect.void : Effect.fail(new RunClosedError(run.latestClosureJson))

/** Maps a value thrown by a synchronous domain validator to an ApplicationError, keeping its code when it has one. */
export function toApplicationError(fallbackCode: string) {
  return <Cause>(cause: Cause): ApplicationError => {
    if (cause instanceof ApplicationError) return cause

    if (!(cause instanceof Error)) return new ApplicationError(fallbackCode, 'Unexpected failure')

    return new ApplicationError(
      'code' in cause && RuntimeType.isString(cause.code) ? cause.code : fallbackCode,
      cause.message
    )
  }
}
