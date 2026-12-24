import { PhaseEnded, phaseEnded, PhaseEntered, phaseEntered, type PhaseRounds } from '@kitman/core/run-phases'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { Activity } from 'effect/workflow'
import { LoopRun, namedActivity, noteInBranches, StepScope } from './steps'
import { isUnfinished, ParkSinks, type ParkSink } from './unfinished'

export type { PhaseRounds }

const InPhase = Context.Reference<boolean>('@kitman-sh/sdk/loop/InPhase', { defaultValue: () => false })

const isPhase = (visited: string) => visited.startsWith(phaseEntered(''))

/**
 * Shows the span of a Loop that `effect` is as one Step, titled `title`, wherever Kitman shows a Run's Steps. A phase
 * entered again, as a Review round is, stays one Step with one more attempt; `rounds` says which Review round this is.
 * One inside another phase is part of it, and one inside a defined Step counts only in a Loop whose own `run` entered a
 * phase before it, so a Loop with no phases may share the Step.
 */
export const phase = <A, E, R>(title: string, effect: Effect.Effect<A, E, R>, rounds?: PhaseRounds) =>
  Effect.gen(function* () {
    const run = yield* LoopRun
    const isLoops = (yield* StepScope) === '' || [...run.visitCounts.keys()].some(isPhase)

    if (!isLoops || (yield* InPhase)) return yield* effect
    const counted = phaseEntered(title)
    const count = (run.visitCounts.get(counted) ?? 0) + 1
    const visit = count === 1 ? title : `${title}#${count}`

    run.visitCounts.set(counted, count)
    yield* noteInBranches(branch => {
      branch.names.push(phaseEntered(visit))
      branch.visits.push(counted)
    })
    yield* namedActivity(
      Activity.make({
        name: phaseEntered(visit),
        success: PhaseEntered,
        execute: Effect.succeed({ title, ...(rounds === undefined ? undefined : { rounds }) })
      })
    )

    const sink: ParkSink = { parked: false }

    const exit = yield* Effect.exit(
      effect.pipe(Effect.provideService(InPhase, true), Effect.provideService(ParkSinks, [...(yield* ParkSinks), sink]))
    )

    if (!isUnfinished(exit, sink.parked))
      yield* namedActivity(
        Activity.make({
          name: phaseEnded(visit),
          success: PhaseEnded,
          execute: Effect.succeed({ ok: Exit.isSuccess(exit) })
        })
      )

    return yield* exit
  })
