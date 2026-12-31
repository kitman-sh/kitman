import * as Schema from 'effect/Schema'
import { describe, expect, it } from 'vitest'
import type { JsonValue } from './runtime-type'
import {
  ClassifierCreate,
  classifierFactDefinition,
  classifierFactName,
  classifierResultToFactValue,
  classify,
  effectiveClassifiers,
  knownPathSetFact,
  knownSetFact,
  knownStringFact,
  unknownFact,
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
    ).toContain('human then static')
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
