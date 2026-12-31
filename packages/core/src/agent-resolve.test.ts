import { describe, expect, it } from '@effect/vitest'
import { validateGivenFacts } from './agent-resolve'
import type { AgentRuleClassifierRef } from './agent-rule'
import type { JsonValue } from './runtime-type'

const areaClassifier: AgentRuleClassifierRef = {
  name: 'area',
  description: 'Primary product area',
  cardinality: 'one',
  tags: [
    { name: 'backend', description: 'API and server' },
    { name: 'frontend', description: 'Web UI' },
    { name: 'design', description: 'Design system' }
  ]
}

const riskClassifier: AgentRuleClassifierRef = {
  name: 'risk',
  description: 'Risk areas touched',
  cardinality: 'many',
  tags: [
    { name: 'auth', description: 'Authentication' },
    { name: 'billing', description: 'Payments' },
    { name: 'migrations', description: 'Database migrations' }
  ]
}

const classifiers = [areaClassifier, riskClassifier]

describe('validateGivenFacts', () => {
  it('accepts valid platform, work, and tag Facts and normalizes sets', () => {
    const result = validateGivenFacts(
      {
        'run.loop': 'build',
        'run.depth': 2,
        'step.attempt': 1,
        'task.priority': 'high',
        'task.labels': ['bug', 'area:frontend', 'bug'],
        'repo.path': 'kitman-sh/kitman',
        'work.paths.planned': ['apps/web/b.vue', 'apps/web/a.vue', 'apps/web/b.vue'],
        'work.diff.lines': 120,
        'work.diff.files': 3,
        'tag.area': 'frontend',
        'tag.risk': ['billing', 'auth', 'billing']
      },
      classifiers
    )

    expect(result).toMatchObject({
      ok: true,
      facts: {
        'run.loop': { status: 'known', value: 'build' },
        'run.depth': { status: 'known', value: 2 },
        'task.priority': { status: 'known', value: 'high' },
        'task.labels': { status: 'known', value: ['area:frontend', 'bug'] },
        'work.paths.planned': { status: 'known', value: ['apps/web/a.vue', 'apps/web/b.vue'] },
        'tag.area': { status: 'known', value: 'frontend' },
        'tag.risk': { status: 'known', value: ['auth', 'billing'] }
      }
    })
  })

  it('accepts empty arrays for string_set, path_set, and many-cardinality tag Facts', () => {
    const result = validateGivenFacts(
      {
        'task.labels': [],
        'work.paths.changed': [],
        'tag.risk': []
      },
      classifiers
    )

    expect(result).toMatchObject({
      ok: true,
      facts: { 'tag.risk': { status: 'known', value: [] } }
    })
  })

  it('refuses unknown Facts and unknown tag Classifiers, naming the Fact', () => {
    expect(validateGivenFacts({ 'foo.bar': 'baz' }, classifiers)).toMatchObject({
      ok: false,
      error: expect.stringContaining('foo.bar')
    })

    expect(validateGivenFacts({ 'tag.missing': 'x' }, classifiers)).toMatchObject({
      ok: false,
      error: expect.stringContaining('tag.missing')
    })
  })

  it('refuses values of the wrong type, naming the Fact', () => {
    const cases: readonly [string, JsonValue][] = [
      ['run.loop', 42],
      ['run.depth', 1.5],
      ['run.depth', '2'],
      ['work.diff.lines', true],
      ['task.team', null],
      ['task.labels', 'bug'],
      ['task.labels', ['bug', 123]],
      ['work.paths.planned', 'apps/web/a.ts'],
      ['repo.path', ['owner/repo']],
      ['task.priority', 'critical'],
      ['task.priority', 1]
    ]

    for (const [name, value] of cases) {
      expect(validateGivenFacts({ [name]: value }, classifiers)).toMatchObject({
        ok: false,
        error: expect.stringContaining(name)
      })
    }
  })

  it('refuses tags outside the closed set or violating Classifier cardinality, naming the Fact', () => {
    expect(validateGivenFacts({ 'tag.area': ['frontend'] }, classifiers)).toMatchObject({
      ok: false,
      error: expect.stringContaining('tag.area')
    })

    expect(validateGivenFacts({ 'tag.area': 'mobile' }, classifiers)).toMatchObject({
      ok: false,
      error: expect.stringContaining('mobile')
    })

    expect(validateGivenFacts({ 'tag.risk': 'auth' }, classifiers)).toMatchObject({
      ok: false,
      error: expect.stringContaining('tag.risk')
    })

    expect(validateGivenFacts({ 'tag.risk': ['auth', 'unknown-tag'] }, classifiers)).toMatchObject({
      ok: false,
      error: expect.stringContaining('unknown-tag')
    })
  })
})
