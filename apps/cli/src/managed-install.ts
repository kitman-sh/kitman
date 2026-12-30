import { newerKitmanVersion } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import { CliError } from './errors'

const RunnerReleaseManifest = Schema.Struct({
  version: Schema.String.check(Schema.isPattern(/^(?!\.+$)[\w.+-]+$/u)),
  platforms: Schema.Array(
    Schema.Struct({ os: Schema.String, architecture: Schema.String, sha256: Schema.String, url: Schema.String })
  )
})

/** Where the managed install keeps its versions: the user's data directory, as the install script picks it. */
const versionsDirectory = (platform: NodeJS.Platform) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const home = yield* Config.String('HOME')
    const xdgData = Option.getOrUndefined(yield* Config.option(Config.String('XDG_DATA_HOME')))

    const data =
      platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support')
        : (xdgData ?? path.join(home, '.local', 'share'))

    return path.join(data, 'kitman', 'versions')
  })

/** The `kitman` on the PATH that Runner services start; it links to one installed version. */
export const managedKitmanPath = Effect.gen(function* () {
  const path = yield* Path.Path

  return path.join(yield* Config.String('HOME'), '.local', 'bin', 'kitman')
})

/** The version the managed `kitman` links to, or undefined when nothing is installed. */
export const installedKitmanVersion = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return yield* fs.readLink(yield* managedKitmanPath).pipe(
    Effect.map(target => path.basename(path.dirname(target))),
    Effect.orElseSucceed(() => undefined)
  )
})

/** The files of the managed install: its versions, and its link unless that names another `kitman`. */
export const managedKitman = (platform: NodeJS.Platform) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const link = yield* managedKitmanPath
    const versions = yield* versionsDirectory(platform)
    const target = yield* fs.readLink(link).pipe(Effect.orElseSucceed(() => ''))
    const isOurs = path.resolve(path.dirname(link), target).startsWith(`${versions}/`)

    return [path.dirname(versions), ...(isOurs ? [link] : [])]
  })

/** Whether this process is a compiled `kitman` from the managed install, not a checkout or another install. */
export const runningManagedInstall = (platform: NodeJS.Platform) =>
  Effect.gen(function* () {
    if (process.argv[1]?.startsWith('/$bunfs/') !== true) return false

    const fs = yield* FileSystem.FileSystem
    const versions = yield* versionsDirectory(platform)
    const executable = yield* fs.realPath(process.execPath).pipe(Effect.orElseSucceed(() => process.execPath))

    return executable.startsWith(`${versions}/`)
  })

const fetchFrom = (url: string) =>
  Effect.gen(function* () {
    const fetch = yield* FetchHttpClient.Fetch

    return yield* Effect.tryPromise({
      try: () => fetch(url),
      catch: error => new CliError({ message: `Fetching ${url} failed: ${String(error)}` })
    })
  })

/** The kitman release the control plane serves, or undefined when it serves no Runner binaries. */
export const servedKitmanRelease = (apiUrl: string) =>
  Effect.gen(function* () {
    const answer = yield* fetchFrom(new URL('/v1/runner-release', apiUrl).toString())

    if (answer.status === 404) return undefined

    if (!answer.ok)
      return yield* new CliError({ message: `${apiUrl} answered ${answer.status} for its kitman release` })

    return yield* Effect.tryPromise(() => answer.json()).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(RunnerReleaseManifest)),
      Effect.mapError(() => new CliError({ message: `${apiUrl} served a kitman release this kitman cannot read` }))
    )
  })

export type RunnerReleaseManifestValue = typeof RunnerReleaseManifest.Type

/**
 * Downloads the control plane's `kitman` for this machine into its versioned directory, checked against the
 * manifest's sha256, as the install script does. Undefined when the control plane serves no Runner binaries.
 */
export const downloadManagedKitman = (
  apiUrl: string,
  platform: NodeJS.Platform,
  preloadedManifest?: RunnerReleaseManifestValue
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const manifest = preloadedManifest ?? (yield* servedKitmanRelease(apiUrl))

    if (manifest === undefined) return undefined

    const os = platform === 'darwin' ? 'darwin' : 'linux'
    const architecture = process.arch === 'x64' ? 'amd64' : process.arch

    const release = manifest.platforms.find(
      entry => entry.os === os && entry.architecture === architecture && entry.sha256 !== ''
    )

    if (release === undefined)
      return yield* new CliError({ message: `${apiUrl} serves no kitman for ${os}/${architecture}` })

    const versions = yield* versionsDirectory(platform)
    const kitman = path.join(versions, manifest.version, 'kitman')
    const installed = !(yield* fs.exists(kitman))

    if (installed) {
      const binary = yield* fetchFrom(release.url).pipe(
        Effect.filterOrFail(
          downloaded => downloaded.ok,
          downloaded =>
            new CliError({ message: `Downloading kitman ${manifest.version} answered ${downloaded.status}` })
        ),
        Effect.flatMap(downloaded =>
          Effect.tryPromise({
            try: () => downloaded.arrayBuffer(),
            catch: error => new CliError({ message: `Downloading kitman ${manifest.version} failed: ${String(error)}` })
          })
        ),
        Effect.map(bytes => new Uint8Array(bytes))
      )

      if (digestSha256(binary, 'hex') !== release.sha256)
        return yield* new CliError({
          message: `The downloaded kitman ${manifest.version} for ${os}/${architecture} does not match its sha256; nothing was installed`
        })

      const download = path.join(versions, `.kitman-${manifest.version}.download`)
      yield* fs.makeDirectory(path.dirname(kitman), { recursive: true })
      yield* fs.writeFile(download, binary, { mode: 0o755 })
      yield* fs.rename(download, kitman)
    }

    return { version: manifest.version, kitman, installed }
  })

/**
 * Points `~/.local/bin/kitman` at `kitman` in one rename, so the link never goes missing. Then removes every installed
 * version but this one, the one it replaced, those of the binaries in `keep`, and later ones, which an update may have
 * downloaded and not started yet.
 */
export const linkManagedKitman = (kitman: string, keep: readonly string[] = []) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const link = yield* managedKitmanPath
    const nextLink = `${link}.next`

    const previous = yield* fs.readLink(link).pipe(
      Effect.map(target => path.resolve(path.dirname(link), target)),
      Effect.orElseSucceed(() => undefined)
    )

    yield* fs.makeDirectory(path.dirname(link), { recursive: true })
    yield* Effect.ignore(fs.remove(nextLink))
    yield* fs.symlink(kitman, nextLink)
    yield* fs.rename(nextLink, link)

    const versions = path.dirname(path.dirname(kitman))
    const linkedVersion = path.basename(path.dirname(kitman))

    if (previous === kitman || path.basename(versions) !== 'versions') return

    const kept = new Set(
      [kitman, ...keep, ...(previous === undefined ? [] : [previous])].map(kept => path.dirname(kept))
    )

    const installed = yield* fs.readDirectory(versions).pipe(Effect.orElseSucceed(() => []))

    for (const version of installed) {
      const directory = path.join(versions, version)
      const managed = yield* fs.exists(path.join(directory, 'kitman')).pipe(Effect.orElseSucceed(() => false))

      if (managed && !version.startsWith('.') && !kept.has(directory) && !newerKitmanVersion(version, linkedVersion))
        yield* Effect.ignore(fs.remove(directory, { recursive: true }))
    }
  })

/** Installs the control plane's `kitman` and links `~/.local/bin/kitman` to it; undefined when it serves none. */
export const installManagedKitman = (apiUrl: string, platform: NodeJS.Platform) =>
  Effect.gen(function* () {
    const downloaded = yield* downloadManagedKitman(apiUrl, platform)

    if (downloaded === undefined) return undefined
    yield* linkManagedKitman(downloaded.kitman)

    return { version: downloaded.version, installed: downloaded.installed }
  })
