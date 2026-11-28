import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { runCommand } from './command'
import { SourceResolver } from './source-resolver'

describe('SourceResolver', () => {
  it.effect('resolves short and fully qualified branch and tag names, peeling annotated tags to their commit', () =>
    Effect.gen(function* () {
      const repository = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'kitman-refs-' })

      const git = (...args: string[]) =>
        runCommand('git', [
          '-C',
          repository,
          '-c',
          'user.name=Kitman',
          '-c',
          'user.email=kitman@test',
          '-c',
          'commit.gpgsign=false',
          '-c',
          'tag.gpgsign=false',
          ...args
        ])

      yield* git('init', '--quiet', '--initial-branch=main')
      yield* git('commit', '--quiet', '--allow-empty', '-m', 'skill')
      yield* git('tag', '-a', 'v1', '-m', 'v1')

      const commit = (yield* git('rev-parse', 'HEAD')).trim()
      const resolver = yield* SourceResolver
      const url = `file://${repository}`

      for (const ref of [undefined, 'main', 'refs/heads/main', 'v1', 'refs/tags/v1'])
        expect(yield* resolver.gitCommit(url, ref)).toBe(commit)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('resolves a remote from inside a checkout whose .git points at a missing directory', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const repository = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-refs-' })
      yield* runCommand('git', ['init', '--quiet', repository])
      yield* runCommand('git', [
        '-C',
        repository,
        '-c',
        'user.name=Kitman',
        '-c',
        'user.email=kitman@test',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--quiet',
        '--allow-empty',
        '-m',
        'skill'
      ])
      const commit = (yield* runCommand('git', ['-C', repository, 'rev-parse', 'HEAD'])).trim()

      // A worktree copied into a container without the gitdir its .git file names.
      const project = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-project-' })
      yield* fs.writeFileString(`${project}/.git`, `gitdir: ${project}/missing/.git/worktrees/project\n`)
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const previous = process.cwd()

          process.chdir(project)

          return previous
        }),
        previous => Effect.sync(() => process.chdir(previous))
      )

      expect(yield* (yield* SourceResolver).gitCommit(`file://${repository}`, undefined)).toBe(commit)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
