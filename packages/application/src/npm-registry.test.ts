import * as BunServices from '@effect/platform-bun/BunServices'
import { digestWith } from '@kitman/core/crypto'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { fakeNpmRegistry } from './fake-npm-registry.test-support'

const kit = (version: string) => ({
  name: '@fixture/registry',
  version,
  config: `import { defineKit } from '@kitman-sh/sdk/loop'

export default defineKit({})
`
})

describe('npm registry', () => {
  it.live(
    'reads latest past an older version npm lists with only a shasum',
    () =>
      Effect.gen(function* () {
        const npm = yield* fakeNpmRegistry

        yield* npm.publish(kit('0.9.0'))
        yield* npm.setDist('@fixture/registry', '0.9.0', tarball => ({ shasum: digestWith('sha1', tarball, 'hex') }))
        yield* npm.publish(kit('1.0.0'))

        expect(yield* npm.registry.latest('@fixture/registry')).toBe('1.0.0')
        expect((yield* npm.registry.kit('@fixture/registry', 'latest')).version).toBe('1.0.0')
        expect((yield* npm.registry.kit('@fixture/registry', '0.9.0')).version).toBe('0.9.0')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )

  it.live(
    "follows npm's latest on stable, and the newer of next and latest on next",
    () =>
      Effect.gen(function* () {
        const npm = yield* fakeNpmRegistry

        yield* npm.publish(kit('1.0.0'))

        expect(yield* npm.registry.latest('@fixture/registry', 'next')).toBe('1.0.0')

        yield* npm.publish(kit('1.1.0-rc.1'))

        expect(yield* npm.registry.latest('@fixture/registry')).toBe('1.0.0')
        expect(yield* npm.registry.latest('@fixture/registry', 'stable')).toBe('1.0.0')
        expect(yield* npm.registry.latest('@fixture/registry', 'next')).toBe('1.1.0-rc.1')

        yield* npm.publish(kit('1.1.0'))

        expect(yield* npm.registry.latest('@fixture/registry', 'next')).toBe('1.1.0')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )

  it.live(
    "follows npm's next on next when a package has no latest, which stable refuses",
    () =>
      Effect.gen(function* () {
        const npm = yield* fakeNpmRegistry

        yield* npm.publish(kit('1.0.0-rc.1'))

        expect(yield* npm.registry.latest('@fixture/registry', 'next')).toBe('1.0.0-rc.1')
        expect((yield* Effect.flip(npm.registry.latest('@fixture/registry'))).kind).toBe('not_found')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )

  it.live(
    "checks a tarball with the algorithm npm's integrity names",
    () =>
      Effect.gen(function* () {
        const npm = yield* fakeNpmRegistry

        yield* npm.publish(kit('1.0.0'))
        yield* npm.setDist('@fixture/registry', '1.0.0', tarball => ({
          integrity: `sha1-${digestWith('sha1', tarball, 'base64')}`
        }))

        expect((yield* npm.registry.kit('@fixture/registry', '1.0.0')).version).toBe('1.0.0')

        yield* npm.setDist('@fixture/registry', '1.0.0', tarball => ({
          integrity: `sha512-${digestWith('sha512', new Uint8Array([1]), 'base64')} sha512-${digestWith('sha512', tarball, 'base64')}`
        }))

        expect((yield* npm.registry.kit('@fixture/registry', '1.0.0')).version).toBe('1.0.0')

        yield* npm.setDist('@fixture/registry', '1.0.0', () => ({
          integrity: `sha1-${digestWith('sha1', new Uint8Array([1]), 'base64')}`
        }))

        expect((yield* Effect.flip(npm.registry.kit('@fixture/registry', '1.0.0'))).kind).toBe('integrity')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )
})
