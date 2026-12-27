import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { linkManagedKitman } from './managed-install'
import { cliTest, makeDir, writeText } from './test-support'

/** Installs each version under `versions` and links `~/.local/bin/kitman` to `linked` as written. */
const installed = (home: string, versions: string, names: readonly string[], linked: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    for (const name of names) {
      yield* makeDir(`${versions}/${name}`, { recursive: true })
      yield* writeText(`${versions}/${name}/kitman`, `#!/bin/sh\necho ${name}\n`, { mode: 0o755 })
    }

    yield* makeDir(`${home}/.local/bin`, { recursive: true })
    yield* fs.symlink(linked, `${home}/.local/bin/kitman`)
  })

const remaining = (versions: string) =>
  Effect.flatMap(FileSystem.FileSystem, fs => fs.readDirectory(versions)).pipe(Effect.map(names => names.toSorted()))

describe('linkManagedKitman', () => {
  it.effect('keeps the version it replaces when the old link has a doubled slash, as the install script writes', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const versions = `${home}/.local/share/kitman/versions`
        yield* installed(
          home,
          versions,
          ['v1.1.0', 'v1.2.0', 'v1.3.0'],
          `${home}/.local/share//kitman/versions/v1.2.0/kitman`
        )

        yield* linkManagedKitman(`${versions}/v1.3.0/kitman`)

        expect(yield* remaining(versions)).toEqual(['v1.2.0', 'v1.3.0'])
      })
    )
  )

  it.effect('leaves the store as it is when it relinks the version already linked', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const versions = `${home}/.local/share/kitman/versions`
        yield* installed(home, versions, ['v1.1.0', 'v1.2.0'], `${versions}/v1.2.0/kitman`)

        yield* linkManagedKitman(`${versions}/v1.2.0/kitman`)

        expect(yield* remaining(versions)).toEqual(['v1.1.0', 'v1.2.0'])
      })
    )
  )

  it.effect('keeps the versions that still run', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const versions = `${home}/.local/share/kitman/versions`
        yield* installed(home, versions, ['v1.0.0', 'v1.1.0', 'v1.2.0', 'v1.3.0'], `${versions}/v1.2.0/kitman`)

        yield* linkManagedKitman(`${versions}/v1.3.0/kitman`, [`${versions}/v1.0.0/kitman`])

        expect(yield* remaining(versions)).toEqual(['v1.0.0', 'v1.2.0', 'v1.3.0'])
      })
    )
  )

  it.effect('removes nothing when the new kitman is not in a versions store', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const builds = `${home}/builds`
        yield* installed(home, builds, ['a', 'b', 'c'], `${builds}/a/kitman`)

        yield* linkManagedKitman(`${builds}/c/kitman`)

        expect(yield* remaining(builds)).toEqual(['a', 'b', 'c'])
      })
    )
  )
})
