import { describe, expect, it } from 'bun:test'
import { computeDecisionContentHash, DECISION_SLICER_VERSION, sliceDecisionContent } from './decision-embedding-source'
import { computeMemoryContentHash, MEMORY_SLICER_VERSION, sliceMemoryContent } from './memory-embedding-source'

describe('memory embedding slicing', () => {
  it('slices Memory content as a single normalized body slice with deterministic hash', () => {
    const first = sliceMemoryContent('  Line one\r\nLine two  ')
    const second = sliceMemoryContent('Line one\nLine two')

    expect(first.slicerVersion).toBe(MEMORY_SLICER_VERSION)
    expect(first.slices).toHaveLength(1)
    expect(first.slices[0]?.sliceKind).toBe('body')
    expect(first.slices[0]?.sliceId).toBe('body')
    expect(first.slices[0]?.text).toBe('Line one\nLine two')
    expect(first.contentHash).toBe(second.contentHash)
    expect(first.contentHash).toBe(computeMemoryContentHash(MEMORY_SLICER_VERSION, first.slices))
  })

  it('returns no slices for whitespace-only Memory content and changes hash with slicerVersion', () => {
    const empty = sliceMemoryContent('   \r\n\t  ')

    expect(empty.slices).toEqual([])

    const v1 = sliceMemoryContent('Remember retries')
    const v2 = sliceMemoryContent('Remember retries', `${MEMORY_SLICER_VERSION}-bumped`)

    expect(v1.contentHash).not.toBe(v2.contentHash)
    expect(v1.slices[0]?.contentHash).not.toBe(v2.slices[0]?.contentHash)
  })
})

describe('decision embedding slicing', () => {
  it('slices title (with status), decision, rationale, alternatives, and consequences by section', () => {
    const result = sliceDecisionContent({
      status: 'active',
      title: '  Use Postgres  ',
      decision: 'Store vectors in halfvec.\r\nKeep one table.',
      rationale: '  Simpler ops  ',
      alternatives: ['Separate vector DB', '   ', 'JSON arrays'],
      consequences: ['', 'Index memory grows']
    })

    expect(result.slicerVersion).toBe(DECISION_SLICER_VERSION)
    expect(result.slices.map(slice => [slice.sliceKind, slice.sliceId, slice.text])).toEqual([
      ['title', 'title', 'Use Postgres\nStatus: active'],
      ['decision', 'decision', 'Store vectors in halfvec.\nKeep one table.'],
      ['rationale', 'rationale', 'Simpler ops'],
      ['alternative', 'alternative:0', 'Separate vector DB'],
      ['alternative', 'alternative:1', 'JSON arrays'],
      ['consequence', 'consequence:0', 'Index memory grows']
    ])
    expect(result.contentHash).toBe(computeDecisionContentHash(DECISION_SLICER_VERSION, result.slices))
  })

  it('changes contentHash and title slice when Decision status or slicerVersion changes', () => {
    const base = {
      title: 'Use Postgres',
      decision: 'Store vectors in halfvec.',
      rationale: 'Simpler ops',
      alternatives: [],
      consequences: []
    }

    const active = sliceDecisionContent({ ...base, status: 'active' })
    const superseded = sliceDecisionContent({ ...base, status: 'superseded' })
    const deprecated = sliceDecisionContent({ ...base, status: 'deprecated' })
    const bumped = sliceDecisionContent({ ...base, status: 'active' }, `${DECISION_SLICER_VERSION}-bumped`)

    expect(active.contentHash).not.toBe(superseded.contentHash)
    expect(superseded.contentHash).not.toBe(deprecated.contentHash)
    expect(active.contentHash).not.toBe(bumped.contentHash)
    expect(active.slices[0]?.text).toBe('Use Postgres\nStatus: active')
    expect(deprecated.slices[0]?.text).toBe('Use Postgres\nStatus: deprecated')
  })
})
