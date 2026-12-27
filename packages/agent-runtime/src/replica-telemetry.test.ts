import type { VerificationWorkUnit, WorkUnit } from '@kitman/core'
import { MaxReportedStepChecks } from '@kitman/core/runner'
import { describe, expect, it } from '@effect/vitest'
import { replicaTelemetry } from './replica-telemetry'

// SAFETY: partial WorkUnit fixtures; the telemetry reads only what they carry.
const unit = (
  kind: WorkUnit['kind'],
  capacitySlot: string,
  fields: { readonly resolve?: VerificationWorkUnit['resolve'] } = {}
) => ({ id: capacitySlot, kind, lease: { capacitySlot }, ...fields }) as WorkUnit

describe('replicaTelemetry', () => {
  it('counts the work it runs, deploys beside its slots included, but no resolving of revisions', () => {
    expect(
      replicaTelemetry(
        [
          unit('orchestration', 'io-1'),
          unit('agent_step', 'io-2'),
          unit('verification', 'compute-1'),
          unit('verification', 'resolve-1', { resolve: { revisions: ['main'] } }),
          unit('verification', 'deploy-1'),
          unit('verification', 'unnamed-deploy-1')
        ],
        []
      )
    ).toEqual({ activeWorkUnits: 5 })
  })

  it('names the Step of each compute slot the checks of agents hold', () => {
    expect(replicaTelemetry([], ['step-a', 'step-a', 'step-b'])).toEqual({
      activeWorkUnits: 0,
      stepChecks: ['step-a', 'step-a', 'step-b']
    })
  })

  it('names no more than Kitman takes', () => {
    const held = Array.from({ length: MaxReportedStepChecks + 1 }, () => 'step-a')

    expect(replicaTelemetry([], held).stepChecks).toHaveLength(MaxReportedStepChecks)
  })
})
