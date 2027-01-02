import {
  classifierHistory,
  correctTaskClassifierTags,
  createClassifier,
  deleteClassifier,
  KitmanDb,
  listClassifiers,
  readTaskClassifierTags,
  resolveTaskForClassifierRef,
  restoreClassifier,
  showClassifier,
  SimilarService,
  updateClassifier
} from '@kitman/application'
import {
  Classifier,
  ClassifierCorrectionRequest,
  ClassifierCorrectionResult,
  ClassifierCreate,
  ClassifierDeleted,
  ClassifierHistory,
  ClassifierList,
  ClassifierName,
  ClassifierQuery,
  ClassifierRestore,
  ClassifierUpdate,
  TaskClassifierTagsResponse,
  type ClassifierOwner
} from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import { teamReaderOf, type ActorContext } from '../auth/actor-context'
import { ForbiddenError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { rawQuery } from '../raw-query'
import { ForgeContentAccess } from '../services/forge-content-access.service'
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
  readonly run: RunEffect<KitmanDb | TeamService | WorkspaceAccessService | ForgeContentAccess>
}

const parseContext = createAuthenticatedRouteContextParser<ClassifierRouteContext>()

const contextOf = <Context extends object>(context: Context) => {
  const { actor, run } = routeContextCandidates(context)

  return parseContext(actor, run)
}

const workspaceParams = standard(Schema.Struct({ workspaceId: Schema.String }))

const nameParams = standard(Schema.Struct({ workspaceId: Schema.String, name: ClassifierName }))

const taskTagsParams = standard(Schema.Struct({ workspaceId: Schema.String, taskId: Schema.String }))

const correctorIdOf = (actor: ActorContext): string => {
  switch (actor.actorType) {
    case 'human':
      return actor.userId
    case 'delegated_agent':
      return actor.delegatedByUserId
    case 'agent':
      return actor.actorId
  }
}

const canEditTask = (actor: ActorContext): boolean => {
  if (actor.actorType === 'human' && actor.converse !== undefined) return false

  return true
}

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
          'Creates a named Classifier for the Workspace or Team and writes an immutable revision. Refuses static entries naming tags outside the closed set, one-cardinality entries with != 1 tag, predicates reading tag.* Facts, or out-of-range agreementErrorRate. A new model stage defaults to shadow and starts a shadow agreement Experiment (default errorRate 0.05); setting mode to live notes that it skips the shadow period.'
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
          'Updates a Classifier and writes a new immutable revision. Validates the full merged definition against the closed tag set, cardinality, no-tag.* Fact rules, and agreementErrorRate range. Adding a model stage or changing its inputs sets it to shadow and starts an agreement Experiment (default errorRate 0.05) unless mode is explicitly set to live in the same edit, which notes that it skips the shadow period.'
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
  .get(
    '/workspaces/:workspaceId/tasks/:taskId/tags',
    ({ params, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const access = yield* WorkspaceAccessService
          yield* access.requireWorkspaceMember(actor, params.workspaceId)

          const reader = teamReaderOf(actor)

          const task = yield* KitmanDb.use(db =>
            resolveTaskForClassifierRef(db, params.workspaceId, params.taskId, reader)
          )

          if (task === undefined) return yield* new NotFoundError('Task not found')

          yield* requireTeamContentAccessForActor(access, actor, {
            workspaceId: task.workspaceId,
            teamId: task.teamId
          })

          const forgeContent = yield* ForgeContentAccess
          const similar = Option.getOrUndefined(yield* Effect.serviceOption(SimilarService))

          const similarActor = {
            actorType: actor.actorType,
            actorId: actor.actorId,
            ...(actor.actorType === 'delegated_agent' ? { delegatedByUserId: actor.delegatedByUserId } : undefined)
          }

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            readTaskClassifierTags(db, task, {
              reader,
              canCorrect: canEditTask(actor),
              canReadForgeContent: scope => forgeContent.readable(actor, scope),
              similar,
              actor: similarActor
            })
          )) as never
        })
      )
    },
    {
      params: taskTagsParams,
      response: { 200: standardResponse(TaskClassifierTagsResponse) },
      detail: {
        description:
          'Lists every effective Classifier for the Task Team (Team shadows Workspace) with its human-stage result (correction or labels, marking invalid corrections outdated), latest readable stored model result (marked stale when Run head or Classifier revision moved), tentative tags, and deciding stage. Excerpt-derived fields require ForgeContentAccess.'
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/tasks/:taskId/tags',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const access = yield* WorkspaceAccessService
          yield* access.requireWorkspaceMember(actor, params.workspaceId)

          if (!canEditTask(actor)) return yield* new ForbiddenError('Caller cannot correct Task tags')

          const reader = teamReaderOf(actor)

          const task = yield* KitmanDb.use(db =>
            resolveTaskForClassifierRef(db, params.workspaceId, params.taskId, reader)
          )

          if (task === undefined) return yield* new NotFoundError('Task not found')

          yield* requireTeamContentAccessForActor(access, actor, {
            workspaceId: task.workspaceId,
            teamId: task.teamId
          })

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            correctTaskClassifierTags(db, {
              workspaceId: task.workspaceId,
              taskId: task.id,
              teamId: task.teamId,
              classifierName: body.classifier,
              tags: body.tags,
              by: correctorIdOf(actor)
            })
          )) as never
        })
      )
    },
    {
      params: taskTagsParams,
      body: standard(ClassifierCorrectionRequest),
      response: { 200: standardResponse(ClassifierCorrectionResult) },
      detail: {
        description:
          'Sets, replaces, or clears (tags: null) a human Classifier tag correction on a Task. Appends an immutable revision row so history is kept. Refuses tags outside the closed tag set or more than one tag for a one-cardinality Classifier.'
      }
    }
  )
