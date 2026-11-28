import { catchUpPathLimit, type CatchUp } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { runCommand } from './command'

const hunkHeader = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/

/**
 * One file's diff without what a target change elsewhere in the file moves: hunk positions, the function name git
 * quotes after a hunk, and a text file's blob ids. A binary file keeps its blob ids, as they are its only content.
 */
export const normalizedDiff = (diff: string) => {
  const lines = diff.split('\n')
  const binary = lines.some(line => line.startsWith('Binary files ') || line === 'GIT binary patch')

  return lines
    .map(line => {
      if (!binary && line.startsWith('index ')) return line.replace(/^index [0-9a-f]+\.\.[0-9a-f]+/, 'index')
      const hunk = hunkHeader.exec(line)

      return hunk === null ? line : `@@ -${hunk[1] ?? '1'} +${hunk[2] ?? '1'} @@`
    })
    .join('\n')
}

const diffFlags = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--full-index', '--unified=0']

/**
 * What a base sync's merge did to the branch's own change: `from` is the head before the merge, `merged` the merge
 * commit and `head` what the Step pushed, all in `worktree`, which holds `origin/<target>` as it was merged. A
 * conflicted merge gives `automerged`, the tree git merged without the conflicted paths, so a file the agent changed
 * while the merge was open counts as rewritten.
 */
export const catchUpReport = (
  worktree: string,
  input: {
    readonly from: string
    readonly merged: string
    readonly head: string
    readonly target: string
    readonly conflicted: readonly string[]
    readonly automerged?: string
  }
) =>
  Effect.gen(function* () {
    const git = (...args: readonly string[]) => runCommand('git', ['-C', worktree, ...args])
    const target = `origin/${input.target}`

    const names = (from: string, to: string) =>
      Effect.map(git('diff', '--name-only', '-z', '--no-renames', from, to), out => out.split('\0').filter(Boolean))

    const ownDiff = (base: string, head: string, path: string) =>
      Effect.map(git('diff', ...diffFlags, base, head, '--', `:(literal,top)${path}`), normalizedDiff)

    const before = (yield* git('merge-base', input.from, target)).trim()
    const after = (yield* git('merge-base', input.head, target)).trim()

    const settled =
      input.automerged === undefined
        ? []
        : (yield* names(input.automerged, input.merged)).filter(path => !input.conflicted.includes(path))

    const rewritten = [...new Set([...settled, ...(yield* names(input.merged, input.head))])].sort()
    const paths = [...new Set([...(yield* names(before, input.from)), ...(yield* names(after, input.head))])].sort()

    const changed = yield* Effect.filter(
      paths.slice(0, catchUpPathLimit),
      path =>
        Effect.map(
          Effect.all([ownDiff(before, input.from, path), ownDiff(after, input.head, path)]),
          ([was, is]) => was !== is
        ),
      { concurrency: 8 }
    )

    const lists = [input.conflicted, rewritten, paths]

    return {
      from: input.from,
      head: input.head,
      conflicted: input.conflicted.slice(0, catchUpPathLimit),
      rewritten: rewritten.slice(0, catchUpPathLimit),
      changed,
      truncated: lists.some(list => list.length > catchUpPathLimit)
    } satisfies CatchUp
  })
