import * as Schema from 'effect/Schema'

/** Why a Step failed on its Runner's host rather than in its work: a retry fails the same way until a person fixes it. */
export const RunnerHostCauses = ['disk_full', 'docker', 'sandbox', 'credentials'] as const

export type RunnerHostCause = (typeof RunnerHostCauses)[number]

/** What its Runner reported of its own host as it failed a Work Unit, never read from the work's output. */
export const RunnerHostCause = Schema.Literals(RunnerHostCauses)
