import * as Schema from 'effect/Schema'

/** Default Experiment verdict error rate stored explicitly when create omits `errorRate`. */
export const DefaultExperimentErrorRate = 0.05

/** Trade-off explanation shown wherever `errorRate` / `agreementErrorRate` / `--error-rate` is chosen. */
export const ExperimentErrorRateHelp =
  'Verdict error rate strictly between 0 and 1 (default 0.05). A lower rate needs more clusters before any verdict, and a higher rate makes it more likely that a verdict, and the Proposal it opens, is noise.'

/** Returns true when `value` is a finite number strictly between 0 and 1. */
export const isValidExperimentErrorRate = (value: number): boolean => Number.isFinite(value) && value > 0 && value < 1

/** Experiment verdict error rate strictly between 0 and 1. */
export const ExperimentErrorRate = Schema.Finite.check(
  Schema.makeFilter(value => value > 0 && value < 1, {
    expected: 'a number strictly between 0 and 1'
  })
).annotate({
  description: ExperimentErrorRateHelp
})

export type ExperimentErrorRate = (typeof ExperimentErrorRate)['Type']
