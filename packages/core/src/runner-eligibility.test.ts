import { describe, expect, test } from 'vitest'
import type { Runner } from './runner'
import {
  bestFleetChoiceIndex,
  harnessesThatCanRun,
  choicesThatCanRun,
  claimCapabilities,
  evaluateRunnerEligibility,
  firstHoldToEnd,
  offeredChoice,
  runnerCanClaimAtFleetBest,
  runnerDefaultHarness,
  type RunnerSchedulingAuthority
} from './runner-eligibility'

const runner = (ownership: Runner['ownership']): Runner => ({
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
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString()
})

const eligibleInput = (ownership: Runner['ownership'], authority: RunnerSchedulingAuthority) => ({
  runner: runner(ownership),
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  schedulingAuthority: authority,
  ownerHasTeamAccess: true,
  agentIdentityAuthorized: true,
  requirementsMatch: true,
  replicaReady: true
})

describe('evaluateRunnerEligibility', () => {
  test.each([
    ['workspace all', { kind: 'workspace', teamAccess: 'all' } as const],
    ['workspace selected', { kind: 'workspace', teamAccess: 'selected' } as const],
    ['team', { kind: 'team', teamId: 'team-1' } as const]
  ])('accepts %s when every gate passes', (_, ownership) => {
    expect(
      evaluateRunnerEligibility(eligibleInput(ownership, { kind: 'agent', agentIdentityId: 'identity-1' }))
    ).toEqual({ eligible: true, reasons: [] })
  })

  test('reaches only granted Teams once its owner narrows a personal runner to selected ones', () => {
    const owner = { kind: 'direct_human', userId: 'owner-1' } as const
    const selected = { kind: 'personal', ownerUserId: 'owner-1', teamAccess: 'selected' } as const

    expect(
      evaluateRunnerEligibility({
        ...eligibleInput(selected, owner),
        runner: { ...runner(selected), teamGrantIds: [] }
      })
    ).toEqual({ eligible: false, reasons: ['team_access_denied'] })
    expect(
      evaluateRunnerEligibility({
        ...eligibleInput(selected, owner),
        runner: { ...runner(selected), teamGrantIds: ['team-1'] }
      })
    ).toEqual({ eligible: true, reasons: [] })
  })

  test('requires direct or durable owner attribution for personal runners', () => {
    const ownership = { kind: 'personal', ownerUserId: 'owner-1', teamAccess: 'all' } as const
    expect(
      evaluateRunnerEligibility(eligibleInput(ownership, { kind: 'direct_human', userId: 'other-user' }))
    ).toMatchObject({ eligible: false, reasons: ['personal_owner_attribution_required'] })
    expect(
      evaluateRunnerEligibility(
        eligibleInput(ownership, { kind: 'durable_delegation', ownerUserId: 'owner-1', delegationId: 'delegation-1' })
      )
    ).toEqual({ eligible: true, reasons: [] })
    expect(
      evaluateRunnerEligibility(eligibleInput(ownership, { kind: 'agent', agentIdentityId: 'identity-1' }))
    ).toMatchObject({ eligible: false, reasons: ['personal_owner_attribution_required'] })
  })

  test('requires an exact personal target for foreground routing', () => {
    const base = eligibleInput(
      { kind: 'personal', ownerUserId: 'owner-1', teamAccess: 'all' },
      { kind: 'direct_human', userId: 'owner-1' }
    )

    const routing = {
      mode: 'foreground',
      requestedByUserId: 'owner-1',
      targetPersonalRunnerId: 'runner-1',
      interaction: 'observable'
    } as const

    expect(evaluateRunnerEligibility({ ...base, routing })).toEqual({ eligible: true, reasons: [] })
    expect(
      evaluateRunnerEligibility({ ...base, routing: { ...routing, targetPersonalRunnerId: 'runner-2' } })
    ).toMatchObject({
      eligible: false,
      reasons: ['foreground_target_mismatch']
    })
  })

  test('returns independent failures deterministically', () => {
    const result = evaluateRunnerEligibility({
      ...eligibleInput({ kind: 'workspace', teamAccess: 'selected' }, { kind: 'system' }),
      workspaceId: 'workspace-2',
      teamId: 'team-2',
      agentIdentityAuthorized: false,
      requirementsMatch: false,
      replicaReady: false
    })

    expect(result).toEqual({
      eligible: false,
      reasons: [
        'workspace_mismatch',
        'team_access_denied',
        'agent_identity_authority_missing',
        'runner_requirements_mismatch',
        'runner_replica_unavailable'
      ]
    })
  })
})

describe('runnerDefaultHarness', () => {
  test.each([
    ['the owner’s choice when it is offered', ['pi', 'claude', 'codex'], 'codex', 'codex'],
    [
      'the first offered of Pi, Claude Code and Codex when the choice is no longer offered',
      ['codex', 'claude'],
      'pi',
      'claude'
    ],
    ['the first offered of Pi, Claude Code and Codex with no choice', ['codex', 'pi'], undefined, 'pi'],
    ['none on a Runner with no Harness', [], 'claude', undefined]
  ] as const)('is %s', (_, harnesses, chosen, expected) => {
    expect(runnerDefaultHarness(harnesses, chosen)).toBe(expected)
  })
})

describe('offeredChoice', () => {
  const capabilities = (harnesses: readonly string[], defaultHarness?: string) => ({
    harnesses,
    ...(defaultHarness === undefined ? undefined : { defaultHarness })
  })

  test('launches a choice that names no Harness on the Runner’s default', () => {
    expect(offeredChoice(capabilities(['claude', 'codex'], 'claude'), [{ effort: 'high' }])).toEqual({
      choice: { harness: 'claude', effort: 'high' },
      skipped: []
    })
  })

  test('leaves choices it does not offer to another Runner', () => {
    expect(offeredChoice(capabilities([]), [{}])).toBeUndefined()
    expect(offeredChoice(capabilities(['claude'], 'claude'), [{ harness: 'pi' }, { harness: 'codex' }])).toBeUndefined()
  })

  test('takes the first offered choice and records only the ones before it as skipped', () => {
    expect(
      offeredChoice(capabilities(['codex', 'pi']), [
        { harness: 'claude', model: 'opus', effort: 'high' },
        { harness: 'codex', effort: 'low' },
        { harness: 'pi' }
      ])
    ).toEqual({
      choice: { harness: 'codex', effort: 'low' },
      skipped: [{ harness: 'claude', model: 'opus', effort: 'high', reason: 'not_on_runner' }]
    })
  })

  test('passes over a choice with no Harness on a Runner with no default', () => {
    expect(offeredChoice(capabilities(['codex']), [{ model: 'opus' }, { harness: 'codex' }])).toEqual({
      choice: { harness: 'codex' },
      skipped: [{ model: 'opus', reason: 'not_on_runner' }]
    })
  })

  const until = '2026-11-07T12:30:00.000Z'

  test('skips a held choice with its Harness, its hold’s reason and end, matching a choice with no Harness on the default', () => {
    expect(
      offeredChoice(
        capabilities(['claude', 'pi'], 'claude'),
        [{ effort: 'high' }, { harness: 'claude', model: 'opus' }, { harness: 'pi' }],
        [
          { harness: 'claude', model: '', reason: 'failed_to_start', until },
          { harness: 'claude', model: 'opus', reason: 'out_of_quota', until }
        ]
      )
    ).toEqual({
      choice: { harness: 'pi' },
      skipped: [
        { harness: 'claude', effort: 'high', reason: 'failed_to_start', until },
        { harness: 'claude', model: 'opus', reason: 'out_of_quota', until }
      ]
    })
  })

  test('does not skip the same Harness with another model', () => {
    expect(
      offeredChoice(
        capabilities(['claude']),
        [{ harness: 'claude', model: 'opus' }],
        [{ harness: 'claude', model: '', reason: 'out_of_quota', until }]
      )
    ).toEqual({ choice: { harness: 'claude', model: 'opus' }, skipped: [] })
  })

  test('skips a choice this Step passes over with no end', () => {
    expect(
      offeredChoice(
        capabilities(['claude', 'pi']),
        [{ harness: 'claude' }, { harness: 'pi' }],
        [{ harness: 'claude', model: '', reason: 'failed_to_start' }]
      )
    ).toEqual({ choice: { harness: 'pi' }, skipped: [{ harness: 'claude', reason: 'failed_to_start' }] })
  })

  test('offers nothing when every choice is held', () => {
    expect(
      offeredChoice(
        capabilities(['claude']),
        [{ harness: 'claude' }],
        [{ harness: 'claude', model: '', reason: 'failed_to_start', until }]
      )
    ).toBeUndefined()
  })

  test('skips choices disabled by runner disabledModels (bare model or harness/model)', () => {
    expect(
      offeredChoice(
        capabilities(['claude', 'codex'], 'claude'),
        [
          { harness: 'claude', model: 'opus' },
          { harness: 'claude', model: 'sonnet' },
          { harness: 'codex', model: 'gpt-6.3-astra' }
        ],
        [],
        ['claude/opus', 'sonnet']
      )
    ).toEqual({
      choice: { harness: 'codex', model: 'gpt-6.3-astra' },
      skipped: [
        { harness: 'claude', model: 'opus', reason: 'not_on_runner' },
        { harness: 'claude', model: 'sonnet', reason: 'not_on_runner' }
      ]
    })
  })
})

describe('claimCapabilities', () => {
  const reported = {
    harnesses: ['pi', 'claude'],
    defaultHarness: 'pi',
    configWriters: [],
    sandboxBackends: [],
    deliveryTools: [],
    bun: { available: true },
    secretProviderTypes: []
  }

  test('puts the owner’s Harness, while the Runner offers it, in place of the reported default', () => {
    expect(claimCapabilities(reported, 'claude').defaultHarness).toBe('claude')
    expect(claimCapabilities(reported, 'codex').defaultHarness).toBe('pi')
    expect(claimCapabilities({ ...reported, harnesses: [] }, 'claude')).not.toHaveProperty('defaultHarness')
  })

  test('filters disabledHarnesses before computing defaultHarness', () => {
    const filtered = claimCapabilities(reported, 'pi', ['pi'])

    expect(filtered.harnesses).toEqual(['claude'])
    expect(filtered.defaultHarness).toBe('claude')

    const allDisabled = claimCapabilities(reported, 'claude', ['pi', 'claude'])

    expect(allDisabled.harnesses).toEqual([])
    expect(allDisabled).not.toHaveProperty('defaultHarness')
  })
})

describe('bestFleetChoiceIndex & runnerCanClaimAtFleetBest', () => {
  const choices = [
    { harness: 'antigravity', model: 'gemini-4-neon' },
    { harness: 'claude', model: 'opus' }
  ]

  const hostRunner = { capabilities: { harnesses: ['antigravity', 'claude'], defaultHarness: 'claude' } }
  const dockerRunner = { capabilities: { harnesses: ['claude'], defaultHarness: 'claude' } }

  test('prevents a less-capable runner from downgrading while a #1-capable runner is online and unheld', () => {
    const fleet = [hostRunner, dockerRunner]

    expect(bestFleetChoiceIndex(fleet, choices)).toBe(0)
    expect(runnerCanClaimAtFleetBest(hostRunner.capabilities, [], fleet, choices)).toBe(true)
    expect(runnerCanClaimAtFleetBest(dockerRunner.capabilities, [], fleet, choices)).toBe(false)
  })

  test('allows immediate fallback to #2 when all #1-capable runners are held or have disabled the #1 model', () => {
    const heldHost = {
      ...hostRunner,
      holds: [{ harness: 'antigravity', model: 'gemini-4-neon', reason: 'out_of_quota' as const }]
    }

    expect(bestFleetChoiceIndex([heldHost, dockerRunner], choices)).toBe(1)
    expect(runnerCanClaimAtFleetBest(dockerRunner.capabilities, [], [heldHost, dockerRunner], choices)).toBe(true)

    const modelDisabledHost = {
      ...hostRunner,
      disabledModels: ['antigravity/gemini-4-neon']
    }

    expect(bestFleetChoiceIndex([modelDisabledHost, dockerRunner], choices)).toBe(1)
    expect(runnerCanClaimAtFleetBest(dockerRunner.capabilities, [], [modelDisabledHost, dockerRunner], choices)).toBe(
      true
    )
  })

  test('returns undefined fleet best when no runner can serve any choice', () => {
    expect(bestFleetChoiceIndex([{ capabilities: { harnesses: ['opencode'] } }], choices)).toBeUndefined()
    expect(runnerCanClaimAtFleetBest({ harnesses: ['opencode'] }, [], [], choices)).toBe(false)
  })
})

describe('firstHoldToEnd', () => {
  const runner = { harnesses: ['claude', 'pi'], defaultHarness: 'claude' }
  const choices = [{ model: 'opus' }, { harness: 'pi' }]
  const noon = '2026-11-23T12:00:00.000Z'
  const one = '2026-11-23T13:00:00.000Z'

  const claude = (until?: string) =>
    ({
      harness: 'claude',
      model: 'opus',
      reason: 'out_of_quota',
      ...(until === undefined ? undefined : { until })
    }) as const

  const pi = (until?: string) =>
    ({ harness: 'pi', model: '', reason: 'failed_to_start', ...(until === undefined ? undefined : { until }) }) as const

  test('is the choice that can be tried again first, and why it cannot now', () => {
    expect(firstHoldToEnd(runner, choices, [claude(noon), pi(one)])).toEqual({ reason: 'out_of_quota', until: noon })
    expect(firstHoldToEnd(runner, choices, [claude(one), pi(noon)])).toEqual({ reason: 'failed_to_start', until: noon })
  })

  test('leaves out a choice with no known end, though the Runner’s hold on it ends', () => {
    expect(firstHoldToEnd(runner, choices, [claude(one), pi(noon), pi()])).toEqual({
      reason: 'out_of_quota',
      until: one
    })
  })

  test('waits for the last of a choice’s holds', () => {
    expect(firstHoldToEnd(runner, choices, [claude(noon), claude(one), pi()])?.until).toBe(one)
  })

  test('is none while a choice is offered, and when none ends', () => {
    expect(firstHoldToEnd(runner, choices, [claude(noon)])).toBeUndefined()
    expect(firstHoldToEnd(runner, choices, [claude(), pi()])).toBeUndefined()
    expect(firstHoldToEnd({ harnesses: [] }, choices, [])).toBeUndefined()
  })
})

describe('a tool-less Step', () => {
  const toolless = { toolless: true }

  test('keeps only the choices whose Harness can run it, and leaves one that names none to the Runner', () => {
    expect(
      choicesThatCanRun(
        [
          { harness: 'antigravity', model: 'gemini-4-neon' },
          { harness: 'codex' },
          { effort: 'high' },
          { harness: 'claude' }
        ],
        toolless
      )
    ).toEqual([{ effort: 'high' }, { harness: 'claude' }])
    expect(choicesThatCanRun([{ harness: 'antigravity' }], {})).toEqual([{ harness: 'antigravity' }])
  })

  test('sees only the Runner’s Harnesses that can run it, with the next default when its own cannot', () => {
    expect(
      harnessesThatCanRun({ harnesses: ['antigravity', 'claude', 'pi'], defaultHarness: 'antigravity' }, toolless)
    ).toEqual({
      harnesses: ['claude', 'pi'],
      defaultHarness: 'pi'
    })
    expect(harnessesThatCanRun({ harnesses: ['codex', 'claude'], defaultHarness: 'claude' }, toolless)).toEqual({
      harnesses: ['claude'],
      defaultHarness: 'claude'
    })
    expect(harnessesThatCanRun({ harnesses: ['antigravity'], defaultHarness: 'antigravity' }, toolless)).toEqual({
      harnesses: []
    })
  })

  test('for a Step in srt, are those the Runner reports start there, or every one srt supports', () => {
    const offered = { harnesses: ['codex', 'pi', 'claude'], defaultHarness: 'pi' }

    expect(harnessesThatCanRun(offered, { srt: true })).toEqual({ harnesses: ['pi', 'claude'], defaultHarness: 'pi' })
    expect(harnessesThatCanRun({ ...offered, harnessesInSrt: ['codex', 'claude'] }, { srt: true })).toEqual({
      harnesses: ['claude'],
      defaultHarness: 'claude'
    })
    expect(harnessesThatCanRun({ ...offered, harnessesInSrt: [] }, {}).harnesses).toEqual(offered.harnesses)
  })

  test('falls back past a Harness that cannot run it and one the Runner holds out of quota', () => {
    const runnable = harnessesThatCanRun(
      { harnesses: ['antigravity', 'claude', 'pi'], defaultHarness: 'antigravity' },
      toolless
    )

    expect(
      offeredChoice(
        runnable,
        [{ harness: 'antigravity' }, { harness: 'claude' }, { harness: 'pi' }],
        [{ harness: 'claude', model: '', reason: 'out_of_quota', until: '2026-12-22T00:00:00.000Z' }]
      )
    ).toEqual({
      choice: { harness: 'pi' },
      skipped: [
        { harness: 'antigravity', reason: 'not_on_runner' },
        { harness: 'claude', reason: 'out_of_quota', until: '2026-12-22T00:00:00.000Z' }
      ]
    })
  })
})
