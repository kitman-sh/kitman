import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import * as Option from 'effect/Option'
import {
  MilestoneMapping,
  StateCategory,
  TeamId,
  TeamKey,
  TeamNotFound,
  Visibility,
  triageTurn,
  UserId,
  WorkflowStateId,
  type Team
} from '../domain'
import { Person, TaskRepository, TeamDirectory, TeamRepository } from './ports'

const TeamSummary = Schema.Struct({
  id: TeamId,
  key: TeamKey,
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  visibility: Visibility,
  memberCount: Schema.Int,
  /** Whether the person asking is a member. */
  isMember: Schema.Boolean
})

export const TeamListItem = Schema.Struct({
  ...TeamSummary.fields,
  /** Its Tasks that are not completed, canceled or duplicates. */
  openTaskCount: Schema.Int
})

export type TeamListItem = typeof TeamListItem.Type

export const TeamList = Schema.Struct({ items: Schema.Array(TeamListItem) })

export type TeamList = typeof TeamList.Type

export const WorkflowStateView = Schema.Struct({
  id: WorkflowStateId,
  name: Schema.String,
  category: StateCategory,
  position: Schema.Int,
  color: Schema.String,
  /** Entering it starts agents on the Task. */
  agentPickup: Schema.Boolean
})

export type WorkflowStateView = typeof WorkflowStateView.Type

export const workflowStateView = (state: WorkflowStateView): WorkflowStateView => ({
  id: state.id,
  name: state.name,
  category: state.category,
  position: state.position,
  color: state.color,
  agentPickup: state.agentPickup
})

export const TeamDetail = Schema.Struct({
  ...TeamSummary.fields,
  /** The Team's workflow, in order. */
  states: Schema.Array(Schema.Struct({ ...WorkflowStateView.fields, taskCount: Schema.Int })),
  defaultStateId: WorkflowStateId,
  milestoneMapping: MilestoneMapping,
  members: Schema.Array(Person),
  /** The Workspace's members outside the Team, who can be added. */
  nonMembers: Schema.Array(Person),
  /** Who takes triage duty, in turn, and who is next. */
  triageRotation: Schema.Struct({ memberIds: Schema.Array(UserId), next: Schema.optionalKey(UserId) })
})

export type TeamDetail = typeof TeamDetail.Type

/** Who is on the Team's triage duty now. */
export const onDuty = (team: Pick<Team, 'triageResponsibility'> | undefined) =>
  team === undefined ? undefined : triageTurn(team.triageResponsibility)?.assignee

export class TeamQueries extends Context.Service<
  TeamQueries,
  {
    /** Every Team in the Workspace, by name; `viewer` is the person asking, when a person is. */
    readonly list: (input: { readonly workspaceId: string; readonly viewer?: UserId }) => Effect.Effect<TeamList>
    readonly get: (input: {
      readonly teamId: TeamId
      readonly workspaceId: string
      readonly viewer?: UserId
    }) => Effect.Effect<TeamDetail, TeamNotFound>
  }
>()('@kitman/tasks/TeamQueries') {}

const summary = (team: Team, members: readonly UserId[], viewer: UserId | undefined): typeof TeamSummary.Type => ({
  id: team.id,
  key: team.key,
  name: team.name,
  ...(team.description === undefined ? undefined : { description: team.description }),
  visibility: team.visibility,
  memberCount: members.length,
  isMember: viewer !== undefined && members.includes(viewer)
})

export const TeamQueriesLive = Layer.effect(
  TeamQueries,
  Effect.gen(function* () {
    const teams = yield* TeamRepository
    const directory = yield* TeamDirectory
    const tasks = yield* TaskRepository

    return TeamQueries.of({
      list: Effect.fn('TeamQueries.list')(function* (input) {
        const [records, members] = yield* Effect.all(
          [teams.inWorkspace(input.workspaceId), directory.members(input.workspaceId)],
          { concurrency: 'unbounded' }
        )

        const open = yield* tasks.countOpenByTeam(records.map(team => team.id))

        const items = records
          .map(team => ({
            ...summary(team, members.get(team.id) ?? [], input.viewer),
            openTaskCount: open.get(team.id) ?? 0
          }))
          .toSorted((left, right) => left.name.localeCompare(right.name))

        return { items }
      }),
      get: Effect.fn('TeamQueries.get')(function* (input) {
        const team = Option.getOrUndefined(yield* teams.find(input.teamId))

        if (team === undefined || team.workspaceId !== input.workspaceId)
          return yield* new TeamNotFound({ teamId: input.teamId })

        const [memberIds, people, counts] = yield* Effect.all(
          [
            directory.membersOf(input.workspaceId, team.id),
            directory.people(input.workspaceId),
            tasks.countByState(team.id)
          ],
          { concurrency: 'unbounded' }
        )

        const next = onDuty(team)

        return {
          ...summary(team, memberIds, input.viewer),
          states: team.states.map(state => ({ ...workflowStateView(state), taskCount: counts.get(state.id) ?? 0 })),
          defaultStateId: team.defaultStateId,
          milestoneMapping: team.milestoneMapping,
          members: people.filter(person => memberIds.includes(person.id)),
          nonMembers: people.filter(person => !memberIds.includes(person.id)),
          triageRotation: {
            memberIds: team.triageResponsibility.memberIds,
            ...(next === undefined ? undefined : { next })
          }
        }
      })
    })
  })
)
