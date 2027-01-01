import { describe, expect, it } from 'vitest'
import * as Schema from 'effect/Schema'
import {
  AgentRuleCreate,
  AgentRuleFactPredicate,
  agentRuleClassifierNames,
  agentRuleMatches,
  agentRuleProfileNames,
  agentRuleSkillNames,
  AgentRuleUpdate,
  canonicalAgentRuleMatch,
  classify,
  classifierResultToFactValue,
  formatAgentRuleMatch,
  knownPathSetFact,
  normalizeAgentRuleMatch,
  resolveAgentRules,
  scopedAgentRulesForAgent,
  unknownFact,
  validateAgentRuleFactsAgainstClassifiers,
  type AgentRule,
  type Classifier,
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

  it('validates AgentRuleFactPredicate and semantic Classifier references', () => {
    const decode = Schema.decodeUnknownSync(AgentRuleFactPredicate)

    expect(decode({ fact: 'tag.area', in: ['frontend', 'design'] })).toEqual({
      fact: 'tag.area',
      in: ['frontend', 'design']
    })
    expect(decode({ fact: 'work.diff.lines', gt: 100 })).toEqual({ fact: 'work.diff.lines', gt: 100 })
    expect(decode({ fact: 'tag.labels', hasAny: ['ui'] })).toEqual({ fact: 'tag.labels', hasAny: ['ui'] })
    expect(decode({ fact: 'tag.area', unknown: true })).toEqual({ fact: 'tag.area', unknown: true })

    expect(() => decode({ fact: 'tag.Bad_Name', is: 'x' })).toThrow(/Invalid tag Fact/)
    expect(() => decode({ fact: 'tag.area', lt: 5 })).toThrow(/not supported/)
    expect(() => decode({ fact: 'tag.area', unknown: false })).toThrow(/literal true/)
    expect(() => decode({ fact: 'unknown.fact', is: 'x' })).toThrow(/Unknown Fact/)
    expect(() => decode({ fact: 'step.role', regex: 'foo' })).toThrow(/Unknown operator/)

    expect(
      agentRuleClassifierNames({
        facts: {
          all: [
            { fact: 'tag.area', in: ['frontend'] },
            { not: { fact: 'tag.complexity', is: 'deep' } },
            { fact: 'work.diff.files', gte: 2 }
          ]
        }
      })
    ).toEqual(['area', 'complexity'])

    const classifiers: readonly Pick<Classifier, 'name' | 'description' | 'cardinality' | 'tags'>[] = [
      {
        name: 'area',
        description: 'Work area',
        cardinality: 'one',
        tags: [
          { name: 'frontend', description: 'Frontend UI' },
          { name: 'backend', description: 'Backend services' }
        ]
      },
      {
        name: 'traits',
        description: 'Traits',
        cardinality: 'many',
        tags: [
          { name: 'ui', description: 'User interface' },
          { name: 'security', description: 'Security sensitive' }
        ]
      }
    ]

    expect(validateAgentRuleFactsAgainstClassifiers({ fact: 'tag.area', is: 'frontend' }, classifiers)).toBeUndefined()
    expect(
      validateAgentRuleFactsAgainstClassifiers({ fact: 'tag.area', in: ['frontend', 'backend'] }, classifiers)
    ).toBeUndefined()
    expect(validateAgentRuleFactsAgainstClassifiers({ fact: 'tag.traits', has: 'ui' }, classifiers)).toBeUndefined()
    expect(validateAgentRuleFactsAgainstClassifiers({ fact: 'tag.missing', is: 'x' }, classifiers)).toContain(
      'Unknown Fact "tag.missing"'
    )
    expect(validateAgentRuleFactsAgainstClassifiers({ fact: 'tag.area', is: 'mobile' }, classifiers)).toContain(
      'frontend, backend'
    )
    expect(validateAgentRuleFactsAgainstClassifiers({ fact: 'tag.area', has: 'frontend' }, classifiers)).toContain(
      'not supported'
    )
    expect(validateAgentRuleFactsAgainstClassifiers({ fact: 'tag.traits', is: 'ui' }, classifiers)).toContain(
      'not supported'
    )
    expect(validateAgentRuleFactsAgainstClassifiers({ fact: 'tag.traits', has: 'perf' }, classifiers)).toContain(
      'unknown tag "perf"'
    )
  })

  it('canonicalizes and formats matches including predicates regardless of key order', () => {
    const a = { facts: { in: ['frontend', 'design'], fact: 'tag.area' } as const }
    const b = { facts: { fact: 'tag.area', in: ['frontend', 'design'] } as const }

    expect(canonicalAgentRuleMatch(a)).toBe(canonicalAgentRuleMatch(b))
    expect(formatAgentRuleMatch({ facts: { fact: 'tag.area', is: 'frontend' } })).toBe(
      'when {"fact":"tag.area","is":"frontend"}'
    )
    expect(formatAgentRuleMatch({ agent: 'reviewer', facts: { fact: 'tag.area', is: 'backend' } })).toBe(
      'agent=reviewer when {"fact":"tag.area","is":"backend"}'
    )
  })

  it('applies ADR-0145 resolution order: WS unconditional, WS conditional, Team unconditional, Team conditional', () => {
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
        id: 'p-ws-uncond',
        owner: wsOwner,
        name: 'ws-uncond',
        harness: 'pi',
        model: 'm1',
        revision: 1,
        createdBy: 'u-1',
        createdAt: '2026-12-31T00:00:00.000Z'
      },
      {
        id: 'p-ws-cond',
        owner: wsOwner,
        name: 'ws-cond',
        harness: 'claude',
        model: 'm2',
        revision: 1,
        createdBy: 'u-1',
        createdAt: '2026-12-31T00:00:00.000Z'
      },
      {
        id: 'p-team-uncond',
        owner: teamOwner,
        name: 'team-uncond',
        harness: 'codex',
        model: 'm3',
        revision: 1,
        createdBy: 'u-1',
        createdAt: '2026-12-31T00:00:00.000Z'
      },
      {
        id: 'p-team-cond',
        owner: teamOwner,
        name: 'team-cond',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        revision: 1,
        createdBy: 'u-1',
        createdAt: '2026-12-31T00:00:00.000Z'
      }
    ]

    // Intentionally place conditional rules at position 0 (before unconditional rules at position 1).
    const workspaceRules: readonly AgentRule[] = [
      makeRule({
        id: 'ws-cond',
        owner: wsOwner,
        position: 0,
        match: { facts: { fact: 'tag.area', is: 'backend' } },
        set: { candidates: ['ws-cond'], effort: 'medium' }
      }),
      makeRule({
        id: 'ws-uncond',
        owner: wsOwner,
        position: 1,
        match: {},
        set: { candidates: ['ws-uncond'], effort: 'low' }
      }),
      makeRule({
        id: 'ws-miss',
        owner: wsOwner,
        position: 2,
        match: { facts: { fact: 'work.diff.lines', gt: 1000 } },
        set: { effort: 'xhigh' }
      })
    ]

    const teamRules: readonly AgentRule[] = [
      makeRule({
        id: 'team-cond',
        owner: teamOwner,
        position: 0,
        match: { facts: { fact: 'tag.area', is: 'backend' } },
        set: { candidates: ['team-cond'] }
      }),
      makeRule({
        id: 'team-uncond',
        owner: teamOwner,
        position: 1,
        match: {},
        set: { candidates: ['team-uncond'], effort: 'high' }
      })
    ]

    const resolved = resolveAgentRules({
      target: { agent: { id: 'implementer', extendsChain: ['implementer'] }, loop: 'build', role: 'coder' },
      workspaceRules,
      teamRules,
      profiles,
      facts: {
        'tag.area': { status: 'known', value: 'backend' },
        'work.diff.lines': unknownFact
      }
    })

    // Exact application order: ws-uncond -> ws-cond -> team-uncond -> team-cond
    expect(resolved.rules.map(rule => rule.ruleId)).toEqual(['ws-uncond', 'ws-cond', 'team-uncond', 'team-cond'])
    expect(resolved.candidatesRule?.ruleId).toBe('team-cond')
    expect(resolved.candidates?.[0]?.choice).toEqual({
      harness: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'high'
    })
    expect(resolved.effort).toBe('high')
    expect(resolved.effortRule?.ruleId).toBe('team-uncond')
    expect(resolved.hasConditionalRules).toBe(true)
    expect(resolved.evaluatedRules.map(rule => ({ id: rule.ruleId, matched: rule.matched }))).toEqual([
      { id: 'ws-uncond', matched: undefined },
      { id: 'ws-cond', matched: true },
      { id: 'ws-miss', matched: false },
      { id: 'team-uncond', matched: undefined },
      { id: 'team-cond', matched: true }
    ])
    expect(resolved.readFacts).toEqual({
      'tag.area': { status: 'known', value: 'backend' },
      'work.diff.lines': { status: 'unknown' }
    })

    // Without a Fact snapshot, conditional rules are skipped and only unconditional rules apply.
    const staticOnly = resolveAgentRules({
      target: { agent: { id: 'implementer', extendsChain: ['implementer'] } },
      workspaceRules,
      teamRules,
      profiles
    })

    expect(staticOnly.rules.map(rule => rule.ruleId)).toEqual(['ws-uncond', 'team-uncond'])
    expect(staticOnly.hasConditionalRules).toBe(false)
    expect(staticOnly.candidatesRule?.ruleId).toBe('team-uncond')
  })

  it('routes the worked case: Workspace area Classifier + two agent-less conditional rules', () => {
    const wsOwner = { workspaceId: 'ws-1' }

    const areaClassifier: Classifier = {
      id: 'clf-area',
      owner: wsOwner,
      name: 'area',
      description: 'Area of the repository',
      cardinality: 'one',
      tags: [
        { name: 'frontend', description: 'UI' },
        { name: 'design', description: 'Design system' },
        { name: 'backend', description: 'API and domain' },
        { name: 'systems', description: 'Runtime' },
        { name: 'devops', description: 'Infra' }
      ],
      stages: [
        { kind: 'human' },
        {
          kind: 'static',
          entries: [
            { when: { fact: 'work.paths.planned', matchesAny: ['apps/web/**'] }, tags: ['frontend'] },
            { when: { fact: 'work.paths.planned', matchesAny: ['apps/api/**'] }, tags: ['backend'] }
          ]
        }
      ],
      revision: 3,
      createdBy: 'u-1',
      createdAt: '2026-12-31T00:00:00.000Z'
    }

    const profiles: readonly ModelProfile[] = [
      {
        id: 'p-opus',
        owner: wsOwner,
        name: 'opus',
        harness: 'claude',
        model: 'opus',
        revision: 1,
        createdBy: 'u-1',
        createdAt: '2026-12-31T00:00:00.000Z'
      },
      {
        id: 'p-neon',
        owner: wsOwner,
        name: 'neon',
        harness: 'antigravity',
        model: 'gemini-4-neon',
        revision: 1,
        createdBy: 'u-1',
        createdAt: '2026-12-31T00:00:00.000Z'
      }
    ]

    const rules: readonly AgentRule[] = [
      {
        id: 'rule-fe',
        owner: wsOwner,
        match: { facts: { fact: 'tag.area', in: ['frontend', 'design'] } },
        set: { candidates: ['opus'] },
        position: 0,
        revision: 1,
        flags: [],
        createdBy: 'u-1',
        createdAt: '2026-12-31T00:00:00.000Z'
      },
      {
        id: 'rule-be',
        owner: wsOwner,
        match: { facts: { fact: 'tag.area', in: ['backend', 'systems', 'devops'] } },
        set: { candidates: ['neon'] },
        position: 1,
        revision: 1,
        flags: [],
        createdBy: 'u-1',
        createdAt: '2026-12-31T00:00:00.000Z'
      }
    ]

    const routeFor = (plannedPaths: readonly string[], agentId: string, loop: string) => {
      const baseFacts = { 'work.paths.planned': knownPathSetFact(plannedPaths) }
      const classified = classify(areaClassifier, baseFacts)

      return resolveAgentRules({
        target: { agent: { id: agentId, extendsChain: [agentId] }, loop },
        workspaceRules: rules,
        teamRules: [],
        profiles,
        facts: { ...baseFacts, 'tag.area': classifierResultToFactValue(classified) }
      })
    }

    const fe = routeFor(['apps/web/app/pages/index.vue'], 'planned-implementer', 'build')

    expect(fe.candidates?.map(c => c.choice)).toEqual([{ harness: 'claude', model: 'opus' }])
    expect(fe.evaluatedRules.map(r => ({ id: r.ruleId, matched: r.matched }))).toEqual([
      { id: 'rule-fe', matched: true },
      { id: 'rule-be', matched: false }
    ])

    const be = routeFor(['apps/api/src/routes/agent-rules.ts'], 'code-reviewer', 'review')

    expect(be.candidates?.map(c => c.choice)).toEqual([{ harness: 'antigravity', model: 'gemini-4-neon' }])
    expect(be.evaluatedRules.map(r => ({ id: r.ruleId, matched: r.matched }))).toEqual([
      { id: 'rule-fe', matched: false },
      { id: 'rule-be', matched: true }
    ])
  })

  it('skips rules reading tag.* Facts when skipTagFacts is true and records skippedReason', () => {
    const wsOwner = { workspaceId: 'ws-1' } as const

    const resolved = resolveAgentRules({
      target: { agent: { id: 'classifier', extendsChain: ['classifier'] }, role: 'judge', loop: 'build' },
      workspaceRules: [
        {
          id: 'tag-rule',
          owner: wsOwner,
          match: { agent: 'classifier', facts: { fact: 'tag.area', is: 'frontend' } },
          set: { effort: 'high' },
          position: 0,
          revision: 1,
          flags: [],
          createdBy: 'u-1',
          createdAt: '2026-12-31T00:00:00.000Z'
        },
        {
          id: 'uncond-rule',
          owner: wsOwner,
          match: { agent: 'classifier' },
          set: { effort: 'low' },
          position: 1,
          revision: 1,
          flags: [],
          createdBy: 'u-1',
          createdAt: '2026-12-31T00:00:00.000Z'
        }
      ],
      teamRules: [],
      profiles: [],
      facts: { 'tag.area': { status: 'known', value: 'frontend' } },
      skipTagFacts: true
    })

    expect(resolved.effort).toBe('low')
    expect(resolved.hasConditionalRules).toBe(true)
    expect(resolved.evaluatedRules).toEqual([
      { ruleId: 'uncond-rule', revision: 1, owner: wsOwner, fields: ['effort'] },
      {
        ruleId: 'tag-rule',
        revision: 1,
        owner: wsOwner,
        fields: [],
        matched: false,
        skippedReason: 'tag_fact_for_classifier'
      }
    ])
  })
})
