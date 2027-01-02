import { describe, expect, test } from 'vitest'
import { proposalActionAuthority } from './proposal-action-authority'

const author = { actorType: 'human', actorId: 'user-1', userId: 'user-1' } as const

const reviewer = { actorType: 'human', actorId: 'user-2', userId: 'user-2' } as const

describe('proposalActionAuthority', () => {
  test('keeps owner/admin author actions aligned for queue and mutation policy', () => {
    const input = {
      actor: author,
      workspaceRole: 'owner',
      policyMode: 'require_workspace_owner_or_admin',
      proposedByActorType: 'human',
      proposedByActorId: 'user-1',
      delegatedByUserId: null
    } as const

    expect(proposalActionAuthority({ ...input, action: 'approve', status: 'proposed' }).available).toBe(true)
    expect(proposalActionAuthority({ ...input, action: 'reject', status: 'proposed' }).available).toBe(true)
  })

  test('applies different-reviewer and owner/admin policy to rejection', () => {
    const base = {
      action: 'reject',
      status: 'proposed',
      policyMode: 'require_other_team_member',
      proposedByActorType: 'human',
      proposedByActorId: 'user-1',
      delegatedByUserId: null
    } as const

    expect(proposalActionAuthority({ ...base, actor: author, workspaceRole: 'member' }).available).toBe(false)
    expect(proposalActionAuthority({ ...base, actor: reviewer, workspaceRole: 'member' }).available).toBe(true)
    expect(
      proposalActionAuthority({
        ...base,
        actor: reviewer,
        workspaceRole: 'member',
        policyMode: 'require_workspace_owner_or_admin'
      }).available
    ).toBe(false)
  })

  test('permits only legal compare-and-set lifecycle edges', () => {
    expect(
      proposalActionAuthority({
        actor: reviewer,
        workspaceRole: 'owner',
        action: 'apply',
        status: 'approved',
        policyMode: 'require_other_team_member',
        proposedByActorType: 'human',
        proposedByActorId: 'user-1',
        delegatedByUserId: null
      }).available
    ).toBe(true)
    expect(
      proposalActionAuthority({
        actor: reviewer,
        workspaceRole: 'owner',
        action: 'reject',
        status: 'reverted',
        policyMode: 'require_other_team_member',
        proposedByActorType: 'human',
        proposedByActorId: 'user-1',
        delegatedByUserId: null
      }).available
    ).toBe(false)
  })

  test('lets the person a Run proposed for decide only when nobody else may', () => {
    const fromRun = {
      action: 'approve',
      status: 'proposed',
      workspaceRole: 'member',
      policyMode: 'require_other_team_member',
      proposedByActorType: 'delegated_agent',
      proposedByActorId: 'run:run-1',
      delegatedByUserId: 'user-1',
      targetType: 'task'
    } as const

    expect(proposalActionAuthority({ ...fromRun, actor: author }).available).toBe(false)
    expect(proposalActionAuthority({ ...fromRun, actor: author, nobodyElseCanApprove: true }).available).toBe(true)
    expect(
      proposalActionAuthority({ ...fromRun, actor: author, action: 'reject', nobodyElseCanApprove: true }).available
    ).toBe(true)
    expect(
      proposalActionAuthority({
        ...fromRun,
        actor: { actorType: 'delegated_agent', actorId: 'run:run-1', delegatedByUserId: 'user-1', toolName: 'loop' },
        nobodyElseCanApprove: true
      }).available
    ).toBe(false)
    expect(
      proposalActionAuthority({
        ...fromRun,
        actor: author,
        proposedByActorType: 'human',
        proposedByActorId: 'user-1',
        nobodyElseCanApprove: true
      }).available
    ).toBe(false)
    expect(
      proposalActionAuthority({
        ...fromRun,
        actor: author,
        proposedByActorId: 'agent-session-1',
        nobodyElseCanApprove: true
      }).available
    ).toBe(false)
    expect(
      proposalActionAuthority({
        ...fromRun,
        actor: author,
        policyMode: 'require_human_approval',
        nobodyElseCanApprove: true
      }).available
    ).toBe(false)
    expect(
      proposalActionAuthority({ ...fromRun, actor: author, targetType: 'memory', nobodyElseCanApprove: true }).available
    ).toBe(false)
  })

  test('blocks delegated and autonomous agents from deciding, applying, or reverting model_profile and agent_rule Proposals', () => {
    const stepAgent = {
      actorType: 'delegated_agent',
      actorId: 'step-agent-1',
      delegatedByUserId: 'user-1',
      toolName: 'loop',
      credentialType: 'agent_auth',
      inStep: true
    } as const

    const runAgent = {
      actorType: 'delegated_agent',
      actorId: 'run:run-1',
      delegatedByUserId: 'user-1',
      toolName: 'loop'
    } as const

    const ownAgent = {
      actorType: 'delegated_agent',
      actorId: 'agent-1',
      delegatedByUserId: 'user-1',
      toolName: 'cli',
      credentialType: 'agent_auth'
    } as const

    const autonomousAgent = {
      actorType: 'agent',
      actorId: 'auto-agent-1',
      agentId: 'auto-agent-1'
    } as const

    for (const targetType of ['model_profile', 'agent_rule', 'classifier'] as const) {
      for (const [action, status] of [
        ['approve', 'proposed'],
        ['reject', 'proposed'],
        ['apply', 'approved'],
        ['revert', 'applied']
      ] as const) {
        const base = {
          targetType,
          action,
          status,
          workspaceRole: 'owner',
          policyMode: 'require_workspace_owner_or_admin',
          proposedByActorType: 'human',
          proposedByActorId: 'user-2',
          delegatedByUserId: null
        } as const

        expect(proposalActionAuthority({ ...base, actor: stepAgent }).available).toBe(false)
        expect(proposalActionAuthority({ ...base, actor: runAgent }).available).toBe(false)
        expect(proposalActionAuthority({ ...base, actor: ownAgent }).available).toBe(false)
        expect(proposalActionAuthority({ ...base, actor: autonomousAgent }).available).toBe(false)
        expect(proposalActionAuthority({ ...base, actor: author }).available).toBe(true)
      }
    }
  })
})
