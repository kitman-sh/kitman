import * as Schema from 'effect/Schema'
import { Timestamp } from './common'
import { EnvironmentFailure } from './test-report'

/** A failed check an agent's Step can read: one its Run's verifies, or those of its lineage on its branch, ran. */
export const StepFailedCheck = Schema.Struct({
  evidenceId: Schema.String,
  step: Schema.String,
  name: Schema.String,
  command: Schema.String,
  /** It also fails on the baseline, so the change did not cause it. */
  preExisting: Schema.Boolean,
  /** Its result at the baseline tree, or its failed tests' when only they ran there; left out when neither is known. */
  baseline: Schema.optionalKey(Schema.Literals(['passed', 'failed'])),
  tree: Schema.String,
  revision: Schema.String,
  failedTests: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Its first run's failed tests that a run again on a fresh service showed were the environment's. */
  environmentFailure: Schema.optionalKey(EnvironmentFailure)
})

export type StepFailedCheck = typeof StepFailedCheck.Type

/** Newest verify first. */
export const StepFailedChecks = Schema.Struct({ checks: Schema.Array(StepFailedCheck) })

export type StepFailedChecks = typeof StepFailedChecks.Type

export const StepCheckOutput = Schema.Struct({
  check: StepFailedCheck,
  outputTail: Schema.String,
  /** Where the whole redacted output is; left out when the Run no longer keeps it. */
  log: Schema.optionalKey(Schema.Struct({ url: Schema.String, byteSize: Schema.Int, expiresAt: Timestamp })),
  /** Why the whole output is not there to read, when `log` is left out. */
  logMissing: Schema.optionalKey(Schema.String)
})

export type StepCheckOutput = typeof StepCheckOutput.Type
