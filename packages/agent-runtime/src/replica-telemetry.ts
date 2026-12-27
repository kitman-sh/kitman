import { MaxReportedStepChecks, type RunnerReplicaTelemetry } from '@kitman/core/runner'
import type { WorkUnit } from '@kitman/core'
import { runningKindOf } from './runner-environment'
import { isDeployBesideSlots } from './runner-replica'

/** What holds a replica's slots: the work it claimed for them, and the checks its agents run in their Steps. */
export const replicaTelemetry = (
  active: Iterable<WorkUnit>,
  stepsHoldingPermits: readonly string[]
): RunnerReplicaTelemetry => ({
  activeWorkUnits: Array.from(active).filter(work => runningKindOf(work) !== 'resolve' && !isDeployBesideSlots(work))
    .length,
  ...(stepsHoldingPermits.length === 0
    ? undefined
    : { stepChecks: stepsHoldingPermits.slice(0, MaxReportedStepChecks) })
})
