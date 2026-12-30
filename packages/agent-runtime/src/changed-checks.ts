import { tierOf, type RepositoryCheck } from '@kitman/core'
import { checkRunsForChange } from '@kitman/core/check-paths'
import * as Effect from 'effect/Effect'
import { gitAt, type Git } from './checkout-git'

export type ChangedCheckSelection<C extends RepositoryCheck> = {
  /** Checks to run, with `changedCommand`, else `affected`, substituted for `command` when defined. */
  readonly run: readonly C[]
  /** Checks left out: `gate` checks, and those whose `paths` globs matched no changed files. */
  readonly skipped: readonly C[]
  /** The names of those left out as `gate` checks. */
  readonly gates: readonly string[]
}

/**
 * Filters `checks` to those affected by `changedFiles` and swaps in each check's `changedCommand`, else `affected`, when
 * present. When what changed is unknown, each runs whole. A `gate` check runs once before a change lands, not in each
 * round of work, so it is left out unless `named` asks for it.
 */
export function selectChangedChecks<C extends RepositoryCheck>(
  checks: readonly C[],
  changedFiles: readonly string[] | undefined,
  named: readonly string[] = []
): ChangedCheckSelection<C> {
  const run: C[] = []
  const skipped: C[] = []
  const gates: string[] = []

  for (const check of checks) {
    if (tierOf(check) === 'gate' && !named.includes(check.name)) {
      skipped.push(check)
      gates.push(check.name)
      continue
    }

    if (changedFiles === undefined) {
      run.push(check)
      continue
    }

    if (!checkRunsForChange(check, changedFiles)) {
      skipped.push(check)
      continue
    }

    run.push({ ...check, command: check.changedCommand ?? check.affected ?? check.command })
  }

  return { run, skipped, gates }
}

const splitLines = (output: string) =>
  output
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')

const baseCandidates = ['origin/HEAD', 'origin/main', 'origin/master'] as const

type ChangeReader<E, R> = (
  command: 'diff' | 'ls-files' | 'merge-base',
  ...args: readonly string[]
) => Effect.Effect<string, E, R>

/**
 * Lists files changed in the checkout `git` reads relative to the branch's merge-base with its default remote branch
 * (when available) plus all staged, unstaged, and untracked files.
 */
export const changedFilesWithGit = <E, R>(git: ChangeReader<E, R>): Effect.Effect<readonly string[], never, R> =>
  Effect.gen(function* () {
    let base: string | undefined

    for (const candidate of baseCandidates) {
      const resolved = yield* git('merge-base', 'HEAD', candidate).pipe(
        Effect.map(text => text.trim()),
        Effect.orElseSucceed(() => '')
      )

      if (resolved !== '') {
        base = resolved
        break
      }
    }

    const tracked = yield* (
      base !== undefined
        ? git('diff', '--name-only', base)
        : git('diff', '--name-only', 'HEAD').pipe(Effect.catch(() => git('diff', '--name-only', '--cached')))
    ).pipe(Effect.orElseSucceed(() => ''))

    const untracked = yield* git('ls-files', '--others', '--exclude-standard').pipe(Effect.orElseSucceed(() => ''))

    return [...new Set([...splitLines(tracked), ...splitLines(untracked)])].toSorted((a, b) => a.localeCompare(b))
  })

/** The files changed between two commits of the repository `git` reads, a rename as both its paths. */
export const changedFilesBetween = (git: Git, from: string, to: string) =>
  Effect.map(git('diff', '--name-only', '--no-renames', '-z', '--end-of-options', from, to, '--'), output =>
    output.split('\0').filter(file => file !== '')
  )

/** The files of the commit `from` that `to` lacks, a renamed one at its old path. */
export const deletedFilesBetween = (git: Git, from: string, to: string) =>
  Effect.map(
    git('diff', '--name-only', '--diff-filter=D', '--no-renames', '-z', '--end-of-options', from, to, '--'),
    output => output.split('\0').filter(file => file !== '')
  )

/** The files changed in a checkout the Runner made; `undefined` for any other, whose git the Runner does not run. */
export const changedFilesInCheckout = (checkout: string) => {
  const git = gitAt(checkout)

  return git('rev-parse', '--git-dir').pipe(
    Effect.andThen(changedFilesWithGit(git)),
    Effect.orElseSucceed(() => undefined)
  )
}
