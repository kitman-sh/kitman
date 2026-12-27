import type { WorkspaceModelRoutingFleet } from '@kitman/core'
import { buildRoutingPreview } from '@kitman/core/browser'
import { describe, expect, test } from 'vitest'
import {
  addCustomModelToPolicy,
  availabilityBadge,
  formatRoutingChoice,
  groupModelsByHarness,
  livePreviewCells,
  missingSignInsText,
  normalizeModelRoutingPolicy,
  policiesEqual,
  PreviewRoles,
  removeCustomModelFromPolicy,
  roleLabel,
  toggleHarnessInPolicy,
  toggleModelInPolicy
} from './model-routing'

const fleet: WorkspaceModelRoutingFleet = {
  onlineRunnerCount: 2,
  harnesses: ['antigravity', 'claude'],
  runners: [
    {
      id: 'runner-1',
      name: 'host-runner',
      harnesses: ['antigravity', 'claude'],
      disabledHarnesses: [],
      disabledModels: [],
      holds: []
    },
    {
      id: 'runner-2',
      name: 'docker-runner',
      harnesses: ['claude'],
      disabledHarnesses: ['antigravity'],
      disabledModels: [],
      holds: []
    }
  ]
}

describe('model-routing web helpers', () => {
  test('normalizes unset policy to defaults and tracks equality', () => {
    const policy = normalizeModelRoutingPolicy()

    expect(policy.posture).toBe('best')
    expect(policy.crossVendorReview).toBe(true)
    expect(policy.disabledHarnesses).toEqual([])
    expect(policy.disabledModels).toEqual([])
    expect(policy.customModels).toEqual([])
    expect(policiesEqual(policy, normalizeModelRoutingPolicy({}))).toBe(true)
  })

  test('keeps the accepted providers, and sees a change to them', () => {
    const accepted = normalizeModelRoutingPolicy({ acceptedProviders: ['opencode/google-ai-plan'] })

    expect(toggleHarnessInPolicy(accepted, 'codex', false).acceptedProviders).toEqual(['opencode/google-ai-plan'])
    expect(normalizeModelRoutingPolicy(accepted)).toEqual(accepted)
    expect(policiesEqual(accepted, normalizeModelRoutingPolicy())).toBe(false)
  })

  test('toggles harnesses and models on and off cleanly', () => {
    const initial = normalizeModelRoutingPolicy()
    const disabledHarness = toggleHarnessInPolicy(initial, 'antigravity', false)

    expect(disabledHarness.disabledHarnesses).toEqual(['antigravity'])
    expect(toggleHarnessInPolicy(disabledHarness, 'antigravity', true).disabledHarnesses).toEqual([])

    const disabledModel = toggleModelInPolicy(initial, 'claude/haiku', false)

    expect(disabledModel.disabledModels).toEqual(['claude/haiku'])
    expect(toggleModelInPolicy(disabledModel, 'claude/haiku', true).disabledModels).toEqual([])
  })

  test('adds and removes custom models with validation', () => {
    const initial = normalizeModelRoutingPolicy()

    expect(
      addCustomModelToPolicy(initial, { harness: 'pi', model: '  ', provider: 'other', tier: 'standard' })
    ).toEqual({
      ok: false,
      error: 'Enter a model identifier first.'
    })

    const added = addCustomModelToPolicy(initial, {
      harness: 'pi',
      model: 'openrouter/qwen-3-coder',
      provider: 'other',
      tier: 'flagship'
    })

    expect(added.ok).toBe(true)

    if (!added.ok) return

    expect(added.id).toBe('pi/openrouter/qwen-3-coder')
    expect(added.policy.customModels).toHaveLength(1)
    expect(removeCustomModelFromPolicy(added.policy, added.id).customModels).toEqual([])
  })

  test('groups curated and custom models by harness with live online runner counts', () => {
    const policy = toggleHarnessInPolicy(normalizeModelRoutingPolicy(), 'codex', false)
    const groups = groupModelsByHarness(policy, fleet)

    const claude = groups.find(group => group.harness === 'claude')
    const antigravity = groups.find(group => group.harness === 'antigravity')
    const codex = groups.find(group => group.harness === 'codex')

    expect(claude?.onlineRunnerCount).toBe(2)
    expect(claude?.enabled).toBe(true)
    expect(claude?.models.length).toBeGreaterThan(0)
    expect(antigravity?.onlineRunnerCount).toBe(1)
    expect(codex?.enabled).toBe(false)
    expect(codex?.onlineRunnerCount).toBe(0)
  })

  test('lists the pm, designer and plan-reviewer roles with labels, from the server and from a draft', () => {
    const policy = normalizeModelRoutingPolicy()
    const serverCells = buildRoutingPreview({ policy, domain: 'design' }).cells

    for (const dirty of [false, true]) {
      const labels = livePreviewCells(policy, fleet, serverCells, dirty, 'design').map(cell => roleLabel(cell.role))

      expect(labels).toEqual(expect.arrayContaining(['PM', 'Designer', 'Plan reviewer']))
    }
  })

  test('computes live preview cells when draft is dirty and formats choices and badges', () => {
    const policy = toggleHarnessInPolicy(normalizeModelRoutingPolicy(), 'antigravity', false)
    const cells = livePreviewCells(policy, fleet, undefined, true, 'backend')

    expect(cells).toHaveLength(PreviewRoles.length)
    expect(cells.every(cell => cell.domain === 'backend')).toBe(true)
    expect(cells.every(cell => cell.primary.harness !== 'antigravity')).toBe(true)

    expect(formatRoutingChoice({ harness: 'claude', model: 'opus' })).toBe('claude/opus')
    expect(formatRoutingChoice({})).toBe('Runner default')
    expect(availabilityBadge('available')).toEqual({ label: 'Available', color: 'success' })
    expect(availabilityBadge('held')).toEqual({ label: 'Held', color: 'warning' })
    expect(availabilityBadge('unavailable')).toEqual({ label: 'Unavailable', color: 'neutral' })
  })

  test('previews a draft’s OpenCode model as unavailable, naming the provider no online Runner is signed in to', () => {
    const policy = normalizeModelRoutingPolicy({
      overrides: { implementer: [{ harness: 'opencode', model: 'google-ai-plan/gemini-4-neon' }] },
      acceptedProviders: ['opencode/google-ai-plan']
    })

    const implementerOn = (harnessProviders: Readonly<Record<string, readonly string[]>>) =>
      livePreviewCells(
        policy,
        {
          ...fleet,
          runners: fleet.runners.map(runner => ({ ...runner, harnesses: ['opencode'], harnessProviders }))
        },
        undefined,
        true,
        'backend'
      ).find(cell => cell.role === 'implementer')

    const missing = implementerOn({ opencode: ['opencode-go'] })
    const signedIn = implementerOn({ opencode: ['google-ai-plan'] })

    expect(missing?.availability).toBe('unavailable')
    expect(missingSignInsText(missing ?? {})).toBe('No online Runner is signed in to google-ai-plan on OpenCode')
    expect(signedIn?.availability).toBe('available')
    expect(missingSignInsText(signedIn ?? {})).toBeUndefined()
  })
})
