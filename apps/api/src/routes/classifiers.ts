import {
  classifierHistory,
  createClassifier,
  deleteClassifier,
  KitmanDb,
  listClassifiers,
  restoreClassifier,
  showClassifier,
  updateClassifier
} from '@kitman/application'
import {
  Classifier,
  ClassifierCreate,
  ClassifierDeleted,
  ClassifierHistory,
  ClassifierList,
  ClassifierName,
  ClassifierQuery,
  ClassifierRestore,
  ClassifierUpdate,
  type ClassifierOwner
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

type ClassifierRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<KitmanDb | TeamService | WorkspaceAccessService>
}

const parseContext = createAuthenticatedRouteContextParser<ClassifierRouteContext>()

const contextOf = <Context extends object>(context: Context) => {
  const { actor, run } = routeContextCandidates(context)

  return parseContext(actor, run)
}

const workspaceParams = standard(Schema.Struct({ workspaceId: Schema.String }))

const nameParams = standard(Schema.Struct({ workspaceId: Schema.String, name: ClassifierName }))

/**
 * Checks access to a Classifier's Owner using the same rules as Model Profiles (ADR-0145):
 * - Editors of a Workspace Classifier must be a Workspace owner or admin.
 * - Readers of a Workspace Classifier must be a Workspace member.
 * - Team Classifiers require Team content access; non-members of a private Team get 404.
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

    if (owner.teamId === undefined) return { workspaceId: owner.workspaceId } satisfies ClassifierOwner
    const team = yield* (yield* TeamService).get(owner.teamId, owner.workspaceId)

    if (team.workspaceId !== owner.workspaceId) return yield* new NotFoundError('Team not found')
    yield* requireTeamContentAccessForActor(access, actor, teamContent(team))

    return { workspaceId: owner.workspaceId, teamId: team.id } satisfies ClassifierOwner
  })

/**
 * Classifiers: static mappings from platform and work Facts into a closed tag set, with immutable revisions (ADR-0145).
 */
export const ClassifierRoutes = new Elysia({ tags: ['Classifiers'] })
  .get(
    '/workspaces/:workspaceId/classifiers',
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
          return (yield* KitmanDb.use(db => listClassifiers(db, owner))) as never
        })
      )
    },
    {
      params: workspaceParams,
      transform: rawQuery,
      query: standard(ClassifierQuery),
      response: { 200: standardResponse(ClassifierList) },
      detail: {
        description:
          'Lists active Classifiers for the Workspace, or with teamId the effective Classifiers for that Team where Team Classifiers shadow Workspace Classifiers of the same name.'
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/classifiers',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person creates Classifiers')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(body.teamId === undefined ? undefined : { teamId: body.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            createClassifier(db, owner, {
              name: body.name,
              description: body.description,
              cardinality: body.cardinality,
              tags: body.tags,
              stages: body.stages,
              userId
            })
          )) as never
        })
      )
    },
    {
      params: workspaceParams,
      body: standard(ClassifierCreate),
      response: { 200: standardResponse(Classifier) },
      detail: {
        description:
          'Creates a named Classifier for the Workspace or Team and writes an immutable revision. Refuses static entries naming tags outside the closed set, one-cardinality entries with != 1 tag, or predicates reading tag.* Facts.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/classifiers/:name',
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
          return (yield* KitmanDb.use(db => showClassifier(db, owner, params.name))) as never
        })
      )
    },
    {
      params: nameParams,
      transform: rawQuery,
      query: standard(ClassifierQuery),
      response: { 200: standardResponse(Classifier) },
      detail: {
        description:
          'Shows an active Classifier by name. With teamId, a Team Classifier shadows a Workspace Classifier of the same name.'
      }
    }
  )
  .patch(
    '/workspaces/:workspaceId/classifiers/:name',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person updates Classifiers')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(body.teamId === undefined ? undefined : { teamId: body.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            updateClassifier(db, owner, params.name, {
              ...(body.description === undefined ? undefined : { description: body.description }),
              ...(body.cardinality === undefined ? undefined : { cardinality: body.cardinality }),
              ...(body.tags === undefined ? undefined : { tags: body.tags }),
              ...(body.stages === undefined ? undefined : { stages: body.stages }),
              userId
            })
          )) as never
        })
      )
    },
    {
      params: nameParams,
      body: standard(ClassifierUpdate),
      response: { 200: standardResponse(Classifier) },
      detail: {
        description:
          'Updates a Classifier and writes a new immutable revision. Validates the full merged definition against the closed tag set, cardinality, and no-tag.* Fact rules.'
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/classifiers/:name',
    ({ params, query, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person deletes Classifiers')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(query.teamId === undefined ? undefined : { teamId: query.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db => deleteClassifier(db, owner, params.name, { userId }))) as never
        })
      )
    },
    {
      params: nameParams,
      transform: rawQuery,
      query: standard(ClassifierQuery),
      response: { 200: standardResponse(ClassifierDeleted) },
      detail: {
        description:
          'Deletes a Classifier by writing a deleted revision. Refused while referenced by an active Agent Rule; deleting a Team Classifier that shadows a Workspace Classifier succeeds and returns shadowedRules naming the Team rules that now read the Workspace Classifier. Prior revisions remain readable.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/classifiers/:name/history',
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
          return (yield* KitmanDb.use(db => classifierHistory(db, owner, params.name))) as never
        })
      )
    },
    {
      params: nameParams,
      transform: rawQuery,
      query: standard(ClassifierQuery),
      response: { 200: standardResponse(ClassifierHistory) },
      detail: {
        description:
          "Lists every immutable revision of an Owner's Classifier in revision order, including deleted Classifiers."
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/classifiers/:name/restore',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person restores Classifiers')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(body.teamId === undefined ? undefined : { teamId: body.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            restoreClassifier(db, owner, params.name, { revision: body.revision, userId })
          )) as never
        })
      )
    },
    {
      params: nameParams,
      body: standard(ClassifierRestore),
      response: { 200: standardResponse(Classifier) },
      detail: {
        description:
          'Restores a prior non-deleted revision of a Classifier (even if currently deleted) by writing a new restored revision.'
      }
    }
  )
