import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'

/** What keeps a VM from starting now, and whether that passes by itself. */
export type VmHold = { readonly reason: string; readonly passes: boolean }

const looksEvery = Duration.seconds(5)

/** An Engine or Egress update waits for VMs that may run for a good while. */
const waitsAtMost = Duration.minutes(30)

/**
 * Waits until `look` finds that a VM may start, and gives the reason when it does not come to that. The claim of a
 * `build` does not say that it needs a VM, so a Runner whose checks run elsewhere finds out only once it holds it.
 */
export const noVmForImageBuild = <R>(look: Effect.Effect<VmHold | undefined, never, R>) =>
  Effect.gen(function* () {
    const until = (yield* Clock.currentTimeMillis) + Duration.toMillis(waitsAtMost)

    while (true) {
      const hold = yield* look

      if (hold === undefined) return undefined

      if (!hold.passes || (yield* Clock.currentTimeMillis) >= until) return hold.reason
      yield* Effect.sleep(looksEvery)
    }
  })
