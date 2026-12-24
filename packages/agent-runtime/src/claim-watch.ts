import type { RunnerProblemReport, WorkUnitClaimResult } from '@kitman/core'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import type { RunningKind } from './runner-environment'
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
    options: ClaimOptions | undefined,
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

/** The kinds of new work a claim takes; one that only takes back a lease takes none. */
const kindsTaken = (options: ClaimOptions | undefined): readonly RunningKind[] => {
  if (options?.heldOnly === true) return []

  if (options?.resolveOnly === true) return ['resolve']

  return [
    'orchestration',
    ...(options?.takesAgentSteps === false ? [] : (['agent_step', 'capture'] as const)),
    ...(options?.takesVerifications === false ? [] : (['verification'] as const))
  ]
}

type KindWatch = {
  lastAskedAt: number | undefined
  /** The work signals after which a claim for this kind found none waiting. */
  accounted: number
  replicaFull: boolean
  waitingSince: number | undefined
}

const unwatched = (): KindWatch => ({
  lastAskedAt: undefined,
  accounted: 0,
  replicaFull: false,
  waitingSince: undefined
})

/**
 * `workSignalled` counts the work signals the replica has received. A signal names no kind and may stand for many Work
 * Units, so it stays open for each kind until a claim that takes that kind finds none: a granted claim only restarts
 * the wait.
 */
export const claimWatch = (workSignalled: Effect.Effect<number>): ClaimWatch => {
  const kinds: Record<RunningKind, KindWatch> = {
    orchestration: unwatched(),
    agent_step: unwatched(),
    capture: unwatched(),
    verification: unwatched(),
    resolve: unwatched()
  }

  const observe = (now: number, signalled: number) => {
    for (const kind of Object.values(kinds)) {
      const looking = kind.lastAskedAt !== undefined && now - kind.lastAskedAt <= Duration.toMillis(LookingWithin)

      if (looking && (signalled > kind.accounted || kind.replicaFull)) kind.waitingSince ??= now
      else kind.waitingSince = undefined
    }
  }

  const observed = Effect.flatMap(Clock.currentTimeMillis, now =>
    Effect.map(workSignalled, signalled => observe(now, signalled))
  )

  const answered = (taken: readonly RunningKind[], signalledBefore: number, result: WorkUnitClaimResult) => {
    for (const name of taken) {
      const kind = kinds[name]
      kind.replicaFull = result.replicaFull === true

      if (kind.replicaFull) continue
      kind.waitingSince = undefined

      if (result.workUnit === undefined) kind.accounted = Math.max(kind.accounted, signalledBefore)
    }
  }

  return {
    watch: (options, claim) =>
      Effect.gen(function* () {
        const taken = kindsTaken(options)
        const now = yield* Clock.currentTimeMillis
        const signalled = yield* workSignalled
        // A wait that ended while no slot looked is not carried into this claim.
        observe(now, signalled)

        for (const kind of taken) kinds[kind].lastAskedAt = now
        observe(now, signalled)

        const result = yield* claim
        answered(taken, signalled, result)
        yield* observed

        return result
      }),
    problems: Effect.gen(function* () {
      yield* observed
      const now = yield* Clock.currentTimeMillis

      const [longest] = Object.values(kinds)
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
