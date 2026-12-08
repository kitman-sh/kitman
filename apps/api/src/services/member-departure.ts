import { MissionCommands } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { MemberDepartureSlot } from '../auth/auth'

/** Readdresses the Mission Update drafts that waited for a person who left a Workspace. */
export const MemberDepartureLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const slot = yield* MemberDepartureSlot
    const run = Effect.runPromiseWith(yield* Effect.context<never>())
    const missions = yield* MissionCommands

    slot.current = member =>
      run(
        missions.releaseAddressee({
          userId: UserId.make(member.userId),
          workspaceId: member.organizationId
        })
      )
  })
)
