import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import type { LoopDefinition } from './define'
import { testLoop, type LoopCheck } from './test-loop'

export class CheckFailed extends Schema.TaggedError<CheckFailed>()('CheckFailed', {
  loop: Schema.String,
  check: Schema.String,
  reason: Schema.String
}) {
  get detail() {
    return `Check "${this.check}": ${this.reason}`
  }

  override get message() {
    return `Loop "${this.loop}": ${this.detail}`
  }
}

export class StepNamedTwice extends Schema.TaggedError<StepNamedTwice>()('StepNamedTwice', {
  loop: Schema.String,
  check: Schema.String,
  step: Schema.String
}) {
  get detail() {
    return `Check "${this.check}": Step "${this.step}" is named twice`
  }

  override get message() {
    return `Loop "${this.loop}": ${this.detail}`
  }
}

export class ReplayDiverged extends Schema.TaggedError<ReplayDiverged>()('ReplayDiverged', {
  loop: Schema.String,
  check: Schema.String,
  first: Schema.Array(Schema.String),
  replay: Schema.Array(Schema.String),
  rerun: Schema.Array(Schema.String)
}) {
  get detail() {
    const steps = (names: readonly string[]) => names.join(', ') || 'no Steps'

    return `Check "${this.check}": its replay from the journal diverged; it took ${steps(this.first)} and then ${steps(this.replay)}${this.rerun.length > 0 ? `, running ${this.rerun.join(', ')} again` : ''}. Keep effects and randomness inside Activities.`
  }

  override get message() {
    return `Loop "${this.loop}": ${this.detail}`
  }
}

export const LoopCheckError = Schema.Union([CheckFailed, StepNamedTwice, ReplayDiverged])

export type LoopCheckError = typeof LoopCheckError.Type

/** Runs a check twice, the second time from the first run's journal; the replay must take the same Steps and rerun no Activity. */
export const checkLoop = (
  loop: LoopDefinition<unknown, unknown, unknown>,
  check: LoopCheck
): Effect.Effect<void, LoopCheckError> =>
  Effect.gen(function* () {
    const first = yield* testLoop(loop, check.script)

    if (Exit.isFailure(first.result)) {
      const error = Cause.squash(first.result.cause)

      if (Predicate.isTagged(error, 'DuplicateStep') && Predicate.hasProperty(error, 'step'))
        return yield* new StepNamedTwice({ loop: loop.id, check: check.name, step: String(error.step) })

      return yield* new CheckFailed({
        loop: loop.id,
        check: check.name,
        reason: error instanceof Error ? error.message : String(error)
      })
    }

    const replay = yield* testLoop(loop, { ...check.script, journal: first.journal })
    const names = (steps: readonly { readonly name: string }[]) => steps.map(step => step.name)

    if (replay.activities.length > 0 || names(replay.steps).join() !== names(first.steps).join())
      return yield* new ReplayDiverged({
        loop: loop.id,
        check: check.name,
        first: names(first.steps),
        replay: names(replay.steps),
        rerun: replay.activities
      })
  })
