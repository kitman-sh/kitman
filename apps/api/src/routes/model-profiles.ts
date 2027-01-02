import {
  createModelProfile,
  deleteModelProfile,
  KitmanDb,
  listModelProfiles,
  modelProfileHistory,
  restoreModelProfile,
  showModelProfile,
  updateModelProfile
} from '@kitman/application'
import {
  ModelProfile,
  ModelProfileCreate,
  ModelProfileDeleted,
  ModelProfileHistory,
  ModelProfileList,
  ModelProfileName,
  ModelProfileQuery,
  ModelProfileRestore,
  ModelProfileSaved,
  ModelProfileUpdate,
  type ModelProfileOwner
} from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { rawQuery } from '../raw-query'
import { TeamService } from '../services/team-context.service'
import {
  requireTeamContentAccessForActor,
  requireWorkspaceOwnerOrAdminForActor,
  teamContent,
  WorkspaceAccessService
} from '../services/workspace-access.service'
import { requesterOf } from './loops'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type ModelProfileRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<KitmanDb | TeamService | WorkspaceAccessService>
}

const parseContext = createAuthenticatedRouteContextParser<ModelProfileRouteContext>()

const contextOf = <Context extends object>(context: Context) => {
  const { actor, run } = routeContextCandidates(context)

  return parseContext(actor, run)
}

const workspaceParams = standard(Schema.Struct({ workspaceId: Schema.String }))

const nameParams = standard(Schema.Struct({ workspaceId: Schema.String, name: ModelProfileName }))

/**
 * Checks access to a Model Profile's Owner using the same rules as Loop Input Defaults (ADR-0076):
 * - Editors of a Workspace Profile must be a Workspace owner or admin.
 * - Readers of a Workspace Profile must be a Workspace member.
 * - Team Profiles require Team content access; non-members of a private Team get 404.
 */
const requireOwnerAccess = (
  actor: ActorContext,
  owner: { readonly workspaceId: string; readonly teamId?: string | undefined },
  change: boolean
) =>
  Effect.gen(function* () {
    const access = yield* WorkspaceAccessService

    if (change && owner.teamId === undefined)
      yield* requireWorkspaceOwnerOrAdminForActor(access, actor, owner.workspaceId)
    else yield* access.requireWorkspaceMember(actor, owner.workspaceId)

    if (owner.teamId === undefined) return { workspaceId: owner.workspaceId } satisfies ModelProfileOwner
    const team = yield* (yield* TeamService).get(owner.teamId, owner.workspaceId)

    if (team.workspaceId !== owner.workspaceId) return yield* new NotFoundError('Team not found')
    yield* requireTeamContentAccessForActor(access, actor, teamContent(team))

    return { workspaceId: owner.workspaceId, teamId: team.id } satisfies ModelProfileOwner
  })

/**
 * Model Profiles: named Harness, model and optional effort per Workspace or Team, with immutable revisions (ADR-0145).
 */
export const ModelProfileRoutes = new Elysia({ tags: ['Model profiles'] })
  .get(
    '/workspaces/:workspaceId/model-profiles',
    ({ params, query, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(query.teamId === undefined ? undefined : { teamId: query.teamId }) },
            false
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db => listModelProfiles(db, owner))) as never
        })
      )
    },
    {
      params: workspaceParams,
      transform: rawQuery,
      query: standard(ModelProfileQuery),
      response: { 200: standardResponse(ModelProfileList) },
      detail: {
        description:
          'Lists active Model Profiles for the Workspace, or with teamId the effective Profiles for that Team where Team Profiles shadow Workspace Profiles of the same name.'
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/model-profiles',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person creates Model Profiles')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(body.teamId === undefined ? undefined : { teamId: body.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            createModelProfile(db, owner, {
              name: body.name,
              harness: body.harness,
              model: body.model,
              ...(body.effort === undefined ? undefined : { effort: body.effort }),
              ...(body.contextWindow === undefined ? undefined : { contextWindow: body.contextWindow }),
              userId
            })
          )) as never
        })
      )
    },
    {
      params: workspaceParams,
      body: standard(ModelProfileCreate),
      response: { 200: standardResponse(ModelProfileSaved) },
      detail: {
        description:
          'Creates a named Model Profile for the Workspace or Team, writes an immutable revision, and validates the launch model against online Runners eligible for the Owner. Unknown Harnesses are refused; unverified models are saved with warnings.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/model-profiles/:name',
    ({ params, query, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(query.teamId === undefined ? undefined : { teamId: query.teamId }) },
            false
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db => showModelProfile(db, owner, params.name))) as never
        })
      )
    },
    {
      params: nameParams,
      transform: rawQuery,
      query: standard(ModelProfileQuery),
      response: { 200: standardResponse(ModelProfile) },
      detail: {
        description:
          'Shows an active Model Profile by name. With teamId, a Team Profile shadows a Workspace Profile of the same name.'
      }
    }
  )
  .patch(
    '/workspaces/:workspaceId/model-profiles/:name',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person updates Model Profiles')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(body.teamId === undefined ? undefined : { teamId: body.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            updateModelProfile(db, owner, params.name, {
              ...(body.harness === undefined ? undefined : { harness: body.harness }),
              ...(body.model === undefined ? undefined : { model: body.model }),
              ...(body.effort === undefined ? undefined : { effort: body.effort }),
              ...(body.contextWindow === undefined ? undefined : { contextWindow: body.contextWindow }),
              userId
            })
          )) as never
        })
      )
    },
    {
      params: nameParams,
      body: standard(ModelProfileUpdate),
      response: { 200: standardResponse(ModelProfileSaved) },
      detail: {
        description:
          'Updates a Model Profile, writes a new immutable revision, and validates the launch model against online Runners eligible for the Owner. Pass null for effort or contextWindow to clear it.'
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/model-profiles/:name',
    ({ params, query, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person deletes Model Profiles')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(query.teamId === undefined ? undefined : { teamId: query.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db => deleteModelProfile(db, owner, params.name, { userId }))) as never
        })
      )
    },
    {
      params: nameParams,
      transform: rawQuery,
      query: standard(ModelProfileQuery),
      response: { 200: standardResponse(ModelProfileDeleted) },
      detail: {
        description: 'Deletes a Model Profile by writing a deleted revision. Its revision history remains readable.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/model-profiles/:name/history',
    ({ params, query, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(query.teamId === undefined ? undefined : { teamId: query.teamId }) },
            false
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db => modelProfileHistory(db, owner, params.name))) as never
        })
      )
    },
    {
      params: nameParams,
      transform: rawQuery,
      query: standard(ModelProfileQuery),
      response: { 200: standardResponse(ModelProfileHistory) },
      detail: {
        description:
          "Lists every immutable revision of an Owner's Model Profile in revision order, including deleted Profiles."
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/model-profiles/:name/restore',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person restores Model Profiles')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(body.teamId === undefined ? undefined : { teamId: body.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            restoreModelProfile(db, owner, params.name, { revision: body.revision, userId })
          )) as never
        })
      )
    },
    {
      params: nameParams,
      body: standard(ModelProfileRestore),
      response: { 200: standardResponse(ModelProfileSaved) },
      detail: {
        description:
          'Restores a prior non-deleted revision of a Model Profile (even if currently deleted) by writing a new restored revision, and validates it against online Runners.'
      }
    }
  )
