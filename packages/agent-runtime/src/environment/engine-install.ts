import { digestSha256 } from '@kitman/core/crypto'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import { runCommand } from '../command'
import { type EngineFiles, engineProgram } from './engine-files'
import { type EngineArchive, EngineRelease } from './engine-release'

export class EngineInstallError extends Data.TaggedError('EngineInstallError')<{ readonly message: string }> {}

/** The archive's bytes, kept in memory until its hash is the pinned one, so no other archive reaches the disk. */
const verifiedArchive = (version: string, archive: EngineArchive) =>
  Effect.gen(function* () {
    const fetch = yield* FetchHttpClient.Fetch

    const failed = (reason: string) =>
      new EngineInstallError({ message: `Downloading smolvm ${version} from ${archive.url} failed: ${reason}` })

    const bytes = yield* Effect.tryPromise({
      try: signal => fetch(archive.url, { signal }),
      catch: error => failed(String(error))
    }).pipe(
      Effect.filterOrFail(
        response => response.ok,
        response => failed(`the server answered ${response.status}`)
      ),
      Effect.flatMap(response =>
        Effect.tryPromise({ try: () => response.arrayBuffer(), catch: error => failed(String(error)) })
      ),
      Effect.map(buffer => new Uint8Array(buffer)),
      Effect.timeoutOrElse({
        duration: '10 minutes',
        orElse: () => Effect.fail(failed('it took more than 10 minutes'))
      })
    )

    const found = digestSha256(bytes, 'hex')

    if (found !== archive.sha256)
      return yield* new EngineInstallError({
        message: `The downloaded smolvm ${version} does not match its pinned sha256: expected ${archive.sha256}, found ${found}. The download was deleted and nothing was installed.`
      })

    return bytes
  })

/** Unpacks the pinned Engine beside its earlier versions, unless it is there. A version's directory appears whole. */
export const installEngineVersion = (files: EngineFiles) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const release = yield* EngineRelease
    const archive = release.archives[process.arch]

    if (archive === undefined)
      return yield* new EngineInstallError({
        message: `The Engine runs on x86_64 and arm64, and this machine is ${process.arch}`
      })

    const program = engineProgram(files, release.version)

    if (yield* fs.exists(program)) return

    const bytes = yield* verifiedArchive(release.version, archive)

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

    yield* fs.remove(installed, { recursive: true, force: true })
    yield* fs.rename(unpacked, installed)
  }).pipe(Effect.scoped)
