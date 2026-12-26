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

const header = (size: string) => {
  const block = new Uint8Array(512)
  const write = (offset: number, value: string) => block.set(new TextEncoder().encode(value), offset)

  write(0, 'package/extra.txt')
  write(124, size)
  write(156, '0')

  return block
}

const withEntry = (tarball: Uint8Array, size: string) =>
  Effect.gen(function* () {
    const compression = yield* Compression
    const tar = yield* compression.gzip.decompress(tarball)
    let end = tar.length

    while (end >= 512 && tar.subarray(end - 512, end).every(byte => byte === 0)) end -= 512

    return yield* compression.gzip.compress(
      new Uint8Array([...tar.subarray(0, end), ...header(size), ...new Uint8Array(512)])
    )
  }).pipe(Effect.provide(Compression.layer))

describe('npm Kit tarballs', () => {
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
