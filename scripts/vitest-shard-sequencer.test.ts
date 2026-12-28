import { describe, expect, it } from 'vitest'
import {
  assignShards,
  DEFAULT_FILE_WEIGHT,
  FILE_DURATION_SECONDS,
  sortByWeight,
  toRelativePosixPath,
  weightOf
} from './vitest-shard-sequencer'

describe('vitest-shard-sequencer', () => {
  it('normalizes absolute, relative, and backslash module paths to repo-relative POSIX paths', () => {
    expect(toRelativePosixPath('/repo', '/repo/apps/cli/src/foo.test.ts')).toBe('apps/cli/src/foo.test.ts')
    expect(toRelativePosixPath('/repo/', '/repo/packages/core/src/bar.test.ts')).toBe('packages/core/src/bar.test.ts')
    expect(toRelativePosixPath('C:\\repo', 'C:\\repo\\apps\\web\\a.test.ts')).toBe('apps/web/a.test.ts')
    expect(toRelativePosixPath('/repo', './apps/cli/src/baz.test.ts')).toBe('apps/cli/src/baz.test.ts')
  })

  it('handles known, zero-weight, unknown, negative, and prototype-key paths safely', () => {
    const weights = {
      'apps/a.test.ts': 12.5,
      'apps/zero.test.ts': 0,
      'apps/negative.test.ts': -3,
      'apps/nan.test.ts': Number.NaN
    }

    expect(weightOf('apps/a.test.ts', weights)).toBe(12.5)
    expect(weightOf('apps/zero.test.ts', weights)).toBe(0)
    expect(weightOf('apps/unknown.test.ts', weights)).toBe(DEFAULT_FILE_WEIGHT)
    expect(weightOf('apps/negative.test.ts', weights)).toBe(0)
    expect(weightOf('apps/nan.test.ts', weights)).toBe(DEFAULT_FILE_WEIGHT)
    expect(weightOf('toString', weights)).toBe(DEFAULT_FILE_WEIGHT)
  })

  it('partitions all known files and unknowns into 12 disjoint, balanced shards deterministically', () => {
    const known = Object.keys(FILE_DURATION_SECONDS)
    const unknown = Array.from({ length: 60 }, (_, index) => `packages/core/src/unknown-${index}.test.ts`)
    const all = [...known, ...unknown]

    const first = assignShards(all, 12, path => path)
    const reversed = assignShards([...all].toReversed(), 12, path => path)

    expect(first).toEqual(reversed)
    expect(first).toHaveLength(12)

    const seen = new Set<string>()

    for (const shard of first) {
      for (const file of shard) {
        expect(seen.has(file)).toBe(false)
        seen.add(file)
      }
    }

    expect(seen.size).toBe(all.length)

    for (const file of all) expect(seen.has(file)).toBe(true)

    const totals = first.map(shard => shard.reduce((sum, file) => sum + weightOf(file), 0))
    const min = Math.min(...totals)
    const max = Math.max(...totals)

    expect(max - min).toBeLessThan(2)
  })

  it('handles zero-weight files and sorts heaviest files first with path tie-breaking', () => {
    const weights = {
      'z.test.ts': 0,
      'a.test.ts': 0,
      'heavy.test.ts': 40,
      'mid-b.test.ts': 10,
      'mid-a.test.ts': 10
    }

    const sorted = sortByWeight(
      ['z.test.ts', 'mid-b.test.ts', 'heavy.test.ts', 'a.test.ts', 'mid-a.test.ts'],
      p => p,
      weights
    )

    expect(sorted).toEqual(['heavy.test.ts', 'mid-a.test.ts', 'mid-b.test.ts', 'a.test.ts', 'z.test.ts'])
    expect(assignShards(sorted, 0, p => p, weights)).toEqual([])
  })
})
