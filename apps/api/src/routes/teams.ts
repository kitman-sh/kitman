import { TeamReader } from '@kitman/db/team-reader'
import {
  DefaultStateChange,
  TeamCommands,
  TeamCreate,
  TeamDetail,
  TeamList,
  TeamMemberAdd,
  TeamQueries,
  TeamUpdate,
  TriageRotation,
  TriageRuleEnabled,
  TriageRuleList,
  TriageRuleOrder,
  TriageRules,
  TriageRuleView,
  TriageSetting,
  WorkflowStateAdd,
  WorkflowStateOrder,
  WorkflowStateReplacement,
  WorkflowStateUpdate
} from '@kitman/tasks/application'
import { MilestoneMapping, TeamId, TriageRuleDraft, TriageRuleId, UserId, WorkflowStateId } from '@kitman/tasks/domain'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { standardSchemaV1 } from '@kitman/core/schema'
import { Elysia } from 'elysia'
import { taskActor, taskViewer, type ActorContext } from '../auth/actor-context'
import { toApiError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { humanUserIdForSelfJoin, WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type TeamRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<TeamCommands | TeamQueries | TriageRules | WorkspaceAccessService>
}

const parseTeamRouteContext = createAuthenticatedRouteContextParser<TeamRouteContext>()

/** An Effect Schema as Elysia's validator and OpenAPI schema at once. */
const standard = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) =>
  Schema.toStandardJSONSchemaV1(standardSchemaV1(schema))

const WorkspaceParams = standard(Schema.Struct({ workspaceId: Schema.String }))

const TeamParams = standard(Schema.Struct({ workspaceId: Schema.String, teamId: TeamId }))

const MemberParams = standard(Schema.Struct({ workspaceId: Schema.String, teamId: TeamId, userId: UserId }))

const StateParams = standard(Schema.Struct({ workspaceId: Schema.String, teamId: TeamId, stateId: WorkflowStateId }))

const RuleParams = standard(Schema.Struct({ workspaceId: Schema.String, teamId: TeamId, ruleId: TriageRuleId }))

const Detail = { 200: standard(TeamDetail) }

const Rule = { 200: standard(TriageRuleView) }

const Rules = { 200: standard(TriageRuleList) }

/** Runs `effect` for a Workspace member with the Team commands and queries at hand. */
const asMember = <A, E, HandlerContext extends object>(
  context: HandlerContext,
  workspaceId: string,
  effect: (
    actor: ActorContext
  ) => Effect.Effect<A, E, TeamCommands | TeamQueries | TriageRules | WorkspaceAccessService>
) => {
  const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
  const { actor, run } = parseTeamRouteContext(actorCandidate, runCandidate)

  return run(
    Effect.gen(function* () {
      yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, workspaceId)

      return yield* effect(actor)
    })
  )
}

const detail = (actor: ActorContext, workspaceId: string, teamId: TeamId) =>
  Effect.gen(function* () {
    const viewer = taskViewer(actor)

    return yield* (yield* TeamQueries).get({ teamId, workspaceId, ...(viewer === undefined ? undefined : { viewer }) })
  })

const changeWorkflow = <HandlerContext extends object, E>(
  context: HandlerContext,
  params: { readonly workspaceId: string; readonly teamId: TeamId },
  change: (commands: typeof TeamCommands.Service, ref: ReturnType<typeof membership>) => Effect.Effect<unknown, E>
) =>
  asMember(context, params.workspaceId, actor =>
    Effect.gen(function* () {
      yield* change(yield* TeamCommands, membership(actor, params))

      return yield* detail(actor, params.workspaceId, params.teamId)
    })
  )

/** The person a delegated tool acts for, or the human acting. */
const person = (actor: ActorContext) =>
  Effect.try({ try: () => UserId.make(humanUserIdForSelfJoin(actor)), catch: toApiError })

const membership = (actor: ActorContext, params: { readonly workspaceId: string; readonly teamId: TeamId }) => ({
  teamId: params.teamId,
  workspaceId: params.workspaceId,
  actor: taskActor(actor)
})

export const TeamRoutes = new Elysia({ tags: ['Teams'] })
  .get(
    '/workspaces/:workspaceId/teams',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          const viewer = taskViewer(actor)

          return yield* (yield* TeamQueries).list({
            workspaceId: params.workspaceId,
            ...(viewer === undefined ? undefined : { viewer })
          })
        })
      ),
    { params: WorkspaceParams, response: { 200: standard(TeamList) } }
  )
  .post(
    '/workspaces/:workspaceId/teams',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          const team = yield* (yield* TeamCommands).create({
            ...body,
            workspaceId: params.workspaceId,
            creator: yield* person(actor),
            actor: taskActor(actor)
          })

          return yield* detail(actor, params.workspaceId, team.id)
        })
      ),
    { params: WorkspaceParams, body: standard(TeamCreate), response: Detail }
  )
  .get(
    '/workspaces/:workspaceId/teams/:teamId',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor => detail(actor, params.workspaceId, params.teamId)),
    { params: TeamParams, response: Detail }
  )
  .patch(
    '/workspaces/:workspaceId/teams/:teamId',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          const { visibility, ...changes } = body
          const commands = yield* TeamCommands

          if (visibility !== undefined) yield* commands.setVisibility({ visibility, ...membership(actor, params) })

          yield* commands.update({ ...changes, ...membership(actor, params) })

          return yield* detail(actor, params.workspaceId, params.teamId)
        })
      ),
    { params: TeamParams, body: standard(TeamUpdate), response: Detail }
  )
  .post(
    '/workspaces/:workspaceId/teams/:teamId/join',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          yield* (yield* TeamCommands).addMember({ ...membership(actor, params), userId: yield* person(actor) })

          return yield* detail(actor, params.workspaceId, params.teamId)
        })
      ),
    { params: TeamParams, response: Detail }
  )
  .post(
    '/workspaces/:workspaceId/teams/:teamId/leave',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          yield* (yield* TeamCommands).removeMember({ ...membership(actor, params), userId: yield* person(actor) })

          // Leaving a private Team hides it, so the answer is the Team as it was left.
          return yield* Effect.provideService(detail(actor, params.workspaceId, params.teamId), TeamReader, undefined)
        })
      ),
    { params: TeamParams, response: Detail }
  )
  .post(
    '/workspaces/:workspaceId/teams/:teamId/members',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          yield* (yield* TeamCommands).addMember({ ...membership(actor, params), userId: body.userId })

          return yield* detail(actor, params.workspaceId, params.teamId)
        })
      ),
    { params: TeamParams, body: standard(TeamMemberAdd), response: Detail }
  )
  .delete(
    '/workspaces/:workspaceId/teams/:teamId/members/:userId',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          yield* (yield* TeamCommands).removeMember({ ...membership(actor, params), userId: params.userId })

          return yield* detail(actor, params.workspaceId, params.teamId)
        })
      ),
    { params: MemberParams, response: Detail }
  )
  .post(
    '/workspaces/:workspaceId/teams/:teamId/states',
    ({ params, body, ...context }) =>
      changeWorkflow(context, params, (commands, ref) => commands.addState({ ...ref, ...body })),
    { params: TeamParams, body: standard(WorkflowStateAdd), response: Detail }
  )
  .put(
    '/workspaces/:workspaceId/teams/:teamId/states/order',
    ({ params, body, ...context }) =>
      changeWorkflow(context, params, (commands, ref) => commands.reorderStates({ ...ref, ...body })),
    { params: TeamParams, body: standard(WorkflowStateOrder), response: Detail }
  )
  .patch(
    '/workspaces/:workspaceId/teams/:teamId/states/:stateId',
    ({ params, body, ...context }) =>
      changeWorkflow(context, params, (commands, ref) =>
        commands.updateState({ ...ref, stateId: params.stateId, ...body })
      ),
    { params: StateParams, body: standard(WorkflowStateUpdate), response: Detail }
  )
  .delete(
    '/workspaces/:workspaceId/teams/:teamId/states/:stateId',
    ({ params, query, ...context }) =>
      changeWorkflow(context, params, (commands, ref) =>
        commands.deleteState({ ...ref, stateId: params.stateId, replacementStateId: query.replacementStateId })
      ),
    { params: StateParams, query: standard(WorkflowStateReplacement), response: Detail }
  )
  .put(
    '/workspaces/:workspaceId/teams/:teamId/default-state',
    ({ params, body, ...context }) =>
      changeWorkflow(context, params, (commands, ref) => commands.setDefaultState({ ...ref, ...body })),
    { params: TeamParams, body: standard(DefaultStateChange), response: Detail }
  )
  .put(
    '/workspaces/:workspaceId/teams/:teamId/milestone-mapping',
    ({ params, body, ...context }) =>
      changeWorkflow(context, params, (commands, ref) =>
        commands.setMilestoneMapping({ ...ref, milestoneMapping: body })
      ),
    { params: TeamParams, body: standard(MilestoneMapping), response: Detail }
  )
  .put(
    '/workspaces/:workspaceId/teams/:teamId/triage',
    ({ params, body, ...context }) =>
      changeWorkflow(context, params, (commands, ref) => commands.setTriageEnabled({ ...ref, ...body })),
    { params: TeamParams, body: standard(TriageSetting), response: Detail }
  )
  .put(
    '/workspaces/:workspaceId/teams/:teamId/triage/rotation',
    ({ params, body, ...context }) =>
      changeWorkflow(context, params, (commands, ref) => commands.setTriageResponsibility({ ...ref, ...body })),
    { params: TeamParams, body: standard(TriageRotation), response: Detail }
  )
  .get(
    '/workspaces/:workspaceId/teams/:teamId/triage/rules',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, () => Effect.flatMap(TriageRules, rules => rules.list(params))),
    { params: TeamParams, response: Rules }
  )
  .post(
    '/workspaces/:workspaceId/teams/:teamId/triage/rules',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(TriageRules, rules => rules.create({ ...params, rule: body, actor: taskActor(actor) }))
      ),
    { params: TeamParams, body: standard(TriageRuleDraft), response: Rule }
  )
  .put(
    '/workspaces/:workspaceId/teams/:teamId/triage/rules/order',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(TriageRules, rules => rules.reorder({ ...params, ...body, actor: taskActor(actor) }))
      ),
    { params: TeamParams, body: standard(TriageRuleOrder), response: Rules }
  )
  .patch(
    '/workspaces/:workspaceId/teams/:teamId/triage/rules/:ruleId',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(TriageRules, rules => rules.update({ ...params, rule: body, actor: taskActor(actor) }))
      ),
    { params: RuleParams, body: standard(TriageRuleDraft), response: Rule }
  )
  .put(
    '/workspaces/:workspaceId/teams/:teamId/triage/rules/:ruleId/enabled',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(TriageRules, rules => rules.setEnabled({ ...params, ...body, actor: taskActor(actor) }))
      ),
    { params: RuleParams, body: standard(TriageRuleEnabled), response: Rule }
  )
  .delete(
    '/workspaces/:workspaceId/teams/:teamId/triage/rules/:ruleId',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(TriageRules, rules =>
          Effect.andThen(rules.delete({ ...params, actor: taskActor(actor) }), rules.list(params))
        )
      ),
    { params: RuleParams, response: Rules }
  )
