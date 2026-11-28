import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Stream from 'effect/Stream'
import { Elysia } from 'elysia'
import { HttpError } from '../http-error'

const RunnerPlatforms = [
  { os: 'linux', architecture: 'amd64' },
  { os: 'linux', architecture: 'arm64' },
  { os: 'darwin', architecture: 'amd64' },
  { os: 'darwin', architecture: 'arm64' }
].map(({ os, architecture }) => ({ os, architecture, platform: `${os}/${architecture}` }))

export type RunnerReleaseManifest = {
  readonly version: string
  readonly platforms: readonly {
    readonly os: string
    readonly architecture: string
    readonly sha256: string
    readonly url: string
  }[]
}

const binaryName = (platform: string) => `kitman-${platform.replace('/', '-')}`

/**
 * The install script reads this with `tr` and `sed`, so each platform keeps its keys in this order on one object.
 * `sums` is `sha256sum` output for the binaries.
 */
export const runnerReleaseManifest = (apiUrl: string, version: string, sums: string): RunnerReleaseManifest => {
  const digests = new Map(
    Array.from(sums.matchAll(/^([0-9a-f]{64}) [ *](\S+)$/gm), ([, digest, name]) => [name, digest])
  )

  return {
    version: version.trim(),
    platforms: RunnerPlatforms.map(({ os, architecture, platform }) => ({
      os,
      architecture,
      sha256: digests.get(binaryName(platform)) ?? '',
      url: new URL(`/v1/runner-release/${platform}`, apiUrl).toString()
    }))
  }
}

const unavailable = () =>
  new HttpError(404, 'runner_binaries_unavailable', 'This control plane serves no Runner binaries')

const runWithFiles = <A>(effect: Effect.Effect<A, HttpError, FileSystem.FileSystem | Path.Path>) =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)))

/** The Runner binaries this API image was built with, from the same commit. */
export const createRunnerReleaseRoutes = (apiUrl: string, directory: string | undefined) => {
  const file = (name: string) =>
    directory === undefined ? Effect.fail(unavailable()) : Effect.map(Path.Path, path => path.join(directory, name))

  const readFile = (name: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      return yield* fs.readFileString(yield* file(name)).pipe(Effect.mapError(unavailable))
    })

  return new Elysia()
    .get(
      '/runner-release',
      () =>
        runWithFiles(
          Effect.gen(function* () {
            return runnerReleaseManifest(apiUrl, yield* readFile('VERSION'), yield* readFile('SHA256SUMS'))
          })
        ),
      { detail: { hide: true } }
    )
    .get(
      '/runner-release/:os/:architecture',
      ({ params }) =>
        runWithFiles(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem
            const platform = `${params.os}/${params.architecture}`

            if (!RunnerPlatforms.some(each => each.platform === platform))
              return yield* new HttpError(
                404,
                'unsupported_platform',
                `Runner binaries exist for ${RunnerPlatforms.map(each => each.platform).join(', ')}, not ${platform}`
              )

            const binary = yield* file(binaryName(platform))
            const { size } = yield* fs.stat(binary).pipe(Effect.mapError(unavailable))

            return new Response(Stream.toReadableStream(fs.stream(binary)), {
              headers: { 'content-type': 'application/octet-stream', 'content-length': String(size) }
            })
          })
        ),
      { detail: { hide: true } }
    )
}
