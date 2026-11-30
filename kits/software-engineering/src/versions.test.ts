import { describe, expect, it } from 'bun:test'
import { LoopDescription } from '@kitman/core/loop'
import * as Schema from 'effect/Schema'
import { loops } from './index'

describe('shipped Loop versions', () => {
  it('every shipped Loop declares a semver version, and no title says which version it is', () => {
    for (const loop of Object.values(loops)) {
      expect(loop.version, loop.id).toMatch(/^\d+\.\d+\.\d+$/)
      expect(loop.title, loop.id).not.toMatch(/\bv\d/i)
    }
  })

  it('every shipped Loop says in one line what it does', () => {
    for (const loop of Object.values(loops)) {
      expect(Schema.is(LoopDescription)(loop.description), loop.id).toBe(true)
    }
  })
})
