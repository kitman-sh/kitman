import * as Effect from 'effect/Effect'
import { gitAt, withScratchIndex } from './checkout-git'
import { CommandFailed, type ProcessResult } from './command'

const withoutFiles = 'Without the files to run'

const withFiles = 'With the files to run'

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

/**
 * Gives the checkout at `worktree` a history in which its last commit added `files` and changed nothing else, though its
 * files stay as they are, and answers with the commit before it. What compares the two takes `files` alone as changed.
 */
export const addFilesLast = (worktree: string, files: readonly string[]) =>
  withScratchIndex(worktree, 'empty', git =>
    Effect.gen(function* () {
      const commit = (tree: string, parent: string, message: string) =>
        Effect.map(git('commit-tree', tree, '-p', parent, '-m', message), id => id.trim())

      yield* git('read-tree', 'HEAD')
      yield* git('update-index', '--force-remove', '--', ...files)

      const before = yield* commit((yield* git('write-tree')).trim(), 'HEAD', withoutFiles)

      yield* git('update-ref', '--no-deref', 'HEAD', yield* commit('HEAD^{tree}', before, withFiles))

      return before
    })
  )

const addFilesLastScript = (files: readonly string[]) => `set -e
export GIT_AUTHOR_NAME=Kitman GIT_AUTHOR_EMAIL=runner@kitman.invalid
export GIT_COMMITTER_NAME=Kitman GIT_COMMITTER_EMAIL=runner@kitman.invalid
export GIT_INDEX_FILE="$TMPDIR/kitman-index"
rm -f "$GIT_INDEX_FILE"
git read-tree HEAD
git update-index --force-remove -- ${files.map(quoted).join(' ')}
tree=$(git write-tree)
before=$(git commit-tree "$tree" -p HEAD -m ${quoted(withoutFiles)})
head=$(git commit-tree 'HEAD^{tree}' -p "$before" -m ${quoted(withFiles)})
git update-ref --no-deref HEAD "$head"
echo "$before"`

/** Gives the checkout at `worktree` the history of `commit` again, undoing `addFilesLast`. */
export const restoreHistory = (worktree: string, commit: string) =>
  gitAt(worktree)('update-ref', '--no-deref', 'HEAD', commit)

type RunWithin<E, R> = (command: string) => Effect.Effect<ProcessResult, E, R>

const lastLineOf = <E, R>(ran: Effect.Effect<ProcessResult, E, R>) =>
  Effect.flatMap(ran, ({ exitCode, output }) =>
    exitCode === 0
      ? Effect.succeed(output.trim().split('\n').at(-1) ?? '')
      : Effect.fail(new CommandFailed({ command: 'git', reason: output.trim().slice(-500) }))
  )

/** `addFilesLast` for a checkout in an Environment, whose repository only what `run` runs there can reach. */
export const addFilesLastWithin = <E, R>(run: RunWithin<E, R>, files: readonly string[]) =>
  lastLineOf(run(addFilesLastScript(files)))

/** `restoreHistory` for such a checkout. */
export const restoreHistoryWithin = <E, R>(run: RunWithin<E, R>, commit: string) =>
  lastLineOf(run(`git update-ref --no-deref HEAD ${quoted(commit)}`))
