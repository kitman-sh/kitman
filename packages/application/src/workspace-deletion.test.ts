import { describe, expect, it } from 'vitest'
import { workspaceDataRules, workspaceErasureOrder, workspaceFencedColumns } from './workspace-deletion'

describe('workspaceDataRules', () => {
  it('states a rule for every table, and erases each erased row through its Workspace or a cascading parent', () => {
    expect(workspaceDataRules.unruled).toEqual([])
    expect(workspaceDataRules.unreachable).toEqual([])
  })

  it('leaves no retained or shared row pointing at an erased one', () => {
    expect(workspaceDataRules.blockingReferences).toEqual([])
  })

  it('keeps the audit trail, the lifecycle record and the queued object deletions', () => {
    expect(Object.keys(workspaceDataRules.retained).sort()).toEqual([
      'audit_events',
      'lifecycle_cases',
      'lifecycle_erasures',
      'lifecycle_events',
      'lifecycle_export_manifests',
      'lifecycle_holds',
      'lifecycle_outbox',
      'lifecycle_residue',
      'lifecycle_revocations',
      'lifecycle_tombstones',
      'lifecycle_transitions',
      'storage_disposals'
    ])
  })

  it('fences every erased table that has no foreign key to its Workspace', () => {
    const fenced = workspaceFencedColumns.map(fence => fence.table)

    expect(fenced).toEqual(
      expect.arrayContaining(['runs', 'runners', 'live_events', 'workspace_storage', 'notifications'])
    )
    expect(fenced).not.toContain('organizations')
    expect(fenced).not.toContain('members')
    expect(fenced.filter(table => table in workspaceDataRules.retained)).toEqual([])
  })

  it('erases children before the rows they reference, and the Workspace last', () => {
    const order = workspaceErasureOrder.map(step => step.table)
    const before = (child: string, parent: string) => expect(order.indexOf(child)).toBeLessThan(order.indexOf(parent))

    before('runs', 'tasks')
    before('step_attempts', 'work_sessions')
    before('delivery_attempts', 'change_requests')
    before('teams', 'organizations')
    expect(order.at(-1)).toBe('organizations')
    expect(order).not.toContain('audit_events')
  })
})
