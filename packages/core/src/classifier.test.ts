import * as Schema from 'effect/Schema'
import { describe, expect, it } from 'vitest'
import type { JsonValue } from './runtime-type'
import {
  ClassifierCreate,
  classifierFactDefinition,
  classifierFactName,
  classifierOutputJsonSchema,
  classifierOutputSchema,
  classifierResultToFactValue,
  classifierVisibilityPartition,
  classify,
  effectiveClassifiers,
  isClassifierCorrectionValid,
  knownPathSetFact,
  knownSetFact,
  knownStringFact,
  parseClassifierModelOutput,
  resolveClassifierModelStageTransition,
  unknownFact,
  validateAgentOutput,
  validateClassifierCorrection,
  validateClassifierDefinition,
  type Classifier,
  type FactSnapshot
} from './index'

const decodeFailureMessage = (input: JsonValue): string => {
  try {
    Schema.decodeUnknownSync(ClassifierCreate)(input)
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }

  throw new Error(`Expected ClassifierCreate validation to fail for: ${JSON.stringify(input)}`)
}

const areaClassifier: Classifier = {
  id: 'clf-area',
  owner: { workspaceId: 'ws-1' },
  name: 'area',
  description: 'Primary engineering area of the work.',
  cardinality: 'one',
  tags: [
    { name: 'frontend', description: 'Web UI and client code.' },
    { name: 'backend', description: 'API, services, and database.' },
    { name: 'design', description: 'Design system and visual work.' }
  ],
  stages: [
    { kind: 'human' },
    {
      kind: 'static',
      entries: [
        { when: { fact: 'work.paths.planned', matchesAny: ['apps/web/**'] }, tags: ['frontend'] },
        { when: { fact: 'work.paths.planned', matchesAny: ['apps/api/**', 'packages/db/**'] }, tags: ['backend'] }
      ]
    }
  ],
  revision: 1,
  createdBy: 'u-1',
  createdAt: '2026-12-31T00:00:00.000Z'
}

const riskClassifier: Classifier = {
  id: 'clf-risk',
  owner: { workspaceId: 'ws-1' },
  name: 'risk',
  description: 'Risk areas touched by the change.',
  cardinality: 'many',
  tags: [
    { name: 'auth', description: 'Authentication and authorization.' },
    { name: 'schema', description: 'Database schema and migrations.' },
    { name: 'billing', description: 'Payments and billing logic.' }
  ],
  stages: [
    { kind: 'human' },
    {
      kind: 'static',
      entries: [
        { when: { fact: 'work.paths.planned', matchesAny: ['apps/api/src/auth/**'] }, tags: ['auth'] },
        { when: { fact: 'work.paths.planned', matchesAny: ['packages/db/**'] }, tags: ['schema'] },
        { when: { fact: 'task.labels', has: 'security' }, tags: ['auth'] },
        {
          when: { fact: 'work.paths.planned', matchesAny: ['packages/billing/**'] },
          tags: ['billing'],
          repoBinding: 'repo-billing'
        }
      ]
    }
  ],
  revision: 1,
  createdBy: 'u-1',
  createdAt: '2026-12-31T00:00:00.000Z'
}

describe('classify', () => {
  it('tags plannedPaths under apps/web as frontend via static stage, and prefers valid human label', () => {
    const webSnapshot: FactSnapshot = {
      'work.paths.planned': knownPathSetFact(['apps/web/app/pages/index.vue'])
    }

    const staticResult = classify(areaClassifier, webSnapshot, { labels: [] })

    expect(staticResult.value).toEqual({ status: 'known', value: 'frontend' })
    expect(staticResult.stage).toBe('static')
    expect(staticResult.reasons.some(reason => reason.stage === 'static' && reason.code === 'entry_matched')).toBe(true)
    expect(classifierResultToFactValue(staticResult)).toEqual({ status: 'known', value: 'frontend' })

    const backendSnapshot: FactSnapshot = {
      'work.paths.planned': knownPathSetFact(['apps/api/src/routes/tasks.ts'])
    }

    const humanResult = classify(areaClassifier, backendSnapshot, { labels: ['area:design'] })

    expect(humanResult.value).toEqual({ status: 'known', value: 'design' })
    expect(humanResult.stage).toBe('human')
    expect(humanResult.reasons).toEqual([{ stage: 'human', code: 'label_matched', labels: ['area:design'] }])
  })

  it('records conflicting_labels and falls through to static for one-cardinality classifiers', () => {
    const backendSnapshot: FactSnapshot = {
      'work.paths.planned': knownPathSetFact(['apps/api/src/routes/tasks.ts'])
    }

    const result = classify(areaClassifier, backendSnapshot, { labels: ['area:design', 'area:backend'] })

    expect(result.value).toEqual({ status: 'known', value: 'backend' })
    expect(result.stage).toBe('static')
    expect(result.reasons[0]).toEqual({
      stage: 'human',
      code: 'conflicting_labels',
      labels: ['area:backend', 'area:design']
    })
    expect(result.reasons[1]).toMatchObject({ stage: 'static', code: 'entry_matched', entryIndex: 1 })
  })

  it('ignores labels outside the closed tag set and deduplicates identical valid labels', () => {
    const snapshot: FactSnapshot = {
      'work.paths.planned': knownPathSetFact(['apps/api/src/routes/tasks.ts'])
    }

    const ignoredResult = classify(areaClassifier, snapshot, { labels: ['area:mobile', 'other:frontend'] })

    expect(ignoredResult.value).toEqual({ status: 'known', value: 'backend' })
    expect(ignoredResult.stage).toBe('static')
    expect(ignoredResult.reasons[0]).toEqual({
      stage: 'human',
      code: 'no_valid_labels',
      ignoredLabels: ['area:mobile']
    })

    const dedupedResult = classify(areaClassifier, snapshot, { labels: ['area:design', 'area:design'] })

    expect(dedupedResult.value).toEqual({ status: 'known', value: 'design' })
    expect(dedupedResult.stage).toBe('human')
  })

  it('returns the union of matching static entries for many-cardinality classifiers and unknown on no match', () => {
    const multiSnapshot: FactSnapshot = {
      'work.paths.planned': knownPathSetFact(['apps/api/src/auth/login.ts', 'packages/db/src/schema/users.ts']),
      'task.labels': knownSetFact(['security']),
      'repo.binding': knownStringFact('repo-other')
    }

    const matched = classify(riskClassifier, multiSnapshot, { labels: [] })

    expect(matched.value).toEqual({ status: 'known', value: ['auth', 'schema'] })
    expect(matched.stage).toBe('static')
    expect(classifierResultToFactValue(matched)).toEqual({ status: 'known', value: ['auth', 'schema'] })

    const billingSnapshot: FactSnapshot = {
      'work.paths.planned': knownPathSetFact(['packages/billing/stripe.ts']),
      'repo.binding': knownStringFact('repo-billing')
    }

    const billingMatch = classify(riskClassifier, billingSnapshot, { labels: [] })

    expect(billingMatch.value).toEqual({ status: 'known', value: ['billing'] })
    expect(billingMatch.stage).toBe('static')
    expect(billingMatch.reasons).toContainEqual({
      stage: 'static',
      code: 'entry_matched',
      entryIndex: 3,
      tags: ['billing'],
      facts: ['repo.binding', 'work.paths.planned'],
      repoBinding: 'repo-billing'
    })

    const emptySnapshot: FactSnapshot = {
      'work.paths.planned': unknownFact,
      'task.labels': knownSetFact([])
    }

    const noMatch = classify(riskClassifier, emptySnapshot, { labels: ['risk:unknown-tag'] })

    expect(noMatch.value).toEqual({ status: 'unknown' })
    expect(noMatch.stage).toBeUndefined()
    expect(classifierResultToFactValue(noMatch)).toEqual({ status: 'unknown' })
    expect(noMatch.reasons.at(-1)).toEqual({ stage: 'static', code: 'no_match' })
  })

  it('unions valid human labels for many-cardinality classifiers and skips static', () => {
    const snapshot: FactSnapshot = {
      'work.paths.planned': knownPathSetFact(['packages/db/src/schema/users.ts'])
    }

    const result = classify(riskClassifier, snapshot, { labels: ['risk:billing', 'risk:auth', 'risk:ignored'] })

    expect(result.value).toEqual({ status: 'known', value: ['auth', 'billing'] })
    expect(result.stage).toBe('human')
    expect(result.reasons).toEqual([{ stage: 'human', code: 'label_matched', labels: ['risk:auth', 'risk:billing'] }])
  })

  it('publishes tag.<name> fact definitions matching cardinality', () => {
    expect(classifierFactName('area')).toBe('tag.area')
    expect(classifierFactDefinition(areaClassifier)).toEqual({
      type: 'enum',
      values: ['frontend', 'backend', 'design'],
      description: areaClassifier.description
    })
    expect(classifierFactDefinition(riskClassifier)).toEqual({
      type: 'string_set',
      description: riskClassifier.description
    })
  })
})

describe('Classifier schema and validation', () => {
  const baseValid = {
    name: 'area',
    description: 'Primary engineering area.',
    cardinality: 'one' as const,
    tags: [
      { name: 'frontend', description: 'UI' },
      { name: 'backend', description: 'API' }
    ],
    stages: [
      { kind: 'human' as const },
      {
        kind: 'static' as const,
        entries: [{ when: { fact: 'work.paths.planned', matchesAny: ['apps/web/**'] }, tags: ['frontend'] }]
      }
    ]
  }

  it('accepts valid definitions and refuses unknown tags, wrong cardinality count, and tag.* reads', () => {
    expect(Schema.decodeSync(ClassifierCreate)(baseValid)).toEqual(baseValid)

    const outsideTag = decodeFailureMessage({
      ...baseValid,
      stages: [
        { kind: 'human' },
        {
          kind: 'static',
          entries: [{ when: { fact: 'work.paths.planned', matchesAny: ['apps/mobile/**'] }, tags: ['mobile'] }]
        }
      ]
    })

    expect(outsideTag).toContain('outside the closed tag set')
    expect(outsideTag).toContain('mobile')

    const twoTagsForOne = decodeFailureMessage({
      ...baseValid,
      stages: [
        { kind: 'human' },
        {
          kind: 'static',
          entries: [
            {
              when: { fact: 'work.paths.planned', matchesAny: ['apps/**'] },
              tags: ['frontend', 'backend']
            }
          ]
        }
      ]
    })

    expect(twoTagsForOne).toContain('exactly 1 tag')

    const readsTagFact = decodeFailureMessage({
      ...baseValid,
      stages: [
        { kind: 'human' },
        {
          kind: 'static',
          entries: [{ when: { fact: 'tag.risk', has: 'auth' }, tags: ['backend'] }]
        }
      ]
    })

    expect(readsTagFact).toContain('tag.*')
    expect(readsTagFact).toContain('tag.risk')

    const nestedTagFact = decodeFailureMessage({
      ...baseValid,
      stages: [
        { kind: 'human' },
        {
          kind: 'static',
          entries: [
            {
              when: { all: [{ fact: 'task.type', is: 'Bug' }, { not: { fact: 'tag.area', is: 'frontend' } }] },
              tags: ['backend']
            }
          ]
        }
      ]
    })

    expect(nestedTagFact).toContain('tag.*')
    expect(nestedTagFact).toContain('tag.area')
  })

  it('refuses duplicate tags, duplicate stages, and static before human', () => {
    expect(
      validateClassifierDefinition({
        name: 'area',
        cardinality: 'one',
        tags: [
          { name: 'frontend', description: 'a' },
          { name: 'frontend', description: 'b' }
        ],
        stages: [{ kind: 'human' }]
      })
    ).toContain('duplicate tag')

    expect(
      validateClassifierDefinition({
        name: 'area',
        cardinality: 'one',
        tags: [{ name: 'frontend', description: 'a' }],
        stages: [{ kind: 'human' }, { kind: 'human' }]
      })
    ).toContain('duplicate stage')

    expect(
      validateClassifierDefinition({
        name: 'area',
        cardinality: 'one',
        tags: [{ name: 'frontend', description: 'a' }],
        stages: [{ kind: 'static', entries: [] }, { kind: 'human' }]
      })
    ).toContain('human, static, then model')
  })

  it('accepts a valid model stage after human and static, and refuses invalid ordering, duplicates, or empty inputs', () => {
    const validWithModel = {
      ...baseValid,
      stages: [
        ...baseValid.stages,
        {
          kind: 'model' as const,
          mode: 'shadow' as const,
          inputs: ['task.title', 'work.paths', 'work.diff.excerpt'] as const
        }
      ]
    }

    expect(Schema.decodeSync(ClassifierCreate)(validWithModel)).toEqual(validWithModel)

    expect(
      validateClassifierDefinition({
        name: 'area',
        cardinality: 'one',
        tags: [{ name: 'frontend', description: 'a' }],
        stages: [
          { kind: 'model', mode: 'live', inputs: ['task.title'] },
          { kind: 'static', entries: [] }
        ]
      })
    ).toContain('human, static, then model')

    expect(
      validateClassifierDefinition({
        name: 'area',
        cardinality: 'one',
        tags: [{ name: 'frontend', description: 'a' }],
        stages: [
          { kind: 'model', mode: 'shadow', inputs: ['task.title'] },
          { kind: 'model', mode: 'live', inputs: ['work.paths'] }
        ]
      })
    ).toContain('duplicate stage')

    expect(
      validateClassifierDefinition({
        name: 'area',
        cardinality: 'one',
        tags: [{ name: 'frontend', description: 'a' }],
        stages: [{ kind: 'model', mode: 'shadow', inputs: ['task.title', 'task.title'] }]
      })
    ).toContain('duplicate input')

    expect(
      validateClassifierDefinition({
        name: 'area',
        cardinality: 'one',
        tags: [{ name: 'frontend', description: 'a' }],
        stages: [{ kind: 'model', mode: 'shadow', inputs: [] }]
      })
    ).toContain('at least one input')

    const modelOnly: Classifier = {
      ...areaClassifier,
      stages: [{ kind: 'model', mode: 'live', inputs: ['task.title'] }]
    }

    expect(classify(modelOnly, {}, { labels: [] })).toEqual({
      value: { status: 'unknown' },
      reasons: []
    })
  })
})

describe('Classifier Team shadowing', () => {
  it('prefers the Team Classifier over a Workspace Classifier of the same name', () => {
    const teamArea: Classifier = {
      ...areaClassifier,
      id: 'clf-area-team',
      owner: { workspaceId: 'ws-1', teamId: 'team-1' },
      stages: [
        { kind: 'human' },
        {
          kind: 'static',
          entries: [{ when: { fact: 'work.paths.planned', matchesAny: ['apps/web/**'] }, tags: ['design'] }]
        }
      ]
    }

    const effective = effectiveClassifiers({ workspace: [areaClassifier, riskClassifier], team: [teamArea] })

    expect(effective.map(item => `${item.name}:${item.id}`)).toEqual(['area:clf-area-team', 'risk:clf-risk'])

    const resolvedArea = effective.find(item => item.name === 'area')

    expect(resolvedArea).toBeDefined()

    if (resolvedArea === undefined) throw new Error('Expected resolved area classifier')
    const result = classify(resolvedArea, { 'work.paths.planned': knownPathSetFact(['apps/web/app.vue']) })

    expect(result.value).toEqual({ status: 'known', value: 'design' })
    expect(result.stage).toBe('static')
  })
})

describe('classifierOutputSchema', () => {
  const tags = [
    { name: 'frontend', description: 'Web UI.' },
    { name: 'backend', description: 'API and DB.' }
  ]

  it('validates cardinality "one" with valid tags, unsure, closed tag set, OneSentence reason, and no excess keys', () => {
    const schema = classifierOutputSchema({ tags, cardinality: 'one' })
    const jsonSchema = classifierOutputJsonSchema({ tags, cardinality: 'one' })
    const decode = (value: JsonValue) => Schema.decodeUnknownResult(schema)(value, { onExcessProperty: 'error' })

    expect(decode({ tag: 'frontend', reason: 'Changes are under apps/web.' })).toMatchObject({
      _tag: 'Success',
      success: { tag: 'frontend', reason: 'Changes are under apps/web.' }
    })
    expect(decode({ tag: 'unsure', reason: 'Inputs do not specify which area changed.' })).toMatchObject({
      _tag: 'Success',
      success: { tag: 'unsure', reason: 'Inputs do not specify which area changed.' }
    })
    expect(validateAgentOutput(jsonSchema, { tag: 'backend', reason: 'Touches the API service.' }).ok).toBe(true)
    expect(validateAgentOutput(jsonSchema, { tag: 'unsure', reason: 'Insufficient context.' }).ok).toBe(true)

    expect(decode({ tag: 'mobile', reason: 'Outside the closed tag set.' })._tag).toBe('Failure')
    expect(validateAgentOutput(jsonSchema, { tag: 'mobile', reason: 'Outside the closed tag set.' }).ok).toBe(false)
    expect(decode({ tag: 'frontend', reason: 'a'.repeat(301) })._tag).toBe('Failure')
    expect(validateAgentOutput(jsonSchema, { tag: 'frontend', reason: 'a'.repeat(301) }).ok).toBe(false)
    expect(decode({ tag: 'frontend', reason: '' })._tag).toBe('Failure')
    expect(decode({ tag: 'frontend', reason: '   ' })._tag).toBe('Failure')
    expect(validateAgentOutput(jsonSchema, { tag: 'frontend', reason: '   ' }).ok).toBe(false)
    expect(decode({ tag: 'frontend', reason: 'First.\nSecond.' })._tag).toBe('Failure')
    expect(validateAgentOutput(jsonSchema, { tag: 'frontend', reason: 'First.\nSecond.' }).ok).toBe(false)
    expect(decode({ tag: 'frontend', reason: 'First.\rSecond.' })._tag).toBe('Failure')
    expect(validateAgentOutput(jsonSchema, { tag: 'frontend', reason: 'First.\rSecond.' }).ok).toBe(false)
    expect(decode({ tag: 'frontend', reason: 'Valid reason.', extra: true })._tag).toBe('Failure')
    expect(validateAgentOutput(jsonSchema, { tag: 'frontend', reason: 'Valid reason.', extra: true }).ok).toBe(false)
  })

  it('validates cardinality "many" with valid tags, optional unsure: true, closed tag set, and no excess keys', () => {
    const schema = classifierOutputSchema({ tags: ['auth', 'billing'], cardinality: 'many' })
    const jsonSchema = classifierOutputJsonSchema({ tags: ['auth', 'billing'], cardinality: 'many' })
    const decode = (value: JsonValue) => Schema.decodeUnknownResult(schema)(value, { onExcessProperty: 'error' })

    expect(decode({ tags: ['auth', 'billing'], reason: 'Touches auth and billing.' })).toMatchObject({
      _tag: 'Success',
      success: { tags: ['auth', 'billing'], reason: 'Touches auth and billing.' }
    })
    expect(decode({ tags: [], unsure: true, reason: 'Inputs do not decide the tags.' })).toMatchObject({
      _tag: 'Success',
      success: { tags: [], unsure: true, reason: 'Inputs do not decide the tags.' }
    })
    expect(validateAgentOutput(jsonSchema, { tags: ['auth'], reason: 'Auth change.' }).ok).toBe(true)
    expect(validateAgentOutput(jsonSchema, { tags: [], unsure: true, reason: 'Not enough evidence.' }).ok).toBe(true)

    expect(decode({ tags: ['outside'], reason: 'Outside tag set.' })._tag).toBe('Failure')
    expect(validateAgentOutput(jsonSchema, { tags: ['outside'], reason: 'Outside tag set.' }).ok).toBe(false)
    expect(decode({ tags: ['unsure'], reason: 'Unsure is not a tag in many cardinality.' })._tag).toBe('Failure')
    expect(validateAgentOutput(jsonSchema, { tags: ['unsure'], reason: 'Not allowed.' }).ok).toBe(false)
    expect(decode({ tags: ['auth'], unsure: false, reason: 'Only unsure: true is valid.' })._tag).toBe('Failure')
    expect(validateAgentOutput(jsonSchema, { tags: ['auth'], unsure: false, reason: 'Only true.' }).ok).toBe(false)
    expect(decode({ tags: [], reason: 'Empty without unsure.' })._tag).toBe('Failure')
    expect(validateAgentOutput(jsonSchema, { tags: [], reason: 'Empty without unsure.' }).ok).toBe(false)
    expect(decode({ tags: ['auth', 'auth'], reason: 'Duplicate tags.' })._tag).toBe('Failure')
    expect(validateAgentOutput(jsonSchema, { tags: ['auth', 'auth'], reason: 'Duplicate tags.' }).ok).toBe(false)
    expect(decode({ tags: ['auth'], reason: '   ' })._tag).toBe('Failure')
    expect(decode({ tags: ['auth'], reason: 'Line 1.\nLine 2.' })._tag).toBe('Failure')
    expect(decode({ tags: ['auth'], reason: 'x'.repeat(301) })._tag).toBe('Failure')
    expect(decode({ tags: ['auth'], reason: 'Ok.', extra: 'nope' })._tag).toBe('Failure')
    expect(validateAgentOutput(jsonSchema, { tags: ['auth'], reason: 'Ok.', extra: 'nope' }).ok).toBe(false)
  })

  it('refuses empty tag sets and reserved "unsure" inside the tag set', () => {
    expect(() => classifierOutputSchema({ tags: [], cardinality: 'one' })).toThrow(/at least one tag/u)
    expect(() => classifierOutputSchema({ tags: ['unsure'], cardinality: 'one' })).toThrow(/reserved tag/u)
  })
})

describe('model stage evaluation and parsing', () => {
  const complexityClassifier = {
    name: 'complexity',
    cardinality: 'one' as const,
    tags: [
      { name: 'low', description: 'Small change.' },
      { name: 'high', description: 'Complex change.' }
    ],
    stages: [
      { kind: 'human' as const },
      {
        kind: 'static' as const,
        entries: [
          {
            when: { fact: 'work.paths.planned', matchesAny: ['docs/**'] },
            tags: ['low']
          }
        ]
      },
      {
        kind: 'model' as const,
        mode: 'live' as const,
        inputs: ['task.title' as const]
      }
    ]
  }

  it('uses model stage only when human and static are unknown, and hides shadow tags from routing', () => {
    // Static stage decides -> model stage is ignored even if provided.
    const staticWins = classify(
      complexityClassifier,
      { 'work.paths.planned': knownPathSetFact(['docs/guide.md']) },
      { labels: [] },
      { mode: 'live', status: 'tags', tags: ['high'], reason: 'Model thought high.' }
    )

    expect(staticWins.stage).toBe('static')
    expect(staticWins.value).toEqual({ status: 'known', value: 'low' })

    // Live model stage decides when human & static are unknown.
    const liveResult = classify(
      complexityClassifier,
      {},
      { labels: [] },
      { mode: 'live', status: 'tags', tags: ['high'], reason: 'Large refactor.', model: 'claude/haiku' }
    )

    expect(liveResult.stage).toBe('model')
    expect(liveResult.value).toEqual({ status: 'known', value: 'high' })
    expect(classifierResultToFactValue(liveResult)).toEqual({ status: 'known', value: 'high' })

    // Shadow model stage records tags in reasons while returning unknown for routing.
    const shadowResult = classify(
      complexityClassifier,
      {},
      { labels: [] },
      { mode: 'shadow', status: 'tags', tags: ['high'], reason: 'Large refactor.', model: 'claude/haiku' }
    )

    expect(shadowResult.value).toEqual({ status: 'unknown' })
    expect(classifierResultToFactValue(shadowResult)).toEqual({ status: 'unknown' })
    expect(shadowResult.reasons).toContainEqual({
      stage: 'model',
      code: 'shadow_mode',
      mode: 'shadow',
      tags: ['high'],
      reason: 'Large refactor.',
      model: 'claude/haiku'
    })
  })

  it('parses valid tags, unsure, and invalid output while preserving tentativeTags', () => {
    expect(
      parseClassifierModelOutput(
        { tags: ['low', 'high'], cardinality: 'one' },
        { tag: 'high', reason: 'Spans multiple services.' }
      )
    ).toEqual({
      kind: 'tags',
      tags: ['high'],
      reason: 'Spans multiple services.'
    })

    expect(
      parseClassifierModelOutput(
        { tags: ['auth', 'billing'], cardinality: 'many' },
        { tags: ['auth'], unsure: true, reason: 'Could be auth only.' }
      )
    ).toEqual({
      kind: 'unsure',
      reason: 'Could be auth only.',
      tentativeTags: ['auth']
    })

    expect(
      parseClassifierModelOutput(
        { tags: ['low', 'high'], cardinality: 'one' },
        { tag: 'extreme', reason: 'Outside allowed set.' }
      )
    ).toEqual({
      kind: 'invalid_output',
      reason: 'Outside allowed set.',
      tentativeTags: ['extreme']
    })

    expect(classifierVisibilityPartition({ workspaceId: 'ws-1' })).toBe('workspace:ws-1')
    expect(classifierVisibilityPartition({ workspaceId: 'ws-1', privateTeamId: 'team-p' })).toBe('team:team-p')
  })
})

describe('Classifier human corrections (KIT-830)', () => {
  it('validates tags against closed tag set and cardinality', () => {
    expect(validateClassifierCorrection(areaClassifier, ['design'])).toBeUndefined()
    expect(isClassifierCorrectionValid(areaClassifier, ['design'])).toBe(true)

    expect(validateClassifierCorrection(areaClassifier, ['unknown'])).toMatch(/outside/)
    expect(isClassifierCorrectionValid(areaClassifier, ['unknown'])).toBe(false)

    expect(validateClassifierCorrection(areaClassifier, ['design', 'backend'])).toMatch(/cardinality "one"/)
    expect(isClassifierCorrectionValid(areaClassifier, ['design', 'backend'])).toBe(false)

    expect(validateClassifierCorrection(riskClassifier, ['auth', 'billing'])).toBeUndefined()
    expect(validateClassifierCorrection(riskClassifier, ['auth', 'bogus'])).toMatch(/outside/)
  })

  it('prefers a valid correction over labels and static stages, and ignores outdated corrections', () => {
    const webSnapshot: FactSnapshot = {
      'work.paths.planned': knownPathSetFact(['apps/web/src/page.vue'])
    }

    const overridden = classify(areaClassifier, webSnapshot, {
      labels: ['area:backend'],
      correction: { tags: ['design'], by: 'user-1', at: '2027-01-01T00:00:00.000Z', classifierRevision: 1 }
    })

    expect(overridden.stage).toBe('human')
    expect(overridden.value).toEqual({ status: 'known', value: 'design' })
    expect(overridden.reasons).toEqual([
      {
        stage: 'human',
        code: 'correction_matched',
        tags: ['design'],
        by: 'user-1',
        at: '2027-01-01T00:00:00.000Z',
        classifierRevision: 1
      }
    ])

    const outdated = classify(areaClassifier, webSnapshot, {
      labels: ['area:backend'],
      correction: { tags: ['mobile'], by: 'user-1', at: '2027-01-01T00:00:00.000Z', classifierRevision: 1 }
    })

    expect(outdated.stage).toBe('human')
    expect(outdated.value).toEqual({ status: 'known', value: 'backend' })
    expect(outdated.reasons).toEqual([
      {
        stage: 'human',
        code: 'correction_outdated',
        tags: ['mobile'],
        by: 'user-1',
        at: '2027-01-01T00:00:00.000Z',
        classifierRevision: 1
      },
      { stage: 'human', code: 'label_matched', labels: ['area:backend'] }
    ])
  })
})

describe('Classifier model stage defaults, re-input reset, and agreementErrorRate (KIT-843)', () => {
  it('defaults new model stages to shadow with 0.05 errorRate and marks explicit live as skipped', () => {
    const omitted = resolveClassifierModelStageTransition({
      nextStages: [{ kind: 'human' }, { kind: 'model', inputs: ['task.title'] }]
    })

    expect(omitted.stages).toEqual([{ kind: 'human' }, { kind: 'model', mode: 'shadow', inputs: ['task.title'] }])
    expect(omitted.startAgreementExperiment).toBe(true)
    expect(omitted.stopAgreementExperiment).toBe(false)
    expect(omitted.agreementErrorRate).toBe(0.05)
    expect(omitted.shadowSkipped).toBe(false)

    const withRate = resolveClassifierModelStageTransition({
      nextStages: [{ kind: 'human' }, { kind: 'model', inputs: ['task.title'], agreementErrorRate: 0.1 }]
    })

    expect(withRate.agreementErrorRate).toBe(0.1)
    expect(withRate.startAgreementExperiment).toBe(true)

    const explicitLive = resolveClassifierModelStageTransition({
      nextStages: [{ kind: 'human' }, { kind: 'model', mode: 'live', inputs: ['task.title'] }]
    })

    expect(explicitLive.stages).toEqual([{ kind: 'human' }, { kind: 'model', mode: 'live', inputs: ['task.title'] }])
    expect(explicitLive.startAgreementExperiment).toBe(false)
    expect(explicitLive.shadowSkipped).toBe(true)
  })

  it('resets a live stage to shadow when its inputs change unless live is set in the same edit', () => {
    const previous = [
      { kind: 'human' as const },
      { kind: 'model' as const, mode: 'live' as const, inputs: ['task.title' as const] }
    ]

    // Unchanged inputs (even reordered) with mode omitted keeps live.
    const unchanged = resolveClassifierModelStageTransition({
      previousStages: previous,
      nextStages: [{ kind: 'human' }, { kind: 'model', inputs: ['task.title'] }]
    })

    expect(unchanged.stages[1]).toEqual({ kind: 'model', mode: 'live', inputs: ['task.title'] })
    expect(unchanged.startAgreementExperiment).toBe(false)
    expect(unchanged.shadowSkipped).toBe(false)

    // Changed inputs without mode resets to shadow and starts a new agreement Experiment.
    const reinput = resolveClassifierModelStageTransition({
      previousStages: previous,
      nextStages: [{ kind: 'human' }, { kind: 'model', inputs: ['task.title', 'work.paths'] }]
    })

    expect(reinput.stages[1]).toEqual({ kind: 'model', mode: 'shadow', inputs: ['task.title', 'work.paths'] })
    expect(reinput.startAgreementExperiment).toBe(true)
    expect(reinput.stopAgreementExperiment).toBe(true)
    expect(reinput.shadowSkipped).toBe(false)
    expect(reinput.agreementErrorRate).toBe(0.05)

    // Changed inputs with explicit mode: 'live' stays live and marks skipped.
    const reinputLive = resolveClassifierModelStageTransition({
      previousStages: previous,
      nextStages: [{ kind: 'human' }, { kind: 'model', mode: 'live', inputs: ['task.title', 'work.paths'] }]
    })

    expect(reinputLive.stages[1]).toEqual({ kind: 'model', mode: 'live', inputs: ['task.title', 'work.paths'] })
    expect(reinputLive.startAgreementExperiment).toBe(false)
    expect(reinputLive.stopAgreementExperiment).toBe(true)
    expect(reinputLive.shadowSkipped).toBe(true)
  })

  it('rejects out-of-range agreementErrorRate values in ClassifierCreate', () => {
    for (const bad of [0, -0.1, 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const msg = decodeFailureMessage({
        name: 'area',
        description: 'Area',
        cardinality: 'one',
        tags: [{ name: 'frontend', description: 'UI' }],
        stages: [{ kind: 'model', inputs: ['task.title'], agreementErrorRate: bad }]
      })

      expect(msg.length).toBeGreaterThan(0)
    }

    const ok = Schema.decodeSync(ClassifierCreate)({
      name: 'area',
      description: 'Area',
      cardinality: 'one',
      tags: [{ name: 'frontend', description: 'UI' }],
      stages: [{ kind: 'model', inputs: ['task.title'], agreementErrorRate: 0.1 }]
    })

    expect(ok.stages[0]).toEqual({ kind: 'model', inputs: ['task.title'], agreementErrorRate: 0.1 })
  })
})
