import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError, NotFoundError } from '../http-error'
import { requireTeamContentAccessForActor, WorkspaceAccessService } from './workspace-access.service'

/** Whether an actor may read what a Run's repositories hold; every Transcript and Run File read asks it. */
export interface ForgeContentAccessValue {
  readonly readable: (
    actor: ActorContext,
    scope: { readonly workspaceId: string; readonly teamId?: string }
  ) => Effect.Effect<boolean, Error>
}

export class ForgeContentAccess extends Context.Service<ForgeContentAccess, ForgeContentAccessValue>()(
  'ForgeContentAccess'
) {}

/** Repository content is open to the Workspace's members (ADR-0053). */
export const ForgeContentAccessLive = Layer.effect(
  ForgeContentAccess,
  Effect.gen(function* () {
    const access = yield* WorkspaceAccessService

    return ForgeContentAccess.of({
      readable: (actor, scope) =>
        requireTeamContentAccessForActor(access, actor, { workspaceId: scope.workspaceId, teamId: scope.teamId }).pipe(
          Effect.as(true),
          Effect.catchIf(
            error => error instanceof ForbiddenError || error instanceof NotFoundError,
            () => Effect.succeed(false)
          )
        )
    })
  })
)
