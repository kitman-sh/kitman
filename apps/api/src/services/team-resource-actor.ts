import type { TeamResourceActor } from '@kitman/application'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import type { ActorContext } from '../auth/actor-context'
import { WorkspaceAccessService } from './workspace-access.service'

/** The actor with their person, Workspace role and the Private Teams hidden from them. */
export const teamResourceActor = (actor: ActorContext, workspaceId: string) =>
  Effect.gen(function* () {
    const snapshot = yield* WorkspaceAccessService.use(access => access.requireWorkspaceMember(actor, workspaceId))

    const userId = Match.value(actor).pipe(
      Match.when({ actorType: 'human' }, human => human.userId),
      Match.when({ actorType: 'delegated_agent' }, delegated => delegated.delegatedByUserId),
      Match.orElse(() => undefined)
    )

    return {
      actorType: actor.actorType,
      actorId: actor.actorId,
      ...(userId === undefined ? undefined : { userId }),
      ...(snapshot.workspaceRole === undefined ? undefined : { workspaceRole: snapshot.workspaceRole }),
      ...(snapshot.hiddenTeamIds === undefined ? undefined : { hiddenTeamIds: snapshot.hiddenTeamIds })
    } satisfies TeamResourceActor
  })
