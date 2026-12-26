import * as ByteSize from 'effect/ByteSize'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as PlatformError from 'effect/PlatformError'
import { ChildProcessSpawner } from 'effect/process'
import { miseConfigFiles, readConventions } from './repository-conventions'

const repositoryConfigFile = 'kitman.config.ts'

/**
 * The files, in each directory from a RepoBinding's up to the root, that can give it a config or conventional tasks.
 * Lockfiles pick only the script runner, not the checks, so they are not downloaded.
 */
const candidateFiles = [
  repositoryConfigFile,
  ...miseConfigFiles,
  'justfile',
  '.justfile',
  'Justfile',
  'GNUmakefile',
  'makefile',
  'Makefile',
  'package.json'
]

const checkout = '/checkout'

const directoriesUp = (pathPrefix: string) => {
  const segments = pathPrefix.split('/').filter(segment => segment !== '')

  return segments.map((_, index) => segments.slice(0, segments.length - index).join('/')).concat('')
}

const absent = (method: string, path: string) =>
  PlatformError.badArgument({ module: 'FileSystem', method, description: `${path} is not in the repository` })

/** A checkout holding only `files`, by path from its root, that runs nothing. */
const filesOnly = (files: ReadonlyMap<string, string>) => {
  const relative = (path: string) => path.slice(checkout.length + 1)

  const fs = FileSystem.makeNoop({
    realPath: Effect.succeed,
    stat: path =>
      Effect.succeed({
        type: files.has(relative(path)) ? 'File' : 'Directory',
        mtime: Option.none(),
        atime: Option.none(),
        birthtime: Option.none(),
        dev: 0n,
        ino: Option.none(),
        mode: 0o644,
        nlink: Option.none(),
        uid: Option.none(),
        gid: Option.none(),
        rdev: Option.none(),
        size: ByteSize.zero,
        blksize: Option.none(),
        blocks: Option.none()
      }),
    readFileString: path => {
      const text = files.get(relative(path))

      return text === undefined ? Effect.fail(absent('readFileString', path)) : Effect.succeed(text)
    },
    readDirectory: directory => {
      const prefix = directory === checkout ? '' : `${relative(directory)}/`

      return Effect.succeed(
        [...files.keys()].flatMap(file =>
          file.startsWith(prefix) && !file.slice(prefix.length).includes('/') ? [file.slice(prefix.length)] : []
        )
      )
    }
  })

  const spawner = ChildProcessSpawner.make(() =>
    Effect.fail(
      PlatformError.badArgument({ module: 'ChildProcess', method: 'spawn', description: 'a forge read runs nothing' })
    )
  )

  return { fs, spawner }
}

/**
 * The checks a repository resolves at one revision, read one file at a time through `readText`, as a forge serves
 * them: the `kitman.config.ts` nearest `pathPrefix` that is not a Kit's, else its conventional checks. Mise's file
 * tasks and `.config/mise/conf.d` need a directory listing, so they are not read. Nothing in the repository runs.
 */
export const remoteChecks = <E>(readText: (path: string) => Effect.Effect<string | undefined, E>, pathPrefix: string) =>
  Effect.gen(function* () {
    const paths = directoriesUp(pathPrefix).flatMap(directory =>
      candidateFiles.map(file => (directory === '' ? file : `${directory}/${file}`))
    )

    const read = yield* Effect.forEach(paths, path => Effect.map(readText(path), text => [path, text] as const), {
      concurrency: 8
    })

    const files = new Map(read.flatMap(([path, text]) => (text === undefined ? [] : [[path, text] as const])))

    const config = directoriesUp(pathPrefix)
      .map(directory => (directory === '' ? repositoryConfigFile : `${directory}/${repositoryConfigFile}`))
      .find(file => {
        const text = files.get(file)

        return text !== undefined && !text.includes('defineKit')
      })

    if (config !== undefined) return { config, checks: [] }

    const { fs, spawner } = filesOnly(files)

    const conventions = yield* readConventions(checkout, pathPrefix).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provide(Path.layer)
    )

    return { checks: conventions.checks.map(check => ({ name: check.name, source: check.source })) }
  })
