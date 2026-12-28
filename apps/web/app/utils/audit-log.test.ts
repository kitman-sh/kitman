import type { AuditEvent } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { auditLogRows, auditTaskIds } from './audit-log'

const event = (overrides: Partial<AuditEvent>): AuditEvent => ({
  id: 'event',
  workspaceId: 'workspace-1',
  actorType: 'human',
  actorId: 'user-ana',
  delegatedByUserId: null,
  action: 'task_created',
  entityType: 'task',
  entityId: 'task-1',
  metadata: {},
  createdAt: '2026-10-26T10:00:00.000Z',
  ...overrides
})

const people = [
  { id: 'user-ana', name: 'Ana Lima' },
  { id: 'user-jonas', name: 'Jonas Berg' }
]

describe('the Audit log', () => {
  test('lists approval decisions with who made them, when and on what, newest first among the other events', () => {
    const rows = auditLogRows(
      [
        event({
          id: 'rejected',
          actorId: 'user-jonas',
          action: 'proposal_rejected',
          entityType: 'proposal',
          entityId: 'proposal-2',
          metadata: { title: 'Allow pushes to main' },
          createdAt: '2026-10-26T09:00:00.000Z'
        }),
        event({
          id: 'approved',
          action: 'proposal_approved',
          entityType: 'proposal',
          entityId: 'proposal-1',
          metadata: { title: 'Run the linter before review' },
          createdAt: '2026-10-26T11:00:00.000Z'
        }),
        event({ id: 'created', createdAt: '2026-10-26T10:00:00.000Z' }),
        event({
          id: 'tool',
          actorId: 'user-jonas',
          action: 'mcp_approval_rejected',
          entityType: 'mcp_approval',
          entityId: 'execution-1',
          metadata: { tool: 'workspaces.rename' },
          createdAt: '2026-10-26T12:00:00.000Z'
        })
      ],
      { people }
    )

    expect(rows.map(({ id, who, did, on, when }) => ({ id, who, did, on, when }))).toEqual([
      {
        id: 'tool',
        who: 'Jonas Berg',
        did: 'Rejected',
        on: 'MCP tool workspaces.rename',
        when: '2026-10-26T12:00:00.000Z'
      },
      {
        id: 'approved',
        who: 'Ana Lima',
        did: 'Approved',
        on: 'Proposal: Run the linter before review',
        when: '2026-10-26T11:00:00.000Z'
      },
      { id: 'created', who: 'Ana Lima', did: 'Task created', on: 'Task: Task', when: '2026-10-26T10:00:00.000Z' },
      {
        id: 'rejected',
        who: 'Jonas Berg',
        did: 'Rejected',
        on: 'Proposal: Allow pushes to main',
        when: '2026-10-26T09:00:00.000Z'
      }
    ])
  })

  test("shows a decision made through a person's own agent as the person's, through that agent", () => {
    const through = {
      actorType: 'delegated_agent',
      actorId: 'agent-1',
      delegatedByUserId: 'user-ana',
      metadata: { title: 'Growth', visionId: 'vision-1', agentName: 'Claude Code', personsWords: 'Accept it for me' }
    }

    const rows = auditLogRows(
      [
        event({ ...through, action: 'proposal_approved', entityType: 'proposal', entityId: 'proposal-1' }),
        event({ ...through, action: 'vision.pm_turned_on', entityType: 'vision', entityId: 'vision-1' }),
        event({ ...through, action: 'vision.shape_requested', entityType: 'vision', entityId: 'vision-1' }),
        event({ ...through, action: 'mission.pm_turned_off', entityType: 'mission', entityId: 'mission-1' }),
        event({ ...through, action: 'vision.measure_removed', entityType: 'vision_measure', entityId: 'measure-1' })
      ],
      { people }
    )

    expect(new Set(rows.map(row => row.who))).toEqual(new Set(['Ana Lima, through Claude Code']))
    expect(rows.map(({ did, on }) => `${did}: ${on}`)).toEqual([
      'Approved: Proposal: Growth',
      'PM turned on: Vision: Growth',
      'PM asked to shape: Vision: Growth',
      'PM turned off: Mission: Growth',
      'Measure removed: Measure: Growth'
    ])
  })

  test('names an actor it has no name for by what kind of actor it is, and a proposal by its kind', () => {
    const [row] = auditLogRows([
      event({ actorId: 'user-gone', action: 'proposal_approved', entityType: 'proposal', entityId: 'proposal-1' })
    ])

    expect(row).toMatchObject({ who: 'Human user', did: 'Approved', on: 'Proposal' })
  })

  test('names each Task its events touch once, as the target or in metadata, across Teams', () => {
    expect(
      auditTaskIds([
        event({ id: 'a', entityId: 'task-1' }),
        event({ id: 'b', entityId: 'task-1' }),
        event({ id: 'c', entityType: 'run', entityId: 'run-1', metadata: { taskId: 'task-2' } }),
        event({ id: 'd', entityType: 'team', entityId: 'team-1', metadata: { taskId: 42 } })
      ])
    ).toEqual(['task-1', 'task-2'])
  })
})
