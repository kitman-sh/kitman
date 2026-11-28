import { describe, expect, it } from '@effect/vitest'
import { test } from 'vitest'
import * as Effect from 'effect/Effect'
import { changedFiles, filesAtHead, patchLimit } from './changed-files'

describe('changedFiles', () => {
  test('keeps what the forge reports and says when a patch is omitted, truncated or binary', () => {
    expect(
      changedFiles([
        { path: 'src/intake.ts', status: 'modified', additions: 2, deletions: 1, patch: '@@ -1 +1,2 @@\n-a\n+b\n+c' },
        { path: 'src/new.ts', previousPath: 'src/old.ts', status: 'renamed', additions: 0, deletions: 0 },
        { path: 'big.ts', status: 'added', additions: 9_000, patch: `+${'x'.repeat(patchLimit + 10)}` },
        { path: 'logo.png', status: 'added', isBinary: true }
      ])
    ).toEqual([
      {
        path: 'src/intake.ts',
        status: 'modified',
        additions: 2,
        deletions: 1,
        patch: '@@ -1 +1,2 @@\n-a\n+b\n+c',
        patchState: 'shown'
      },
      {
        path: 'src/new.ts',
        previousPath: 'src/old.ts',
        status: 'renamed',
        additions: 0,
        deletions: 0,
        patchState: 'omitted'
      },
      {
        path: 'big.ts',
        status: 'added',
        additions: 9_000,
        patch: `+${'x'.repeat(patchLimit - 1)}`,
        patchState: 'truncated'
      },
      { path: 'logo.png', status: 'added', patchState: 'binary' }
    ])
  })
})

describe('filesAtHead', () => {
  const listed = { files: [{ path: 'a.ts', status: 'modified', patchState: 'omitted' }] } as const

  const reading = (heads: readonly (string | undefined)[]) => {
    const remaining = [...heads]

    return filesAtHead({ head: Effect.sync(() => remaining.shift()), files: Effect.succeed(listed) })
  }

  it.effect('names the head the files were read at when it held still across the read', () =>
    Effect.gen(function* () {
      expect(yield* reading(['abc1234', 'abc1234'])).toEqual({ ...listed, headSha: 'abc1234' })
    })
  )

  it.effect('names no head when the branch moved during the read or the forge reported none', () =>
    Effect.gen(function* () {
      expect(yield* reading(['abc1234', 'def5678'])).toEqual(listed)
      expect(yield* reading([undefined, undefined])).toEqual(listed)
    })
  )
})
