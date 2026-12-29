import { runCommand } from '@kitman/agent-runtime/command'
import { type EngineValue, GiB } from '@kitman/agent-runtime/environment/engine'
import type { EngineFiles } from '@kitman/agent-runtime/environment/engine-files'
import { defaultEnvironmentImage, environmentImageArchive } from '@kitman/agent-runtime/environment/environment-image'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import * as SecureRandom from 'effect/crypto/SecureRandom'

/** Asks a registry or release page again that may refuse a busy network for a while: after 5, 10 and 20 seconds. */
const whileRefused = { schedule: Schedule.exponential('5 seconds'), times: 3 }

/** Gives this machine's Docker `image`. */
export const pullImage = (image: string) =>
  runCommand('docker', ['pull', '--quiet', image]).pipe(Effect.retry(whileRefused))

/** Builds the archive of Kitman's own Environment image in `shared`, unless another process has. */
const builtIn = Effect.fnUntraced(function* (shared: string) {
  const archive = `${shared}/environment.tar`

  // The test files that need it run at once, in processes of their own.
  yield* runCommand(
    'flock',
    [
      `${archive}.lock`,
      'sh',
      '-c',
      '[ -e "$2" ] || exec "$1" archive "$2"',
      'sh',
      `${import.meta.dirname}/../../../scripts/platform-images.sh`,
      archive
    ],
    { timeout: '10 minutes' }
    // The build pulls and downloads, and Docker keeps the parts that are done.
  ).pipe(Effect.retry(whileRefused))

  return archive
})

/**
 * Gives the cache `to` what smolvm made of images in the cache `from`: the archives, and a disk of each. smolvm takes a
 * disk for that of an archive only while the archive's times stay as they were, and otherwise unpacks the image again in
 * every VM. So the archive, whose times a link would change, is a copy. The names of locks and lists stay out, since
 * each Engine has its own.
 */
const shareImages = (from: string, to: string) =>
  runCommand('sh', [
    '-ec',
    [
      'mkdir -p "$2/smolvm/image-seeds" "$2/smolvm-image-archives"',
      'cp --archive --link --update=none "$1"/smolvm/image-seeds/[0-9a-f]*[0-9a-f] "$2/smolvm/image-seeds"',
      'cp --archive --reflink=auto --update=none "$1"/smolvm-image-archives/[0-9a-f]*[0-9a-f] "$2/smolvm-image-archives"'
    ].join('\n'),
    'sh',
    from,
    to
  ])

/**
 * Gives the Engine with `files` Kitman's own Environment image from `shared`, where the Engines of all test files find
 * it. smolvm makes a disk of 2 GB of an image before it starts the first VM of it, which takes half a minute. The first
 * Engine leaves its disk in `shared`, and the next ones start from that, as an Engine does from its own.
 */
export const sharedKitmanImage = Effect.fnUntraced(function* (shared: string, files: EngineFiles, engine: EngineValue) {
  const fs = yield* FileSystem.FileSystem
  const archive = environmentImageArchive(files)
  const image = defaultEnvironmentImage(files)

  if (yield* fs.exists(archive)) return yield* image
  yield* fs.link(yield* builtIn(shared), archive)

  const cache = `${files.state}/.cache`
  const sharedCache = `${shared}/cache`

  if (yield* fs.exists(sharedCache)) {
    yield* shareImages(sharedCache, cache)

    return yield* image
  }

  const { id } = yield* engine.create({
    runnerId: 'shared-images',
    work: { kind: 'other' },
    image: yield* image,
    cpus: 1,
    memory: GiB.make(1)
  })

  yield* engine.remove(id)

  // Whole or not at all, and the first of two files that made it at once wins.
  const made = `${sharedCache}-${SecureRandom.uuidV4Unsafe()}`
  yield* shareImages(cache, made)
  yield* Effect.ignore(fs.rename(made, sharedCache))

  return yield* image
})
