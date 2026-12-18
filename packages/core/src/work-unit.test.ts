import { guard } from './schema'
import { describe, expect, test } from 'vitest'
import { claimedKinds, WorkUnit, WorkUnitClaimResult, WorkUnitCompletion, WorkUnitHeartbeatInput } from './work-unit'

const workUnit = {
  kind: 'verification',
  id: 'verification-1',
  teamId: 'team-1',
  runId: 'run-1',
  stepKey: 'verify',
  lease: {
    leaseOwnerId: 'runner-1',
    runnerReplicaId: 'replica-1',
    leaseId: 'lease-1',
    attempt: 1,
    fencingToken: '1',
    capacitySlot: 'slot-1',
    leaseExpiresAt: '2026-08-30T00:01:00.000Z',
    lastHeartbeatAt: '2026-08-30T00:00:00.000Z'
  },
  repoBinding: {
    id: 'repo-1',
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: 'kitman',
    name: 'platform',
    defaultTargetBranch: 'master'
  },
  revision: 'a'.repeat(40),
  checks: [{ name: 'test', command: 'bun run test' }]
}

describe('WorkUnit', () => {
  test('requires frozen repository metadata and a complete lease', () => {
    const validator = guard(WorkUnitClaimResult)
    expect(validator({ workUnit })).toBe(true)
    expect(guard(WorkUnit)({ ...workUnit, lease: { ...workUnit.lease, leaseId: undefined } })).toBe(false)
    expect(guard(WorkUnit)({ ...workUnit, repoBinding: undefined })).toBe(false)
    expect(validator({ attempt: workUnit })).toBe(false)
  })

  test('uses the canonical lease tuple for heartbeats and completion', () => {
    const { leaseExpiresAt: _expiresAt, lastHeartbeatAt: _lastHeartbeatAt, ...lease } = workUnit.lease
    expect(guard(WorkUnitHeartbeatInput)({ workUnitId: workUnit.id, lease })).toBe(true)
    expect(
      guard(WorkUnitCompletion)({
        workUnitId: workUnit.id,
        lease,
        idempotencyKey: 'complete-1',
        outcome: {
          status: 'completed',
          result: {
            stepKey: 'implement',
            outputSchemaRef: { kind: 'typebox_ref', name: 'WorkUnitOutput' },
            summary: 'Completed',
            data: { result: 'ok' },
            refs: []
          }
        }
      })
    ).toBe(true)
  })

  test('takes a Harness that stopped in its error state as a restart for its Step, never as a Runner hold', () => {
    const { leaseExpiresAt: _expiresAt, lastHeartbeatAt: _lastHeartbeatAt, ...lease } = workUnit.lease

    const failed = (outcome: { readonly restart?: object; readonly harnessHold?: object }) =>
      guard(WorkUnitCompletion)({
        workUnitId: workUnit.id,
        lease,
        idempotencyKey: 'complete-1',
        outcome: { status: 'failed', failureSummary: 'The Harness stopped in its error state.', ...outcome }
      })

    expect(failed({ restart: { reason: 'harness_error' } })).toBe(true)
    expect(failed({ harnessHold: { reason: 'harness_error' } })).toBe(false)
    expect(failed({ harnessHold: { reason: 'harness_error', scope: 'step' } })).toBe(false)
  })
})

describe('the kinds a claim tries', () => {
  const order = ['agent_step', 'verification', 'orchestration', 'finished_judgement'] as const

  test('all of them, in the claim order', () => {
    expect(claimedKinds(order, {})).toEqual(order)
  })

  test('no Verification for a claim that takes none', () => {
    expect(claimedKinds(order, { takesVerifications: false })).toEqual([
      'agent_step',
      'orchestration',
      'finished_judgement'
    ])
  })

  test('no agent Step, nor a finished Run’s Judgement, for a claim that takes none', () => {
    expect(claimedKinds(order, { takesAgentSteps: false })).toEqual(['verification', 'orchestration'])
    expect(claimedKinds(order, { takesAgentSteps: false, takesVerifications: false })).toEqual(['orchestration'])
  })
})
