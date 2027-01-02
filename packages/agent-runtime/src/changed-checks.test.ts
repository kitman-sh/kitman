import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { changedFilesBetween, changedFilesInCheckout, selectChangedChecks } from './changed-checks'
import { gitAt, settleCheckout } from './checkout-git'
import { runCommand } from './command'

describe('selectChangedChecks', () => {
  it('skips checks with non-matching paths and substitutes changedCommand when present', () => {
    const checks = [
      { name: 'test', command: 'bun run test', changedCommand: 'bun run test --changed', paths: ['packages/**'] },
      { name: 'web', command: 'bun --filter web build', paths: ['apps/web/**'] },
      { name: 'lint', command: 'bun run lint' }
    ] as const

    const selected = selectChangedChecks(checks, ['packages/core/src/a.ts'])

    expect(selected.run).toEqual([
      {
        name: 'test',
        command: 'bun run test --changed',
        changedCommand: 'bun run test --changed',
        paths: ['packages/**']
      },
      { name: 'lint', command: 'bun run lint' }
    ])
    expect(selected.skipped.map(check => check.name)).toEqual(['web'])
  })

  it('runs what the change affects when a check has no changedCommand', () => {
    const test = { name: 'test', command: 'bun run test', affected: 'bun run test:affected' }

    expect(selectChangedChecks([test], ['a.ts']).run).toMatchObject([{ command: 'bun run test:affected' }])
    expect(selectChangedChecks([{ ...test, changedCommand: 'bun run test --changed' }], ['a.ts']).run).toMatchObject([
      { command: 'bun run test --changed' }
    ])
  })

  it('falls back to the normal command when a check has no changedCommand', () => {
    const checks = [{ name: 'typecheck', command: 'bun run typecheck', paths: ['packages/**'] }] as const

    const selected = selectChangedChecks(checks, ['packages/sdk/src/index.ts'])

    expect(selected.run).toEqual([{ name: 'typecheck', command: 'bun run typecheck', paths: ['packages/**'] }])
    expect(selected.skipped).toEqual([])
  })

  it('leaves out gate checks, whatever changed, but one asked for by name', () => {
    const lint = { name: 'lint', command: 'bun run lint' }
    const release = { name: 'release', command: 'scripts/release-check.sh', tier: 'gate' as const, paths: ['docs/**'] }
    const history = { name: 'history', command: 'bun test history', readsTarget: true }
    const checks = [lint, release, history, { name: 'quality', command: 'scripts/ci.sh', pipeline: true }]
    const names = (selection: readonly { readonly name: string }[]) => selection.map(({ name }) => name)

    for (const changedFiles of [['a.ts'], undefined]) {
      const selected = selectChangedChecks(checks, changedFiles)
      expect(names(selected.run)).toEqual(['lint'])
      expect(names(selected.skipped)).toEqual(['release', 'history', 'quality'])
      expect(selected.gates).toEqual(['release', 'history', 'quality'])
    }

    const named = selectChangedChecks([release, history], ['a.ts'], ['release', 'history'])
    expect(names(named.run)).toEqual(['history'])
    expect(names(named.skipped)).toEqual(['release'])
    expect(named.gates).toEqual([])
  })

  it('runs each whole command when what changed is unknown', () => {
    const test = { name: 'test', command: 'bun run test', affected: 'bun run test:affected', paths: ['packages/**'] }

    expect(selectChangedChecks([test], undefined)).toEqual({ run: [test], skipped: [], gates: [] })
  })
})

describe('changedFilesInCheckout', () => {
  it.live('includes modified tracked files and untracked files in a git checkout', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const repo = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-changed-files-' })

      const git = (...args: readonly string[]) =>
        runCommand('git', ['-C', repo, ...args], {
          env: {
            GIT_AUTHOR_NAME: 'Test',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'Test',
            GIT_COMMITTER_EMAIL: 'test@example.com'
          }
        })

      yield* git('init', '-b', 'main')
      yield* settleCheckout(repo)
      yield* fs.writeFileString(path.join(repo, 'a.ts'), 'export const a = 1\n')
      yield* git('add', '.')
      yield* git('commit', '-m', 'init')

      yield* fs.writeFileString(path.join(repo, 'a.ts'), 'export const a = 2\n')
      yield* fs.writeFileString(path.join(repo, 'b.ts'), 'export const b = 1\n')

      const changed = yield* changedFilesInCheckout(repo)

      expect(changed).toEqual(['a.ts', 'b.ts'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('never reads a revision as a git option, so it cannot write a file', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const repo = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-changed-files-' })
      const target = path.join(repo, 'kept.txt')

      yield* runCommand('git', ['-C', repo, 'init', '-b', 'main'])
      yield* settleCheckout(repo)
      yield* fs.writeFileString(target, 'kept\n')

      const listed = yield* Effect.exit(changedFilesBetween(gitAt(repo), `--output=${target}`, 'HEAD'))

      expect(listed._tag).toBe('Failure')
      expect(yield* fs.readFileString(target)).toBe('kept\n')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
