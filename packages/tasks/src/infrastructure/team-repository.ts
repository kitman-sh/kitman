import { scopeTasksText } from '@kitman/core/scope-tasks.generated'
import { readableTeam, TeamReader } from '@kitman/db/team-reader'
import { taskTeams, teamDeliverySettings, teamKeys, teams, workflowStates } from '@kitman/db'
import { and, asc, eq, notInArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { TeamRepository } from '../application'
import { MilestoneMapping, Team, TeamId, TeamKey, UserId, WorkflowState, WorkflowStateId } from '../domain'
import { TasksDb } from './db'
import { announceSettings } from './task-live'

type StateRow = Pick<
  typeof workflowStates.$inferSelect,
  'id' | 'name' | 'category' | 'position' | 'color' | 'agentPickup'
>

type TeamRow = {
  readonly team: typeof taskTeams.$inferSelect
  readonly name: string
  readonly visibility: Team['visibility']
  readonly states: readonly StateRow[]
}

/** The Team's workflow states, read with the Team so loading it takes one statement. */
const teamStates = sql<readonly StateRow[]>`coalesce((
  SELECT jsonb_agg(jsonb_build_object(
    'id', ${workflowStates.id},
    'name', ${workflowStates.name},
    'category', ${workflowStates.category},
    'position', ${workflowStates.position},
    'color', ${workflowStates.color},
    'agentPickup', ${workflowStates.agentPickup}
  ) ORDER BY ${workflowStates.position})
  FROM ${workflowStates}
  WHERE ${workflowStates.teamId} = ${taskTeams.teamId}
), '[]'::jsonb)`

const stateRows = (team: Team) =>
  team.states.map(state => ({
    id: state.id,
    teamId: team.id,
    name: state.name,
    category: state.category,
    position: state.position,
    color: state.color,
    agentPickup: state.agentPickup
  }))

export const TeamRepositoryLive = Layer.effect(
  TeamRepository,
  Effect.gen(function* () {
    const db = yield* TasksDb

    const load = (rows: readonly TeamRow[]) =>
      rows.map(
        ({ team: row, name, visibility, states }) =>
          new Team({
            id: TeamId.make(row.teamId),
            workspaceId: row.workspaceId,
            name,
            visibility,
            key: TeamKey.make(row.key),
            ...(row.description === null ? undefined : { description: row.description }),
            states: states.map(
              state =>
                new WorkflowState({
                  id: WorkflowStateId.make(state.id),
                  name: state.name,
                  category: state.category,
                  position: state.position,
                  color: state.color,
                  agentPickup: state.agentPickup
                })
            ),
            defaultStateId: WorkflowStateId.make(row.defaultStateId),
            triageEnabled: row.triageEnabled,
            triageResponsibility: {
              memberIds: row.triageMemberIds.map(memberId => UserId.make(memberId)),
              index: row.triageIndex
            },
            milestoneMapping: Schema.decodeSync(MilestoneMapping)(row.milestoneMapping),
            revision: row.revision
          })
      )

    const select = db
      .select({ team: taskTeams, name: teams.name, visibility: teams.visibility, states: teamStates })
      .from(taskTeams)
      .innerJoin(teams, eq(teams.id, taskTeams.teamId))

    return TeamRepository.of({
      find: teamId =>
        Effect.flatMap(TeamReader, reader =>
          select.where(and(eq(taskTeams.teamId, teamId), readableTeam(taskTeams.teamId, reader)))
        ).pipe(
          Effect.map(load),
          Effect.map(found => Option.fromNullishOr(found[0])),
          Effect.orDie
        ),
      findAsKitman: teamId =>
        select.where(eq(taskTeams.teamId, teamId)).pipe(
          Effect.map(load),
          Effect.map(found => Option.fromNullishOr(found[0])),
          Effect.orDie
        ),
      inWorkspace: workspaceId =>
        Effect.flatMap(TeamReader, reader =>
          select
            .where(and(eq(taskTeams.workspaceId, workspaceId), readableTeam(taskTeams.teamId, reader)))
            .orderBy(asc(teams.createdAt), asc(taskTeams.teamId))
        ).pipe(Effect.map(load), Effect.orDie),
      takenKeys: workspaceId =>
        db
          .select({ key: teamKeys.key })
          .from(teamKeys)
          .where(eq(teamKeys.workspaceId, workspaceId))
          .pipe(
            Effect.map(rows => new Set(rows.map(row => row.key))),
            Effect.orDie
          ),
      requiredScopeGuide: teamId =>
        db
          .select({ agentsStateScope: teamDeliverySettings.agentsStateScope })
          .from(teamDeliverySettings)
          .where(eq(teamDeliverySettings.teamId, teamId))
          .pipe(
            Effect.map(([settings]) =>
              settings?.agentsStateScope === true ? Option.some(scopeTasksText) : Option.none()
            ),
            Effect.orDie
          ),
      insert: team =>
        Effect.gen(function* () {
          yield* db.insert(taskTeams).values({
            teamId: team.id,
            workspaceId: team.workspaceId,
            key: team.key,
            description: team.description ?? null,
            defaultStateId: team.defaultStateId,
            triageEnabled: team.triageEnabled,
            triageMemberIds: team.triageResponsibility.memberIds,
            triageIndex: team.triageResponsibility.index,
            milestoneMapping: team.milestoneMapping,
            revision: team.revision
          })
          yield* db
            .insert(teamKeys)
            .values({ workspaceId: team.workspaceId, key: team.key, teamId: team.id, status: 'current' })
          yield* db.insert(workflowStates).values(stateRows(team))
        }).pipe(Effect.orDie),
      update: (team, previousKey) =>
        Effect.gen(function* () {
          const saved = yield* db
            .update(taskTeams)
            .set({
              key: team.key,
              description: team.description ?? null,
              defaultStateId: team.defaultStateId,
              triageEnabled: team.triageEnabled,
              triageMemberIds: team.triageResponsibility.memberIds,
              triageIndex: team.triageResponsibility.index,
              milestoneMapping: team.milestoneMapping,
              revision: team.revision,
              updatedAt: sql`now()`
            })
            .where(and(eq(taskTeams.teamId, team.id), eq(taskTeams.revision, team.revision - 1)))
            .returning({ teamId: taskTeams.teamId })

          if (saved.length === 0) return yield* Effect.die(`Team ${team.id} changed since it was read`)

          yield* db.delete(workflowStates).where(
            and(
              eq(workflowStates.teamId, team.id),
              notInArray(
                workflowStates.id,
                team.states.map(state => state.id)
              )
            )
          )
          yield* db
            .insert(workflowStates)
            .values(stateRows(team))
            .onConflictDoUpdate({
              target: workflowStates.id,
              set: {
                name: sql`excluded.name`,
                position: sql`excluded.position`,
                color: sql`excluded.color`,
                agentPickup: sql`excluded.agent_pickup`,
                updatedAt: sql`now()`
              }
            })

          if (Option.isSome(previousKey)) {
            yield* db
              .update(teamKeys)
              .set({ status: 'previous' })
              .where(and(eq(teamKeys.workspaceId, team.workspaceId), eq(teamKeys.key, previousKey.value)))
            yield* db
              .insert(teamKeys)
              .values({ workspaceId: team.workspaceId, key: team.key, teamId: team.id, status: 'current' })
          }
        }).pipe(Effect.orDie),
      setTriageIndex: (teamId, index) =>
        db
          .update(taskTeams)
          .set({ triageIndex: index })
          .where(eq(taskTeams.teamId, teamId))
          .pipe(Effect.asVoid, Effect.orDie),
      announce: team =>
        announceSettings(db, {
          workspaceId: team.workspaceId,
          teamId: team.id,
          resource: 'teams',
          // Its key, name and states show inside every Task read, which all carry the Workspace key.
          keys: [
            `teams:${team.workspaceId}`,
            `team:${team.id}`,
            `team:${team.id}:tasks`,
            `workspace:${team.workspaceId}:tasks`,
            `workspace:${team.workspaceId}:triage`,
            `workspace:${team.workspaceId}`
          ]
        })
    })
  })
)
