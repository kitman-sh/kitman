import { describe, expect, it } from 'vitest'
import * as Schema from 'effect/Schema'
import {
  AgentRuleCreate,
  agentRuleMatches,
  agentRuleProfileNames,
  agentRuleSkillNames,
  AgentRuleUpdate,
  canonicalAgentRuleMatch,
  formatAgentRuleMatch,
  normalizeAgentRuleMatch,
  resolveAgentRules,
  scopedAgentRulesForAgent,
  type AgentRule,
  type ModelProfile
} from './index'
import {
  applyAgentRuleInstructionPatches,
  applyAgentRuleSkillsPatch,
  computeAgentRuleFlags,
  formatAgentRuleFlags
} from './agent-rule'
import { guard } from './schema'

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
      flags: [],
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
        source: { kind: 'profile', profileId: 'prof-opus-team', revision: 4 },
        effortSource: 'effort_rule'
      },
      {
        choice: { harness: 'codex', model: 'gpt-6.2-sol', effort: 'low' },
        source: { kind: 'profile', profileId: 'prof-sol-ws', revision: 2 },
        effortSource: 'candidate'
      },
      {
        choice: { harness: 'pi', model: 'm-1', effort: 'xhigh' },
        source: { kind: 'agent_rule', ruleId: 'ws-2', revision: 3 },
        effortSource: 'effort_rule'
      },
      {
        choice: { harness: 'codex', model: 'm-2', effort: 'medium' },
        source: { kind: 'agent_rule', ruleId: 'ws-2', revision: 3 },
        effortSource: 'candidate'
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
          flags: [],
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
        source: { kind: 'agent_rule', ruleId: 'r-1', revision: 1 },
        effortSource: 'base'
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
          flags: [],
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
        flags: [],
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
        flags: [],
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
        flags: [],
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
        flags: [],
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

  it('extracts unique referenced skill names from set.skills', () => {
    expect(agentRuleSkillNames({ skills: { add: ['tdd', 'research'], remove: ['research', 'legacy'] } })).toEqual([
      'tdd',
      'research',
      'legacy'
    ])
    expect(agentRuleSkillNames({ effort: 'high' })).toEqual([])
  })

  it('applies skills add/remove in resolution order and lists skills in fields only when changed', () => {
    const wsOwner = { workspaceId: 'ws-1' }
    const teamOwner = { workspaceId: 'ws-1', teamId: 'team-1' }

    const makeRule = (
      overrides: Partial<AgentRule> & Pick<AgentRule, 'id' | 'owner' | 'match' | 'set'>
    ): AgentRule => ({
      position: 0,
      revision: 1,
      flags: [],
      createdBy: 'u-1',
      createdAt: '2026-12-31T00:00:00.000Z',
      ...overrides
    })

    const resolved = resolveAgentRules({
      target: { agent: { id: 'coder', extendsChain: ['coder'] } },
      workspaceRules: [
        makeRule({
          id: 'ws-noop-add',
          owner: wsOwner,
          position: 0,
          match: {},
          set: { skills: { add: ['base'] } }
        }),
        makeRule({
          id: 'ws-add-remove',
          owner: wsOwner,
          position: 1,
          match: {},
          set: { skills: { add: ['ws-skill'], remove: ['old'] } }
        }),
        makeRule({
          id: 'ws-dup-add',
          owner: wsOwner,
          position: 2,
          match: {},
          set: { effort: 'high', skills: { add: ['ws-skill'] } }
        })
      ],
      teamRules: [
        makeRule({
          id: 'team-override',
          owner: teamOwner,
          position: 0,
          match: {},
          set: { skills: { add: ['team-skill'], remove: ['base'] } }
        })
      ],
      profiles: [],
      baseSkills: ['base', 'old']
    })

    expect(resolved.skills).toEqual(['ws-skill', 'team-skill'])
    expect(resolved.rules).toEqual([
      { ruleId: 'ws-add-remove', revision: 1, owner: wsOwner, fields: ['skills'] },
      { ruleId: 'ws-dup-add', revision: 1, owner: wsOwner, fields: ['effort'] },
      { ruleId: 'team-override', revision: 1, owner: teamOwner, fields: ['skills'] }
    ])

    const emptyRemove = resolveAgentRules({
      target: { agent: { id: 'coder', extendsChain: ['coder'] } },
      workspaceRules: [
        makeRule({
          id: 'ws-remove-absent',
          owner: wsOwner,
          match: {},
          set: { skills: { remove: ['missing'] } }
        })
      ],
      teamRules: [],
      profiles: []
    })

    expect(emptyRemove.skills).toBeUndefined()
    expect(emptyRemove.rules).toEqual([])
  })

  it('keeps undefined skills and reports unchanged when add and remove cancel out in one rule', () => {
    expect(applyAgentRuleSkillsPatch(undefined, { add: ['a'], remove: ['a'] })).toEqual({
      skills: undefined,
      changed: false
    })
    expect(applyAgentRuleSkillsPatch([], { add: ['a'], remove: ['a'] })).toEqual({
      skills: [],
      changed: false
    })
    expect(applyAgentRuleSkillsPatch(['a'], { remove: ['a'] })).toEqual({
      skills: [],
      changed: true
    })
  })

  it('keeps instruction patches scoped to their section and ignores headings inside fenced code blocks', () => {
    // (a) ## Summary inside a fenced code block in a replace patch does NOT destroy the real ## Summary.
    const fencedReplace = applyAgentRuleInstructionPatches('## Examples\n\nOld.\n\n## Summary\n\nReal summary.', [
      {
        section: '## Examples',
        mode: 'replace',
        text: 'Use:\n\n```markdown\n## Summary\n\nFake summary inside code block.\n```'
      }
    ])

    expect(fencedReplace).toEqual({
      changed: true,
      instructions:
        '## Examples\n\nUse:\n\n```markdown\n## Summary\n\nFake summary inside code block.\n```\n\n## Summary\n\nReal summary.'
    })

    // (b) ## Summary inside a fenced code block in the parent does NOT get appended to.
    const fencedParent = applyAgentRuleInstructionPatches(
      '## Examples\n\n~~~markdown\n## Summary\n\nFake.\n~~~\n\n## Summary\n\nReal.',
      [{ section: '## Summary', mode: 'append', text: 'Appended.' }]
    )

    expect(fencedParent).toEqual({
      changed: true,
      instructions: '## Examples\n\n~~~markdown\n## Summary\n\nFake.\n~~~\n\n## Summary\n\nReal.\n\nAppended.'
    })

    // (c) An unfenced ## Other inside patch.text stays inside patch.section.
    const unfencedHeading = applyAgentRuleInstructionPatches('## Examples\n\nOld.\n\n## Other\n\nReal other.', [
      { section: '## Examples', mode: 'replace', text: 'Intro.\n\n## Other\n\nInline heading in examples.' }
    ])

    expect(unfencedHeading).toEqual({
      changed: true,
      instructions: '## Examples\n\nIntro.\n\n## Other\n\nInline heading in examples.\n\n## Other\n\nReal other.'
    })

    // Empty/whitespace-only append does not normalize CRLF or single-newline separators.
    expect(
      applyAgentRuleInstructionPatches('## Rules\r\n\r\nBase.', [{ section: '## Rules', mode: 'append', text: '' }])
    ).toEqual({ instructions: '## Rules\r\n\r\nBase.', changed: false })
    expect(
      applyAgentRuleInstructionPatches('## Rules\nBase.', [{ section: '## Rules', mode: 'append', text: '   \n  ' }])
    ).toEqual({ instructions: '## Rules\nBase.', changed: false })
  })

  it('applies instruction patches in rule and list order across append and replace modes', () => {
    const wsOwner = { workspaceId: 'ws-1' }
    const teamOwner = { workspaceId: 'ws-1', teamId: 'team-1' }

    const makeRule = (
      overrides: Partial<AgentRule> & Pick<AgentRule, 'id' | 'owner' | 'match' | 'set'>
    ): AgentRule => ({
      position: 0,
      revision: 1,
      flags: [],
      createdBy: 'u-1',
      createdAt: '2026-12-31T00:00:00.000Z',
      ...overrides
    })

    const resolved = resolveAgentRules({
      target: { agent: { id: 'reviewer', extendsChain: ['reviewer'] } },
      workspaceRules: [
        makeRule({
          id: 'ws-1',
          owner: wsOwner,
          position: 0,
          match: {},
          set: {
            instructions: [
              { section: '## Findings', mode: 'append', text: 'WS finding rule 1.' },
              { section: '## Style', mode: 'append', text: 'Prefer clarity.' }
            ]
          }
        }),
        makeRule({
          id: 'ws-2',
          owner: wsOwner,
          position: 1,
          match: {},
          set: {
            instructions: [
              { section: '## Findings', mode: 'append', text: 'WS finding rule 2.' },
              { section: '## Notes', mode: 'replace', text: 'Initial notes.' }
            ]
          }
        })
      ],
      teamRules: [
        makeRule({
          id: 'team-replace-findings',
          owner: teamOwner,
          position: 0,
          match: {},
          set: {
            instructions: [
              { section: '## Findings', mode: 'replace', text: 'Team replaces all findings.' },
              { section: '## Findings', mode: 'append', text: 'Team adds after replace.' }
            ]
          }
        }),
        makeRule({
          id: 'team-noop',
          owner: teamOwner,
          position: 1,
          match: {},
          set: {
            instructions: [{ section: '## Style', mode: 'replace', text: 'Prefer clarity.' }]
          }
        })
      ],
      profiles: [],
      baseInstructions: 'Base intro.\n\n## Findings\n\nBase finding.'
    })

    expect(resolved.instructions).toBe(
      [
        'Base intro.',
        '## Findings\n\nTeam replaces all findings.\n\nTeam adds after replace.',
        '## Style\n\nPrefer clarity.',
        '## Notes\n\nInitial notes.'
      ].join('\n\n')
    )
    expect(resolved.rules).toEqual([
      { ruleId: 'ws-1', revision: 1, owner: wsOwner, fields: ['instructions'] },
      { ruleId: 'ws-2', revision: 1, owner: wsOwner, fields: ['instructions'] },
      { ruleId: 'team-replace-findings', revision: 1, owner: teamOwner, fields: ['instructions'] }
    ])
  })

  it('refuses security fields (network, sandbox, tools) in AgentRuleCreate and AgentRuleUpdate schemas', () => {
    const isCreate = guard(AgentRuleCreate)
    const isUpdate = guard(AgentRuleUpdate)

    expect(isCreate({ match: { agent: 'coder' }, set: { network: 'open' } })).toBe(false)
    expect(isCreate({ match: { agent: 'coder' }, set: { sandbox: 'docker' } })).toBe(false)
    expect(isCreate({ match: { agent: 'coder' }, set: { tools: ['web'] } })).toBe(false)
    expect(isUpdate({ set: { network: 'open' } })).toBe(false)
    expect(isUpdate({ set: { sandbox: null } })).toBe(false)
    expect(isUpdate({ set: { tools: [] } })).toBe(false)

    expect(
      Schema.decodeUnknownExit(AgentRuleCreate)(
        { match: { agent: 'coder' }, set: { network: 'open' } },
        { onExcessProperty: 'error' }
      )._tag
    ).toBe('Failure')

    expect(
      isCreate({
        match: { agent: 'coder' },
        set: {
          skills: { add: ['tdd'], remove: ['legacy'] },
          instructions: [{ section: '## House rules', mode: 'append', text: 'Keep changes small.' }]
        }
      })
    ).toBe(true)
  })

  it('computes agent_missing and skill_missing flags, preserves since timestamps, and detects newlyFlagged', () => {
    const t1 = new Date('2026-12-31T10:00:00.000Z')
    const t2 = new Date('2026-12-31T11:00:00.000Z')
    const t3 = new Date('2026-12-31T12:00:00.000Z')

    const first = computeAgentRuleFlags({
      match: { agent: ['coder', 'reviewer'] },
      set: { skills: { add: ['tdd'], remove: ['legacy'] } },
      existing: [],
      providedAgents: new Set(['reviewer']),
      providedSkills: new Set(['tdd']),
      now: t1
    })

    expect(first).toEqual({
      changed: true,
      newlyFlagged: true,
      flags: [
        { kind: 'agent_missing', name: 'coder', since: t1.toISOString() },
        { kind: 'skill_missing', name: 'legacy', since: t1.toISOString() }
      ]
    })
    expect(formatAgentRuleFlags(first.flags)).toBe('agent_missing: coder, skill_missing: legacy')

    const repeated = computeAgentRuleFlags({
      match: { agent: ['coder', 'reviewer'] },
      set: { skills: { add: ['tdd'], remove: ['legacy'] } },
      existing: first.flags,
      providedAgents: new Set(['reviewer']),
      providedSkills: new Set(['tdd']),
      now: t2
    })

    expect(repeated).toEqual({
      changed: false,
      newlyFlagged: false,
      flags: first.flags
    })

    const partial = computeAgentRuleFlags({
      match: { agent: ['coder', 'reviewer'] },
      set: { skills: { add: ['tdd'], remove: ['legacy'] } },
      existing: first.flags,
      providedAgents: new Set(['coder', 'reviewer']),
      providedSkills: new Set(['tdd']),
      now: t2
    })

    expect(partial).toEqual({
      changed: true,
      newlyFlagged: false,
      flags: [{ kind: 'skill_missing', name: 'legacy', since: t1.toISOString() }]
    })

    const cleared = computeAgentRuleFlags({
      match: { agent: ['coder', 'reviewer'] },
      set: { skills: { add: ['tdd'], remove: ['legacy'] } },
      existing: partial.flags,
      providedAgents: new Set(['coder', 'reviewer']),
      providedSkills: new Set(['tdd', 'legacy']),
      now: t3
    })

    expect(cleared).toEqual({
      changed: true,
      newlyFlagged: false,
      flags: []
    })

    const reflagged = computeAgentRuleFlags({
      match: { agent: ['coder', 'reviewer'] },
      set: { skills: { add: ['tdd'], remove: ['legacy'] } },
      existing: cleared.flags,
      providedAgents: new Set(['reviewer']),
      providedSkills: new Set(['tdd', 'legacy']),
      now: t3
    })

    expect(reflagged).toEqual({
      changed: true,
      newlyFlagged: true,
      flags: [{ kind: 'agent_missing', name: 'coder', since: t3.toISOString() }]
    })
  })

  it('skips missing skills while still applying effort and valid skills, and records skippedSkills', () => {
    const wsOwner = { workspaceId: 'ws-1' }

    const resolved = resolveAgentRules({
      target: { agent: { id: 'coder', extendsChain: ['coder'] } },
      workspaceRules: [
        {
          id: 'r-flagged',
          owner: wsOwner,
          match: {},
          set: {
            effort: 'xhigh',
            skills: { add: ['valid', 'gone-add'], remove: ['gone-remove'] }
          },
          position: 0,
          revision: 1,
          flags: [{ kind: 'skill_missing', name: 'gone-add', since: '2026-12-31T00:00:00.000Z' }],
          createdBy: 'u-1',
          createdAt: '2026-12-31T00:00:00.000Z'
        },
        {
          id: 'r-only-missing-skill',
          owner: wsOwner,
          match: {},
          set: { skills: { add: ['still-missing'] } },
          position: 1,
          revision: 2,
          flags: [{ kind: 'skill_missing', name: 'still-missing', since: '2026-12-31T00:00:00.000Z' }],
          createdBy: 'u-1',
          createdAt: '2026-12-31T00:00:00.000Z'
        }
      ],
      teamRules: [],
      profiles: [],
      baseSkills: ['base'],
      providedSkills: new Set(['base', 'valid'])
    })

    expect(resolved.effort).toBe('xhigh')
    expect(resolved.skills).toEqual(['base', 'valid'])
    expect(resolved.rules).toEqual([
      {
        ruleId: 'r-flagged',
        revision: 1,
        owner: wsOwner,
        fields: ['effort', 'skills'],
        skippedSkills: ['gone-add', 'gone-remove']
      },
      {
        ruleId: 'r-only-missing-skill',
        revision: 2,
        owner: wsOwner,
        fields: [],
        skippedSkills: ['still-missing']
      }
    ])
  })

  it('tracks effortSource for candidate, effort rule, and base effort', () => {
    const wsOwner = { workspaceId: 'ws-1' }

    const resolved = resolveAgentRules({
      target: { agent: { id: 'reviewer', extendsChain: ['reviewer'] } },
      workspaceRules: [
        {
          id: 'r-cand',
          owner: wsOwner,
          match: { agent: 'reviewer' },
          set: { candidates: ['no-effort', 'with-effort'] },
          position: 0,
          revision: 1,
          flags: [],
          createdBy: 'u-1',
          createdAt: '2026-12-31T00:00:00.000Z'
        },
        {
          id: 'r-effort',
          owner: wsOwner,
          match: { agent: 'reviewer' },
          set: { effort: 'xhigh' },
          position: 1,
          revision: 1,
          flags: [],
          createdBy: 'u-1',
          createdAt: '2026-12-31T00:00:00.000Z'
        }
      ],
      teamRules: [],
      profiles: [
        {
          id: 'p-1',
          owner: wsOwner,
          name: 'no-effort',
          harness: 'claude',
          model: 'sonnet',
          revision: 1,
          createdBy: 'u-1',
          createdAt: '2026-12-31T00:00:00.000Z'
        },
        {
          id: 'p-2',
          owner: wsOwner,
          name: 'with-effort',
          harness: 'claude',
          model: 'opus',
          effort: 'high',
          revision: 1,
          createdBy: 'u-1',
          createdAt: '2026-12-31T00:00:00.000Z'
        }
      ],
      baseEffort: 'low'
    })

    expect(resolved.candidates?.[0]?.effortSource).toBe('effort_rule')
    expect(resolved.candidates?.[1]?.effortSource).toBe('candidate')
  })
})
