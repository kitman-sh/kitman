import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'

/** Why Kitman pushed that work stops: its lease was revoked, its outcome is already recorded, or it was canceled. */
export type WorkStop = 'revoked' | 'settled' | 'canceled'

/** The lease a stop is about; an older API names only the Work Unit. */
type StoppedLease = { readonly workUnitId: string; readonly leaseId?: string }

/** The stops pushed for a replica's leases. A stop ends only its own lease, never a newer one of the same Work Unit. */
export type LeaseStops = {
  readonly stop: (lease: StoppedLease, kind: WorkStop) => void
  /** Waits for the lease's stop, one pushed before the wait began included. */
  readonly stopped: (lease: Required<StoppedLease>) => Effect.Effect<WorkStop>
  readonly forget: (leaseId: string) => void
}

type LeaseStop = {
  readonly workUnitId: string
  readonly pushed: Deferred.Deferred<WorkStop>
  awaited: boolean
}

export const leaseStops = (): LeaseStops => {
  const stops = new Map<string, LeaseStop>()

  const stopFor = ({ workUnitId, leaseId }: Required<StoppedLease>) => {
    const existing = stops.get(leaseId)

    if (existing !== undefined) return existing
    const created: LeaseStop = { workUnitId, pushed: Deferred.makeUnsafe<WorkStop>(), awaited: false }
    stops.set(leaseId, created)

    return created
  }

  const ofWorkUnit = (workUnitId: string) => [...stops].filter(([, stop]) => stop.workUnitId === workUnitId)

  return {
    stop: ({ workUnitId, leaseId }, kind) => {
      const stopping =
        leaseId === undefined
          ? // Kept for later, it would stop a lease it is not about.
            ofWorkUnit(workUnitId).flatMap(([, stop]) => (stop.awaited ? [stop] : []))
          : [stopFor({ workUnitId, leaseId })]

      for (const { pushed } of stopping) Deferred.doneUnsafe(pushed, Exit.succeed(kind))
    },
    stopped: lease =>
      Effect.suspend(() => {
        const stop = stopFor(lease)
        stop.awaited = true

        // Stops that arrived after their lease had ended, which nothing else would drop.
        for (const [leaseId, other] of ofWorkUnit(lease.workUnitId)) if (!other.awaited) stops.delete(leaseId)

        return Deferred.await(stop.pushed)
      }),
    forget: leaseId => void stops.delete(leaseId)
  }
}
