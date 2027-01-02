import {
  advanceExperiment,
  createExperiment,
  deleteExperiment,
  experimentHistory,
  KitmanDb,
  listExperiments,
  proposeExperimentArm,
  showExperiment,
  startExperiment,
  stopExperiment,
  updateExperiment
} from '@kitman/application'
import {
  Experiment,
  ExperimentActionInput,
  ExperimentAdvanceInput,
  ExperimentCreate,
  ExperimentDeleted,
  ExperimentErrorRateHelp,
  ExperimentHistory,
  ExperimentList,
  ExperimentProposeInput,
  ExperimentQuery,
  ExperimentShow,
  ExperimentUpdate,
  Proposal,
  type ExperimentOwner
} from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import { teamReaderOf, type ActorContext } from '../auth/actor-context'
import { personDeciding } from '../auth/person-deciding'
import { ForbiddenError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { rawQuery } from '../raw-query'
import { ProposalService } from '../services/proposal.service'
import { TeamService } from '../services/team-context.service'
import {
  requireTeamContentAccessForActor,
  requireWorkspaceOwnerOrAdminForActor,
  teamContent,
  WorkspaceAccessService
} from '../services/workspace-access.service'
import { requesterOf } from './loops'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type ExperimentRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<KitmanDb | ProposalService | TeamService | WorkspaceAccessService>
}

const parseContext = createAuthenticatedRouteContextParser<ExperimentRouteContext>()

const contextOf = <Context extends object>(context: Context) => {
  const { actor, run } = routeContextCandidates(context)

  return parseContext(actor, run)
}

const workspaceParams = standard(Schema.Struct({ workspaceId: Schema.String }))

const idParams = standard(Schema.Struct({ workspaceId: Schema.String, id: Schema.String }))

/**
 * Checks access to an Experiment's Owner using the exact same rules as Agent Rules (ADR-0076):
 * - Editors of a Workspace Experiment must be a Workspace owner or admin.
 * - Readers of a Workspace Experiment must be a Workspace member.
 * - Team Experiments require Team content access; non-members of a private Team get 404.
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

    if (owner.teamId === undefined) return { workspaceId: owner.workspaceId } satisfies ExperimentOwner
    const team = yield* (yield* TeamService).get(owner.teamId, owner.workspaceId)

    if (team.workspaceId !== owner.workspaceId) return yield* new NotFoundError('Team not found')
    yield* requireTeamContentAccessForActor(access, actor, teamContent(team))

    return { workspaceId: owner.workspaceId, teamId: team.id } satisfies ExperimentOwner
  })

/**
 * Experiments owned by a Workspace or Team, with immutable revisions and pinned arms at start (ADR-0145).
 */
export const ExperimentRoutes = new Elysia({ tags: ['Experiments'] })
  .get(
    '/workspaces/:workspaceId/experiments',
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
          return (yield* KitmanDb.use(db => listExperiments(db, owner))) as never
        })
      )
    },
    {
      params: workspaceParams,
      transform: rawQuery,
      query: standard(ExperimentQuery),
      response: { 200: standardResponse(ExperimentList) },
      detail: {
        description: 'Lists active (non-deleted) Experiments for the Workspace or Team.'
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/experiments',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person creates Experiments')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(body.teamId === undefined ? undefined : { teamId: body.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            createExperiment(db, owner, {
              name: body.name,
              match: body.match,
              arms: body.arms,
              baseline: body.baseline,
              design: body.design,
              ...(body.shares === undefined ? undefined : { shares: body.shares }),
              ...(body.steps === undefined ? undefined : { steps: body.steps }),
              ...(body.guardrails === undefined ? undefined : { guardrails: body.guardrails }),
              ...(body.sample === undefined ? undefined : { sample: body.sample }),
              unit: body.unit,
              measure: body.measure,
              ...(body.errorRate === undefined ? undefined : { errorRate: body.errorRate }),
              ...(body.stop === undefined ? undefined : { stop: body.stop }),
              userId
            })
          )) as never
        })
      )
    },
    {
      params: workspaceParams,
      body: standard(ExperimentCreate, { onExcessProperty: 'error' }),
      response: { 200: standardResponse(Experiment) },
      detail: {
        description: `Creates a draft Experiment and writes revision 1. errorRate: ${ExperimentErrorRateHelp}`
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/experiments/:id',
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
          return (yield* KitmanDb.use(db => showExperiment(db, owner, params.id))) as never
        })
      )
    },
    {
      params: idParams,
      transform: rawQuery,
      query: standard(ExperimentQuery),
      response: { 200: standardResponse(ExperimentShow) },
      detail: {
        description:
          'Shows an active Experiment by id together with its Bonferroni perInterval error rate (errorRate / (m * k), where m is the number of measures and k is the number of challengers).'
      }
    }
  )
  .patch(
    '/workspaces/:workspaceId/experiments/:id',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person updates Experiments')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(body.teamId === undefined ? undefined : { teamId: body.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            updateExperiment(db, owner, params.id, {
              ...(body.name === undefined ? undefined : { name: body.name }),
              ...(body.match === undefined ? undefined : { match: body.match }),
              ...(body.arms === undefined ? undefined : { arms: body.arms }),
              ...(body.baseline === undefined ? undefined : { baseline: body.baseline }),
              ...(body.design === undefined ? undefined : { design: body.design }),
              ...(body.shares === undefined ? undefined : { shares: body.shares }),
              ...(body.steps === undefined ? undefined : { steps: body.steps }),
              ...(body.guardrails === undefined ? undefined : { guardrails: body.guardrails }),
              ...(body.sample === undefined ? undefined : { sample: body.sample }),
              ...(body.unit === undefined ? undefined : { unit: body.unit }),
              ...(body.measure === undefined ? undefined : { measure: body.measure }),
              ...(body.errorRate === undefined ? undefined : { errorRate: body.errorRate }),
              ...(body.stop === undefined ? undefined : { stop: body.stop }),
              userId
            })
          )) as never
        })
      )
    },
    {
      params: idParams,
      body: standard(ExperimentUpdate, { onExcessProperty: 'error' }),
      response: { 200: standardResponse(Experiment) },
      detail: {
        description: `Updates a draft Experiment and writes a new immutable revision. Running, stopped, and concluded Experiments cannot be edited. errorRate: ${ExperimentErrorRateHelp}`
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/experiments/:id',
    ({ params, query, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person deletes Experiments')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(query.teamId === undefined ? undefined : { teamId: query.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db => deleteExperiment(db, owner, params.id, { userId }))) as never
        })
      )
    },
    {
      params: idParams,
      transform: rawQuery,
      query: standard(ExperimentQuery),
      response: { 200: standardResponse(ExperimentDeleted) },
      detail: {
        description:
          'Deletes a draft Experiment by writing a deleted revision. Its revision history remains readable. Only draft Experiments can be deleted.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/experiments/:id/history',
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
          return (yield* KitmanDb.use(db => experimentHistory(db, owner, params.id))) as never
        })
      )
    },
    {
      params: idParams,
      transform: rawQuery,
      query: standard(ExperimentQuery),
      response: { 200: standardResponse(ExperimentHistory) },
      detail: {
        description:
          "Lists every immutable revision of an Owner's Experiment in revision order, including deleted drafts."
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/experiments/:id/start',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person starts Experiments')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(body?.teamId === undefined ? undefined : { teamId: body.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            startExperiment(db, owner, params.id, { userId, reader: teamReaderOf(actor) })
          )) as never
        })
      )
    },
    {
      params: idParams,
      body: standard(Schema.optional(ExperimentActionInput)),
      response: { 200: standardResponse(Experiment) },
      detail: {
        description:
          'Starts a draft Experiment under a per-Owner lock: refuses overlapping running Experiments in the same Owner, validates errorRate, and pins every referenced Model Profile to its current revision.'
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/experiments/:id/advance',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const refusal = new ForbiddenError('Only a person may advance a canary Experiment.')

          if (actor.actorType === 'human' && actor.converse !== undefined) return yield* refusal

          const decided = yield* personDeciding(actor, body?.personsWords, refusal)

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(body?.teamId === undefined ? undefined : { teamId: body.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            advanceExperiment(db, owner, params.id, { userId: decided.personId })
          )) as never
        })
      )
    },
    {
      params: idParams,
      body: standard(Schema.optional(ExperimentAdvanceInput), { onExcessProperty: 'error' }),
      response: { 200: standardResponse(Experiment) },
      detail: {
        description:
          'Advances a running canary Experiment to its next step. Only a person (or their own agent outside any Step/Run with personsWords) may advance, and advancing past the last step is refused.'
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/experiments/:id/stop',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person stops Experiments')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(body?.teamId === undefined ? undefined : { teamId: body.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db => stopExperiment(db, owner, params.id, { userId }))) as never
        })
      )
    },
    {
      params: idParams,
      body: standard(Schema.optional(ExperimentActionInput)),
      response: { 200: standardResponse(Experiment) },
      detail: {
        description: 'Stops a running Experiment and writes a stopped revision.'
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/experiments/:id/propose',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(body.teamId === undefined ? undefined : { teamId: body.teamId }) },
            true
          )

          const opened = yield* KitmanDb.use(db =>
            proposeExperimentArm(db, owner, params.id, {
              arm: body.arm,
              actor: {
                actorType: actor.actorType,
                actorId: actor.actorId,
                ...(actor.actorType === 'delegated_agent' ? { delegatedByUserId: actor.delegatedByUserId } : undefined)
              }
            })
          )

          const detail = yield* (yield* ProposalService).get(opened.proposalId)

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return detail.proposal as never
        })
      )
    },
    {
      params: idParams,
      body: standard(ExperimentProposeInput, { onExcessProperty: 'error' }),
      response: { 200: standardResponse(Proposal) },
      detail: {
        description:
          'Opens a Proposal (model_profile, agent_rule, or classifier) by hand for the named arm of an Experiment. When the arm does not qualify, the Proposal body explicitly says so and names the disqualifying measures.'
      }
    }
  )
