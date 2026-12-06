import { ApplicationError, KitmanDb, readRunFailure } from '@kitman/application'
import { buildBugEvidence, KitmanVersion } from '@kitman/core/bug-evidence'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type { ActorContext } from '../auth/actor-context'
import { HttpError } from '../http-error'
import { AppConfig } from '../infra/config'
import { requireTeamContentAccessForActor, WorkspaceAccessService } from './workspace-access.service'

export const releasedKitmanVersion = (version: string | undefined) =>
  Schema.is(KitmanVersion)(version)
    ? Effect.succeed(version)
    : Effect.fail(new ApplicationError('kitman_version_unknown', 'This deployment names no released Kitman version'))

const isRefusal = (error: Error) => error instanceof HttpError && (error.status === 403 || error.status === 404)

export const senderBugEvidence = (
  actor: ActorContext,
  input: { readonly workspaceId: string; readonly runIds: readonly string[] }
) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const access = yield* WorkspaceAccessService
    const version = yield* releasedKitmanVersion((yield* AppConfig).build?.version)

    return yield* buildBugEvidence(
      { kitmanVersion: version, ...input },
      {
        read: runId => readRunFailure(db, runId),
        canSee: run =>
          requireTeamContentAccessForActor(access, actor, { workspaceId: run.workspaceId, teamId: run.teamId }).pipe(
            Effect.as(true),
            Effect.catchIf(isRefusal, () => Effect.succeed(false)),
            // A standalone agent outside the Workspace is refused by a throw.
            Effect.catchDefect(defect =>
              defect instanceof Error && isRefusal(defect) ? Effect.succeed(false) : Effect.die(defect)
            )
          )
      }
    )
  })
