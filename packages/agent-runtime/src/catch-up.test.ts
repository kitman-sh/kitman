import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type { PlatformError } from 'effect/PlatformError'
import { catchUpReport, normalizedDiff } from './catch-up'
import { settleCheckout } from './checkout-git'
import { runCommand } from './command'

const lines = (count: number, label = 'line') => Array.from({ length: count }, (_, index) => `${label} ${index + 1}`)

/**
 * A branch that changed line 10 of `app.ts` and added `own.ts`, in a clone whose `origin/main` then moved on with
 * `moveMain`, merged in cleanly, and `afterMerge` run in the clone before what the Step pushes is committed.
 */
const caughtUp = (
  moveMain: (
    write: (path: string, text: string) => Effect.Effect<void, PlatformError>
  ) => Effect.Effect<void, PlatformError>,
  afterMerge: (
    write: (path: string, text: string) => Effect.Effect<void, PlatformError>
  ) => Effect.Effect<void, PlatformError> = () => Effect.void
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const origin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-catch-up-origin-' })
    const branch = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-catch-up-branch-' })

    const gitIn =
      (directory: string) =>
      (...args: string[]) =>
        runCommand('git', [
          '-C',
          directory,
          '-c',
          'user.name=Kitman',
          '-c',
          'user.email=kitman@test',
          '-c',
          'commit.gpgsign=false',
          ...args
        ])

    const writeIn = (directory: string) => (path: string, text: string) =>
      fs.writeFileString(`${directory}/${path}`, text)

    const main = gitIn(origin)
    const git = gitIn(branch)
    const app = lines(20)

    yield* main('init', '--quiet', '--initial-branch=main')
    yield* writeIn(origin)('app.ts', `${app.join('\n')}\n`)
    yield* main('add', '--all')
    yield* main('commit', '--quiet', '-m', 'base')
    yield* runCommand('git', ['clone', '--quiet', origin, branch])
    yield* settleCheckout(branch)

    yield* writeIn(branch)(
      'app.ts',
      `${app.map((line, index) => (index === 9 ? 'line 10, changed' : line)).join('\n')}\n`
    )
    yield* writeIn(branch)('own.ts', 'export const own = 1\n')
    yield* git('add', '--all')
    yield* git('commit', '--quiet', '-m', 'branch')
    const from = (yield* git('rev-parse', 'HEAD')).trim()

    yield* moveMain(writeIn(origin))
    yield* main('add', '--all')
    yield* main('commit', '--quiet', '-m', 'main moves on')
    yield* git('fetch', '--quiet', 'origin')
    yield* git('merge', '--quiet', '--no-edit', 'origin/main')
    const merged = (yield* git('rev-parse', 'HEAD')).trim()

    yield* afterMerge(writeIn(branch))
    yield* git('add', '--all')
    yield* git('commit', '--quiet', '--allow-empty', '-m', 'Step sync:1')
    const head = (yield* git('rev-parse', 'HEAD')).trim()

    const report = yield* catchUpReport(branch, { from, merged, head, target: 'main', conflicted: [] })

    return { from, head, report }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

describe('catchUpReport', () => {
  it.effect("finds the branch's own diff unchanged when the target moved its lines and changed others", () =>
    Effect.gen(function* () {
      const { from, head, report } = yield* caughtUp(write =>
        Effect.andThen(
          // Shifts every line of the branch's hunk, and changes a line near it.
          write(
            'app.ts',
            `${['header 1', 'header 2', ...lines(20).map((line, i) => (i === 12 ? 'line 13, main' : line))].join('\n')}\n`
          ),
          write('main.ts', 'export const main = 1\n')
        )
      )

      expect(report).toEqual({ from, head, conflicted: [], rewritten: [], changed: [], truncated: false })
    })
  )

  it.effect("names a file whose own diff the merge changed, as when the target made the branch's change too", () =>
    Effect.gen(function* () {
      const { report } = yield* caughtUp(write => write('own.ts', 'export const own = 1\n'))

      expect(report).toMatchObject({ rewritten: [], changed: ['own.ts'] })
    })
  )

  it.effect('names the files changed after the merge commit, such as a regenerated migration', () =>
    Effect.gen(function* () {
      const { report } = yield* caughtUp(
        write => write('main.ts', 'export const main = 1\n'),
        write => write('own.ts', 'export const own = 2\n')
      )

      expect(report).toMatchObject({ rewritten: ['own.ts'], changed: ['own.ts'] })
    })
  )
})

describe('normalizedDiff', () => {
  it("drops hunk positions, git's function context and a text file's blob ids, keeping every changed line", () => {
    const at = (start: number, blob: string) =>
      [
        'diff --git a/app.ts b/app.ts',
        `index ${blob}..${blob}f 100644`,
        '--- a/app.ts',
        '+++ b/app.ts',
        `@@ -${start} +${start},2 @@ function main() {`,
        '-line 10',
        '+line 10, changed',
        '+line 10b'
      ].join('\n')

    expect(normalizedDiff(at(10, 'aaa'))).toBe(normalizedDiff(at(12, 'bbb')))
    expect(normalizedDiff(at(10, 'aaa'))).toContain('@@ -1 +2 @@\n-line 10\n+line 10, changed\n+line 10b')
    expect(normalizedDiff(at(10, 'aaa'))).toContain('index 100644')
  })

  it("keeps a binary file's blob ids, its only content in a diff", () => {
    const binary = (blob: string) =>
      [
        'diff --git a/logo.png b/logo.png',
        `index 000..${blob} 100644`,
        'Binary files a/logo.png and b/logo.png differ'
      ].join('\n')

    expect(normalizedDiff(binary('aaa'))).not.toBe(normalizedDiff(binary('bbb')))
  })
})
