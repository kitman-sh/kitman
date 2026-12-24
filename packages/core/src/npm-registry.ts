import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import { Compression } from './compression'
import { digestSha256, digestSha512, digestWith } from './crypto'
import { KitDigest } from './kit'
import { newerKitmanVersion, type ReleaseChannel } from './release-channel'
import { scannedPart, scanTar } from './tar'

/** The `kitman` field `kitman kit build` writes into a Kit's `package.json`: its built files, by path in the package. */
export const KitManifest = Schema.Struct({
  bundle: Schema.String,
  digest: KitDigest,
  protocolVersion: Schema.Int,
  declarations: Schema.String,
  setup: Schema.Record(KitDigest, Schema.String)
})

export type KitManifest = typeof KitManifest.Type

/** A Kit as one npm version publishes it, its tarball checked against npm's integrity. */
export type PublishedKit = {
  readonly name: string
  readonly version: string
  readonly integrity: string
  readonly bundle: Uint8Array
  readonly digest: string
  readonly protocolVersion: number
  readonly declarations: unknown
  readonly setupArchives: readonly { readonly digest: string; readonly archive: Uint8Array }[]
}

/** `unreachable` may succeed when tried again; the others name a version that never will. */
export class NpmRegistryError extends Data.TaggedError('NpmRegistryError')<{
  readonly kind: 'unreachable' | 'not_found' | 'integrity' | 'not_a_kit'
  readonly message: string
}> {}

type NpmRegistryService = {
  /** The version npm's `latest` dist-tag names; on `next`, the newer of its `next` and `latest`. */
  readonly latest: (name: string, channel?: ReleaseChannel) => Effect.Effect<string, NpmRegistryError>
  /** The built Kit `version` (a version or dist-tag) of `name` carries. */
  readonly kit: (name: string, version: string) => Effect.Effect<PublishedKit, NpmRegistryError>
}

const Dist = Schema.Struct({
  tarball: Schema.String,
  integrity: Schema.optionalKey(Schema.String),
  shasum: Schema.optionalKey(Schema.String)
})

/** An npm package's metadata; old versions may carry only a `shasum`. */
export const Packument = Schema.Struct({
  'dist-tags': Schema.Record(Schema.String, Schema.String),
  versions: Schema.Record(Schema.String, Schema.Struct({ dist: Dist }))
})

const integrityAlgorithms = ['sha512', 'sha384', 'sha256', 'sha1'] as const

/** Whether `tarball` matches its `dist`: the strongest algorithm its integrity names, else its sha1 `shasum`. */
export const tarballMatches = (tarball: Uint8Array, dist: typeof Dist.Type) => {
  if (dist.integrity === undefined) return dist.shasum === digestWith('sha1', tarball, 'hex')

  const hashes = dist.integrity.split(/\s+/u).map(hash => /^([^-]+)-([^?]+)/u.exec(hash))
  const algorithm = integrityAlgorithms.find(candidate => hashes.some(hash => hash?.[1] === candidate))

  return (
    algorithm !== undefined &&
    hashes.some(hash => hash?.[1] === algorithm && hash[2] === digestWith(algorithm, tarball, 'base64'))
  )
}

const PackageJson = Schema.Struct({ kitman: Schema.optionalKey(Schema.Unknown) })

const decodePackageJson = Schema.decodeUnknownOption(Schema.fromJsonString(PackageJson))

const decodeManifest = Schema.decodeUnknownOption(KitManifest)

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

/** npm tarballs are gzip by format. */
const gunzip = (bytes: Uint8Array) =>
  Effect.gen(function* () {
    return yield* (yield* Compression).gzip.decompress(bytes)
  }).pipe(Effect.provide(Compression.layer))

const registryUrl = Config.String('NPM_CONFIG_REGISTRY').pipe(Config.withDefault('https://registry.npmjs.org'))

const newerOf = (latest: string | undefined, next: string | undefined) =>
  latest === undefined || (next !== undefined && newerKitmanVersion(next, latest)) ? next : latest

/** The registry at `url`, or at `NPM_CONFIG_REGISTRY` read on each call. */
export const npmRegistryAt = (url: string | Config.Config<string> = registryUrl): NpmRegistryService => {
  const base = (Predicate.isString(url) ? Effect.succeed(url) : Effect.orDie(url)).pipe(
    Effect.map(value => value.replace(/\/+$/u, ''))
  )

  const unreachable = (name: string, version: string) => (error: { readonly message: string }) =>
    new NpmRegistryError({
      kind: 'unreachable',
      message: `npm did not answer for ${name}@${version}: ${error.message}; try again`
    })

  const packument = (name: string, version: string) =>
    Effect.gen(function* () {
      const response = yield* HttpClient.get(`${yield* base}/${name.replace('/', '%2F')}`).pipe(
        Effect.mapError(unreachable(name, version)),
        Effect.provide(FetchHttpClient.layer)
      )

      if (response.status === 404)
        return yield* new NpmRegistryError({ kind: 'not_found', message: `npm has no package ${name}` })

      return yield* HttpClientResponse.filterStatusOk(response).pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Packument)),
        Effect.mapError(unreachable(name, version))
      )
    })

  return {
    latest: (name, channel = 'stable') =>
      Effect.flatMap(packument(name, 'latest'), found => {
        const { latest, next } = found['dist-tags']
        const followed = channel === 'next' ? newerOf(latest, next) : latest

        if (followed === undefined)
          return Effect.fail(
            new NpmRegistryError({
              kind: 'not_found',
              message: `npm has no ${channel === 'next' ? 'latest or next' : 'latest'} ${name}`
            })
          )

        return Effect.succeed(followed)
      }),
    kit: (name, wanted) =>
      Effect.gen(function* () {
        const found = yield* packument(name, wanted)
        const version = found['dist-tags'][wanted] ?? wanted
        const dist = found.versions[version]?.dist

        if (dist === undefined)
          return yield* new NpmRegistryError({ kind: 'not_found', message: `npm has no ${name}@${wanted}` })

        const tarball = yield* HttpClient.get(dist.tarball).pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(response => response.arrayBuffer),
          Effect.map(buffer => new Uint8Array(buffer)),
          Effect.mapError(unreachable(name, version)),
          Effect.provide(FetchHttpClient.layer)
        )

        if (!tarballMatches(tarball, dist))
          return yield* new NpmRegistryError({
            kind: 'integrity',
            message: `${name}@${version}'s tarball does not match npm's integrity: expected ${dist.integrity ?? `sha1 ${dist.shasum}`}, got sha512-${digestSha512(tarball, 'base64')}; its publisher must publish a new version`
          })

        const notAKit = new NpmRegistryError({
          kind: 'not_a_kit',
          message: `${name}@${version} is not a Kitman Kit: add \`kitman kit build\` to its prepack and publish again`
        })

        const tar = yield* gunzip(tarball).pipe(Effect.mapError(() => notAKit))

        const entries = scanTar(tar)

        // Bun.Archive reads a link or directory entry whose size runs past the end.
        if (entries === undefined) return yield* notAKit

        const files = yield* Effect.tryPromise({
          try: async () => {
            const files = new Map<string, Uint8Array>()

            for (const [path, entry] of await new Bun.Archive(scannedPart(tar, entries)).files())
              files.set(path.replace(/^[^/]*\//u, ''), await entry.bytes())

            return files
          },
          catch: () => notAKit
        })

        const file = (path: string) => Option.fromUndefinedOr(files.get(path.replace(/^\.\//u, '')))

        const manifest = Option.flatMap(file('package.json'), bytes =>
          Option.flatMap(decodePackageJson(new TextDecoder().decode(bytes)), json => decodeManifest(json.kitman))
        )

        if (Option.isNone(manifest)) return yield* notAKit

        const bundle = file(manifest.value.bundle)
        const declarations = file(manifest.value.declarations)

        const setupArchives = Object.entries(manifest.value.setup).flatMap(([digest, path]) =>
          Option.match(file(path), {
            onNone: () => [],
            onSome: archive => (digestSha256(archive, 'hex') === digest ? [{ digest, archive }] : [])
          })
        )

        if (
          Option.isNone(bundle) ||
          Option.isNone(declarations) ||
          digestSha256(bundle.value, 'hex') !== manifest.value.digest ||
          setupArchives.length !== Object.keys(manifest.value.setup).length
        )
          return yield* notAKit

        const parsed = decodeJson(new TextDecoder().decode(declarations.value))

        if (Option.isNone(parsed)) return yield* notAKit

        return {
          name,
          version,
          integrity: dist.integrity ?? `sha1-${digestWith('sha1', tarball, 'base64')}`,
          bundle: bundle.value,
          digest: manifest.value.digest,
          protocolVersion: manifest.value.protocolVersion,
          declarations: parsed.value,
          setupArchives
        }
      })
  }
}

/** npm, as Kitman reads Kits and latest versions from it; tests point it at a local fake. */
export const NpmRegistry = Context.Reference<NpmRegistryService>('kitman/core/NpmRegistry', {
  defaultValue: () => npmRegistryAt()
})
