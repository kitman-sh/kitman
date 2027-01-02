import { describe, expect, it } from '@effect/vitest'
import { digestSha256 } from '@kitman/core/crypto'
import { computeTaskContentHash, SLICER_VERSION, sliceTaskContent } from './task-embedding-source'

describe('sliceTaskContent', () => {
  it('slices title + Promise, skipping empty description and criteria', () => {
    const result = sliceTaskContent({
      title: '  Ship semantic search  ',
      promise: '  Users can find related Tasks by meaning.  ',
      description: '   \n\n  ',
      acceptanceCriteria: []
    })

    expect(result.slicerVersion).toBe(SLICER_VERSION)
    expect(result.slices).toHaveLength(1)
    expect(result.slices[0]?.sliceKind).toBe('title')
    expect(result.slices[0]?.sliceId).toBe('title')
    expect(result.slices[0]?.text).toBe('Ship semantic search\nUsers can find related Tasks by meaning.')
    expect(result.contentHash).toBe(
      digestSha256(JSON.stringify([SLICER_VERSION, ['title', 'title', result.slices[0]?.text]]), 'hex')
    )
  })

  it('uses title alone when Promise is absent or blank', () => {
    const withoutPromise = sliceTaskContent({
      title: 'Fix login bug',
      acceptanceCriteria: []
    })

    const blankPromise = sliceTaskContent({
      title: 'Fix login bug',
      promise: '   ',
      acceptanceCriteria: []
    })

    expect(withoutPromise.slices.map(s => s.text)).toEqual(['Fix login bug'])
    expect(blankPromise.contentHash).toBe(withoutPromise.contentHash)
  })

  it('splits descriptions by Markdown heading when headings exist outside code fences', () => {
    const description = [
      'Preamble context.',
      '',
      '## Problem',
      'Users miss related work.',
      '',
      '```bash',
      '# not a heading inside code fence',
      'echo hi',
      '```',
      '',
      '### Details',
      'Use pgvector HNSW.'
    ].join('\n')

    const result = sliceTaskContent({
      title: 'Search',
      description,
      acceptanceCriteria: ['Finds related Tasks', '  ', 'Respects Team privacy']
    })

    expect(result.slices.map(s => ({ kind: s.sliceKind, id: s.sliceId }))).toEqual([
      { kind: 'title', id: 'title' },
      { kind: 'description', id: 'description:0' },
      { kind: 'description', id: 'description:1' },
      { kind: 'description', id: 'description:2' },
      { kind: 'criterion', id: 'criterion:0' },
      { kind: 'criterion', id: 'criterion:1' }
    ])

    expect(result.slices[1]?.text).toBe('Preamble context.')
    expect(result.slices[2]?.text).toContain('## Problem')
    expect(result.slices[2]?.text).toContain('# not a heading inside code fence')
    expect(result.slices[3]?.text).toBe('### Details\nUse pgvector HNSW.')
    expect(result.slices[4]?.text).toBe('Finds related Tasks')
    expect(result.slices[5]?.text).toBe('Respects Team privacy')
    expect(result.contentHash).toBe(computeTaskContentHash(SLICER_VERSION, result.slices))
  })

  it('splits descriptions by paragraph when no heading exists outside code fences', () => {
    const description = [
      'First paragraph.',
      '',
      '```sh',
      '# comment, not a heading',
      '',
      'echo "still same block"',
      '```',
      '',
      'Third paragraph.'
    ].join('\n')

    const result = sliceTaskContent({
      title: 'Paragraphs',
      description,
      acceptanceCriteria: []
    })

    expect(result.slices.map(s => ({ kind: s.sliceKind, id: s.sliceId }))).toEqual([
      { kind: 'title', id: 'title' },
      { kind: 'description', id: 'description:0' },
      { kind: 'description', id: 'description:1' },
      { kind: 'description', id: 'description:2' }
    ])

    expect(result.slices[1]?.text).toBe('First paragraph.')
    expect(result.slices[2]?.text).toContain('echo "still same block"')
    expect(result.slices[3]?.text).toBe('Third paragraph.')
  })

  it('produces a different contentHash when slicerVersion changes and identical hashes for identical text', () => {
    const input = {
      title: 'Stable hashing',
      promise: 'Hashes include slicer version.',
      description: 'Body text.',
      acceptanceCriteria: ['Criterion A']
    }

    const v1a = sliceTaskContent(input, SLICER_VERSION)
    const v1b = sliceTaskContent(input, SLICER_VERSION)
    const v2 = sliceTaskContent(input, `${SLICER_VERSION}-next`)

    expect(v1a.contentHash).toBe(v1b.contentHash)
    expect(v1a.slices.map(s => s.sliceId)).toEqual(v1b.slices.map(s => s.sliceId))
    expect(v2.contentHash).not.toBe(v1a.contentHash)
    expect(v2.slices[0]?.contentHash).not.toBe(v1a.slices[0]?.contentHash)
  })

  it('changes contentHash when identical text moves between slice kinds or ids', () => {
    const asDescription = sliceTaskContent({
      title: 'Move text',
      description: 'Same text',
      acceptanceCriteria: []
    })

    const asCriterion = sliceTaskContent({
      title: 'Move text',
      description: '',
      acceptanceCriteria: ['Same text']
    })

    expect(asDescription.slices.map(s => s.text)).toEqual(asCriterion.slices.map(s => s.text))
    expect(asDescription.contentHash).not.toBe(asCriterion.contentHash)
  })

  it('omits the title slice when both title and promise are whitespace-only', () => {
    const result = sliceTaskContent({
      title: '   \t ',
      promise: '  \n ',
      description: 'Body only.',
      acceptanceCriteria: []
    })

    expect(result.slices.map(s => ({ kind: s.sliceKind, id: s.sliceId }))).toEqual([
      { kind: 'description', id: 'description:0' }
    ])
  })

  it('does not treat inline backtick strings with backticks in the info string as code fences', () => {
    const description = ['Intro with ```foo``` inline marker.', '', '## Real heading', 'Section body.'].join('\n')

    const result = sliceTaskContent({
      title: 'Inline backticks',
      description,
      acceptanceCriteria: []
    })

    expect(result.slices.map(s => ({ kind: s.sliceKind, id: s.sliceId }))).toEqual([
      { kind: 'title', id: 'title' },
      { kind: 'description', id: 'description:0' },
      { kind: 'description', id: 'description:1' }
    ])
    expect(result.slices[1]?.text).toBe('Intro with ```foo``` inline marker.')
    expect(result.slices[2]?.text).toBe('## Real heading\nSection body.')
  })
})
