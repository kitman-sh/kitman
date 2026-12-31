import { describe, expect, it } from '@effect/vitest'
import * as Schema from 'effect/Schema'
import {
  SimilarDefaultLimit,
  SimilarInput,
  SimilarItem,
  SimilarKinds,
  SimilarLegDepth,
  SimilarMaxLimit,
  SimilarMaxTextLength,
  SimilarResult,
  SimilarRrfK
} from './similar'

describe('similar contract', () => {
  it('fixes default limit, max limit, RRF k, and candidate depth', () => {
    expect(SimilarKinds).toEqual(['task', 'memory', 'decision', 'run_output', 'review_finding'])
    expect(SimilarDefaultLimit).toBe(24)
    expect(SimilarMaxLimit).toBe(50)
    expect(SimilarRrfK).toBe(60)
    expect(SimilarLegDepth).toBe(160)
    expect(SimilarMaxTextLength).toBeGreaterThanOrEqual(240 + 1 + 20_000)
  })

  it('accepts source and text queries with explicit scope and task kind', () => {
    const decode = Schema.decodeUnknownSync(SimilarInput)

    expect(
      decode({
        scope: 'workspace',
        to: { kind: 'task', id: 'task-1' },
        kinds: ['task']
      })
    ).toEqual({
      scope: 'workspace',
      to: { kind: 'task', id: 'task-1' },
      kinds: ['task']
    })

    const maxText = `${'a'.repeat(240)}\n${'b'.repeat(20_000)}`

    expect(
      decode({
        scope: { teamId: 'team-1' },
        to: { text: maxText },
        kinds: ['task'],
        limit: 50
      })
    ).toEqual({
      scope: { teamId: 'team-1' },
      to: { text: maxText },
      kinds: ['task'],
      limit: 50
    })
  })

  it('rejects empty kinds, unsupported kinds, out-of-range limits, and oversized text', () => {
    const decode = Schema.decodeUnknownSync(SimilarInput)

    expect(() => decode({ scope: 'workspace', to: { text: 'hello' }, kinds: [] })).toThrow(/at least 1/i)
    expect(() => decode({ scope: 'workspace', to: { text: 'hello' }, kinds: ['docs'] })).toThrow(/task/i)
    expect(() => decode({ scope: 'workspace', to: { text: 'hello' }, kinds: ['task'], limit: 0 })).toThrow(
      /greater than or equal to 1/i
    )
    expect(() => decode({ scope: 'workspace', to: { text: 'hello' }, kinds: ['task'], limit: 51 })).toThrow(
      /less than or equal to 50/i
    )
    expect(() =>
      decode({ scope: 'workspace', to: { text: 'a'.repeat(SimilarMaxTextLength + 1) }, kinds: ['task'] })
    ).toThrow(/at most/i)
  })

  it('validates hybrid and lexical_only responses without any score or distance fields', () => {
    const decodeResult = Schema.decodeUnknownSync(SimilarResult)

    const hybrid = decodeResult({
      items: [
        {
          kind: 'task',
          id: 'task-1',
          title: 'Fix login timeout',
          owner: { kind: 'team', teamId: 'team-1' },
          link: '/work/tasks/ENG-1',
          matchedBy: 'both',
          rank: 1
        }
      ],
      mode: 'hybrid',
      pageInfo: { limit: 24, hasNextPage: false }
    })

    expect(hybrid.mode).toBe('hybrid')
    expect(SimilarItem.fields).not.toHaveProperty('score')
    expect(SimilarItem.fields).not.toHaveProperty('distance')

    const lexical = decodeResult({
      items: [],
      mode: 'lexical_only',
      lexicalReason: 'no_runner',
      pageInfo: { limit: 10, hasNextPage: true, nextCursor: 'abc.def' }
    })

    expect(lexical).toMatchObject({ mode: 'lexical_only', lexicalReason: 'no_runner' })

    expect(() =>
      decodeResult({
        items: [],
        mode: 'lexical_only',
        pageInfo: { limit: 10, hasNextPage: false }
      })
    ).toThrow(/lexicalReason/i)
  })
})
