import { toIso } from '@kitman/core/time'
import { describe, expect, test } from 'vitest'
import type { Runner } from '@kitman/core'
import { evaluateRunnerEligibility } from './runner-eligibility'

const baseRunner = (ownership: Runner['ownership']): Runner => ({
  id: 'runner-1',
  workspaceId: 'workspace-1',
  agentIdentityId: 'identity-1',
  ownership,
  teamGrantIds: ownership.kind === 'workspace' && ownership.teamAccess === 'selected' ? ['team-1'] : [],
  name: 'runner',
  status: 'active',
  state: { kind: 'online' },
  credentialStatus: 'active',
  capabilities: {
    harnesses: ['opencode'],
    configWriters: ['opencode'],
    sandboxBackends: [],
    deliveryTools: [],
    bun: { available: true },
    secretProviderTypes: []
  },
  labels: [],
  container: false,
  automaticUpdates: true,
  createdAt: toIso(0),
  updatedAt: toIso(0)
})

describe('runner application eligibility seam', () => {
  test.each([
    { kind: 'workspace', teamAccess: 'all' } as const,
    { kind: 'workspace', teamAccess: 'selected' } as const,
    { kind: 'team', teamId: 'team-1' } as const
  ])('accepts trusted %j scope when independent gates pass', ownership => {
    expect(
      evaluateRunnerEligibility({
        runner: baseRunner(ownership),
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        schedulingAuthority: { kind: 'agent', agentIdentityId: 'identity-1' },
        ownerHasTeamAccess: true,
        agentIdentityAuthorized: true,
        requirementsMatch: true,
        replicaReady: true
      })
    ).toEqual({ eligible: true, reasons: [] })
  })

  test('fails personal scheduling closed for an administrator acting as themselves', () => {
    const result = evaluateRunnerEligibility({
      runner: baseRunner({ kind: 'personal', ownerUserId: 'owner-1', teamAccess: 'all' }),
      workspaceId: 'workspace-1',
      teamId: 'team-1',
      schedulingAuthority: { kind: 'direct_human', userId: 'admin-1' },
      ownerHasTeamAccess: true,
      agentIdentityAuthorized: true,
      requirementsMatch: true,
      replicaReady: true
    })

    expect(result).toEqual({ eligible: false, reasons: ['personal_owner_attribution_required'] })
  })

  test('requires the exact personal foreground target and observable interaction', () => {
    const result = evaluateRunnerEligibility({
      runner: baseRunner({ kind: 'personal', ownerUserId: 'owner-1', teamAccess: 'all' }),
      workspaceId: 'workspace-1',
      teamId: 'team-1',
      schedulingAuthority: { kind: 'direct_human', userId: 'owner-1' },
      routing: {
        mode: 'foreground',
        requestedByUserId: 'owner-1',
        targetPersonalRunnerId: 'other-runner',
        interaction: 'observable'
      },
      ownerHasTeamAccess: true,
      agentIdentityAuthorized: true,
      requirementsMatch: true,
      replicaReady: true
    })

    expect(result).toMatchObject({ eligible: false, reasons: ['foreground_target_mismatch'] })
  })
})
