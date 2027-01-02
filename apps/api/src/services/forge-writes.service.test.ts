import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { resolveBranchBaseHead, wholeListing } from './forge-writes.service'

describe('wholeListing', () => {
  it.effect('gives every file of the repository, and nothing when the forge left some out or lists none', () =>
    Effect.gen(function* () {
      const paths = ['kitman.config.ts', 'apps/web/nuxt.config.ts']

      expect(yield* wholeListing({ filesAt: () => Effect.succeed({ paths }) }, 'main')).toEqual(paths)
      expect(yield* wholeListing({ filesAt: () => Effect.succeed({ paths, more: true }) }, 'main')).toBeUndefined()
      expect(yield* wholeListing({ filesAt: () => Effect.undefined }, 'main')).toBeUndefined()
    })
  )
})

describe('resolveBranchBaseHead', () => {
  it.effect('returns an exact 40-char commit SHA without calling forge.readBranch', () =>
    Effect.gen(function* () {
      const sha = 'A'.repeat(40)
      let readCalled = false

      const head = yield* resolveBranchBaseHead(
        {
          readBranch: () => {
            readCalled = true

            return Effect.succeed(null)
          }
        },
        sha
      )

      expect(head).toBe('a'.repeat(40))
      expect(readCalled).toBe(false)
    })
  )

  it.effect('reads a branch name from the forge and refuses when it does not exist', () =>
    Effect.gen(function* () {
      const sha = 'b'.repeat(40)

      expect(yield* resolveBranchBaseHead({ readBranch: () => Effect.succeed(sha) }, 'main')).toBe(sha)

      const failure = yield* Effect.flip(resolveBranchBaseHead({ readBranch: () => Effect.succeed(null) }, 'missing'))

      expect(failure.message).toContain('Branch "missing" does not exist')
    })
  )
})
