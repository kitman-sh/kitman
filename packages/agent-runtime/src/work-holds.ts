import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'

/** One slot's hold on a Work Unit, from its claim until the slot is done with it. */
export type WorkHold = {
  /** Another slot of the replica claimed the Work Unit since, so this one's lease has ended. */
  readonly superseded: Effect.Effect<void>
  /** Waits until the slot that held the Work Unit before is done with it. */
  readonly earlierEnded: Effect.Effect<void>
  readonly end: Effect.Effect<void>
}

/**
 * The Work Units a replica's slots hold. Processes are reaped by Work Unit, so an attempt starts only once the one
 * before it has ended, or that one's reaping would kill it.
 */
export type WorkHolds = { readonly hold: (workUnitId: string) => Effect.Effect<WorkHold> }

type Held = { readonly superseded: Deferred.Deferred<void>; readonly ended: Deferred.Deferred<void> }

export const workHolds = (): WorkHolds => {
  const latest = new Map<string, Held>()

  return {
    hold: workUnitId =>
      Effect.gen(function* () {
        const earlier = latest.get(workUnitId)
        const held: Held = { superseded: Deferred.makeUnsafe<void>(), ended: Deferred.makeUnsafe<void>() }
        latest.set(workUnitId, held)

        if (earlier !== undefined) yield* Deferred.succeed(earlier.superseded, undefined)

        const earlierEnded = earlier === undefined ? Effect.void : Deferred.await(earlier.ended)

        return {
          superseded: Deferred.await(held.superseded),
          earlierEnded,
          end: Effect.suspend(() => {
            if (latest.get(workUnitId) === held) latest.delete(workUnitId)

            return Effect.asVoid(Deferred.succeed(held.ended, undefined))
          })
        }
      })
  }
}
