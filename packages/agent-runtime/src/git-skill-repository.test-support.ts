import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { vi } from 'vitest'
import { runCommand } from './command'

/** Git fetches the repository in place of `url` until the scope closes, so only one can be in use at a time. */
export const gitSkillRepository = (
  root: string,
  url: string,
  files: Readonly<Record<string, string>>,
  links: Readonly<Record<string, string>> = {}
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const repository = yield* fs.makeTempDirectory({ directory: root, prefix: 'git-remote-' })
    const git = (...args: string[]) => runCommand('git', ['-C', repository, ...args])

    for (const [file, content] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(repository, file)), { recursive: true })
      yield* fs.writeFileString(path.join(repository, file), content)
    }

    for (const [file, target] of Object.entries(links)) {
      yield* fs.makeDirectory(path.dirname(path.join(repository, file)), { recursive: true })
      yield* fs.symlink(target, path.join(repository, file))
    }

    yield* git('init', '--quiet')
    yield* git('config', 'uploadpack.allowAnySHA1InWant', 'true')
    yield* git('add', '.')
    yield* git(
      '-c',
      'user.name=Kitman',
      '-c',
      'user.email=kitman@test',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'skill'
    )

    const commit = (yield* git('rev-parse', 'HEAD')).trim()

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        vi.stubEnv('GIT_CONFIG_COUNT', '1')
        vi.stubEnv('GIT_CONFIG_KEY_0', `url.file://${repository}.insteadOf`)
        vi.stubEnv('GIT_CONFIG_VALUE_0', url)
      }),
      () => Effect.sync(() => vi.unstubAllEnvs())
    )

    return commit
  })
