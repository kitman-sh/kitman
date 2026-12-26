import { Owners, type OwnedRef, type OwnerActor } from '@kitman/application'
import { OwnerChange, OwnerMoved, SecretName, SecretRefQuery } from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import { rawQuery } from '../raw-query'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import { queriedDeployTarget } from './secret-ref'

type OwnerRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<Owners | WorkspaceAccessService>
}

const parseContext = createAuthenticatedRouteContextParser<OwnerRouteContext>()

const personOf = (actor: ActorContext) =>
  Match.value(actor).pipe(
    Match.when({ actorType: 'human' }, human => human.userId),
    Match.when({ actorType: 'delegated_agent' }, delegated => delegated.delegatedByUserId),
    Match.orElse(() => undefined)
  )

const move = (actor: ActorContext, workspaceId: string, ref: OwnedRef, change: OwnerChange) =>
  Effect.gen(function* () {
    const snapshot = yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, workspaceId)
    const userId = personOf(actor)

    const mover: OwnerActor = {
      actorType: actor.actorType,
      actorId: actor.actorId,
      ...(userId === undefined ? undefined : { userId }),
      ...(snapshot.workspaceRole === undefined ? undefined : { workspaceRole: snapshot.workspaceRole })
    }

    return yield* Owners.use(owners => owners.move({ workspaceId, ref, team: change.team, actor: mover }))
  })

const ownerRoute = {
  body: standard(OwnerChange),
  response: { 200: standardResponse(OwnerMoved) }
}

const moved =
  'Gives it to a Team, or to the Workspace when team is null. Moving to a Team takes its membership. Audited.'

export const OwnerRoutes = new Elysia({ tags: ['Owners'] })
  .patch(
    '/workspaces/:workspaceId/repo-bindings/:repoBindingId/owner',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(move(actor, params.workspaceId, { kind: 'repository', id: params.repoBindingId }, body))
    },
    {
      ...ownerRoute,
      params: standard(Schema.Struct({ workspaceId: Schema.String, repoBindingId: Schema.String })),
      detail: { description: `Moves a repository and what hangs off it. ${moved}` }
    }
  )
  .patch(
    '/workspaces/:workspaceId/memories/:memoryId/owner',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(move(actor, params.workspaceId, { kind: 'memory', id: params.memoryId }, body))
    },
    {
      ...ownerRoute,
      params: standard(Schema.Struct({ workspaceId: Schema.String, memoryId: Schema.String })),
      detail: { description: `Moves a Memory of the Workspace or a Team. ${moved}` }
    }
  )
  .patch(
    '/workspaces/:workspaceId/decisions/:decisionId/owner',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(move(actor, params.workspaceId, { kind: 'decision', id: params.decisionId }, body))
    },
    {
      ...ownerRoute,
      params: standard(Schema.Struct({ workspaceId: Schema.String, decisionId: Schema.String })),
      detail: { description: `Moves a Decision of the Workspace or a Team. ${moved}` }
    }
  )
  .patch(
    '/workspaces/:workspaceId/secrets/:name/owner',
    ({ params, query, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        move(
          actor,
          params.workspaceId,
          {
            kind: 'secret',
            name: params.name,
            ...(query.teamId === undefined ? undefined : { team: query.teamId }),
            ...queriedDeployTarget(query)
          },
          body
        )
      )
    },
    {
      ...ownerRoute,
      params: standard(Schema.Struct({ workspaceId: Schema.String, name: SecretName })),
      transform: rawQuery,
      query: standard(SecretRefQuery),
      detail: {
        description: `Moves a Team's Secret, or the Workspace's without teamId, resealed for its new owner. ${moved} Into or out of the Workspace, or one set for a Deploy Target (repoBindingId and deployTarget), takes an owner or admin.`
      }
    }
  )
