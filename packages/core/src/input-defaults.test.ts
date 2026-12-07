import { describe, expect, test } from 'vitest'
import { inputDefaultProblems } from './input-default-check'
import { resolveInputDefaults, withFormerWhenClause } from './input-defaults'

const schema = {
  type: 'object',
  properties: {
    prerelease: { type: 'boolean', description: 'Cut a prerelease.' },
    rounds: { type: 'integer', minimum: 1, default: 3 },
    channel: { type: 'string', enum: ['stable', 'beta'] },
    tag: { type: 'string' },
    autoFix: { type: 'boolean' }
  },
  required: ['tag']
}

describe('resolveInputDefaults', () => {
  test('takes each field from the most specific layer that sets it, recording that layer', () => {
    const resolved = resolveInputDefaults({
      schema,
      own: { tag: 'v1' },
      when: 'milestone-done',
      defaults: [
        { layer: 'workspace', values: { prerelease: false, rounds: 2, channel: 'stable', autoFix: false } },
        { layer: 'team', values: { rounds: 5 } },
        { layer: 'mission', when: 'milestone-done', values: { prerelease: true } },
        { layer: 'team', when: 'milestone-done', values: { channel: 'beta' } }
      ],
      kitValues: { autoFix: true, channel: 'stable' }
    })

    expect(resolved.input).toEqual({ tag: 'v1', prerelease: true, rounds: 5, channel: 'beta', autoFix: false })
    expect(resolved.sources).toEqual([
      { field: 'prerelease', layer: 'mission', when: 'milestone-done' },
      { field: 'rounds', layer: 'team' },
      { field: 'channel', layer: 'team', when: 'milestone-done' },
      { field: 'tag', layer: 'run' },
      { field: 'autoFix', layer: 'workspace' }
    ])
  })

  test("the Run's own Input wins over every layer", () => {
    const resolved = resolveInputDefaults({
      schema,
      own: { tag: 'v2', prerelease: false },
      defaults: [
        { layer: 'mission', values: { prerelease: true } },
        { layer: 'workspace', values: { prerelease: true } }
      ],
      kitValues: { prerelease: true }
    })

    expect(resolved.input).toEqual({ tag: 'v2', prerelease: false })
    expect(resolved.sources).toContainEqual({ field: 'prerelease', layer: 'run' })
  })

  test('a default for one When Clause reaches only the Runs that clause starts', () => {
    const defaults = [{ layer: 'mission' as const, when: 'milestone-done', values: { prerelease: true } }]

    expect(resolveInputDefaults({ schema, own: {}, when: 'project-done', defaults }).input).toEqual({})
    expect(resolveInputDefaults({ schema, own: {}, defaults }).input).toEqual({})
    expect(resolveInputDefaults({ schema, own: {}, when: 'milestone-done', defaults }).input).toEqual({
      prerelease: true
    })
  })

  test("falls back to the Kit's values, then names the schema's default", () => {
    const resolved = resolveInputDefaults({ schema, own: {}, defaults: [], kitValues: { autoFix: true } })

    expect(resolved.input).toEqual({ autoFix: true })
    expect(resolved.sources).toEqual([
      { field: 'rounds', layer: 'schema' },
      { field: 'autoFix', layer: 'kit' }
    ])
  })

  test('names the layer of a default it used', () => {
    const resolved = resolveInputDefaults({
      schema,
      own: { rounds: 4 },
      defaults: [
        { layer: 'team', values: { rounds: 0, channel: 'beta' } },
        { layer: 'workspace', values: { channel: 'stable' } }
      ]
    })

    expect(resolved.used).toEqual([{ layer: 'team', field: 'channel', value: 'beta' }])
  })
})

test('resolveInputDefaults takes no value for a field Kitman sets itself, from any layer', () => {
  const declaring = { ...schema, properties: { ...schema.properties, taskCriteria: { type: 'array' } } }

  expect(
    resolveInputDefaults({
      schema: declaring,
      own: { tag: 'v1', taskCriteria: ['Given'] },
      defaults: [{ layer: 'team', values: { taskCriteria: ['Defaulted'] } }],
      kitValues: { taskCriteria: ['Kit'] }
    })
  ).toEqual({
    input: { tag: 'v1' },
    sources: [
      { field: 'rounds', layer: 'schema' },
      { field: 'tag', layer: 'run' }
    ],
    used: []
  })
})

describe('withFormerWhenClause', () => {
  test('gives each layer its own former-name set only where it has none under the new name', () => {
    const sets = [
      { layer: 'workspace', when: 'release-due', values: { deploy: false } },
      { layer: 'team', when: 'milestone', values: { prerelease: 'rc' } },
      { layer: 'team', when: 'release-due', values: { deploy: true } },
      { layer: 'mission', values: { rounds: 2 } }
    ] as const

    expect(withFormerWhenClause(sets, 'milestone', 'release-due')).toEqual([
      { layer: 'workspace', when: 'milestone', values: { deploy: false } },
      { layer: 'team', when: 'milestone', values: { prerelease: 'rc' } },
      { layer: 'mission', values: { rounds: 2 } }
    ])
    expect(withFormerWhenClause(sets, 'milestone', undefined)).toBe(sets)
  })
})

describe('inputDefaultProblems', () => {
  test('accepts any field the Input declares, with a value its schema accepts', () => {
    expect(inputDefaultProblems(schema, { prerelease: true, rounds: 5, channel: 'beta', tag: 'v1' })).toEqual([])
  })

  test('refuses a field the Input does not declare, and a value its schema refuses', () => {
    expect(inputDefaultProblems(schema, { rounds: 0, channel: 'nightly', target: 'x' })).toEqual([
      { field: 'rounds', problem: expect.stringContaining('1') },
      { field: 'channel', problem: expect.any(String) },
      { field: 'target', problem: "the Loop's Input declares no field target" }
    ])
  })

  test('refuses a default for a field Kitman sets itself', () => {
    expect(inputDefaultProblems(schema, { taskCriteria: ['Signs in'] })).toEqual([
      { field: 'taskCriteria', problem: 'Kitman sets taskCriteria for each Run, so a default for it is never used' }
    ])
  })

  test('reads a field behind a $ref', () => {
    const referenced = {
      $defs: { Channel: { type: 'string', enum: ['stable', 'beta'] } },
      type: 'object',
      properties: { channel: { $ref: '#/$defs/Channel' } }
    }

    expect(inputDefaultProblems(referenced, { channel: 'beta' })).toEqual([])
    expect(inputDefaultProblems(referenced, { channel: 'nightly' })).toHaveLength(1)
  })
})
