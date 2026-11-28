import { guard } from './schema'
import type { JsonValue } from './runtime-type'
import { describe, expect, test } from 'vitest'
import { Event } from './trigger-dispatch'

const validate = guard(Event)

const digest = 'a'.repeat(64)

type EventOverrides = { readonly [field: string]: JsonValue }

function occurrence(overrides: EventOverrides = {}) {
  return {
    contractVersion: 'run.v1',
    id: 'occurrence-1',
    workspaceId: 'workspace-1',
    sourceKind: 'manual',
    eventType: 'manual.requested',
    source: {
      kind: 'manual',
      actor: { actorType: 'human', actorId: 'user-1' },
      requestId: 'request-1',
      requestIdempotencyKey: 'request-key'
    },
    auth: { mode: 'actor', actor: { actorType: 'human', actorId: 'user-1' } },
    subject: { kind: 'loop', id: 'loop-1' },
    correlation: {},
    occurredAt: '2026-07-12T00:00:00.000Z',
    receivedAt: '2026-07-12T00:00:00.000Z',
    ordering: { key: 'request-key', guarantee: 'arrival', gapPolicy: 'process_arrival' },
    payload: {
      schema: { kind: 'typebox_ref', name: 'TriggerInput', version: '1', sha256: digest },
      data: { value: 'safe' },
      digest
    },
    deduplication: { scope: 'workspace-1:user-1', keyDigest: digest, basis: 'actor_idempotency' },
    createdAt: '2026-07-12T00:00:00.000Z',
    ...overrides
  }
}

describe('Event contract', () => {
  test('accepts the normalized manual shape, with or without a subject', () => {
    expect(validate(occurrence())).toBe(true)
    const { subject: _subject, ...subjectFree } = occurrence()
    expect(validate(subjectFree)).toBe(true)
  })
})
