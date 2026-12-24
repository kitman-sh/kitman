import { Compression } from '@kitman/core/compression'
import { Packument, tarballMatches } from '@kitman/core/npm-registry'
import { scanTar } from '@kitman/core/tar'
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
import { planExtraction } from './tar-extraction'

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

export type GitLocation = { readonly url: string; readonly ref: string | undefined }

/** Where a build fetches a git source; a test replaces it to stay off the network. */
export const GitSourceLocation = Context.Reference<(declared: GitLocation) => GitLocation>(
  'kitman/sdk/build/GitSourceLocation',
  { defaultValue: () => declared => declared }
)

/** A shallow checkout of `ref`, or of the default branch, in a directory that lasts as long as the build. */
export const fetchGit = (declared: GitLocation, what: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { url, ref } = (yield* GitSourceLocation)(declared)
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

/** Makes the directory `names` lead to under `root`; false, going no further, where a link is on the way. */
const makeRealDirectory = (root: string, names: readonly string[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    let directory = root

    for (const name of names) {
      directory = path.join(directory, name)
      yield* fs.makeDirectory(directory, { recursive: true })

      if ((yield* fs.realPath(directory)) !== directory) return false
    }

    return true
  })

/** Removes what a link replaces: a file, a link or an empty directory. */
const makeWay = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const isEmptyDirectory = yield* fs.readDirectory(file).pipe(
      Effect.map(names => names.length === 0),
      Effect.orElseSucceed(() => false)
    )

    yield* fs.remove(file, { force: true, recursive: isEmptyDirectory })
  })

/** `invalid` names an archive that does not extract. */
const extractTarball = <E>(tarball: Uint8Array, directory: string, what: string, invalid: (reason: string) => E) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const compression = yield* Compression
    const tar = yield* compression.gzip.decompress(tarball).pipe(Effect.mapError(error => invalid(error.message)))
    const entries = scanTar(tar, { verifyChecksums: true })

    if (entries === undefined) return yield* Effect.fail(invalid('a tar header is invalid'))

    const plan = planExtraction(entries)

    if ('escaping' in plan)
      return yield* new DeclarationsInvalid({ reason: `${what}: ${plan.escaping} links outside its source` })

    if ('blocked' in plan) return yield* Effect.fail(invalid(`${plan.blocked}: ${plan.reason}`))

    const root = yield* fs.realPath(directory).pipe(Effect.mapError(error => invalid(error.message)))

    for (const step of plan.steps) {
      if (step.kind === 'files') {
        yield* Effect.tryPromise({
          try: () => new Bun.Archive(tar.subarray(step.start, step.end)).extract(root),
          catch: error => invalid(error instanceof Error ? error.message : String(error))
        })
        continue
      }

      const file = path.join(root, step.path)

      const unmade = (error: { readonly message: string }) => invalid(`${step.path.slice(1)}: ${error.message}`)
      const isReal = yield* makeRealDirectory(root, step.path.split('/').slice(1, -1)).pipe(Effect.mapError(unmade))

      if (!isReal) return yield* Effect.fail(unmade({ message: 'a link stands in for its directory' }))

      yield* Effect.gen(function* () {
        if (step.kind === 'remove') return yield* fs.remove(file)

        if (step.kind === 'hardlink') {
          yield* fs.stat(path.join(root, step.target))

          if (step.target === step.path) return
        }

        yield* makeWay(file)
        yield* step.kind === 'symlink' ? fs.symlink(step.target, file) : fs.link(path.join(root, step.target), file)
      }).pipe(Effect.mapError(unmade))
    }
  }).pipe(Effect.provide(Compression.layer))

/** An npm package's files at the exact version or dist-tag `wanted`, its tarball checked against npm's integrity. */
export const fetchNpm = (name: string, wanted: string, what: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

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

    yield* extractTarball(tarball, directory, what, reason => failed(`the tarball does not extract: ${reason}`))

    return yield* confined(directory, 'package', what)
  }).pipe(Effect.provide(FetchHttpClient.layer))
