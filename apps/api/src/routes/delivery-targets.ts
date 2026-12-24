import { DeliveryTargets } from '@kitman/application'
import { DeliveryTargetSetting, DeliveryTargetUpdate } from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import { MissionQueries } from '@kitman/tasks/application'
import { MissionId } from '@kitman/tasks/domain'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { TeamService } from '../services/team-context.service'
import {
  requireTeamContentAccessForActor,
  requireWorkspaceOwnerOrAdminForActor,
  teamContent,
  WorkspaceAccessService
} from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type DeliveryTargetRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<DeliveryTargets | TeamService | WorkspaceAccessService | MissionQueries>
}

const parseContext = createAuthenticatedRouteContextParser<DeliveryTargetRouteContext>()

const contextOf = <Context extends object>(context: Context) => {
  const { actor, run } = routeContextCandidates(context)

  return parseContext(actor, run)
}

const WorkspaceParams = standard(Schema.Struct({ workspaceId: Schema.String }))

const TeamParams = standard(Schema.Struct({ teamId: Schema.String }))

const ProjectParams = standard(Schema.Struct({ workspaceId: Schema.String, missionId: Schema.String }))

const ProjectQuery = standard(Schema.Struct({ teamId: Schema.optionalKey(Schema.String) }))

const response = { 200: standardResponse(DeliveryTargetSetting) }

const body = standard(DeliveryTargetUpdate)

/** A Team's own target, after checking the actor may see the Team's content. */
const inTeam = <A, E, R>(actor: ActorContext, teamId: string, then: (workspaceId: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const team = yield* (yield* TeamService).get(teamId)
    yield* requireTeamContentAccessForActor(yield* WorkspaceAccessService, actor, teamContent(team))

    return yield* then(team.workspaceId)
  })

/** A Project the actor can see in a Workspace they are in. */
const inProject = <A, E, R>(
  actor: ActorContext,
  params: { readonly workspaceId: string; readonly missionId: string },
  then: () => Effect.Effect<A, E, R>
) =>
  Effect.gen(function* () {
    yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)
    yield* (yield* MissionQueries).get({ workspaceId: params.workspaceId, projectId: MissionId.make(params.missionId) })

    return yield* then()
  })

/**
 * Where delivery lands, by layer: the Workspace sets the default, a Team overrides it and a Project overrides its Team.
 * A Run of Build, Review, Conductor, Release or Land epic may override what it resolves to with its own `deliveryTarget`.
 */
export const DeliveryTargetRoutes = new Elysia({ tags: ['DeliveryTargets'] })
  .get(
    '/workspaces/:workspaceId/delivery-target',
    ({ params, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)

          return yield* (yield* DeliveryTargets).workspace(params.workspaceId)
        })
      )
    },
    { params: WorkspaceParams, response }
  )
  .put(
    '/workspaces/:workspaceId/delivery-target',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          yield* requireWorkspaceOwnerOrAdminForActor(yield* WorkspaceAccessService, actor, params.workspaceId)

          return yield* (yield* DeliveryTargets).setWorkspace(params.workspaceId, body.target)
        })
      )
    },
    { params: WorkspaceParams, body, response }
  )
  .get(
    '/teams/:teamId/delivery-target',
    ({ params, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        inTeam(actor, params.teamId, workspaceId =>
          Effect.flatMap(DeliveryTargets, targets => targets.team(workspaceId, params.teamId))
        )
      )
    },
    { params: TeamParams, response }
  )
  .put(
    '/teams/:teamId/delivery-target',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        inTeam(actor, params.teamId, workspaceId =>
          Effect.flatMap(DeliveryTargets, targets => targets.setTeam(workspaceId, params.teamId, body.target))
        )
      )
    },
    { params: TeamParams, body, response }
  )
  .get(
    '/workspaces/:workspaceId/missions/:missionId/delivery-target',
    ({ params, query, ...context }) => {
      const { actor, run } = contextOf(context)

      const teamId = query.teamId

      const resolve = () =>
        Effect.flatMap(DeliveryTargets, targets => targets.mission(params.workspaceId, params.missionId, teamId))

      return run(
        inProject(actor, params, () =>
          teamId === undefined
            ? resolve()
            : inTeam(actor, teamId, workspaceId =>
                workspaceId === params.workspaceId ? resolve() : Effect.fail(new NotFoundError('Team not found'))
              )
        )
      )
    },
    { params: ProjectParams, query: ProjectQuery, response }
  )
  .put(
    '/workspaces/:workspaceId/missions/:missionId/delivery-target',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        inProject(actor, params, () =>
          Effect.flatMap(DeliveryTargets, targets =>
            targets.setMission(params.workspaceId, params.missionId, body.target)
          )
        )
      )
    },
    { params: ProjectParams, body, response }
  )
