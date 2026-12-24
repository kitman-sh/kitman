import type { RepositoryCheck } from '@kitman/core'
import { checkRunsForChange } from '@kitman/core/check-paths'
import * as Effect from 'effect/Effect'
import { runCommand } from './command'

export type ChangedCheckSelection<C extends RepositoryCheck> = {
  /** Checks to run, with `changedCommand`, else `affected`, substituted for `command` when defined. */
  readonly run: readonly C[]
  /** Checks skipped because their `paths` globs matched no changed files. */
  readonly skipped: readonly C[]
}

/** Filters `checks` to those affected by `changedFiles` and swaps in each check's `changedCommand`, else `affected`, when present. */
export function selectChangedChecks<C extends RepositoryCheck>(
  checks: readonly C[],
  changedFiles: readonly string[]
): ChangedCheckSelection<C> {
  const run: C[] = []
  const skipped: C[] = []

  for (const check of checks) {
    if (!checkRunsForChange(check, changedFiles)) {
      skipped.push(check)
      continue
    }

    run.push({ ...check, command: check.changedCommand ?? check.affected ?? check.command })
  }

  return { run, skipped }
}

const splitLines = (output: string) =>
  output
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')

const baseCandidates = ['origin/HEAD', 'origin/main', 'origin/master'] as const

/**
 * Lists files changed in `checkout` relative to the branch's merge-base with its default remote branch (when available)
 * plus all staged, unstaged, and untracked files, using `git`.
 */
export const changedFilesWithGit = <E, R>(
  checkout: string,
  git: (args: readonly string[]) => Effect.Effect<string, E, R>
): Effect.Effect<readonly string[], never, R> =>
  Effect.gen(function* () {
    let base: string | undefined

    for (const candidate of baseCandidates) {
      const resolved = yield* git(['-C', checkout, 'merge-base', 'HEAD', candidate]).pipe(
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
        ? git(['-C', checkout, 'diff', '--name-only', base])
        : git(['-C', checkout, 'diff', '--name-only', 'HEAD']).pipe(
            Effect.catch(() => git(['-C', checkout, 'diff', '--name-only', '--cached']))
          )
    ).pipe(Effect.orElseSucceed(() => ''))

    const untracked = yield* git(['-C', checkout, 'ls-files', '--others', '--exclude-standard']).pipe(
      Effect.orElseSucceed(() => '')
    )

    return [...new Set([...splitLines(tracked), ...splitLines(untracked)])].toSorted((a, b) => a.localeCompare(b))
  })

/** The files changed between two commits of `checkout`, a rename as both its paths. */
export const changedFilesBetween = (checkout: string, from: string, to: string) =>
  Effect.map(
    runCommand('git', [
      '-C',
      checkout,
      'diff',
      '--name-only',
      '--no-renames',
      '-z',
      '--end-of-options',
      from,
      to,
      '--'
    ]),
    output => output.split('\0').filter(file => file !== '')
  )

/** Lists changed files in `checkout` using the host `git` command. */
export const changedFilesInCheckout = (checkout: string) =>
  changedFilesWithGit(checkout, args => runCommand('git', args))
