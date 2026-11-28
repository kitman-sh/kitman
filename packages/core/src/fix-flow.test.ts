import { guard } from './schema'
import { describe, expect, test } from 'vitest'
import { FixFlowFailure, FixFlowRecoveryActions, FixFlowRecoveryPlan } from './fix-flow'

describe('Fix Flow recovery contract', () => {
  test('keeps the contract bounded and rejects unsafe diagnostic payloads', () => {
    expect(FixFlowRecoveryActions.length).toBeGreaterThan(0)
    const failureValidator = guard(FixFlowFailure)
    const planValidator = guard(FixFlowRecoveryPlan)
    expect(
      failureValidator({
        outcome: 'terminal_failure',
        category: 'unknown',
        summary: 'safe',
        evidenceRefs: []
      })
    ).toBe(true)
    expect(
      failureValidator({
        outcome: 'terminal_failure',
        category: 'unknown',
        summary: 'safe',
        diagnostics: { rawLog: 'secret=do-not-store' },
        evidenceRefs: []
      })
    ).toBe(false)
    expect(
      failureValidator({
        outcome: 'terminal_failure',
        category: 'unknown',
        summary: 'safe',
        metadata: { evidence: 'https://example.invalid/private' },
        evidenceRefs: []
      })
    ).toBe(false)
    expect(
      planValidator({
        contractVersion: 'fix-flow.v1',
        productName: 'Fix Flow',
        target: { kind: 'loop_step', id: 'work-unit-1' },
        canonicalIds: { workUnitId: 'work-unit-1' },
        failure: { outcome: 'terminal_failure', category: 'unknown', summary: 'safe', evidenceRefs: [] },
        recommendedAction: {
          kind: 'retry',
          label: 'Retry',
          reason: 'Retry the failed unit.',
          requiresApproval: false
        },
        evidenceRefs: []
      })
    ).toBe(true)
  })
})
