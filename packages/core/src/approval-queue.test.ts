import { guard, jsonSchema } from './schema'
import { describe, expect, test } from 'vitest'
import { ApprovalQueuePage, ApprovalQueueSourceTypes, parseApprovalQueuePage } from './approval-queue'

const item = {
  id: 'execution-1',
  type: 'mcp' as const,
  status: 'waiting_for_interaction' as const,
  riskLevel: 'high' as const,
  title: 'Rename Workspace',
  summary: 'Workspace rename requires review.',
  target: 'Workspace workspace-1',
  scope: { kind: 'workspace' as const, workspaceId: 'workspace-1', label: 'Workspace workspace-1' },
  proposer: 'mcp:delegated-agent',
  reviewer: 'Workspace owner or admin',
  createdAt: '2026-07-23T12:00:00.000Z',
  updatedAt: '2026-07-23T12:00:00.000Z',
  expiresAt: '2026-07-23T12:30:00.000Z',
  safeDiffSummary: 'Workspace rename requested through MCP.',
  checkSummary: 'Authority-sensitive operation.',
  rollbackNotes: 'Reject to leave the Workspace unchanged.',
  evidenceLinks: [{ label: 'Open workspace settings', path: '/settings' }],
  capabilities: {
    approve: { available: true, reason: 'Workspace owner or admin may approve.' },
    reject: { available: true, reason: 'Workspace owner or admin may reject.' },
    apply: { available: false, reason: 'MCP operations cannot be applied from this queue.' }
  }
}

const completePage = {
  items: [item],
  pageInfo: { hasNextPage: true as const, endCursor: 'opaque-cursor' },
  freshness: { state: 'current' as const, asOf: '2026-07-23T12:00:00.000Z' },
  completeness: ApprovalQueueSourceTypes.map(source => ({ source, state: 'complete' as const })),
  actionableCount: { value: 1, confidence: 'exact' as const }
}

describe('Approval Queue contract', () => {
  test('admits redacted server-authoritative items and discriminated pagination', () => {
    const validator = guard(ApprovalQueuePage)
    expect(validator(completePage)).toBe(true)
    expect(parseApprovalQueuePage(completePage)).toEqual(completePage)
    expect(validator({ ...completePage, pageInfo: { hasNextPage: true } })).toBe(false)
    expect(validator({ ...completePage, pageInfo: { hasNextPage: false, endCursor: 'forbidden' } })).toBe(false)
  })

  test('rejects raw MCP arguments and approval policy material', () => {
    const validator = guard(ApprovalQueuePage)
    const publicSchema = JSON.stringify(jsonSchema(ApprovalQueuePage))
    expect(publicSchema).not.toContain('args')
    expect(publicSchema).not.toContain('approvalPolicy')
    expect(validator({ ...completePage, items: [{ ...item, args: { token: 'secret' } }] })).toBe(false)
    expect(validator({ ...completePage, items: [{ ...item, approvalPolicy: { apiKey: 'secret' } }] })).toBe(false)
  })

  test('rejects duplicate completeness and cross-field source/scope inconsistencies', () => {
    expect(() =>
      parseApprovalQueuePage({
        ...completePage,
        completeness: completePage.completeness.map(source => ({ ...source, source: 'proposal' }))
      })
    ).toThrow('inconsistent bounded page')
    expect(() =>
      parseApprovalQueuePage({
        ...completePage,
        items: [{ ...item, scope: { kind: 'team', workspaceId: 'workspace-1', label: 'Team' } }]
      })
    ).toThrow('inconsistent bounded page')
    expect(() => parseApprovalQueuePage({ ...completePage, items: [{ ...item, status: 'approved' }] })).toThrow(
      'inconsistent bounded page'
    )
  })
})
