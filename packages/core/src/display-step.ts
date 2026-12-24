import * as Schema from 'effect/Schema'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** What a Step did so far, in the figures of its kind (ADR-0118). */
export const StepSubline = Schema.Union([
  /** `filesChanged` counts the files of the Run's change once its latest agent was done. */
  Schema.Struct({ kind: Schema.Literal('agent'), agent: Schema.String, filesChanged: Count }),
  Schema.Struct({ kind: Schema.Literal('checks'), passed: Count, total: Count }),
  Schema.Struct({ kind: Schema.Literal('review'), round: Count, maxRounds: Count }),
  Schema.Struct({ kind: Schema.Literal('children'), done: Count, total: Count }),
  Schema.Struct({ kind: Schema.Literal('none') })
])

export type StepSubline = typeof StepSubline.Type

/** `waiting` is the first Step not yet reached that the Run may still reach, and `upcoming` each one after it. */
export const DisplayStepStates = ['done', 'running', 'failed', 'waiting', 'upcoming'] as const

/** One Step of a Run as every surface shows it: a phase of its Loop, or a journaled Step by its declared name. */
export const DisplayStep = Schema.Struct({
  title: Schema.String,
  state: Schema.Literals(DisplayStepStates),
  /** When the Run first reached it, and when it last left it. */
  start: Schema.optionalKey(Schema.String),
  end: Schema.optionalKey(Schema.String),
  /** How many times the Run entered it, with each further attempt of a Step in it; 0 before the Run reaches it. */
  attempts: Count,
  subline: StepSubline
})

export type DisplayStep = typeof DisplayStep.Type

/** Where a Run's Steps come from: the phases its Loop declares, or its journal when it declares none. */
export const RunStepsSource = Schema.Literals(['phases', 'journal'])

export type RunStepsSource = typeof RunStepsSource.Type

/** One Step of a Loop as every surface shows it. */
export const LoopDisplayStep = Schema.Struct({ title: Schema.String })

export type LoopDisplayStep = typeof LoopDisplayStep.Type

/** Where a Loop's Steps come from: the phases it declares, or its outline's top-level Steps when it declares none. */
export const LoopStepsSource = Schema.Literals(['phases', 'outline'])

export type LoopStepsSource = typeof LoopStepsSource.Type
