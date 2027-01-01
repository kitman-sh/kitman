import { describe, expect, test } from '@effect/vitest'
import * as Schema from 'effect/Schema'
import { ChoiceRecord } from './choice-record'
import {
  choiceExplanationClassifierKey,
  choiceExplanationRuleKey,
  choiceSourceWords,
  explainChoiceRecord
} from './choice-explanation'
import { knownIntFact, knownPathSetFact, knownStringFact, unknownFact } from './facts'

const baseRecord: ChoiceRecord = {
  version: 1,
  agent: {
    id: 'code-reviewer',
    kit: '@kitman-sh/software-engineering',
    kitVersion: '1.2.3',
    extendsChain: ['code-reviewer', 'reviewer']
  },
  candidates: [
    {
      harness: 'codex',
      model: 'gpt-6.3-astra',
      effort: 'high',
      source: {
        kind: 'kit_agent',
        kit: '@kitman-sh/software-engineering',
        agent: 'code-reviewer',
        fields: { harness: 'reviewer', model: 'code-reviewer', effort: 'reviewer' }
      }
    },
    {
      harness: 'claude',
      model: 'sonnet',
      source: {
        kind: 'kit_fallback',
        kit: '@kitman-sh/software-engineering',
        agent: 'reviewer',
        index: 0
      }
    },
    {
      harness: 'claude',
      model: 'opus',
      source: {
        kind: 'model_routing',
        source: 'workspace-override',
        role: 'reviewer',
        domain: 'backend',
        posture: 'best'
      }
    },
    {
      harness: 'antigravity',
      model: 'gemini-4-neon',
      source: { kind: 'run_override' }
    },
    {
      harness: 'pi',
      model: 'custom-model',
      source: { kind: 'unknown' }
    }
  ],
  claim: {
    chosenIndex: 1,
    chosen: {
      harness: 'claude',
      model: 'sonnet',
      effort: 'medium',
      effortIgnored: true,
      launchedModelId: 'claude-sonnet-5-5'
    },
    skipped: [
      {
        harness: 'codex',
        model: 'gpt-6.3-astra',
        effort: 'high',
        reason: 'out_of_quota',
        until: '2026-12-30T21:00:00.000Z'
      },
      {
        reason: 'not_on_runner'
      }
    ],
    runnerId: 'runner-1',
    claimedAt: '2026-12-30T19:00:00.000Z'
  }
}

describe('choiceSourceWords', () => {
  test('renders every known ChoiceSource variant in clear human words', () => {
    expect(
      choiceSourceWords({
        kind: 'kit_agent',
        kit: 'my-kit',
        agent: 'builder',
        fields: { harness: 'base', model: 'builder' }
      })
    ).toBe('Kit my-kit, agent builder (harness from base, model from builder)')

    expect(
      choiceSourceWords({
        kind: 'kit_agent',
        kit: 'my-kit',
        agent: 'builder',
        fields: {}
      })
    ).toBe('Kit my-kit, agent builder')

    expect(
      choiceSourceWords({
        kind: 'kit_fallback',
        kit: 'my-kit',
        agent: 'builder',
        index: 1
      })
    ).toBe('Kit my-kit, fallback #2 of agent builder')

    expect(
      choiceSourceWords({
        kind: 'model_routing',
        source: 'auto',
        role: 'implementer',
        domain: 'frontend',
        posture: 'balanced'
      })
    ).toBe('Model routing (automatic routing): role implementer, domain frontend, posture balanced')

    expect(
      choiceSourceWords({
        kind: 'model_routing',
        source: 'step-override',
        role: 'planner',
        domain: 'general',
        posture: 'best'
      })
    ).toBe('Model routing (step override): role planner, domain general, posture best')

    expect(
      choiceSourceWords({
        kind: 'model_routing',
        source: 'workspace-override',
        role: 'reviewer',
        domain: 'backend',
        posture: 'budget'
      })
    ).toBe('Model routing (Workspace override): role reviewer, domain backend, posture budget')

    expect(
      choiceSourceWords({
        kind: 'model_routing',
        source: 'kit-pin',
        role: 'writer',
        domain: 'design',
        posture: 'best'
      })
    ).toBe('Model routing (Kit pin): role writer, domain design, posture best')

    expect(
      choiceSourceWords({
        kind: 'model_routing',
        source: 'default',
        role: 'general',
        domain: 'general',
        posture: 'balanced'
      })
    ).toBe('Model routing (default routing): role general, domain general, posture balanced')

    expect(choiceSourceWords({ kind: 'run_override' })).toBe('Run override')
    expect(choiceSourceWords({ kind: 'agent_rule', ruleId: 'rule-9', revision: 2 })).toBe('Agent Rule rule-9 (rev 2)')
    expect(choiceSourceWords({ kind: 'profile', profileId: 'prof-4', revision: 5 })).toBe(
      'Model Profile prof-4 (rev 5)'
    )
    expect(choiceSourceWords({ kind: 'unknown' })).toBe('Unknown source')
  })
})

describe('explainChoiceRecord', () => {
  test('returns a no_record section for attempts before Choice Records', () => {
    expect(explainChoiceRecord({ record: null })).toEqual({
      sections: [
        {
          kind: 'no_record',
          title: 'No Choice Record',
          items: [{ label: 'This attempt ran before Choice Records were recorded.' }]
        }
      ]
    })

    expect(explainChoiceRecord({ record: null, reportedModel: 'claude-sonnet-5-5' }).sections).toEqual([
      {
        kind: 'no_record',
        title: 'No Choice Record',
        items: [
          { label: 'This attempt ran before Choice Records were recorded.' },
          { label: 'Reported model', detail: 'claude-sonnet-5-5' }
        ]
      }
    ])
  })

  test('returns launched, candidates and skipped sections with launchedModelId and reportedModel', () => {
    const explanation = explainChoiceRecord({
      record: baseRecord,
      reportedModel: 'claude-sonnet-5-5-20261201'
    })

    expect(explanation.sections.map(section => section.kind)).toEqual(['launched', 'candidates', 'skipped'])

    expect(explanation.sections[0]).toEqual({
      kind: 'launched',
      title: 'Launched',
      items: [
        { label: 'claude · sonnet · medium effort', detail: 'effort ignored by this Harness' },
        { label: 'Launched model id', detail: 'claude-sonnet-5-5' },
        { label: 'Reported model', detail: 'claude-sonnet-5-5-20261201' }
      ]
    })

    expect(explanation.sections[1]?.items).toEqual([
      {
        label: '1. codex · gpt-6.3-astra · high effort',
        detail:
          'Kit @kitman-sh/software-engineering, agent code-reviewer (harness from reviewer, model from code-reviewer, effort from reviewer)'
      },
      {
        label: '2. claude · sonnet',
        detail: 'Kit @kitman-sh/software-engineering, fallback #1 of agent reviewer'
      },
      {
        label: '3. claude · opus',
        detail: 'Model routing (Workspace override): role reviewer, domain backend, posture best'
      },
      {
        label: '4. antigravity · gemini-4-neon',
        detail: 'Run override'
      },
      {
        label: '5. pi · custom-model',
        detail: 'Unknown source'
      }
    ])

    expect(explanation.sections[2]).toEqual({
      kind: 'skipped',
      title: 'Skipped',
      items: [
        {
          label: 'codex · gpt-6.3-astra · high effort',
          detail: 'out of quota (until 2026-12-30T21:00:00.000Z)'
        },
        {
          label: 'default Harness · default model',
          detail: 'not on this Runner'
        }
      ]
    })
  })

  test('omits Launched model id and Reported model when they match chosen model and omits skipped when none were skipped', () => {
    const record: ChoiceRecord = {
      version: 1,
      agent: baseRecord.agent,
      candidates: [
        {
          harness: 'claude',
          model: 'opus',
          source: { kind: 'run_override' }
        }
      ],
      claim: {
        chosenIndex: 0,
        chosen: { harness: 'claude', model: 'opus', launchedModelId: 'opus' },
        skipped: [],
        runnerId: 'runner-1',
        claimedAt: '2026-12-30T19:00:00.000Z'
      }
    }

    const explanation = explainChoiceRecord({ record, reportedModel: 'opus' })

    expect(explanation.sections.map(section => section.kind)).toEqual(['launched', 'candidates'])
    expect(explanation.sections[0]?.items).toEqual([{ label: 'claude · opus' }])
  })

  test('omits launched and skipped for an unclaimed Choice Record', () => {
    const record: ChoiceRecord = {
      version: 1,
      agent: baseRecord.agent,
      candidates: [
        {
          harness: 'claude',
          model: 'opus',
          source: { kind: 'run_override' }
        }
      ]
    }

    const explanation = explainChoiceRecord({ record })

    expect(explanation.sections.map(section => section.kind)).toEqual(['candidates'])
  })

  test('renders a Rules and Profiles section when rules or profiles are recorded', () => {
    const record: ChoiceRecord = {
      version: 1,
      agent: baseRecord.agent,
      candidates: [
        {
          harness: 'claude',
          model: 'opus',
          effort: 'high',
          source: { kind: 'profile', profileId: 'prof-1', revision: 3 }
        },
        {
          harness: 'codex',
          model: 'gpt-6.3-astra',
          effort: 'high',
          source: { kind: 'agent_rule', ruleId: 'rule-2', revision: 1 }
        }
      ],
      rules: [
        {
          ruleId: 'rule-1',
          revision: 2,
          owner: { workspaceId: 'ws-1' },
          fields: ['effort']
        },
        {
          ruleId: 'rule-2',
          revision: 1,
          owner: { workspaceId: 'ws-1', teamId: 'team-1' },
          fields: ['candidates']
        }
      ],
      profiles: [
        {
          name: 'opus',
          profileId: 'prof-1',
          revision: 3,
          owner: { workspaceId: 'ws-1', teamId: 'team-1' }
        }
      ]
    }

    const explanation = explainChoiceRecord({ record })

    expect(explanation.sections.map(section => section.kind)).toEqual(['candidates', 'rules_and_profiles'])
    expect(explanation.sections[0]?.items).toEqual([
      {
        label: '1. claude · opus · high effort',
        detail: 'Model Profile prof-1 (rev 3)'
      },
      {
        label: '2. codex · gpt-6.3-astra · high effort',
        detail: 'Agent Rule rule-2 (rev 1)'
      }
    ])
    expect(explanation.sections[1]).toEqual({
      kind: 'rules_and_profiles',
      title: 'Rules and Profiles',
      items: [
        { label: 'Rule rule-1 (rev 2)', detail: 'Workspace · set effort' },
        { label: 'Rule rule-2 (rev 1)', detail: 'Team team-1 · set candidates' },
        { label: 'Profile opus (prof-1, rev 3)', detail: 'Team team-1' }
      ]
    })
  })

  test('renders Rules and Profiles section for rules-only (including candidatesDropped) and profiles-only records', () => {
    const rulesOnly: ChoiceRecord = {
      version: 1,
      agent: baseRecord.agent,
      candidates: [
        {
          harness: 'claude',
          model: 'opus',
          effort: 'high',
          source: {
            kind: 'kit_agent',
            kit: baseRecord.agent.kit,
            agent: baseRecord.agent.id,
            fields: { harness: baseRecord.agent.id, model: baseRecord.agent.id }
          }
        }
      ],
      rules: [
        {
          ruleId: 'rule-drop',
          revision: 1,
          owner: { workspaceId: 'ws-1' },
          fields: ['candidates', 'effort', 'skills', 'instructions'],
          candidatesDropped: true
        }
      ]
    }

    expect(explainChoiceRecord({ record: rulesOnly }).sections[1]).toEqual({
      kind: 'rules_and_profiles',
      title: 'Rules and Profiles',
      items: [
        {
          label: 'Rule rule-drop (rev 1)',
          detail:
            'Workspace · set candidates, effort, skills, instructions (candidates dropped: provider terms not accepted)'
        }
      ]
    })

    const profilesOnly: ChoiceRecord = {
      version: 1,
      agent: baseRecord.agent,
      candidates: [
        {
          harness: 'claude',
          model: 'opus',
          source: { kind: 'profile', profileId: 'prof-2', revision: 1 }
        }
      ],
      profiles: [
        {
          name: 'opus',
          profileId: 'prof-2',
          revision: 1,
          owner: { workspaceId: 'ws-1' }
        }
      ]
    }

    expect(explainChoiceRecord({ record: profilesOnly }).sections[1]).toEqual({
      kind: 'rules_and_profiles',
      title: 'Rules and Profiles',
      items: [{ label: 'Profile opus (prof-2, rev 1)', detail: 'Workspace' }]
    })
  })

  test('decodes unknown future ChoiceSource kinds and renders them cleanly', () => {
    const decoded = Schema.decodeUnknownSync(ChoiceRecord)({
      version: 1,
      agent: baseRecord.agent,
      candidates: [
        {
          harness: 'future-harness',
          model: 'future-model',
          source: { kind: 'future_experiment_arm', arm: 'b' }
        }
      ]
    })

    const explanation = explainChoiceRecord({ record: decoded })

    expect(explanation.sections[0]?.items).toEqual([
      {
        label: '1. future-harness · future-model',
        detail: 'Unknown source'
      }
    ])
  })

  test('renders skippedSkills on applied rules including rules with zero applied fields', () => {
    const record: ChoiceRecord = {
      version: 1,
      agent: baseRecord.agent,
      candidates: [],
      rules: [
        {
          ruleId: 'rule-effort-and-missing-skill',
          revision: 2,
          owner: { workspaceId: 'ws-1' },
          fields: ['effort'],
          skippedSkills: ['gone-skill']
        },
        {
          ruleId: 'rule-only-missing-skill',
          revision: 3,
          owner: { workspaceId: 'ws-1', teamId: 'team-1' },
          fields: [],
          skippedSkills: ['other-gone']
        }
      ]
    }

    expect(explainChoiceRecord({ record }).sections[1]).toEqual({
      kind: 'rules_and_profiles',
      title: 'Rules and Profiles',
      items: [
        {
          label: 'Rule rule-effort-and-missing-skill (rev 2)',
          detail: 'Workspace · set effort (skipped missing skills: gone-skill)'
        },
        {
          label: 'Rule rule-only-missing-skill (rev 3)',
          detail: 'Team team-1 · no fields applied (skipped missing skills: other-gone)'
        }
      ]
    })
  })

  test('redacts work.paths.planned and work.paths.changed to counts with "paths hidden" unless canReadPaths is true', () => {
    const facts = {
      'repo.path': knownStringFact('kitman-sh/kitman'),
      'work.diff.files': knownIntFact(2),
      'work.diff.lines': knownIntFact(42),
      'work.paths.changed': knownPathSetFact(['apps/secret/a.ts', 'apps/secret/b.ts']),
      'work.paths.planned': knownPathSetFact(['apps/web/app/x.vue'])
    }

    const redacted = explainChoiceRecord({ record: baseRecord, facts, canReadPaths: false })
    const redactedSection = redacted.sections.find(section => section.kind === 'facts')

    expect(redactedSection).toEqual({
      kind: 'facts',
      title: 'Facts',
      items: [
        { label: 'repo.path', detail: 'kitman-sh/kitman' },
        { label: 'work.diff.files', detail: '2' },
        { label: 'work.diff.lines', detail: '42' },
        { label: 'work.paths.changed', detail: '2 (paths hidden)' },
        { label: 'work.paths.planned', detail: '1 (paths hidden)' }
      ]
    })
    expect(JSON.stringify(redacted)).not.toContain('apps/secret/a.ts')
    expect(JSON.stringify(redacted)).not.toContain('apps/web/app/x.vue')

    // Fail-closed when canReadPaths is omitted
    const defaulted = explainChoiceRecord({ record: baseRecord, facts })
    expect(defaulted.sections.find(section => section.kind === 'facts')).toEqual(redactedSection)

    const visible = explainChoiceRecord({ record: baseRecord, facts, canReadPaths: true })
    expect(visible.sections.find(section => section.kind === 'facts')).toEqual({
      kind: 'facts',
      title: 'Facts',
      items: [
        { label: 'repo.path', detail: 'kitman-sh/kitman' },
        { label: 'work.diff.files', detail: '2' },
        { label: 'work.diff.lines', detail: '42' },
        { label: 'work.paths.changed', detail: 'apps/secret/a.ts, apps/secret/b.ts' },
        { label: 'work.paths.planned', detail: 'apps/web/app/x.vue' }
      ]
    })

    // Unknown path Facts stay "unknown" regardless of access
    const withUnknown = explainChoiceRecord({
      record: null,
      facts: { 'work.paths.changed': unknownFact, 'work.paths.planned': unknownFact },
      canReadPaths: false
    })

    expect(withUnknown.sections.map(section => section.kind)).toEqual(['no_record', 'facts'])
    expect(withUnknown.sections[1]?.items).toEqual([
      { label: 'work.paths.changed', detail: 'unknown' },
      { label: 'work.paths.planned', detail: 'unknown' }
    ])
  })

  test('renders Conditional rules, Classifiers, and Facts sections from Choice Record', () => {
    const record = Schema.decodeSync(ChoiceRecord)({
      version: 1,
      agent: baseRecord.agent,
      candidates: [
        {
          harness: 'claude',
          model: 'opus',
          source: { kind: 'profile', profileId: 'prof-opus', revision: 2 }
        }
      ],
      rules: [
        {
          ruleId: 'rule-uncond',
          revision: 1,
          owner: { workspaceId: 'ws-1' },
          fields: ['effort']
        },
        {
          ruleId: 'rule-fe',
          revision: 3,
          owner: { workspaceId: 'ws-1' },
          fields: ['candidates'],
          matched: true
        },
        {
          ruleId: 'rule-be',
          revision: 2,
          owner: { workspaceId: 'ws-1', teamId: 'team-1' },
          fields: [],
          matched: false
        }
      ],
      profiles: [
        {
          name: 'opus',
          profileId: 'prof-opus',
          revision: 2,
          owner: { workspaceId: 'ws-1' }
        }
      ],
      facts: {
        'tag.area': knownStringFact('frontend'),
        'work.paths.planned': knownPathSetFact(['apps/web/app/a.vue'])
      },
      classifiers: [
        {
          classifierId: 'clf-area',
          revision: 4,
          stage: 'static',
          tags: ['frontend'],
          reasons: [
            {
              stage: 'static',
              code: 'entry_matched',
              entryIndex: 0,
              tags: ['frontend'],
              facts: ['work.paths.planned']
            }
          ]
        },
        {
          classifierId: 'clf-risk',
          revision: 1,
          tags: 'unknown',
          reasons: [{ stage: 'static', code: 'no_match' }]
        }
      ]
    })

    const explanation = explainChoiceRecord({ record, canReadPaths: false })

    expect(explanation.sections.map(section => section.kind)).toEqual([
      'candidates',
      'rules_and_profiles',
      'conditional_rules',
      'classifiers',
      'facts'
    ])

    // Non-matching conditional rule is omitted from Rules and Profiles.
    expect(explanation.sections[1]?.items.map(item => item.label)).toEqual([
      'Rule rule-uncond (rev 1)',
      'Rule rule-fe (rev 3)',
      'Profile opus (prof-opus, rev 2)'
    ])

    expect(explanation.sections[2]).toEqual({
      kind: 'conditional_rules',
      title: 'Conditional rules',
      items: [
        { label: 'Rule rule-fe (rev 3)', detail: 'Workspace · matched · set candidates' },
        { label: 'Rule rule-be (rev 2)', detail: 'Team team-1 · did not match' }
      ]
    })

    expect(explanation.sections[3]).toEqual({
      kind: 'classifiers',
      title: 'Classifiers',
      items: [
        {
          label: 'clf-area (rev 4)',
          detail: 'frontend via static (static entry #1 matched from work.paths.planned)'
        },
        {
          label: 'clf-risk (rev 1)',
          detail: 'unknown (static: no match)'
        }
      ]
    })

    expect(explanation.sections[4]).toEqual({
      kind: 'facts',
      title: 'Facts',
      items: [
        { label: 'tag.area', detail: 'frontend' },
        { label: 'work.paths.planned', detail: '1 (paths hidden)' }
      ]
    })
  })

  test('formats conditional rule predicates in words, read Facts, Classifier names, and conflicting-labels reasons while keeping path redaction', () => {
    const record = Schema.decodeSync(ChoiceRecord)({
      version: 1,
      agent: baseRecord.agent,
      candidates: [
        {
          harness: 'claude',
          model: 'opus',
          source: { kind: 'profile', profileId: 'prof-opus', revision: 2 }
        }
      ],
      rules: [
        {
          ruleId: 'rule-fe',
          revision: 3,
          owner: { workspaceId: 'ws-1' },
          fields: ['candidates'],
          matched: true
        },
        {
          ruleId: 'rule-be',
          revision: 2,
          owner: { workspaceId: 'ws-1', teamId: 'team-1' },
          fields: [],
          matched: false
        }
      ],
      facts: {
        'step.round': unknownFact,
        'tag.area': knownStringFact('frontend'),
        'work.paths.planned': knownPathSetFact(['apps/web/app/secret.vue'])
      },
      classifiers: [
        {
          classifierId: 'clf-area',
          revision: 4,
          stage: 'static',
          tags: ['frontend'],
          reasons: [
            {
              stage: 'human',
              code: 'conflicting_labels',
              labels: ['area:backend', 'area:frontend']
            },
            {
              stage: 'static',
              code: 'entry_matched',
              entryIndex: 0,
              tags: ['frontend'],
              facts: ['work.paths.planned']
            }
          ]
        },
        {
          classifierId: 'clf-risk',
          revision: 1,
          tags: 'unknown',
          reasons: [
            {
              stage: 'human',
              code: 'conflicting_labels',
              labels: ['risk:high', 'risk:low']
            },
            {
              stage: 'static',
              code: 'no_match'
            }
          ]
        }
      ]
    })

    const explanation = explainChoiceRecord({
      record,
      canReadPaths: false,
      rulePredicates: {
        [choiceExplanationRuleKey('rule-fe', 3)]: { fact: 'tag.area', in: ['frontend', 'design'] },
        [choiceExplanationRuleKey('rule-be', 2)]: {
          all: [
            { fact: 'tag.area', in: ['backend', 'systems'] },
            { fact: 'step.round', gt: 1 }
          ]
        }
      },
      classifierNames: {
        [choiceExplanationClassifierKey('clf-area', 4)]: 'area',
        [choiceExplanationClassifierKey('clf-risk', 1)]: 'risk'
      }
    })

    expect(explanation.sections.find(section => section.kind === 'rules_and_profiles')).toEqual({
      kind: 'rules_and_profiles',
      title: 'Rules and Profiles',
      items: [
        {
          label: 'Rule rule-fe (rev 3)',
          detail: 'Workspace · set candidates · when tag.area in frontend, design'
        }
      ]
    })

    expect(explanation.sections.find(section => section.kind === 'conditional_rules')).toEqual({
      kind: 'conditional_rules',
      title: 'Conditional rules',
      items: [
        {
          label: 'Rule rule-fe (rev 3)',
          detail: 'Workspace · matched · when tag.area in frontend, design · read tag.area · set candidates'
        },
        {
          label: 'Rule rule-be (rev 2)',
          detail:
            'Team team-1 · did not match · when tag.area in backend, systems and step.round > 1 · read step.round, tag.area'
        }
      ]
    })

    expect(explanation.sections.find(section => section.kind === 'classifiers')).toEqual({
      kind: 'classifiers',
      title: 'Classifiers',
      items: [
        {
          label: 'area (clf-area, rev 4)',
          detail:
            'frontend via static (human conflicting labels: area:backend, area:frontend; static entry #1 matched from work.paths.planned)'
        },
        {
          label: 'risk (clf-risk, rev 1)',
          detail: 'unknown (human conflicting labels: risk:high, risk:low; static: no match)'
        }
      ]
    })

    expect(explanation.sections.find(section => section.kind === 'facts')).toEqual({
      kind: 'facts',
      title: 'Facts',
      items: [
        { label: 'step.round', detail: 'unknown' },
        { label: 'tag.area', detail: 'frontend' },
        { label: 'work.paths.planned', detail: '1 (paths hidden)' }
      ]
    })

    expect(JSON.stringify(explanation)).not.toContain('apps/web/app/secret.vue')
  })

  test('shows Classifier wait outcome, model, headSha, inputHash, and tentativeTags', () => {
    const record: ChoiceRecord = {
      ...baseRecord,
      classifiers: [
        {
          classifierId: 'clf-complexity',
          revision: 2,
          stage: 'model',
          tags: ['deep'],
          inputHash: 'abc123def456',
          model: 'claude/haiku',
          headSha: 'deadbeef1234',
          waitOutcome: 'waited',
          reasons: [{ stage: 'model', code: 'model_matched', mode: 'live', model: 'claude/haiku', tags: ['deep'] }]
        },
        {
          classifierId: 'clf-risk',
          revision: 1,
          stage: 'model',
          tags: 'unknown',
          inputHash: 'ff00ee11',
          model: 'claude/haiku',
          tentativeTags: ['high'],
          waitOutcome: 'failed',
          reasons: [{ stage: 'model', code: 'invalid_output', mode: 'live', unknownReason: 'invalid_output' }]
        }
      ]
    }

    const explanation = explainChoiceRecord({
      record,
      classifierNames: {
        [choiceExplanationClassifierKey('clf-complexity', 2)]: 'complexity',
        [choiceExplanationClassifierKey('clf-risk', 1)]: 'risk'
      }
    })

    expect(explanation.sections.find(section => section.kind === 'classifiers')).toEqual({
      kind: 'classifiers',
      title: 'Classifiers',
      items: [
        {
          label: 'complexity (clf-complexity, rev 2)',
          detail:
            'deep via model · wait: waited · model: claude/haiku · head: deadbeef1234 · input: abc123def456 (model: model_matched)'
        },
        {
          label: 'risk (clf-risk, rev 1)',
          detail:
            'unknown via model · wait: failed · model: claude/haiku · input: ff00ee11 · tentative: high (model: invalid_output)'
        }
      ]
    })
  })
})
