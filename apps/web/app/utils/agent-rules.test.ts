import type { AgentRule, AgentRuleHistory, AgentRuleRevision } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import {
  canRestoreRuleRevision,
  draftFromAgentRule,
  emptyAgentRuleDraft,
  emptyChoiceCandidateDraft,
  emptyInstructionPatchDraft,
  emptyProfileCandidateDraft,
  formatFieldSource,
  formatRuleFlagReason,
  formatRuleSetFacts,
  moveRuleId,
  parseCommaList,
  ruleOrderChanged,
  sortRuleRevisionsNewestFirst,
  toAgentRuleCreatePayload,
  toAgentRuleUpdatePayload,
  validateAgentRuleDraft
} from './agent-rules'

const rule = (overrides: Partial<AgentRule> = {}): AgentRule => ({
  id: 'rule-1',
  owner: { workspaceId: 'ws-1' },
  match: { agent: 'reviewer' },
  set: { candidates: ['opus'] },
  position: 0,
  revision: 1,
  flags: [],
  createdBy: 'user-1',
  createdAt: '2026-12-31T10:00:00.000Z',
  ...overrides
})

describe('agent-rules utilities', () => {
  test('parses comma lists cleanly without duplicates', () => {
    expect(parseCommaList(' reviewer, coder, reviewer ,  ')).toEqual(['reviewer', 'coder'])
    expect(parseCommaList('')).toEqual([])
  })

  test('validates instruction headings and profile selections', () => {
    const draft = emptyAgentRuleDraft()
    draft.candidates.push(emptyProfileCandidateDraft(''))
    draft.instructions.push({ ...emptyInstructionPatchDraft(), section: 'Bad heading' })

    const errors = validateAgentRuleDraft(draft)

    expect(errors.candidates).toBeTruthy()
    expect(errors.instructions).toBeTruthy()

    draft.candidates = [emptyProfileCandidateDraft('opus')]
    draft.instructions = [{ ...emptyInstructionPatchDraft(), section: '## House rules', text: 'Be thorough.' }]

    expect(validateAgentRuleDraft(draft)).toEqual({})

    draft.instructions = [{ ...emptyInstructionPatchDraft(), section: `## ${'a'.repeat(197)}`, text: 'Exact limit.' }]
    expect(validateAgentRuleDraft(draft)).toEqual({})

    draft.instructions = [{ ...emptyInstructionPatchDraft(), section: `## ${'a'.repeat(198)}`, text: 'Too long.' }]
    expect(validateAgentRuleDraft(draft).instructions).toContain('200')
  })

  test('builds create and update payloads, clearing omitted fields with null on update', () => {
    const draft = emptyAgentRuleDraft()
    draft.agentsText = 'reviewer, strict-reviewer'
    draft.role = 'reviewer'
    draft.loop = 'build'
    draft.candidates = [
      emptyProfileCandidateDraft('opus'),
      { ...emptyChoiceCandidateDraft('codex'), model: 'gpt-5', effort: 'high' }
    ]
    draft.effort = 'medium'
    draft.skillsAddText = 'tdd, code-review'
    draft.skillsRemoveText = 'legacy'
    draft.instructions = [{ ...emptyInstructionPatchDraft(), section: '## Notes', mode: 'append', text: 'Extra.' }]

    expect(toAgentRuleCreatePayload(draft, 'team-1')).toEqual({
      teamId: 'team-1',
      match: { agent: ['reviewer', 'strict-reviewer'], role: 'reviewer', loop: 'build' },
      set: {
        candidates: ['opus', { harness: 'codex', model: 'gpt-5', effort: 'high' }],
        effort: 'medium',
        skills: { add: ['tdd', 'code-review'], remove: ['legacy'] },
        instructions: [{ section: '## Notes', mode: 'append', text: 'Extra.' }]
      }
    })

    const cleared = draftFromAgentRule(rule())
    cleared.candidates = []

    expect(toAgentRuleUpdatePayload(cleared)).toEqual({
      match: { agent: 'reviewer' },
      set: {
        candidates: null,
        effort: null,
        skills: null,
        instructions: null
      }
    })
  })

  test('reorders rule ids and detects order changes', () => {
    const rules = [rule({ id: 'a', position: 0 }), rule({ id: 'b', position: 1 }), rule({ id: 'c', position: 2 })]

    expect(moveRuleId(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a'])
    expect(ruleOrderChanged(['a', 'b', 'c'], rules)).toBe(false)
    expect(ruleOrderChanged(['b', 'a', 'c'], rules)).toBe(true)
  })

  test('formats rule facts, flags, and field sources', () => {
    expect(
      formatRuleSetFacts({
        candidates: ['opus', { harness: 'codex', model: 'gpt-5' }],
        effort: 'high',
        skills: { add: ['tdd'], remove: ['old'] },
        instructions: [{ section: '## Rules', mode: 'replace', text: 'Hi' }]
      })
    ).toEqual([
      { label: 'Candidates', value: 'profile:opus, codex · gpt-5' },
      { label: 'Effort', value: 'high' },
      { label: 'Skills', value: '+tdd, -old' },
      { label: 'Instructions', value: 'replace ## Rules' }
    ])

    expect(formatRuleFlagReason({ kind: 'agent_missing', name: 'ghost', since: '2026-12-31T00:00:00.000Z' })).toContain(
      'ghost'
    )
    expect(
      formatRuleFlagReason({ kind: 'skill_missing', name: 'old-skill', since: '2026-12-31T00:00:00.000Z' })
    ).toContain('old-skill')

    expect(formatFieldSource({ kind: 'layer', layer: 'team' })).toMatchObject({ label: 'team', color: 'neutral' })
    expect(
      formatFieldSource({ kind: 'agent_rule', ruleId: 'r-1', revision: 2, owner: { workspaceId: 'ws-1' } })
    ).toMatchObject({ label: 'rule r-1@r2', color: 'primary' })
    expect(
      formatFieldSource({
        kind: 'profile',
        name: 'opus',
        profileId: 'p-1',
        revision: 3,
        owner: { workspaceId: 'ws-1' },
        ruleId: 'r-1',
        ruleRevision: 2,
        ruleOwner: { workspaceId: 'ws-1' }
      })
    ).toMatchObject({ label: 'profile opus@r3 (rule r-1)', color: 'primary' })
  })

  test('sorts revisions newest first and computes restore eligibility', () => {
    const rev1: AgentRuleRevision = {
      id: 'rev-1',
      ruleId: 'rule-1',
      owner: { workspaceId: 'ws-1' },
      revision: 1,
      action: 'created',
      match: { agent: 'reviewer' },
      set: { effort: 'medium' },
      position: 0,
      createdBy: 'user-1',
      createdAt: '2026-12-31T10:00:00.000Z'
    }

    const rev2: AgentRuleRevision = { ...rev1, id: 'rev-2', revision: 2, action: 'deleted' }

    expect(sortRuleRevisionsNewestFirst([rev1, rev2]).map(item => item.revision)).toEqual([2, 1])

    const deletedHistory: AgentRuleHistory = {
      ruleId: 'rule-1',
      owner: { workspaceId: 'ws-1' },
      deleted: true,
      items: [rev1, rev2]
    }

    expect(canRestoreRuleRevision(rev1, deletedHistory)).toBe(true)
    expect(canRestoreRuleRevision(rev2, deletedHistory)).toBe(false)
  })
})
