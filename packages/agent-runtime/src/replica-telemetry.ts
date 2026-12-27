import { MaxReportedStepChecks, type RunnerReplicaTelemetry } from '@kitman/core/runner'
import type { WorkUnit } from '@kitman/core'
import { runningKindOf } from './runner-environment'

/** What a replica runs: its work, deploys beside its slots included, and the checks its agents run in their Steps. */
export const replicaTelemetry = (
  active: Iterable<WorkUnit>,
  stepsHoldingPermits: readonly string[]
): RunnerReplicaTelemetry => ({
  activeWorkUnits: Array.from(active).filter(work => runningKindOf(work) !== 'resolve').length,
  ...(stepsHoldingPermits.length === 0
    ? undefined
    : { stepChecks: stepsHoldingPermits.slice(0, MaxReportedStepChecks) })
})
