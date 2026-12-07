import { ReleaseTriggers } from '@kitman/application'
import { ReleaseTriggerSetting, ReleaseTriggerUpdate, TargetBranchSetting, TargetBranchUpdate } from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import { MissionQueries } from '@kitman/tasks/application'
import { MissionId } from '@kitman/tasks/domain'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { TaskService } from '../services/task.service'
import { TeamService } from '../services/team-context.service'
import {
  requireTeamContentAccessForActor,
  requireWorkspaceOwnerOrAdminForActor,
  teamContent,
  WorkspaceAccessService
} from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type ReleaseTriggerRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<ReleaseTriggers | TaskService | TeamService | WorkspaceAccessService | MissionQueries>
}

const parseContext = createAuthenticatedRouteContextParser<ReleaseTriggerRouteContext>()

const contextOf = <Context extends object>(context: Context) => {
  const { actor, run } = routeContextCandidates(context)

  return parseContext(actor, run)
}

const WorkspaceParams = standard(Schema.Struct({ workspaceId: Schema.String }))

const TeamParams = standard(Schema.Struct({ teamId: Schema.String }))

const ProjectParams = standard(Schema.Struct({ workspaceId: Schema.String, missionId: Schema.String }))

const MilestoneParams = standard(
  Schema.Struct({ workspaceId: Schema.String, missionId: Schema.String, milestoneId: Schema.String })
)

const TaskParams = standard(Schema.Struct({ taskId: Schema.String }))

const ProjectQuery = standard(Schema.Struct({ teamId: Schema.optionalKey(Schema.String) }))

const response = { 200: standardResponse(ReleaseTriggerSetting) }

const body = standard(ReleaseTriggerUpdate)

const targetBranchResponse = { 200: standardResponse(TargetBranchSetting) }

const targetBranchBody = standard(TargetBranchUpdate)

/** A Team's own trigger, after checking the actor may see the Team's content. */
const inTeam = <A, E, R>(actor: ActorContext, teamId: string, then: (workspaceId: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const team = yield* (yield* TeamService).get(teamId)
    yield* requireTeamContentAccessForActor(yield* WorkspaceAccessService, actor, teamContent(team))

    return yield* then(team.workspaceId)
  })

/** A Task whose Team's content the actor may see; one they may not reads as missing. */
const inTask = <A, E, R>(actor: ActorContext, taskId: string, then: (workspaceId: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const task = yield* (yield* TaskService).get(taskId)

    yield* requireTeamContentAccessForActor(yield* WorkspaceAccessService, actor, task).pipe(
      Effect.catchIf(
        error => error instanceof ForbiddenError,
        () => Effect.fail(new NotFoundError('Task not found'))
      )
    )

    return yield* then(task.workspaceId)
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
 * When Release runs, by layer: the Workspace sets the default, a Team overrides it and a Project overrides its Team.
 * A Run of Shepherd or Release may override what it resolves to with its own `releaseTrigger`. Beside it, the branch a
 * Project's, a Milestone's or a Task's work merges into.
 */
export const ReleaseTriggerRoutes = new Elysia({ tags: ['ReleaseTriggers'] })
  .get(
    '/workspaces/:workspaceId/release-trigger',
    ({ params, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)

          return yield* (yield* ReleaseTriggers).workspace(params.workspaceId)
        })
      )
    },
    { params: WorkspaceParams, response }
  )
  .put(
    '/workspaces/:workspaceId/release-trigger',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          yield* requireWorkspaceOwnerOrAdminForActor(yield* WorkspaceAccessService, actor, params.workspaceId)

          return yield* (yield* ReleaseTriggers).setWorkspace(params.workspaceId, body.trigger)
        })
      )
    },
    { params: WorkspaceParams, body, response }
  )
  .get(
    '/teams/:teamId/release-trigger',
    ({ params, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        inTeam(actor, params.teamId, workspaceId =>
          Effect.flatMap(ReleaseTriggers, triggers => triggers.team(workspaceId, params.teamId))
        )
      )
    },
    { params: TeamParams, response }
  )
  .put(
    '/teams/:teamId/release-trigger',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        inTeam(actor, params.teamId, workspaceId =>
          Effect.flatMap(ReleaseTriggers, triggers => triggers.setTeam(workspaceId, params.teamId, body.trigger))
        )
      )
    },
    { params: TeamParams, body, response }
  )
  .get(
    '/workspaces/:workspaceId/missions/:missionId/release-trigger',
    ({ params, query, ...context }) => {
      const { actor, run } = contextOf(context)

      const teamId = query.teamId

      const resolve = () =>
        Effect.flatMap(ReleaseTriggers, triggers => triggers.mission(params.workspaceId, params.missionId, teamId))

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
    '/workspaces/:workspaceId/missions/:missionId/release-trigger',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        inProject(actor, params, () =>
          Effect.flatMap(ReleaseTriggers, triggers =>
            triggers.setMission(params.workspaceId, params.missionId, body.trigger)
          )
        )
      )
    },
    { params: ProjectParams, body, response }
  )
  .get(
    '/workspaces/:workspaceId/missions/:missionId/target-branch',
    ({ params, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        inProject(actor, params, () =>
          Effect.flatMap(ReleaseTriggers, triggers => triggers.targetBranch(params.workspaceId, params.missionId))
        )
      )
    },
    { params: ProjectParams, response: targetBranchResponse }
  )
  .put(
    '/workspaces/:workspaceId/missions/:missionId/target-branch',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        inProject(actor, params, () =>
          Effect.flatMap(ReleaseTriggers, triggers =>
            triggers.setTargetBranch(params.workspaceId, params.missionId, body.targetBranch)
          )
        )
      )
    },
    { params: ProjectParams, body: targetBranchBody, response: targetBranchResponse }
  )
  .get(
    '/workspaces/:workspaceId/missions/:missionId/milestones/:milestoneId/target-branch',
    ({ params, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        inProject(actor, params, () =>
          Effect.flatMap(ReleaseTriggers, triggers =>
            triggers.milestoneTargetBranch(params.workspaceId, params.missionId, params.milestoneId)
          )
        )
      )
    },
    { params: MilestoneParams, response: targetBranchResponse }
  )
  .put(
    '/workspaces/:workspaceId/missions/:missionId/milestones/:milestoneId/target-branch',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        inProject(actor, params, () =>
          Effect.flatMap(ReleaseTriggers, triggers =>
            triggers.setMilestoneTargetBranch(
              params.workspaceId,
              params.missionId,
              params.milestoneId,
              body.targetBranch
            )
          )
        )
      )
    },
    { params: MilestoneParams, body: targetBranchBody, response: targetBranchResponse }
  )
  .get(
    '/tasks/:taskId/target-branch',
    ({ params, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        inTask(actor, params.taskId, workspaceId =>
          Effect.flatMap(ReleaseTriggers, triggers => triggers.taskTargetBranch(workspaceId, params.taskId))
        )
      )
    },
    { params: TaskParams, response: targetBranchResponse }
  )
  .put(
    '/tasks/:taskId/target-branch',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        inTask(actor, params.taskId, workspaceId =>
          Effect.flatMap(ReleaseTriggers, triggers =>
            triggers.setTaskTargetBranch(workspaceId, params.taskId, body.targetBranch)
          )
        )
      )
    },
    { params: TaskParams, body: targetBranchBody, response: targetBranchResponse }
  )
