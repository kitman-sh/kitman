import { ApplicationError, RelationSuggestionsService, type RelationSuggestionActor } from '@kitman/application'
import {
  RelationSuggestionAcceptInput,
  RelationSuggestionAcceptResult,
  RelationSuggestionDismissInput,
  RelationSuggestionList,
  RelationSuggestionListQuery,
  RelationSuggestionRecord
} from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import { TeamReader } from '@kitman/db/team-reader'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import { teamReaderOf, type ActorContext } from '../auth/actor-context'
import { personDeciding } from '../auth/person-deciding'
import { BadRequestError, ForbiddenError, HttpError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import { TaskRef } from './task-ref'

type RelationSuggestionRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<RelationSuggestionsService | WorkspaceAccessService>
}

const parseRouteContext = createAuthenticatedRouteContextParser<RelationSuggestionRouteContext>()

const suggestionActorOf = (actor: ActorContext): RelationSuggestionActor => {
  switch (actor.actorType) {
    case 'human':
      return { actorType: 'human', actorId: actor.actorId, userId: actor.userId }
    case 'delegated_agent':
      return {
        actorType: 'delegated_agent',
        actorId: actor.actorId,
        delegatedByUserId: actor.delegatedByUserId,
        ...(actor.inStep === true ? { inStep: true } : undefined)
      }
    case 'agent':
      return { actorType: 'agent', actorId: actor.actorId, inStep: true }
  }
}

const mapSuggestionError = (error: Error): Error => {
  if (error instanceof ApplicationError) {
    switch (error.code) {
      case 'not_found':
        return new NotFoundError(error.message)
      case 'forbidden':
        return new ForbiddenError(error.message)
      case 'invalid_relation_suggestion':
      case 'invalid_similar_input':
      case 'invalid_cursor':
        return new BadRequestError(error.message)
      case 'relation_suggestion_already_decided':
      case 'cursor_expired':
        return new HttpError(409, error.code, error.message)
    }
  }

  return error
}

const ListParams = standard(
  Schema.Struct({
    workspaceId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
    taskId: TaskRef
  })
)

const CandidateParams = standard(
  Schema.Struct({
    workspaceId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
    taskId: TaskRef,
    candidateTaskId: TaskRef
  })
)

const DismissBody = Schema.UndefinedOr(RelationSuggestionDismissInput)

export const RelationSuggestionRoutes = new Elysia({ tags: ['Tasks'] })
  .get(
    '/workspaces/:workspaceId/tasks/:taskId/suggestions',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const workspaceAccess = yield* WorkspaceAccessService
          const suggestions = yield* RelationSuggestionsService

          yield* workspaceAccess.requireWorkspaceMember(actor, params.workspaceId)

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* suggestions.list({
            workspaceId: params.workspaceId,
            taskRef: params.taskId,
            actor: suggestionActorOf(actor),
            ...(query.limit === undefined ? undefined : { limit: query.limit })
          })) as never
        }).pipe(Effect.provideService(TeamReader, teamReaderOf(actor)), Effect.mapError(mapSuggestionError))
      )
    },
    {
      params: ListParams,
      query: standard(RelationSuggestionListQuery),
      response: { 200: standardResponse(RelationSuggestionList) }
    }
  )
  .post(
    '/workspaces/:workspaceId/tasks/:taskId/suggestions/:candidateTaskId/accept',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const workspaceAccess = yield* WorkspaceAccessService
          const suggestions = yield* RelationSuggestionsService

          yield* workspaceAccess.requireWorkspaceMember(actor, params.workspaceId)
          yield* personDeciding(
            actor,
            body.personsWords,
            new ForbiddenError('Only a person or their own agent with personsWords can accept a relation suggestion.')
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* suggestions.accept({
            workspaceId: params.workspaceId,
            taskRef: params.taskId,
            candidateRef: params.candidateTaskId,
            kind: body.kind,
            actor: suggestionActorOf(actor),
            ...(body.impressionId === undefined ? undefined : { impressionId: body.impressionId })
          })) as never
        }).pipe(Effect.provideService(TeamReader, teamReaderOf(actor)), Effect.mapError(mapSuggestionError))
      )
    },
    {
      params: CandidateParams,
      body: standard(RelationSuggestionAcceptInput),
      response: { 200: standardResponse(RelationSuggestionAcceptResult) }
    }
  )
  .post(
    '/workspaces/:workspaceId/tasks/:taskId/suggestions/:candidateTaskId/dismiss',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const workspaceAccess = yield* WorkspaceAccessService
          const suggestions = yield* RelationSuggestionsService

          yield* workspaceAccess.requireWorkspaceMember(actor, params.workspaceId)
          yield* personDeciding(
            actor,
            body?.personsWords,
            new ForbiddenError('Only a person or their own agent with personsWords can dismiss a relation suggestion.')
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* suggestions.dismiss({
            workspaceId: params.workspaceId,
            taskRef: params.taskId,
            candidateRef: params.candidateTaskId,
            actor: suggestionActorOf(actor),
            ...(body?.impressionId === undefined ? undefined : { impressionId: body.impressionId })
          })) as never
        }).pipe(Effect.provideService(TeamReader, teamReaderOf(actor)), Effect.mapError(mapSuggestionError))
      )
    },
    {
      params: CandidateParams,
      body: standard(DismissBody),
      response: { 200: standardResponse(RelationSuggestionRecord) }
    }
  )
