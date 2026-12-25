import { missions } from '@kitman/db'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { leasedWorkspaceIn } from '../event-waits'
import { activatePlannedMissionIn, lockMissionCompletionIn } from '../mission-events'
import { deliveryOwnerOf } from '../notifications'
import { lockMissionAsPm, readerOf, visibleMissions } from './missions'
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
        const workspaceId = yield* leasedWorkspaceIn(tx, lease.workUnitId)

        // Takes the Event waits lock, which Event delivery holds while it waits on the Run, so before the Run's own.
        if (workspaceId !== undefined) yield* noticed(lockMissionCompletionIn(tx, workspaceId))

        const { run } = yield* requireRunLease(tx, lease)
        const reader = yield* readerOf(tx, run)

        const [visible] = reader.member
          ? yield* visibleMissions(tx, run.workspaceId, reader.person, eq(missions.id, missionId))
          : []

        if (visible === undefined) return yield* notFound(missionId)

        yield* lockMissionAsPm(tx, run, missionId, 'set it active')

        const activation = yield* noticed(
          activatePlannedMissionIn(tx, run.workspaceId, missionId, deliveryOwnerOf(run))
        )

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
