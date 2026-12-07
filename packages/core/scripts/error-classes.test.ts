import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const repositoryRoot = join(import.meta.dirname, '..', '..', '..')

/**
 * Runs the catalog's own staleness test in a repository holding only core, whose tagged errors are fewer than the
 * copied catalog lists, and returns what its failure printed.
 */
const staleCatalogFailure = () => {
  const copyRoot = mkdtempSync(join(tmpdir(), 'stale-error-classes-'))

  try {
    const copiedCore = join(copyRoot, 'packages', 'core')
    const coreModules = join(repositoryRoot, 'packages', 'core', 'node_modules')

    cpSync(join(repositoryRoot, 'packages', 'core'), copiedCore, {
      recursive: true,
      filter: path => !path.endsWith('node_modules')
    })
    cpSync(join(repositoryRoot, 'tsconfig.base.json'), join(copyRoot, 'tsconfig.base.json'))
    symlinkSync(join(repositoryRoot, 'node_modules'), join(copyRoot, 'node_modules'))

    if (existsSync(coreModules)) symlinkSync(coreModules, join(copiedCore, 'node_modules'))

    execFileSync('git', ['init', '--quiet'], { cwd: copyRoot })
    execFileSync('git', ['add', 'packages'], { cwd: copyRoot })

    const { KITMAN_RUN_FILES_DIR: _, ...env } = process.env

    const run = spawnSync(
      'bun',
      [
        '--bun',
        join(repositoryRoot, 'node_modules', '.bin', 'vitest'),
        'run',
        '--testNamePattern=kitman_error_classes',
        'src/bug-evidence.test.ts'
      ],
      { cwd: copiedCore, encoding: 'utf8', env: { ...env, BUN_OPTIONS: '--no-env-file', NO_COLOR: '1' } }
    )

    return { status: run.status, output: `${run.stdout}${run.stderr}` }
  } finally {
    rmSync(copyRoot, { recursive: true, force: true })
  }
}

describe('a stale kitman_error_classes catalog', () => {
  it('fails naming the command that regenerates it', () => {
    const { status, output } = staleCatalogFailure()

    expect(status).not.toBe(0)
    expect(output).toContain("is the generated list of every tagged error in Kitman's shipped sources")
    expect(output).toContain('bun --filter @kitman/core generate:error-classes')
  }, 120_000)
})
