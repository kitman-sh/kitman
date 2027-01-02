import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { CommandReleaseVerificationResult } from './activities'

const A = 'a'.repeat(40)

const B = 'b'.repeat(40)

const decode = Schema.decodeUnknownEffect(CommandReleaseVerificationResult)

const encode = Schema.encodeEffect(CommandReleaseVerificationResult)

describe('CommandReleaseVerificationResult schema', () => {
  it.effect('round-trips every post-run release verification outcome', () =>
    Effect.gen(function* () {
      const outcomes: readonly CommandReleaseVerificationResult[] = [
        {
          status: 'published',
          tag: 'v2.0.0',
          revision: B,
          url: 'https://forge.test/releases/v2.0.0',
          prerelease: false
        },
        {
          status: 'command-failed-after-push',
          commandStatus: 'failed',
          tag: 'v2.0.0',
          revision: B,
          reason: 'The release command failed after pushing tag "v2.0.0"'
        },
        {
          status: 'command-failed-after-push',
          commandStatus: 'interrupted',
          tag: 'v2.0.0',
          revision: B,
          reason: 'The release command was interrupted after pushing tag "v2.0.0"'
        },
        { status: 'tag-missing', tag: 'v2.0.0', reason: 'Tag not found' },
        {
          status: 'violation',
          tag: 'v2.0.0',
          violations: [
            { kind: 'wrong-revision', tag: 'v2.0.0', expectedRevision: B, actualRevision: A },
            { kind: 'branch-moved', branch: 'main', expectedHead: B, actualHead: null },
            { kind: 'extra-tag', tags: [{ name: 'v2.0.0-dup', revision: B }] }
          ],
          reason: 'Release verification failed'
        },
        {
          status: 'unverifiable',
          tag: 'v2.0.0',
          reason: 'Unable to verify release tag "v2.0.0" on the forge',
          detail: 'network unreachable'
        }
      ]

      for (const outcome of outcomes) expect(yield* decode(yield* encode(outcome))).toEqual(outcome)
    })
  )
})
