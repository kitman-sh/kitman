import { describe, expect, test } from 'vitest'
import { RunFileRefused } from './run-file'
import { formatBytes, storageLimitWords } from './storage'

const gib = 1024 ** 3

describe('storage limits', () => {
  test('words a refusal as Settings words the limit it hit', () => {
    expect(new RunFileRefused({ reason: 'too_large', limit: 2 * gib, actual: Math.round(2.4 * gib) }).message).toBe(
      `Over ${storageLimitWords.file(2 * gib)}: 2.4 GiB`
    )
    expect(storageLimitWords.file(2 * gib)).toBe('2 GiB per file')
    expect(new RunFileRefused({ reason: 'too_many', limit: 200, actual: 201 }).message).toBe(
      'Over 200 files per Run: this would be file 201'
    )
    expect(new RunFileRefused({ reason: 'quota', limit: 10 * gib, actual: 10 * gib + 5 }).message).toBe(
      "Over the Workspace's 10 GiB in all: it would hold 10 GiB"
    )
  })

  test('writes bytes in the largest binary unit, to one decimal', () => {
    expect([0, 1023, 1024, 1536, 400 * 1024 ** 2, 6.25 * gib].map(formatBytes)).toEqual([
      '0 B',
      '1023 B',
      '1 KiB',
      '1.5 KiB',
      '400 MiB',
      '6.3 GiB'
    ])
  })
})
