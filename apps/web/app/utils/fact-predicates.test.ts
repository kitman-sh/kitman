import { ClassifierFactCatalogue, buildAgentRuleFactCatalogue } from '@kitman/core/browser'
import type { Classifier } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import {
  applyFactChangeToLeaf,
  classifierTagOptionsMap,
  draftToPredicate,
  emptyPredicateDraft,
  emptyPredicateLeafDraft,
  operatorsForFact,
  parseFactRowValue,
  predicateToDraft,
  validatePredicateDraft
} from './fact-predicates'

const areaClassifier: Classifier = {
  id: 'clf-area',
  owner: { workspaceId: 'ws-1' },
  name: 'area',
  description: 'Product area',
  cardinality: 'one',
  tags: [
    { name: 'frontend', description: 'Web UI' },
    { name: 'backend', description: 'API and DB' }
  ],
  stages: [{ kind: 'human' }, { kind: 'static', entries: [] }],
  revision: 1,
  createdBy: 'user-1',
  createdAt: '2026-12-31T10:00:00.000Z'
}

const riskClassifier: Classifier = {
  id: 'clf-risk',
  owner: { workspaceId: 'ws-1' },
  name: 'risk',
  description: 'Change risk flags',
  cardinality: 'many',
  tags: [
    { name: 'auth', description: 'Auth logic' },
    { name: 'billing', description: 'Billing logic' }
  ],
  stages: [{ kind: 'human' }, { kind: 'static', entries: [] }],
  revision: 1,
  createdBy: 'user-1',
  createdAt: '2026-12-31T10:00:00.000Z'
}

describe('fact-predicates utilities', () => {
  test('offers only the operators supported by each Fact type and never exposes tag.* in Classifiers', () => {
    expect(Object.keys(ClassifierFactCatalogue).some(name => name.startsWith('tag.'))).toBe(false)

    const ruleCatalogue = buildAgentRuleFactCatalogue([areaClassifier, riskClassifier])

    expect(operatorsForFact(ruleCatalogue, 'task.priority')).toEqual(['is', 'in', 'unknown'])
    expect(operatorsForFact(ruleCatalogue, 'tag.area')).toEqual(['is', 'in', 'unknown'])
    expect(operatorsForFact(ruleCatalogue, 'tag.risk')).toEqual(['has', 'hasAny', 'unknown'])
    expect(operatorsForFact(ruleCatalogue, 'work.diff.lines')).toEqual([
      'is',
      'in',
      'lt',
      'lte',
      'gt',
      'gte',
      'unknown'
    ])
    expect(operatorsForFact(ruleCatalogue, 'work.paths.planned')).toEqual(['matchesAny', 'unknown'])
    expect(operatorsForFact(ruleCatalogue, 'repo.path')).toEqual(['is', 'in', 'matchesAny', 'unknown'])
    expect(operatorsForFact(ruleCatalogue, 'task.labels')).toEqual(['has', 'hasAny', 'unknown'])
  })

  test('resets an incompatible operator when changing Facts', () => {
    const ruleCatalogue = buildAgentRuleFactCatalogue([areaClassifier, riskClassifier])
    const tagOptions = classifierTagOptionsMap([areaClassifier, riskClassifier])
    const leaf = emptyPredicateLeafDraft(ruleCatalogue, 'work.diff.lines')

    leaf.operator = 'gte'
    leaf.valueText = '500'

    applyFactChangeToLeaf(leaf, 'tag.area', ruleCatalogue, tagOptions)

    expect(leaf.operator).toBe('is')
    expect(leaf.valueText).toBe('frontend')

    applyFactChangeToLeaf(leaf, 'work.paths.planned', ruleCatalogue, tagOptions)
    expect(leaf.operator).toBe('matchesAny')
    expect(leaf.valueText).toBe('')
  })

  test('round-trips structured predicates including combinators and negation', () => {
    const ruleCatalogue = buildAgentRuleFactCatalogue([areaClassifier, riskClassifier])
    const tagOptions = classifierTagOptionsMap([areaClassifier, riskClassifier])

    const predicate = {
      all: [
        { fact: 'tag.area', is: 'frontend' },
        { not: { fact: 'work.diff.lines', gt: 300 } },
        { fact: 'tag.risk', hasAny: ['auth'] }
      ]
    } as const

    const draft = predicateToDraft(predicate)

    expect(validatePredicateDraft(draft, ruleCatalogue, { tagOptions })).toBeUndefined()
    expect(draftToPredicate(draft, ruleCatalogue, tagOptions)).toEqual(predicate)
    expect(draftToPredicate(emptyPredicateDraft(), ruleCatalogue, tagOptions)).toBeUndefined()
  })

  test('validates integer and closed tag Fact rows for Try it', () => {
    const ruleCatalogue = buildAgentRuleFactCatalogue([areaClassifier, riskClassifier])
    const diffLines = ruleCatalogue['work.diff.lines']
    const tagArea = ruleCatalogue['tag.area']
    const tagRisk = ruleCatalogue['tag.risk']
    const plannedPaths = ruleCatalogue['work.paths.planned']

    if (!diffLines || !tagArea || !tagRisk || !plannedPaths) {
      throw new Error('Expected Fact definitions to exist in rule catalogue')
    }

    expect(parseFactRowValue('work.diff.lines', diffLines, '120', [])).toEqual({
      ok: true,
      value: 120
    })
    expect(parseFactRowValue('work.diff.lines', diffLines, 180, [])).toEqual({
      ok: true,
      value: 180
    })
    expect(parseFactRowValue('work.diff.lines', diffLines, '12.5', []).ok).toBe(false)
    expect(parseFactRowValue('work.diff.lines', diffLines, '9007199254740992', []).ok).toBe(false)
    expect(parseFactRowValue('tag.area', tagArea, 'unknown-tag', []).ok).toBe(false)
    expect(parseFactRowValue('tag.risk', tagRisk, '', ['auth', 'billing'])).toEqual({
      ok: true,
      value: ['auth', 'billing']
    })
    expect(parseFactRowValue('work.paths.planned', plannedPaths, 'apps/web/a.vue, apps/web/b.vue', [])).toEqual({
      ok: true,
      value: ['apps/web/a.vue', 'apps/web/b.vue']
    })
  })

  test('explains Classifiers failed to load instead of invalid Fact for tag.* when unavailable', () => {
    const emptyCatalogue = buildAgentRuleFactCatalogue([])
    const draft = predicateToDraft({ fact: 'tag.area', is: 'frontend' })

    const error = validatePredicateDraft(draft, emptyCatalogue, { classifiersUnavailable: true })

    expect(error).toContain('Classifiers failed to load')
    expect(error).not.toContain('Choose a valid Fact')
  })
})
