import { describe, expect, it } from '@effect/vitest'
import { encodeJsonStringSync } from './json'
import type { JsonObject } from './runtime-type'
import { Answer, answerAccepts, answerProblem, decodeAnswerSchema, shownAnswerSchema } from './question-answer'

const approval = Answer.describe(Answer.struct({ approve: Answer.literal(true) }), 'an approval, {"approve":true}')

describe('answerProblem', () => {
  it('takes JSON the schema takes', () => {
    expect(answerProblem(approval, '{"approve":true}')).toBeUndefined()
  })

  it('refuses words, naming what it accepts', () => {
    expect(answerProblem(approval, 'approve')).toBe('The answer is not JSON. It accepts an approval, {"approve":true}')
  })

  it('refuses JSON the schema does not take, saying where', () => {
    expect(answerProblem(approval, '"lgtm"')).toBe(
      'The answer must be an object. It accepts an approval, {"approve":true}'
    )
    expect(answerProblem(approval, '{"approve":true,"also":1}')).toMatch(/^The answer must not have "also"/u)
  })

  it('checks every keyword it supports, as declared', () => {
    const declared = Answer.struct({
      name: Answer.string({ minLength: 4, maxLength: 6 }),
      count: Answer.integer({ minimum: 2, maximum: 4 }),
      tags: Answer.array(Answer.union(Answer.literal('a'), Answer.literal('b')), { minItems: 1, maxItems: 2 }),
      note: Answer.optional(Answer.boolean())
    })

    const problem = (value: JsonObject) =>
      answerProblem(declared, encodeJsonStringSync(value))?.split('. It accepts')[0]

    const valid = { name: 'abcd', count: 2, tags: ['a'] }

    expect(problem(valid)).toBeUndefined()
    expect(problem({ ...valid, note: false })).toBeUndefined()
    expect(problem({ ...valid, name: 'ab' })).toBe('name must be at least 4 characters')
    expect(problem({ ...valid, name: 'abcdefg' })).toBe('name must be at most 6 characters')
    expect(problem({ ...valid, count: 3.5 })).toBe('count must be an integer')
    expect(problem({ ...valid, count: 5 })).toBe('count must be at most 4')
    expect(problem({ ...valid, tags: [] })).toBe('tags must hold at least 1 item')
    expect(problem({ ...valid, tags: ['c'] })).toBe('tags[0] is none of the forms it accepts')
    expect(problem({ name: 'abcd', count: 2 })).toBe('The answer must have "tags"')
  })
})

describe('decodeAnswerSchema', () => {
  it('reads the schemas Answer builds', () => {
    expect(decodeAnswerSchema(approval)).toEqual({ schema: approval })
  })

  it('refuses a keyword it does not check, an unknown type, and a contradiction', () => {
    for (const declared of [
      { type: 'string', pattern: '^a' },
      { type: 'number' },
      { type: 'object', properties: {}, required: [] },
      { type: 'string', minLength: 4, maxLength: 2 },
      { type: 'object', properties: {}, required: ['a'], additionalProperties: false }
    ])
      expect(decodeAnswerSchema(declared)).toHaveProperty('problem')
  })
})

describe('answerAccepts', () => {
  it('sketches the JSON a schema with no description takes', () => {
    expect(answerAccepts(Answer.struct({ approve: Answer.literal(true), why: Answer.optional(Answer.string()) }))).toBe(
      'JSON like {"approve":true,"why"?:"<text>"}'
    )
    expect(answerAccepts(Answer.describe(Answer.boolean(), '  '))).toBe('JSON like <true or false>')
  })
})

describe('shownAnswerSchema', () => {
  it('shows no credential a description or fixed string holds', () => {
    const token = 'glpat-abcdefghijklmnopqrst'
    const shown = JSON.stringify(shownAnswerSchema(Answer.describe(Answer.literal(token), `use ${token}`)))

    expect(shown).not.toContain(token)
  })
})
