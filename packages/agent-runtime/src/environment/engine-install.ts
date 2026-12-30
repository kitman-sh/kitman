import { digestSha256 } from '@kitman/core/crypto'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Predicate from 'effect/Predicate'
import { runCommand } from '../command'
import { type EngineFiles, engineProgram } from './engine-files'
import { EngineRelease } from './engine-release'
import { downloadNeededArchive, type PinnedArchive } from './pinned-archive'

export class EngineInstallError extends Data.TaggedError('EngineInstallError')<{ readonly message: string }> {}

const verifiedArchive = (version: string, archive: PinnedArchive) =>
  downloadNeededArchive(archive).pipe(
    Effect.mapError(
      error =>
        new EngineInstallError({
          message: Predicate.isTagged(error, 'ArchiveUnavailable')
            ? `Downloading smolvm ${version} from ${error.url} failed: ${error.reason}`
            : `The downloaded smolvm ${version} does not match its pinned sha256: expected ${error.expected}, found ${error.found}. The download was deleted and nothing was installed.`
        })
    )
  )

/** The pinned Engine for this machine's processor. */
const releaseHere = Effect.gen(function* () {
  const { version, archives } = yield* EngineRelease
  const archive = archives[process.arch]

  return archive === undefined
    ? yield* new EngineInstallError({
        message: `The Engine runs on x86_64 and arm64, and this machine is ${process.arch}`
      })
    : { version, archive }
})

/** What `file` holds, when that is `archive`. */
const keptArchive = (file: string, archive: PinnedArchive) =>
  Effect.gen(function* () {
    const bytes = yield* (yield* FileSystem.FileSystem).readFile(file)

    return digestSha256(bytes, 'hex') === archive.sha256 ? bytes : undefined
  }).pipe(Effect.orElseSucceed(() => undefined))

/**
 * The pinned Engine's archive: what the first of `kept` to hold it has, else a download. Its hash is checked either way.
 */
export const engineArchive = (kept: readonly string[]) =>
  Effect.gen(function* () {
    const { version, archive } = yield* releaseHere

    for (const file of kept) {
      const bytes = yield* keptArchive(file, archive)

      if (bytes !== undefined) return bytes
    }

    return yield* verifiedArchive(version, archive)
  })

/**
 * Unpacks the pinned Engine beside its earlier versions, unless it is there: from `kept` when that file holds its
 * archive, else from a download. A version's directory appears whole.
 */
export const installEngineVersion = (files: EngineFiles, kept?: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const release = yield* releaseHere

    const program = engineProgram(files, release.version)

    if (yield* fs.exists(program)) return

    const bytes = yield* engineArchive(kept === undefined ? [] : [kept])

    yield* fs.makeDirectory(files.versions, { recursive: true, mode: 0o700 })

    const staging = yield* fs.makeTempDirectoryScoped({ directory: files.versions, prefix: '.install-' })
    const download = `${staging}/smolvm.tar.gz`
    const unpacked = `${staging}/${release.version}`

    yield* fs.writeFile(download, bytes)
    yield* fs.makeDirectory(unpacked)
    yield* runCommand('tar', ['-xzf', download, '-C', unpacked, '--strip-components=1', '--no-same-owner'], {
      timeout: '5 minutes'
    })

    if (!(yield* fs.exists(`${unpacked}/smolvm`)))
      return yield* new EngineInstallError({ message: `The smolvm ${release.version} archive holds no smolvm program` })

    const installed = `${files.versions}/${release.version}`

    yield* fs.rename(unpacked, installed).pipe(
      Effect.catch(error =>
        Effect.gen(function* () {
          // Another install may have been first, and an Engine may already run from what it put there.
          if (yield* fs.exists(program)) return

          if (!(yield* fs.exists(installed))) return yield* error

          yield* fs.rename(installed, `${staging}/incomplete`)
          yield* fs.rename(unpacked, installed)
        })
      )
    )
  }).pipe(Effect.scoped)
