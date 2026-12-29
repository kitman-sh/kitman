import type { AuditEvent, AuditEventList } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { auditCreatedAfter, auditSearchRequest, mergeAuditSearchPages } from './use-audit-search'

function event(id: string): AuditEvent {
  return {
    id,
    workspaceId: 'workspace-1',
    actorType: 'human',
    actorId: 'user-1',
    delegatedByUserId: null,
    action: 'task_updated',
    entityType: 'task',
    entityId: 'task-1',
    metadata: {},
    createdAt: '2026-07-23T10:00:00.000Z'
  }
}

describe('audit search continuation', () => {
  test('retains prior events while exposing only the latest continuation state', () => {
    const pages: AuditEventList[] = [
      {
        items: [event('audit-3'), event('audit-2')],
        pageInfo: { limit: 2, hasNextPage: true, nextCursor: 'cursor-1' }
      },
      {
        items: [event('audit-2'), event('audit-1')],
        pageInfo: { limit: 2, hasNextPage: false }
      }
    ]

    expect(mergeAuditSearchPages(pages)).toEqual({
      items: [event('audit-3'), event('audit-2'), event('audit-1')],
      pageInfo: { limit: 2, hasNextPage: false }
    })
  })

  test('anchors relative date filters to a stable search start time', () => {
    const now = Date.parse('2026-07-23T12:00:00.000Z')

    expect(auditCreatedAfter('24h', now)).toBe('2026-07-22T12:00:00.000Z')
    expect(auditCreatedAfter('7d', now)).toBe('2026-07-16T12:00:00.000Z')
    expect(auditCreatedAfter('30d', now)).toBe('2026-06-23T12:00:00.000Z')
    expect(auditCreatedAfter('all', now)).toBeUndefined()
  })

  test('asks for only what the person did when that is all they may list', () => {
    expect(auditSearchRequest({ mine: true })).toEqual({ mine: 'true', limit: 100 })
    expect(auditSearchRequest({ mine: false })).toEqual({ limit: 100 })
  })

  test('forwards exact server filters without narrowing humanized text matches', () => {
    expect(
      auditSearchRequest(
        {
          entityType: 'proposal',
          entityId: 'proposal-1',
          action: 'proposal_applied',
          actorType: 'delegated_agent',
          actorId: 'agent-1',
          search: 'release',
          target: 'proposal',
          team: 'team-1',
          task: 'task-1',
          loop: 'loop-1',
          proposal: 'proposal-1',
          risk: 'high'
        },
        '2026-07-16T12:00:00.000Z',
        'cursor-1'
      )
    ).toEqual({
      entityType: 'proposal',
      entityId: 'proposal-1',
      action: 'proposal_applied',
      actorType: 'delegated_agent',
      actorId: 'agent-1',
      team: 'team-1',
      task: 'task-1',
      loop: 'loop-1',
      proposal: 'proposal-1',
      risk: 'high',
      createdAfter: '2026-07-16T12:00:00.000Z',
      cursor: 'cursor-1',
      limit: 100
    })
  })
})
