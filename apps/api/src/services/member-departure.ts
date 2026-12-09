import { createId } from '@kitman/core'
import { toDate } from '@kitman/core/time'
import { CatalogMeasures, MissionCommands, WorkTransaction } from '@kitman/tasks/application'
import { allCatalogMeasures, UserId } from '@kitman/tasks/domain'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { MemberDepartureSlot } from '../auth/auth'

/**
 * Readdresses the Mission Update drafts that waited for a person who left a Workspace, and recomputes the catalog
 * measures of the private Visions they could read, whose population can now take more in.
 */
export const MemberDepartureLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const slot = yield* MemberDepartureSlot
    const run = Effect.runPromiseWith(yield* Effect.context<never>())
    const missions = yield* MissionCommands
    const catalog = yield* CatalogMeasures
    const transaction = yield* WorkTransaction

    const recompute = (userId: string, visionIds: readonly string[]) =>
      visionIds.length === 0
        ? Effect.void
        : transaction.run(
            Effect.flatMap(Clock.currentTimeMillis, now =>
              catalog.recompute(
                visionIds.map(visionId => ({ kind: 'vision', visionId, before: { left: userId } })),
                { key: `departure-${createId()}`, at: toDate(now), measures: allCatalogMeasures }
              )
            )
          )

    slot.current = (member, visionIds) =>
      run(
        Effect.andThen(
          missions.releaseAddressee({
            userId: UserId.make(member.userId),
            workspaceId: member.organizationId
          }),
          recompute(member.userId, visionIds)
        )
      )
  })
)
