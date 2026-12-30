import * as BunServices from '@effect/platform-bun/BunServices'
import { GitSourceLocation } from '@kitman-sh/sdk/build'
import type { RepositoryConfig } from '@kitman-sh/sdk/repository'
import { describe, expect, it } from '@effect/vitest'
import type { BuildPlatform, VerificationWorkUnit } from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { verifying } from './check-engine.test-support'
import { checkedOrigin, checkedWork } from './checked-origin.test-support'

const config = (profile: RepositoryConfig) => ({
  'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository(${encodeUnknownJsonStringSync(profile)})
`
})

const building = (...platforms: readonly [BuildPlatform, ...BuildPlatform[]]) =>
  config({ commands: { build: { command: 'sh build.sh', platforms } } })

/** An origin whose `main` builds for amd64 and whose `feature`, at tag `v2`, holds `tagged`. */
const released = (tagged: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const origin = yield* checkedOrigin({ main: building('linux/amd64'), feature: tagged })
    yield* origin.git('tag', '--annotate', 'v2', '-m', 'v2', origin.feature)

    return origin
  })

const reading = (origin: { readonly url: string; readonly main: string }, tag: string) =>
  verifying({}, {
    ...checkedWork({ url: origin.url, feature: 'origin/main' }, []),
    resourceClass: 'io',
    releaseBuild: { tag }
  } satisfies VerificationWorkUnit)

describe("reading a release tag's build", () => {
  it.live('gives the commit an annotated tag names and the platforms of the config there, not of the branch', () =>
    Effect.gen(function* () {
      const origin = yield* released(building('linux/amd64', 'linux/arm64'))

      expect(yield* reading(origin, 'v2')).toMatchObject({
        status: 'completed',
        evidence: {
          head: { revision: origin.main, checks: [] },
          tagBuild: { platforms: ['linux/amd64', 'linux/arm64'], tagCommit: origin.feature }
        }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('follows a tag that was moved', () =>
    Effect.gen(function* () {
      const origin = yield* released(building('linux/arm64'))
      yield* origin.git('tag', '--force', 'v2', origin.main)

      expect((yield* reading(origin, 'v2')).evidence?.tagBuild).toEqual({
        platforms: ['linux/amd64'],
        tagCommit: origin.main
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each([
    ['a `build` without `platforms`', config({ commands: { build: 'sh build.sh' } })],
    ['no `build`', config({ commands: { other: 'true' } })]
  ] as const)('gives no platforms for %s', ([, tagged]) =>
    Effect.gen(function* () {
      const origin = yield* released(tagged)

      expect((yield* reading(origin, 'v2')).evidence?.tagBuild).toEqual({ platforms: [], tagCommit: origin.feature })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('gives no platforms for a tag with no config', () =>
    Effect.gen(function* () {
      const origin = yield* checkedOrigin({ main: {}, feature: {} })
      yield* origin.git('tag', 'v0', origin.main)

      expect((yield* reading(origin, 'v0')).evidence?.tagBuild).toEqual({ platforms: [], tagCommit: origin.main })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('says why a config that does not evaluate does not, with the commit and no platforms', () =>
    Effect.gen(function* () {
      const origin = yield* released({
        'kitman.config.ts': "import { gone } from '@kitman-sh/sdk/repository'\nexport default gone({})\n"
      })

      const { evidence, status } = yield* reading(origin, 'v2')

      expect(status).toBe('completed')
      expect(evidence?.tagBuild).toEqual({
        platforms: [],
        tagCommit: origin.feature,
        configError: expect.stringMatching(/^kitman\.config\.ts does not evaluate to a Repository Profile: .*gone/su)
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails for a tag that does not exist, naming it, also where a branch or an expression has the name', () =>
    Effect.gen(function* () {
      const origin = yield* released(building('linux/arm64'))

      for (const tag of ['v3', 'feature', 'v2~1', 'v*'])
        expect(yield* reading(origin, tag)).toMatchObject({
          status: 'failed',
          failureSummary: `There is no tag \`${tag}\` in repo-1's clone`
        })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  describe('whose config extends another', () => {
    /** Reads a tag whose preset is found from the `foundAt`th fetch on, and counts the fetches. */
    const extending = (foundAt: number) =>
      Effect.gen(function* () {
        const presets = yield* checkedOrigin({ main: building('linux/arm64'), feature: {} })
        yield* presets.git('tag', 'v1', presets.main)
        const origin = yield* released(config({ extends: ['github:acme/presets#v1'] }))
        const cache = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'kitman-extends-cache-' })
        let fetches = 0

        const { evidence } = yield* reading(origin, 'v2').pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({ XDG_CACHE_HOME: cache })),
          Effect.provideService(GitSourceLocation, declared => {
            // It is asked once for the tag and, when that is there, once more for its files.
            if (fetches < foundAt) fetches += 1

            return { ...declared, url: fetches < foundAt ? '/nonexistent/presets' : presets.url }
          })
        )

        return { tagBuild: evidence?.tagBuild, fetches, commit: origin.feature }
      })

    it.live('gives its platforms once the preset is fetched, on the third try', () =>
      Effect.gen(function* () {
        const { commit, tagBuild } = yield* extending(3)

        expect(tagBuild).toEqual({ platforms: ['linux/arm64'], tagCommit: commit })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('says so of one that does not fetch in three tries', () =>
      Effect.gen(function* () {
        const { commit, fetches, tagBuild } = yield* extending(100)

        expect(fetches).toBe(3)
        expect(tagBuild).toEqual({
          platforms: [],
          tagCommit: commit,
          configError: expect.stringContaining('extends entry github:acme/presets#v1 does not fetch')
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })
})
