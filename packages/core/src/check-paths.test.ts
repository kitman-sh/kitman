import { describe, expect, it } from 'vitest'
import { checksForChange, matchesAnyPath } from './check-paths'

describe('matchesAnyPath', () => {
  it('matches globs against changed file paths', () => {
    expect(matchesAnyPath(['apps/web/src/App.vue'], ['apps/web/**'])).toBe(true)
    expect(matchesAnyPath(['packages/core/src/index.ts'], ['apps/web/**'])).toBe(false)
    expect(matchesAnyPath(['./packages/core/src/index.ts'], ['packages/**/*.ts'])).toBe(true)
    expect(matchesAnyPath(['README.md'], ['**/*.ts', '*.md'])).toBe(true)
    expect(matchesAnyPath([], ['**/*'])).toBe(false)
  })
})

describe('checksForChange', () => {
  const checks = [
    { name: 'web', command: 'bun run web:test', paths: ['apps/web/**'] },
    { name: 'test', command: 'bun run test' }
  ]

  it('skips a check whose paths match no changed file, for its paths, and runs one with none', () => {
    expect(checksForChange(checks, ['packages/db/src/schema.ts'], [])).toEqual({
      run: [{ name: 'test', command: 'bun run test' }],
      skipped: [{ name: 'web', reason: 'paths' }]
    })
  })

  it('runs a check whose paths match a changed file, and one the verify named whatever changed', () => {
    expect(checksForChange(checks, ['apps/web/app/app.vue'], []).skipped).toEqual([])
    expect(checksForChange(checks, ['packages/db/src/schema.ts'], ['web'])).toEqual({ run: checks, skipped: [] })
  })
})
