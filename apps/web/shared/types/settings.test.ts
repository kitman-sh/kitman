import type { Me, RepoBinding } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { canSetAgentFeedback, repoBindingSummary, settingsMetrics, settingsRoleLabel } from './settings'

const admin = {
  actorType: 'human',
  actorId: 'user-1',
  userId: 'user-1',
  credentialType: 'human_session',
  workspaceRole: 'admin'
} satisfies Me

const member = { ...admin, workspaceRole: 'member' } satisfies Me

describe('agent Kitman Feedback setting', () => {
  test('an owner or admin person changes it; a member, an agent and an agent acting for an owner do not', () => {
    expect(canSetAgentFeedback(admin)).toBe(true)
    expect(canSetAgentFeedback({ ...admin, workspaceRole: 'owner' })).toBe(true)
    expect(canSetAgentFeedback(member)).toBe(false)
    expect(
      canSetAgentFeedback({
        actorType: 'agent',
        actorId: 'agent-1',
        agentId: 'agent-1',
        credentialType: 'agent_auth',
        workspaceRole: 'admin'
      })
    ).toBe(false)
    expect(
      canSetAgentFeedback({
        actorType: 'delegated_agent',
        actorId: 'tool-1',
        delegatedByUserId: 'user-1',
        toolName: 'mcp',
        credentialType: 'agent_auth',
        workspaceRole: 'owner'
      })
    ).toBe(false)
    expect(canSetAgentFeedback(undefined)).toBe(false)
  })
})

describe('settings helpers', () => {
  test('presents workspace access roles', () => {
    expect(settingsRoleLabel(admin)).toBe('admin access')
    expect(settingsRoleLabel(member)).toBe('member access')
  })

  test('summarizes settings state without exposing credential secret values', () => {
    const repoBinding = {
      id: 'repo-1',
      workspaceId: 'workspace-1',
      teamId: 'team-1',
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: 'acme/kitman',
      name: 'platform',
      defaultTargetBranch: 'master',
      expectedBranch: 'master',
      credentialRefs: [{ kind: 'runner_secret', runnerSecretName: 'GITLAB_TOKEN', providerType: 'env' }],
      status: 'active',
      createdAt: '2026-06-25T10:00:00.000Z',
      updatedAt: '2026-06-25T10:00:00.000Z'
    } satisfies RepoBinding

    expect(repoBindingSummary(repoBinding)).toMatchObject({
      title: 'gitlab.com/acme/kitman/platform',
      credentialSummary: 'Runner secret configured (env)',
      safe: true
    })
    expect(repoBindingSummary(repoBinding).credentialSummary).not.toContain('GITLAB_TOKEN')
    expect(
      settingsMetrics({
        workspaces: [],
        teams: [],
        repoBindings: [repoBinding],
        runners: []
      })
    ).toMatchObject({ repoBindings: 1, runners: 0 })
  })
})
