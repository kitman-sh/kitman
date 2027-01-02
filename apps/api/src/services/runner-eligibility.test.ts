import { toIso } from '@kitman/core/time'
import { describe, expect, test } from 'vitest'
import {
  choiceLack,
  claimCapabilities,
  ClassifierNeeds,
  harnessesThatCanRun,
  offeredChoice,
  type Runner
} from '@kitman/core'
import { evaluateRunnerEligibility } from './runner-eligibility'
import { claimantCapabilitiesOf } from './runner.service'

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

describe('claimantCapabilitiesOf tool-less propagation', () => {
  const classifierChoices = [
    { harness: 'claude', model: 'haiku', effort: 'low' as const },
    { harness: 'pi', model: 'anthropic/claude-haiku-5', effort: 'low' as const }
  ]

  const claimedCapabilities = (overrides: Partial<Runner['capabilities']>, disabledHarnesses?: readonly string[]) => {
    const normalized = claimCapabilities(
      {
        harnesses: ['claude', 'pi', 'codex', 'antigravity'],
        configWriters: [],
        sandboxBackends: ['srt'],
        deliveryTools: [],
        bun: { available: true },
        secretProviderTypes: [],
        ...overrides
      },
      'claude',
      disabledHarnesses
    )

    return claimantCapabilitiesOf(normalized, {
      inEnvironments: [],
      ownerUserId: undefined,
      recorded: []
    })
  }

  test('preserves toollessMode and toollessHarnesses and lets a capable Runner claim a classifier Step', () => {
    const claimed = claimedCapabilities({ toollessMode: true, toollessHarnesses: ['claude', 'pi'] })

    expect(claimed.toollessMode).toBe(true)
    expect(claimed.toollessHarnesses).toEqual(['claude', 'pi'])

    const supply = harnessesThatCanRun(claimed, ClassifierNeeds)

    expect(offeredChoice(supply, classifierChoices)).toEqual({
      choice: classifierChoices[0],
      skipped: []
    })
  })

  test('filters disabled harnesses out of toollessHarnesses', () => {
    const claimed = claimedCapabilities({ toollessMode: true, toollessHarnesses: ['claude', 'pi'] }, ['claude'])

    expect(claimed.toollessHarnesses).toEqual(['pi'])

    const supply = harnessesThatCanRun(claimed, ClassifierNeeds)

    expect(offeredChoice(supply, classifierChoices)).toEqual({
      choice: classifierChoices[1],
      skipped: [{ ...classifierChoices[0], reason: 'no_toolless_mode' }]
    })
  })

  test.each([
    ['missing toollessMode', { toollessHarnesses: ['claude', 'pi'] }],
    ['missing toollessHarnesses', { toollessMode: true }],
    [
      'non-host-enforcing sandbox only',
      { toollessMode: true, toollessHarnesses: ['claude'], sandboxBackends: ['host'] }
    ]
  ])('skips classifier Steps with no_toolless_mode when %s', (_label, overrides) => {
    const claimed = claimedCapabilities(overrides)
    const supply = harnessesThatCanRun(claimed, ClassifierNeeds)

    expect(offeredChoice(supply, classifierChoices)).toBeUndefined()
    expect(classifierChoices.map(choice => choiceLack(supply, choice))).toEqual([
      { kind: 'no_toolless_mode', harness: 'claude' },
      { kind: 'no_toolless_mode', harness: 'pi' }
    ])
  })

  test('skips Antigravity and Codex choices with no_toolless_mode on a capable Runner', () => {
    const claimed = claimedCapabilities({
      toollessMode: true,
      toollessHarnesses: ['claude', 'pi']
    })

    const supply = harnessesThatCanRun(claimed, ClassifierNeeds)

    expect(offeredChoice(supply, [{ harness: 'antigravity' }, { harness: 'codex' }])).toBeUndefined()
    expect([{ harness: 'antigravity' }, { harness: 'codex' }].map(choice => choiceLack(supply, choice))).toEqual([
      { kind: 'no_toolless_mode', harness: 'antigravity' },
      { kind: 'no_toolless_mode', harness: 'codex' }
    ])
  })
})
