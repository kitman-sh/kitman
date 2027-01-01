import {
  buildChoiceExplanation,
  KitmanDb,
  readChoiceExplanationMetadata,
  readChoiceExplanationRow
} from '@kitman/application'
import { ChoiceExplainResponse } from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import { teamReaderOf, type ActorContext } from '../auth/actor-context'
import { ForbiddenError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { ForgeContentAccess } from '../services/forge-content-access.service'
import { requireTeamContentAccessForActor, WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type ChoiceRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<KitmanDb | WorkspaceAccessService | ForgeContentAccess>
}

const parseChoiceRouteContext = createAuthenticatedRouteContextParser<ChoiceRouteContext>()

const notFound = () => new NotFoundError('StepAttempt not found')

/** Explains why a StepAttempt ran on its Harness, model and effort. */
export const ChoiceRoutes = new Elysia({ prefix: '/choices', tags: ['Choices'] }).get(
  '/:attemptId/explain',
  ({ params, ...context }) => {
    const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
    const { actor, run } = parseChoiceRouteContext(actorCandidate, runCandidate)

    return run(
      Effect.gen(function* () {
        const reader = teamReaderOf(actor)
        const row = yield* KitmanDb.use(db => readChoiceExplanationRow(db, reader, params.attemptId))

        if (row === undefined) return yield* notFound()

        yield* requireTeamContentAccessForActor(yield* WorkspaceAccessService, actor, {
          workspaceId: row.workspaceId,
          teamId: row.teamId
        }).pipe(
          Effect.catchIf(
            error => error instanceof ForbiddenError,
            () => Effect.fail(notFound())
          )
        )

        const forgeContent = yield* ForgeContentAccess
        const contentTeamId = row.taskTeamId ?? row.teamId

        const canReadTask = yield* forgeContent.readable(actor, {
          workspaceId: row.workspaceId,
          ...(contentTeamId === null ? undefined : { teamId: contentTeamId })
        })

        const forgeContentReadable =
          canReadTask &&
          (row.taskTeamId === null || row.taskTeamId === undefined || row.taskTeamId === row.teamId
            ? true
            : yield* forgeContent.readable(actor, {
                workspaceId: row.workspaceId,
                ...(row.teamId === null ? undefined : { teamId: row.teamId })
              }))

        const metadata =
          row.choiceRecordJson === null ? undefined : yield* KitmanDb.use(db => readChoiceExplanationMetadata(db, row))

        return yield* buildChoiceExplanation(row, { forgeContentReadable, ...metadata })
      })
    )
  },
  {
    params: standard(Schema.Struct({ attemptId: Schema.String })),
    response: { 200: standardResponse(ChoiceExplainResponse) },
    detail: {
      description:
        "Explains why a StepAttempt ran on its Harness, model and effort in ordered sections (launched, candidates, skipped, or no_record for attempts before Choice Records), together with its immutable Choice Record and any reported model. Returns not-found if the caller may not read the attempt's Run."
    }
  }
)
