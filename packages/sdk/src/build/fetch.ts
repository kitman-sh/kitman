import { Packument, tarballMatches } from '@kitman/core/npm-registry'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

export class DeclarationsInvalid extends Schema.TaggedError<DeclarationsInvalid>()('DeclarationsInvalid', {
  reason: Schema.String
}) {
  override get message() {
    return `The Kit's declarations are invalid: ${this.reason}`
  }
}

export class SourceFetchFailed extends Schema.TaggedError<SourceFetchFailed>()('SourceFetchFailed', {
  reason: Schema.String
}) {
  override get message() {
    return `A setup source does not fetch: ${this.reason}`
  }
}

export const run = (command: string, args: readonly string[], cwd: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make(command, args, { cwd, stdin: 'ignore' }))

    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        Stream.mkString(Stream.decodeText(handle.stdout)),
        Stream.mkString(Stream.decodeText(handle.stderr)),
        handle.exitCode
      ],
      { concurrency: 3 }
    )

    return { stdout, stderr, ok: exitCode === 0 }
  }).pipe(Effect.scoped)

export const failure = (result: { readonly stdout: string; readonly stderr: string }) =>
  (result.stderr.trim() || result.stdout.trim()).slice(-2_000)

/** `file` under `boundary` with its links resolved, refused where they lead out of it. */
export const confined = (boundary: string, file: string, what: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const unreadable = () => new DeclarationsInvalid({ reason: `${what} does not read` })
    const real = yield* fs.realPath(path.join(boundary, file)).pipe(Effect.mapError(unreadable))

    if (path.relative(yield* fs.realPath(boundary).pipe(Effect.mapError(unreadable)), real).startsWith('..'))
      return yield* new DeclarationsInvalid({ reason: `${what}: ${file} links outside its source` })

    return real
  })

/**
 * Every file under `root` but git's own, by path relative to it with `/` separators. A fetched source is confined to
 * `root`, so its symlinks cannot read the build host.
 */
export const readTree = (root: string, what: string, fetched = false) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const unreadable = () => new DeclarationsInvalid({ reason: `${what} does not read` })
    const entries = yield* fs.readDirectory(root, { recursive: true }).pipe(Effect.mapError(unreadable))
    const files: Record<string, Uint8Array> = {}

    for (const entry of entries.toSorted()) {
      const relative = entry.split(path.sep).join('/')

      if (relative === '.git' || relative.startsWith('.git/')) continue
      const file = fetched ? yield* confined(root, entry, what) : path.join(root, entry)

      if ((yield* fs.stat(file).pipe(Effect.mapError(unreadable))).type !== 'File') continue
      files[relative] = yield* fs.readFile(file).pipe(Effect.mapError(unreadable))
    }

    return files
  })

export type TreeFile = { readonly bytes: Uint8Array; readonly executable: boolean }

/**
 * Every file under `root` but git's own, by path relative to it with `/` separators, with its bytes and normalized
 * executable bit (true when any execute bit is set). A fetched source is confined to `root`, so its symlinks cannot
 * read the build host.
 */
export const readTreeWithModes = (root: string, what: string, fetched = false) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const unreadable = () => new DeclarationsInvalid({ reason: `${what} does not read` })
    const entries = yield* fs.readDirectory(root, { recursive: true }).pipe(Effect.mapError(unreadable))
    const files: Record<string, TreeFile> = {}

    for (const entry of entries.toSorted()) {
      const relative = entry.split(path.sep).join('/')

      if (relative === '.git' || relative.startsWith('.git/')) continue
      const file = fetched ? yield* confined(root, entry, what) : path.join(root, entry)
      const info = yield* fs.stat(file).pipe(Effect.mapError(unreadable))

      if (info.type !== 'File') continue
      files[relative] = {
        bytes: yield* fs.readFile(file).pipe(Effect.mapError(unreadable)),
        executable: (info.mode & 0o111) !== 0
      }
    }

    return files
  })

export type GitLocation = { readonly url: string; readonly ref: string | undefined }

/** Where a build fetches a git source; a test replaces it to stay off the network. */
export const GitSourceLocation = Context.Reference<(declared: GitLocation) => GitLocation>(
  'kitman/sdk/build/GitSourceLocation',
  { defaultValue: () => declared => declared }
)

const normalizeSparsePaths = (paths: readonly string[] | undefined): readonly string[] | undefined => {
  if (paths === undefined || paths.length === 0) return undefined
  const normalized = new Set<string>()

  for (const raw of paths) {
    if (raw.includes('\0') || raw.startsWith('/')) return undefined

    const segments = raw
      .replaceAll('\\', '/')
      .split('/')
      .filter(segment => segment !== '' && segment !== '.')

    if (segments.length === 0 || segments.some(segment => segment === '..')) return undefined
    normalized.add(segments.join('/'))
  }

  return [...normalized].toSorted()
}

const fetchGitPlain = (url: string, ref: string | undefined, what: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const checkout = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-git-' })

    for (const args of [
      ['init', '--quiet'],
      ['fetch', '--quiet', '--depth', '1', '--', url, ref ?? 'HEAD'],
      ['checkout', '--quiet', 'FETCH_HEAD']
    ]) {
      const result = yield* run('git', args, checkout)

      if (!result.ok)
        return yield* new SourceFetchFailed({
          reason: `${what}: git ${url}${ref === undefined ? '' : ` at ${ref}`}: ${failure(result)}`
        })
    }

    return checkout
  })

const fetchGitSparse = (url: string, ref: string | undefined, paths: readonly string[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const checkout = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-git-' })

    const discard = () =>
      fs.remove(checkout, { recursive: true, force: true }).pipe(Effect.ignore, Effect.as(undefined))

    for (const args of [
      ['init', '--quiet'],
      ['sparse-checkout', 'init', '--cone'],
      ['sparse-checkout', 'set', '--', ...paths],
      ['fetch', '--quiet', '--depth', '1', '--filter=blob:none', '--', url, ref ?? 'HEAD'],
      ['checkout', '--quiet', 'FETCH_HEAD']
    ]) {
      const result = yield* run('git', args, checkout).pipe(Effect.orElseSucceed(() => undefined))

      if (result === undefined || !result.ok) return yield* discard()
    }

    for (const requested of paths) {
      const info = yield* fs.stat(path.join(checkout, requested)).pipe(Effect.orElseSucceed(() => undefined))

      if (info?.type !== 'Directory') return yield* discard()
    }

    return checkout
  })

/** A shallow checkout of `ref`, or of the default branch, in a directory that lasts as long as the build. */
export const fetchGit = (declared: GitLocation, what: string, paths?: readonly string[]) =>
  Effect.gen(function* () {
    const { url, ref } = (yield* GitSourceLocation)(declared)
    const sparsePaths = /^(https?|file):\/\//i.test(url) ? normalizeSparsePaths(paths) : undefined

    if (sparsePaths !== undefined) {
      const sparse = yield* fetchGitSparse(url, ref, sparsePaths)

      if (sparse !== undefined) return sparse
    }

    return yield* fetchGitPlain(url, ref, what)
  })

/** An npm package's files at the exact version or dist-tag `wanted`, its tarball checked against npm's integrity. */
export const fetchNpm = (name: string, wanted: string, what: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const registry = yield* Config.String('NPM_CONFIG_REGISTRY').pipe(
      Config.withDefault('https://registry.npmjs.org'),
      Effect.orDie
    )

    const failed = (reason: string) => new SourceFetchFailed({ reason: `${what}: npm ${name}@${wanted}: ${reason}` })

    const packument = yield* HttpClient.get(`${registry.replace(/\/+$/, '')}/${name.replace('/', '%2F')}`).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Packument)),
      Effect.mapError(error => failed(error.message))
    )

    const dist = packument.versions[packument['dist-tags'][wanted] ?? wanted]?.dist

    if (dist === undefined) return yield* failed('npm has no such version or dist-tag')

    const tarball = yield* HttpClient.get(dist.tarball).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(response => response.arrayBuffer),
      Effect.map(buffer => new Uint8Array(buffer)),
      Effect.mapError(error => failed(error.message))
    )

    if (!tarballMatches(tarball, dist))
      return yield* failed(`the tarball does not match its integrity ${dist.integrity ?? `sha1 ${dist.shasum}`}`)

    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-npm-' })

    yield* fs.writeFile(path.join(directory, 'package.tgz'), tarball).pipe(Effect.orDie)
    const extracted = yield* run('tar', ['-xzf', 'package.tgz'], directory)

    if (!extracted.ok) return yield* failed(`the tarball does not extract: ${failure(extracted)}`)

    return yield* confined(directory, 'package', what)
  }).pipe(Effect.provide(FetchHttpClient.layer))
