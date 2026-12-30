import * as BunServices from '@effect/platform-bun/BunServices'
import { expect, it } from '@effect/vitest'
import { digestSha256 } from '@kitman/core/crypto'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import { runCommand } from '../command'
import { engineFilesIn, engineProgram } from './engine-files'
import { installEngineVersion } from './engine-install'
import { EngineRelease } from './engine-release'

const version = '1.45.0'

/** An empty directory for Engines, and an install into it that downloads through `fetched`. */
const machine = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const runPromise = Effect.runPromiseWith(yield* Effect.context())
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-engine-install-' })
  const files = engineFilesIn(`${directory}/engine`)
  const release = `${directory}/release/smolvm-${version}`
  yield* fs.makeDirectory(release, { recursive: true })
  yield* fs.writeFileString(`${release}/smolvm`, 'the program')
  yield* runCommand('tar', ['-czf', `${directory}/smolvm.tar.gz`, '-C', `${directory}/release`, `smolvm-${version}`])
  const archive = yield* fs.readFile(`${directory}/smolvm.tar.gz`)
  const pinned = { url: 'https://releases.test/smolvm.tar.gz', sha256: digestSha256(archive, 'hex') }

  const install = (fetched: Effect.Effect<void> = Effect.void, kept?: string) =>
    installEngineVersion(files, kept).pipe(
      Effect.provideService(EngineRelease, { version, archives: { x64: pinned, arm64: pinned } }),
      Effect.provideService(
        FetchHttpClient.Fetch,
        Object.assign(() => runPromise(Effect.as(fetched, new Response(archive))), {
          preconnect: () => {}
        })
      )
    )

  return { files, install, kept: `${directory}/smolvm.tar.gz`, program: engineProgram(files, version) }
})

it.live('keeps the version the first of several installs at once put in place', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { files, install, program } = yield* machine
    const allFetching = yield* Deferred.make<void>()
    const installs = 8
    let fetching = 0

    const fetched = Effect.suspend(() => {
      fetching += 1

      return fetching === installs
        ? Effect.asVoid(Deferred.succeed(allFetching, undefined))
        : Deferred.await(allFetching)
    })

    const found = yield* Effect.all(
      Array.from({ length: installs }, () =>
        Effect.andThen(
          install(fetched),
          Effect.flatMap(fs.stat(program), ({ ino }) => Effect.fromOption(ino))
        )
      ),
      { concurrency: 'unbounded' }
    )

    expect(new Set(found).size).toBe(1)
    expect(yield* fs.readDirectory(files.versions)).toEqual([version])
  }).pipe(Effect.provide(BunServices.layer))
)

it.live('replaces a directory of the version that holds no program', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { files, install, program } = yield* machine
    yield* fs.makeDirectory(`${files.versions}/${version}`, { recursive: true })
    yield* fs.writeFileString(`${files.versions}/${version}/left`, '')

    yield* install()

    expect(yield* fs.readFileString(program)).toBe('the program')
    expect(yield* fs.readDirectory(`${files.versions}/${version}`)).toEqual(['smolvm'])
    expect(yield* fs.readDirectory(files.versions)).toEqual([version])
  }).pipe(Effect.provide(BunServices.layer))
)

it.live.each([
  { holds: 'the pinned archive', changed: false, downloads: 0 },
  { holds: 'another archive', changed: true, downloads: 1 }
])('downloads $downloads times beside a kept file that holds $holds', ({ changed, downloads }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { install, kept, program } = yield* machine

    if (changed) yield* fs.writeFileString(kept, 'changed')
    let downloaded = 0

    yield* install(
      Effect.sync(() => void (downloaded += 1)),
      kept
    )

    expect(downloaded).toBe(downloads)
    expect(yield* fs.readFileString(program)).toBe('the program')
  }).pipe(Effect.provide(BunServices.layer))
)
