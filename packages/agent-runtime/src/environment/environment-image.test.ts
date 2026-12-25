import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- lays out a directory outside any Effect
import { mkdirSync, writeFileSync } from 'node:fs'
import { temporaryDirectories } from '../temporary-directory.test-support'
import { engineFilesIn } from './engine-files'
import { defaultEnvironmentImage, EnvironmentImageRelease } from './environment-image'

const temporaryDirectory = temporaryDirectories()

const digest = 'a'.repeat(64)

/** The image a Runner of the release that names `released` uses, with or without an archive built on its machine. */
const imageOf = (released: string | undefined, options: { readonly archive?: boolean } = {}) => {
  const files = engineFilesIn(temporaryDirectory('kimg-'))

  if (options.archive === true) {
    mkdirSync(files.images)
    writeFileSync(`${files.images}/environment.tar`, '')
  }

  return {
    files,
    image: defaultEnvironmentImage(files).pipe(
      Effect.provideService(EnvironmentImageRelease, released),
      Effect.provide(BunServices.layer)
    )
  }
}

describe('the default Environment image', () => {
  it.effect("is the one the Runner's release pins, whatever was built on the machine", () =>
    Effect.gen(function* () {
      const released = `ghcr.io/kitman-sh/environment@sha256:${digest}`

      expect(yield* imageOf(released, { archive: true }).image).toBe(released)
    })
  )

  it.effect.each([
    'ghcr.io/kitman-sh/environment',
    'ghcr.io/kitman-sh/environment:1.2.3',
    'ghcr.io/kitman-sh/environment@sha256:abc',
    `ghcr.io/kitman-sh/environment:${digest}`,
    `@sha256:${digest}`,
    '/images/environment.tar',
    ''
  ])('is refused when the release names it without a digest: %s', released =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(imageOf(released, { archive: true }).image)

      expect(refused._tag).toBe('EnvironmentImageUnpinned')
      expect(refused.message).toContain('digest')
    })
  )

  it.effect('is the archive built on this machine for a Runner of no release', () =>
    Effect.gen(function* () {
      const { files, image } = imageOf(undefined, { archive: true })

      expect(yield* image).toBe(`${files.images}/environment.tar`)
    })
  )

  it.effect('names the command that builds it when a Runner of no release has none', () =>
    Effect.gen(function* () {
      const { files, image } = imageOf(undefined)
      const missing = yield* Effect.flip(image)

      expect(missing._tag).toBe('EnvironmentImageMissing')
      expect(missing.message).toContain(`scripts/platform-images.sh archive ${files.images}/environment.tar`)
    })
  )
})
