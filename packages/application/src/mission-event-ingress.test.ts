import { canonicalSha256, type TriggerIngress } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { validateTriggerIngress } from './event.service'

const actor = { actorType: 'human' as const, actorId: 'user-1' }

const manual = (eventType: string, scope: string, id = `manual-${eventType}-${scope}`): TriggerIngress => {
  const data = { missionId: 'mission-1', by: 'auto' }
  const now = '2026-12-08T00:00:00.000Z'

  return {
    event: {
      contractVersion: 'run.v1',
      id,
      workspaceId: 'workspace-1',
      sourceKind: 'manual',
      eventType,
      source: { kind: 'manual', actor, requestId: 'request-1', requestIdempotencyKey: 'key-1' },
      auth: { mode: 'actor', actor },
      correlation: {},
      occurredAt: now,
      receivedAt: now,
      ordering: { key: 'order-1', guarantee: 'arrival', gapPolicy: 'process_arrival' },
      payload: {
        schema: { kind: 'typebox_ref', name: eventType, version: '1', sha256: 'b'.repeat(64) },
        data,
        digest: canonicalSha256(data)
      },
      deduplication: { scope, keyDigest: canonicalSha256('1'), basis: 'actor_idempotency' },
      createdAt: now
    }
  }
}

const ingest = (ingress: TriggerIngress) => () =>
  validateTriggerIngress({ ingress, authorization: { workspaceId: 'workspace-1', actor, canWrite: true } })

describe('mission.completed at Event ingress', () => {
  test('is refused from anyone but a Mission completing, by its name, its deduplication scope or its ID', () => {
    expect(ingest(manual('mission.completed', 'manual'))).toThrow('Only Kitman records mission.completed')
    expect(ingest(manual('mission.signalled', 'mission_completed:mission-1'))).toThrow(
      'Only Kitman records mission.completed'
    )
    expect(ingest(manual('mission.signalled', 'manual', 'mission-completed:mission-1:2'))).toThrow(
      'Only Kitman records mission.completed'
    )
    expect(ingest(manual('mission.signalled', 'manual'))).not.toThrow()
  })
})

describe('run.failed and run.question_asked at Event ingress', () => {
  test('are refused from anyone but a Run, by their name, their deduplication scope or their ID', () => {
    expect(ingest(manual('run.failed', 'manual'))).toThrow('Only Kitman records run.failed')
    expect(ingest(manual('run.signalled', 'run.failed:run-1'))).toThrow('Only Kitman records run.failed')
    expect(ingest(manual('run.signalled', 'manual', 'run.question_asked:run-1:q-1'))).toThrow(
      'Only Kitman records run.question_asked'
    )
    expect(ingest(manual('run.signalled', 'manual'))).not.toThrow()
  })
})
