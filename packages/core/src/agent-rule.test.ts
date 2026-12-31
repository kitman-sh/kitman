import { describe, expect, it } from 'vitest'
import {
  agentRuleMatches,
  agentRuleProfileNames,
  canonicalAgentRuleMatch,
  formatAgentRuleMatch,
  normalizeAgentRuleMatch,
  resolveAgentRules,
  scopedAgentRulesForAgent,
  type AgentRule,
  type ModelProfile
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

  it('applies Workspace then Team rules in position order; later field wins; effort never overrides candidate effort', () => {
    const wsOwner = { workspaceId: 'ws-1' }
    const teamOwner = { workspaceId: 'ws-1', teamId: 'team-1' }

    const makeRule = (
      overrides: Partial<AgentRule> & Pick<AgentRule, 'id' | 'owner' | 'match' | 'set'>
    ): AgentRule => ({
      position: 0,
      revision: 1,
      createdBy: 'u-1',
      createdAt: '2026-12-31T00:00:00.000Z',
      ...overrides
    })

    const profiles: readonly ModelProfile[] = [
      {
        id: 'prof-opus-team',
        owner: teamOwner,
        name: 'opus',
        harness: 'claude',
        model: 'opus-team',
        revision: 4,
        createdBy: 'u-1',
        createdAt: '2026-12-31T00:00:00.000Z'
      },
      {
        id: 'prof-sol-ws',
        owner: wsOwner,
        name: 'sol',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'low',
        revision: 2,
        createdBy: 'u-1',
        createdAt: '2026-12-31T00:00:00.000Z'
      },
      {
        id: 'prof-unused',
        owner: wsOwner,
        name: 'unused',
        harness: 'pi',
        model: 'unused-model',
        revision: 1,
        createdBy: 'u-1',
        createdAt: '2026-12-31T00:00:00.000Z'
      }
    ]

    const workspaceRules: readonly AgentRule[] = [
      makeRule({
        id: 'ws-1',
        owner: wsOwner,
        position: 0,
        revision: 2,
        match: { agent: 'implementer' },
        set: { candidates: ['unused'] }
      }),
      makeRule({
        id: 'ws-2',
        owner: wsOwner,
        position: 1,
        revision: 3,
        match: { agent: 'implementer' },
        set: {
          candidates: [
            'opus',
            'sol',
            { harness: 'pi', model: 'm-1' },
            { harness: 'codex', model: 'm-2', effort: 'medium' }
          ]
        }
      })
    ]

    const teamRules: readonly AgentRule[] = [
      makeRule({
        id: 'team-1',
        owner: teamOwner,
        position: 0,
        revision: 5,
        match: { loop: 'build', role: 'coder' },
        set: { effort: 'xhigh' }
      }),
      makeRule({
        id: 'team-skip',
        owner: teamOwner,
        position: 1,
        match: { loop: 'review' },
        set: { effort: 'low' }
      })
    ]

    const resolved = resolveAgentRules({
      target: {
        agent: { id: 'planned-implementer', extendsChain: ['planned-implementer', 'implementer'] },
        loop: 'build',
        role: 'coder'
      },
      workspaceRules,
      teamRules,
      profiles,
      baseEffort: 'medium'
    })

    expect(resolved.rules).toEqual([
      { ruleId: 'ws-1', revision: 2, owner: wsOwner, fields: ['candidates'] },
      { ruleId: 'ws-2', revision: 3, owner: wsOwner, fields: ['candidates'] },
      { ruleId: 'team-1', revision: 5, owner: teamOwner, fields: ['effort'] }
    ])
    expect(resolved.profiles).toEqual([
      { name: 'opus', profileId: 'prof-opus-team', revision: 4, owner: teamOwner },
      { name: 'sol', profileId: 'prof-sol-ws', revision: 2, owner: wsOwner }
    ])
    expect(resolved.candidates).toEqual([
      {
        choice: { harness: 'claude', model: 'opus-team', effort: 'xhigh' },
        source: { kind: 'profile', profileId: 'prof-opus-team', revision: 4 }
      },
      {
        choice: { harness: 'codex', model: 'gpt-6.2-sol', effort: 'low' },
        source: { kind: 'profile', profileId: 'prof-sol-ws', revision: 2 }
      },
      {
        choice: { harness: 'pi', model: 'm-1', effort: 'xhigh' },
        source: { kind: 'agent_rule', ruleId: 'ws-2', revision: 3 }
      },
      {
        choice: { harness: 'codex', model: 'm-2', effort: 'medium' },
        source: { kind: 'agent_rule', ruleId: 'ws-2', revision: 3 }
      }
    ])
    expect(resolved.missingProfiles).toEqual([])
  })

  it('fills candidate efforts from baseEffort when no rule sets effort, and reports missing Profiles', () => {
    const wsOwner = { workspaceId: 'ws-1' }

    const resolved = resolveAgentRules({
      target: { agent: { id: 'coder', extendsChain: ['coder'] } },
      workspaceRules: [
        {
          id: 'r-1',
          owner: wsOwner,
          match: {},
          set: { candidates: ['ghost', { harness: 'claude', model: 'sonnet' }] },
          position: 0,
          revision: 1,
          createdBy: 'u-1',
          createdAt: '2026-12-31T00:00:00.000Z'
        }
      ],
      teamRules: [],
      profiles: [],
      baseEffort: 'high'
    })

    expect(resolved.missingProfiles).toEqual(['ghost'])
    expect(resolved.candidates).toEqual([
      {
        choice: { harness: 'claude', model: 'sonnet', effort: 'high' },
        source: { kind: 'agent_rule', ruleId: 'r-1', revision: 1 }
      }
    ])
  })

  it('does not attach inherited effort to Antigravity effort-suffixed or unsupported models', () => {
    const wsOwner = { workspaceId: 'ws-1' }

    const resolved = resolveAgentRules({
      target: { agent: { id: 'coder', extendsChain: ['coder'] } },
      workspaceRules: [
        {
          id: 'r-1',
          owner: wsOwner,
          match: {},
          set: {
            candidates: [
              'agy-suffixed',
              { harness: 'antigravity', model: 'gemini-4-neon-low' },
              { harness: 'antigravity', model: 'gemini-pro-orchestrator-neon' },
              { harness: 'antigravity', model: 'gemini-4-neon' },
              { harness: 'claude', model: 'sonnet' }
            ],
            effort: 'xhigh'
          },
          position: 0,
          revision: 1,
          createdBy: 'u-1',
          createdAt: '2026-12-31T00:00:00.000Z'
        }
      ],
      teamRules: [],
      profiles: [
        {
          id: 'p-1',
          owner: wsOwner,
          name: 'agy-suffixed',
          harness: 'antigravity',
          model: 'gemini-4-neon-medium',
          revision: 1,
          createdBy: 'u-1',
          createdAt: '2026-12-31T00:00:00.000Z'
        }
      ]
    })

    expect(resolved.candidates?.map(candidate => candidate.choice)).toEqual([
      { harness: 'antigravity', model: 'gemini-4-neon-medium' },
      { harness: 'antigravity', model: 'gemini-4-neon-low' },
      { harness: 'antigravity', model: 'gemini-pro-orchestrator-neon' },
      { harness: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh' },
      { harness: 'claude', model: 'sonnet', effort: 'xhigh' }
    ])
  })

  it('returns only loop/role-scoped rules matching the agent family via scopedAgentRulesForAgent', () => {
    const wsOwner = { workspaceId: 'ws-1' }

    const rules: readonly AgentRule[] = [
      {
        id: 'unscoped',
        owner: wsOwner,
        match: { agent: 'implementer' },
        set: { effort: 'high' },
        position: 0,
        revision: 1,
        createdBy: 'u-1',
        createdAt: '2026-12-31T00:00:00.000Z'
      },
      {
        id: 'scoped-match',
        owner: wsOwner,
        match: { agent: 'implementer', loop: 'build', role: 'coder' },
        set: { effort: 'xhigh' },
        position: 1,
        revision: 1,
        createdBy: 'u-1',
        createdAt: '2026-12-31T00:00:00.000Z'
      },
      {
        id: 'scoped-wildcard',
        owner: wsOwner,
        match: { loop: 'release' },
        set: { effort: 'medium' },
        position: 2,
        revision: 1,
        createdBy: 'u-1',
        createdAt: '2026-12-31T00:00:00.000Z'
      },
      {
        id: 'scoped-other',
        owner: wsOwner,
        match: { agent: 'reviewer', loop: 'review' },
        set: { effort: 'low' },
        position: 3,
        revision: 1,
        createdBy: 'u-1',
        createdAt: '2026-12-31T00:00:00.000Z'
      }
    ]

    expect(
      scopedAgentRulesForAgent(rules, {
        id: 'planned-implementer',
        extendsChain: ['planned-implementer', 'implementer']
      }).map(rule => rule.id)
    ).toEqual(['scoped-match', 'scoped-wildcard'])
  })
})
