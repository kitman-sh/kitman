import { members, proposalRevisions, teamMembers, teams } from '@kitman/db'
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { DbValue } from '../infra/db'

/**
 * Whether no Workspace member but `userId` can read `teamId`, so none can approve a Run's proposal there under
 * `require_other_team_member`. A private Team is read by its members alone; no Team means the whole Workspace.
 */
export const aloneInTeam = (
  database: Pick<DbValue, 'select'>,
  workspaceId: string,
  teamId: string | null,
  userId: string
) =>
  Effect.map(
    database
      .select({ userId: members.userId })
      .from(members)
      .where(
        and(
          eq(members.organizationId, workspaceId),
          ne(members.userId, userId),
          teamId === null
            ? undefined
            : sql`NOT EXISTS (SELECT 1 FROM ${teams} WHERE ${teams.id} = ${teamId} AND ${teams.visibility} = 'private' AND NOT EXISTS (SELECT 1 FROM ${teamMembers} WHERE ${teamMembers.teamId} = ${teams.id} AND ${teamMembers.userId} = ${members.userId}))`
        )
      )
      .limit(1),
    others => others.length === 0
  )

interface ProposalPlace {
  readonly id: string
  readonly teamId: string | null
}

/**
 * The Team each proposal concerns: its own, or else the one its latest revision names to file a Task into, as a
 * Run's Workspace-scoped Task proposal does.
 */
export const proposalTeamIds = (database: Pick<DbValue, 'select'>, places: ReadonlyArray<ProposalPlace>) =>
  Effect.gen(function* () {
    const unscoped = places.flatMap(place => (place.teamId === null ? [place.id] : []))

    const named =
      unscoped.length === 0
        ? []
        : yield* database
            .select({
              proposalId: proposalRevisions.proposalId,
              teamId: sql<string | null>`${proposalRevisions.payloadJson} -> 'task' ->> 'teamId'`
            })
            .from(proposalRevisions)
            .where(inArray(proposalRevisions.proposalId, unscoped))
            .orderBy(asc(proposalRevisions.revisionNumber))

    // Ascending, so each proposal's latest revision is set last.
    const namedBy = new Map(named.map(row => [row.proposalId, row.teamId]))

    return new Map(places.map(place => [place.id, place.teamId ?? namedBy.get(place.id) ?? null]))
  })

/**
 * Whether nobody but the person a proposing Run acted for may approve the proposal. `filingTeamId`, the Team an
 * approval files the Task into, replaces the proposed Team, so a Task cannot be filed past a colleague who reads it.
 */
export const nobodyElseCanApprove = (
  database: Pick<DbValue, 'select'>,
  proposal: ProposalPlace & { readonly workspaceId: string; readonly delegatedByUserId: string | null },
  filingTeamId?: string
) =>
  Effect.gen(function* () {
    if (proposal.delegatedByUserId === null) return false

    const teamId = filingTeamId ?? (yield* proposalTeamIds(database, [proposal])).get(proposal.id) ?? null

    return yield* aloneInTeam(database, proposal.workspaceId, teamId, proposal.delegatedByUserId)
  })
