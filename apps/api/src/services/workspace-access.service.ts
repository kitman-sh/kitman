import type { KitActor } from '@kitman/application'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { BetterAuthService } from '../auth/auth'
import { organizationCall } from '../auth/organization'
import { teamMembers, teams } from '@kitman/db'
import { and, eq, sql } from 'drizzle-orm'
import { teamReaderOf, type ActorContext } from '../auth/actor-context'
import { ForbiddenError, NotFoundError, toApiError } from '../http-error'
import { Db } from '../infra/db'
import { sharedMembership } from './request-access-memo'

export type WorkspaceAccessSnapshot = {
  readonly workspaceRole?: string
  /** The private Teams the actor is not in, whose content reads as not found. */
  readonly hiddenTeamIds?: ReadonlySet<string>
}

export function canManageWorkspace(snapshot: WorkspaceAccessSnapshot) {
  return snapshot.workspaceRole === 'owner' || snapshot.workspaceRole === 'admin'
}

/** Team content is open to every member of the Team's Workspace (ADR-0053), but a private Team's to its members. */
export function requireTeamContentAccessForActor(
  deps: Pick<WorkspaceAccessServiceValue, 'requireWorkspaceMember'>,
  actor: ActorContext,
  content: { readonly workspaceId: string; readonly teamId: string | null | undefined }
) {
  return Effect.gen(function* () {
    const snapshot = yield* sharedMembership(
      actor,
      content.workspaceId,
      deps.requireWorkspaceMember(actor, content.workspaceId)
    )

    if (content.teamId != null && snapshot.hiddenTeamIds?.has(content.teamId))
      return yield* new NotFoundError('Not found')
  })
}

/** A Team row as the content it owns. */
export const teamContent = (team: { readonly id: string; readonly workspaceId: string }) => ({
  workspaceId: team.workspaceId,
  teamId: team.id
})

export function requireWorkspaceOwnerOrAdminForActor(
  deps: Pick<WorkspaceAccessServiceValue, 'requireWorkspaceMember'>,
  actor: ActorContext,
  workspaceId: string
) {
  return Effect.gen(function* () {
    const snapshot = yield* deps.requireWorkspaceMember(actor, workspaceId)

    if (!canManageWorkspace(snapshot)) {
      return yield* new ForbiddenError('Workspace owner/admin approval required')
    }
  })
}

export function humanUserIdForSelfJoin(actor: ActorContext) {
  if (actor.actorType === 'human') return actor.userId

  if (actor.actorType === 'delegated_agent') return actor.delegatedByUserId
  throw new ForbiddenError('Human self-join actor required')
}

export function agentWorkspaceSnapshot(actor: ActorContext, workspaceId: string) {
  if (actor.actorType !== 'agent') return undefined

  if (actor.workspaceId !== workspaceId && actor.activeWorkspaceId !== workspaceId) {
    throw new ForbiddenError('Workspace membership required')
  }

  return {} satisfies WorkspaceAccessSnapshot
}

/** `agentWorkspaceSnapshot` with a Workspace mismatch as an Effect failure, not a defect. */
export const agentWorkspaceAccess = (actor: ActorContext, workspaceId: string) =>
  Effect.try({ try: () => agentWorkspaceSnapshot(actor, workspaceId), catch: toApiError })

export interface WorkspaceAccessServiceValue {
  readonly requireWorkspaceMember: (
    actor: ActorContext,
    workspaceId: string
  ) => Effect.Effect<WorkspaceAccessSnapshot, Error>
}

export class WorkspaceAccessService extends Context.Service<WorkspaceAccessService, WorkspaceAccessServiceValue>()(
  'WorkspaceAccessService'
) {}

export const WorkspaceAccessServiceLive = Layer.effect(
  WorkspaceAccessService,
  Effect.gen(function* () {
    const { auth } = yield* BetterAuthService
    const db = yield* Db

    const hiddenTeams = (actor: ActorContext, workspaceId: string) => {
      const reader = teamReaderOf(actor)

      if (reader === undefined) return Effect.succeed(new Set<string>())

      const notMember =
        reader.person === undefined
          ? undefined
          : sql`NOT EXISTS (SELECT 1 FROM ${teamMembers} WHERE ${teamMembers.teamId} = ${teams.id} AND ${teamMembers.userId} = ${reader.person})`

      return db
        .select({ id: teams.id })
        .from(teams)
        .where(and(eq(teams.organizationId, workspaceId), eq(teams.visibility, 'private'), notMember))
        .pipe(Effect.map(rows => new Set(rows.map(row => row.id))))
    }

    const requireWorkspaceMember: WorkspaceAccessServiceValue['requireWorkspaceMember'] = (actor, workspaceId) =>
      Effect.gen(function* () {
        const agentSnapshot = yield* agentWorkspaceAccess(actor, workspaceId)

        if (agentSnapshot !== undefined)
          return { ...agentSnapshot, hiddenTeamIds: yield* hiddenTeams(actor, workspaceId) }

        const userId = yield* Effect.try({ try: () => humanUserIdForSelfJoin(actor), catch: toApiError })

        const member = yield* organizationCall(auth, adapter =>
          adapter.checkMembership({ userId, organizationId: workspaceId })
        )

        if (!member) return yield* new ForbiddenError('Workspace membership required')

        return { workspaceRole: member.role, hiddenTeamIds: yield* hiddenTeams(actor, workspaceId) }
      })

    return WorkspaceAccessService.of({ requireWorkspaceMember })
  })
)

/**
 * The actor with their role in the Workspace, which the Kit store checks against the Kit's layer. A Team the actor
 * cannot see is not found, as it is everywhere else.
 */
export const kitActor = (actor: ActorContext, workspaceId: string, teamId?: string) =>
  Effect.gen(function* () {
    const snapshot = yield* WorkspaceAccessService.use(access => access.requireWorkspaceMember(actor, workspaceId))

    if (teamId !== undefined && snapshot.hiddenTeamIds?.has(teamId)) return yield* new NotFoundError('Team not found')

    return {
      actorType: actor.actorType,
      actorId: actor.actorId,
      ...(actor.actorType === 'agent'
        ? undefined
        : { userId: actor.actorType === 'human' ? actor.userId : actor.delegatedByUserId }),
      ...(snapshot.workspaceRole === undefined ? undefined : { workspaceRole: snapshot.workspaceRole })
    } satisfies KitActor
  })
