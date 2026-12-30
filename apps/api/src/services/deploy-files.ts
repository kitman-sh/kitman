import type { DeployFile, RepositoryReleaseCommand } from '@kitman/core'
import type { repoBindings } from '@kitman/db'
import {
  declaredReleaseCommand,
  EvaluationTime,
  findRepositoryConfig,
  listedDeployFiles,
  repositoryConfigFile
} from '@kitman-sh/sdk/repository/evaluate'
import * as ByteSize from 'effect/ByteSize'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Ref from 'effect/Ref'
import * as PlatformError from 'effect/PlatformError'
import type { ForgeClient } from '../forge-gateway/client'

/** The repository's own deploy script, beside its config or in the directory its command runs in. */
const deployScript = '.kitman/deploy'

/** Where the forge's files stand in the file system a config is read from. */
const root = '/repository'

/** The configs of one deploy together may hold up the API no longer than this. */
const evaluationLimitMs = 1_000

const configsMax = 256

type Found = {
  readonly type: 'file' | 'directory'
  readonly hash: string
}

type Forge = Pick<ForgeClient, 'directoryAt' | 'textFile'>

const messageOf = (error: { readonly message: string }) => error.message

/**
 * A commit's files as the forge has them. A path's hash is read only from a whole listing of its directory, and one that
 * is or crosses a symbolic link, or a submodule, is refused, as its hash says nothing of what it leads to.
 */
const commitFiles = (forge: Forge, revision: string) => {
  const listed = new Map<
    string,
    Effect.Effect<ReadonlyMap<string, { type: string; hash: string | undefined }>, string>
  >()

  const listing = (path: string, hash: string | undefined) =>
    Effect.gen(function* () {
      const known = listed.get(path)

      if (known !== undefined) return yield* known

      const read = yield* Effect.cached(
        Effect.gen(function* () {
          const directory = yield* forge
            .directoryAt({ revision, path, ...(hash === undefined ? undefined : { hash }) })
            .pipe(Effect.mapError(messageOf))

          if (directory === undefined) return yield* Effect.fail('the forge lists no files with their hashes')

          if (directory.more === true)
            return yield* Effect.fail(`the forge lists only a part of ${path === '' ? 'the repository' : path}`)

          return new Map(directory.entries.map(({ name, type, sha }) => [name, { type, hash: sha }]))
        })
      )

      listed.set(path, read)

      return yield* read
    })

  /** What is at `path`, from the repository's root; none when nothing is. */
  const at = (path: string): Effect.Effect<Option.Option<Found>, string> =>
    Effect.gen(function* () {
      const segments = path.split('/').filter(segment => segment !== '' && segment !== '.')
      let found: Found | undefined
      let parent = ''

      for (const [index, segment] of segments.entries()) {
        const entry = (yield* listing(parent, found?.hash)).get(segment)

        if (entry === undefined) return Option.none()
        const reached = parent === '' ? segment : `${parent}/${segment}`

        if (entry.type !== 'file' && entry.type !== 'directory')
          return yield* Effect.fail(`${reached} is a ${entry.type === 'symlink' ? 'symbolic link' : entry.type}`)

        if (entry.hash === undefined || entry.hash === '')
          return yield* Effect.fail(`the forge gives no hash of ${reached}`)

        if (entry.type === 'file' && index < segments.length - 1) return Option.none()

        found = { type: entry.type, hash: entry.hash }
        parent = reached
      }

      return Option.fromNullishOr(found)
    })

  return { at }
}

type CommitFiles = ReturnType<typeof commitFiles>

const refused = (method: string, path: string, tag: 'NotFound' | 'Unknown', description?: string) =>
  PlatformError.systemError({
    _tag: tag,
    module: 'FileSystem',
    method,
    pathOrDescriptor: path,
    ...(description === undefined ? undefined : { description })
  })

/** A commit's files as a read-only file system at `root`, which tells `read` of each it gives the text of. */
const fileSystemOf = (
  forge: Forge,
  revision: string,
  files: CommitFiles,
  read: Map<string, DeployFile>
): Layer.Layer<FileSystem.FileSystem> => {
  const inside = (path: string) => path.slice(root.length + 1)

  const found = (method: string, path: string) =>
    path === root
      ? Effect.succeed<Found>({ type: 'directory', hash: revision })
      : files.at(inside(path)).pipe(
          Effect.mapError(reason => refused(method, path, 'Unknown', reason)),
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.fail(refused(method, path, 'NotFound')),
              onSome: Effect.succeed
            })
          )
        )

  return FileSystem.layerNoop({
    realPath: path => Effect.as(found('realPath', path), path),
    stat: path =>
      Effect.map(found('stat', path), ({ type }) => ({
        type: type === 'directory' ? 'Directory' : 'File',
        mtime: Option.none(),
        atime: Option.none(),
        birthtime: Option.none(),
        dev: 0n,
        ino: Option.none(),
        mode: 0,
        nlink: Option.none(),
        uid: Option.none(),
        gid: Option.none(),
        rdev: Option.none(),
        size: ByteSize.bytes(0),
        blksize: Option.none(),
        blocks: Option.none()
      })),
    readFileString: path =>
      Effect.gen(function* () {
        const { hash } = yield* found('readFileString', path)

        if (read.size === configsMax)
          return yield* refused('readFileString', path, 'Unknown', `it needs more than ${configsMax} files`)

        const text = yield* forge
          .textFile(inside(path), revision)
          .pipe(Effect.mapError(error => refused('readFileString', path, 'Unknown', error.message)))

        if (text === undefined)
          return yield* refused('readFileString', path, 'Unknown', 'the forge gives no text of it')
        read.set(inside(path), { path: inside(path), status: 'read', kind: 'file', hash })

        return text
      })
  })
}

const listedFile = (files: CommitFiles, path: string) =>
  files.at(path).pipe(
    Effect.map(
      Option.match({
        onNone: (): DeployFile => ({ path, status: 'absent' }),
        onSome: ({ type, hash }): DeployFile => ({ path, status: 'read', kind: type, hash })
      })
    ),
    Effect.catch(reason => Effect.succeed<DeployFile>({ path, status: 'unread', reason }))
  )

/**
 * A Deploy Target's deploy files at a commit, from the forge: the deploy script, there and in the
 * directory the `deploy` command runs in, and what `commands.deploy.files` lists, from the directory of the `kitman.config.ts` that applies at `pathPrefix`, with that config and each file of the
 * repository it is made of. What cannot be known is `unread`, as is the config whose list cannot be.
 */
export const deployFilesAt = (
  forge: Forge,
  { revision, pathPrefix = '' }: { readonly revision: string; readonly pathPrefix?: string }
): Effect.Effect<readonly DeployFile[]> => {
  const files = commitFiles(forge, revision)
  const read = new Map<string, DeployFile>()

  return Effect.gen(function* () {
    const path = yield* Path.Path

    const config = yield* findRepositoryConfig(root, pathPrefix).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.map(file => ({ file })),
      Effect.catch(error => Effect.succeed({ file: error.file || repositoryConfigFile, unread: error.reason }))
    )

    const directory = path.join(
      '.',
      config.file === undefined || 'unread' in config ? pathPrefix : path.dirname(config.file)
    )

    const listed: { readonly files: readonly string[]; readonly directory?: string; readonly unread?: string } =
      'unread' in config
        ? { files: [], unread: config.unread }
        : config.file === undefined
          ? {
              files: [],
              unread: `the repository has no ${repositoryConfigFile}, so nothing says which files decide its deploy`
            }
          : yield* listedDeployFiles(root, config.file).pipe(
              Effect.catch(error => Effect.succeed({ files: [], unread: error.reason }))
            )

    const scripts = [
      deployScript,
      ...(listed.directory === undefined ? [] : [path.join(listed.directory, deployScript)])
    ]

    const paths = new Map(
      [...scripts, ...listed.files].map(file => [path.join(directory, file).replace(/\/$/u, ''), file])
    )

    const beside = yield* Effect.forEach(
      paths,
      ([file, written]) =>
        file === '..' || file.startsWith('../') || file === '.'
          ? Effect.succeed<DeployFile>({
              path: written,
              status: 'unread',
              reason:
                file === '.'
                  ? 'it is the whole repository, which has no hash of its own here'
                  : 'it leads outside the repository'
            })
          : listedFile(files, file),
      { concurrency: 4 }
    )

    const known = new Map([...beside.map(file => [file.path, file] as const), ...read])
    const unreadConfig = config.file ?? path.join(directory, repositoryConfigFile)

    if (listed.unread !== undefined)
      known.set(unreadConfig, { path: unreadConfig, status: 'unread', reason: listed.unread })

    return [...known.values()]
  }).pipe(
    Effect.provideServiceEffect(
      EvaluationTime,
      Effect.map(Ref.make(0), takenMs => ({ limitMs: evaluationLimitMs, takenMs }))
    ),
    Effect.provide(Layer.merge(fileSystemOf(forge, revision, files, read), Path.layer))
  )
}

/**
 * The repository's configured `commands.release` at a commit, read from the forge through the same config sandbox as
 * `deployFilesAt` (including relative `extends`). Returns `{ status: 'none' }` when no `kitman.config.ts` or no
 * `commands.release` exists, `{ status: 'configured', ... }` when declared, or `{ status: 'unread', reason }` when
 * it cannot be safely determined here.
 */
export const releaseCommandAt = (
  forge: Forge,
  { revision, pathPrefix = '' }: { readonly revision: string; readonly pathPrefix?: string }
): Effect.Effect<RepositoryReleaseCommand> => {
  const files = commitFiles(forge, revision)
  const read = new Map<string, DeployFile>()

  return Effect.gen(function* () {
    const config = yield* findRepositoryConfig(root, pathPrefix).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.map(file => ({ file })),
      Effect.catch(error => Effect.succeed({ file: error.file || repositoryConfigFile, unread: error.reason }))
    )

    if ('unread' in config) return { status: 'unread' as const, reason: config.unread }

    if (config.file === undefined) return { status: 'none' as const }

    const declared = yield* declaredReleaseCommand(root, config.file).pipe(
      Effect.map(value => ({ ok: true as const, value })),
      Effect.catch(error => Effect.succeed({ ok: false as const, reason: error.reason }))
    )

    if (!declared.ok) return { status: 'unread' as const, reason: declared.reason }

    if (declared.value === undefined) return { status: 'none' as const }

    return {
      status: 'configured' as const,
      command: declared.value.command,
      ...(declared.value.directory === undefined ? undefined : { directory: declared.value.directory }),
      configFile: config.file
    }
  }).pipe(
    Effect.provideServiceEffect(
      EvaluationTime,
      Effect.map(Ref.make(0), takenMs => ({ limitMs: evaluationLimitMs, takenMs }))
    ),
    Effect.provide(Layer.merge(fileSystemOf(forge, revision, files, read), Path.layer))
  )
}

/** Reads a repository's configured `commands.release` from its forge for delivery-grant disclosure. */
export class ReleaseCommandReader extends Context.Service<
  ReleaseCommandReader,
  {
    readonly forBinding: (binding: typeof repoBindings.$inferSelect) => Effect.Effect<RepositoryReleaseCommand>
  }
>()('ReleaseCommandReader') {}
