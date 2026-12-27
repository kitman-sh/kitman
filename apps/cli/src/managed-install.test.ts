import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { linkManagedKitman } from './managed-install'
import { cliTest, installKitmanVersions } from './test-support'

const remaining = (versions: string) =>
  Effect.flatMap(FileSystem.FileSystem, fs => fs.readDirectory(versions)).pipe(Effect.map(names => names.toSorted()))

describe('linkManagedKitman', () => {
  it.effect('keeps the version it replaces when the old link has a doubled slash, as the install script writes', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const versions = `${home}/.local/share/kitman/versions`
        yield* installKitmanVersions({
          home,
          versions,
          names: ['v1.1.0', 'v1.2.0', 'v1.3.0'],
          linked: `${home}/.local/share//kitman/versions/v1.2.0/kitman`
        })

        yield* linkManagedKitman(`${versions}/v1.3.0/kitman`)

        expect(yield* remaining(versions)).toEqual(['v1.2.0', 'v1.3.0'])
      })
    )
  )

  it.effect('leaves the store as it is when it relinks the version already linked', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const versions = `${home}/.local/share/kitman/versions`
        yield* installKitmanVersions({
          home,
          versions,
          names: ['v1.1.0', 'v1.2.0'],
          linked: `${versions}/v1.2.0/kitman`
        })

        yield* linkManagedKitman(`${versions}/v1.2.0/kitman`)

        expect(yield* remaining(versions)).toEqual(['v1.1.0', 'v1.2.0'])
      })
    )
  )

  it.effect('keeps the versions that still run', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const versions = `${home}/.local/share/kitman/versions`
        yield* installKitmanVersions({
          home,
          versions,
          names: ['v1.0.0', 'v1.1.0', 'v1.2.0', 'v1.3.0'],
          linked: `${versions}/v1.2.0/kitman`
        })

        yield* linkManagedKitman(`${versions}/v1.3.0/kitman`, [`${versions}/v1.0.0/kitman`])

        expect(yield* remaining(versions)).toEqual(['v1.0.0', 'v1.2.0', 'v1.3.0'])
      })
    )
  )

  it.effect('keeps a later version, which may be downloaded and about to start', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const versions = `${home}/.local/share/kitman/versions`
        yield* installKitmanVersions({
          home,
          versions,
          names: ['v1.1.0', 'v1.2.0', 'v1.3.0', 'v1.10.0'],
          linked: `${versions}/v1.2.0/kitman`
        })

        yield* linkManagedKitman(`${versions}/v1.3.0/kitman`)

        expect(yield* remaining(versions)).toEqual(['v1.10.0', 'v1.2.0', 'v1.3.0'])
      })
    )
  )

  it.effect('removes nothing when the new kitman is not in a versions store', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const builds = `${home}/builds`
        yield* installKitmanVersions({ home, versions: builds, names: ['a', 'b', 'c'], linked: `${builds}/a/kitman` })

        yield* linkManagedKitman(`${builds}/c/kitman`)

        expect(yield* remaining(builds)).toEqual(['a', 'b', 'c'])
      })
    )
  )
})
