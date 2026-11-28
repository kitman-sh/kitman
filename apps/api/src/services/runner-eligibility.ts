/**
 * API/application boundary for runner admission.
 *
 * Database-backed callers resolve ownership-derived access, identity authority,
 * and readiness before calling this pure predicate. Keeping the export at the
 * application seam prevents routes and transports from growing their own
 * scope rules while leaving the predicate independently testable in core.
 */
export { evaluateRunnerEligibility, RunnerEligibilityReasonCodes } from '@kitman/core'

export type {
  RunnerEligibilityInput,
  RunnerEligibilityReasonCode,
  RunnerEligibilityResult,
  RunnerSchedulingAuthority
} from '@kitman/core'
