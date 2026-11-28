import { guard } from './schema'
import { describe, expect, test } from 'vitest'
import {
  RunCommandCenterSnapshot,
  RunMessage,
  assertBoundedRunData,
  assertHumanOnlyWaitApproval,
  isHumanApprovalActor,
  type Wait
} from './run'

const actor = { actorType: 'human' as const, actorId: 'human-1' }

describe('operational run contracts', () => {
  test('validates bounded RunMessages', () => {
    const message = {
      contractVersion: 'run.v1' as const,
      id: 'message-1',
      workspaceId: 'workspace-1',
      rootRunId: 'run-1',
      sender: { kind: 'step_attempt' as const, id: 'run-1' },
      recipient: { kind: 'run_mailbox', id: 'run-1' },
      type: 'finding' as const,
      streamKey: 'run-1',
      sequence: 1,
      payload: {
        type: 'finding' as const,
        severity: 'info' as const,
        category: 'verification',
        summary: 'Safe result',
        evidenceRefs: []
      },
      delivery: 'created' as const,
      idempotencyKey: 'message-key',
      createdAt: '2026-07-11T00:00:00.000Z'
    }

    expect(guard(RunMessage)(message)).toBe(true)
  })

  test('binds a complete Run command-center snapshot to one run and opaque lower bound', () => {
    const snapshot = {
      source: 'http_snapshot',
      collection: 'run_command_center',
      scope: {
        kind: 'run',
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        runId: 'run-1'
      },
      capturedAt: '2026-07-18T10:00:00.000Z',
      consistency: 'lower_bound',
      lowerBound: 'opaque-cursor',
      isComplete: true
    }

    const validator = guard(RunCommandCenterSnapshot)

    expect(validator(snapshot)).toBe(true)
    expect(validator({ ...snapshot, scope: { ...snapshot.scope, runId: '' } })).toBe(false)
    expect(validator({ ...snapshot, extra: true })).toBe(false)
  })

  test('keeps run content and links, and rejects credentials', () => {
    expect(() =>
      assertBoundedRunData({
        provenance: { source: 'workspace', sourceRef: 'definition-1' },
        usage: { inputTokens: 10 }
      })
    ).not.toThrow()
    expect(() => assertBoundedRunData({ rawSource: 'See https://example.com/a' })).not.toThrow()
    expect(() => assertBoundedRunData({ apiKey: 'abc' })).toThrow('SAFE_DATA_REJECTED')
    expect(() => assertBoundedRunData({ note: 'token=abc123' })).toThrow('SAFE_DATA_REJECTED')
  })

  test('allows safe domain keys that merely contain the letters diff', () => {
    expect(() => assertBoundedRunData({ approvalPolicy: { requireDifferentApprover: true } })).not.toThrow()
  })

  test('only a human actor can approve a human-only Wait', () => {
    const wait = { kind: 'human_approval' as const } satisfies Pick<Wait, 'kind'>
    expect(isHumanApprovalActor(actor)).toBe(true)
    expect(() => assertHumanOnlyWaitApproval(wait, { actorType: 'agent', actorId: 'agent-1' })).toThrow(
      'HUMAN_APPROVAL_REQUIRED'
    )
    expect(() => assertHumanOnlyWaitApproval(wait, actor)).not.toThrow()
  })
})
