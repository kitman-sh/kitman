import type { SkippedCheck } from './work-unit'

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

type PathScoped = { readonly paths?: readonly string[] | undefined }

/** Whether a change to `changedFiles` runs the check: its `paths` match one of them, or it has none. */
export const checkRunsForChange = (check: PathScoped, changedFiles: readonly string[]) =>
  matchesAnyPath(changedFiles, check.paths ?? [])

/** The `checks` a change runs, with those in `named` whatever it touched; the others are skipped for their `paths`. */
export function checksForChange<C extends PathScoped & { readonly name: string }>(
  checks: readonly C[],
  changedFiles: readonly string[],
  named: readonly string[]
) {
  const runs = (check: C) => named.includes(check.name) || checkRunsForChange(check, changedFiles)

  return {
    run: checks.filter(runs),
    skipped: checks.flatMap(check =>
      runs(check) ? [] : [{ name: check.name, reason: 'paths' } satisfies SkippedCheck]
    )
  }
}
