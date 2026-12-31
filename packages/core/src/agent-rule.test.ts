import { describe, expect, it } from 'vitest'
import {
  agentRuleMatches,
  agentRuleProfileNames,
  canonicalAgentRuleMatch,
  formatAgentRuleMatch,
  normalizeAgentRuleMatch
} from './index'

describe('agent-rule core helpers', () => {
  it('matches agents using agent-family semantics and treats omitted agent as wildcard', () => {
    const plannedImplementer = { id: 'planned-implementer', extendsChain: ['planned-implementer', 'implementer'] }

    expect(agentRuleMatches({ agent: 'implementer' }, { agent: plannedImplementer })).toBe(true)
    expect(agentRuleMatches({ agent: 'planned-implementer' }, { agent: plannedImplementer })).toBe(true)
    expect(agentRuleMatches({ agent: ['reviewer', 'implementer'] }, { agent: plannedImplementer })).toBe(true)
    expect(agentRuleMatches({ agent: 'reviewer' }, { agent: plannedImplementer })).toBe(false)
    expect(agentRuleMatches({}, { agent: plannedImplementer, role: 'coder', loop: 'build' })).toBe(true)
    expect(
      agentRuleMatches({ role: 'coder', loop: 'build' }, { agent: plannedImplementer, role: 'coder', loop: 'build' })
    ).toBe(true)
    expect(agentRuleMatches({ role: 'reviewer' }, { agent: plannedImplementer, role: 'coder', loop: 'build' })).toBe(
      false
    )
    expect(agentRuleMatches({ loop: 'review' }, { agent: plannedImplementer, role: 'coder', loop: 'build' })).toBe(
      false
    )
  })

  it('normalizes and canonicalizes matches deterministically', () => {
    expect(normalizeAgentRuleMatch({ agent: ['code-reviewer'] })).toEqual({ agent: 'code-reviewer' })
    expect(normalizeAgentRuleMatch({ agent: ['b', 'a', 'b'] })).toEqual({ agent: ['a', 'b'] })
    expect(canonicalAgentRuleMatch({ agent: ['b', 'a'] })).toBe(canonicalAgentRuleMatch({ agent: ['a', 'b'] }))
    expect(canonicalAgentRuleMatch({ agent: ['code-reviewer'] })).toBe(
      canonicalAgentRuleMatch({ agent: 'code-reviewer' })
    )
    expect(formatAgentRuleMatch({})).toBe('all agents')
    expect(formatAgentRuleMatch({ agent: ['b', 'a'], role: 'review', loop: 'build' })).toBe(
      'agent=a,b role=review loop=build'
    )
  })

  it('extracts unique referenced profile names from candidates', () => {
    expect(
      agentRuleProfileNames({
        candidates: ['opus', { harness: 'codex', model: 'gpt-5-codex' }, 'opus', 'neon']
      })
    ).toEqual(['opus', 'neon'])
    expect(agentRuleProfileNames({ effort: 'high' })).toEqual([])
  })
})
