import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import {
  TeamEmbedder,
  TeamEmbedderSet,
  Workspace,
  WorkspaceAgentFeedback,
  WorkspaceAgentFeedbackSet,
  WorkspaceCreate,
  WorkspaceDelete,
  WorkspaceDeleteResult,
  WorkspaceEmbedder,
  WorkspaceEmbedderFailed,
  WorkspaceEmbedderRetryInput,
  WorkspaceEmbedderRetryResult,
  WorkspaceEmbedderSet,
  WorkspaceEmbedderStatus,
  WorkspaceEmbedderUsage,
  WorkspaceEmbedderUsageQuery,
  WorkspaceList,
  WorkspaceModelRouting,
  WorkspaceModelRoutingQuery,
  WorkspaceSetup,
  WorkspaceUpdate
} from '@kitman/core'
import {
  FeedbackBugPrepare,
  FeedbackBugSend,
  FeedbackConfirmQuestion,
  FeedbackConfirmRequest,
  PreparedBug,
  FeedbackDraft,
  FeedbackDraftDiscarded,
  FeedbackDraftEdit,
  FeedbackBlock,
  FeedbackBlocker,
  FeedbackDraftIdea,
  FeedbackDraftList,
  FeedbackDraftListQuery,
  FeedbackPreview,
  FeedbackPreviewRequest,
  FeedbackReceipt,
  FeedbackSend,
  SentFeedback,
  SentFeedbackList,
  SentFeedbackListQuery
} from '@kitman/core/kitman-feedback'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import { InternalError } from '../http-error'
import { loggedFailure } from '../logged-failure'
import { RunnerService } from '../services/runner.service'
import { WorkspaceService } from '../services/workspace.service'
import { KitmanFeedbackService } from '../services/kitman-feedback.service'
import type { WorkspaceAccessService } from '../services/workspace-access.service'
import { WorkspaceSetupService } from '../services/workspace-setup.service'

type WorkspaceRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<WorkspaceService | WorkspaceAccessService | WorkspaceSetupService | KitmanFeedbackService>
}

const parseWorkspaceRouteContext = createAuthenticatedRouteContextParser<WorkspaceRouteContext>()

export const WorkspaceRoutes = new Elysia({ prefix: '/workspaces', tags: ['Workspaces'] })
  .get(
    '/',
    context => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* WorkspaceService

          return yield* service.list(actor)
        })
      )
    },
    { response: { 200: standardResponse(WorkspaceList) } }
  )
  .post(
    '/',
    ({ body, request, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* WorkspaceService

          return yield* service.create(actor, body, request.headers)
        })
      )
    },
    { body: standard(WorkspaceCreate), response: { 200: standardResponse(Workspace) } }
  )
  .get(
    '/:workspaceId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* WorkspaceService

          return yield* service.get(actor, params.workspaceId)
        })
      )
    },
    { params: standard(Schema.Struct({ workspaceId: Schema.String })), response: { 200: standardResponse(Workspace) } }
  )
  .get(
    '/:workspaceId/model-routing',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* WorkspaceService

          if (service.modelRouting === undefined)
            return yield* new InternalError({ message: 'Workspace model routing is unavailable' })

          return yield* service.modelRouting(actor, params.workspaceId, query)
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      query: standard(WorkspaceModelRoutingQuery),
      response: { 200: standardResponse(WorkspaceModelRouting) }
    }
  )
  .get(
    '/:workspaceId/setup',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* WorkspaceSetupService

          return yield* service.get(actor, params.workspaceId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(WorkspaceSetup) }
    }
  )
  .post(
    '/:workspaceId/setup/onboarding-seen',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* WorkspaceSetupService

          return yield* service.markOnboardingSeen(actor, params.workspaceId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(WorkspaceSetup) }
    }
  )
  .patch(
    '/:workspaceId',
    ({ body, params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* WorkspaceService
          const workspace = yield* service.update(actor, params.workspaceId, body)
          const runners = yield* Effect.serviceOption(RunnerService)

          if (body.releaseChannel !== undefined && Option.isSome(runners) && runners.value.offerChannelUpdates)
            yield* runners.value
              .offerChannelUpdates(workspace.id)
              .pipe(Effect.catch(error => Effect.logWarning('runner_channel_offer_failed', loggedFailure(error))))

          return workspace
        })
      )
    },
    {
      body: standard(WorkspaceUpdate),
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(Workspace) }
    }
  )
  .get(
    '/:workspaceId/feedback/agents',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* WorkspaceService

          return yield* service.agentFeedback(actor, params.workspaceId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(WorkspaceAgentFeedback) }
    }
  )
  .post(
    '/:workspaceId/feedback/preview',
    ({ body, params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const feedback = yield* KitmanFeedbackService

          return yield* feedback.preview(actor, params.workspaceId, body)
        })
      )
    },
    {
      body: standard(FeedbackPreviewRequest),
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(FeedbackPreview) }
    }
  )
  .post(
    '/:workspaceId/feedback',
    ({ body, params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const feedback = yield* KitmanFeedbackService

          return yield* feedback.send(actor, params.workspaceId, body)
        })
      )
    },
    {
      body: standard(FeedbackSend),
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(FeedbackReceipt) }
    }
  )
  .get(
    '/:workspaceId/feedback',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(Effect.flatMap(KitmanFeedbackService, feedback => feedback.list(actor, params.workspaceId, query)))
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      query: standard(SentFeedbackListQuery),
      response: { 200: standardResponse(SentFeedbackList) }
    }
  )
  .post(
    '/:workspaceId/feedback/drafts',
    ({ body, params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(Effect.flatMap(KitmanFeedbackService, feedback => feedback.draftIdea(actor, params.workspaceId, body)))
    },
    {
      body: standard(FeedbackDraftIdea),
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(FeedbackDraft) }
    }
  )
  .post(
    '/:workspaceId/feedback/bugs/prepared',
    ({ body, params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.flatMap(KitmanFeedbackService, feedback => feedback.prepareBug(actor, params.workspaceId, body))
      )
    },
    {
      body: standard(FeedbackBugPrepare),
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(PreparedBug) }
    }
  )
  .post(
    '/:workspaceId/feedback/bugs/prepared/:draftId/question',
    ({ body, params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.flatMap(KitmanFeedbackService, feedback =>
          feedback.confirmQuestion(actor, params.workspaceId, params.draftId, body)
        )
      )
    },
    {
      body: standard(FeedbackConfirmRequest),
      params: standard(Schema.Struct({ workspaceId: Schema.String, draftId: Schema.String })),
      response: { 200: standardResponse(FeedbackConfirmQuestion) }
    }
  )
  .get(
    '/:workspaceId/feedback/drafts',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(Effect.flatMap(KitmanFeedbackService, feedback => feedback.drafts(actor, params.workspaceId, query)))
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      query: standard(FeedbackDraftListQuery),
      response: { 200: standardResponse(FeedbackDraftList) }
    }
  )
  .patch(
    '/:workspaceId/feedback/drafts/:draftId',
    ({ body, params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.flatMap(KitmanFeedbackService, feedback =>
          feedback.editDraft(actor, params.workspaceId, params.draftId, body)
        )
      )
    },
    {
      body: standard(FeedbackDraftEdit),
      params: standard(Schema.Struct({ workspaceId: Schema.String, draftId: Schema.String })),
      response: { 200: standardResponse(FeedbackDraft) }
    }
  )
  .delete(
    '/:workspaceId/feedback/drafts/:draftId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.flatMap(KitmanFeedbackService, feedback =>
          Effect.as(feedback.discardDraft(actor, params.workspaceId, params.draftId), { discarded: true as const })
        )
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, draftId: Schema.String })),
      response: { 200: standardResponse(FeedbackDraftDiscarded) }
    }
  )
  .post(
    '/:workspaceId/feedback/:feedbackId/blockers',
    ({ body, params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.flatMap(KitmanFeedbackService, feedback =>
          feedback.block(actor, params.workspaceId, params.feedbackId, body)
        )
      )
    },
    {
      body: standard(FeedbackBlock),
      params: standard(Schema.Struct({ workspaceId: Schema.String, feedbackId: Schema.String })),
      response: { 200: standardResponse(FeedbackBlocker) }
    }
  )
  .get(
    '/:workspaceId/feedback/:feedbackId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.flatMap(KitmanFeedbackService, feedback => feedback.get(actor, params.workspaceId, params.feedbackId))
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, feedbackId: Schema.String })),
      response: { 200: standardResponse(SentFeedback) }
    }
  )
  .post(
    '/:workspaceId/feedback/bugs',
    ({ body, params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const feedback = yield* KitmanFeedbackService

          return yield* feedback.sendBug(actor, params.workspaceId, body)
        })
      )
    },
    {
      body: standard(FeedbackBugSend),
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(FeedbackReceipt) }
    }
  )
  .put(
    '/:workspaceId/feedback/agents',
    ({ body, params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* WorkspaceService

          return yield* service.setAgentFeedback(actor, params.workspaceId, body)
        })
      )
    },
    {
      body: standard(WorkspaceAgentFeedbackSet),
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(WorkspaceAgentFeedback) }
    }
  )
  .get(
    '/:workspaceId/embedder',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* WorkspaceService

          if (service.embedder === undefined)
            return yield* new InternalError({ message: 'Workspace Embedder setting is unavailable' })

          return yield* service.embedder(actor, params.workspaceId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(WorkspaceEmbedder) }
    }
  )
  .get(
    '/:workspaceId/embedder/status',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* WorkspaceService

          if (service.embedderStatus === undefined)
            return yield* new InternalError({ message: 'Workspace Embedder status is unavailable' })

          return yield* service.embedderStatus(actor, params.workspaceId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(WorkspaceEmbedderStatus) }
    }
  )
  .get(
    '/:workspaceId/embedder/usage',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* WorkspaceService

          if (service.embedderUsage === undefined)
            return yield* new InternalError({ message: 'Workspace Embedder usage is unavailable' })

          return yield* service.embedderUsage(actor, params.workspaceId, query)
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      query: standard(WorkspaceEmbedderUsageQuery),
      response: { 200: standardResponse(WorkspaceEmbedderUsage) }
    }
  )
  .get(
    '/:workspaceId/embedder/failed',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* WorkspaceService

          if (service.embedderFailed === undefined)
            return yield* new InternalError({ message: 'Workspace Embedder failed sources are unavailable' })

          return yield* service.embedderFailed(actor, params.workspaceId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(WorkspaceEmbedderFailed) }
    }
  )
  .post(
    '/:workspaceId/embedder/retry',
    ({ body, params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* WorkspaceService

          if (service.retryEmbedder === undefined)
            return yield* new InternalError({ message: 'Workspace Embedder retry is unavailable' })

          return yield* service.retryEmbedder(actor, params.workspaceId, body)
        })
      )
    },
    {
      body: standard(WorkspaceEmbedderRetryInput),
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(WorkspaceEmbedderRetryResult) }
    }
  )
  .put(
    '/:workspaceId/embedder',
    ({ body, params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* WorkspaceService

          if (service.setEmbedder === undefined)
            return yield* new InternalError({ message: 'Workspace Embedder setting is unavailable' })

          return yield* service.setEmbedder(actor, params.workspaceId, body)
        })
      )
    },
    {
      body: standard(WorkspaceEmbedderSet),
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(WorkspaceEmbedder) }
    }
  )
  .get(
    '/:workspaceId/teams/:teamId/embedder',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* WorkspaceService

          if (service.teamEmbedder === undefined)
            return yield* new InternalError({ message: 'Team Embedder setting is unavailable' })

          return yield* service.teamEmbedder(actor, params.workspaceId, params.teamId)
        })
      )
    },
    {
      tags: ['Teams'],
      params: standard(Schema.Struct({ workspaceId: Schema.String, teamId: Schema.String })),
      response: { 200: standardResponse(TeamEmbedder) }
    }
  )
  .put(
    '/:workspaceId/teams/:teamId/embedder',
    ({ body, params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* WorkspaceService

          if (service.setTeamEmbedder === undefined)
            return yield* new InternalError({ message: 'Team Embedder setting is unavailable' })

          return yield* service.setTeamEmbedder(actor, params.workspaceId, params.teamId, body)
        })
      )
    },
    {
      tags: ['Teams'],
      body: standard(TeamEmbedderSet),
      params: standard(Schema.Struct({ workspaceId: Schema.String, teamId: Schema.String })),
      response: { 200: standardResponse(TeamEmbedder) }
    }
  )
  .delete(
    '/:workspaceId',
    ({ body, params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* WorkspaceService

          return yield* service.delete(actor, params.workspaceId, body)
        })
      )
    },
    {
      body: standard(WorkspaceDelete),
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(WorkspaceDeleteResult) }
    }
  )
  .post(
    '/:workspaceId/use',
    ({ params, request, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseWorkspaceRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* Effect.gen(function* () {
            const service = yield* WorkspaceService

            yield* service.setActive(actor, params.workspaceId, request.headers)
          })

          return { ok: true }
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(Schema.Struct({ ok: Schema.Boolean })) }
    }
  )
