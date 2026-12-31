import * as Schema from 'effect/Schema'
import { describe, expect, it } from 'vitest'
import {
  antigravityLaunchModel,
  antigravityModelOffered,
  checkModelProfileAgainstSummary,
  effectiveModelProfiles,
  isKnownHarness,
  ModelProfileName,
  type ModelProfile,
  type RunnerHarnessModelsSummary
} from './index'

const summary = (
  harness: string,
  models: readonly string[],
  unknownOn: readonly { readonly runnerId: string; readonly name: string }[] = []
): RunnerHarnessModelsSummary => ({
  harness,
  models: models.map(id => ({ id, runners: [{ runnerId: 'r-1', name: 'mini' }] })),
  unknownOn: [...unknownOn]
})

describe('model-profile core helpers', () => {
  it('validates lowercase slug names and known harnesses', () => {
    expect(Schema.is(ModelProfileName)('opus')).toBe(true)
    expect(Schema.is(ModelProfileName)('neon-fast-2')).toBe(true)
    expect(Schema.is(ModelProfileName)('Opus')).toBe(false)
    expect(Schema.is(ModelProfileName)('has_underscore')).toBe(false)
    expect(Schema.is(ModelProfileName)('-leading')).toBe(false)
    expect(Schema.is(ModelProfileName)('trailing-')).toBe(false)

    expect(isKnownHarness('antigravity')).toBe(true)
    expect(isKnownHarness('claude')).toBe(true)
    expect(isKnownHarness('codex')).toBe(true)
    expect(isKnownHarness('pi')).toBe(true)
    expect(isKnownHarness('opencode')).toBe(true)
    expect(isKnownHarness('nonexistent')).toBe(false)
  })

  it('maps antigravity launch models and checks offered lists', () => {
    expect(antigravityLaunchModel('gemini-4-neon', 'medium')).toBe('gemini-4-neon-medium')
    expect(antigravityLaunchModel('gemini-4-neon', 'xhigh')).toBe('gemini-4-neon-xhigh')
    expect(antigravityLaunchModel('gemini-4-neon-low', 'medium')).toBe('gemini-4-neon-low')
    expect(antigravityLaunchModel('gemini-pro-orchestrator-neon', 'high')).toBe('gemini-pro-orchestrator-neon')
    expect(antigravityLaunchModel('gemini-4-neon')).toBe('gemini-4-neon')

    expect(
      antigravityModelOffered(
        ['gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high'],
        'gemini-4-neon',
        'medium'
      )
    ).toBe(true)
    expect(
      antigravityModelOffered(
        ['gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high'],
        'gemini-4-neon',
        'xhigh'
      )
    ).toBe(false)
    expect(antigravityModelOffered(['gemini-4-neon'], 'gemini-4-neon', 'medium')).toBe(true)
  })

  it('checks profiles against runner model summaries', () => {
    const agySummary = summary('antigravity', ['gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high'])

    expect(
      checkModelProfileAgainstSummary({ harness: 'antigravity', model: 'gemini-4-neon', effort: 'medium' }, agySummary)
    ).toBeUndefined()

    const xhighWarning = checkModelProfileAgainstSummary(
      { harness: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh' },
      agySummary
    )

    expect(xhighWarning?.code).toBe('model_not_offered')
    expect(xhighWarning?.launchModel).toBe('gemini-4-neon-xhigh')
    expect(xhighWarning?.matchingModels).toEqual(['gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high'])
    expect(xhighWarning?.message).toContain('gemini-4-neon-low')
    expect(xhighWarning?.message).toContain('gemini-4-neon-medium')
    expect(xhighWarning?.message).toContain('gemini-4-neon-high')

    const unknownWarning = checkModelProfileAgainstSummary(
      { harness: 'codex', model: 'gpt-5-codex' },
      summary('codex', [], [{ runnerId: 'r-1', name: 'mini' }])
    )

    expect(unknownWarning?.code).toBe('harness_models_unknown')
    expect(unknownWarning?.message.toLowerCase()).toContain('could not check')

    const missingHarness = checkModelProfileAgainstSummary({ harness: 'claude', model: 'claude-opus-4-6' }, undefined)

    expect(missingHarness?.code).toBe('harness_not_offered')
  })

  it('shadows workspace profiles with team profiles of the same name', () => {
    const wsOpus: ModelProfile = {
      id: 'p-1',
      owner: { workspaceId: 'ws-1' },
      name: 'opus',
      harness: 'claude',
      model: 'claude-opus-4-5',
      revision: 1,
      createdBy: 'u-1',
      createdAt: '2026-12-31T12:00:00.000Z'
    }

    const wsFast: ModelProfile = { ...wsOpus, id: 'p-2', name: 'fast', model: 'claude-sonnet-4-5' }

    const teamOpus: ModelProfile = {
      ...wsOpus,
      id: 'p-3',
      owner: { workspaceId: 'ws-1', teamId: 't-1' },
      model: 'claude-opus-4-6',
      revision: 2
    }

    const effective = effectiveModelProfiles({ workspace: [wsOpus, wsFast], team: [teamOpus] })

    expect(effective.map(p => [p.name, p.model, p.owner.teamId ?? 'workspace'])).toEqual([
      ['fast', 'claude-sonnet-4-5', 'workspace'],
      ['opus', 'claude-opus-4-6', 't-1']
    ])
  })
})
