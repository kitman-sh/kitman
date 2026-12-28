import { describe, expect, test } from 'bun:test'
import { restCommands, restConcurrency } from './test-rest'

describe('test-rest', () => {
  test('restConcurrency stays unbounded without a valid budget and caps at 2 with one', () => {
    expect(restConcurrency({})).toBe('unbounded')
    expect(restConcurrency({ VITEST_MAX_WORKERS: '' })).toBe('unbounded')
    expect(restConcurrency({ VITEST_MAX_WORKERS: '0' })).toBe('unbounded')
    expect(restConcurrency({ VITEST_MAX_WORKERS: '-1' })).toBe('unbounded')
    expect(restConcurrency({ VITEST_MAX_WORKERS: 'abc' })).toBe('unbounded')

    expect(restConcurrency({ VITEST_MAX_WORKERS: '1' })).toBe(1)
    expect(restConcurrency({ VITEST_MAX_WORKERS: '2' })).toBe(2)
    expect(restConcurrency({ VITEST_MAX_WORKERS: '3' })).toBe(2)
    expect(restConcurrency({ VITEST_MAX_WORKERS: '6' })).toBe(2)

    expect(restConcurrency({ GOMAXPROCS: '1' })).toBe(1)
    expect(restConcurrency({ GOMAXPROCS: '4' })).toBe(2)
    expect(restConcurrency({ VITEST_MAX_WORKERS: '1', GOMAXPROCS: '4' })).toBe(1)
  })

  test('restCommands is non-empty, deduplicated, and includes test:test-rest', () => {
    expect(restCommands.length).toBeGreaterThan(0)
    expect(new Set(restCommands).size).toBe(restCommands.length)
    expect(restCommands).toContain('bun run test:test-rest')
  })
})
