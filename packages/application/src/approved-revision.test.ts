import { describe, expect, it } from '@effect/vitest'
import { mergeParents } from './approved-revision'

describe('mergeParents', () => {
  it('keeps a merge commit that joined the head that merged onto its target', () => {
    expect(mergeParents(['AAAA', 'BBBB'], 'bbbb')).toEqual({ mergedOnto: 'aaaa', mergedHead: 'bbbb' })
  })

  it('keeps nothing of a squash, a rebase or a fast-forward to a catch-up merge, which join no head that merged', () => {
    expect(mergeParents(['aaaa'], 'bbbb')).toBeUndefined()
    // Fast-forwarded to `cccc`, a merge of the target into the branch: its parents are not onto and head.
    expect(mergeParents(['dddd', 'aaaa'], 'cccc')).toBeUndefined()
    expect(mergeParents(['aaaa', 'bbbb'], undefined)).toBeUndefined()
  })
})
