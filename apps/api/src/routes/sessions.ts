import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import {
  Session,
  SessionCreate,
  SessionEnd,
  SessionList,
  SessionUpdate,
  SessionUpdateCreate,
  SessionUpdateList
} from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import { SessionService } from '../services/session.service'

type SessionRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<SessionService>
}

const parseSessionRouteContext = createAuthenticatedRouteContextParser<SessionRouteContext>()

export const SessionRoutes = new Elysia({ tags: ['Sessions'] })
  .use(
    new Elysia({ prefix: '/tasks/:taskId/sessions' })
      .post(
        '/',
        ({ params, body, ...context }) => {
          const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
          const { actor, run } = parseSessionRouteContext(actorCandidate, runCandidate)

          return run(
            Effect.gen(function* () {
              const service = yield* SessionService

              return yield* service.create(actor, params.taskId, body)
            })
          )
        },
        {
          params: standard(Schema.Struct({ taskId: Schema.String })),
          body: standard(SessionCreate),
          response: { 200: standardResponse(Session) }
        }
      )
      .get(
        '/',
        ({ params, ...context }) => {
          const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
          const { actor, run } = parseSessionRouteContext(actorCandidate, runCandidate)

          return run(
            Effect.gen(function* () {
              const service = yield* SessionService

              return yield* service.list(actor, params.taskId)
            })
          )
        },
        {
          params: standard(Schema.Struct({ taskId: Schema.String })),
          response: { 200: standardResponse(SessionList) }
        }
      )
  )
  .get(
    '/sessions/:sessionId/updates',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseSessionRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* SessionService

          return yield* service.listUpdates(actor, params.sessionId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ sessionId: Schema.String })),
      response: { 200: standardResponse(SessionUpdateList) }
    }
  )
  .post(
    '/sessions/:sessionId/updates',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseSessionRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* SessionService

          return yield* service.recordUpdate(actor, params.sessionId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ sessionId: Schema.String })),
      body: standard(SessionUpdateCreate),
      response: { 200: standardResponse(SessionUpdate) }
    }
  )
  .post(
    '/sessions/:sessionId/end',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseSessionRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* SessionService

          return yield* service.end(actor, params.sessionId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ sessionId: Schema.String })),
      body: standard(SessionEnd),
      response: { 200: standardResponse(Session) }
    }
  )
