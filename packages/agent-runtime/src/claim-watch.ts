import type { RunnerProblemReport, WorkUnitClaimResult } from '@kitman/core'
import type { ResourcePool } from '@kitman/core/resource-class'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import { IdleRecheck, type ClaimOptions } from './runner-replica'

/** How long work may wait while this replica's free slots claim none of it before the Runner reports it. */
export const ClaimsStalledAfter = Duration.times(IdleRecheck, 3)

/** A slot that asked within this is still looking for work; an idle slot asks at least once an IdleRecheck, answered or not. */
const LookingWithin = Duration.times(IdleRecheck, 1.5)

/**
 * Watches the claims this replica sends Kitman, to report `claims_stalled` while work waits for it, a slot of it is
 * free, and no claim takes the work: Kitman leaves its claims unanswered, or counts every slot of it as filled.
 */
export type ClaimWatch = {
  /** Watches one claim sent to Kitman with `options`; a claim the Runner refuses itself, such as while it drains, is not watched. */
  readonly watch: <E, R>(
    options: ClaimOptions,
    claim: Effect.Effect<WorkUnitClaimResult, E, R>
  ) => Effect.Effect<WorkUnitClaimResult, E, R>
  readonly problems: Effect.Effect<readonly RunnerProblemReport[]>
}

/** A claim answered slower than this is logged, so a Runner that stops claiming shows whether Kitman answers. */
const SlowClaim = Duration.seconds(10)

export const loggedClaim = <E, R>(capacitySlot: string, claim: Effect.Effect<WorkUnitClaimResult, E, R>) =>
  Effect.gen(function* () {
    const startedAt = yield* Clock.currentTimeMillis

    const unanswered = Effect.andThen(
      Effect.sleep(IdleRecheck),
      Effect.logWarning('runner_claim_unanswered', { capacitySlot, waitedMs: Duration.toMillis(IdleRecheck) })
    )

    const result = yield* Effect.scoped(Effect.andThen(Effect.forkScoped(unanswered), claim))
    const tookMs = (yield* Clock.currentTimeMillis) - startedAt

    if (result.workUnit !== undefined)
      yield* Effect.logInfo('runner_claim_granted', {
        capacitySlot,
        workUnitId: result.workUnit.id,
        kind: result.workUnit.kind,
        tookMs
      })
    else if (result.replicaFull === true)
      yield* Effect.logWarning('runner_claim_replica_full', { capacitySlot, tookMs })
    else if (tookMs >= Duration.toMillis(SlowClaim))
      yield* Effect.logWarning('runner_claim_slow', { capacitySlot, tookMs })

    return result
  })

/** What a claim looks for: work of its slot's pool, or a `resolveRevisions` Step or a deploy, which take no slot. */
type Sought = ResourcePool | 'resolve' | 'deploy' | 'unnamed_deploy'

/** What new work a claim looks for; none for one that takes back a lease, or that says nothing of its pool's other work. */
const soughtBy = (options: ClaimOptions): Sought | undefined => {
  if (options.heldOnly === true || options.shippingOnly === true) return undefined

  if (options.deployOnly === true) return 'deploy'

  if (options.unnamedDeployOnly === true) return 'unnamed_deploy'

  return options.resolveOnly === true ? 'resolve' : options.pool
}

type SoughtWatch = {
  lastAskedAt: number | undefined
  /** The work signals after which a claim for this work found none waiting. */
  accounted: number
  replicaFull: boolean
  waitingSince: number | undefined
}

const unwatched = (): SoughtWatch => ({
  lastAskedAt: undefined,
  accounted: 0,
  replicaFull: false,
  waitingSince: undefined
})

/**
 * `workSignalled` counts the work signals the replica has received. A signal names no pool and may stand for many Work
 * Units, so it stays open for each pool until a claim for that pool finds none: a granted claim only restarts the wait.
 */
export const claimWatch = (workSignalled: Effect.Effect<number>): ClaimWatch => {
  const watches: Record<Sought, SoughtWatch> = {
    io: unwatched(),
    compute: unwatched(),
    resolve: unwatched(),
    deploy: unwatched(),
    unnamed_deploy: unwatched()
  }

  const observe = (now: number, signalled: number) => {
    for (const watch of Object.values(watches)) {
      const looking = watch.lastAskedAt !== undefined && now - watch.lastAskedAt <= Duration.toMillis(LookingWithin)

      if (looking && (signalled > watch.accounted || watch.replicaFull)) watch.waitingSince ??= now
      else watch.waitingSince = undefined
    }
  }

  const observed = Effect.flatMap(Clock.currentTimeMillis, now =>
    Effect.map(workSignalled, signalled => observe(now, signalled))
  )

  const answered = (watch: SoughtWatch, signalledBefore: number, result: WorkUnitClaimResult) => {
    watch.replicaFull = result.replicaFull === true

    if (watch.replicaFull) return
    watch.waitingSince = undefined

    if (result.workUnit === undefined) watch.accounted = Math.max(watch.accounted, signalledBefore)
  }

  return {
    watch: (options, claim) =>
      Effect.gen(function* () {
        const sought = soughtBy(options)
        const now = yield* Clock.currentTimeMillis
        const signalled = yield* workSignalled
        // A wait that ended while no slot looked is not carried into this claim.
        observe(now, signalled)

        if (sought !== undefined) watches[sought].lastAskedAt = now
        observe(now, signalled)

        const result = yield* claim

        if (sought !== undefined) answered(watches[sought], signalled, result)
        yield* observed

        return result
      }),
    problems: Effect.gen(function* () {
      yield* observed
      const now = yield* Clock.currentTimeMillis

      const [longest] = Object.values(watches)
        .flatMap(({ waitingSince, replicaFull }) =>
          waitingSince === undefined ? [] : [{ waited: Duration.millis(now - waitingSince), replicaFull }]
        )
        .toSorted((a, b) => Duration.toMillis(b.waited) - Duration.toMillis(a.waited))

      if (longest === undefined || Duration.isLessThan(longest.waited, ClaimsStalledAfter)) return []
      const minutes = Math.floor(Duration.toMinutes(longest.waited))

      return [
        {
          code: 'claims_stalled',
          message: longest.replicaFull
            ? `Kitman has counted every slot of this Runner as taken for ${minutes} minutes, though one is free, so the work waiting for it is not claimed.`
            : `Kitman signalled work for this Runner and it has a free slot, but none of its claims for that work has been answered for ${minutes} minutes.`,
          fix: 'Restart the Runner. If it happens again, report it with the Runner’s log.'
        }
      ]
    })
  }
}
