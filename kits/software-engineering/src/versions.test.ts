import { describe, expect, it } from 'bun:test'
import { loops } from './index'

describe('shipped Loop versions', () => {
  it('every shipped Loop declares a semver version, and no title says which version it is', () => {
    for (const loop of Object.values(loops)) {
      expect(loop.version, loop.id).toMatch(/^\d+\.\d+\.\d+$/)
      expect(loop.title, loop.id).not.toMatch(/\bv\d/i)
    }
  })
})
