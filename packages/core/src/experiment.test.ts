import { describe, expect, it } from '@effect/vitest'
import * as Schema from 'effect/Schema'
import { explainChoiceRecord } from './choice-explanation'
import {
  DefaultExperimentErrorRate,
  ExperimentCreate,
  ExperimentErrorRate,
  ExperimentErrorRateHelp,
  ExperimentUpdate,
  experimentMatches,
  experimentPerIntervalErrorRate,
  experimentsOverlap,
  isSimilarArmSet,
  resolveWithArm,
  validateExperimentArms,
  validateSimilarExperimentUnit,
  type ExperimentArm
} from './experiment'
import type { ModelProfile } from './model-profile'

describe('experiment core', () => {
  it('validates errorRate strictly between 0 and 1 and documents the trade-off', () => {
    const decode = Schema.decodeUnknownSync(ExperimentErrorRate)

    expect(DefaultExperimentErrorRate).toBe(0.05)
    expect(decode(0.05)).toBe(0.05)
    expect(decode(0.1)).toBe(0.1)
    expect(decode(0.001)).toBe(0.001)
    expect(decode(0.999)).toBe(0.999)
    expect(() => decode(0)).toThrow(/Expected a number strictly between 0 and 1/i)
    expect(() => decode(1)).toThrow(/Expected a number strictly between 0 and 1/i)
    expect(() => decode(-0.1)).toThrow(/Expected a number strictly between 0 and 1/i)
    expect(() => decode(1.2)).toThrow(/Expected a number strictly between 0 and 1/i)
    expect(() => decode(Number.NaN)).toThrow(/Expected/i)
    expect(() => decode(Number.POSITIVE_INFINITY)).toThrow(/Expected/i)
    expect(ExperimentErrorRateHelp).toMatch(/lower rate needs more clusters/i)
    expect(ExperimentErrorRateHelp).toMatch(/noise/i)
  })

  it('decodes ExperimentCreate with classifierRevision, neighbourExamples, or Agent Rule set arms', () => {
    const decode = Schema.decodeUnknownSync(ExperimentCreate)

    const parsed = decode({
      name: 'Classifier v2 trial',
      match: { agent: 'builder', exact: true },
      arms: [
        { name: 'control', set: { classifierRevision: 1 } },
        { name: 'candidate', set: { classifierRevision: 2 } }
      ],
      baseline: 'control',
      design: 'paired',
      unit: 'task',
      measure: { signals: ['latency.ms'], quality: 'finding_fates' }
    })

    expect(parsed.arms).toHaveLength(2)
    expect(parsed.arms[0]?.set).toEqual({ classifierRevision: 1 })
    expect(parsed.errorRate).toBeUndefined()

    const examplesExp = decode({
      name: 'Classifier neighbour examples on vs off',
      match: { agent: 'classifier', exact: true },
      arms: [
        { name: 'examples-on', set: { neighbourExamples: 'on' } },
        { name: 'examples-off', set: { neighbourExamples: 'off' } }
      ],
      baseline: 'examples-on',
      design: 'split',
      unit: 'task',
      measure: { signals: ['classifier.agreement'] }
    })

    expect(examplesExp.arms[0]?.set).toEqual({ neighbourExamples: 'on' })
    expect(examplesExp.arms[1]?.set).toEqual({ neighbourExamples: 'off' })

    const resolvedOff = resolveWithArm(
      { agent: { id: 'classifier', extendsChain: ['classifier'] }, role: 'judge' },
      { id: 'exp-examples' },
      { name: 'examples-off', set: { neighbourExamples: 'off' } }
    )

    expect(resolvedOff.neighbourExamples).toBe('off')

    const resolvedBoth = resolveWithArm(
      { agent: { id: 'classifier', extendsChain: ['classifier'] }, role: 'judge' },
      { id: 'exp-examples' },
      { name: 'rev2-on', set: { classifierRevision: 2, neighbourExamples: 'on' } }
    )

    expect(resolvedBoth.classifierRevision).toBe(2)
    expect(resolvedBoth.neighbourExamples).toBe('on')

    expect(() =>
      decode(
        {
          name: 'Bad neighbour examples',
          match: { agent: 'classifier' },
          arms: [
            { name: 'a', set: { neighbourExamples: 'maybe' } },
            { name: 'b', set: { neighbourExamples: 'on' } }
          ],
          baseline: 'a',
          design: 'split',
          unit: 'task',
          measure: { signals: ['classifier.agreement'] }
        },
        { onExcessProperty: 'error' }
      )
    ).toThrow(/Expected "on" \| "off"/)

    const similarExp = decode(
      {
        name: 'Hybrid vs lexical similar()',
        match: { agent: 'similar' },
        arms: [
          { name: 'hybrid', set: { mode: 'hybrid' } },
          { name: 'lexical', set: { mode: 'lexical_only' } }
        ],
        baseline: 'hybrid',
        design: 'split',
        unit: 'person',
        measure: { signals: ['similar.click'] }
      },
      { onExcessProperty: 'error' }
    )

    expect(similarExp.unit).toBe('person')
    const firstArm = similarExp.arms[0]

    expect(firstArm !== undefined && isSimilarArmSet(firstArm.set)).toBe(true)
    expect(similarExp.arms[0]?.set).toEqual({ mode: 'hybrid' })
    expect(similarExp.arms[1]?.set).toEqual({ mode: 'lexical_only' })

    const resolvedSimilar = resolveWithArm(
      { agent: { id: 'similar', extendsChain: ['similar'] }, role: 'search' },
      { id: 'exp-similar' },
      { name: 'lexical', set: { mode: 'lexical_only' } }
    )

    expect(resolvedSimilar.similarMode).toBe('lexical_only')

    expect(() =>
      decode(
        {
          name: 'Bad similar mode',
          match: { agent: 'similar' },
          arms: [
            { name: 'a', set: { mode: 'vector_only' } },
            { name: 'b', set: { mode: 'hybrid' } }
          ],
          baseline: 'a',
          design: 'split',
          unit: 'person',
          measure: { signals: ['similar.click'] }
        },
        { onExcessProperty: 'error' }
      )
    ).toThrow(/Expected "hybrid" \| "lexical_only"/)

    expect(() =>
      decode(
        {
          name: 'Mixed similar + rule arm patch',
          match: { agent: 'similar' },
          arms: [
            { name: 'a', set: { mode: 'hybrid', effort: 'high' } },
            { name: 'b', set: { mode: 'lexical_only' } }
          ],
          baseline: 'a',
          design: 'split',
          unit: 'person',
          measure: { signals: ['similar.click'] }
        },
        { onExcessProperty: 'error' }
      )
    ).toThrow(/Unexpected key|Expected/)
  })

  it('computes Bonferroni perInterval = errorRate / (m * k) and returns null when m * k === 0', () => {
    expect(
      experimentPerIntervalErrorRate({
        errorRate: 0.1,
        measure: { signals: ['latency.ms', 'tokens.input'] },
        arms: [{ name: 'a' }, { name: 'b' }]
      })
    ).toBeCloseTo(0.05, 10)

    expect(
      experimentPerIntervalErrorRate({
        errorRate: 0.12,
        measure: { signals: ['latency.ms'], quality: 'finding_fates' },
        arms: [{ name: 'a' }, { name: 'b' }, { name: 'c' }]
      })
    ).toBeCloseTo(0.03, 10)

    expect(
      experimentPerIntervalErrorRate({
        errorRate: 0.05,
        measure: { signals: [] },
        arms: [{ name: 'a' }, { name: 'b' }]
      })
    ).toBeNull()
  })

  it('validates arms and baseline', () => {
    expect(
      validateExperimentArms(
        [
          { name: 'base', set: {} },
          { name: 'challenger', set: { effort: 'high' } }
        ],
        'base'
      )
    ).toBeUndefined()
    expect(validateExperimentArms([{ name: 'only', set: {} }], 'only')).toMatch(/at least 2/)
    expect(
      validateExperimentArms(
        [
          { name: 'dup', set: {} },
          { name: 'dup', set: {} }
        ],
        'dup'
      )
    ).toMatch(/Duplicate/)
    expect(
      validateExperimentArms(
        [
          { name: 'a', set: {} },
          { name: 'b', set: {} }
        ],
        'missing'
      )
    ).toMatch(/Baseline/)

    // Mixed arm patch kinds must be rejected by validateExperimentArms and schema decode
    expect(
      validateExperimentArms(
        [
          { name: 'a', set: { mode: 'hybrid' } },
          { name: 'b', set: { effort: 'high' } }
        ],
        'a'
      )
    ).toMatch(/same patch kind/)
    expect(
      validateExperimentArms(
        [
          { name: 'a', set: { mode: 'hybrid' } },
          { name: 'b', set: { neighbourExamples: 'off' } }
        ],
        'a'
      )
    ).toMatch(/same patch kind/)
    expect(
      validateExperimentArms(
        [
          { name: 'a', set: { neighbourExamples: 'on' } },
          { name: 'b', set: { effort: 'high' } }
        ],
        'a'
      )
    ).toMatch(/same patch kind/)

    const decodeCreate = Schema.decodeUnknownSync(ExperimentCreate)
    const decodeUpdate = Schema.decodeUnknownSync(ExperimentUpdate)

    expect(() =>
      decodeCreate({
        name: 'Mixed similar + rule arms',
        match: { agent: 'similar' },
        arms: [
          { name: 'a', set: { mode: 'hybrid' } },
          { name: 'b', set: { effort: 'high' } }
        ],
        baseline: 'a',
        design: 'split',
        unit: 'person',
        measure: { signals: ['similar.click'] }
      })
    ).toThrow(/same patch kind/)

    expect(() =>
      decodeCreate({
        name: 'Mixed similar + classifier arms',
        match: { agent: 'similar' },
        arms: [
          { name: 'a', set: { mode: 'hybrid' } },
          { name: 'b', set: { neighbourExamples: 'off' } }
        ],
        baseline: 'a',
        design: 'split',
        unit: 'person',
        measure: { signals: ['similar.click'] }
      })
    ).toThrow(/same patch kind/)

    expect(() =>
      decodeUpdate({
        arms: [
          { name: 'a', set: { mode: 'hybrid' } },
          { name: 'b', set: { neighbourExamples: 'off' } }
        ]
      })
    ).toThrow(/same patch kind/)

    // Similar mode Experiments reject unit: 'step' | 'run' and accept 'person' | 'task'
    for (const invalidUnit of ['step', 'run'] as const) {
      expect(
        validateSimilarExperimentUnit(
          [
            { name: 'hybrid', set: { mode: 'hybrid' } },
            { name: 'lexical', set: { mode: 'lexical_only' } }
          ],
          invalidUnit
        )
      ).toMatch(/person.*task/)

      expect(() =>
        decodeCreate({
          name: `Bad unit ${invalidUnit}`,
          match: { agent: 'similar' },
          arms: [
            { name: 'hybrid', set: { mode: 'hybrid' } },
            { name: 'lexical', set: { mode: 'lexical_only' } }
          ],
          baseline: 'hybrid',
          design: 'split',
          unit: invalidUnit,
          measure: { signals: ['similar.click'] }
        })
      ).toThrow(/person.*task/)
    }

    for (const validUnit of ['person', 'task'] as const) {
      expect(
        validateSimilarExperimentUnit(
          [
            { name: 'hybrid', set: { mode: 'hybrid' } },
            { name: 'lexical', set: { mode: 'lexical_only' } }
          ],
          validUnit
        )
      ).toBeUndefined()
    }
  })

  it('checks overlap by disjoint agent, role, and loop keys and treats fact predicates as overlapping', () => {
    expect(experimentsOverlap({ agent: 'builder' }, { agent: 'builder' })).toBe(true)
    expect(experimentsOverlap({ agent: 'builder' }, { agent: 'reviewer' })).toBe(false)
    expect(experimentsOverlap({ agent: ['builder', 'planner'] }, { agent: 'reviewer' })).toBe(false)
    expect(experimentsOverlap({ agent: ['builder', 'planner'] }, { agent: 'planner' })).toBe(true)
    expect(experimentsOverlap({ agent: 'builder', role: 'build' }, { agent: 'builder', role: 'review' })).toBe(false)
    expect(experimentsOverlap({ agent: 'builder', loop: 'bug-fix' }, { agent: 'builder', loop: 'feature' })).toBe(false)
    expect(experimentsOverlap({}, { agent: 'builder' })).toBe(true)
    expect(
      experimentsOverlap(
        { agent: 'builder', facts: { fact: 'task.type', is: 'bug' } },
        { agent: 'builder', facts: { fact: 'task.type', is: 'feature' } }
      )
    ).toBe(true)
  })

  it('respects exact flag in experimentMatches', () => {
    const target = {
      agent: { id: 'frontend-builder', extendsChain: ['frontend-builder', 'builder'] },
      role: 'build',
      loop: 'feature'
    }

    expect(experimentMatches({ agent: 'builder' }, target)).toBe(true)
    expect(experimentMatches({ agent: 'builder', exact: true }, target)).toBe(false)
    expect(experimentMatches({ agent: 'frontend-builder', exact: true }, target)).toBe(true)
    expect(experimentMatches({ agent: 'builder', role: 'review' }, target)).toBe(false)
  })

  it('resolveWithArm applies the arm after Team rules using pinned Profile revisions even after Profile edits', () => {
    const pinnedProfile = {
      name: 'opus',
      profileId: 'prof-opus',
      revision: 1,
      owner: { workspaceId: 'ws-1' },
      harness: 'claude' as const,
      model: 'claude-opus-4-5',
      effort: 'medium' as const
    }

    const editedProfile: ModelProfile = {
      id: 'prof-opus',
      owner: { workspaceId: 'ws-1' },
      name: 'opus',
      harness: 'claude',
      model: 'claude-opus-9-9',
      effort: 'xhigh',
      revision: 2,
      createdBy: 'user-1',
      createdAt: '2027-01-01T00:00:00.000Z'
    }

    const arm: ExperimentArm = {
      name: 'challenger',
      set: {
        candidates: ['opus'],
        effort: 'high',
        skills: { add: ['arm-skill'], remove: ['team-skill'] },
        instructions: [{ section: '## Notes', mode: 'replace', text: 'arm note' }]
      },
      pinnedProfiles: [pinnedProfile]
    }

    const resolved = resolveWithArm(
      {
        agent: { id: 'builder', extendsChain: ['builder'] },
        candidates: [
          {
            choice: { harness: 'codex', model: 'gpt-team', effort: 'low' },
            source: { kind: 'agent_rule', ruleId: 'rule-team', revision: 3 },
            effortSource: 'candidate'
          }
        ],
        effort: 'low',
        skills: ['kit-skill', 'team-skill'],
        instructions: '## Notes\nteam note',
        providedSkills: new Set(['kit-skill', 'team-skill', 'arm-skill']),
        fallbackProfiles: [editedProfile]
      },
      { id: 'exp-1' },
      arm
    )

    expect(resolved.candidates).toEqual([
      {
        choice: { harness: 'claude', model: 'claude-opus-4-5', effort: 'medium' },
        source: { kind: 'profile', profileId: 'prof-opus', revision: 1 },
        effortSource: 'candidate'
      }
    ])
    expect(resolved.profiles).toEqual([
      { name: 'opus', profileId: 'prof-opus', revision: 1, owner: { workspaceId: 'ws-1' } }
    ])
    expect(resolved.effort).toBe('high')
    expect(resolved.skills).toEqual(['kit-skill', 'arm-skill'])
    expect(resolved.instructions).toContain('arm note')
    expect(resolved.instructions).not.toContain('team note')
    expect(resolved.missingProfiles).toEqual([])
  })

  it('explains ChoiceRecord arm in an Experiment section with pinned revisions', () => {
    const explanation = explainChoiceRecord({
      record: {
        version: 1,
        agent: { id: 'builder', kit: 'se', kitVersion: '1.0.0', extendsChain: ['builder'] },
        candidates: [
          {
            harness: 'claude',
            model: 'claude-opus-4-5',
            source: { kind: 'experiment_arm', experimentId: 'exp-1', arm: 'challenger' }
          }
        ],
        arm: {
          experimentId: 'exp-1',
          arm: 'challenger',
          design: 'shadow',
          role: 'baseline_live',
          pinnedProfiles: [{ name: 'opus', profileId: 'prof-1', revision: 3, owner: { workspaceId: 'ws-1' } }]
        }
      }
    })

    const expSection = explanation.sections.find(section => section.kind === 'experiment')

    expect(expSection).toBeDefined()
    expect(expSection?.title).toBe('Experiment')
    expect(expSection?.items).toEqual([
      { label: 'Experiment', detail: 'exp-1' },
      { label: 'Arm', detail: 'challenger' },
      { label: 'Design', detail: 'shadow' },
      { label: 'Role', detail: 'baseline_live' },
      { label: 'Pinned Profile opus', detail: 'prof-1, rev 3 (Workspace)' }
    ])
  })

  it('explains ChoiceRecord classifier arm provenance', () => {
    const explanation = explainChoiceRecord({
      record: {
        version: 1,
        agent: { id: 'builder', kit: 'se', kitVersion: '1.0.0', extendsChain: ['builder'] },
        candidates: [{ harness: 'claude', model: 'claude-sonnet-4-5', source: { kind: 'run_override' } }],
        classifiers: [
          {
            classifierId: 'clf-area',
            revision: 1,
            stage: 'model',
            tags: ['backend'],
            reasons: [],
            inputHash: 'abc123',
            waitOutcome: 'cached',
            arm: {
              experimentId: 'exp-clf-1',
              arm: 'examples-off',
              design: 'split',
              role: 'live_arm'
            }
          }
        ]
      }
    })

    const classifierSection = explanation.sections.find(section => section.kind === 'classifiers')

    expect(classifierSection?.items[0]?.detail).toContain('arm: examples-off')
  })
})

describe('ReplayExperiment sample validation', () => {
  it('accepts a valid replay sample with explicit limit and optional until', async () => {
    const { validateReplayExperimentSample } = await import('./experiment')

    expect(
      validateReplayExperimentSample('replay', {
        since: '2027-01-01T00:00:00.000Z',
        until: '2027-01-02T00:00:00.000Z',
        limit: 5
      })
    ).toBeUndefined()
  })

  it('rejects sample on non-replay designs and invalid limits or inverted ranges', async () => {
    const { validateReplayExperimentSample } = await import('./experiment')

    expect(validateReplayExperimentSample('paired', { since: '2027-01-01T00:00:00.000Z', limit: 5 })).toContain(
      'only allowed when design is "replay"'
    )
    expect(validateReplayExperimentSample('replay', { since: '2027-01-01T00:00:00.000Z', limit: 0 })).toContain(
      'sample.limit'
    )
    expect(
      validateReplayExperimentSample('replay', {
        since: '2027-01-02T00:00:00.000Z',
        until: '2027-01-01T00:00:00.000Z',
        limit: 5
      })
    ).toContain('sample.until')
  })

  it('explains arm_unavailable when a live paired or shadow attempt fell back', () => {
    const explanation = explainChoiceRecord({
      record: {
        version: 1,
        agent: { id: 'reviewer', kit: 'test', kitVersion: '1.0.0', extendsChain: ['reviewer'] },
        candidates: [],
        arm: {
          experimentId: 'exp-1',
          arm: null,
          design: 'shadow',
          role: 'baseline_live',
          unavailableReason: 'arm_unavailable'
        }
      }
    })

    expect(explanation.sections.find(section => section.kind === 'experiment')?.items).toEqual([
      { label: 'Experiment', detail: 'exp-1' },
      { label: 'Arm', detail: 'none (live attempt)' },
      { label: 'Design', detail: 'shadow' },
      { label: 'Role', detail: 'baseline_live' },
      { label: 'Unavailable', detail: 'arm_unavailable' }
    ])
  })
})
