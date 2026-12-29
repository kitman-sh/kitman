import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'

/** One slot's hold on a Work Unit, from its claim until the slot is done with it. */
export type WorkHold = {
  /** Another slot of the replica claimed the Work Unit since, so this one's lease has ended. */
  readonly superseded: Effect.Effect<void>
  /** Waits until every slot that held the Work Unit before is done with it. */
  readonly earlierEnded: Effect.Effect<void>
  readonly end: Effect.Effect<void>
}

/**
 * The Work Units a replica's slots hold. Processes are reaped by Work Unit, so an attempt starts only once every one
 * before it has ended, or their reaping would kill it.
 */
export type WorkHolds = { readonly hold: (workUnitId: string) => Effect.Effect<WorkHold> }

type Held = { readonly superseded: Deferred.Deferred<void>; readonly ended: Deferred.Deferred<void> }

export const workHolds = (): WorkHolds => {
  /** Each Work Unit's holds that have not ended, in the order they were claimed. */
  const open = new Map<string, readonly Held[]>()

  return {
    hold: workUnitId =>
      Effect.gen(function* () {
        const earlier = open.get(workUnitId) ?? []
        const held: Held = { superseded: Deferred.makeUnsafe<void>(), ended: Deferred.makeUnsafe<void>() }
        open.set(workUnitId, [...earlier, held])

        yield* Effect.forEach(earlier, before => Deferred.succeed(before.superseded, undefined), { discard: true })

        return {
          superseded: Deferred.await(held.superseded),
          earlierEnded: Effect.forEach(earlier, before => Deferred.await(before.ended), { discard: true }),
          end: Effect.suspend(() => {
            const left = (open.get(workUnitId) ?? []).filter(other => other !== held)

            if (left.length === 0) open.delete(workUnitId)
            else open.set(workUnitId, left)

            return Effect.asVoid(Deferred.succeed(held.ended, undefined))
          })
        }
      })
  }
}
