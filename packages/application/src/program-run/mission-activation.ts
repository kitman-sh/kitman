import { missions } from '@kitman/db'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { activatePlannedMissionIn, lockMissionCompletionIn } from '../mission-events'
import { readerOf, requirePm, visibleMissions } from './missions'
import { type ProgramLease, type StoreContext, requireRunLease } from './shared'

export type MissionActivation = { readonly missionId: string; readonly activated: boolean }

export interface MissionActivationStore {
  /**
   * Sets a planned Mission with a gate Task active for the leased Run's Delivery Owner; one already active is left.
   * Only the Mission's current PM Run may, as for `claimMissionPm`, else not_the_pm. It is refused with
   * mission_not_planned in any other status and mission_has_no_gate without a gate, and a Mission the Delivery Owner
   * cannot see is not found.
   */
  readonly activateMission: (
    lease: ProgramLease,
    request: { readonly missionId: string }
  ) => Effect.Effect<MissionActivation, Error>
}

const notFound = (missionId: string) => new ApplicationNotFoundError(`Mission ${missionId} not found`)

export const missionActivationStore = ({ db, noticed }: StoreContext): MissionActivationStore => ({
  activateMission: (lease, { missionId }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireRunLease(tx, lease)

        // Before the Mission's row lock, in the order every change that can complete a Mission takes them.
        yield* noticed(lockMissionCompletionIn(tx, run.workspaceId))
        yield* requirePm(tx, lease, missionId)

        const reader = yield* readerOf(tx, run)

        const [mission] = reader.member
          ? yield* visibleMissions(tx, run.workspaceId, reader.person, eq(missions.id, missionId))
          : []

        if (mission === undefined) return yield* notFound(missionId)

        const activation = yield* noticed(activatePlannedMissionIn(tx, run.workspaceId, missionId, reader.person))

        return yield* Match.valueTags(activation, {
          Activated: () => Effect.succeed({ missionId, activated: true }),
          Active: () => Effect.succeed({ missionId, activated: false }),
          NotVisible: () => Effect.fail(notFound(missionId)),
          NotPlanned: ({ status }) =>
            Effect.fail(new ApplicationError('mission_not_planned', `Mission ${missionId} is ${status}, not planned`)),
          NoGate: () =>
            Effect.fail(new ApplicationError('mission_has_no_gate', `Mission ${missionId} has no gate Task`))
        })
      })
    )
})
