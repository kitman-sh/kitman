import { describe, expect, it } from 'vitest'
import * as Schema from 'effect/Schema'
import type { JsonValue } from './runtime-type'
import {
  createFactCatalogue,
  evaluate,
  FactPredicate,
  factPredicateNames,
  factPredicateWords,
  knownIntFact,
  knownNumberFact,
  knownPathSetFact,
  knownSetFact,
  knownStringFact,
  makeFactPredicateSchema,
  matchesGlob,
  PlatformFactNames,
  unknownFact,
  withStepAttemptFact,
  WorkFactCatalogue,
  WorkFactNames,
  type FactSnapshot
} from './index'

const decodePredicate = Schema.decodeUnknownSync(FactPredicate)

const decodeFailureMessage = (schema: Schema.Codec<FactPredicate>, input: JsonValue): string => {
  try {
    Schema.decodeUnknownSync(schema)(input)
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }

  throw new Error(`Expected schema validation to fail for: ${JSON.stringify(input)}`)
}

const fullSnapshot = (): FactSnapshot => ({
  'run.loop': knownStringFact('build'),
  'run.purpose': knownStringFact('pm:retry'),
  'run.depth': knownIntFact(1),
  'step.agent': knownStringFact('agent-implementer'),
  'step.role': knownStringFact('implementer'),
  'step.attempt': knownIntFact(2),
  'step.round': knownIntFact(3),
  'task.type': knownStringFact('Bug'),
  'task.labels': knownSetFact(['backend', 'urgent']),
  'task.team': knownStringFact('team-1'),
  'task.priority': knownStringFact('high'),
  'task.mission': knownStringFact('mission-1'),
  'repo.binding': knownStringFact('repo-1'),
  'repo.path': knownStringFact('kitman-sh/kitman')
})

const unknownSnapshot = (): FactSnapshot => Object.fromEntries(PlatformFactNames.map(name => [name, unknownFact]))

describe('Fact catalogue & registry', () => {
  it('defines the closed 14 platform Facts across run, step, task, and repo namespaces', () => {
    expect([...PlatformFactNames].sort()).toEqual(
      [
        'repo.binding',
        'repo.path',
        'run.depth',
        'run.loop',
        'run.purpose',
        'step.agent',
        'step.attempt',
        'step.round',
        'step.role',
        'task.labels',
        'task.mission',
        'task.priority',
        'task.team',
        'task.type'
      ].sort()
    )
  })

  it('allows work.*, tag.*, and budget.* extensions without overriding platform Facts', () => {
    const catalogue = createFactCatalogue({
      'work.paths.planned': { type: 'path' },
      'tag.area': { type: 'string_set' },
      'budget.remaining': { type: 'number' }
    })

    const extendedSchema = makeFactPredicateSchema(catalogue)

    expect(Schema.decodeSync(extendedSchema)({ fact: 'work.paths.planned', matchesAny: ['packages/**'] })).toEqual({
      fact: 'work.paths.planned',
      matchesAny: ['packages/**']
    })
    expect(Schema.decodeSync(extendedSchema)({ fact: 'tag.area', has: 'backend' })).toEqual({
      fact: 'tag.area',
      has: 'backend'
    })
    expect(Schema.decodeSync(extendedSchema)({ fact: 'budget.remaining', gte: 10.5 })).toEqual({
      fact: 'budget.remaining',
      gte: 10.5
    })

    expect(() => createFactCatalogue({ 'run.loop': { type: 'string' } })).toThrow(/built-in platform Fact/)
    expect(() => createFactCatalogue({ 'custom.foo': { type: 'string' } })).toThrow(/extensible namespaces/)
  })

  it('updates only step.attempt via withStepAttemptFact', () => {
    const original = fullSnapshot()
    const updated = withStepAttemptFact(original, 4)

    expect(updated['step.attempt']).toEqual({ status: 'known', value: 4 })
    expect(updated['step.round']).toEqual({ status: 'known', value: 3 })
    expect(updated['task.type']).toEqual({ status: 'known', value: 'Bug' })
    expect(original['step.attempt']).toEqual({ status: 'known', value: 2 })
  })
})

describe('FactPredicate evaluation (AC1)', () => {
  it('evaluates every operator on string, id, enum, int, string_set, and path Fact types', () => {
    const snapshot = fullSnapshot()

    // string
    expect(evaluate({ fact: 'run.loop', is: 'build' }, snapshot)).toEqual({ result: true, facts: ['run.loop'] })
    expect(evaluate({ fact: 'run.loop', is: 'review' }, snapshot)).toEqual({ result: false, facts: ['run.loop'] })
    expect(evaluate({ fact: 'run.purpose', in: ['pm:retry', 'scheduled'] }, snapshot)).toEqual({
      result: true,
      facts: ['run.purpose']
    })
    expect(evaluate({ fact: 'run.purpose', in: ['manual'] }, snapshot)).toEqual({
      result: false,
      facts: ['run.purpose']
    })
    expect(evaluate({ fact: 'run.loop', unknown: true }, snapshot)).toEqual({ result: false, facts: ['run.loop'] })

    // id
    expect(evaluate({ fact: 'step.agent', is: 'agent-implementer' }, snapshot)).toEqual({
      result: true,
      facts: ['step.agent']
    })
    expect(evaluate({ fact: 'task.team', in: ['team-1', 'team-2'] }, snapshot)).toEqual({
      result: true,
      facts: ['task.team']
    })
    expect(evaluate({ fact: 'repo.binding', is: 'repo-2' }, snapshot)).toEqual({
      result: false,
      facts: ['repo.binding']
    })
    expect(evaluate({ fact: 'task.mission', unknown: true }, snapshot)).toEqual({
      result: false,
      facts: ['task.mission']
    })

    // enum
    expect(evaluate({ fact: 'task.priority', is: 'high' }, snapshot)).toEqual({
      result: true,
      facts: ['task.priority']
    })
    expect(evaluate({ fact: 'task.priority', in: ['urgent', 'high'] }, snapshot)).toEqual({
      result: true,
      facts: ['task.priority']
    })
    expect(evaluate({ fact: 'task.priority', in: ['low', 'none'] }, snapshot)).toEqual({
      result: false,
      facts: ['task.priority']
    })
    expect(evaluate({ fact: 'task.priority', unknown: true }, snapshot)).toEqual({
      result: false,
      facts: ['task.priority']
    })

    // int
    expect(evaluate({ fact: 'step.attempt', is: 2 }, snapshot)).toEqual({ result: true, facts: ['step.attempt'] })
    expect(evaluate({ fact: 'step.attempt', is: 3 }, snapshot)).toEqual({ result: false, facts: ['step.attempt'] })
    expect(evaluate({ fact: 'step.round', in: [1, 3, 5] }, snapshot)).toEqual({ result: true, facts: ['step.round'] })
    expect(evaluate({ fact: 'step.round', in: [1, 2] }, snapshot)).toEqual({ result: false, facts: ['step.round'] })
    expect(evaluate({ fact: 'step.attempt', lt: 3 }, snapshot)).toEqual({ result: true, facts: ['step.attempt'] })
    expect(evaluate({ fact: 'step.attempt', lt: 2 }, snapshot)).toEqual({ result: false, facts: ['step.attempt'] })
    expect(evaluate({ fact: 'step.attempt', lte: 2 }, snapshot)).toEqual({ result: true, facts: ['step.attempt'] })
    expect(evaluate({ fact: 'step.attempt', lte: 1 }, snapshot)).toEqual({ result: false, facts: ['step.attempt'] })
    expect(evaluate({ fact: 'run.depth', gt: 0 }, snapshot)).toEqual({ result: true, facts: ['run.depth'] })
    expect(evaluate({ fact: 'run.depth', gt: 1 }, snapshot)).toEqual({ result: false, facts: ['run.depth'] })
    expect(evaluate({ fact: 'run.depth', gte: 1 }, snapshot)).toEqual({ result: true, facts: ['run.depth'] })
    expect(evaluate({ fact: 'run.depth', gte: 2 }, snapshot)).toEqual({ result: false, facts: ['run.depth'] })
    expect(evaluate({ fact: 'step.round', unknown: true }, snapshot)).toEqual({ result: false, facts: ['step.round'] })

    // number (fractional values, e.g. extension budget.remaining)
    const numberSnapshot: FactSnapshot = { 'budget.remaining': knownNumberFact(12.5) }
    expect(evaluate({ fact: 'budget.remaining', is: 12.5 }, numberSnapshot)).toEqual({
      result: true,
      facts: ['budget.remaining']
    })
    expect(evaluate({ fact: 'budget.remaining', is: 12 }, numberSnapshot)).toEqual({
      result: false,
      facts: ['budget.remaining']
    })
    expect(evaluate({ fact: 'budget.remaining', in: [10.25, 12.5] }, numberSnapshot)).toEqual({
      result: true,
      facts: ['budget.remaining']
    })
    expect(evaluate({ fact: 'budget.remaining', in: [10.25, 15.75] }, numberSnapshot)).toEqual({
      result: false,
      facts: ['budget.remaining']
    })
    expect(evaluate({ fact: 'budget.remaining', lt: 12.6 }, numberSnapshot)).toEqual({
      result: true,
      facts: ['budget.remaining']
    })
    expect(evaluate({ fact: 'budget.remaining', lt: 12.5 }, numberSnapshot)).toEqual({
      result: false,
      facts: ['budget.remaining']
    })
    expect(evaluate({ fact: 'budget.remaining', lte: 12.5 }, numberSnapshot)).toEqual({
      result: true,
      facts: ['budget.remaining']
    })
    expect(evaluate({ fact: 'budget.remaining', lte: 12.4 }, numberSnapshot)).toEqual({
      result: false,
      facts: ['budget.remaining']
    })
    expect(evaluate({ fact: 'budget.remaining', gt: 12.4 }, numberSnapshot)).toEqual({
      result: true,
      facts: ['budget.remaining']
    })
    expect(evaluate({ fact: 'budget.remaining', gt: 12.5 }, numberSnapshot)).toEqual({
      result: false,
      facts: ['budget.remaining']
    })
    expect(evaluate({ fact: 'budget.remaining', gte: 12.5 }, numberSnapshot)).toEqual({
      result: true,
      facts: ['budget.remaining']
    })
    expect(evaluate({ fact: 'budget.remaining', gte: 12.6 }, numberSnapshot)).toEqual({
      result: false,
      facts: ['budget.remaining']
    })
    expect(evaluate({ fact: 'budget.remaining', unknown: true }, numberSnapshot)).toEqual({
      result: false,
      facts: ['budget.remaining']
    })
    expect(evaluate({ fact: 'budget.remaining', unknown: true }, { 'budget.remaining': unknownFact })).toEqual({
      result: true,
      facts: ['budget.remaining']
    })
    expect(evaluate({ fact: 'budget.remaining', gte: 0 }, { 'budget.remaining': unknownFact })).toEqual({
      result: false,
      facts: ['budget.remaining']
    })
    expect(evaluate({ fact: 'budget.remaining', gte: 0 }, {})).toEqual({
      result: false,
      facts: ['budget.remaining']
    })

    // string_set
    expect(evaluate({ fact: 'task.labels', has: 'backend' }, snapshot)).toEqual({
      result: true,
      facts: ['task.labels']
    })
    expect(evaluate({ fact: 'task.labels', has: 'frontend' }, snapshot)).toEqual({
      result: false,
      facts: ['task.labels']
    })
    expect(evaluate({ fact: 'task.labels', hasAny: ['frontend', 'urgent'] }, snapshot)).toEqual({
      result: true,
      facts: ['task.labels']
    })
    expect(evaluate({ fact: 'task.labels', hasAny: ['frontend', 'docs'] }, snapshot)).toEqual({
      result: false,
      facts: ['task.labels']
    })
    expect(evaluate({ fact: 'task.labels', unknown: true }, snapshot)).toEqual({
      result: false,
      facts: ['task.labels']
    })

    // path
    expect(evaluate({ fact: 'repo.path', is: 'kitman-sh/kitman' }, snapshot)).toEqual({
      result: true,
      facts: ['repo.path']
    })
    expect(evaluate({ fact: 'repo.path', in: ['other/repo', 'kitman-sh/kitman'] }, snapshot)).toEqual({
      result: true,
      facts: ['repo.path']
    })
    expect(evaluate({ fact: 'repo.path', matchesAny: ['other/*', 'kitman-sh/*'] }, snapshot)).toEqual({
      result: true,
      facts: ['repo.path']
    })
    expect(evaluate({ fact: 'repo.path', matchesAny: ['other/*'] }, snapshot)).toEqual({
      result: false,
      facts: ['repo.path']
    })
    expect(evaluate({ fact: 'repo.path', unknown: true }, snapshot)).toEqual({ result: false, facts: ['repo.path'] })
  })

  it('matches globs without regex semantics and respects **/ segment boundaries', () => {
    expect(matchesGlob('kitman-sh/kitman', 'kitman-sh/*')).toBe(true)
    expect(matchesGlob('kitman-sh/a/b', 'kitman-sh/*')).toBe(false)

    // Trailing `/**`
    expect(matchesGlob('kitman-sh/a/b', 'kitman-sh/**')).toBe(true)
    expect(matchesGlob('a/b', 'a/**')).toBe(true)
    expect(matchesGlob('a/b/c', 'a/**')).toBe(true)
    expect(matchesGlob('a/', 'a/**')).toBe(true)
    expect(matchesGlob('a', 'a/**')).toBe(false)
    expect(matchesGlob('ab', 'a/**')).toBe(false)

    // Leading and middle `**/` positive cases
    expect(matchesGlob('facts.ts', '**/*.ts')).toBe(true)
    expect(matchesGlob('a/b/facts.ts', '**/*.ts')).toBe(true)
    expect(matchesGlob('bar.ts', '**/bar.ts')).toBe(true)
    expect(matchesGlob('x/bar.ts', '**/bar.ts')).toBe(true)
    expect(matchesGlob('x/y/bar.ts', '**/bar.ts')).toBe(true)
    expect(matchesGlob('/bar.ts', '**/bar.ts')).toBe(true)
    expect(matchesGlob('packages/core/src/facts.ts', 'packages/**/src/*.ts')).toBe(true)
    expect(matchesGlob('packages/src/facts.ts', 'packages/**/src/*.ts')).toBe(true)
    expect(matchesGlob('packages/a/b/src/facts.ts', 'packages/**/src/*.ts')).toBe(true)
    expect(matchesGlob('a/b', 'a/**/b')).toBe(true)
    expect(matchesGlob('a/x/b', 'a/**/b')).toBe(true)
    expect(matchesGlob('a/x/y/b', 'a/**/b')).toBe(true)
    expect(matchesGlob('a/', 'a/**/')).toBe(true)
    expect(matchesGlob('a/x/', 'a/**/')).toBe(true)
    expect(matchesGlob('a/x/y/', 'a/**/')).toBe(true)

    // `**/` must not match partial segment suffixes
    expect(matchesGlob('xbar.ts', '**/bar.ts')).toBe(false)
    expect(matchesGlob('a/xbar.ts', '**/bar.ts')).toBe(false)
    expect(matchesGlob('packages/xsrc/a.ts', 'packages/**/src/*.ts')).toBe(false)
    expect(matchesGlob('a/xb', 'a/**/b')).toBe(false)
    expect(matchesGlob('a/x', 'a/**/')).toBe(false)
    expect(matchesGlob('a', 'a/**/')).toBe(false)
    expect(matchesGlob('a/b/c', 'a/**/b')).toBe(false)

    // Non-boundary `foo**/bar` behaves as `**` followed by `/`
    expect(matchesGlob('foo/bar', 'foo**/bar')).toBe(true)
    expect(matchesGlob('foox/bar', 'foo**/bar')).toBe(true)
    expect(matchesGlob('foo/x/bar', 'foo**/bar')).toBe(true)
    expect(matchesGlob('foobar', 'foo**/bar')).toBe(false)

    // Regex metacharacters match literally
    expect(matchesGlob('a.ts', 'a.ts')).toBe(true)
    expect(matchesGlob('aXts', 'a.ts')).toBe(false)
    expect(matchesGlob('foo+bar(1).ts', 'foo+bar(1).ts')).toBe(true)
    expect(matchesGlob('foo+bar(1).ts', 'foo+.*')).toBe(false)
    expect(matchesGlob('a1', 'a?')).toBe(true)
    expect(matchesGlob('a/', 'a?')).toBe(false)
  })

  it('evaluates every operator other than unknown: true to false on unknown and absent Facts', () => {
    const snapshot = unknownSnapshot()

    const cases: readonly FactPredicate[] = [
      { fact: 'run.loop', is: 'build' },
      { fact: 'run.loop', in: ['build'] },
      { fact: 'step.agent', is: 'agent-implementer' },
      { fact: 'task.priority', is: 'high' },
      { fact: 'task.priority', in: ['high'] },
      { fact: 'step.round', is: 1 },
      { fact: 'step.round', in: [1] },
      { fact: 'step.round', lt: 10 },
      { fact: 'step.round', lte: 10 },
      { fact: 'step.round', gt: 0 },
      { fact: 'step.round', gte: 0 },
      { fact: 'task.labels', has: 'backend' },
      { fact: 'task.labels', hasAny: ['backend'] },
      { fact: 'repo.path', is: 'kitman-sh/kitman' },
      { fact: 'repo.path', in: ['kitman-sh/kitman'] },
      { fact: 'repo.path', matchesAny: ['**'] }
    ]

    for (const predicate of cases) {
      expect(evaluate(predicate, snapshot).result).toBe(false)
      expect(evaluate(predicate, {}).result).toBe(false)
    }

    expect(evaluate({ fact: 'task.type', unknown: true }, snapshot)).toEqual({
      result: true,
      facts: ['task.type']
    })
    expect(evaluate({ fact: 'task.type', unknown: true }, {})).toEqual({
      result: true,
      facts: ['task.type']
    })
  })

  it('documents and verifies how not, any, and all combine with unknown Facts', () => {
    const snapshot: FactSnapshot = {
      'run.loop': knownStringFact('build'),
      'task.type': unknownFact,
      'step.round': unknownFact
    }

    // `not` negates the boolean result, so `not` of a false-by-unknown predicate is `true`.
    expect(evaluate({ not: { fact: 'task.type', is: 'Bug' } }, snapshot)).toEqual({
      result: true,
      facts: ['task.type']
    })
    expect(evaluate({ not: { fact: 'task.type', unknown: true } }, snapshot)).toEqual({
      result: false,
      facts: ['task.type']
    })

    // `all` is false when any branch is false-by-unknown, and reports all read Facts.
    expect(
      evaluate(
        {
          all: [
            { fact: 'run.loop', is: 'build' },
            { fact: 'task.type', is: 'Bug' }
          ]
        },
        snapshot
      )
    ).toEqual({
      result: false,
      facts: ['run.loop', 'task.type']
    })
    expect(evaluate({ all: [] }, snapshot)).toEqual({ result: true, facts: [] })

    // `any` is true if a known branch is true, and false if all branches are false-by-unknown.
    expect(
      evaluate(
        {
          any: [
            { fact: 'task.type', is: 'Bug' },
            { fact: 'run.loop', is: 'build' }
          ]
        },
        snapshot
      )
    ).toEqual({
      result: true,
      facts: ['run.loop', 'task.type']
    })
    expect(
      evaluate(
        {
          any: [
            { fact: 'task.type', is: 'Bug' },
            { fact: 'step.round', gte: 2 }
          ]
        },
        snapshot
      )
    ).toEqual({
      result: false,
      facts: ['step.round', 'task.type']
    })
    expect(evaluate({ any: [] }, snapshot)).toEqual({ result: false, facts: [] })
  })
})

describe('FactPredicate schema validation (AC2)', () => {
  it('accepts valid predicates across all operators and combinators', () => {
    const valid: FactPredicate = {
      all: [
        { fact: 'run.loop', is: 'build' },
        { fact: 'task.priority', in: ['urgent', 'high'] },
        { fact: 'task.labels', hasAny: ['backend', 'infra'] },
        { fact: 'repo.path', matchesAny: ['kitman-sh/*'] },
        { fact: 'step.attempt', gte: 1 },
        { any: [{ fact: 'step.round', unknown: true }, { not: { fact: 'step.round', lt: 2 } }] }
      ]
    }

    expect(decodePredicate(valid)).toEqual(valid)
  })

  it('refuses an unknown Fact name and names the Fact', () => {
    const message = decodeFailureMessage(FactPredicate, { fact: 'task.nonexistent', is: 'foo' })

    expect(message).toContain('task.nonexistent')
  })

  it('refuses a numeric operator on a string Fact and names both the Fact and operator', () => {
    for (const op of ['lt', 'lte', 'gt', 'gte'] as const) {
      const message = decodeFailureMessage(FactPredicate, { fact: 'run.loop', [op]: 3 })

      expect(message).toContain('run.loop')
      expect(message).toContain(op)
    }
  })

  it('refuses matchesAny on a non-path Fact and names both the Fact and operator', () => {
    for (const fact of ['run.loop', 'step.agent', 'task.priority', 'step.attempt', 'task.labels'] as const) {
      const message = decodeFailureMessage(FactPredicate, { fact, matchesAny: ['*'] })

      expect(message).toContain(fact)
      expect(message).toContain('matchesAny')
    }
  })

  it('refuses set operators on non-set Facts, invalid enum values, unknown: false, and regex-like extra keys', () => {
    const hasMessage = decodeFailureMessage(FactPredicate, { fact: 'run.loop', has: 'x' })
    expect(hasMessage).toContain('run.loop')
    expect(hasMessage).toContain('has')

    const enumMessage = decodeFailureMessage(FactPredicate, { fact: 'task.priority', is: 'critical' })
    expect(enumMessage).toContain('task.priority')

    const unknownMessage = decodeFailureMessage(FactPredicate, { fact: 'task.type', unknown: false })
    expect(unknownMessage).toContain('task.type')
    expect(unknownMessage).toContain('unknown')

    const regexMessage = decodeFailureMessage(FactPredicate, { fact: 'repo.path', regex: '.*' })
    expect(regexMessage).toContain('repo.path')
    expect(regexMessage).toContain('regex')

    const intIsMessage = decodeFailureMessage(FactPredicate, { fact: 'step.attempt', is: 1.5 })
    expect(intIsMessage).toContain('step.attempt')
    expect(intIsMessage).toContain('integer')

    const intInMessage = decodeFailureMessage(FactPredicate, { fact: 'step.round', in: [1, 2.5] })
    expect(intInMessage).toContain('step.round')
    expect(intInMessage).toContain('integer')

    expect(decodePredicate({ fact: 'step.attempt', is: 2 })).toEqual({ fact: 'step.attempt', is: 2 })
    expect(decodePredicate({ fact: 'step.attempt', in: [1, 2] })).toEqual({ fact: 'step.attempt', in: [1, 2] })
    expect(decodePredicate({ fact: 'step.attempt', lt: 2.5 })).toEqual({ fact: 'step.attempt', lt: 2.5 })
  })
})

describe('WorkFactCatalogue & path_set matchesAny (KIT-819)', () => {
  const workSchema = makeFactPredicateSchema(createFactCatalogue(WorkFactCatalogue))

  it('defines the four work.* Facts with path_set and int types', () => {
    expect([...WorkFactNames].sort()).toEqual([
      'work.diff.files',
      'work.diff.lines',
      'work.paths.changed',
      'work.paths.planned'
    ])
    expect(WorkFactCatalogue['work.paths.planned'].type).toBe('path_set')
    expect(WorkFactCatalogue['work.paths.changed'].type).toBe('path_set')
    expect(WorkFactCatalogue['work.diff.lines'].type).toBe('int')
    expect(WorkFactCatalogue['work.diff.files'].type).toBe('int')
  })

  it('matches apps/web/** against apps/web/app/x.vue and returns false when unknown or unmatched', () => {
    const predicate = Schema.decodeSync(workSchema)({
      fact: 'work.paths.planned',
      matchesAny: ['apps/web/**']
    })

    expect(
      evaluate(predicate, {
        'work.paths.planned': knownPathSetFact(['packages/core/src/a.ts', 'apps/web/app/x.vue'])
      })
    ).toEqual({ result: true, facts: ['work.paths.planned'] })

    expect(
      evaluate(predicate, {
        'work.paths.planned': knownPathSetFact(['packages/core/src/a.ts'])
      })
    ).toEqual({ result: false, facts: ['work.paths.planned'] })

    expect(evaluate(predicate, { 'work.paths.planned': unknownFact })).toEqual({
      result: false,
      facts: ['work.paths.planned']
    })

    expect(evaluate(predicate, {})).toEqual({
      result: false,
      facts: ['work.paths.planned']
    })
  })

  it('matches literal characters in planned paths and supports matchesAny on work.paths.changed', () => {
    const literalPredicate = Schema.decodeSync(workSchema)({
      fact: 'work.paths.planned',
      matchesAny: ['apps/web/app/pages/[id].vue']
    })

    expect(
      evaluate(literalPredicate, {
        'work.paths.planned': knownPathSetFact(['apps/web/app/pages/[id].vue'])
      })
    ).toEqual({ result: true, facts: ['work.paths.planned'] })

    expect(
      evaluate(literalPredicate, {
        'work.paths.planned': knownPathSetFact(['apps/web/app/pages/i.vue'])
      })
    ).toEqual({ result: false, facts: ['work.paths.planned'] })

    const changedPredicate = Schema.decodeSync(workSchema)({
      fact: 'work.paths.changed',
      matchesAny: ['apps/api/**']
    })

    expect(
      evaluate(changedPredicate, {
        'work.paths.changed': knownPathSetFact(['apps/api/src/routes/choices.ts'])
      })
    ).toEqual({ result: true, facts: ['work.paths.changed'] })

    expect(evaluate(changedPredicate, { 'work.paths.changed': unknownFact })).toEqual({
      result: false,
      facts: ['work.paths.changed']
    })
  })

  it('allows only matchesAny and unknown on path_set Facts', () => {
    for (const [op, value] of [
      ['is', 'apps/web/app/x.vue'],
      ['in', ['apps/web/app/x.vue']],
      ['has', 'apps/web/app/x.vue'],
      ['hasAny', ['apps/web/app/x.vue']],
      ['lt', 2]
    ] as const) {
      const message = decodeFailureMessage(workSchema, { fact: 'work.paths.planned', [op]: value })

      expect(message).toContain('work.paths.planned')
      expect(message).toContain(op)
    }

    expect(Schema.decodeSync(workSchema)({ fact: 'work.paths.planned', unknown: true })).toEqual({
      fact: 'work.paths.planned',
      unknown: true
    })
  })
})

describe('factPredicateWords and factPredicateNames', () => {
  it('formats every leaf operator and combinator in plain words', () => {
    expect(factPredicateWords({ fact: 'tag.area', in: ['frontend', 'design'] })).toBe('tag.area in frontend, design')
    expect(factPredicateWords({ fact: 'tag.area', is: 'frontend' })).toBe('tag.area is frontend')
    expect(factPredicateWords({ fact: 'work.diff.lines', is: 12 })).toBe('work.diff.lines is 12')
    expect(factPredicateWords({ fact: 'task.labels', has: 'ui' })).toBe('task.labels has ui')
    expect(factPredicateWords({ fact: 'task.labels', hasAny: ['ui', 'ux'] })).toBe('task.labels has any of ui, ux')
    expect(factPredicateWords({ fact: 'work.paths.planned', matchesAny: ['apps/web/**', 'packages/ui/**'] })).toBe(
      'work.paths.planned matches any of apps/web/**, packages/ui/**'
    )
    expect(factPredicateWords({ fact: 'work.diff.lines', lt: 100 })).toBe('work.diff.lines < 100')
    expect(factPredicateWords({ fact: 'work.diff.lines', lte: 100 })).toBe('work.diff.lines <= 100')
    expect(factPredicateWords({ fact: 'work.diff.files', gt: 3 })).toBe('work.diff.files > 3')
    expect(factPredicateWords({ fact: 'work.diff.files', gte: 3 })).toBe('work.diff.files >= 3')
    expect(factPredicateWords({ fact: 'step.round', unknown: true })).toBe('step.round is unknown')
    expect(factPredicateWords({ fact: 'tag.area', in: [] })).toBe('tag.area in (none)')
    expect(factPredicateWords({ all: [] })).toBe('always')
    expect(factPredicateWords({ any: [] })).toBe('never')

    expect(
      factPredicateWords({
        all: [
          {
            any: [
              { fact: 'tag.area', is: 'frontend' },
              { fact: 'tag.area', is: 'design' }
            ]
          },
          { not: { fact: 'work.diff.lines', lt: 10 } }
        ]
      })
    ).toBe('(tag.area is frontend or tag.area is design) and not work.diff.lines < 10')

    expect(
      factPredicateWords({
        any: [
          {
            all: [
              { fact: 'task.type', is: 'bug' },
              { fact: 'work.diff.files', gt: 2 }
            ]
          },
          { fact: 'step.round', unknown: true }
        ]
      })
    ).toBe('(task.type is bug and work.diff.files > 2) or step.round is unknown')

    expect(
      factPredicateWords({
        not: {
          all: [
            { fact: 'tag.area', is: 'docs' },
            { fact: 'work.diff.lines', lte: 5 }
          ]
        }
      })
    ).toBe('not (tag.area is docs and work.diff.lines <= 5)')
  })

  it('collects deduplicated sorted Fact names across nested predicates', () => {
    expect(
      factPredicateNames({
        all: [
          {
            any: [
              { fact: 'tag.area', in: ['frontend', 'design'] },
              { fact: 'work.diff.lines', gt: 50 }
            ]
          },
          { not: { fact: 'tag.area', is: 'docs' } },
          { fact: 'step.round', unknown: true }
        ]
      })
    ).toEqual(['step.round', 'tag.area', 'work.diff.lines'])
  })
})
