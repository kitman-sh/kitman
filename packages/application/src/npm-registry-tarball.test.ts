import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { Compression } from '@kitman/core/compression'
import * as Effect from 'effect/Effect'
import { fakeNpmRegistry } from './fake-npm-registry.test-support'

const kit = {
  version: '1.0.0',
  config: `import { defineKit } from '@kitman-sh/sdk/loop'

export default defineKit({
  setup: { skills: [{ name: 'research', policy: 'recommended', source: { kind: 'local_path', path: 'skills/research' } }] }
})
`,
  files: { 'skills/research/SKILL.md': 'research' }
}

const header = (size: string, type: string) => {
  const block = new Uint8Array(512)
  const write = (offset: number, value: string) => block.set(new TextEncoder().encode(value), offset)

  write(0, 'package/extra.txt')
  write(124, size)
  write(156, type)

  return block
}

const gunzip = (tarball: Uint8Array) =>
  Effect.flatMap(Compression, compression => compression.gzip.decompress(tarball)).pipe(
    Effect.provide(Compression.layer)
  )

const paxSizeZero = () => {
  const body = new Uint8Array(512)
  body.set(new TextEncoder().encode('10 size=0\n'))

  return new Uint8Array([...header('12', 'x'), ...body])
}

const withEntry = (tarball: Uint8Array, size: string, type = '0', metadata = new Uint8Array()) =>
  Effect.gen(function* () {
    const compression = yield* Compression
    const tar = yield* compression.gzip.decompress(tarball)
    let end = tar.length

    while (end >= 512 && tar.subarray(end - 512, end).every(byte => byte === 0)) end -= 512

    return yield* compression.gzip.compress(
      new Uint8Array([...tar.subarray(0, end), ...metadata, ...header(size, type), ...new Uint8Array(512)])
    )
  }).pipe(Effect.provide(Compression.layer))

describe('npm Kit tarballs', () => {
  it.live(
    'reads the bundle and setup by package-relative paths and refuses the same tar without gzip',
    () =>
      Effect.gen(function* () {
        const npm = yield* fakeNpmRegistry
        yield* npm.publish({ ...kit, name: '@fixture/valid' })
        const built = yield* npm.registry.kit('@fixture/valid', kit.version)
        expect(built.bundle.length).toBeGreaterThan(0)
        expect(built.setupArchives).toHaveLength(1)

        const bytes = yield* npm.tarball('@fixture/valid', kit.version)
        yield* npm.publishTarball('@fixture/raw', kit.version, yield* gunzip(bytes))
        expect(yield* Effect.flip(npm.registry.kit('@fixture/raw', kit.version))).toMatchObject({
          kind: 'not_a_kit'
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    120_000
  )

  it.live(
    'refuses a Kit whose tarball has a link entry of a size past the end, which Bun.Archive alone reads',
    () =>
      Effect.gen(function* () {
        const npm = yield* fakeNpmRegistry

        yield* npm.publish({ ...kit, name: '@fixture/valid' })
        const valid = yield* npm.tarball('@fixture/valid', kit.version)
        yield* npm.publishTarball('@fixture/bad-link', kit.version, yield* withEntry(valid, '77777777', '2'))

        expect(yield* Effect.flip(npm.registry.kit('@fixture/bad-link', kit.version))).toMatchObject({
          kind: 'not_a_kit'
        })

        for (const [name, size] of [
          ['@fixture/pax-past-end', '77777777'],
          ['@fixture/pax-negative', '-1000']
        ] as const) {
          yield* npm.publishTarball(name, kit.version, yield* withEntry(valid, size, '2', paxSizeZero()))
          expect(yield* Effect.flip(npm.registry.kit(name, kit.version))).toMatchObject({ kind: 'not_a_kit' })
        }
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    120_000
  )

  it.live.each([
    ['a negative size', '-1000'],
    ['a size past the end of the archive', '77777777']
  ] as const)(
    'refuses an otherwise valid Kit whose tarball has an entry of %s as no Kit',
    ([, size]) =>
      Effect.gen(function* () {
        const npm = yield* fakeNpmRegistry

        yield* npm.publish({ ...kit, name: '@fixture/valid' })
        const valid = yield* npm.tarball('@fixture/valid', '1.0.0')

        yield* npm.publishTarball('@fixture/sound', '1.0.0', yield* withEntry(valid, '1'))
        yield* npm.publishTarball('@fixture/bad-tar', '1.0.0', yield* withEntry(valid, size))

        expect((yield* npm.registry.kit('@fixture/sound', '1.0.0')).version).toBe('1.0.0')
        expect(yield* Effect.flip(npm.registry.kit('@fixture/bad-tar', '1.0.0'))).toMatchObject({ kind: 'not_a_kit' })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    120_000
  )
})
