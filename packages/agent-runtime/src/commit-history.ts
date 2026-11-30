import {
  commitMessageMax,
  compareCommitMax,
  type CommitHistory,
  type CompareSpec,
  type HistorySide
} from '@kitman/core'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import { runCommand } from './command'

/** Why two revisions cannot be compared. */
export class HistoryUnread extends Data.TaggedError('HistoryUnread')<{ readonly message: string }> {}

/** Compares `spec.base` and `spec.head` in a clone: what each has that the other lacks, and its first-parent line. */
export const readCommitHistory = (checkout: string, spec: CompareSpec, commitMax = compareCommitMax) =>
  Effect.gen(function* () {
    const git = (...args: string[]) => Effect.map(runCommand('git', ['-C', checkout, ...args]), out => out.trim())

    const commitOf = (revision: string) =>
      git('rev-parse', '--verify', '--quiet', '--end-of-options', `${revision}^{commit}`).pipe(
        Effect.mapError(() => new HistoryUnread({ message: `\`${revision}\` names no commit` }))
      )

    const base = yield* commitOf(spec.base)
    const head = yield* commitOf(spec.head)

    const mergeBase = yield* git('merge-base', base, head).pipe(
      Effect.mapError(() => new HistoryUnread({ message: `\`${spec.base}\` and \`${spec.head}\` share no history` }))
    )

    const differing = Number(yield* git('rev-list', '--count', `${base}...${head}`))

    if (differing > commitMax)
      return yield* new HistoryUnread({
        message: `\`${spec.base}\` and \`${spec.head}\` differ by ${differing.toLocaleString('en-US')} commits, more than the ${commitMax.toLocaleString('en-US')} a comparison reads`
      })

    const listed = (...args: string[]) =>
      Effect.map(git('rev-list', ...args), out => (out === '' ? [] : out.split('\n')))

    // Each message ends in a NUL, which no commit message holds.
    const messages = (range: string) =>
      Effect.map(git('log', '--topo-order', `--max-count=${commitMessageMax.count}`, '--format=%B%x00', range), out =>
        out
          .split('\0')
          .map(message => message.trim().slice(0, commitMessageMax.length))
          .slice(0, -1)
      )

    const side = (from: string, to: string) =>
      Effect.gen(function* () {
        const range = `${from}..${to}`

        return {
          commits: yield* listed('--topo-order', range),
          firstParent: yield* listed('--first-parent', range),
          messages: yield* messages(range)
        } satisfies HistorySide
      })

    return {
      base,
      head,
      mergeBase,
      ahead: yield* side(base, head),
      behind: yield* side(head, base)
    } satisfies CommitHistory
  })
