import * as BunServices from '@effect/platform-bun/BunServices'
import { wallClockMillis } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { Elysia } from 'elysia'
import { HttpError } from '../http-error'
import type { ClientOf } from '../infra/client-address'
import { fixedWindowLimit } from '../infra/fixed-window-limit'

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

const parseChecksums = (sums: string) =>
  new Map(Array.from(sums.matchAll(/^([0-9a-f]{64}) [ *](\S+)$/gm), ([, digest, name]) => [name, digest]))

/**
 * The install script reads this with `tr` and `sed`, so each platform keeps its keys in this order on one object.
 * `sums` is `sha256sum` output for the binaries.
 */
export const runnerReleaseManifest = (apiUrl: string, version: string, sums: string): RunnerReleaseManifest => {
  const digests = parseChecksums(sums)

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

const ReleaseCacheControl = 'public, max-age=300'

const DefaultReleaseWindowMs = 60_000

const DefaultBinaryDownloadsPerWindow = 30

const DefaultManifestReadsPerWindow = 120

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (header === null) return false

  return header
    .split(',')
    .map(part => part.trim())
    .some(candidate => candidate === '*' || candidate === etag || candidate === `W/${etag}`)
}

type RunnerReleaseRouteOptions = {
  readonly windowMs?: number
  readonly binaryLimit?: number
  readonly manifestLimit?: number
}

/** The Runner binaries this API image was built with, from the same commit. */
export const createRunnerReleaseRoutes = (
  apiUrl: string,
  directory: string | undefined,
  clientOf: ClientOf,
  options: RunnerReleaseRouteOptions = {}
) => {
  const windowMs = options.windowMs ?? DefaultReleaseWindowMs
  const binaryLimit = options.binaryLimit ?? DefaultBinaryDownloadsPerWindow
  const manifestLimit = options.manifestLimit ?? DefaultManifestReadsPerWindow
  const binaryLimiter = fixedWindowLimit(windowMs)
  const manifestLimiter = fixedWindowLimit(windowMs)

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
      ({ request, server, set }) => {
        if (!manifestLimiter(clientOf(request, server), wallClockMillis(), manifestLimit))
          return Promise.reject(
            new HttpError(429, 'rate_limited', 'Too many Runner release manifest requests; wait a minute')
          )

        set.headers['cache-control'] = ReleaseCacheControl

        return runWithFiles(
          Effect.gen(function* () {
            return runnerReleaseManifest(apiUrl, yield* readFile('VERSION'), yield* readFile('SHA256SUMS'))
          })
        )
      },
      { detail: { hide: true } }
    )
    .get(
      '/runner-release/:os/:architecture',
      ({ params, request, server }) => {
        if (!binaryLimiter(clientOf(request, server), wallClockMillis(), binaryLimit))
          return Promise.reject(
            new HttpError(429, 'rate_limited', 'Too many Runner binary download requests; wait a minute')
          )

        return runWithFiles(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem
            const platform = `${params.os}/${params.architecture}`

            if (!RunnerPlatforms.some(each => each.platform === platform))
              return yield* new HttpError(
                404,
                'unsupported_platform',
                `Runner binaries exist for ${RunnerPlatforms.map(each => each.platform).join(', ')}, not ${platform}`
              )

            const name = binaryName(platform)
            const binary = yield* file(name)
            const { size } = yield* fs.stat(binary).pipe(Effect.mapError(unavailable))

            const sha256 = yield* readFile('SHA256SUMS').pipe(
              Effect.map(sums => parseChecksums(sums).get(name)),
              Effect.orElseSucceed(() => undefined)
            )

            const etag = sha256 ? `"${sha256}"` : undefined

            if (etag !== undefined && matchesIfNoneMatch(request.headers.get('if-none-match'), etag)) {
              return new Response(null, {
                status: 304,
                headers: { etag, 'cache-control': ReleaseCacheControl }
              })
            }

            return new Response(Bun.file(binary), {
              headers: {
                'content-type': 'application/octet-stream',
                'content-length': String(size),
                'cache-control': ReleaseCacheControl,
                ...(etag === undefined ? undefined : { etag })
              }
            })
          })
        )
      },
      { detail: { hide: true } }
    )
}
