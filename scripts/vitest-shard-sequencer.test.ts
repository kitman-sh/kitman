// oxlint-disable-next-line effecttsgo/node-builtin-import -- Vitest itself, not Effect, runs what this file tests
import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  assignShards,
  compareToRun,
  DEFAULT_FILE_WEIGHT,
  FILE_DURATION_SECONDS,
  sortByWeight,
  tooLongFiles,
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

  it('has no file whose own time puts its shard at risk of the 2-minute limit', () => {
    expect(tooLongFiles()).toEqual([])
    expect(tooLongFiles({ 'apps/fits.test.ts': 80, 'apps/a.test.ts': 80.1, 'apps/b.test.ts': 130 })).toEqual([
      'apps/b.test.ts takes 130 s of at most 80 s: split it, or make it wait less',
      'apps/a.test.ts takes 80.1 s of at most 80 s: split it, or make it wait less'
    ])
  })

  it('records only files that are there', () => {
    expect(Object.keys(FILE_DURATION_SECONDS).filter(file => !existsSync(file))).toEqual([])
  })

  it.each([1, 2, 5, 14])('partitions all files into %i disjoint, balanced shards deterministically', count => {
    const known = Object.keys(FILE_DURATION_SECONDS)
    const unknown = Array.from({ length: 60 }, (_, index) => `packages/core/src/unknown-${index}.test.ts`)
    const all = [...known, ...unknown]

    const first = assignShards(all, count, path => path)
    const reversed = assignShards([...all].toReversed(), count, path => path)

    expect(first).toEqual(reversed)
    expect(first).toHaveLength(count)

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

    expect(max - min).toBeLessThan(DEFAULT_FILE_WEIGHT * 2)
  })

  it('starts the files it is given first in their order, then the others, the longest first', () => {
    const weights = { 'a.test.ts': 1, 'b.test.ts': 5, 'c.test.ts': 90, 'd.test.ts': 2 }
    const first = ['a.test.ts', 'gone.test.ts', 'b.test.ts']

    expect(['a.test.ts', 'd.test.ts', 'c.test.ts', 'b.test.ts'].toSorted(compareToRun(first, weights))).toEqual([
      'a.test.ts',
      'b.test.ts',
      'c.test.ts',
      'd.test.ts'
    ])
  })

  it('starts the files of no recorded time before the short ones, the largest first, as a new one may be long', () => {
    const weights = { 'long.test.ts': 30, 'middling.test.ts': 8, 'short.test.ts': 7.9, 'shorter.test.ts': 2 }

    const sizes = new Map([
      ['new-large.test.ts', 40_000],
      ['new-small.test.ts', 900],
      ['short.test.ts', 90_000]
    ])

    const inOrder = [
      'long.test.ts',
      'middling.test.ts',
      'new-large.test.ts',
      'new-small.test.ts',
      'short.test.ts',
      'shorter.test.ts'
    ]

    expect(inOrder.toReversed().toSorted(compareToRun([], weights, path => ({ size: sizes.get(path) ?? 0 })))).toEqual(
      inOrder
    )
  })

  it('keeps the files of a project that share a process together, but for the long ones', () => {
    const weights = { 'api/long.test.ts': 30, 'api/short.test.ts': 2 }

    const about = (path: string) => ({
      size: path.includes('large') ? 9_000 : 100,
      ...(path.startsWith('api/') || path.startsWith('core/') ? { sharedBy: path.split('/')[0] } : undefined)
    })

    const inOrder = [
      'api/long.test.ts',
      'api/large.test.ts',
      'api/a.test.ts',
      'api/short.test.ts',
      'core/large.test.ts',
      'core/a.test.ts',
      'web/large.test.ts',
      'web/a.test.ts'
    ]

    expect(inOrder.toReversed().toSorted(compareToRun([], weights, about))).toEqual(inOrder)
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
