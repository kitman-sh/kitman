import { teamMembers, teams } from '@kitman/db'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-journal'
import type { SecretActor } from './secret.store'

/** Who changes a Team's resource: the actor's person, their Workspace role and the Private Teams hidden from them. */
export type TeamResourceActor = SecretActor & {
  readonly userId?: string
  readonly hiddenTeamIds?: ReadonlySet<string>
}

export const managesWorkspace = (actor: TeamResourceActor) =>
  actor.workspaceRole === 'owner' || actor.workspaceRole === 'admin'

/**
 * Fails unless the Team is in the Workspace and the actor sees it, and is a member of it or a Workspace owner or admin.
 * `resources` is what a refusal says they may not change, such as `network hosts`.
 */
export const requireTeamResourceChangeable = (
  db: Pick<Transaction, 'select'>,
  {
    workspaceId,
    teamId,
    actor
  }: { readonly workspaceId: string; readonly teamId: string; readonly actor: TeamResourceActor },
  resources: string
) =>
  Effect.gen(function* () {
    const [team] = yield* db
      .select({ id: teams.id })
      .from(teams)
      .where(and(eq(teams.id, teamId), eq(teams.organizationId, workspaceId)))

    if (team === undefined || actor.hiddenTeamIds?.has(teamId) === true)
      return yield* new ApplicationNotFoundError('Team not found')

    if (managesWorkspace(actor)) return

    const [membership] =
      actor.userId === undefined
        ? []
        : yield* db
            .select({ id: teamMembers.id })
            .from(teamMembers)
            .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, actor.userId)))

    if (membership === undefined)
      return yield* new ApplicationError(
        'forbidden',
        `Only a member of the Team, or a Workspace owner or admin, may change the Team's ${resources}`
      )
  })
