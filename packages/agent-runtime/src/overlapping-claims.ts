import type { WorkUnit, WorkUnitClaimResult } from '@kitman/core'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Queue from 'effect/Queue'

/** How long a claim may go unanswered before it is asked again beside the unanswered one. */
export const ClaimAskedAgainAfter = Duration.seconds(20)

/** How long each request for a claim is waited for. */
const RequestGivenUpAfter = Duration.minutes(5)

type ClaimAnswer = { readonly claimed: WorkUnitClaimResult }

export type OverlappingClaims<A extends ClaimAnswer, E> = {
  /**
   * Sends `request`, and again each ClaimAskedAgainAfter until one is answered; the first answer is taken. Every
   * request must carry the same idempotency key, so one takes back a lease granted to a reply that was lost.
   */
  readonly ask: (request: Effect.Effect<A, E>) => Effect.Effect<A, E>
  /** The slot is done with what it claimed. */
  readonly end: Effect.Effect<void>
}

/**
 * One claim of a slot, whose requests may overlap: a request left unanswered holds nothing back, and a slow one is
 * still waited for. A later answer that leases other work gives that lease back. Requests end with the calling fiber.
 */
export const overlappingClaims = <A extends ClaimAnswer, E>(lease: {
  /** Gives back work granted to an answer the slot did not take. */
  readonly giveBack: (work: WorkUnit) => Effect.Effect<void>
  /** The taken work was answered once more after the slot was done with it. */
  readonly answeredAfterEnd: (work: WorkUnit) => Effect.Effect<void>
}): Effect.Effect<OverlappingClaims<A, E>> =>
  Effect.map(Queue.unbounded<Exit.Exit<A, E>>(), answers => {
    let state: 'asking' | 'taken' | 'ended' = 'asking'
    let taken: WorkUnit | undefined

    const late = (answer: Exit.Exit<A, E>) => {
      const work = Exit.isSuccess(answer) ? answer.value.claimed.workUnit : undefined

      if (work === undefined) return Effect.void

      if (work.lease.leaseId !== taken?.lease.leaseId) return lease.giveBack(work)

      return state === 'ended' ? lease.answeredAfterEnd(work) : Effect.void
    }

    const lateOnes = Effect.flatMap(Queue.clear(answers), left => Effect.forEach(left, late, { discard: true }))

    const send = (request: Effect.Effect<A, E>) =>
      Effect.exit(request).pipe(
        Effect.timeoutOption(RequestGivenUpAfter),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: answer => (state === 'asking' ? Effect.asVoid(Queue.offer(answers, answer)) : late(answer))
          })
        ),
        Effect.forkChild({ startImmediately: true })
      )

    return {
      ask: (request: Effect.Effect<A, E>) =>
        Effect.gen(function* () {
          while (true) {
            yield* send(request)
            const answer = yield* Queue.take(answers).pipe(Effect.timeoutOption(ClaimAskedAgainAfter))

            if (Option.isNone(answer)) continue

            if (Exit.isSuccess(answer.value)) {
              state = 'taken'
              taken = answer.value.value.claimed.workUnit
              yield* Effect.forkChild(lateOnes)
            }

            return yield* answer.value
          }
        }),
      end: Effect.suspend(() => {
        state = 'ended'

        return Effect.asVoid(Effect.forkChild(lateOnes))
      })
    }
  })
