import type { ModelProfile, ModelProfileHistory, ModelProfileRevision, RunnerModelsList } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { BrowserRequestError } from './browser-request'
import {
  canRestoreRevision,
  draftFromModelProfile,
  emptyModelProfileDraft,
  formatContextWindow,
  harnessUnknownRunners,
  isSameDraft,
  isTeamShadowProfile,
  isValidModelProfileName,
  modelOptionsForHarness,
  modelProfileErrorMessage,
  modelProfileScopeLabel,
  NoEffortOption,
  parseContextWindow,
  sortRevisionsNewestFirst,
  toModelProfileCreatePayload,
  toModelProfileUpdatePayload,
  validateModelProfileDraft
} from './model-profiles'

const baseProfile = (overrides: Partial<ModelProfile> = {}): ModelProfile => ({
  id: 'prof-1',
  owner: { workspaceId: 'ws-1' },
  name: 'opus',
  harness: 'claude',
  model: 'claude-opus-4-6',
  effort: 'high',
  contextWindow: 200_000,
  revision: 2,
  createdBy: 'user-1',
  createdAt: '2026-12-30T12:00:00.000Z',
  ...overrides
})

const revision = (overrides: Partial<ModelProfileRevision> = {}): ModelProfileRevision => ({
  id: 'rev-1',
  profileId: 'prof-1',
  owner: { workspaceId: 'ws-1' },
  name: 'opus',
  revision: 1,
  action: 'created',
  harness: 'claude',
  model: 'claude-opus-4-6',
  createdBy: 'user-1',
  createdAt: '2026-12-30T12:00:00.000Z',
  ...overrides
})

describe('model-profiles helpers', () => {
  test('validates slug names and context window values', () => {
    expect(isValidModelProfileName('opus')).toBe(true)
    expect(isValidModelProfileName('code-review-2')).toBe(true)
    expect(isValidModelProfileName('Opus')).toBe(false)
    expect(isValidModelProfileName('bad--slug')).toBe(false)
    expect(isValidModelProfileName('-leading')).toBe(false)
    expect(isValidModelProfileName('')).toBe(false)

    expect(parseContextWindow('')).toEqual({ valid: true, value: undefined })
    expect(parseContextWindow(null)).toEqual({ valid: true, value: undefined })
    expect(parseContextWindow(undefined)).toEqual({ valid: true, value: undefined })
    expect(parseContextWindow('200000')).toEqual({ valid: true, value: 200000 })
    expect(parseContextWindow(200000)).toEqual({ valid: true, value: 200000 })
    expect(parseContextWindow('0').valid).toBe(false)
    expect(parseContextWindow(0).valid).toBe(false)
    expect(parseContextWindow('12.5').valid).toBe(false)
    expect(parseContextWindow(12.5).valid).toBe(false)
    expect(parseContextWindow('abc').valid).toBe(false)
  })

  test('validates drafts for create and edit', () => {
    const empty = emptyModelProfileDraft()

    expect(validateModelProfileDraft(empty, { requireName: true })).toEqual({
      name: 'Enter a profile name.',
      model: 'Choose or enter a model id.'
    })

    expect(
      validateModelProfileDraft(
        { ...empty, name: 'Bad Name', model: 'm-1', contextWindow: '-5' },
        { requireName: true }
      )
    ).toEqual({
      name: 'Use lowercase letters, numbers, and single hyphens (e.g. opus, code-review).',
      contextWindow: 'Enter a whole number greater than or equal to 1.'
    })

    expect(validateModelProfileDraft({ ...empty, model: 'custom-model' }, { requireName: false })).toEqual({})
  })

  test('builds create and update payloads with proper optional/null semantics', () => {
    expect(
      toModelProfileCreatePayload(
        { name: ' opus ', harness: 'claude', model: ' custom-id ', effort: NoEffortOption, contextWindow: '' },
        undefined
      )
    ).toEqual({
      name: 'opus',
      harness: 'claude',
      model: 'custom-id'
    })

    expect(
      toModelProfileCreatePayload(
        { name: 'neon', harness: 'antigravity', model: 'gemini-4-neon', effort: 'high', contextWindow: '1000000' },
        'team-1'
      )
    ).toEqual({
      teamId: 'team-1',
      name: 'neon',
      harness: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'high',
      contextWindow: 1000000
    })

    expect(
      toModelProfileUpdatePayload(
        { name: 'opus', harness: 'claude', model: 'claude-sonnet-4-6', effort: NoEffortOption, contextWindow: '' },
        'team-1'
      )
    ).toEqual({
      teamId: 'team-1',
      harness: 'claude',
      model: 'claude-sonnet-4-6',
      effort: null,
      contextWindow: null
    })

    expect(draftFromModelProfile(baseProfile({ effort: undefined, contextWindow: undefined }))).toEqual({
      name: 'opus',
      harness: 'claude',
      model: 'claude-opus-4-6',
      effort: NoEffortOption,
      contextWindow: ''
    })
  })

  test('identifies Team shadow Profiles accurately', () => {
    const wsNames = new Set(['opus', 'sonnet'])
    const wsProfile = baseProfile({ name: 'opus', owner: { workspaceId: 'ws-1' } })
    const teamShadow = baseProfile({ name: 'opus', owner: { workspaceId: 'ws-1', teamId: 'team-1' } })
    const teamLocal = baseProfile({ name: 'local', owner: { workspaceId: 'ws-1', teamId: 'team-1' } })

    expect(isTeamShadowProfile(teamShadow, 'team-1', wsNames)).toBe(true)
    expect(isTeamShadowProfile(teamLocal, 'team-1', wsNames)).toBe(false)
    expect(isTeamShadowProfile(wsProfile, 'team-1', wsNames)).toBe(false)

    expect(modelProfileScopeLabel(teamShadow, 'team-1', wsNames)).toBe('Team shadow')
    expect(modelProfileScopeLabel(teamLocal, 'team-1', wsNames)).toBe('Team')
    expect(modelProfileScopeLabel(wsProfile, 'team-1', wsNames)).toBe('Workspace')
    expect(modelProfileScopeLabel(wsProfile, '', wsNames)).toBe('Workspace')
  })

  test('maps runner model listings for a selected harness', () => {
    const list: RunnerModelsList = {
      workspaceId: 'ws-1',
      harnesses: [
        {
          harness: 'claude',
          models: [
            {
              id: 'claude-opus-4-6',
              label: 'Claude Opus 4.6',
              contextWindow: 200000,
              runners: [{ runnerId: 'r-1', name: 'mbp-1' }]
            }
          ],
          unknownOn: []
        }
      ]
    }

    expect(modelOptionsForHarness(list, 'claude')).toEqual([
      {
        id: 'claude-opus-4-6',
        label: 'Claude Opus 4.6',
        description: 'claude-opus-4-6 · 200,000 ctx · on mbp-1',
        contextWindow: 200000
      }
    ])
    expect(modelOptionsForHarness(list, 'codex')).toEqual([])
    expect(formatContextWindow(200000)).toBe('200,000')
  })

  test('sorts revisions newest first and computes restore eligibility', () => {
    const r1 = revision({ id: 'r1', revision: 1, action: 'created' })
    const r2 = revision({ id: 'r2', revision: 2, action: 'updated', model: 'claude-sonnet-4-6' })
    const r3 = revision({ id: 'r3', revision: 3, action: 'deleted', model: 'claude-sonnet-4-6' })

    expect(sortRevisionsNewestFirst([r1, r2, r3]).map(r => r.revision)).toEqual([3, 2, 1])

    const activeHistory: ModelProfileHistory = {
      profileId: 'prof-1',
      owner: { workspaceId: 'ws-1' },
      name: 'opus',
      deleted: false,
      items: [r1, r2]
    }

    expect(canRestoreRevision(r1, activeHistory)).toBe(true)
    expect(canRestoreRevision(r2, activeHistory)).toBe(false)

    const deletedHistory: ModelProfileHistory = {
      ...activeHistory,
      deleted: true,
      items: [r1, r2, r3]
    }

    expect(canRestoreRevision(r1, deletedHistory)).toBe(true)
    expect(canRestoreRevision(r2, deletedHistory)).toBe(true)
    expect(canRestoreRevision(r3, deletedHistory)).toBe(false)
  })

  test('compares drafts with normalized contextWindow text', () => {
    const base = {
      name: 'opus',
      harness: 'claude' as const,
      model: 'claude-opus-4-6',
      effort: 'high' as const,
      contextWindow: '200000'
    }

    expect(isSameDraft(base, { ...base, contextWindow: 200_000 })).toBe(true)
    expect(isSameDraft(base, { ...base, contextWindow: ' 200000 ' })).toBe(true)
    expect(isSameDraft({ ...base, contextWindow: '' }, { ...base, contextWindow: undefined })).toBe(true)
    expect(isSameDraft(base, { ...base, model: 'claude-opus-4' })).toBe(false)
    expect(isSameDraft(base, { ...base, effort: NoEffortOption })).toBe(false)
    expect(isSameDraft(base, { ...base, contextWindow: '100000' })).toBe(false)
  })

  test('returns runners with unknown model lists for the selected harness', () => {
    const list: RunnerModelsList = {
      workspaceId: 'ws-1',
      harnesses: [
        {
          harness: 'claude',
          models: [],
          unknownOn: [{ runnerId: 'r-2', name: 'linux-ci', why: 'failed' }]
        }
      ]
    }

    expect(harnessUnknownRunners(list, 'claude')).toEqual([{ runnerId: 'r-2', name: 'linux-ci', why: 'failed' }])
    expect(harnessUnknownRunners(list, 'codex')).toEqual([])
    expect(harnessUnknownRunners(undefined, 'claude')).toEqual([])
  })

  test('extracts non-empty error messages with fallback', () => {
    expect(
      modelProfileErrorMessage(new BrowserRequestError('deleteModelProfile', 'http', { status: 409 }), 'Fallback')
    ).toBe('This changed since you loaded it. Refresh and try again.')
    expect(modelProfileErrorMessage(new Error('Network down'), 'Fallback')).toBe('Network down')
    expect(modelProfileErrorMessage(new Error('   '), 'Fallback')).toBe('Fallback')
    expect(modelProfileErrorMessage('unexpected', 'Fallback')).toBe('Fallback')
  })
})
