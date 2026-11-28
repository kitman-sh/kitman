import { TranscriptStore } from '@kitman/application'
import { TranscriptPage, TranscriptRetention, TranscriptSearchQuery, TranscriptSearchResult } from '@kitman/core'
import { Numeric, standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { ForgeContentAccess } from '../services/forge-content-access.service'
import { RunService } from '../services/run.service'
import { requireWorkspaceOwnerOrAdminForActor, WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type TranscriptRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<RunService | WorkspaceAccessService | ForgeContentAccess | TranscriptStore>
}

const parseTranscriptRouteContext = createAuthenticatedRouteContextParser<TranscriptRouteContext>()

const WorkspaceParams = standard(Schema.Struct({ workspaceId: Schema.String }))

export const TranscriptRoutes = new Elysia({ tags: ['Transcripts'] })
  .get(
    '/runs/:runId/step-attempts/:stepAttemptId/transcript',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTranscriptRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const found = yield* (yield* RunService).get(params.runId)
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, found.workspaceId)

          if (!(yield* (yield* ForgeContentAccess).readable(actor, found)))
            return yield* new ForbiddenError(
              "Reading a Transcript needs access to the content of its Run's repositories"
            )

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* (yield* TranscriptStore).page({
            runId: found.id,
            stepAttemptId: params.stepAttemptId,
            ...query
          })) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String, stepAttemptId: Schema.String })),
      query: standard(
        Schema.Struct({
          after: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(0))),
          before: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1))),
          limit: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)))
        })
      ),
      response: { 200: standardResponse(TranscriptPage) }
    }
  )
  .get(
    '/workspaces/:workspaceId/transcripts/search',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTranscriptRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)
          const access = yield* ForgeContentAccess

          return yield* (yield* TranscriptStore).search({
            workspaceId: params.workspaceId,
            query: query.q,
            ...(query.limit === undefined ? undefined : { limit: query.limit }),
            readable: scope => access.readable(actor, { workspaceId: params.workspaceId, ...scope })
          })
        })
      )
    },
    {
      params: WorkspaceParams,
      query: standard(TranscriptSearchQuery),
      response: { 200: standardResponse(TranscriptSearchResult) }
    }
  )
  .get(
    '/workspaces/:workspaceId/transcript-retention',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTranscriptRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)

          return yield* (yield* TranscriptStore).retention(params.workspaceId)
        })
      )
    },
    { params: WorkspaceParams, response: { 200: standardResponse(TranscriptRetention) } }
  )
  .put(
    '/workspaces/:workspaceId/transcript-retention',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTranscriptRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* requireWorkspaceOwnerOrAdminForActor(yield* WorkspaceAccessService, actor, params.workspaceId)

          return yield* (yield* TranscriptStore).setRetention(params.workspaceId, body.days)
        })
      )
    },
    {
      params: WorkspaceParams,
      body: standard(TranscriptRetention),
      response: { 200: standardResponse(TranscriptRetention) }
    }
  )
