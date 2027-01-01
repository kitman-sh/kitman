import { ApplicationNotFoundError, KitmanDb, listReviewFindings } from '@kitman/application'
import { ReviewFindingList } from '@kitman/core'
import { isWholeNumber, Numeric, standard, standardResponse } from '@kitman/core/schema'
import { TeamReader } from '@kitman/db/team-reader'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import { teamReaderOf, type ActorContext } from '../auth/actor-context'
import { BadRequestError, ForbiddenError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { rawQuery } from '../raw-query'
import { ChangeRequestService } from '../services/change-request.service'
import { RunService } from '../services/run.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type FindingRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<KitmanDb | RunService | ChangeRequestService | WorkspaceAccessService>
}

const parseFindingRouteContext = createAuthenticatedRouteContextParser<FindingRouteContext>()

const isHidden = (cause: Cause.Cause<Error>) => {
  const error = Cause.squash(cause)

  return error instanceof ForbiddenError || error instanceof NotFoundError || error instanceof ApplicationNotFoundError
}

const hidden = <A, R>(message: string, effect: Effect.Effect<A, Error, R>) =>
  Effect.catchCauseIf(effect, isHidden, () => Effect.fail(new NotFoundError(message)))

const FindingsListQuery = Schema.Struct({
  runId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  changeRequestId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  limit: Schema.optionalKey(
    Numeric.check(isWholeNumber, Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))
  )
})

export const FindingRoutes = new Elysia({ tags: ['Findings'] }).get(
  '/findings',
  ({ query, ...context }) => {
    const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
    const { actor, run } = parseFindingRouteContext(actorCandidate, runCandidate)

    return run(
      Effect.gen(function* () {
        const { runId, changeRequestId, cursor, limit } = query
        const hasRun = runId !== undefined
        const hasCr = changeRequestId !== undefined

        if (hasRun === hasCr) return yield* new BadRequestError('Provide exactly one of runId or changeRequestId')

        const reader = teamReaderOf(actor)
        const db = yield* KitmanDb

        if (runId !== undefined) {
          const found = yield* hidden(
            'Run not found',
            Effect.gen(function* () {
              const target = yield* (yield* RunService).get(runId)
              yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, target.workspaceId)

              return target
            }).pipe(Effect.provideService(TeamReader, reader))
          )

          return yield* listReviewFindings(db, {
            workspaceId: found.workspaceId,
            runId: found.id,
            ...(cursor === undefined ? undefined : { cursor }),
            ...(limit === undefined ? undefined : { limit }),
            reader
          })
        }

        if (changeRequestId === undefined)
          return yield* new BadRequestError('Provide exactly one of runId or changeRequestId')

        const changeRequest = yield* hidden(
          'ChangeRequest not found',
          (yield* ChangeRequestService).get(actor, changeRequestId)
        )

        return yield* listReviewFindings(db, {
          workspaceId: changeRequest.workspaceId,
          changeRequestId: changeRequest.id,
          ...(cursor === undefined ? undefined : { cursor }),
          ...(limit === undefined ? undefined : { limit }),
          reader
        })
      })
    )
  },
  {
    transform: rawQuery,
    query: standard(FindingsListQuery),
    response: { 200: standardResponse(ReviewFindingList) }
  }
)
