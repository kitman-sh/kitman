import { Compression } from '@kitman/core/compression'
import { scannedPart, scanTar } from '@kitman/core/tar'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

export class PublishFailed extends Schema.TaggedError<PublishFailed>()('PublishFailed', { reason: Schema.String }) {
  override get message() {
    return `Publishing the npm packages failed: ${this.reason}`
  }
}

const Manifest = Schema.Struct({ name: Schema.String, version: Schema.String })

type Manifest = typeof Manifest.Type

/** Runs a command and returns its stdout, failing with what it wrote unless it exits 0. */
const run = (command: string, args: readonly string[]) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make(command, [...args], { stdin: 'ignore' }))

    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        Stream.mkString(Stream.decodeText(handle.stdout)),
        Stream.mkString(Stream.decodeText(handle.stderr)),
        handle.exitCode
      ],
      { concurrency: 3 }
    )

    if (exitCode !== 0)
      return yield* new PublishFailed({
        reason: `${command} ${args.join(' ')} exited ${exitCode}: ${(stderr || stdout).trim().slice(-2_000)}`
      })

    return stdout
  }).pipe(
    Effect.scoped,
    Effect.catchTag('PlatformError', error => Effect.fail(new PublishFailed({ reason: error.message })))
  )

const manifestOf = (tarball: string) => {
  const failed = (reason: string) => new PublishFailed({ reason: `${tarball}: ${reason}` })

  const reading = <A>(read: () => Promise<A>) =>
    Effect.tryPromise({ try: read, catch: error => failed(error instanceof Error ? error.message : String(error)) })

  return Effect.gen(function* () {
    const compression = yield* Compression
    const bytes = yield* reading(() => Bun.file(tarball).bytes())
    const tar = yield* compression.gzip.decompress(bytes).pipe(Effect.mapError(error => failed(error.message)))
    const entries = scanTar(tar, { verifyChecksums: true })

    if (entries === undefined) return yield* failed('a tar header is invalid')

    const manifest = yield* reading(async () =>
      (await new Bun.Archive(scannedPart(tar, entries)).files()).get('package/package.json')?.text()
    )

    if (manifest === undefined) return yield* failed('missing package/package.json')

    return yield* Schema.decodeEffect(Schema.fromJsonString(Manifest))(manifest).pipe(
      Effect.mapError(error => failed(error.message))
    )
  }).pipe(Effect.provide(Compression.layer))
}

/** Whether `registry` has `name@version`; fails on any answer but found or not found. */
const isPublished = (registry: string, name: string, version: string) =>
  Effect.tryPromise({
    try: () => fetch(new URL(`${name}/${version}`, registry.endsWith('/') ? registry : `${registry}/`)),
    catch: error => new PublishFailed({ reason: `asking ${registry} for ${name}@${version}: ${String(error)}` })
  }).pipe(
    Effect.flatMap(response =>
      response.status === 200
        ? Effect.succeed(true)
        : response.status === 404
          ? Effect.succeed(false)
          : Effect.fail(new PublishFailed({ reason: `${registry} answered ${response.status} for ${name}@${version}` }))
    )
  )

/** npm shows a version only minutes after it accepted it, and until then refuses the same version as "staged". */
const isStaged = (error: PublishFailed) => error.reason.includes('Cannot publish over previously staged version')

/**
 * Publishes each tarball whose version `registry` does not have yet, so a rerun of a release skips what it published
 * before, also while npm does not show it yet. Any other failure fails it.
 */
export const publishTarballs = <R>(input: {
  readonly tarballs: readonly string[]
  readonly registry: string
  readonly publish: (tarball: string, manifest: Manifest) => Effect.Effect<void, PublishFailed, R>
}) =>
  Effect.forEach(
    input.tarballs,
    tarball =>
      Effect.gen(function* () {
        const manifest = yield* manifestOf(tarball)
        const { name, version } = manifest

        if (yield* isPublished(input.registry, name, version))
          return yield* Console.log(`${name}@${version} is already on ${input.registry}; skipping it`)

        yield* input
          .publish(tarball, manifest)
          .pipe(
            Effect.catchIf(isStaged, () =>
              Console.log(`${input.registry} already accepted ${name}@${version} and will show it soon; skipping it`)
            )
          )
      }),
    { discard: true }
  )

const isPrerelease = (version: string) => /^\d+\.\d+\.\d+-/.test(version)

/**
 * `bun publish --access public`, with its output passed through. A prerelease goes under the `next` dist-tag so
 * `latest` stays on the last full release.
 */
export const bunPublish = (tarball: string, { version }: Manifest) =>
  run('bun', ['publish', ...(isPrerelease(version) ? ['--tag', 'next'] : []), '--access', 'public', tarball]).pipe(
    Effect.flatMap(Console.log)
  )
