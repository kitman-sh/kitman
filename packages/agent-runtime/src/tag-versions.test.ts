import * as BunServices from '@effect/platform-bun/BunServices'
import type { VersionsSpec } from '@kitman/core'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type * as Layer from 'effect/Layer'
import type * as Scope from 'effect/Scope'
import { settleCheckout } from './checkout-git'
import { runCommand } from './command'
import { compareVersions, readTagVersions } from './tag-versions'

/** A repository whose `main` is tagged v1.2.0 then v1.3.0-rc.1, with v1.4.0 and v1.2.1 tagged on a branch off v1.2.0. */
const repository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-tag-versions-' })
  const git = (...args: string[]) => runCommand('git', ['-C', dir, ...args])

  const commit = (message: string) =>
    Effect.gen(function* () {
      yield* git('commit', '--allow-empty', '-m', message)

      return (yield* git('rev-parse', 'HEAD')).trim()
    })

  yield* git('init', '--quiet', '--initial-branch=main')
  yield* settleCheckout(dir)
  yield* git('config', 'user.name', 'Kitman')
  yield* git('config', 'user.email', 'kitman@example.test')
  const first = yield* commit('first')

  yield* git('tag', 'v1.2.0')
  yield* git('checkout', '--quiet', '-b', 'other')
  yield* commit('other')
  yield* git('tag', 'v1.4.0')
  yield* git('tag', 'v1.2.1')
  yield* git('checkout', '--quiet', 'main')
  yield* commit('second')
  yield* git('tag', '-a', '-m', 'candidate', 'v1.3.0-rc.1')
  yield* git('tag', 'web-v0.3.0')
  const head = yield* commit('third')

  return { dir, git, first, head }
})

const read = (spec: VersionsSpec = {}) =>
  Effect.gen(function* () {
    const { dir, git, first, head } = yield* repository

    return { versions: yield* readTagVersions(dir, { revision: 'main', ...spec }), git, dir, first, head }
  })

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof BunServices.layer>>) =>
  effect.pipe(Effect.scoped, Effect.provide(BunServices.layer))

describe('the versions a revision can take, from its tags', () => {
  it.effect(
    'takes as previous the latest full version that is an ancestor, not a later one on another branch or a prerelease',
    () =>
      run(
        Effect.gen(function* () {
          const { versions, first, head } = yield* read()

          expect(versions.revision).toBe(head)
          expect(versions.previous).toEqual({ tag: 'v1.2.0', version: '1.2.0', revision: first })
        })
      )
  )

  it.effect(
    'leaves out of next a bump tagged on another branch and names it in taken, keeping the v earlier tags use',
    () =>
      run(
        Effect.gen(function* () {
          const { versions } = yield* read()

          expect(versions.next).toEqual({ major: 'v2.0.0', minor: 'v1.3.0' })
          expect(versions.taken).toEqual({ patch: 'v1.2.1' })
        })
      )
  )

  it.effect('numbers a prerelease one past the highest such tag anywhere in the repository', () =>
    run(
      Effect.gen(function* () {
        const { versions } = yield* read({ prerelease: 'rc' })

        expect(versions.next).toEqual({ major: 'v2.0.0-rc.1', minor: 'v1.3.0-rc.2' })
        expect(versions.taken).toEqual({ patch: 'v1.2.1' })

        const { versions: beta } = yield* read({ prerelease: 'beta' })

        expect(beta.next.minor).toBe('v1.3.0-beta.1')
      })
    )
  )

  it.effect('reads and writes only the tags with a given prefix', () =>
    run(
      Effect.gen(function* () {
        const { versions } = yield* read({ prefix: 'web-v' })

        expect(versions.previous).toMatchObject({ tag: 'web-v0.3.0', version: '0.3.0' })
        expect(versions.next).toEqual({ major: 'web-v1.0.0', minor: 'web-v0.4.0', patch: 'web-v0.3.1' })
        expect(versions.taken).toBeUndefined()
      })
    )
  )

  it.effect('gives 1.0.0, 0.1.0 and 0.0.1 with no semver tag at all', () =>
    run(
      Effect.gen(function* () {
        const { versions } = yield* read({ prefix: 'api-' })

        expect(versions.previous).toBeUndefined()
        expect(versions.next).toEqual({ major: 'api-1.0.0', minor: 'api-0.1.0', patch: 'api-0.0.1' })
      })
    )
  )

  it.effect('counts each series from every tag in the repository', () =>
    run(
      Effect.gen(function* () {
        const { versions } = yield* read({ prefix: 'v', series: ['1.3.0-rc.', '1.9.0-rc.'] })

        expect(versions.series).toEqual([{ series: '1.3.0-rc.', highest: 1 }, { series: '1.9.0-rc.' }])
      })
    )
  )

  it.effect('takes a version tagged elsewhere without the v earlier tags use, when no prefix is given', () =>
    run(
      Effect.gen(function* () {
        const { git, dir } = yield* repository

        yield* git('tag', '1.3.0', 'other')

        const versions = yield* readTagVersions(dir, { revision: 'main' })

        expect(versions.next).toEqual({ major: 'v2.0.0' })
        expect(versions.taken).toEqual({ minor: '1.3.0', patch: 'v1.2.1' })
      })
    )
  )

  it.effect('numbers a prerelease past one tagged with v or none, without a prefix', () =>
    run(
      Effect.gen(function* () {
        const { git, dir } = yield* repository

        yield* git('tag', '1.3.0-rc.5', 'other')

        const versions = yield* readTagVersions(dir, { revision: 'main', prerelease: 'rc' })

        expect(versions.next.minor).toBe('v1.3.0-rc.6')
      })
    )
  )

  it.effect('reads previous as the latest ancestor tag of a CalVer format, zero-padded too, and gives no next', () =>
    run(
      Effect.gen(function* () {
        const { git, dir, first, head } = yield* repository

        yield* git('tag', '26.03.4', first)
        yield* git('tag', '26.11.0', 'main~1')
        yield* git('tag', '26.12.0', 'other')
        yield* git('tag', 'web-26.12.1', head)

        const versions = yield* readTagVersions(dir, { revision: 'main', calver: 'YY.0M.MICRO', series: ['26.11.'] })

        expect(versions.previous).toMatchObject({ tag: '26.11.0', version: '26.11.0' })
        expect(versions.next).toEqual({})
        expect(versions.taken).toBeUndefined()
        expect(versions.series).toEqual([{ series: '26.11.', highest: 0 }])

        const web = yield* readTagVersions(dir, { revision: 'main', calver: 'YY.0M.MICRO', prefix: 'web-' })

        expect(web.previous).toEqual({ tag: 'web-26.12.1', version: '26.12.1', revision: head })
      })
    )
  )

  it.effect('names the latest full version tagged at a descendant, which already releases the revision', () =>
    run(
      Effect.gen(function* () {
        const { git, dir, first, head } = yield* repository

        yield* git('tag', 'v1.5.0', head)

        const older = yield* readTagVersions(dir, { revision: 'main~1' })

        expect(older.containedIn).toEqual({ tag: 'v1.5.0', version: '1.5.0', revision: head })

        const at = yield* readTagVersions(dir, { revision: 'main' })

        expect(at.containedIn).toBeUndefined()
        expect(at.previous?.tag).toBe('v1.5.0')

        const root = yield* readTagVersions(dir, { revision: first })

        expect(root.containedIn?.tag).toBe('v1.5.0')
      })
    )
  )

  it.effect('names the latest tag of a CalVer format, zero-padded too, at a descendant under calver', () =>
    run(
      Effect.gen(function* () {
        const { git, dir, head } = yield* repository

        yield* git('tag', '26.03.4', 'main~1')
        yield* git('tag', '26.11.0', head)
        yield* git('tag', 'v1.5.0', head)

        const older = yield* readTagVersions(dir, { revision: 'main~1', calver: 'YY.0M.MICRO' })

        expect(older.containedIn).toEqual({ tag: '26.11.0', version: '26.11.0', revision: head })
        expect(older.previous?.tag).toBe('26.03.4')

        const at = yield* readTagVersions(dir, { revision: 'main', calver: 'YY.0M.MICRO' })

        expect(at.containedIn).toBeUndefined()
      })
    )
  )

  it.effect('continues the line of the branch the revision is on', () =>
    run(
      Effect.gen(function* () {
        const { dir } = yield* repository
        const versions = yield* readTagVersions(dir, { revision: 'other' })

        expect(versions.previous?.tag).toBe('v1.4.0')
        expect(versions.next).toEqual({ major: 'v2.0.0', minor: 'v1.5.0', patch: 'v1.4.1' })
        expect(versions.taken).toBeUndefined()
      })
    )
  )
})

describe('version order', () => {
  it('orders prereleases before their release, numerically, and ignores build metadata', () => {
    const sorted = ['1.0.0', '1.0.0-rc.10', '1.0.0+build.2', '1.0.0-rc.2', '1.0.0-beta', '0.9.9', '1.0.0-rc.1'].sort(
      compareVersions
    )

    expect(sorted).toEqual(['0.9.9', '1.0.0-beta', '1.0.0-rc.1', '1.0.0-rc.2', '1.0.0-rc.10', '1.0.0', '1.0.0+build.2'])
    expect(compareVersions('1.0.0+build.1', '1.0.0+build.2')).toBe(0)
  })
})
