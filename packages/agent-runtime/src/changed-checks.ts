import { tierOf, type RepositoryCheck } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { gitAt } from './checkout-git'

const normalizePath = (file: string) => file.replaceAll('\\', '/').replace(/^\.\//u, '')

/** Whether any changed file matches any of the check's `paths` globs. */
export function matchesAnyPath(changedFiles: readonly string[], patterns: readonly string[]): boolean {
  if (patterns.length === 0) return true

  const globs = patterns.map(pattern => new Bun.Glob(normalizePath(pattern)))

  return changedFiles.some(file => {
    const normalized = normalizePath(file)

    return globs.some(glob => glob.match(normalized))
  })
}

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

    if (check.paths !== undefined && check.paths.length > 0 && !matchesAnyPath(changedFiles, check.paths)) {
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

/** The files changed in a checkout the Runner made; `undefined` for any other, whose git the Runner does not run. */
export const changedFilesInCheckout = (checkout: string) => {
  const git = gitAt(checkout)

  return git('rev-parse', '--git-dir').pipe(
    Effect.andThen(changedFilesWithGit(git)),
    Effect.orElseSucceed(() => undefined)
  )
}
