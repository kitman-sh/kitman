import { stepCredentialAttemptId } from '@kitman/core'
import * as Effect from 'effect/Effect'
import Elysia from 'elysia'
import { errorStatus } from '../error-status'
import { InternalError } from '../http-error'
import { StepCredentialHeader } from '../routes/step-attempts'
import { RunnerService } from '../services/runner.service'
import { runForRequest, type RunEffect } from './effect'

/** The refused operation as Kitman names it: the method and the route as registered, without its version prefix. */
const operationOf = (method: string, route: string) => `${method} ${route.replace(/^\/v1(?=\/)/u, '')}`

/**
 * Records on the StepAttempt whose credential a request carries each operation the Kitman API refused it with a 403,
 * PeopleOnly or a permission refusal, so a Question that StepAttempt asks afterwards is human-only. A credential that
 * does not hold its StepAttempt's lease records nothing, and a failure to record leaves the refusal as it is.
 */
export function stepRefusalsPlugin(run: RunEffect<RunnerService>) {
  return new Elysia({ name: 'kitman/step-refusals' }).onError({ as: 'global' }, ({ error, request, route, params }) => {
    const credential = request.headers.get(StepCredentialHeader)
    const attemptId = credential === null ? undefined : stepCredentialAttemptId(credential)
    const refused = error instanceof InternalError && error.cause instanceof Error ? error.cause : error

    if (credential === null || attemptId === undefined || errorStatus(refused) !== 403) return

    // Awaited, so the StepAttempt's next Question already sees the refusal; it resolves to nothing, leaving the response to the next handler.
    return runForRequest(run, { request, route, params })(
      Effect.ignore(
        Effect.gen(function* () {
          const runner = yield* RunnerService

          if (runner.recordStepRefusal !== undefined)
            yield* runner.recordStepRefusal(attemptId, credential, operationOf(request.method, route))
        })
      )
    )
  })
}
