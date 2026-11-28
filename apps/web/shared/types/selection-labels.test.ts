import { describe, expect, test } from 'vitest'
import { selectedWorkspaceName } from './selection-labels'

describe('selection labels', () => {
  test('shows workspace names before ids', () => {
    expect(selectedWorkspaceName('workspace-1', [{ id: 'workspace-1', name: 'Review Workspace' }])).toBe(
      'Review Workspace'
    )
  })

  test('uses generic pending labels when names are not loaded yet', () => {
    expect(selectedWorkspaceName('019f1e54-3470-745d-b47e-c2a0f26c04a9', [])).toBe('Workspace unavailable')
  })

  test('treats loading and degraded directory reads as unknown rather than hard unavailable names', () => {
    expect(selectedWorkspaceName('workspace-1', [], 'loading')).toBe('Workspace pending')
    expect(selectedWorkspaceName('workspace-1', [{ id: 'other', name: 'Other' }], 'failed')).toBe(
      'Workspace scope unavailable'
    )
    expect(selectedWorkspaceName('workspace-1', [{ id: 'other', name: 'Other' }], 'forbidden')).toBe(
      'Workspace scope unavailable'
    )
  })
})
