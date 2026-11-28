import { guard } from './schema'
import { describe, expect, test } from 'vitest'
import { AuditEventList, AuditEventListQuery } from './audit'

describe('AuditEvent list contract', () => {
  test('accepts bounded keyset continuation and server-side search filters', () => {
    expect(
      guard(AuditEventListQuery)({
        cursor: 'opaque-next-page',
        limit: 100,
        search: 'release decision',
        target: 'proposal',
        team: 'team-1',
        task: 'task-1',
        loop: 'loop-1',
        proposal: 'proposal-1',
        risk: 'high',
        createdAfter: '2026-06-25T12:00:00.000Z'
      })
    ).toBe(true)
    expect(guard(AuditEventListQuery)({ limit: 101 })).toBe(false)
  })

  test('requires page information and bounds its echoed limit', () => {
    expect(
      guard(AuditEventList)({
        items: [],
        pageInfo: { limit: 100, hasNextPage: true, nextCursor: 'opaque-next-page' }
      })
    ).toBe(true)
    expect(guard(AuditEventList)({ items: [] })).toBe(false)
    expect(
      guard(AuditEventList)({
        items: [],
        pageInfo: { limit: 101, hasNextPage: false }
      })
    ).toBe(false)
  })
})
