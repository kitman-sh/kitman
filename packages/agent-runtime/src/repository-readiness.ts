import type { RepositoryFrontend, RepositoryFrontendKind } from '@kitman/core'
import { decodeJsonStringOption } from '@kitman/core/json'
import { isJsonObject } from '@kitman/core/runtime-type'
import { declaredSurfaceNames, EvaluationTime } from '@kitman-sh/sdk/repository/evaluate'
import * as ByteSize from 'effect/ByteSize'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as PlatformError from 'effect/PlatformError'
import * as Ref from 'effect/Ref'
import { ChildProcessSpawner } from 'effect/process'
import { miseConfigFiles, readConventions } from './repository-conventions'

const repositoryConfigFile = 'kitman.config.ts'

/** Directory names skipped when scanning a repository tree for frontend apps. */
const excludedFrontendDirectories = new Set([
  'node_modules',
  'vendor',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.astro',
  'target',
  'coverage',
  '.cache',
  '.turbo',
  '.vercel',
  '.git'
])

const configExtensions = '(?:ts|js|mjs|cjs|mts|cts)'

const nuxtConfigPattern = new RegExp(`^nuxt\\.config\\.${configExtensions}$`, 'u')

const nextConfigPattern = new RegExp(`^next\\.config\\.${configExtensions}$`, 'u')

const viteConfigPattern = new RegExp(`^vite\\.config\\.${configExtensions}$`, 'u')

const svelteConfigPattern = new RegExp(`^svelte\\.config\\.${configExtensions}$`, 'u')

const astroConfigPattern = new RegExp(`^astro\\.config\\.${configExtensions}$`, 'u')

const tauriConfigPattern = /^tauri\.conf\.json5?$/u

const electronConfigPattern =
  /^(?:electron-builder\.(?:yml|yaml|json5?|js|cjs|mjs|ts)|forge\.config\.(?:js|cjs|mjs|ts)|electron\.vite\.config\.(?:js|cjs|mjs|ts))$/u

const hasExcludedSegment = (directory: string) =>
  directory !== '' && directory.split('/').some(segment => excludedFrontendDirectories.has(segment))

const parentDirectory = (directory: string) => {
  const slash = directory.lastIndexOf('/')

  return slash === -1 ? '' : directory.slice(0, slash)
}

const packageJsonUsesElectron = (text: string) => {
  const parsed = Option.getOrUndefined(decodeJsonStringOption(text))

  if (!isJsonObject(parsed)) return false

  return (
    (isJsonObject(parsed.dependencies) && Object.hasOwn(parsed.dependencies, 'electron')) ||
    (isJsonObject(parsed.devDependencies) && Object.hasOwn(parsed.devDependencies, 'electron'))
  )
}

const normalizePrefix = (pathPrefix: string) => pathPrefix.split('/').filter(Boolean).join('/')

/**
 * Detects frontend apps and desktop shells from a list of repository-relative file paths at any depth, excluding
 * `node_modules`, `vendor`, and common build output directories.
 *
 * When `pathPrefix` is non-empty, only files under that directory are considered; reported `directory` values remain
 * repository-relative (`''` for the root).
 */
export const detectFrontendsFromPaths = (
  paths: readonly string[],
  pathPrefix = '',
  files?: ReadonlyMap<string, string>
): readonly RepositoryFrontend[] => {
  const prefix = normalizePrefix(pathPrefix)
  const byDirectory = new Map<string, Set<string>>()

  for (const raw of paths) {
    const normalized = raw.replace(/^\.\//u, '').replace(/\\/gu, '/')

    if (normalized === '' || normalized.startsWith('/')) continue

    if (prefix !== '' && normalized !== prefix && !normalized.startsWith(`${prefix}/`)) continue

    const slash = normalized.lastIndexOf('/')
    const directory = slash === -1 ? '' : normalized.slice(0, slash)
    const file = slash === -1 ? normalized : normalized.slice(slash + 1)

    if (hasExcludedSegment(directory)) continue

    let entries = byDirectory.get(directory)

    if (entries === undefined) {
      entries = new Set()
      byDirectory.set(directory, entries)
    }

    entries.add(file)
  }

  const detected = new Map<string, RepositoryFrontendKind>()

  const record = (directory: string, kind: RepositoryFrontendKind) => {
    const existing = detected.get(directory)

    if (existing === undefined) {
      detected.set(directory, kind)

      return
    }

    const priority: readonly RepositoryFrontendKind[] = [
      'tauri',
      'electron',
      'nuxt',
      'next',
      'sveltekit',
      'astro',
      'vite'
    ]

    if (priority.indexOf(kind) < priority.indexOf(existing)) detected.set(directory, kind)
  }

  for (const [directory, entries] of byDirectory) {
    const has = (pattern: RegExp) => {
      for (const file of entries) if (pattern.test(file)) return true

      return false
    }

    if (has(tauriConfigPattern)) {
      const appDir =
        directory === 'src-tauri' || directory.endsWith('/src-tauri') ? parentDirectory(directory) : directory

      record(appDir, 'tauri')
      continue
    }

    if (has(electronConfigPattern)) {
      record(directory, 'electron')
      continue
    }

    if (entries.has('package.json') && files !== undefined) {
      const packagePath = directory === '' ? 'package.json' : `${directory}/package.json`
      const text = files.get(packagePath)

      if (text !== undefined && packageJsonUsesElectron(text)) {
        record(directory, 'electron')
        continue
      }
    }

    if (has(nuxtConfigPattern)) {
      record(directory, 'nuxt')
      continue
    }

    if (has(nextConfigPattern)) {
      record(directory, 'next')
      continue
    }

    if (has(svelteConfigPattern)) {
      record(directory, 'sveltekit')
      continue
    }

    if (has(astroConfigPattern)) {
      record(directory, 'astro')
      continue
    }

    if (has(viteConfigPattern) && entries.has('index.html')) record(directory, 'vite')
  }

  return [...detected.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([directory, kind]) => ({ directory, kind }))
}

/** Walks a local checkout to detect frontend apps at any depth, excluding dependencies and build output. */
export const localFrontends = (root: string, pathPrefix = '') =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const prefix = normalizePrefix(pathPrefix)
    const start = prefix === '' ? root : path.join(root, prefix)
    const paths: string[] = []
    const files = new Map<string, string>()

    const walk = (directory: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const entries = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed((): readonly string[] => []))

        for (const entry of entries) {
          const full = path.join(directory, entry)
          const relative = path.relative(root, full).split(path.sep).join('/')

          if (hasExcludedSegment(relative)) continue

          const info = yield* fs.stat(full).pipe(Effect.orElseSucceed(() => undefined))

          if (info === undefined) continue

          if (info.type === 'Directory') {
            yield* walk(full)
          } else if (info.type === 'File') {
            paths.push(relative)

            if (entry === 'package.json') {
              const text = yield* fs.readFileString(full).pipe(Effect.orElseSucceed(() => undefined))

              if (text !== undefined) files.set(relative, text)
            }
          }
        }
      })

    yield* walk(start)

    return detectFrontendsFromPaths(paths, pathPrefix, files)
  })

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

/** The config and every file it extends together may hold up the API no longer than this. */
const evaluationLimitMs = 1_000

const directoriesUp = (pathPrefix: string) => {
  const segments = pathPrefix.split('/').filter(segment => segment !== '')

  return segments.map((_, index) => segments.slice(0, segments.length - index).join('/')).concat('')
}

const absent = (method: string, path: string, tag: 'NotFound' = 'NotFound') =>
  PlatformError.systemError({
    _tag: tag,
    module: 'FileSystem',
    method,
    description: `${path} is not in the repository`
  })

const fileStat = (isFile: boolean) => ({
  type: isFile ? ('File' as const) : ('Directory' as const),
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
})

/** A checkout holding only `files`, by path from its root, that runs nothing. */
const filesOnly = (files: ReadonlyMap<string, string>) => {
  const relative = (path: string) => path.slice(checkout.length + 1)

  const fs = FileSystem.makeNoop({
    realPath: Effect.succeed,
    stat: path => Effect.succeed(fileStat(files.has(relative(path)))),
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
 * Evaluates whether `config` declares at least one Surface after merging relative `extends`, reading files through
 * `readText` (and consulting `allPaths` when available to avoid probing missing paths). Forge read errors propagate
 * via `Effect.fail`; config evaluation errors yield `false`.
 */
const remoteHasSurface = <E>(
  config: string,
  seeded: ReadonlyMap<string, string>,
  readText: (path: string) => Effect.Effect<string | undefined, E>,
  allPaths: ReadonlySet<string> | undefined
) =>
  Effect.gen(function* () {
    const cache = new Map<string, string | undefined>(seeded)
    let forgeError: { readonly value: E } | undefined

    const knownDirectories =
      allPaths === undefined
        ? undefined
        : new Set(
            [...allPaths].flatMap(file => {
              const parts = file.split('/')
              const dirs: string[] = []

              for (let i = 1; i < parts.length; i++) dirs.push(parts.slice(0, i).join('/'))

              return dirs
            })
          )

    const relative = (target: string) =>
      target === checkout ? '' : target.startsWith(`${checkout}/`) ? target.slice(checkout.length + 1) : target

    const load = (rel: string): Effect.Effect<string | undefined, PlatformError.PlatformError> => {
      if (cache.has(rel)) return Effect.succeed(cache.get(rel))

      if (allPaths !== undefined && !allPaths.has(rel)) return Effect.undefined

      return readText(rel).pipe(
        Effect.tap(text => Effect.sync(() => void cache.set(rel, text))),
        Effect.catch(error => {
          forgeError = { value: error }

          return Effect.fail(
            PlatformError.badArgument({ module: 'FileSystem', method: 'readFileString', description: rel })
          )
        })
      )
    }

    const fs = FileSystem.makeNoop({
      realPath: target => {
        if (target === checkout) return Effect.succeed(target)
        const rel = relative(target)

        if (allPaths !== undefined) {
          if (allPaths.has(rel) || knownDirectories?.has(rel) === true) return Effect.succeed(target)

          return Effect.fail(absent('realPath', target))
        }

        return load(rel).pipe(
          Effect.flatMap(text =>
            text === undefined ? Effect.fail(absent('realPath', target)) : Effect.succeed(target)
          )
        )
      },
      stat: target => {
        if (target === checkout) return Effect.succeed(fileStat(false))
        const rel = relative(target)

        if (allPaths !== undefined) {
          if (allPaths.has(rel)) return Effect.succeed(fileStat(true))

          if (knownDirectories?.has(rel) === true) return Effect.succeed(fileStat(false))

          return Effect.fail(absent('stat', target))
        }

        return load(rel).pipe(
          Effect.flatMap(text =>
            text === undefined ? Effect.fail(absent('stat', target)) : Effect.succeed(fileStat(true))
          )
        )
      },
      readFileString: target => {
        const rel = relative(target)

        return load(rel).pipe(
          Effect.filterOrFail(
            (text): text is string => text !== undefined,
            () => absent('readFileString', target)
          )
        )
      }
    })

    const takenMs = yield* Ref.make(0)

    const surfaces = yield* declaredSurfaceNames(checkout, config).pipe(
      Effect.provideService(EvaluationTime, { limitMs: evaluationLimitMs, takenMs }),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provide(Path.layer),
      Effect.orElseSucceed((): readonly string[] => [])
    )

    if (forgeError !== undefined) return yield* Effect.fail(forgeError.value)

    return surfaces.length > 0
  })

export type RemoteChecksOptions = {
  /** Lists every file path of the repository once through the forge; undefined when they cannot all be listed. */
  readonly listFiles?: Effect.Effect<readonly string[] | undefined>
}

/**
 * The checks, frontend apps, and Surface presence a repository resolves at one revision, read through `readText` (and
 * optionally a single tree listing via `options.listFiles`), as a forge serves them: the `kitman.config.ts` nearest
 * `pathPrefix` that is not a Kit's, else its conventional checks. A config holding only checks does not stop frontend
 * or Surface detection. Mise's file tasks and `.config/mise/conf.d` need a directory listing, so they are not read.
 * Nothing in the repository runs.
 */
export const remoteChecks = <E>(
  readText: (path: string) => Effect.Effect<string | undefined, E>,
  pathPrefix: string,
  options?: RemoteChecksOptions
) =>
  Effect.gen(function* () {
    const listed = options?.listFiles === undefined ? undefined : yield* options.listFiles
    const allPaths = listed === undefined ? undefined : new Set(listed)

    const candidatePaths = directoriesUp(pathPrefix).flatMap(directory =>
      candidateFiles.map(file => (directory === '' ? file : `${directory}/${file}`))
    )

    const paths = allPaths === undefined ? candidatePaths : candidatePaths.filter(path => allPaths.has(path))

    const read = yield* Effect.forEach(paths, path => Effect.map(readText(path), text => [path, text] as const), {
      concurrency: 8
    })

    const files = new Map(read.flatMap(([path, text]) => (text === undefined ? [] : [[path, text] as const])))

    const frontends = listed === undefined ? [] : detectFrontendsFromPaths(listed, pathPrefix, files)

    const config = directoriesUp(pathPrefix)
      .map(directory => (directory === '' ? repositoryConfigFile : `${directory}/${repositoryConfigFile}`))
      .find(file => {
        const text = files.get(file)

        return text !== undefined && !text.includes('defineKit')
      })

    if (config !== undefined) {
      const hasSurface = yield* remoteHasSurface(config, files, readText, allPaths)

      return { config, checks: [], frontends, hasSurface }
    }

    const { fs, spawner } = filesOnly(files)

    const conventions = yield* readConventions(checkout, pathPrefix).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provide(Path.layer)
    )

    return {
      checks: conventions.checks.map(check => ({ name: check.name, source: check.source })),
      frontends,
      hasSurface: false
    }
  })
