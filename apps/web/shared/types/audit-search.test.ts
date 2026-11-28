import type { AuditEvent, Me } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import {
  auditActionFilterOptions,
  auditActorPresentation,
  auditSafeSummary,
  auditWindowState,
  auditTargetLink,
  canExportAudit,
  filterAuditEvents,
  presentAuditEvent
} from './audit-search'

function auditEvent(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    id: 'audit-1',
    workspaceId: 'workspace-1',
    actorType: 'human',
    actorId: 'user-1',
    delegatedByUserId: null,
    action: 'status_changed',
    entityType: 'task',
    entityId: 'task-1',
    metadata: { from: 'ready', to: 'doing', teamId: 'team-1', riskLevel: 'medium' },
    createdAt: '2026-06-25T12:00:00.000Z',
    ...overrides
  }
}

describe('audit search presentation', () => {
  test('does not claim an exact empty result while continuation remains', () => {
    expect(auditWindowState(0, true)).toBe('incomplete-empty')
    expect(auditWindowState(0, false)).toBe('exact-empty')
    expect(auditWindowState(1, true)).toBe('results')
  })

  test('encodes server-controlled audit target ids at the canonical route boundary', () => {
    expect(auditTargetLink(auditEvent({ entityType: 'task', entityId: 'task/part?view#anchor%raw' }))).toBe(
      '/work/tasks/task%2Fpart%3Fview%23anchor%25raw'
    )
    expect(auditTargetLink(auditEvent({ entityType: 'proposal', entityId: 'proposal/part?view#anchor%raw' }))).toBe(
      '/knowledge?tab=proposals'
    )
  })

  test('names an MCP tool decision as one, and keeps it findable in the Audit log', () => {
    expect(
      presentAuditEvent(
        auditEvent({
          action: 'mcp_approval_approved',
          entityType: 'mcp_approval',
          entityId: 'execution-1',
          metadata: {}
        })
      )
    ).toMatchObject({
      actionLabel: 'MCP Approval Approved',
      targetLabel: 'MCP tool call',
      targetLink: '/settings/audit?entityType=mcp_approval&entityId=execution-1'
    })
  })

  test('distinguishes human, delegated agent, and autonomous agent attribution', () => {
    expect(auditActorPresentation(auditEvent())).toMatchObject({
      label: 'Human user',
      detail: 'Human session action',
      tone: 'success'
    })
    expect(
      auditActorPresentation(
        auditEvent({
          actorType: 'delegated_agent',
          actorId: 'step-attempt-1',
          delegatedByUserId: 'user-2'
        })
      )
    ).toMatchObject({
      label: 'Delegated agent',
      detail: 'Delegated execution',
      tone: 'primary'
    })
    expect(
      auditActorPresentation(
        auditEvent({
          actorType: 'agent',
          actorId: 'agent-identity-1'
        })
      )
    ).toMatchObject({
      label: 'Agent authentication',
      detail: 'Autonomous agent action',
      tone: 'warning'
    })
  })

  test('builds safe summaries, filters by target scope, and gates export by role', () => {
    const event = auditEvent({
      action: 'proposal_applied',
      entityType: 'proposal',
      entityId: 'proposal-1',
      metadata: {
        summary: 'Applied release decision safely',
        teamId: 'team-1',
        taskId: 'task-1',
        riskLevel: 'high',
        rawDiff: 'do not show this raw diff'
      }
    })

    const admin = {
      actorType: 'human',
      actorId: 'user-1',
      userId: 'user-1',
      credentialType: 'human_session',
      workspaceRole: 'admin'
    } satisfies Me

    expect(auditSafeSummary(event)).toContain('Applied release decision safely')
    expect(auditSafeSummary(event)).not.toContain('raw diff')
    expect(presentAuditEvent(event, admin)).toMatchObject({
      targetLink: '/knowledge?tab=proposals',
      riskLabel: 'High risk',
      exportAllowed: true
    })
    expect(canExportAudit({ ...admin, workspaceRole: 'member' })).toMatchObject({ allowed: false })
    expect(filterAuditEvents([event], { proposal: 'proposal-1', risk: 'high', team: 'team-1' })).toHaveLength(1)
    expect(filterAuditEvents([event], { search: 'You' }, undefined, admin)).toHaveLength(1)
    expect(filterAuditEvents([event], { task: 'other-task' })).toHaveLength(0)
  })

  test('matches team filters against team entity audit targets', () => {
    const event = auditEvent({
      action: 'team_updated',
      entityType: 'team',
      entityId: 'team-1',
      metadata: {}
    })

    expect(filterAuditEvents([event], { team: 'team-1' })).toHaveLength(1)
    expect(filterAuditEvents([event], { team: 'team-2' })).toHaveLength(0)
    expect(presentAuditEvent(event, undefined, { teams: [{ id: 'team-1', name: 'Review Team' }] })).toMatchObject({
      targetLabel: 'Review Team',
      targetDetail: 'Team'
    })
    expect(
      filterAuditEvents([event], { search: 'Review Team' }, { teams: [{ id: 'team-1', name: 'Review Team' }] })
    ).toHaveLength(1)
  })

  test('humanizes task-created audit events with lookup labels instead of raw ids', () => {
    const event = auditEvent({
      id: '019f1e70-108e-737e-82b2-5c558b41e383',
      workspaceId: '019f1e54-3470-745d-b47e-c2a0f26c04a9',
      actorId: '019f1e53-9952-7259-b587-adf11f26a04f',
      action: 'task_created',
      entityType: 'task',
      entityId: '019f1e70-1071-70ae-926f-21dbe545bd49',
      metadata: {
        profileId: '019f1e6f-afa0-76b2-b10b-625df5c1d38f',
        taskViewId: '019f1e54-80be-7715-a678-37df2cbc580c',
        homePlacementId: '019f1e70-1074-743d-9e25-e8dcfab58c6b'
      }
    })

    const presented = presentAuditEvent(event, undefined, {
      tasks: [{ taskId: event.entityId, title: 'Review smoke task from Tilt UI' }]
    })

    const visibleText = [
      presented.actorLabel,
      presented.targetLabel,
      presented.safeSummary,
      presented.scopeSummary,
      presented.targetDetail
    ].join(' ')

    expect(presented).toMatchObject({
      actorLabel: 'Human user',
      targetLabel: 'Task: Review smoke task from Tilt UI',
      targetDetail: 'Task: Review smoke task from Tilt UI',
      safeSummary: 'Task Created on Review smoke task from Tilt UI',
      scopeSummary: 'Workspace / Task: Review smoke task from Tilt UI'
    })
    expect(visibleText).not.toContain('019f1e70-1071-70ae-926f-21dbe545bd49')
    expect(visibleText).not.toContain('019f1e70-1074-743d-9e25-e8dcfab58c6b')
    expect(
      filterAuditEvents(
        [event],
        { search: 'Review smoke task' },
        {
          tasks: [{ taskId: event.entityId, title: 'Review smoke task from Tilt UI' }]
        }
      )
    ).toHaveLength(1)
    expect(
      filterAuditEvents(
        [event],
        { target: 'Review smoke task' },
        {
          tasks: [{ taskId: event.entityId, title: 'Review smoke task from Tilt UI' }]
        }
      )
    ).toHaveLength(1)
    expect(
      filterAuditEvents(
        [event],
        { target: event.entityId },
        {
          tasks: [{ taskId: event.entityId, title: 'Review smoke task from Tilt UI' }]
        }
      )
    ).toHaveLength(0)
  })

  test('hides unknown diagnostic metadata ids from the default summary', () => {
    const event = auditEvent({
      metadata: {
        summary: 'Runner changed state',
        runnerId: 'runner-1',
        loopId: 'loop-1',
        runId: 'run-1',
        status: 'healthy'
      }
    })

    expect(auditSafeSummary(event)).toBe('Runner changed state. Status: healthy')
    expect(filterAuditEvents([event], { search: 'runner-1' })).toHaveLength(0)
    expect(filterAuditEvents([event], { search: 'healthy' })).toHaveLength(1)
  })

  test('falls back from metadata summaries that contain diagnostic ids', () => {
    const event = auditEvent({
      action: 'task_updated',
      entityType: 'task',
      entityId: '019f1e70-1071-70ae-926f-21dbe545bd49',
      metadata: {
        summary: 'Updated Task 019f1e70-1071-70ae-926f-21dbe545bd49 to review',
        status: 'review'
      }
    })

    const summary = auditSafeSummary(event, {
      tasks: [{ taskId: event.entityId, title: 'Review smoke task from Tilt UI' }]
    })

    expect(summary).toBe('Task Updated on Review smoke task from Tilt UI. Status: review')
    expect(summary).not.toContain('019f1e70-1071-70ae-926f-21dbe545bd49')

    const placementEvent = auditEvent({
      action: 'placement_created',
      entityType: 'task',
      entityId: 'task-1',
      metadata: {
        summary: 'Created placement placement-1 in view-1'
      }
    })

    expect(
      auditSafeSummary(placementEvent, {
        tasks: [{ taskId: 'task-1', title: 'Review smoke task from Tilt UI' }]
      })
    ).toBe('Placement Created on Review smoke task from Tilt UI')
  })

  test('omits diagnostic ids from before and after metadata', () => {
    const event = auditEvent({
      metadata: {
        from: 'user-1',
        to: 'profile-1'
      }
    })

    expect(presentAuditEvent(event).beforeAfterSummary).toBe(
      'Before/after values are summarized or omitted for safety.'
    )
    expect(filterAuditEvents([event], { search: 'profile-1' })).toHaveLength(0)
  })

  test('builds name-first audit filter options while preserving id values', () => {
    const taskCreated = auditEvent({
      action: 'task_created',
      entityType: 'task',
      entityId: 'task-1'
    })

    const proposalApplied = auditEvent({
      action: 'proposal_applied',
      entityType: 'proposal',
      entityId: 'proposal-1',
      actorType: 'delegated_agent',
      actorId: 'step-attempt-1',
      delegatedByUserId: 'user-2'
    })

    expect(auditActionFilterOptions([taskCreated, proposalApplied])).toEqual([
      {
        label: 'Proposal Applied',
        value: 'proposal_applied'
      },
      {
        label: 'Task Created',
        value: 'task_created'
      }
    ])
  })
})
